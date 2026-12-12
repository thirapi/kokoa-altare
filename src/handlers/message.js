import { MAX_HISTORY, MAX_AGENT_ITERATIONS, EXECUTION_TIMEOUT, AGENT_ITERATION_TIMEOUT, WORKER_PROGRESS_DELAY_MS } from "../config.js";
import { buildProviderConfigs, preferLightModels } from "../agent/providers.js";
// Diekspor ulang untuk kompatibilitas (agent-server, remote-job, webhook, evals).
export { buildProviderConfigs };
import { prepareMediaPart } from "../services/media.js";
import {
  sendTelegramAction,
  sendTelegramMessage,
  deleteTelegramMessage,
} from "../services/telegram.js";
import { executeTool, dispatchRepo } from "../tools/executor.js";
import { runHarnessToolCall, isWriteTool, modifiesRepoFiles } from "../tools/harness.js";
import { validateToolArgs, isReadOnlyTool } from "../agent/registry.js";
import { detectScope, extractLatestUserText, recentUserTexts, isRepoTool } from "../agent/scope.js";
import { resolveAgentMode } from "../agent/mode.js";
import { chooseRuntime, shouldRetryRemote, isSmallTalk } from "../agent/route.js";
import { createTracer, summarizeArgs, traceStatus } from "../agent/trace.js";
import { independentReview, findPRDiff } from "../agent/reviewer.js";
import { wrapUntrusted, taintsSession, EXTERNAL_WRITE_TOOLS } from "../agent/injection.js";
import {
  needsApproval, toolCallKey, ApprovalPending, prDiffReviewedBefore,
  saveApproval, stripMediaForSnapshot, approvalButtons, approvalPromptText,
} from "../agent/approval.js";
import { isTransientNetworkError, noFinalTextMessage, sleep } from "../utils/net.js";
import { markdownToRichHtml } from "../utils/formatter.js";
import { shuffleArray } from "../utils/array.js";
import { logError } from "../utils/logger.js";
import {
  getHistory,
  addHistory,
  trimHistory,
  clearHistory,
  saveGHAContext,
  getTasks,
  getAllMemories,
  acquireChatLock,
  releaseChatLock,
  saveTaskTrace,
} from "../db/index.js";
import { callGitHubAPI } from "../services/github.js";
import { webSearch, webFetch } from "../services/search.js";

