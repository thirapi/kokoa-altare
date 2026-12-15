import { execSync, execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { AgentSession } from "./runner-gemini.js";
import { createRunnerTools, buildInitialRepoContext, auditDiffQuality } from "./runner-tools.js";
import { webSearch, webFetch } from "../src/services/search.js";
import { sanitizedChildEnv } from "../src/utils/sanitized-env.js";
import { ownerIdentity, withCoAuthor, withPrFooter } from "../src/utils/attribution.js";
import { runProjectVerification, testReportMarkdown } from "../src/utils/project-tests.js";
import { splitIntoChunks } from "../src/utils/formatter.js";

// Atribusi ala Claude Code: commit atas nama pemilik, Cocoa sebagai co-author.
const OWNER = ownerIdentity(process.env);
function setGitIdentity() {
  execFileSync("git", ["config", "user.name", OWNER.name]);
  execFileSync("git", ["config", "user.email", OWNER.email]);
}

const {
  TARGET_REPO,
  INSTRUCTION,
  CHAT_ID,
  GLOBAL_WORKER_PAT,
  TELEGRAM_BOT_TOKEN,
  WORKER_URL,
  CONTEXT_ID,
  MODE,
  TARGET_BRANCH,
  PR_NUMBER,
  RUNNER_SECRET,
} = process.env;

if (!RUNNER_SECRET) {
  console.error("RUNNER_SECRET belum diset — callback ke Worker akan ditolak (401).");
}
const RUNNER_AUTH = `Bearer ${RUNNER_SECRET || ""}`;

const isAnalysisMode = MODE === "analysis";

// JANGAN PERNAH menyimpan/mengirim token mentah ke Worker/SQLite/Telegram.
// Error git sering menyertakan remote URL berisi PAT — redact sebelum keluar.
function redactSecrets(value) {
  const redactStr = (s) =>
    String(s)
      .replace(/x-access-token:[^@\s"']+@/g, "x-access-token:***@")
      .replace(/gh[pousr]_[A-Za-z0-9_]+/g, "***")
      .replace(/github_pat_[A-Za-z0-9_]+/g, "***");
  if (typeof value === "string") return redactStr(value);
  try {
    return JSON.parse(redactStr(JSON.stringify(value)));
  } catch {
    return value;
  }
}

// Penanda bahwa hasil akhir sudah dilaporkan — dibaca langkah "Notify failure"
// di workflow agar user tidak dapat dua pesan gagal untuk satu run.
const REPORTED_MARKER = path.join(process.env.RUNNER_TEMP || "/tmp", "kokoa-reported");

async function workerCallback(type, data) {
  if (!WORKER_URL) return false;
  if (type === "workflow_result" || type === "analysis_result") {
    try { fs.writeFileSync(REPORTED_MARKER, type); } catch (_) {}
  }
  try {
    const res = await fetch(`${WORKER_URL}/api/runner-callback`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: RUNNER_AUTH,
      },
      body: JSON.stringify({ chat_id: CHAT_ID, type, data: redactSecrets(data) }),
      signal: AbortSignal.timeout(15000),
    });
    return res.ok;
  } catch (e) {
    console.error("Worker callback error:", e.message);
    return false;
  }
}

process.on("unhandledRejection", async (reason) => {
  console.error("UNHANDLED REJECTION:", reason);
  await workerCallback("workflow_result", {
    status: "failed",
    repo: TARGET_REPO,
    error: `Unhandled Rejection: ${reason?.message || reason}`,
    instruction: INSTRUCTION || "",
  });
  process.exit(1);
});

process.on("uncaughtException", async (err) => {
  console.error("UNCAUGHT EXCEPTION:", err);
  await workerCallback("workflow_result", {
    status: "failed",
    repo: TARGET_REPO,
    error: `Uncaught Exception: ${err.message}`,
    instruction: INSTRUCTION || "",
  });
  process.exit(1);
});

async function sendTelegramUpdate(message, parseMode = "Markdown") {
  if (!TELEGRAM_BOT_TOKEN || !CHAT_ID) return null;
  const chunks = splitIntoChunks(String(message || ""), 3900);
  let lastMsg = null;
  for (const chunk of chunks) {
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
    try {
      const payload = { chat_id: CHAT_ID, text: chunk };
      if (parseMode) payload.parse_mode = parseMode;
      let res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok && parseMode) {
        res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: CHAT_ID, text: chunk }),
          signal: AbortSignal.timeout(15000),
        });
      }
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data?.result) lastMsg = data.result;
      }
    } catch (error) {
      console.error("Telegram Error:", error.message || error);
    }
  }
  return lastMsg;
}

