import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRunnerTools,
  headTailTruncate,
  resolveSafePath,
  buildInitialRepoContext,
  auditDiffQuality,
} from "../scripts/runner-tools.js";
import { AgentSession } from "../scripts/runner-gemini.js";

const dirs = [];
function makeTmpWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "kokoa-runner-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop(), { recursive: true, force: true });
  }
});

describe("runner-tools", () => {
  it("resolveSafePath menolak path traversal di luar workspace", () => {
    const dir = makeTmpWorkspace();
    expect(() => resolveSafePath(dir, "../../etc/passwd")).toThrow(/luar workspace/);
    expect(() => resolveSafePath(dir, "/etc/passwd")).toThrow(/luar workspace/);
    expect(resolveSafePath(dir, "src/index.js")).toBe(join(dir, "src/index.js"));
  });

  it("headTailTruncate menyimpan 60% awal dan 40% akhir", () => {
    const out = headTailTruncate("START_" + "m".repeat(100) + "_END", 30, "Test");
    expect(out).toContain("START_");
    expect(out).toContain("_END");
    expect(out).toContain("disembunyikan");
  });

  it("readFile menampilkan nomor baris, mendukung startLine/endLine, dan memberi info baris lanjutan", async () => {
    const dir = makeTmpWorkspace();
    const lines = Array.from({ length: 20 }, (_, i) => `line content ${i + 1}`);
    writeFileSync(join(dir, "big.txt"), lines.join("\n"));
    const tools = createRunnerTools(dir);

    const part1 = await tools.readFile({ path: "big.txt", startLine: 1, endLine: 5 });
    expect(part1).toContain("baris 1-5 dari 20");
    expect(part1).toContain("1: line content 1");
    expect(part1).toContain("5: line content 5");
    expect(part1).toContain("startLine=6");

    const part2 = await tools.readFile({ path: "big.txt", startLine: 6, endLine: 10 });
    expect(part2).toContain("6: line content 6");
    expect(part2).toContain("10: line content 10");
  });

  it("patchFile mendukung edit tunggal, multi-edit atomik, menolak duplikat, dan menjaga file utuh jika gagal", async () => {
    const dir = makeTmpWorkspace();
    writeFileSync(join(dir, "app.js"), "const a = 1;\nconst b = 2;\nconst dup = 0;\nconst dup2 = 0;\n");
    const tools = createRunnerTools(dir);

    // Duplikat ("= 0;") harus ditolak tanpa mengubah file
    const dupErr = await tools.patchFile({ path: "app.js", searchBlock: "= 0;", replaceBlock: "= 9;" });
    expect(dupErr).toMatch(/ambigu.*2 kali/);
    expect(readFileSync(join(dir, "app.js"), "utf8")).toContain("const dup = 0;");

    // Multi-edit dengan pola $& (tidak boleh termakan String.replace special pattern)
    const ok = await tools.patchFile({
      path: "app.js",
      edits: [
        { searchBlock: "const a = 1;", replaceBlock: "const a = '$&';" },
        { searchBlock: "const b = 2;", replaceBlock: "const b = 20;" },
      ],
    });
    expect(ok).toMatch(/Sukses.*2 edit/);
    const updated = readFileSync(join(dir, "app.js"), "utf8");
    expect(updated).toContain("const a = '$&';");
    expect(updated).toContain("const b = 20;");
  });

  it("searchInFiles memakai execFileSync secara aman (metakarakter shell dianggap literal)", async () => {
    const dir = makeTmpWorkspace();
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(join(dir, "node_modules/ignored.js"), "const needle = 1;");
    writeFileSync(join(dir, "main.js"), "const literal = '$(echo INJECTED)';\nconst ok = 1;\n");
    const tools = createRunnerTools(dir);

    const res = await tools.searchInFiles({ keyword: "$(echo INJECTED)", include: "*.js" });
    expect(res).toContain("main.js:1:");
    expect(res).not.toContain("ignored.js");

    const miss = await tools.searchInFiles({ keyword: "needle" });
    expect(miss).toContain("Tidak ditemukan");
  });

  it("findFiles menemukan file berdasarkan glob/nama dan melewati node_modules", async () => {
    const dir = makeTmpWorkspace();
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(dir, "src/auth.test.js"), "");
    writeFileSync(join(dir, "src/index.js"), "");
    writeFileSync(join(dir, "node_modules/pkg/auth.test.js"), "");
    const tools = createRunnerTools(dir);

    const tests = await tools.findFiles({ pattern: "*.test.js" });
    expect(tests).toBe("src/auth.test.js");
  });

  it("buildInitialRepoContext memuat root tree, AGENTS.md, dan git log", () => {
    const dir = makeTmpWorkspace();
    writeFileSync(join(dir, "AGENTS.md"), "Selalu jalankan npm test.");
    writeFileSync(join(dir, "index.js"), "console.log(1);");
    execFileSync("git", ["init"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@e.st"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-m", "chore: init"], { cwd: dir });

    const ctx = buildInitialRepoContext(dir);
    expect(ctx).toContain("AGENTS.md");
    expect(ctx).toContain("Selalu jalankan npm test.");
    expect(ctx).toContain("chore: init");
  });

  it("gitStatus, gitDiff, dan auditDiffQuality mendeteksi slop (conflict, token, TODO stub, @ts-nocheck)", async () => {
    const dir = makeTmpWorkspace();
    writeFileSync(join(dir, "app.ts"), "export const ok = 1;\n");
    execFileSync("git", ["init"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@e.st"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir });

    const tools = createRunnerTools(dir);
    expect(await tools.gitStatus()).toContain("bersih");

    const fakeTok = "ghp_" + "a".repeat(28);
    writeFileSync(
      join(dir, "app.ts"),
      `// @ts-nocheck\nexport const tok = "${fakeTok}";\n<<<<<<< HEAD\nexport function broken() { throw new Error("not implemented"); }\n`
    );
    expect(await tools.gitStatus()).toContain("app.ts");
    expect(await tools.gitDiff({ path: "app.ts" })).toContain("@ts-nocheck");

    const badAudit = auditDiffQuality(dir);
    expect(badAudit.ok).toBe(false);
    expect(badAudit.blocking.some((b) => /conflict marker/i.test(b))).toBe(true);
    expect(badAudit.blocking.some((b) => /token\/secret/i.test(b))).toBe(true);
    expect(badAudit.blocking.some((b) => /stub\/placeholder/i.test(b))).toBe(true);
    expect(badAudit.blocking.some((b) => /@ts-nocheck/i.test(b))).toBe(true);

    writeFileSync(join(dir, "app.ts"), "export const ok = 2;\n");
    expect(auditDiffQuality(dir).ok).toBe(true);
  });
});

describe("AgentSession (GHA runner)", () => {
  beforeEach(() => vi.clearAllMocks());

  function initGitWorkspace() {
    const dir = makeTmpWorkspace();
    writeFileSync(join(dir, "index.js"), "export const x = 1;\n");
    execFileSync("git", ["init"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@e.st"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
    return dir;
  }

  it("mendukung NVIDIA/OpenRouter, paralelisasi read-only tool, doom-loop detector, dan test-gate finishTask", async () => {
    const dir = initGitWorkspace();
    const tools = createRunnerTools(dir);
    let readStart = 0;
    let maxConcurrentReads = 0;
    let activeReads = 0;
    const origRead = tools.readFile;
    tools.readFile = async (args) => {
      readStart++;
      activeReads++;
      maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
      await new Promise((r) => setTimeout(r, 20));
      const out = await origRead(args);
      activeReads--;
      return out;
    };

    let testCalls = 0;
    const runTests = vi.fn(() => {
      testCalls++;
      return testCalls === 1
        ? { ran: true, ok: false, cmd: "npm test", output: "FAIL expected 2 got 1" }
        : { ran: true, ok: true, cmd: "npm test", output: "PASS all tests" };
    });

    let llmStep = 0;
    const fetchMock = vi.fn(async (url, init) => {
      llmStep++;
      // Step 1: NVIDIA returns 429 -> rotates to OpenRouter!
      if (url.includes("integrate.api.nvidia.com")) {
        return new Response("rate limit", { status: 429 });
      }
      const body = JSON.parse(init.body);
      // Validator prompt has JSON schema instruction
      if (typeof body.messages?.[0]?.content === "string" && body.messages[0].content.includes("sistem validator independen")) {
        return new Response(JSON.stringify({
          choices: [{ message: { role: "assistant", content: JSON.stringify({ isComplete: true, reason: "ok" }) } }],
        }), { status: 200 });
      }

      if (llmStep === 2) {
        // Turn 1 (via OpenRouter): call 2 readFile in parallel
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              tool_calls: [
                { id: "c1", type: "function", function: { name: "readFile", arguments: '{"path":"index.js"}' } },
                { id: "c2", type: "function", function: { name: "readFile", arguments: '{"path":"index.js","startLine":1}' } },
              ],
            },
          }],
        }), { status: 200 });
      }
      if (llmStep === 3) {
        // Turn 2: call exact same readFile args twice more to test doom-loop blocking on 3rd repeat + writeFile
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              tool_calls: [
                { id: "d1", type: "function", function: { name: "readFile", arguments: '{"path":"index.js"}' } },
                { id: "d2", type: "function", function: { name: "readFile", arguments: '{"path":"index.js"}' } },
                { id: "w1", type: "function", function: { name: "writeFile", arguments: '{"path":"index.js","content":"export const x = 2;\\n"}' } },
              ],
            },
          }],
        }), { status: 200 });
      }
      if (llmStep === 4) {
        // Turn 3: first finishTask (will fail runTests once!)
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              tool_calls: [
                { id: "f1", type: "function", function: { name: "finishTask", arguments: '{"hasModifications":true,"commitMessage":"fix: x","prTitle":"Fix x"}' } },
              ],
            },
          }],
        }), { status: 200 });
      }
      // Turn 4: after seeing test error, patch & finishTask again (passes!)
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            tool_calls: [
              { id: "f2", type: "function", function: { name: "finishTask", arguments: '{"hasModifications":true,"commitMessage":"fix: x","prTitle":"Fix x"}' } },
            ],
          },
        }],
      }), { status: 200 });
    });

    const session = new AgentSession(
      "ubah x menjadi 2",
      tools,
      async () => {},
      false,
      null,
      {
        cwd: dir,
        retryDelayMs: 0,
        fetchImpl: fetchMock,
        runTests,
        initialRepoContext: "STRUKTUR ROOT:\n[FILE] index.js",
        env: {
          AI_PROVIDERS: "nvidia,openrouter",
          NVIDIA_API_KEY: "nv1",
          NVIDIA_MODELS: "nvidia/nemotron-3.5-super-vl-120b-a12b",
          OPENROUTER_API_KEY: "or1",
          OPENROUTER_MODELS: "openrouter/free",
        },
      }
    );

    const res = await session.start();
    expect(maxConcurrentReads).toBe(2); // read-only parallelized!
    expect(readStart).toBe(3); // 4th identical readFile({"path":"index.js"}) blocked by doom-loop detector (2 in turn1+turn2 + 1 blocked)
    expect(runTests).toHaveBeenCalledTimes(2); // 1st finishTask blocked by failed test, 2nd passed!
    expect(res.commitMessage).toBe("fix: x");
    expect(res._testResult.ok).toBe(true);
    expect(session.history[0].parts[0].text).toContain("STRUKTUR ROOT:");
  });

  it("auditDiff gate memblokir finishTask bila ada @ts-nocheck/stub lalu lolos setelah dibersihkan", async () => {
    const dir = initGitWorkspace();
    const tools = createRunnerTools(dir);
    let step = 0;
    const fetchMock = vi.fn(async (_url, init) => {
      step++;
      const body = JSON.parse(init.body);
      if (typeof body.messages?.[0]?.content === "string" && body.messages[0].content.includes("sistem validator independen")) {
        return new Response(JSON.stringify({
          choices: [{ message: { role: "assistant", content: JSON.stringify({ isComplete: true, reason: "ok" }) } }],
        }), { status: 200 });
      }
      if (step === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              tool_calls: [
                { id: "w1", type: "function", function: { name: "writeFile", arguments: '{"path":"index.js","content":"// @ts-nocheck\\n// TODO: implement\\nexport const x = 2;\\n"}' } },
                { id: "f1", type: "function", function: { name: "finishTask", arguments: '{"hasModifications":true,"commitMessage":"fix: x","prTitle":"Fix x"}' } },
              ],
            },
          }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            tool_calls: [
              { id: "w2", type: "function", function: { name: "writeFile", arguments: '{"path":"index.js","content":"export const x = 2;\\n"}' } },
              { id: "f2", type: "function", function: { name: "finishTask", arguments: '{"hasModifications":true,"commitMessage":"fix: x","prTitle":"Fix x"}' } },
            ],
          },
        }],
      }), { status: 200 });
    });

    const session = new AgentSession("bersihkan", tools, async () => {}, false, null, {
      cwd: dir,
      retryDelayMs: 0,
      fetchImpl: fetchMock,
      env: { AI_PROVIDERS: "nvidia", NVIDIA_API_KEY: "nv1", NVIDIA_MODELS: "m1" },
    });
    const res = await session.start();
    expect(res.commitMessage).toBe("fix: x");
    const sawAuditReject = session.history.some((h) =>
      JSON.stringify(h).includes("AUDIT DIFF GAGAL")
    );
    expect(sawAuditReject).toBe(true);
  });

  it("Lead AgentSession dapat memanggil spawnSubagents secara paralel (read-only) lalu mengedit file & finishTask", async () => {
    const dir = initGitWorkspace();
    writeFileSync(join(dir, "a.js"), "export const a = 'alpha';\n");
    writeFileSync(join(dir, "b.js"), "export const b = 'beta';\n");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-m", "add a and b"], { cwd: dir });

    const tools = createRunnerTools(dir);
    let activeWorkers = 0;
    let maxConcurrentWorkers = 0;
    const origRead = tools.readFile;
    tools.readFile = async (args) => {
      activeWorkers++;
      maxConcurrentWorkers = Math.max(maxConcurrentWorkers, activeWorkers);
      await new Promise((r) => setTimeout(r, 25));
      const out = await origRead(args);
      activeWorkers--;
      return out;
    };

    const fetchMock = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      const sys = body.messages?.[0]?.content || "";
      if (sys.includes("sistem validator independen") || sys === "") {
        // Validator call puts prompt in messages[0] (role user)
        if (String(body.messages?.[0]?.content || "").includes("sistem validator independen")) {
          return new Response(JSON.stringify({
            choices: [{ message: { role: "assistant", content: JSON.stringify({ isComplete: true, reason: "ok" }) } }],
          }), { status: 200 });
        }
      }

      // Sub-agent prompts contain 'sub-agent lokal'
      if (sys.includes("sub-agent lokal")) {
        const userGoal = body.messages?.[1]?.content || "";
        const target = userGoal.includes("a.js") ? "a.js" : "b.js";
        const hasToolResult = body.messages.some((m) => m.role === "tool");
        // Verify child does NOT receive writeFile or spawnSubagents
        const childToolNames = (body.tools || []).map((t) => t.function.name);
        expect(childToolNames).not.toContain("writeFile");
        expect(childToolNames).not.toContain("spawnSubagents");
        if (!hasToolResult) {
          return new Response(JSON.stringify({
            choices: [{
              message: {
                role: "assistant",
                tool_calls: [{ id: "r1", type: "function", function: { name: "readFile", arguments: JSON.stringify({ path: target }) } }],
              },
            }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          choices: [{ message: { role: "assistant", content: `Temuan dari ${target}: OK` } }],
        }), { status: 200 });
      }

      // Lead agent turns
      const hasSubagentResult = body.messages.some((m) => m.role === "tool" && String(m.content).includes("Temuan dari a.js"));
      const hasWriteResult = body.messages.some((m) => m.role === "tool" && String(m.content).includes("berhasil ditulis"));
      if (!hasSubagentResult) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              tool_calls: [{
                id: "s1",
                type: "function",
                function: {
                  name: "spawnSubagents",
                  arguments: JSON.stringify({
                    tasks: [
                      { role: "explorer", goal: "Baca a.js", model_tier: "fast" },
                      { role: "explorer", goal: "Baca b.js", model_tier: "fast" },
                    ],
                  }),
                },
              }],
            },
          }],
        }), { status: 200 });
      }
      if (!hasWriteResult) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              tool_calls: [{
                id: "w1",
                type: "function",
                function: { name: "writeFile", arguments: '{"path":"index.js","content":"export const x = 9;\\n"}' },
              }],
            },
          }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            tool_calls: [{
              id: "f1",
              type: "function",
              function: { name: "finishTask", arguments: '{"hasModifications":true,"commitMessage":"feat: combine findings","prTitle":"Combine findings"}' },
            }],
          },
        }],
      }), { status: 200 });
    });

    const session = new AgentSession("gabungkan a.js dan b.js", tools, async () => {}, false, null, {
      cwd: dir,
      retryDelayMs: 0,
      fetchImpl: fetchMock,
      env: { AI_PROVIDERS: "nvidia", NVIDIA_API_KEY: "nv1", NVIDIA_MODELS: "nvidia/nemotron-3.5-super-vl-120b-a12b,nvidia/nemotron-3.5-lightning-30b-a3b" },
    });

    const res = await session.start();
    expect(maxConcurrentWorkers).toBe(2);
    expect(res.commitMessage).toBe("feat: combine findings");
  });
});
