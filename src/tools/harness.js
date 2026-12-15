import { executeTool } from "./executor.js";
import { TOOL_EXECUTION_TIMEOUT_MS } from "../config.js";

// Tools that mutate state and must execute fresh
const WRITE_TOOLS = new Set([
  'createOrUpdateFile', 'deleteFile', 'createGitHubIssue', 'createIssueComment',
  'createPullRequest', 'mergePullRequest', 'updateIssueState', 'updatePRState',
  'addLabels', 'assignUser', 'remember', 'forget', 'createTaskPlan',
  'updateTaskStatus', 'clearTaskPlan', 'setReminder', 'deleteReminder',
  'createRoutine', 'toggleRoutine', 'deleteRoutine',
  'browserNavigate', 'browserClick', 'browserType', 'browserScroll', 'browserPressKey',
  'triggerDeveloperWorkflow', 'runCommand', 'executeCommand',
  'sendPhoto', 'sendAudio', 'sendLegalFile'
]);

export function isWriteTool(toolName) {
  return WRITE_TOOLS.has(toolName);
}

// Subset yang benar-benar mengubah FILE repo/lokal secara langsung di giliran ini.
// Kirim foto/audio, remember, task plan, reminder, atau triggerDeveloperWorkflow (asinkron di GHA)
// BUKAN modifikasi file lokal -> jangan memicu self-reflection Altare.
const FILE_MODIFYING_TOOLS = new Set([
  'createOrUpdateFile', 'deleteFile', 'runCommand', 'executeCommand',
  'createPullRequest', 'mergePullRequest',
]);

export function modifiesRepoFiles(toolName) {
  return FILE_MODIFYING_TOOLS.has(toolName);
}

/**
 * Memotong string panjang dengan mempertahankan 60% awal dan 40% akhir
 * agar stack trace/error di bagian belakang tidak ikut hilang.
 */
export function headTailTruncate(str, maxChars = 40000, label = "Hasil") {
  if (typeof str !== 'string' || str.length <= maxChars) return str;
  const headLen = Math.ceil(maxChars * 0.6);
  const tailLen = Math.max(0, maxChars - headLen);
  const omitted = str.length - headLen - tailLen;
  const tail = tailLen > 0 ? str.slice(-tailLen) : "";
  return `${str.slice(0, headLen)}\n\n... [${label} dipotong: ${omitted} karakter di tengah disembunyikan] ...\n\n${tail}`;
}

export function safeTruncate(output, maxChars = 40000) {
  if (output === null || output === undefined) return output;
  if (typeof output === 'string') {
    return headTailTruncate(output, maxChars, "Hasil");
  }
  if (typeof output === 'object') {
    const { __inlineImage, ...rest } = output;
    const cloned = { ...rest };
    let truncated = false;
    for (const key of ['content', 'stdout', 'stderr']) {
      if (typeof cloned[key] === 'string' && cloned[key].length > maxChars) {
        cloned[key] = headTailTruncate(cloned[key], maxChars, key);
        truncated = true;
      }
    }
    if (truncated) {
      cloned.is_truncated = true;
      if (__inlineImage) cloned.__inlineImage = __inlineImage;
      return cloned;
    }
    try {
      const raw = JSON.stringify(cloned);
      if (raw.length > maxChars * 1.5) {
        const out = {
          warning: "Hasil output terlalu panjang.",
          content: headTailTruncate(raw, maxChars, "Output JSON"),
          is_truncated: true,
        };
        if (__inlineImage) out.__inlineImage = __inlineImage;
        return out;
      }
    } catch (_) {}
    if (__inlineImage) cloned.__inlineImage = __inlineImage;
    return cloned;
  }
  return output;
}

const UNCACHED_TOOLS = new Set(['delegateSubagents']);

export async function runHarnessToolCall(name, args, env, chatId, toolCache, options = {}) {
  const exec = options.toolExecutor || executeTool;
  const cacheKey = `${name}:${JSON.stringify(args)}`;
  const canCache = !isWriteTool(name) && !UNCACHED_TOOLS.has(name);

  if (canCache && toolCache?.has(cacheKey)) {
    return { ok: true, result: toolCache.get(cacheKey) };
  }

  const configuredTimeout = Number(env?.TOOL_EXECUTION_TIMEOUT_MS);
  const timeoutMs = options.toolTimeoutMs
    || (Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : TOOL_EXECUTION_TIMEOUT_MS);

  let timer;
  try {
    const execPromise = Promise.resolve().then(() => exec(name, args, env, chatId));
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Tool "${name}" timeout setelah ${Math.max(1, Math.round(timeoutMs / 1000))} detik`));
      }, timeoutMs);
    });
    const rawResult = await Promise.race([execPromise, timeoutPromise]);
    const sanitized = safeTruncate(rawResult, options.maxOutputChars || 40000);
    if (canCache && toolCache) {
      toolCache.set(cacheKey, sanitized);
    }
    return { ok: true, result: sanitized };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}
