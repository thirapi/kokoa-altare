// Ringkasan sesi persisten (/compact + auto-compaction ke KV & SQLite).
import { getHistory, replaceHistory } from "../db/index.js";

const SUMMARY_TTL_SECONDS = 14 * 24 * 3600;
const SUMMARY_KEY = (chatId) => `session_summary:${chatId}`;

export async function getSessionSummary(env, chatId) {
  if (!env?.CHAT_HISTORY?.get || !chatId) return null;
  try {
    return await env.CHAT_HISTORY.get(SUMMARY_KEY(chatId));
  } catch (_) {
    return null;
  }
}

export async function clearSessionSummary(env, chatId) {
  if (!env?.CHAT_HISTORY?.delete || !chatId) return;
  try {
    await env.CHAT_HISTORY.delete(SUMMARY_KEY(chatId));
  } catch (_) {}
}

export function historyToTranscript(history, maxChars = 12000) {
  const lines = [];
  for (const item of history || []) {
    const role = item.role || "user";
    const texts = (item.parts || [])
      .map((p) => {
        if (p.text) return p.text.slice(0, 600);
        if (p.functionCall) return `[tool:${p.functionCall.name}(${JSON.stringify(p.functionCall.args || {}).slice(0, 120)})]`;
        if (p.functionResponse) {
          const c = p.functionResponse.response?.content;
          const s = typeof c === "string" ? c : JSON.stringify(c ?? "");
          return `[result:${p.functionResponse.name} -> ${s.slice(0, 200)}]`;
        }
        return "";
      })
      .filter(Boolean)
      .join(" ");
    if (texts) lines.push(`${role}: ${texts}`);
  }
  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  const half = Math.floor(maxChars / 2);
  return `${joined.slice(0, half)}\n...[dipotong]...\n${joined.slice(-half)}`;
}

function deterministicFallbackSummary(older, prevSummary) {
  const userPrompts = [];
  for (const m of older || []) {
    if (m.role === "user") {
      const txt = (m.parts || []).map((p) => p.text).filter(Boolean).join(" ").trim();
      if (txt) userPrompts.push(`- User: ${txt.slice(0, 140)}`);
    }
  }
  const tail = userPrompts.slice(-6);
  return [prevSummary ? `Ringkasan sebelumnya:\n${prevSummary.slice(0, 600)}` : null, ...tail]
    .filter(Boolean)
    .join("\n")
    .slice(0, 1800);
}

export async function summarizeWithProvider(transcript, prevSummary, env, fetchImpl = fetch) {
  const systemPrompt =
    "Ringkas riwayat percakapan berikut menjadi 6-10 poin padat Bahasa Indonesia (maksimal 350 kata). " +
    "Pertahankan: repo/branch/PR aktif, keputusan teknis, preferensi user, dan status tugas yang sedang dikerjakan atau belum selesai.";
  const userMsg = [
    prevSummary ? `RINGKASAN SEBELUMNYA:\n${prevSummary}\n` : null,
    `PERCAKAPAN TERBARU YANG DIPADATKAN:\n${transcript}`,
  ].filter(Boolean).join("\n");

  const splitCsv = (v) => (v || "").split(",").map((s) => s.trim()).filter(Boolean);
  const attempts = [];

  const nvKey = splitCsv(env?.NVIDIA_API_KEY)[0];
  if (nvKey) {
    attempts.push(async () => {
      const model = splitCsv(env.NVIDIA_MODELS)[0] || "nvidia/nemotron-3.5-lightning-30b-a3b";
      const res = await fetchImpl("https://integrate.api.nvidia.com/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${nvKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userMsg }],
          temperature: 0.2,
          max_tokens: 700,
          chat_template_kwargs: { enable_thinking: false },
        }),
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data.choices?.[0]?.message?.content?.trim() || null;
    });
  }

  const orKey = splitCsv(env?.OPENROUTER_API_KEY)[0];
  if (orKey) {
    attempts.push(async () => {
      const model = splitCsv(env.OPENROUTER_MODELS)[0] || "openrouter/free";
      const res = await fetchImpl("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${orKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userMsg }],
          temperature: 0.2,
          max_tokens: 700,
        }),
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data.choices?.[0]?.message?.content?.trim() || null;
    });
  }

  const grKey = splitCsv(env?.GROQ_API_KEY)[0];
  if (grKey && (env?.GROQ_ENABLED || "false").toLowerCase() === "true") {
    attempts.push(async () => {
      const model = splitCsv(env.GROQ_MODELS)[0] || "openai/gpt-oss-20b";
      const res = await fetchImpl("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${grKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userMsg.slice(0, 6000) }],
          temperature: 0.2,
          max_tokens: 600,
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data.choices?.[0]?.message?.content?.trim() || null;
    });
  }

  for (const run of attempts) {
    try {
      const summary = await run();
      if (summary) return summary;
    } catch (_) {}
  }
  return null;
}

export async function compactChatSession(env, chatId, { keepRecent = 8, minMessages = 10, fetchImpl = fetch } = {}) {
  const history = await getHistory(env, chatId, 160);
  if (history.length < minMessages || history.length <= keepRecent) {
    return { compacted: false, reason: "too_short", keptCount: history.length };
  }

  let cut = history.length - keepRecent;
  while (cut < history.length && history[cut].role !== "user") {
    cut++;
  }
  if (cut === 0 || cut >= history.length) {
    return { compacted: false, reason: "no_clean_split", keptCount: history.length };
  }

  const older = history.slice(0, cut);
  const recent = history.slice(cut);
  const prevSummary = await getSessionSummary(env, chatId);
  const transcript = historyToTranscript(older);
  const summary = (await summarizeWithProvider(transcript, prevSummary, env, fetchImpl))
    || deterministicFallbackSummary(older, prevSummary);

  if (env?.CHAT_HISTORY?.put) {
    await env.CHAT_HISTORY.put(SUMMARY_KEY(chatId), summary, { expirationTtl: SUMMARY_TTL_SECONDS });
  }
  await replaceHistory(env, chatId, recent);

  return {
    compacted: true,
    summarizedCount: older.length,
    keptCount: recent.length,
    summary,
  };
}
