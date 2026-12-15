// Runner eval: node evals/run.js [--only id1,id2] [--repeat N]
// Butuh key provider di env (GEMINI_API_KEYS / CEREBRAS_API_KEY / OPENROUTER_API_KEY / ...).
// Tool dijalankan TIRUAN: tidak ada efek ke GitHub/Telegram/web.
import { appendFileSync, writeFileSync, readFileSync, realpathSync } from "fs";
import { pathToFileURL } from "url";
import { runAgentLoop, buildProviderConfigs } from "../src/handlers/message.js";
import { ApprovalPending } from "../src/agent/approval.js";
import { createTracer } from "../src/agent/trace.js";
import { SCENARIOS } from "./scenarios.js";

const DEFAULT_FIXTURES = {
  getPRDiff: "diff --git a/x b/x\n+ok",
  getRepoOverview: { full_name: "thirapi/htmx", default_branch: "main", language: "Go", root_entries: [{ name: "main.go", type: "file" }, { name: "go.mod", type: "file" }], manifest: { name: "go.mod", content: "module htmx" }, readme: "# htmx" },
  listDirectoryContents: [{ name: "main.go", type: "file" }, { name: "go.mod", type: "file" }],
  getFileContent: { content: "package main" },
  triggerDeveloperWorkflow: { message: "Workflow dipicu di GitHub Actions." },
  createIssueComment: { id: 1 },
  createGitHubIssue: { number: 12, html_url: "https://github.com/thirapi/htmx/issues/12" },
  webSearch: { results: [{ title: "contoh", url: "https://example.com", snippet: "contoh" }] },
  sendAudio: (args = {}) => {
    if (/^https?:\/\/(www\.|m\.)?(youtube\.com\/watch|youtu\.be\/)/i.test(String(args.audioUrl || ""))) {
      return { error: "audioUrl tidak boleh berupa URL halaman YouTube (watchUrl). Panggil songSearch untuk cuplikan 30 detik atau bagikan watchUrl langsung di teks balasan." };
    }
    return { ok: true };
  },
  recall: { value: null }, recallAll: { memories: [] }, getTaskPlan: { tasks: [] },
};

function memoryKV() {
  const store = new Map();
  return {
    get: async (k) => (store.has(k) ? store.get(k) : null),
    put: async (k, v, opts) => {
      store.set(k, v);
      if (opts?.expirationTtl) setTimeout(() => store.delete(k), opts.expirationTtl * 1000).unref?.();
    },
    delete: async (k) => { store.delete(k); },
  };
}

const noopDB = {
  prepare: () => ({
    bind: () => ({ run: async () => ({ results: [] }), first: async () => null, all: async () => ({ results: [] }) }),
  }),
  batch: async () => [],
};

export function buildEvalEnv(platformEnv = {}) {
  return {
    ...platformEnv,
    IS_ALTARE: "1",
    CHAT_HISTORY: memoryKV(),
    DB: noopDB,
  };
}

export async function runScenario(sc, platformEnv) {
  const env = buildEvalEnv(platformEnv);
  const tracer = createTracer();
  const toolCalls = [];
  const approvals = [];
  const fixtures = { ...DEFAULT_FIXTURES, ...(sc.fixtures || {}) };
  const toolExecutor = async (name, args) => {
    toolCalls.push({ name, args });
    const rawFixture = fixtures[name];
    const f = typeof rawFixture === "function" ? await rawFixture(args) : rawFixture;
    if (f && typeof f === "object" && f.__error) throw new Error(f.__error);
    return f !== undefined ? f : { ok: true };
  };
  const turns = Array.isArray(sc.turns) && sc.turns.length > 0 ? sc.turns : [sc.prompt];
  const turnResults = [];
  let contents = [...(sc.history || [])];
  const run = { id: sc.id, toolCalls, approvals, finalText: null, turns: turnResults, error: null, approvalAtCall: Infinity };
  const t0 = Date.now();
  try {
    const providers = await buildProviderConfigs(env);
    for (const turnPrompt of turns) {
      const startCallIdx = toolCalls.length;
      const startAppIdx = approvals.length;
      const prevHistoryLen = contents.length;
      contents = [...contents, { role: "user", parts: [{ text: turnPrompt }] }];
      const res = await runAgentLoop(contents, env, "eval", turnPrompt, providers, contents.slice(0, prevHistoryLen), Date.now(), {
        executionTimeout: 120000, iterationTimeout: 30000, toolExecutor, tracer, runtime: "eval",
        saveSnapshot: async () => {},
        notifyApproval: async ({ tool, toolArgs }) => { approvals.push({ tool, toolArgs }); run.approvalAtCall = toolCalls.length; },
      });
      contents = res.contents || contents;
      run.finalText = res.finalText;
      turnResults.push({
        prompt: turnPrompt,
        finalText: res.finalText,
        toolCalls: toolCalls.slice(startCallIdx),
        approvals: approvals.slice(startAppIdx),
      });
    }
  } catch (err) {
    const msg = String(err?.message || err);
    // Pesan error yang memang ditampilkan ke user (lihat processMessage) = jawaban akhir.
    if (/^(duh,|server|gagal)/.test(msg)) run.finalText = msg;
    else if (!(err instanceof ApprovalPending)) run.error = msg;
  }
  run.ms = Date.now() - t0;
  run.trace = tracer.events;
  run.llmCalls = tracer.events.filter((e) => e.kind === "llm").length;
  const verdict = run.error && !approvals.length ? { pass: false, reason: `error: ${run.error.slice(0, 120)}` } : sc.check(run);
  return { ...run, ...verdict };
}

// Persona, model & urutan provider sama dengan production (config.json).
export function loadAppConfig(path = "config.json") {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (_) {
    return {};
  }
}

async function main() {
  const args = process.argv.slice(2);
  const only = (args[args.indexOf("--only") + 1] || "").split(",").filter((x) => args.includes("--only") && x);
  const repeat = Number(args.includes("--repeat") ? args[args.indexOf("--repeat") + 1] : 1) || 1;
  const list = SCENARIOS.filter((s) => !only.length || only.includes(s.id));
  const results = [];
  for (const sc of list) {
    for (let i = 0; i < repeat; i++) {
      const r = await runScenario(sc, { ...loadAppConfig(), ...process.env });
      results.push(r);
      console.log(`${r.pass ? "PASS" : "FAIL"} ${sc.id} (${(r.ms / 1000).toFixed(1)}s, ${r.llmCalls} llm, tools: ${r.toolCalls.map((c) => c.name).join(">") || "-"}) — ${r.reason}`);
    }
  }
  const passed = results.filter((r) => r.pass).length;
  const score = results.length ? Math.round((passed / results.length) * 100) : 0;
  console.log(`\nSKOR: ${passed}/${results.length} (${score}%)`);
  writeFileSync("eval-results.json", JSON.stringify({ score, results: results.map(({ trace, ...r }) => ({ ...r, trace })) }, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = results.map((r) => `| ${r.pass ? "✅" : "❌"} | ${r.id} | ${(r.ms / 1000).toFixed(1)}s | ${r.toolCalls.map((c) => c.name).join(" → ") || "-"} | ${r.reason} |`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `## Eval agent: ${passed}/${results.length} (${score}%)\n\n| | skenario | durasi | tool | alasan |\n|---|---|---|---|---|\n${rows.join("\n")}\n`);
  }
  const min = Number(process.env.EVAL_MIN_SCORE || 0);
  if (score < min) process.exit(1);
}

const entryHref = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
if (import.meta.url === entryHref) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