function envNumber(env, key) {
  const n = Number(env?.[key]);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export async function runAgentLoop(currentContents, env, chatId, userPrompt, providerConfigs, history, startTime, options = {}) {
  // Default = batas Cloudflare Worker; host Altare (tanpa batas platform) menaikkannya lewat env.
  const maxTime = options.executionTimeout || envNumber(env, "EXECUTION_TIMEOUT_MS") || EXECUTION_TIMEOUT;
  const iterTimeout = options.iterationTimeout || envNumber(env, "AGENT_ITERATION_TIMEOUT_MS") || AGENT_ITERATION_TIMEOUT;
  const maxIterations = envNumber(env, "MAX_AGENT_ITERATIONS") || MAX_AGENT_ITERATIONS;
  const execTool = options.toolExecutor || executeTool;
  let iteration = 0;
  let finalText = null;
  const failedProviders = new Set();
  let lastError = null;
  let escalationHinted = false;
  let escalationTriggered = false;
  // Hitung stall-retry: seluruh provider gagal murni karena jaringan (RST massal).
  // Berbeda dengan retry cepat per-request (2-5 detik, untuk blip): di sini kita
  // menunggu TIME_WAIT NAT clear (~45 detik, lihat docs/features.md §5.8).
  // Hanya di Spaces (budget 240 detik); di Worker wall-clock 30 detik tidak muat.
  let networkStallRetries = 0;
  const MAX_STALL_RETRIES = 2;
  const STALL_SLEEP_MS = 45000;
  const toolCache = new Map();
  let selfReflectionRun = false;
  let filesModified = false;
  const isSpaces = !!env.IS_SPACES;
  const agentMode = await resolveAgentMode(env, chatId).catch(() => 'build');
  // Scope pesan terakhir: 'general' = permintaan umum (bukan kode/repo).
  // Dipakai untuk hard-block tool repo di bawah (anti context-bleed).
  // 'continue' (pesan pendek spt "lanjutkan") TIDAK diblokir — itu lanjutan topik sebelumnya.
  const loopScope = detectScope(userPrompt || extractLatestUserText(currentContents), recentUserTexts(currentContents, 4));
  const resume = options.resume || null;
  if (resume?.contents) {
    currentContents = resume.contents;
  }
  if (resume && !startTime) startTime = Date.now();
  // Resume: eksekusi/tolak pending tool call DULU sebelum loop lanjut,
  // karena model tidak akan mengulang functionCall yang sudah ada di contents.
  let grantedToolFailure = null;
  // Taint: true setelah membaca konten web / konten berpola injeksi di loop ini.
  let tainted = false;
  const tracer = options.tracer || createTracer();
  if (resume?.pendingTool) tracer.add("resume", resume.pendingTool.tool, { note: resume.grantedKey ? "disetujui" : "dibatalkan" });
  if (resume?.pendingTool && !resume.settledPending) {
    resume.settledPending = true;
    const { tool: pTool, args: pArgs, key: pKey } = resume.pendingTool;
    let pResult;
    if (resume.grantedKey && resume.grantedKey === pKey) {
      console.log(`[Approval] Executing granted tool ${pTool} on resume`);
      const tGranted = Date.now();
      const res = await runHarnessToolCall(pTool, pArgs || {}, env, chatId, toolCache, { toolExecutor: execTool });
      tracer.add("tool", pTool, { ok: res.ok, ms: Date.now() - tGranted, args: summarizeArgs(pArgs), error: res.ok ? undefined : String(res.error).slice(0, 160) });
      pResult = res.ok ? res.result : { error: res.error };
      if (!res.ok) {
        const perm = /\b(403|404)\b|Resource not accessible|Must have admin rights/i.test(res.error)
          ? " (kemungkinan akun bot tidak punya izin write di repo ini)" : "";
        grantedToolFailure = `⚠️ ${pTool} yang kamu setujui GAGAL dijalankan: ${String(res.error).slice(0, 200)}${perm}`;
      }
      if (modifiesRepoFiles(pTool)) filesModified = true;
    } else {
      console.log(`[Approval] Denied tool ${pTool} on resume`);
      pResult = { error: "user membatalkan tool ini. jelaskan secara singkat, tawarkan alternatif, dan jangan panggil lagi tool yang sama." };
    }
    currentContents.push({
      role: "function",
      parts: [{ functionResponse: { name: pTool, response: { content: pResult } } }],
    });
  }

  // Progress live dinonaktifkan (hasil dikirim via proxy/polling). Disimpan sebagai no-op
  // agar pemanggil di bawah tidak perlu diubah.
  async function sendProgress() {}

  function truncateToolResult(result, maxChars = 15000) {
    if (result === null || result === undefined) return result;
    if (typeof result === 'string') {
      if (result.length > maxChars) {
        return result.slice(0, maxChars) + "\n\n... [Hasil dipotong karena terlalu panjang] ...";
      }
      return result;
    }
    if (typeof result === 'object') {
      const cloned = { ...result };
      let wasTruncated = false;
      if (typeof cloned.content === 'string' && cloned.content.length > maxChars) {
        cloned.content = cloned.content.slice(0, maxChars) + "\n\n... [Isi file dipotong karena terlalu panjang] ...";
        wasTruncated = true;
      }
      if (typeof cloned.stdout === 'string' && cloned.stdout.length > maxChars) {
        cloned.stdout = cloned.stdout.slice(0, maxChars) + "\n\n... [Stdout dipotong karena terlalu panjang] ...";
        wasTruncated = true;
      }
      if (typeof cloned.stderr === 'string' && cloned.stderr.length > maxChars) {
        cloned.stderr = cloned.stderr.slice(0, maxChars) + "\n\n... [Stderr dipotong karena terlalu panjang] ...";
        wasTruncated = true;
      }
      if (wasTruncated) {
        cloned.is_truncated = true;
        return cloned;
      }
      try {
        const serialized = JSON.stringify(cloned);
        if (serialized.length > maxChars * 1.5) {
          return {
            warning: "Hasil tool terlalu panjang untuk ditampilkan sepenuhnya.",
            content: serialized.slice(0, maxChars) + "\n\n... [Output JSON dipotong] ...",
            is_truncated: true
          };
        }
      } catch (_) {}
      return cloned;
    }
    return result;
  }

  // Tools that mutate state must NOT be cached (read-after-write must be fresh)
  const WRITE_TOOLS = new Set([
    'createOrUpdateFile', 'deleteFile', 'createGitHubIssue', 'createIssueComment',
    'createPullRequest', 'mergePullRequest', 'updateIssueState', 'updatePRState',
    'addLabels', 'assignUser', 'remember', 'forget', 'createTaskPlan',
    'updateTaskStatus', 'clearTaskPlan', 'setReminder', 'deleteReminder',
    'triggerDeveloperWorkflow',
  ]);

  if (!startTime) startTime = Date.now();

  // Penanda untuk pemanggil: boleh-tidaknya tugas diulang di runtime lain (Spaces)
  // setelah Worker kehabisan waktu. Hanya aman kalau belum ada tool yang mengubah state.
  let stateMutated = false;
  const timeoutError = (cause) => {
    const err = new Error(
      "duh, sori ya prosesnya kelamaan nih, keburu kehabisan batas waktu. coba pecah pertanyaannya biar lebih simpel aja ya!",
    );
    err.code = 'EXECUTION_TIMEOUT';
    err.stateMutated = stateMutated;
    err.trace = tracer.events;
    if (cause) err.cause = cause;
    return err;
  };

  while (iteration < maxIterations) {
    iteration++;

    if (Date.now() - startTime > maxTime) {
      throw timeoutError();
    }

    let response = null;
    let providerUsed = null;
    lastError = null;

    providerSweep: while (true) {
    for (const provider of providerConfigs) {
      if (failedProviders.has(provider.name)) continue;
      if (Date.now() - startTime > maxTime) break;

      const { name, keys, models, callAI } = provider;
      const blacklistedModels = new Set();
      const blacklistedKeysGlobal = new Set();
      const blacklistedKeysPerModel = new Set();
      let globalFailures = 0;

      const cooldownStatuses = await Promise.all(
        keys.map(async (key) => {
          const keyShort = key.slice(-6);
          const isGloballyDown = await env.CHAT_HISTORY.get(`cooldown:${keyShort}`);
          return { key, isGloballyDown: !!isGloballyDown };
        })
      );
      const kvCooldownedKeys = new Set(
        cooldownStatuses.filter(item => item.isGloballyDown).map(item => item.key)
      );

      // Model yang baru saja timeout (lambat) dilewati beberapa menit, kecuali semuanya lambat.
      const slowFlags = await Promise.all(models.map((m) => env.CHAT_HISTORY.get(`slow_model:${name}:${m}`).catch(() => null)));
      const notSlow = models.filter((_, i) => !slowFlags[i]);
      let activeModels = (notSlow.length ? notSlow : models).filter((m) => !blacklistedModels.has(m));
      if (activeModels.length === 0) continue;

      outerLoop: for (const model of activeModels) {
        if (Date.now() - startTime > maxTime) break outerLoop;

        const availableKeys = [];
        for (const key of keys) {
          const isLocallyDown = blacklistedKeysPerModel.has(`${model}:${key}`);
          const isGloballyDown = blacklistedKeysGlobal.has(key) || kvCooldownedKeys.has(key);
          if (!isLocallyDown && !isGloballyDown) {
            availableKeys.push(key);
            if (availableKeys.length >= 3) break;
          }
        }

        if (availableKeys.length === 0) continue;

        const shuffledKeys = shuffleArray(availableKeys);

        let consecutiveFailures = 0;
        const MAX_FAILURES_BEFORE_SKIP = 2;

        for (const key of shuffledKeys) {
          if (Date.now() - startTime > maxTime) break outerLoop;

          const keyShort = key.slice(-6);
          const tCall = Date.now();
          try {
            const cleanContents = currentContents.map(c => {
              const { _selfReflection, ...rest } = c;
              return rest;
            });
            const fetchPromise = callAI(model, key, cleanContents, env, chatId);
            const timeoutPromise = new Promise((_, reject) =>
              setTimeout(() => reject(new Error("TIMEOUT_TRIGGER: Request Timeout")), iterTimeout)
            );

            response = await Promise.race([fetchPromise, timeoutPromise]);
            if (response) {
              providerUsed = name;
              const calls = (response.candidates?.[0]?.content?.parts || []).filter((p) => p.functionCall).map((p) => p.functionCall.name);
              tracer.add("llm", `${name}/${model}`, { ok: true, ms: Date.now() - tCall, note: calls.length ? `→ ${calls.join(", ")}` : "→ teks" });
              break outerLoop;
            }
          } catch (rawErr) {
            // Nilai yang dilempar tidak selalu Error (mis. reject() tanpa argumen) —
            // normalisasi agar err.message selalu string (penyebab TypeError ".includes").
            const err = rawErr instanceof Error ? rawErr : new Error(String(rawErr ?? "unknown error"));
            console.error(`[${name}] Error model ${model} [key #${keys.indexOf(key) + 1}]:`, err.message);
            tracer.add("llm", `${name}/${model}`, { ok: false, ms: Date.now() - tCall, error: String(err.message).slice(0, 160) });
            lastError = err;
            globalFailures++;

            if (globalFailures >= 3) {
              break outerLoop;
            }

            const errMsg = String(err.message || "");

            // Jaringan transient (NAT HF me-RST TLS) = BUKAN salah key/model.
            // Jangan blacklist/cooldown (itu menghukum key sehat 60 detik);
            // langsung coba key berikutnya. Retry 3x di fetch sudah gagal
            // semua sebelum sampai sini.
            if (isTransientNetworkError(errMsg)) {
              console.warn(`[${name}] transient network, failover cepat tanpa cooldown`);
              continue;
            }

            if (errMsg.includes("503") || errMsg.includes("UNAVAILABLE") || errMsg.includes("SERVICE_UNAVAILABLE")) {
              blacklistedModels.add(model);
              break;
            }

            // Kuota Gemini free-tier itu per-MODEL-per-project (lihat quotaId
            // GenerateRequestsPerDayPerProjectPerModel): ganti key tidak membantu,
            // semua key 429 juga. Langsung skip modelnya agar tidak membakar iterasi
            // dan tidak menendang seluruh provider (model lain masih punya kuota sendiri).
            if (name === 'gemini' && (errMsg.includes("RESOURCE_EXHAUSTED") || errMsg.includes("429"))) {
              blacklistedModels.add(model);
              break;
            }

            // Timeout = model sedang lambat (mis. gemini-3.6-flash), bukan key yang salah.
            // Ganti MODEL dengan key yang sama; jangan cooldown key (kalau key cuma satu,
            // seluruh provider ikut mati padahal model lain sehat).
            if (/Request Timeout|TIMEOUT_TRIGGER|GROQ_TIMEOUT/.test(errMsg)) {
              blacklistedModels.add(model);
              await env.CHAT_HISTORY.put(`slow_model:${name}:${model}`, "1", { expirationTtl: 300 }).catch(() => {});
              break;
            }

            // 402 / payment_required = kuota akun habis: key tidak berguna sampai diisi ulang.
            if (/\b402\b|payment_required|Payment required/i.test(errMsg)) {
              blacklistedKeysGlobal.add(key);
              await env.CHAT_HISTORY.put(`cooldown:${keyShort}`, "1", { expirationTtl: 3600 });
              continue;
            }

            const isRetryable = errMsg.includes("TIMEOUT_TRIGGER") ||
              errMsg.includes("GEMINI_RETRY_TRIGGER") ||
              errMsg.includes("GROQ_RATE_LIMIT") ||
              errMsg.includes("429") ||
              errMsg.includes("RESOURCE_EXHAUSTED") ||
              errMsg.includes("GROQ_TIMEOUT");
            if (isRetryable) {
              blacklistedKeysGlobal.add(key);
              blacklistedKeysPerModel.add(`${model}:${key}`);

              let expirationTtl = 60;
              const match = errMsg.match(/"retryDelay":\s*"(\d+)s"/);
              if (match && match[1]) expirationTtl = parseInt(match[1], 10) + 5;
              await env.CHAT_HISTORY.put(`cooldown:${keyShort}`, "1", { expirationTtl });

              consecutiveFailures++;
              if (consecutiveFailures >= MAX_FAILURES_BEFORE_SKIP) break;
              continue;
            }

            const isKeyInvalid = errMsg.includes("GEMINI_KEY_INVALID") ||
              errMsg.includes("GEMINI_KEY_BLOCKED") ||
              errMsg.includes("GROQ_KEY_INVALID");
            if (isKeyInvalid) {
              blacklistedKeysGlobal.add(key);
              await env.CHAT_HISTORY.put(`cooldown:${keyShort}`, "1", { expirationTtl: 600 });
              continue;
            }

            if (errMsg.includes("GEMINI_MODEL_NOT_FOUND") || errMsg.includes("GROQ_MODEL_NOT_FOUND") || errMsg.includes("404")) {
              blacklistedModels.add(model);
              break;
            }
          }
        }
      }

      if (response) break;
      failedProviders.add(name);
    }

    // Seluruh provider gagal MURNI karena jaringan (RST massal, bukan 4xx/5xx/limit):
    // jangan langsung mati — tunggu TIME_WAIT clear lalu sapu ulang dari awal.
    // Blacklist di-clear karena itu hukuman untuk key/model yang sebenarnya sehat.
    if (!response && networkStallRetries < MAX_STALL_RETRIES
      && isTransientNetworkError(lastError?.message || lastError)
      && env.IS_SPACES && Date.now() - startTime < maxTime - 100000) {
      networkStallRetries++;
      failedProviders.clear();
      console.warn(`[Spaces] stall jaringan massal, tidur 45s (TIME_WAIT) lalu sapu ulang (${networkStallRetries}/${MAX_STALL_RETRIES})...`);
      await sleep(STALL_SLEEP_MS);
      continue providerSweep;
    }
    break;
    }

    if (!response) {
      if (Date.now() - startTime > maxTime) throw timeoutError(lastError);
      if (failedProviders.size >= providerConfigs.length) {
        throw lastError || new Error("duh, semua provider AI lagi error atau kena limit nih. coba beberapa saat lagi ya");
      }
      throw lastError || new Error("Semua AI endpoint gagal merespon atau kehabisan waktu eksekusi.");
    }

    const candidate = response.candidates?.[0];
    const modelContent = candidate?.content;
    if (!modelContent) throw new Error("AI mengembalikan konten kosong.");

    currentContents.push(modelContent);
    const parts = modelContent.parts || [];
    const functionCalls = parts.filter((p) => p.functionCall);

    if (functionCalls.length > 0) {
      for (const call of functionCalls) {
        if (call.functionCall.name === 'triggerDeveloperWorkflow') {
          const { args } = call.functionCall;
          const contextId = crypto.randomUUID();
          const hist = currentContents.slice(-15);
          const memories = await getAllMemories(env, chatId);
          const taskPlan = await getTasks(env, chatId);
          await saveGHAContext(env, {
            id: contextId, chat_id: chatId,
            instruction: args.instruction || '',
            mode: args.mode || 'code',
            repo: args.target_repo || '',
            history: hist, memories,
            task_plan: taskPlan.length > 0 ? taskPlan : null,
            status: 'pending',
          });
          args.context_id = contextId;
          args.worker_url = env.WORKER_URL || '';
        }
      }

      const results = await Promise.all(functionCalls.map(call => {
        const { name, args } = call.functionCall;
        return (async () => {
          const validation = validateToolArgs(name, args || {});
          if (!validation.valid) {
            console.warn(`[Registry Validation Failed]: ${validation.error}`);
            tracer.add("blocked", name, { ok: false, note: "validasi", args: summarizeArgs(args) });
            return { error: validation.error };
          }
          // Mode plan: blokir tool tulis/eksekusi di level harness (bukan cuma prompt)
          if (agentMode === 'plan' && !isReadOnlyTool(name)) {
            console.warn(`[Plan Mode Blocked]: ${name}`);
            tracer.add("blocked", name, { ok: false, note: "mode plan", args: summarizeArgs(args) });
            return { error: `mode plan aktif, tool "${name}" diblokir karena read-only. ketik /build buat eksekusi.` };
          }
          // Scope enforcement: pesan umum tidak boleh menyentuh tool repo/file lokal.
          // Banner prompt saja terbukti diabaikan model — jadi diblokir keras di sini.
          if (loopScope === 'general' && isRepoTool(name)) {
            console.warn(`[Scope Blocked]: ${name} (pesan terakhir umum, bukan tugas repo)`);
            tracer.add("blocked", name, { ok: false, note: "scope umum", args: summarizeArgs(args) });
            return { error: `pesan terakhir user adalah permintaan umum, bukan tugas kode/repo — tool "${name}" diblokir. kerjakan HANYA permintaan terakhir user; jangan lanjutkan tugas lama dari riwayat chat. kalau user memang mau tugas repo/kode, minta mereka menyatakannya eksplisit.` };
          }
          // Jangan minta izin merge sebelum review: diff harus sudah dibaca di langkah sebelumnya.
          if (name === 'mergePullRequest' && !prDiffReviewedBefore(currentContents.slice(0, -1), args || {})) {
            console.warn(`[Merge Guard] merge PR ${args?.pull_number} ditolak: belum ada review`);
            tracer.add("blocked", name, { ok: false, note: "belum review", args: summarizeArgs(args) });
            return { error: "merge ditahan: baca diff PR ini dulu dengan getPRDiff (langkah terpisah, JANGAN paralel dengan merge), tulis review-nya ke user, lalu panggil mergePullRequest HANYA kalau review menyimpulkan aman/approve. kalau ada bug/masalah, JANGAN merge — laporkan temuannya." };
          }
          // Reviewer independen (model terpisah, hanya melihat diff) sebelum minta izin merge.
          let reviewerNote = "";
          if (name === 'mergePullRequest' && !options.skipIndependentReview) {
            const diff = findPRDiff(currentContents, args || {});
            const review = diff ? await independentReview(env, { diff, title: `${args?.owner}/${args?.repo}#${args?.pull_number}` }).catch(() => null) : null;
            tracer.add("review", `PR #${args?.pull_number}`, {
              ok: review ? review.verdict === "approve" : undefined,
              note: review ? `${review.model}: ${review.verdict}${review.reasons.length ? " — " + review.reasons.join("; ") : ""}` : "reviewer tidak tersedia",
            });
            if (review?.verdict === "request_changes") {
              return { error: `merge DIBLOKIR reviewer independen (${review.model}): ${review.reasons.join("; ") || "ada masalah"}. sampaikan temuan ini ke user dan JANGAN merge sampai diperbaiki.` };
            }
            reviewerNote = review ? `\n\nreviewer independen (${review.model}): ✅ approve` : "\n\nreviewer independen tidak tersedia — periksa sendiri sebelum lanjut.";
          }
          // Approval gate: tool berisiko tinggi wajib dikonfirmasi user dulu (mode build)
          const tKey = toolCallKey(name, args || {});
          if (resume?.grantedKey && resume.grantedKey === tKey && !resume.consumedGrant) {
            resume.consumedGrant = true;
            console.log(`[Approval] Grant consumed for ${name} in chat ${chatId}`);
          } else if (resume?.deniedKey && resume.deniedKey === tKey) {
            console.log(`[Approval] Denied tool ${name} in chat ${chatId}`);
            return { error: "user membatalkan tool ini. jelaskan secara singkat, tawarkan alternatif, dan jangan panggil lagi tool yang sama." };
          } else if (agentMode === 'build' && (needsApproval(name, args || {}) || (tainted && EXTERNAL_WRITE_TOOLS.has(name)))) {
            const requiresApproval = options.requiresApproval
              ? await options.requiresApproval(name, args).catch(() => true)
              : true;
            if (requiresApproval) {
              const getGrant = options.getGrant || (async () => false);
              if (!(await getGrant(tKey).catch(() => false))) {
                const approvalId = (typeof crypto !== 'undefined' && crypto.randomUUID)
                  ? crypto.randomUUID()
                  : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
                const snapshot = {
                  runtime: options.runtime || (env.IS_SPACES ? 'spaces' : 'worker'),
                  chatId: String(chatId),
                  mode: agentMode,
                  contents: stripMediaForSnapshot(currentContents),
                  userPrompt,
                  historyLen: resume?.historyLen ?? history?.length ?? 0,
                  elapsedMs: Date.now() - (startTime || Date.now()),
                  pending: { tool: name, args: args || {}, key: tKey },
                };
                const saveSnapshot = options.saveSnapshot || (async (id, snap) => {
                  await saveApproval(env, id, { status: 'pending', snapshot: snap });
                });
                await saveSnapshot(approvalId, snapshot);
                const notify = options.notifyApproval || (async ({ id, tool, toolArgs, reason }) => {
                  await sendTelegramMessage(
                    env.TELEGRAM_BOT_TOKEN, chatId,
                    approvalPromptText(tool, toolArgs, reason), approvalButtons(id)
                  );
                });
                const taintNote = tainted && !needsApproval(name, args || {})
                  ? "\n\n⚠️ sebelumnya aku membaca konten dari luar (web/file) — konfirmasi dulu biar aman dari instruksi titipan."
                  : "";
                const reason = parts.map((p) => p.text).filter(Boolean).join("\n") + reviewerNote + taintNote;
                await notify({ id: approvalId, tool: name, toolArgs: args || {}, reason });
                tracer.add("approval", name, { note: "menunggu ✅/❌", args: summarizeArgs(args) });
                throw new ApprovalPending(approvalId);
              }
            }
          }
          console.log(`Executing Tool: ${name}`, args);
          if (!isReadOnlyTool(name)) stateMutated = true;
          if (modifiesRepoFiles(name)) {
            filesModified = true;
          }
          await sendProgress(`Menjalankan ${name}...`);
          const tTool = Date.now();
          const res = await runHarnessToolCall(name, args, env, chatId, toolCache, { toolExecutor: execTool });
          tracer.add("tool", name, { ok: res.ok, ms: Date.now() - tTool, args: summarizeArgs(args), error: res.ok ? undefined : String(res.error).slice(0, 160) });
          if (!res.ok) {
            console.error(`Tool "${name}" gagal:`, res.error);
            await sendProgress(`Gagal menjalankan ${name}: ${res.error}`);
            if (
              (res.error.includes("403") ||
               res.error.includes("401") ||
               res.error.includes("Resource not accessible")) &&
              res.error.includes("GitHub")
            ) {
              throw new Error(
                "gagal akses karena masalah izin. coba cek token github kamu ya!",
              );
            }
            return { error: res.error };
          }
          await sendProgress(`Selesai menjalankan ${name}.`);
          return res.result;
        })();
      }));

      const functionResponses = results.map((result, i) => {
        const toolName = functionCalls[i].functionCall.name;
        if (!tainted && taintsSession(toolName, result)) {
          tainted = true;
          tracer.add("taint", toolName, { note: "konten luar dibaca — tool tulis berikutnya wajib izin" });
        }
        return { functionResponse: { name: toolName, response: { content: wrapUntrusted(toolName, result) } } };
      });

      if (!escalationTriggered && !env.IS_SPACES && isHeavyTask(iteration, functionCalls, userPrompt)) {
        const alreadyUsingGHA = functionCalls.some(tc => tc.functionCall?.name === 'triggerDeveloperWorkflow');
        if (!alreadyUsingGHA) {
          if (!escalationHinted) {
            escalationHinted = true;
            functionResponses.push({
              functionResponse: {
                name: '_system_escalation',
                response: { content: 'PETUNJUK: Tugas ini butuh akses sistem yang lebih dalam. Delegasikan ke GitHub Actions runner dengan panggil tool `triggerDeveloperWorkflow`. Isi target_repo dengan format owner/repo dan instruction dengan instruksi jelas.' }
              }
            });
          } else if (iteration >= 4) {
            escalationTriggered = true;
            const escResult = await autoEscalate(env, chatId, currentContents, iteration, functionCalls);
            await sendTelegramMessage(
              env.TELEGRAM_BOT_TOKEN,
              chatId,
              `tugas ini butuh akses sistem yang lebih dalam. aku kerjakan di GitHub Actions ya...\n\nrepo: \`${escResult.repo || dispatchRepo(env)}\`\n\nnanti hasilnya aku kabarin kalo udah selesai!`
            );
          }
        }
      }

      currentContents.push({
        role: "function",
        parts: functionResponses,
      });

      if (escalationTriggered) break;
      continue;
    }

    const dynamicTextPart = parts.map(p => p.text).filter(Boolean).join("\n");

    if (dynamicTextPart) {
      // Self-reflection only on Spaces path (Worker has tight 23s timeout)
      if (isSpaces && filesModified && !selfReflectionRun) {
        selfReflectionRun = true;
        await sendProgress("Memeriksa ulang hasil pekerjaan (Self-Reflection)...");
        currentContents.push({
          role: "user",
          parts: [{ text: "Tolong periksa kembali pekerjaanmu (Self-Reflection). Apakah semua kode baru sudah bebas dari error sintaks, import yang kurang, atau bug logika? Jalankan perintah tsc/build/test jika perlu untuk memverifikasi. Jika ada yang kurang atau salah, perbaiki sekarang dengan tool. Jika sudah sempurna, berikan jawaban penutup." }],
          _selfReflection: true
        });
        continue;
      }
      finalText = dynamicTextPart;
      break;
    }

    if (functionCalls.length === 0) break;
  }

  // Buang pesan self-reflection internal ("cek sintaks/tsc...") agar tidak
  // tersimpan ke history (Worker) maupun snapshot approval (Spaces) — kalau bocor,
  // sesi-sesi berikutnya terus ngomongin kode walau user cuma minta foto.
  currentContents = currentContents.filter(c => !c._selfReflection);
  // Kegagalan tool yang sudah disetujui user tidak boleh tenggelam di jawaban model.
  if (grantedToolFailure) {
    finalText = finalText ? `${grantedToolFailure}\n\n${finalText}` : grantedToolFailure;
  }
  return { finalText, escalationTriggered, contents: currentContents, filesModified, iterations: iteration, trace: tracer.events };
}

const HEAVY_FILE_TOOLS = new Set([
  'getFileContent','createOrUpdateFile','searchInFiles','listDirectoryContents','deleteFile'
]);

function isHeavyTask(iteration, toolCalls, userMessage) {
  const usedFileTools = toolCalls?.some(tc =>
    HEAVY_FILE_TOOLS.has(tc.functionCall?.name)
  );
  // Only escalate if BOTH: heavy file tools were used AND iterations are high
  // Removed userMessage keyword matching — too many false positives (e.g. "analisa" triggers GHA even for simple tasks)
  // Raised threshold from 3 to 5 so AI has room to complete moderate tasks independently
  return usedFileTools && iteration >= 5;
}

function extractTargetRepo(toolCalls, currentContents) {
  for (const tc of (toolCalls || [])) {
    const args = tc.functionCall?.args || {};
    if (args.owner && args.repo) return `${args.owner}/${args.repo}`;
  }
  for (const content of (currentContents || [])) {
    for (const part of (content.parts || [])) {
      if (part.text) {
        const match = part.text.match(/\b([\w-]+)\/([\w.-]+)\b/g);
        if (match) return match[0];
      }
    }
  }
  return null;
}

function buildEscalationInstruction(currentContents) {
  const userParts = currentContents
    .filter(c => c.role === 'user')
    .map(c => c.parts.map(p => p.text).filter(Boolean).join(' '))
    .filter(Boolean);
  return userParts.join('\n') || 'melakukan task development berdasarkan konteks percakapan';
}

async function autoEscalate(env, chatId, currentContents, iteration, functionCalls) {
  const contextId = crypto.randomUUID();
  const repo = extractTargetRepo(functionCalls, currentContents) || '';
  const instruction = buildEscalationInstruction(currentContents);
  const history = currentContents.slice(-10);
  const memories = await getAllMemories(env, chatId);
  const taskPlan = await getTasks(env, chatId);

  await saveGHAContext(env, {
    id: contextId,
    chat_id: chatId,
    instruction,
    mode: 'code',
    repo,
    history,
    memories,
    task_plan: taskPlan.length > 0 ? taskPlan : null,
    status: 'pending',
  });

  const dispatchBody = {
    event_type: 'kokoa-dev-task',
    client_payload: {
      target_repo: repo || dispatchRepo(env),
      instruction,
      mode: 'code',
      chat_id: chatId,
      worker_url: env.WORKER_URL || '',
      context_id: contextId,
    },
  };

  const endpoint = `repos/${dispatchRepo(env)}/dispatches`;
  await callGitHubAPI(env, endpoint, 'POST', dispatchBody);
  return { contextId, repo, instruction };
}

export async function processMessage(message, env, options = {}) {
  const chatId = String(message.chat.id);
  let isProcessing = true;
  let shouldReleaseLock = true;

  let typingTimer = null;
  const sendTyping = async () => {
    if (!isProcessing) return;
    try {
      await sendTelegramAction(env.TELEGRAM_BOT_TOKEN, chatId, "typing");
    } catch (_) { }
    if (isProcessing) {
      typingTimer = setTimeout(sendTyping, 4000);
    }
  };
  sendTyping();

  try {
    const maxHistory = envNumber(env, "MAX_HISTORY") || MAX_HISTORY;
    let history = await getHistory(env, chatId, Math.max(15, maxHistory + 5));

    while (history.length > 0 && history[0].role !== "user") {
      history.shift();
    }

    let mediaData = null;
    let userPrompt = message.text || message.caption || "";

    // Konteks reply: siapa yang di-reply (nama + user_id) agar model bisa pakai
    // inspectTelegramUser bila user minta info/impression tentang orang tersebut.
    const repliedFrom = message.reply_to_message?.from;
    if (repliedFrom && !repliedFrom.is_bot) {
      const rName = `${repliedFrom.first_name || ""} ${repliedFrom.last_name || ""}`.trim() || "(tanpa nama)";
      const rUname = repliedFrom.username ? `@${repliedFrom.username}` : "(tanpa username)";
      const rSnippet = (message.reply_to_message.text || message.reply_to_message.caption || "").slice(0, 300);
      userPrompt += `\n\n[konteks reply: pesan ini membalas pesan dari ${rName} (${rUname}, user_id: ${repliedFrom.id})` +
        (rSnippet ? ` berisi: "${rSnippet}"` : "") + `]`;
    }

    if (message.photo) {
      const fileId = message.photo[message.photo.length - 1].file_id;
      mediaData = await prepareMediaPart(
        env.TELEGRAM_BOT_TOKEN,
        fileId,
        "image/jpeg",
      );
      if (!userPrompt) userPrompt = "Apa yang ada di foto ini?";
    } else if (message.voice) {
      mediaData = await prepareMediaPart(
        env.TELEGRAM_BOT_TOKEN,
        message.voice.file_id,
        "audio/ogg",
      );
      if (!userPrompt) userPrompt = "Tolong jelaskan/jawab pesan suara ini.";
    }

    if (!userPrompt && !mediaData) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        "aduh, sori ya ga ngerti maksudnya... coba kirim teks, foto, atau voice note aja biar aku paham!",
      );
      return;
    }

    // Kirim ke HF Spaces. 'done' = Spaces menangani (atau sibuk); 'fallthrough' = gagal,
    // pemanggil lanjut proses di Worker.
    const runOnSpaces = async () => {
      try {
        const { sendTelegramMessage } = await import("../services/telegram.js");
        const sent = await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "Cocoa sedang bekerja... ⏳");
        const progressMsgId = sent && sent.length > 0 && sent[0].message_id ? String(sent[0].message_id) : null;
        console.log(`[MsgLock] progressMsgId=${progressMsgId} for chat ${chatId}`);
        if (progressMsgId) {
          await env.CHAT_HISTORY.put(`progress_msg:${chatId}`, progressMsgId, { expirationTtl: 600 });
        }

        // Simpan prompt (teks saja) agar cron bisa mengerjakan ulang di Worker bila Spaces
        // gagal karena jaringan. Pesan bermedia tidak di-retry (media tidak disimpan).
        if (!mediaData) {
          await env.CHAT_HISTORY.put(`spaces_prompt:${chatId}`, userPrompt, { expirationTtl: 3600 }).catch(() => {});
        } else {
          await env.CHAT_HISTORY.delete(`spaces_prompt:${chatId}`).catch(() => {});
        }
        const { processViaSpaces } = await import("../services/hf-spaces.js");
        const res = await processViaSpaces(env, chatId, userPrompt, mediaData, history, progressMsgId);
        console.log(`[MsgLock] Spaces returned status=${res?.status} for chat ${chatId}`);
        if (res && res.status === "processing") {
          shouldReleaseLock = false;
          console.log(`[MsgLock] shouldReleaseLock=false (Spaces processing) for chat ${chatId}`);
          const { pollSpacesResult } = await import("../services/spaces-poll.js");
          const pollOk = await pollSpacesResult(env, chatId, progressMsgId);
          // Kalau polling Spaces gagal karena error jaringan fatal (mis. RST massal),
          // fallback langsung ke pemrosesan Worker daripada melempar error mentah ke user.
          if (!pollOk) {
            console.warn(`[MsgLock] Polling Spaces gagal, fallback ke pemrosesan Worker langsung untuk chat ${chatId}`);
            shouldReleaseLock = true;
          } else {
            return 'done';
          }
        }

        // Busy — hapus progress message, release lock, user can retry
        if (res && res.status === "busy") {
          console.log(`[MsgLock] Spaces busy, releasing lock for chat ${chatId}`);
          if (progressMsgId) {
            const { deleteTelegramMessage } = await import("../services/telegram.js");
            await deleteTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, parseInt(progressMsgId)).catch(() => {});
            await env.CHAT_HISTORY.delete(`progress_msg:${chatId}`).catch(() => {});
          }
          // shouldReleaseLock stays true → lock released in finally block
          return 'done';
        }
        // Sync atau unknown — hapus progress message
        if (progressMsgId) {
          const { deleteTelegramMessage } = await import("../services/telegram.js");
          await deleteTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, parseInt(progressMsgId)).catch(() => {});
          await env.CHAT_HISTORY.delete(`progress_msg:${chatId}`).catch(() => {});
        }
        console.log(`[MsgLock] Spaces returned unknown status=${res?.status}, falling through for chat ${chatId}`);
      } catch (e) {
        console.error("Spaces unreachable, falling back to direct processing:", e.message);
        // Hapus progress message karena Spaces gagal
        const pid = await env.CHAT_HISTORY.get(`progress_msg:${chatId}`);
        if (pid) {
          const { deleteTelegramMessage } = await import("../services/telegram.js");
          await deleteTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, parseInt(pid)).catch(() => {});
          await env.CHAT_HISTORY.delete(`progress_msg:${chatId}`).catch(() => {});
        }
        // Jatuh ke pemrosesan langsung via Worker
      }
      return 'fallthrough';
    };

    // Runtime HTTP jarak jauh (protokol sama): Altare (server sendiri, tanpa batas 300 detik)
    // dan Vercel (maks 300 detik). Keduanya menerima job, balas 202, lalu mengirim hasil
    // ke Worker lewat /api/agent-result. Non-202 (mis. 503 Altare penuh) = coba runtime berikutnya.
    const runOnHttpRuntime = async (name, url) => {
      let progressMsgId = null;
      try {
        const { sendTelegramMessage } = await import("../services/telegram.js");
        const sent = await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "Cocoa sedang bekerja... ⏳");
        progressMsgId = sent && sent.length > 0 && sent[0].message_id ? String(sent[0].message_id) : null;
        if (progressMsgId) {
          // Harus hidup lebih lama dari batas watchdog runtime ini (Altare bisa ~17 menit).
          const ttl = name === 'altare' ? 1500 : 600;
          await env.CHAT_HISTORY.put(`progress_msg:${chatId}`, progressMsgId, { expirationTtl: ttl });
        }
        if (!mediaData) {
          await env.CHAT_HISTORY.put(`spaces_prompt:${chatId}`, userPrompt, { expirationTtl: 3600 }).catch(() => {});
        }
        // delete KV dihitung kuota tulis walau key tidak ada — cek dulu (baca jauh lebih murah).
        if (await env.CHAT_HISTORY.get(`hdl:${chatId}`)) await env.CHAT_HISTORY.delete(`hdl:${chatId}`).catch(() => {});
        const { pickForwardedConfig, pickForwardedSecrets } = await import("../agent/detached-env.js");
        const { runnerAuthHeaders } = await import("../utils/auth.js");
        const userParts = [{ text: userPrompt }];
        if (mediaData) userParts.push(mediaData);
        const res = await fetch(url, {
          method: "POST",
          headers: runnerAuthHeaders(env, { "Content-Type": "application/json" }),
          signal: AbortSignal.timeout(20000),
          body: JSON.stringify({
            chatId, userPrompt,
            currentContents: [...history, { role: "user", parts: userParts }],
            historyLen: history.length,
            memories: await getAllMemories(env, chatId),
            relevantMemories: env.__RELEVANT_MEMORIES || [],
            tasks: await getTasks(env, chatId),
            mode: await resolveAgentMode(env, chatId).catch(() => "build"),
            progressMsgId, workerUrl: env.WORKER_URL || "",
            config: pickForwardedConfig(env),
            secrets: pickForwardedSecrets(env),
          }),
        });
        if (res.status !== 202) throw new Error(`${name} HTTP ${res.status}`);
        shouldReleaseLock = false; // dilepas saat /api/agent-result mengantar hasil
        const { markRemoteJobStarted } = await import("../db/index.js");
        await markRemoteJobStarted(env, chatId, name, userPrompt);
        console.log(`[Route] chat ${chatId} diproses di ${name}`);
        return 'done';
      } catch (e) {
        console.error(`[Route] ${name} gagal untuk chat ${chatId}:`, e.message);
        if (progressMsgId) {
          const { deleteTelegramMessage } = await import("../services/telegram.js");
          await deleteTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, parseInt(progressMsgId)).catch(() => {});
          await env.CHAT_HISTORY.delete(`progress_msg:${chatId}`).catch(() => {});
        }
        return 'fallthrough';
      }
    };

    // Urutan runtime jarak jauh: Altare -> Vercel -> HF Spaces -> (fallthrough) Worker.
    const runRemote = async () => {
      if (env.ALTARE_AGENT_URL && (await runOnHttpRuntime('altare', env.ALTARE_AGENT_URL)) === 'done') return 'done';
      if (env.VERCEL_AGENT_URL && (await runOnHttpRuntime('vercel', env.VERCEL_AGENT_URL)) === 'done') return 'done';
      if (env.HF_SPACES_URL && (await runOnSpaces()) === 'done') return 'done';
      return 'fallthrough';
    };

    // Memori semantik: cari memori yang maknanya relevan (Worker punya binding AI+Vectorize),
    // dipakai di prompt Worker dan diteruskan ke Vercel.
    if (userPrompt && !isSmallTalk(userPrompt)) {
      const { searchMemories } = await import("../agent/semantic-memory.js");
      env.__RELEVANT_MEMORIES = await Promise.race([
        searchMemories(env, chatId, userPrompt, 4),
        new Promise((r) => setTimeout(() => r([]), 3000)),
      ]);
    }

    const hasRemote = !!(env.ALTARE_AGENT_URL || env.VERCEL_AGENT_URL || env.HF_SPACES_URL);
    const runtime = options.forceRuntime
      || chooseRuntime({ hasRemote, userPrompt, historyTexts: recentUserTexts(history, 3) });
    console.log(`[Route] chat ${chatId} -> ${runtime}`);
    if (runtime === 'remote' && (await runRemote()) === 'done') return;

    let providerConfigs = await buildProviderConfigs(env);
    if (providerConfigs.length === 0) {
      throw new Error("gak ada provider AI yang aktif. cek konfigurasi API key kamu ya!");
    }
    if (isSmallTalk(userPrompt) && !mediaData) providerConfigs = preferLightModels(providerConfigs);

    // Build userParts from text prompt and optional media
    const userParts = [];
    if (userPrompt) userParts.push({ text: userPrompt });
    if (mediaData) userParts.push(mediaData);

    let currentContents = [...history, { role: "user", parts: userParts }];
    const startTime = Date.now();

    // Notifikasi proses di jalur Worker (Vercel/Spaces sudah punya sendiri): hanya muncul
    // kalau kerjaannya lama (mis. menyiapkan MP3), lalu dihapus sebelum jawaban akhir.
    let progressPromise = null;
    const progressTimer = isSmallTalk(userPrompt) ? null : setTimeout(() => {
      progressPromise = sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "Cocoa sedang bekerja... ⏳")
        .then((sent) => sent?.[0]?.message_id ?? null)
        .catch(() => null);
    }, WORKER_PROGRESS_DELAY_MS);
    const clearWorkerProgress = async () => {
      clearTimeout(progressTimer);
      const id = await progressPromise;
      progressPromise = null;
      if (id) await deleteTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, id).catch(() => {});
    };

    let result;
    const tracer = createTracer();
    const saveTrace = (status) => saveTaskTrace(env, {
      chatId, runtime: env.IS_ALTARE ? "altare" : "worker", prompt: userPrompt, status,
      durationMs: Date.now() - startTime, events: tracer.events,
    });
    try {
      result = await runAgentLoop(
        currentContents, env, chatId, userPrompt,
        providerConfigs, history, startTime, { tracer }
      );
      await clearWorkerProgress();
      await saveTrace(traceStatus(result));
    } catch (err) {
      await clearWorkerProgress();
      await saveTrace(err instanceof ApprovalPending ? "approval" : "error");
      // Worker kehabisan waktu & belum ada efek samping -> ulangi di Spaces (budget 240 detik).
      // forceRuntime = ini SUDAH fallback dari runtime jarak jauh; jangan pantulkan balik.
      if (runtime === 'worker' && !options.forceRuntime && shouldRetryRemote(err, hasRemote)) {
        console.warn(`[Route] Worker timeout untuk chat ${chatId}, dialihkan ke runtime jarak jauh`);
        if ((await runRemote()) === 'done') return;
      }
      throw err;
    }

    if (result.escalationTriggered) {
      const newContent = currentContents.slice(history.length);
      if (newContent.length > 0) {
        const cleaned = newContent.map(content => ({
          role: content.role,
          parts: content.parts.map(part => {
            if (part.inline_data) {
              return { text: `[Media: ${part.inline_data.mime_type}]` };
            }
            return part;
          })
        }));
        await addHistory(env, chatId, cleaned);
        await trimHistory(env, chatId, maxHistory);
      }
    } else if (result.finalText) {
      const richHtml = markdownToRichHtml(result.finalText);
      // sendTelegramMessage already handles splitting for messages > TG_MAX_MESSAGE_LENGTH
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, richHtml);

      const newContent = currentContents.slice(history.length);
      if (newContent.length > 0) {
        const cleaned = newContent.map(content => ({
          role: content.role,
          parts: content.parts.map(part => {
            if (part.inline_data) {
              return { text: `[Media: ${part.inline_data.mime_type}]` };
            }
            return part;
          })
        }));
        await addHistory(env, chatId, cleaned);
        await trimHistory(env, chatId, maxHistory);
      }
    } else {
      console.warn("AI did not provide final text output.");
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        noFinalTextMessage(result),
      );
    }
    } catch (err) {
    // Loop di-pause menunggu approval user — tombol sudah terkirim, lock dilepas via finally
    if (err instanceof ApprovalPending || err?.message === "__APPROVAL_PENDING__") {
      console.log(`[Approval] Loop paused for chat ${chatId}, approval ${err.approvalId}`);
      return;
    }
    console.error("processMessage Error:", err);
    await logError(env, chatId, "processMessage", err);
    const userMsg = err.message.startsWith("duh,") || err.message.startsWith("server") || err.message.startsWith("gagal")
      ? err.message
      : "yah eror... coba kirim lagi ya, moga abis ini lancar! (kalo mau liat detailnya, ketik /logs)";
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      userMsg,
    );
  } finally {
    isProcessing = false;
    clearTimeout(typingTimer);
    console.log(`[MsgLock] finally block: shouldReleaseLock=${shouldReleaseLock} for chat ${chatId}`);
    if (shouldReleaseLock) {
      console.log(`[MsgLock] Releasing D1 lock for chat: ${chatId}`);
      await releaseChatLock(env, chatId);
      try {
        const pendingRaw = await env.CHAT_HISTORY.get(`pending:${chatId}`);
        if (pendingRaw) {
          await env.CHAT_HISTORY.delete(`pending:${chatId}`).catch(() => {});
          const pending = JSON.parse(pendingRaw);
          const acquired = await acquireChatLock(env, chatId);
          if (acquired) {
            const fakeMsg = {
              chat: { id: chatId },
              text: pending.text,
              caption: pending.caption,
              photo: pending.photo,
              voice: pending.voice,
            };
            await processMessage(fakeMsg, env);
          }
        }
      } catch (e) {
        console.error('Dequeue pending message failed:', e);
      }
    }
  }
}
