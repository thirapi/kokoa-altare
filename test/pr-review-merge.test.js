// Kasus nyata: "review PR #4, beri komentar dan merge kalau ok".
// Model memanggil getPRDiff + mergePullRequest PARALEL; tombol izin muncul sebelum review;
// setelah ✅, Gemini 400 (thought_signature hilang di snapshot) dan merge gagal 403 tanpa kabar.
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/services/gemini.js", async (orig) => ({ ...(await orig()), fetchGeminiGenerate: vi.fn() }));
vi.mock("../src/services/search.js", () => ({
  webSearch: vi.fn(), webFetch: vi.fn(), imageSearch: vi.fn(), songSearch: vi.fn(),
  youtubeSearch: vi.fn(), freeMusicSearch: vi.fn(), youtubeMp3: vi.fn(),
}));
vi.mock("../src/services/github.js", () => ({ callGitHubAPI: vi.fn(async () => "diff --git a/main.go") }));

import { fetchGeminiGenerate, prepareGeminiContents, SKIP_THOUGHT_SIGNATURE } from "../src/services/gemini.js";
import { callGitHubAPI } from "../src/services/github.js";
import { runAgentLoop, buildProviderConfigs } from "../src/handlers/message.js";
import { ApprovalPending, stripMediaForSnapshot, approvalPromptText, prDiffReviewedBefore } from "../src/agent/approval.js";
import { createTracer } from "../src/agent/trace.js";
import { fakeKV } from "./helpers.js";

const PR = { owner: "thirapi", repo: "htmx", pull_number: 4 };
const model = (parts) => ({ candidates: [{ content: { role: "model", parts } }] });
const PROMPT = "review pr #4 di thirapi/htmx, beri komentar dan merge kalau ok";

function testEnv() {
  const noopDB = {
    prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }), first: async () => null, run: async () => ({ results: [] }) }) }),
    batch: async () => [],
  };
  return {
    GEMINI_API_KEYS: "k", GEMINI_MODELS: "m", AI_PROVIDERS: "gemini", GITHUB_PAT_TOKEN: "gh",
    CHAT_HISTORY: fakeKV(), DB: noopDB,
  };
}

async function runLoop(prompt = PROMPT, resumeSnap = null) {
  const env = testEnv();
  const tracer = createTracer();
  const contents = resumeSnap ? resumeSnap.contents : [{ role: "user", parts: [{ text: prompt }] }];
  const providers = await buildProviderConfigs(env);
  const resume = resumeSnap ? {
    contents: resumeSnap.contents,
    historyLen: resumeSnap.historyLen || 0,
    pendingTool: resumeSnap.pending || null,
    grantedKey: resumeSnap.pending?.key || null,
  } : undefined;
  let approval;
  try {
    const res = await runAgentLoop(contents, env, "9", prompt, providers, [], Date.now(), {
      runtime: "altare", tracer, resume,
      saveSnapshot: async (id, snap) => { approval = { id, snapshot: snap }; },
      notifyApproval: async ({ tool, toolArgs, reason }) => { approval = { ...approval, tool, toolArgs, reason }; },
    });
    return { ...res, trace: tracer.events };
  } catch (e) {
    if (e instanceof ApprovalPending) return { approval, trace: tracer.events };
    throw e;
  }
}

beforeEach(() => { vi.clearAllMocks(); vi.stubGlobal("fetch", vi.fn(async () => new Response("{}"))); });

describe("thought signature (Gemini 3)", () => {
  it("signature asli dipertahankan, yang hilang diisi sentinel resmi pada call PERTAMA saja", () => {
    const out = prepareGeminiContents([
      { role: "model", parts: [{ functionCall: { name: "a" }, thoughtSignature: "ASLI" }] },
      { role: "model", parts: [{ text: "x" }, { functionCall: { name: "b" } }, { functionCall: { name: "c" } }] },
      { role: "function", parts: [{ functionResponse: { name: "b" } }] },
    ]);
    expect(out[0].parts[0].thoughtSignature).toBe("ASLI");
    expect(out[1].parts[1].thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE);
    expect(out[1].parts[2].thoughtSignature).toBeUndefined();
    expect(out[2].role).toBe("user");
  });

  it("snapshot approval membawa thoughtSignature (sumber error 400 setelah ✅)", () => {
    const snap = stripMediaForSnapshot([{ role: "model", parts: [
      { functionCall: { name: "mergePullRequest", args: PR }, thoughtSignature: "SIG" }, { text: "t", thoughtSignature: "S2" }] }]);
    expect(snap[0].parts[0]).toEqual({ functionCall: { name: "mergePullRequest", args: PR }, thoughtSignature: "SIG" });
    expect(snap[0].parts[1]).toEqual({ text: "t", thoughtSignature: "S2" });
  });

  it("request ke Gemini benar-benar membawa signature", async () => {
    const { fetchGeminiGenerate: real } = await vi.importActual("../src/services/gemini.js");
    fetch.mockResolvedValueOnce(new Response(JSON.stringify(model([{ text: "ok" }]))));
    await real("m", "k", [{ role: "user", parts: [{ text: "x" }] },
      { role: "model", parts: [{ functionCall: { name: "getPRDiff", args: PR } }] },
      { role: "function", parts: [{ functionResponse: { name: "getPRDiff", response: {} } }] }],
      { CHAT_HISTORY: { get: async () => null, put: async () => {} }, DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }), first: async () => null }) }) } }, null);
    const body = JSON.parse(fetch.mock.calls.at(-1)[1].body);
    expect(body.contents[1].parts[0].thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE);
  });
});