function createProgressReporter(repoLabel) {
  let messageId = null;
  let lastEditAt = 0;
  let stepCount = 0;
  const recent = [];

  return {
    async start(initialText) {
      const sent = await sendTelegramUpdate(initialText);
      messageId = sent?.message_id ?? null;
      lastEditAt = Date.now();
    },
    async update(statusText) {
      stepCount++;
      recent.push(`• ${statusText}`);
      if (recent.length > 4) recent.shift();
      if (!TELEGRAM_BOT_TOKEN || !CHAT_ID || !messageId) return;
      const now = Date.now();
      if (now - lastEditAt < 4000) return;
      lastEditAt = now;
      const text = `Mengerjakan ${repoLabel} (langkah ${stepCount}):\n${recent.join("\n")}`.slice(0, 3800);
      try {
        await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/editMessageText`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: CHAT_ID, message_id: messageId, text }),
          signal: AbortSignal.timeout(8000),
        });
      } catch (_) {}
    },
  };
}

async function fetchContext() {
  if (!WORKER_URL || !CONTEXT_ID) return null;
  try {
    const res = await fetch(`${WORKER_URL}/api/context/${CONTEXT_ID}`, {
      headers: { Authorization: RUNNER_AUTH },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    console.error("Fetch context error:", e.message);
    return null;
  }
}

function stubBranchName(instruction) {
  const hash = crypto.createHash("sha256").update(instruction).digest("hex").slice(0, 7);
  const words = instruction
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 2)
    .slice(0, 3)
    .join("-");
  return `kokoa/${words || "task"}-${hash}`;
}

function buildAuthUrl(originUrl, pat) {
  const encoded = encodeURIComponent(pat || "");
  if (originUrl.includes("@github.com/")) {
    return originUrl.replace(/https:\/\/[^@]+@github\.com\//, `https://x-access-token:${encoded}@github.com/`);
  }
  return originUrl.replace("https://github.com/", `https://x-access-token:${encoded}@github.com/`);
}

function remoteBranchExists(authUrl, branch) {
  try {
    const output = execSync(`git ls-remote --heads ${authUrl} ${branch}`, { encoding: "utf8", stdio: "pipe" });
    return output.trim().length > 0;
  } catch { return false; }
}

function assertWriteAccess(authUrl, repo) {
  try {
    execSync(`git ls-remote --heads ${authUrl} HEAD`, { encoding: "utf8", stdio: "pipe" });
  } catch (e) {
    const stderr = ((e.stderr || "") + (e.stdout || "")).toString();
    if (/invalid username|authentication failed|403|permission/i.test(stderr)) {
      throw new Error(
        `Push access ditolak untuk repo ${repo}. GLOBAL_WORKER_PAT tidak valid / tidak punya akses write ke repo target. ` +
        `Clone repo publik tetap bisa jalan anonim, tapi push butuh PAT dengan scope contents:write + pull-requests:write (classic: repo + workflow) dan akses ke ${repo}. ` +
        `Cek Secrets GLOBAL_WORKER_PAT, expiry, dan akses repo-nya. Detail: ${stderr.trim().slice(0, 300)}`
      );
    }
    throw e;
  }
}

function ensureDefaultGitignore() {
  const gitignorePath = ".gitignore";
  const defaults = [
    "node_modules/", "dist/", "build/", ".next/", ".astro/", ".nuxt/", "out/",
    "*.log", ".DS_Store", ".env", ".env.local", ".env.production", ".env.development",
    "server", "*.exe", "*.out", "*.test",
  ];
  let currentContent = "";
  if (fs.existsSync(gitignorePath)) {
    currentContent = fs.readFileSync(gitignorePath, "utf8");
  }
  const lines = currentContent.split("\n").map((l) => l.trim());
  const toAdd = defaults.filter((item) => !lines.includes(item));
  if (toAdd.length > 0) {
    console.log("Menambahkan aturan default ke .gitignore...");
    const appendText = (currentContent && !currentContent.endsWith("\n") ? "\n" : "") +
      "\n# Default ignores added by Kokoa Executor\n" +
      toAdd.join("\n") + "\n";
    fs.appendFileSync(gitignorePath, appendText, "utf8");
  }
}

async function main() {
  const safeInstruction = String(INSTRUCTION || "");
  const contextData = await fetchContext();

  if (GLOBAL_WORKER_PAT) {
    process.env.GITHUB_TOKEN = GLOBAL_WORKER_PAT;
    process.env.GH_TOKEN = GLOBAL_WORKER_PAT;
  }

  const reporter = createProgressReporter(TARGET_REPO || "repo");
  if (isAnalysisMode) {
    await reporter.start(`aku lagi baca repo \`${TARGET_REPO}\` nih, bentar ya...`);
  } else {
    await reporter.start(`aku udah mulai ngerjain ya!\n\nrepo: \`${TARGET_REPO}\`\n\n${safeInstruction.slice(0, 1500)}`);
  }

  try {
    const workDir = path.join(process.cwd(), "target_workspace");
    const repoUrl = `https://x-access-token:${GLOBAL_WORKER_PAT}@github.com/${TARGET_REPO}.git`;

    console.log("Cloning...");
    if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });

    try {
      execSync(`git clone ${repoUrl} ${workDir}`, { stdio: "pipe" });
      process.chdir(workDir);
    } catch (error) {
      const stderr = (error.stderr || "").toString();
      if (stderr.includes("not found")) {
        console.log(`Repo ${TARGET_REPO} tidak ditemukan. Membuat repo baru...`);
        await sendTelegramUpdate(`repo \`${TARGET_REPO}\` belum ada nih. aku buatkan yang baru dulu ya...`);

        fs.mkdirSync(workDir, { recursive: true });
        process.chdir(workDir);
        execSync("git init");
        try { execSync("git checkout -b main"); } catch (_) {}

        setGitIdentity();
        fs.writeFileSync("README.md", `# ${TARGET_REPO}\n\nRepository automatically created by Kokoa Dev Agent.`);
        execSync("git add README.md");
        execFileSync("git", ["commit", "-m", withCoAuthor("chore: initial commit", process.env)]);
        execSync(`gh repo create ${TARGET_REPO} --public --source=. --remote=origin --push`);
        await sendTelegramUpdate(`repo \`${TARGET_REPO}\` udah berhasil dibuat! lanjut ngerjain instruksinya ya...`);
      } else {
        throw error;
      }
    }

    setGitIdentity();

    if (!isAnalysisMode) {
      const originCheck = execSync("git config --get remote.origin.url", { encoding: "utf8" }).trim();
      assertWriteAccess(buildAuthUrl(originCheck, GLOBAL_WORKER_PAT), TARGET_REPO);
    }

    ensureDefaultGitignore();

    let continuingBranch = null;
    let prReviewContext = "";
    if (!isAnalysisMode) {
      let desiredBranch = String(TARGET_BRANCH || "").trim();
      if (PR_NUMBER) {
        try {
          const prRaw = execFileSync(
            "gh",
            ["pr", "view", String(PR_NUMBER), "--json", "headRefName,title,comments,reviews"],
            { encoding: "utf8", stdio: "pipe", timeout: 15000 }
          );
          const prInfo = JSON.parse(prRaw || "{}");
          if (!desiredBranch && prInfo.headRefName) desiredBranch = prInfo.headRefName;
          const commentLines = [];
          for (const r of (prInfo.reviews || []).slice(-10)) {
            if (r.body || r.state) commentLines.push(`- [Review ${r.state || ""}] ${r.author?.login || "reviewer"}: ${String(r.body || "").slice(0, 500)}`);
          }
          for (const c of (prInfo.comments || []).slice(-15)) {
            if (c.body) commentLines.push(`- ${c.author?.login || "commenter"}: ${String(c.body).slice(0, 500)}`);
          }
          if (commentLines.length > 0 || prInfo.title) {
            prReviewContext = `KONTEKS PR #${PR_NUMBER} (${prInfo.title || ""}):\n${commentLines.join("\n") || "(tidak ada komentar)"}`;
          }
        } catch (e) {
          console.warn(`Gagal baca info PR #${PR_NUMBER}:`, e.message);
        }
      }
      if (desiredBranch) {
        const originCheck = execSync("git config --get remote.origin.url", { encoding: "utf8" }).trim();
        const checkAuthUrl = buildAuthUrl(originCheck, GLOBAL_WORKER_PAT);
        if (remoteBranchExists(checkAuthUrl, desiredBranch)) {
          execFileSync("git", ["fetch", checkAuthUrl, desiredBranch], { stdio: "pipe" });
          execFileSync("git", ["checkout", "-B", desiredBranch, "FETCH_HEAD"], { stdio: "pipe" });
          continuingBranch = desiredBranch;
          console.log(`Melanjutkan pekerjaan pada branch yang sudah ada: ${continuingBranch}`);
        }
      }
    }

    const toolHandlers = createRunnerTools(process.cwd(), {
      webSearchFn: webSearch,
      webFetchFn: webFetch,
    });
    const baseRepoCtx = buildInitialRepoContext(process.cwd());
    const initialRepoContext = [baseRepoCtx, prReviewContext].filter(Boolean).join("\n\n");

    const agent = new AgentSession(
      safeInstruction,
      toolHandlers,
      async (statusMsg) => {
        await reporter.update(statusMsg);
        await workerCallback("memory", { key: "workflow_progress", value: statusMsg });
      },
      isAnalysisMode,
      contextData,
      {
        cwd: process.cwd(),
        initialRepoContext,
        auditDiff: () => auditDiffQuality(process.cwd()),
        runTests: () => runProjectVerification({ env: sanitizedChildEnv() }),
      }
    );

    console.log(`Memulai Agent Loop (mode: ${isAnalysisMode ? "analysis" : "code"})...`);
    const result = await agent.start();

    if (!result) {
      throw new Error("Agent selesai tapi tidak memberikan result final.");
    }

    if (isAnalysisMode) {
      const analysisText = result.analysis || result.prBody || "gak ada hasil analisis yang dikasih.";
      await workerCallback("analysis_result", {
        repo: TARGET_REPO,
        instruction: safeInstruction,
        analysis: analysisText,
      });
      await sendTelegramUpdate(`Analisis untuk \`${TARGET_REPO}\` selesai:\n\n${analysisText}`);
      return;
    }

    console.log("Agent selesai. Mengecek hasil verifikasi repo...");
    const testResult = result._testResult || runProjectVerification({ env: sanitizedChildEnv() });
    if (testResult.ran) {
      const stepSummary = Array.isArray(testResult.steps) && testResult.steps.length > 0
        ? testResult.steps.map((s) => `${s.name} ${s.ok ? "lulus" : "GAGAL"}`).join(", ")
        : `\`${testResult.cmd}\``;
      await sendTelegramUpdate(
        testResult.ok
          ? `verifikasi repo lulus (${stepSummary})`
          : `verifikasi repo GAGAL (${stepSummary}) — PR aku buka sebagai draft biar kamu cek dulu`
      );
    }

    console.log("Mengecek perubahan git...");
    execSync("git add .");
    const status = execSync("git status --porcelain", { encoding: "utf8" });

    if (status.trim()) {
      const { commitMessage, prTitle, prBody } = result;
      const commitMsg = withCoAuthor(commitMessage || "feat: update", process.env);

      const originUrl = execSync("git config --get remote.origin.url", { encoding: "utf8" }).trim();
      const authUrl = buildAuthUrl(originUrl, GLOBAL_WORKER_PAT);
      const branchName = continuingBranch || stubBranchName(safeInstruction);

      await workerCallback("memory", { key: "last_workflow_repo", value: TARGET_REPO });
      await workerCallback("memory", { key: "last_workflow_instruction", value: safeInstruction });

      if (continuingBranch) {
        execFileSync("git", ["commit", "-m", commitMsg]);
        execSync(`git push ${authUrl} ${branchName}`, { stdio: "pipe" });
        await sendTelegramUpdate(`revisi sudah aku push ke branch \`${branchName}\`${PR_NUMBER ? ` (PR #${PR_NUMBER})` : ""} — PR yang ada otomatis ter-update!`);
        await workerCallback("workflow_result", {
          status: "success",
          repo: TARGET_REPO,
          branch: branchName,
          instruction: safeInstruction,
        });
      } else {
        const alreadyExists = remoteBranchExists(authUrl, branchName);
        if (alreadyExists) {
          execSync(`git fetch origin ${branchName}`, { stdio: "pipe" });
          execSync(`git checkout ${branchName}`, { stdio: "pipe" });
          execSync(`git rebase main`, { stdio: "pipe" });
          execFileSync("git", ["commit", "--allow-empty", "-m", commitMsg]);
          execSync(`git push ${authUrl} ${branchName} --force-with-lease`, { stdio: "pipe" });
          await sendTelegramUpdate(`branch \`${branchName}\` udah aku update! PR yang ada bakal ke-update otomatis.`);
          await workerCallback("workflow_result", {
            status: "success",
            repo: TARGET_REPO,
            branch: branchName,
            instruction: safeInstruction,
          });
        } else {
          execSync(`git checkout -b ${branchName}`);
          execFileSync("git", ["commit", "-m", commitMsg]);
          execSync(`git push ${authUrl} ${branchName}`, { stdio: "pipe" });

          const baseBody = prBody || `**Kokoa Dev Agent Report**\n\n**Original Instruction:**\n${safeInstruction}`;
          const finalPrBody = withPrFooter(`${baseBody}\n\n${testReportMarkdown(testResult)}`);
          const prArgs = [
            "pr", "create",
            "--title", prTitle || branchName.replace(/^kokoa\//, ""),
            "--body", finalPrBody,
            "--head", branchName,
            "--base", "main",
          ];
          if (testResult.ran && !testResult.ok) prArgs.push("--draft");
          const prUrl = execFileSync("gh", prArgs, { encoding: "utf8" }).trim();

          await sendTelegramUpdate(`branch \`${branchName}\` + PR baru udah dibuat!\n${prUrl}`);
          await workerCallback("workflow_result", {
            status: "success",
            repo: TARGET_REPO,
            pr_url: prUrl,
            branch: branchName,
            instruction: safeInstruction,
          });
        }
      }
    } else {
      await sendTelegramUpdate("selesai! kayaknya ga ada kode yang perlu diubah deh.");
      await workerCallback("workflow_result", {
        status: "no_changes",
        repo: TARGET_REPO,
        instruction: safeInstruction,
      });
    }
  } catch (error) {
    console.error("Fatal Error:", error);
    await workerCallback("workflow_result", {
      status: "failed",
      repo: TARGET_REPO,
      error: error.message,
      instruction: safeInstruction,
    });
    await sendTelegramUpdate(`waduh, ada kendala di \`${TARGET_REPO}\`: ${String(error.message || error).slice(0, 300)}`);
    process.exit(1);
  }
}

main();
