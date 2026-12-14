import { describe, it, expect, vi, beforeEach } from "vitest";
import { runSubagentSwarm, runSubagentWorker, MAX_SUBAGENTS } from "../src/agent/subagents.js";
import { runAgentLoop } from "../src/handlers/message.js";
import { createTracer } from "../src/agent/trace.js";
import { RunCancelledError } from "../src/agent/active-runs.js";
import { baseEnv } from "./helpers.js";

const textResp = (t) => ({ candidates: [{ content: { role: "model", parts: [{ text: t }] } }] });
const callResp = (name, args = {}) => ({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args } }] } }] });

beforeEach(() => vi.clearAllMocks());

describe("Altare Sub-Agent Swarm", () => {
  const providerConfigs = [
    {
      name: "nvidia",
      keys: ["nv1"],
      models: ["nvidia/nemotron-3.5-super-vl-120b-a12b", "nvidia/nemotron-3.5-lightning-30b-a3b"],
    },
  ];

  it("menjalankan worker paralel dengan model_tier (fast->lightning, smart->120b), membatasi maks 4, dan depth=1 read-only", async () => {
    const modelsUsed = new Map();
    const seenToolNames = [];
    let concurrent = 0;
    let maxConcurrent = 0;

    const toolExecutor = vi.fn(async (name) => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((r) => setTimeout(r, 20));
      concurrent--;
      if (name === "webSearch") return { results: [{ url: "https://example.com" }] };
      if (name === "getRepoOverview") return { full_name: "thirapi/kokoa-altare" };
      if (name === "getPRDiff") return "+const safe = true;";
      return { ok: true };
    });

    const callProviderOverride = vi.fn(async (_prov, model, _key, sysPrompt, contents, toolSchemas) => {
      const goal = contents[0]?.parts?.[0]?.text || "";
      const role = sysPrompt.match(/peran "([^"]+)"/)?.[1] || "unknown";
      modelsUsed.set(role, model);
      seenToolNames.push([...toolSchemas.allowedNames]);

      if (contents.length === 1) {
        if (role === "researcher") return callResp("webSearch", { query: "vitest" });
        if (role === "explorer") return callResp("getRepoOverview", { owner: "thirapi", repo: "kokoa-altare" });
        return callResp("getPRDiff", { owner: "thirapi", repo: "kokoa-altare", pull_number: 1 });
      }
      return textResp(`Selesai untuk ${role} (${goal.slice(0, 30)})`);
    });

    const tracer = createTracer();
    const out = await runSubagentSwarm([
      { role: "researcher", goal: "riset vitest", model_tier: "fast" },
      { role: "explorer", goal: "cek repo", model_tier: "fast" },
      { role: "reviewer", goal: "audit PR #1", model_tier: "smart" },
      { role: "analyst", goal: "analisis umum" },
      { role: "analyst", goal: "ekstra ke-5 harus dipotong" },
    ], {
      env: baseEnv(),
      chatId: "1",
      providerConfigs,
      tracer,
      callProviderOverride,
      toolExecutor,
    });

    expect(out.count).toBe(MAX_SUBAGENTS);
    expect(out.okCount).toBe(4);
    expect(out.tainted).toBe(true); // researcher memanggil webSearch
    expect(maxConcurrent).toBeGreaterThanOrEqual(2);
    expect(modelsUsed.get("researcher")).toBe("nvidia/nemotron-3.5-lightning-30b-a3b");
    expect(modelsUsed.get("explorer")).toBe("nvidia/nemotron-3.5-lightning-30b-a3b");
    expect(modelsUsed.get("reviewer")).toBe("nvidia/nemotron-3.5-super-vl-120b-a12b");
    for (const set of seenToolNames) {
      expect(set).not.toContain("delegateSubagents");
      expect(set).not.toContain("createOrUpdateFile");
      expect(set).not.toContain("mergePullRequest");
    }
    expect(tracer.events.filter((e) => e.kind === "subagent")).toHaveLength(4);
  });

  it("memblokir role repo saat scope=general (anti context-bleed)", async () => {
    const res = await runSubagentWorker(
      { role: "explorer", goal: "intip repo rahasia" },
      { env: baseEnv(), providerConfigs, scope: "general" }
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/scope umum/i);
  });

  it("meneruskan AbortSignal (/cancel) ke sub-agent yang sedang berjalan", async () => {
    const ac = new AbortController();
    const slowOverride = vi.fn(async () => new Promise((r) => setTimeout(() => r(textResp("late")), 200)));
    setTimeout(() => ac.abort(new RunCancelledError()), 20);
    await expect(
      runSubagentSwarm([{ role: "researcher", goal: "cari lama" }], {
        env: baseEnv(),
        providerConfigs,
        signal: ac.signal,
        callProviderOverride: slowOverride,
      })
    ).rejects.toThrow(RunCancelledError);
  });

  it("integrasi runAgentLoop: Lead memanggil delegateSubagents -> trace subagent & taint bekerja", async () => {
    const env = baseEnv();
    const leadCallAI = vi.fn()
      .mockResolvedValueOnce(callResp("delegateSubagents", {
        tasks: [{ role: "researcher", goal: "cari release notes node 22", model_tier: "fast" }],
      }))
      .mockResolvedValueOnce(textResp("ini rangkuman hasil riset node 22!"));

    // Simulasikan providerConfigs dengan env fake; subagent pakai global fetch yang di-stub
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "Node 22 rilis stabil dengan SQLite." } }],
    }), { status: 200 })));

    const tracer = createTracer();
    const res = await runAgentLoop(
      [{ role: "user", parts: [{ text: "riset fitur node 22" }] }],
      env,
      "7",
      "riset fitur node 22",
      [{ name: "nvidia", keys: ["nv1"], models: ["nvidia/nemotron-3.5-super-vl-120b-a12b", "nvidia/nemotron-3.5-lightning-30b-a3b"], callAI: leadCallAI }],
      [],
      Date.now(),
      { tracer, executionTimeout: 20000, iterationTimeout: 5000 }
    );

    expect(res.finalText).toContain("rangkuman hasil riset node 22");
    expect(tracer.events.some((e) => e.kind === "tool" && e.name === "delegateSubagents" && e.ok === true)).toBe(true);
    expect(tracer.events.some((e) => e.kind === "subagent" && e.ok === true)).toBe(true);
  });

  it("melakukan wrap-up synthesis tanpa tool saat worker mencapai batas iterasi", async () => {
    const toolExecutor = vi.fn(async () => ({ results: [{ snippet: "Jest mendukung ESM experimental" }] }));
    let callIdx = 0;
    const seenToolCounts = [];
    const callProviderOverride = vi.fn(async (_prov, _model, _key, _sys, _contents, toolSchemas) => {
      callIdx++;
      seenToolCounts.push(toolSchemas.openAITools.length);
      if (callIdx <= 2) {
        return callResp("webSearch", { query: `jest esm ${callIdx}` });
      }
      return textResp("Ringkasan Jest: butuh --experimental-vm-modules untuk native ESM.");
    });

    const out = await runSubagentWorker(
      { role: "researcher", goal: "riset jest node 22", model_tier: "fast" },
      { env: baseEnv(), providerConfigs, maxIterations: 2, toolExecutor, callProviderOverride }
    );

    expect(out.ok).toBe(true);
    expect(out.toolCount).toBe(2);
    expect(out.summary).toContain("Ringkasan Jest");
    expect(seenToolCounts).toEqual([2, 2, 0]); // giliran ke-3 dipaksa tanpa tool!
  });
});