describe("merge harus setelah review", () => {
  it("getPRDiff + merge PARALEL -> merge ditahan tanpa tombol izin; review dulu, baru izin (dengan alasan)", async () => {
    fetchGeminiGenerate
      .mockResolvedValueOnce(model([{ functionCall: { name: "getPRDiff", args: PR } }, { functionCall: { name: "mergePullRequest", args: PR } }]))
      .mockResolvedValueOnce(model([{ text: "review: aman, test lulus. approve." }, { functionCall: { name: "mergePullRequest", args: PR } }]));
    const data = await runLoop();
    const firstResponses = fetchGeminiGenerate.mock.calls[1][2].at(-1).parts.map((p) => p.functionResponse);
    expect(firstResponses.find((r) => r.name === "mergePullRequest").response.content.error).toMatch(/merge ditahan/);
    expect(callGitHubAPI).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining("/merge"), "PUT", expect.anything());
    expect(data.approval.tool).toBe("mergePullRequest");
    expect(data.approval.reason).toMatch(/^review: aman, test lulus\. approve\.\n\nreviewer independen tidak tersedia/);
    expect(approvalPromptText(data.approval.tool, data.approval.toolArgs, data.approval.reason)).toContain("alasan:\nreview: aman");
  });

  it("review menyimpulkan ada masalah -> model tidak merge, tidak ada tombol izin", async () => {
    fetchGeminiGenerate
      .mockResolvedValueOnce(model([{ functionCall: { name: "getPRDiff", args: PR } }]))
      .mockResolvedValueOnce(model([{ text: "request changes: ada race condition" }]));
    const data = await runLoop();
    expect(data.approval).toBeUndefined();
    expect(data.finalText).toMatch(/request changes/);
  });

  it("prDiffReviewedBefore cocokkan nomor PR", () => {
    const prior = [{ role: "model", parts: [{ functionCall: { name: "getPRDiff", args: { ...PR, pull_number: "4" } } }] }];
    expect(prDiffReviewedBefore(prior, PR)).toBe(true);
    expect(prDiffReviewedBefore(prior, { ...PR, pull_number: 5 })).toBe(false);
    expect(prDiffReviewedBefore([], PR)).toBe(false);
  });
});

describe("tool yang disetujui tapi gagal", () => {
  it("merge 403 setelah ✅ -> user diberi tahu jelas, bukan tenggelam di jawaban model", async () => {
    fetchGeminiGenerate
      .mockResolvedValueOnce(model([{ functionCall: { name: "getPRDiff", args: PR } }]))
      .mockResolvedValueOnce(model([{ text: "aman" }, { functionCall: { name: "mergePullRequest", args: PR }, thoughtSignature: "SIG" }]));
    const paused = await runLoop();
    expect(paused.approval.snapshot.contents.some((c) => c.parts.some((p) => p.thoughtSignature === "SIG"))).toBe(true);

    callGitHubAPI.mockImplementation(async (_e, ep) => {
      if (ep.endsWith("/merge")) throw new Error("GitHub API Error 403: Resource not accessible by integration");
      return "ok";
    });
    fetchGeminiGenerate.mockResolvedValueOnce(model([{ text: "review selesai, komentar sudah aku kirim" }]));
    const done = await runLoop(PROMPT, paused.approval.snapshot);
    expect(done.finalText).toMatch(/^⚠️ mergePullRequest yang kamu setujui GAGAL dijalankan: .*403.*izin write/);
    expect(done.finalText).toContain("review selesai");
  });
});

import { independentReview, parseVerdict, findPRDiff } from "../src/agent/reviewer.js";
import { assertPullRequestMergeable } from "../src/tools/executor.js";

const geminiJSON = (obj) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] }));

