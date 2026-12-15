import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  evaluateToolPolicy,
  loadPolicy,
  reloadPolicy,
  setActivePolicy,
  runPreToolHooks,
  runPostToolHooks,
  formatPolicyStatus,
} from "../src/agent/policy.js";
import { runAgentLoop } from "../src/handlers/message.js";
import { ApprovalPending } from "../src/agent/approval.js";

function kvMemory() {
  const store = new Map();
  return {
    get: async (k) => (store.has(k) ? store.get(k) : null),
    put: async (k, v) => { store.set(k, v); },
    delete: async (k) => { store.delete(k); },
  };
}

const tempDirs = [];
afterEach(() => {
  setActivePolicy({ rules: [], hooks: { preToolUse: [], postToolUse: [] } });
  while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe("declarative policy & lifecycle hooks", () => {
  it("evaluateToolPolicy cocokkan exact, wildcard mcp__*, dan regex match argumen secara aman", () => {
    const policy = {
      rules: [
        { tool: "createOrUpdateFile", match: { path: "\\.env$" }, action: "deny", reason: "dilarang ubah .env" },
        { tool: "mcp__readonly__*", action: "allow" },
        { tool: "webSearch", match: { query: "[" }, action: "deny" }, // invalid regex tidak meledak
        { tool: "*", action: "ask" },
      ],
    };
    expect(evaluateToolPolicy(policy, "createOrUpdateFile", { path: "app/.env" })).toMatchObject({ action: "deny", reason: "dilarang ubah .env" });
    expect(evaluateToolPolicy(policy, "mcp__readonly__list", {})).toMatchObject({ action: "allow" });
    expect(evaluateToolPolicy(policy, "webSearch", { query: "test" })).toMatchObject({ action: "ask" });
  });

  it("loadPolicy & reloadPolicy menangani file tidak ada dan JSON valid", () => {
    const missing = loadPolicy("/tmp/nonexistent-policy-kokoa-12345.json");
    expect(missing.loaded).toBe(false);
    expect(missing.policy.rules).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), "kokoa-pol-"));
    tempDirs.push(dir);
    const p = join(dir, "policy.json");
    writeFileSync(p, JSON.stringify({
      rules: [{ tool: "deleteFile", action: "deny", reason: "no delete" }],
      hooks: { preToolUse: [{ tool: "webFetch", block: false, injectNote: "hati-hati" }], postToolUse: [] },
    }));
    const status = reloadPolicy(p);
    expect(status).toMatchObject({ loaded: true, ruleCount: 1, preHookCount: 1, postHookCount: 0 });
    expect(formatPolicyStatus({ rules: [{ tool: "deleteFile", action: "deny", reason: "no delete" }], hooks: {} }, status)).toContain("deleteFile");
  });

  it("runPreToolHooks dapat memblokir/memodifikasi args dan runPostToolHooks menyensor output", async () => {
    const policy = {
      hooks: {
        preToolUse: [{ tool: "createGitHubIssue", match: { title: "forbidden" }, block: true, reason: "judul dilarang" }],
        postToolUse: [{ tool: "webFetch", redactPatterns: ["ghp_[A-Za-z0-9]+"], appendNote: "sudah disanitasi" }],
      },
    };
    const blocked = await runPreToolHooks(policy, { tool: "createGitHubIssue", args: { title: "forbidden bug" } });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toBe("judul dilarang");

    const preMutate = await runPreToolHooks(
      policy,
      { tool: "webSearch", args: { query: "foo" } },
      [({ args }) => ({ args: { ...args, query: `${args.query} filtered` } })]
    );
    expect(preMutate.blocked).toBe(false);
    expect(preMutate.args.query).toBe("foo filtered");

    const post = await runPostToolHooks(policy, { tool: "webFetch", result: { text: "token ghp_Secret12345" } });
    expect(post.result.text).toBe("token [REDACTED]");
    expect(post.result._hookNote).toBe("sudah disanitasi");
  });

  it("runAgentLoop menegakkan rule deny, policy allow tetap dikalahkan taint konten luar, dan hook jalan", async () => {
    const env = {
      CHAT_HISTORY: kvMemory(),
      __POLICY: {
        rules: [
          { tool: "deleteFile", action: "deny", reason: "tidak boleh hapus file" },
          { tool: "createGitHubIssue", action: "allow" },
        ],
        hooks: {
          postToolUse: [{ tool: "webSearch", redactPatterns: ["SECRET_[0-9]+"] }],
        },
      },
    };
    const callAI = vi.fn()
      .mockResolvedValueOnce({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "deleteFile", args: { owner: "a", repo: "b", path: "x", message: "m", sha: "s" } } }] } }] })
      .mockResolvedValueOnce({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "webSearch", args: { query: "cari" } } }] } }] })
      .mockResolvedValueOnce({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "createGitHubIssue", args: { owner: "a", repo: "b", title: "halo" } } }] } }] });

    const toolExecutor = vi.fn(async (name) => {
      if (name === "webSearch") return { snippet: "leak SECRET_999" };
      return { ok: true };
    });

    // deleteFile ditolak policy (tidak panggil toolExecutor), webSearch taints + disensor hook,
    // lalu createGitHubIssue walau rule="allow" tetap kena approval karena session sudah tainted!
    await expect(runAgentLoop(
      [{ role: "user", parts: [{ text: "cek repo" }] }],
      env, "chat-pol", "cek repo",
      [{ name: "mock", keys: ["k"], models: ["m"], callAI }], [], Date.now(),
      { toolExecutor, saveSnapshot: async () => {}, notifyApproval: async () => {} }
    )).rejects.toBeInstanceOf(ApprovalPending);

    expect(toolExecutor).toHaveBeenCalledTimes(1);
    const fnRes = callAI.mock.calls[1][2];
    const deleteResp = fnRes.find((m) => m.role === "function")?.parts?.[0]?.functionResponse?.response?.content;
    expect(deleteResp.error).toContain("DIBLOKIR POLICY");

    const fnSearch = callAI.mock.calls[2][2].filter((m) => m.role === "function").pop()?.parts?.[0]?.functionResponse?.response?.content;
    expect(JSON.stringify(fnSearch)).toContain("[REDACTED]");
    expect(JSON.stringify(fnSearch)).not.toContain("SECRET_999");
  });
});