describe("reviewer independen", () => {
  it("request_changes dari reviewer MEMBLOKIR merge sebelum tombol izin muncul", async () => {
    fetch.mockImplementation(async (u) => String(u).includes("generativelanguage")
      ? geminiJSON({ verdict: "request_changes", reasons: ["data race di tasksHandler"] }) : new Response("{}"));
    fetchGeminiGenerate
      .mockResolvedValueOnce(model([{ functionCall: { name: "getPRDiff", args: PR } }]))
      .mockResolvedValueOnce(model([{ text: "kelihatannya aman" }, { functionCall: { name: "mergePullRequest", args: PR } }]))
      .mockResolvedValueOnce(model([{ text: "reviewer menemukan data race, aku ga merge dulu" }]));
    const data = await runLoop();
    expect(data.approval).toBeUndefined();
    const blocked = fetchGeminiGenerate.mock.calls[2][2].at(-1).parts[0].functionResponse.response.content.error;
    expect(blocked).toMatch(/DIBLOKIR reviewer independen \(gemini\/m\): data race di tasksHandler/);
    expect(data.trace.find((e) => e.kind === "review")).toMatchObject({ ok: false });
  });

  it("approve dari reviewer ikut ditampilkan di tombol izin", async () => {
    fetch.mockImplementation(async (u) => String(u).includes("generativelanguage")
      ? geminiJSON({ verdict: "approve", reasons: [] }) : new Response("{}"));
    fetchGeminiGenerate
      .mockResolvedValueOnce(model([{ functionCall: { name: "getPRDiff", args: PR } }]))
      .mockResolvedValueOnce(model([{ text: "aman" }, { functionCall: { name: "mergePullRequest", args: PR } }]));
    const data = await runLoop();
    expect(data.approval.reason).toContain("reviewer independen (gemini/m): ✅ approve");
  });

  it("reviewer tidak melihat persona/tools — hanya diff", async () => {
    fetch.mockResolvedValueOnce(geminiJSON({ verdict: "approve" }));
    await independentReview({ GEMINI_API_KEYS: "k", GEMINI_MODELS: "m", GEMINI_SYSTEM_PERSONA: "kamu cocoa" }, { diff: "+x", title: "o/r#1" });
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body.tools).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("kamu cocoa");
    expect(body.contents[0].parts[0].text).toContain("+x");
  });

  it("independentReview mendukung NVIDIA NIM sesuai AI_PROVIDERS dan melewati provider yang cooldown", async () => {
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ verdict: "approve", reasons: [] }) } }],
    }), { status: 200 }));
    const kv = fakeKV();
    await kv.put("cooldown_provider:gemini", "1");
    const res = await independentReview({
      CHAT_HISTORY: kv,
      AI_PROVIDERS: "gemini,nvidia",
      GEMINI_API_KEYS: "gk",
      GEMINI_MODELS: "gm",
      NVIDIA_API_KEY: "nv1",
      NVIDIA_MODELS: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    }, { diff: "+const a = 1;", title: "o/r#2" });
    expect(res).toEqual({ verdict: "approve", reasons: [], model: "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b" });
    expect(fetch.mock.calls[0][0]).toContain("integrate.api.nvidia.com");
  });

  it("parseVerdict & findPRDiff", () => {
    expect(parseVerdict('ok ```json\n{"verdict":"approve","reasons":[]}\n```')).toEqual({ verdict: "approve", reasons: [] });
    expect(parseVerdict("bukan json")).toBeNull();
    expect(parseVerdict('{"verdict":"maybe"}')).toBeNull();
    const contents = [
      { role: "model", parts: [{ functionCall: { name: "getPRDiff", args: { pull_number: 3 } } }] },
      { role: "function", parts: [{ functionResponse: { name: "getPRDiff", response: { content: "diff-3" } } }] },
      { role: "model", parts: [{ functionCall: { name: "getPRDiff", args: { pull_number: 4 } } }] },
      { role: "function", parts: [{ functionResponse: { name: "getPRDiff", response: { content: "diff-4" } } }] },
    ];
    expect(findPRDiff(contents, { pull_number: 4 })).toBe("diff-4");
    expect(findPRDiff(contents, { pull_number: 9 })).toBeNull();
  });
});

describe("cek CI sebelum merge", () => {
  const env = {};
  const gh = (pr, runs = [], status = { total_count: 0 }) => async (_e, ep) => {
    if (ep.endsWith("/check-runs?per_page=100")) return { check_runs: runs };
    if (ep.endsWith("/status")) return status;
    return pr;
  };
  const open = { state: "open", mergeable: true, head: { sha: "abc" } };

  it("CI hijau / tanpa CI -> boleh", async () => {
    callGitHubAPI.mockImplementation(gh(open, [{ name: "test", status: "completed", conclusion: "success" }]));
    await expect(assertPullRequestMergeable(env, "o", "r", 4)).resolves.toBeUndefined();
    callGitHubAPI.mockImplementation(gh(open));
    await expect(assertPullRequestMergeable(env, "o", "r", 4)).resolves.toBeUndefined();
  });

  it("CI gagal / masih jalan / konflik / sudah merged -> ditolak dengan alasan", async () => {
    callGitHubAPI.mockImplementation(gh(open, [{ name: "go test", status: "completed", conclusion: "failure" }]));
    await expect(assertPullRequestMergeable(env, "o", "r", 4)).rejects.toThrow("CI gagal (go test)");
    callGitHubAPI.mockImplementation(gh(open, [{ name: "build", status: "in_progress" }]));
    await expect(assertPullRequestMergeable(env, "o", "r", 4)).rejects.toThrow("CI masih berjalan (build)");
    callGitHubAPI.mockImplementation(gh({ ...open, mergeable: false, mergeable_state: "dirty" }));
    await expect(assertPullRequestMergeable(env, "o", "r", 4)).rejects.toThrow("konflik / dirty");
    callGitHubAPI.mockImplementation(gh({ ...open, merged: true }));
    await expect(assertPullRequestMergeable(env, "o", "r", 4)).rejects.toThrow("sudah di-merge");
  });
});
