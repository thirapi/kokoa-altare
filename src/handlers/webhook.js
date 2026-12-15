import { MAX_HISTORY, RATE_LIMIT_SECONDS } from "../config.js";
import { sendTelegramMessage } from "../services/telegram.js";
import { processMessage } from "./message.js";
import { checkGeminiQuota } from "../services/gemini.js";
import { checkGroqQuota } from "../services/groq.js";
import { clearHistory, acquireChatLock, releaseChatLock } from "../db/index.js";
import { logError, getRecentErrors } from "../utils/logger.js";
import { isValidTelegramWebhook } from "../utils/auth.js";
import { getChatState, markUpdateSeen } from "../db/chat-state.js";
import { cancelActiveRun, hasActiveRun, enqueueSteering } from "../agent/active-runs.js";

// Identitas bot sendiri (untuk filter mention grup: hanya balas kalau BOT yang di-tag,
// bukan saat user tag orang lain). Di-cache 7 hari di KV; bisa dioverride via BOT_USERNAME.
async function getBotIdentity(env) {
  if (env.BOT_USERNAME) {
    return { username: String(env.BOT_USERNAME).replace(/^@/, "").toLowerCase(), id: null };
  }
  try {
    const cached = await env.CHAT_HISTORY.get("bot_identity");
    if (cached) return JSON.parse(cached);
  } catch (_) {}
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getMe`, {
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`getMe HTTP ${res.status}`);
  const data = await res.json();
  const ident = {
    username: (data.result?.username || "").toLowerCase(),
    id: data.result?.id ?? null,
  };
  if (!ident.username) throw new Error("getMe tanpa username");
  try {
    await env.CHAT_HISTORY.put("bot_identity", JSON.stringify(ident), { expirationTtl: 7 * 24 * 3600 });
  } catch (_) {}
  return ident;
}

// Cek apakah pesan grup memang men-tag BOT (bukan orang lain).
// Dipisah agar bisa di-unit-test.
export function isBotMentioned(message, botIdent) {
  const text = message.text || message.caption || "";
  if (message.reply_to_message?.from?.is_bot) return true;
  const entities = message.entities || message.caption_entities || [];
  if (botIdent?.username) {
    if (text.toLowerCase().includes("@" + botIdent.username)) return true;
    if (botIdent.id && entities.some(e => e.type === "text_mention" && String(e.user?.id) === String(botIdent.id))) {
      return true;
    }
    return false;
  }
  // Fallback longgar bila identitas bot tak diketahui
  return text.includes("@") || entities.some(e => e.type === "mention" || e.type === "text_mention");
}

export async function handleWebhook(request, env, ctx) {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  // Tolak update palsu: Telegram mengirim header ini bila setWebhook pakai secret_token.
  if (!isValidTelegramWebhook(request, env)) {
    console.warn("[Webhook] Rejected: invalid X-Telegram-Bot-Api-Secret-Token");
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    const payload = await request.json();
    let message = payload.message || payload.edited_message;
    const updateId = payload.update_id;

    if (payload.callback_query) {
      const cb = payload.callback_query;
      message = {
        chat: cb.message.chat,
        from: cb.from,
        text: cb.data,
        message_id: cb.message.message_id,
        isCallback: true, // tombol inline = invokasi eksplisit, lewati filter mention grup
      };
      // Hilangkan spinner loading di tombol yang diklik (fire-and-forget)
      ctx.waitUntil(
        fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callback_query_id: cb.id }),
        }).catch(() => {})
      );
    }

    if (!message || !message.chat || !message.chat.id) {
      return new Response("OK", { status: 200 });
    }

    const chatId = String(message.chat.id);
    const senderId = message.from ? String(message.from.id) : "";

    const allowedIds = (env.ALLOWED_USER_ID || "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);

    // Normalisasi ID: Hapus "-100" jika supergroup untuk kecocokan toleran
    const normalizeId = (idStr) => idStr.replace(/^-100/, "-");
    const normChatId = normalizeId(chatId);
    const normSenderId = normalizeId(senderId);

    const isAllowed = allowedIds.some((id) => {
      const normAllowed = normalizeId(id);
      return normAllowed === normChatId || normAllowed === normSenderId || id === chatId || id === senderId;
    });

    if (!isAllowed) {
      console.warn(`Unauthorized access: chatId=${chatId}, senderId=${senderId}. Allowed: ${allowedIds.join(", ")}`);
      return new Response("OK", { status: 200 });
    }

    // Jika pesan dari Grup / Supergroup, respon jika BOT di-mention/di-reply, atau command eksplisit.
    // Tag ke orang lain (misal @pacar) TIDAK boleh men-trigger bot.
    const isGroup = message.chat.type === "group" || message.chat.type === "supergroup";
    if (isGroup) {
      const text = message.text || message.caption || "";
      const botIdent = await getBotIdentity(env).catch(() => null);
      const isMentioned = isBotMentioned(message, botIdent);
      const _lc = text.trim().toLowerCase();
      const isExplicitCommand = _lc.startsWith("/skill") || _lc === "/plan" || _lc === "/build" || _lc === "/cancel" || _lc === "/stop" || _lc === "/compact" || _lc.startsWith("/mcp") || _lc.startsWith("/policy");
      if (!isMentioned && !isExplicitCommand && !message.isCallback) {
        return new Response("OK", { status: 200 });
      }
    }

    const chatState = await getChatState(env, chatId);
    const lastUpdateId = chatState.lastUpdateId;
    if (lastUpdateId === String(updateId)) {
      console.log(`Duplicate update ${updateId} for chat ${chatId}, skipping.`);
      return new Response("OK", { status: 200 });
    }

    let text = message.text || message.caption || "";
    let normalizedText = text.trim().toLowerCase();

    // Tombol approval ✅/❌ untuk tool berisiko (suspend → resume loop)
    if (normalizedText.startsWith("approve:") || normalizedText.startsWith("deny:")) {
      const sepIdx = normalizedText.indexOf(":");
      const decision = normalizedText.slice(0, sepIdx);
      const approvalId = normalizedText.slice(sepIdx + 1).trim();
      ctx.waitUntil((async () => {
        const { loadApproval, saveApproval } = await import("../agent/approval.js");
        const approval = await loadApproval(env, approvalId);
        if (!approval || !approval.snapshot) {
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "approval-nya udah kedaluwarsa wkwk (berlaku 1 jam). kirim ulang aja perintahnya");
          return;
        }
        // Sudah diproses (ketuk ganda / callback ganda dari Telegram) —
        // JANGAN vonis kedaluwarsa, cukup beri tahu.
        if (approval.status === "approved" || approval.status === "denied") {
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId,
            `yang ini udah aku proses tadi (${approval.status === "approved" ? "lanjut" : "batal"}) wkwk. tunggu hasilnya ya, atau ketuk tombol approval yang paling baru kalo ada`);
          return;
        }
        if (approval.status !== "pending") {
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "approval-nya udah kedaluwarsa wkwk (berlaku 1 jam). kirim ulang aja perintahnya");
          return;
        }
        const acquired = await acquireChatLock(env, chatId);
        if (!acquired) {
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "bentar, masih ada yg jalan. klik lagi tombolnya abis ini ya");
          return;
        }
        // Tandai consumed (BUKAN hapus) agar ketukan ganda Telegram tidak
        // divonis "kedaluwarsa". Record hidup 5 menit untuk jendela double-tap.
        await saveApproval(env, approvalId,
          { status: decision === "approve" ? "approved" : "denied", snapshot: approval.snapshot }, 300);
        // Copot tombol dari pesan yang diketuk agar tidak diketuk ulang (best-effort).
        if (message.message_id) {
          try {
            await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editMessageReplyMarkup`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                chat_id: Number(chatId),
                message_id: message.message_id,
                reply_markup: { inline_keyboard: [] },
              }),
            });
          } catch (_) {}
        }
        const snap = approval.snapshot;
        const resume = {
          contents: snap.contents,
          historyLen: snap.historyLen || 0,
          pendingTool: snap.pending || null,
          grantedKey: decision === "approve" ? snap.pending?.key : null,
          deniedKey: decision === "deny" ? snap.pending?.key : null,
        };
        try {
          const { runAgentLoop, buildProviderConfigs } = await import("./message.js");
          const providerConfigs = await buildProviderConfigs(env);
          const result = await runAgentLoop(
            snap.contents, env, String(snap.chatId || chatId), snap.userPrompt || "",
            providerConfigs, [], Date.now(),
            { runtime: "altare", resume }
          );
          const { addHistory, trimHistory } = await import("../db/index.js");
          const { markdownToRichHtml } = await import("../utils/formatter.js");
          const maxHistory = Number(env.MAX_HISTORY) > 0 ? Number(env.MAX_HISTORY) : MAX_HISTORY;
          const fullContents = result.contents || snap.contents;
          const newContent = fullContents.slice(snap.historyLen || 0);
          if (newContent.length > 0) {
            const cleaned = newContent.map(c => ({
              role: c.role,
              parts: (c.parts || []).map(p => p.inline_data ? { text: `[Media: ${p.inline_data.mime_type}]` } : p),
            }));
            await addHistory(env, String(snap.chatId || chatId), cleaned);
            await trimHistory(env, String(snap.chatId || chatId), maxHistory);
          }
          if (result.escalationTriggered) {
            await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "tugas ini butuh akses sistem yang lebih dalam. aku kerjakan di GitHub Actions ya...");
          } else if (result.finalText) {
            await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, markdownToRichHtml(result.finalText));
          } else {
            const { noFinalTextMessage } = await import("../utils/net.js");
            await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, noFinalTextMessage(result));
          }
        } catch (e) {
          console.error("[Approval] Resume failed:", e);
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "yah gagal lanjutin tugasnya... coba kirim ulang ya!");
        } finally {
          await releaseChatLock(env, chatId);
        }
      })());
      await markUpdateSeen(env, chatId, updateId);
      return new Response("OK", { status: 200 });
    }

    // Command /skill <nama> [prompt]: paksa skill tertentu untuk pesan ini (+10 menit ke depan),
    // atau /skill reload untuk muat ulang SKILL.md eksternal.
    if (normalizedText.startsWith("/skill")) {
      const { getSkill, setForcedSkill, getAllSkills, reloadExternalSkills } = await import("../agent/skills.js");
      const parts = text.trim().split(/\s+/);
      const skillName = (parts[1] || "").toLowerCase();
      if (skillName === "reload") {
        const res = reloadExternalSkills(env.SKILLS_DIR || "/etc/kokoa-altare/skills");
        const list = res.names.length > 0 ? res.names.join(", ") : "(kosong)";
        ctx.waitUntil(sendTelegramMessage(
          env.TELEGRAM_BOT_TOKEN, chatId,
          `skill eksternal dimuat ulang: <b>${res.loaded}</b> skill (${list}).`
        ));
        await markUpdateSeen(env, chatId, updateId);
        return new Response("OK", { status: 200 });
      }
      const skill = getSkill(skillName);
      if (!skill) {
        const names = getAllSkills().map(s => s.name).join(", ");
        ctx.waitUntil(sendTelegramMessage(
          env.TELEGRAM_BOT_TOKEN, chatId,
          `skillnya ga ketemu bjir. yg ada: ${names}. contoh: /skill review-pr tolong review pr 42 di thirapi/kokoa-agent`
        ));
        await markUpdateSeen(env, chatId, updateId);
        return new Response("OK", { status: 200 });
      }
      await setForcedSkill(env, chatId, skill.name);
      const remainder = parts.slice(2).join(" ").trim();
      if (!remainder) {
        ctx.waitUntil((async () => {
          await markUpdateSeen(env, chatId, updateId);
          await sendTelegramMessage(
            env.TELEGRAM_BOT_TOKEN, chatId,
            `skill ${skill.name} aktif 10 menit ke depan wkwk. tinggal kirim aja maumu apa`
          );
        })());
        return new Response("OK", { status: 200 });
      }
      if (message.text) message.text = remainder;
      if (message.caption) message.caption = remainder;
      text = remainder;
      normalizedText = text.trim().toLowerCase();
    }

    // Command /plan (kunci read-only) / /build (buka full akses)
    if (normalizedText === "/plan" || normalizedText === "/build") {
      const mode = normalizedText === "/plan" ? "plan" : "build";
      ctx.waitUntil((async () => {
        const { setAgentMode } = await import("../agent/mode.js");
        await setAgentMode(env, chatId, mode);
        await markUpdateSeen(env, chatId, updateId);
        await sendTelegramMessage(
          env.TELEGRAM_BOT_TOKEN, chatId,
          mode === "plan"
            ? "mode plan aktif wkwk. aku cuma observasi + analisis dulu, ga akan utak-atik apa2. santai aja kirim maumu apa"
            : "mode build aktif gass!! aku bisa eksekusi penuh lagi. mau kerjain apa?"
        );
      })());
      return new Response("OK", { status: 200 });
    }

    // Command /cancel atau /stop: hentikan paksa agent loop yang sedang berjalan
    if (normalizedText === "/cancel" || normalizedText === "/stop") {
      ctx.waitUntil((async () => {
        await markUpdateSeen(env, chatId, updateId);
        const cancelled = cancelActiveRun(chatId);
        await env.CHAT_HISTORY.delete(`pending:${chatId}`).catch(() => {});
        if (!cancelled) {
          await Promise.resolve(releaseChatLock(env, chatId)).catch(() => {});
        }
        await sendTelegramMessage(
          env.TELEGRAM_BOT_TOKEN,
          chatId,
          cancelled
            ? "oke, tugas yang lagi jalan udah aku hentikan ya!"
            : "lagi ga ada tugas yang jalan kok."
        );
      })());
      return new Response("OK", { status: 200 });
    }

    if (normalizedText === "/start" || normalizedText === "/reset") {
      ctx.waitUntil((async () => {
        await markUpdateSeen(env, chatId, updateId);
        await clearHistory(env, chatId);
        await import("../agent/session-compact.js").then((m) => m.clearSessionSummary(env, chatId)).catch(() => {});
        await releaseChatLock(env, chatId);
        await sendTelegramMessage(
          env.TELEGRAM_BOT_TOKEN,
          chatId,
          "oke, memorinya udh aku hapus ya. yuk kita mulai obrolan baru lagi, mau bahas apa nih?",
        );
      })());
      return new Response("OK", { status: 200 });
    }

    if (normalizedText === "/compact") {
      ctx.waitUntil((async () => {
        await markUpdateSeen(env, chatId, updateId);
        try {
          const { compactChatSession } = await import("../agent/session-compact.js");
          const res = await compactChatSession(env, chatId, { keepRecent: 8, minMessages: 10 });
          const escHtml = (s) => String(s || "").replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
          const msg = res.compacted
            ? `sip! ${res.summarizedCount} pesan lama sudah aku ringkas (${res.keptCount} pesan terbaru tetap disimpan).\n\n<b>Ringkasan aktif:</b>\n${escHtml(res.summary.slice(0, 800))}`
            : `obrolan masih singkat (${res.keptCount} pesan), belum perlu di-compact kok wkwk`;
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, msg);
        } catch (err) {
          console.error("Compact error:", err);
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "gagal compact sesi nih, coba lagi nanti ya.");
        }
      })());
      return new Response("OK", { status: 200 });
    }

    if (normalizedText === "/mcp" || normalizedText.startsWith("/mcp ")) {
      ctx.waitUntil((async () => {
        await markUpdateSeen(env, chatId, updateId);
        const escHtml = (s) => String(s || "").replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
        const renderStatuses = (statuses, toolCount) => {
          if (!statuses || statuses.length === 0) {
            return "belum ada server MCP yang dikonfigurasi. tambahkan via `/mcp add <nama> <url>` atau `/etc/kokoa-altare/mcp.json`.";
          }
          const lines = statuses.map((s) => {
            const st = s.connected
              ? `✅ ${s.toolCount} tool`
              : (s.needsAuth ? `🔐 perlu auth (/mcp auth ${escHtml(s.name)})` : `❌ ${escHtml(s.error || "offline")}`);
            return `• <b>${escHtml(s.name)}</b> (${escHtml(s.transport)}) — ${st}${s.readOnly ? " [read-only]" : ""}`;
          });
          return `<b>Status Server MCP (${toolCount} tool):</b>\n\n${lines.join("\n")}`;
        };

        try {
          const { getActiveMcpManager } = await import("../mcp/manager.js");
          const { beginMcpOAuthPrompt, completeMcpOAuth, parseOAuthCallbackInput } = await import("../mcp/oauth.js");
          const mgr = env?.MCP_MANAGER || getActiveMcpManager();
          if (!mgr) {
            await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "MCP client belum diinisialisasi di host ini.");
            return;
          }

          const tokens = text.trim().split(/\s+/);
          const sub = (tokens[1] || "").toLowerCase();

          if (!sub || sub === "reload") {
            const statuses = sub === "reload" ? await mgr.reload() : mgr.status();
            await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, renderStatuses(statuses, mgr.getToolCount()));
            return;
          }

          if (sub === "add") {
            const name = tokens[2];
            const url = tokens[3];
            if (!name || !url) {
              await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "format: `/mcp add &lt;nama&gt; &lt;url&gt;`");
              return;
            }
            const { name: cleanName, status } = await mgr.addServer(name, { url });
            if (status?.needsAuth && status.url) {
              await beginMcpOAuthPrompt({
                serverName: cleanName,
                mcpUrl: status.url,
                chatId,
                env,
                wwwAuthenticate: status.wwwAuthenticate || "",
                store: mgr.getOAuthStore?.(),
                sendMessage: sendTelegramMessage,
              });
              return;
            }
            await sendTelegramMessage(
              env.TELEGRAM_BOT_TOKEN,
              chatId,
              status?.connected
                ? `✅ MCP <b>${escHtml(cleanName)}</b> terpasang (${status.toolCount} tool aktif).`
                : `⚠️ MCP <b>${escHtml(cleanName)}</b> disimpan, tapi belum tersambung: ${escHtml(status?.error || "offline")}`,
            );
            return;
          }

          if (sub === "auth") {
            const name = (tokens[2] || "").toLowerCase();
            if (!name) {
              await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "format: `/mcp auth &lt;nama&gt;`");
              return;
            }
            const cfg = mgr.getServerConfig?.(name);
            const st = mgr.status().find((s) => s.name === name);
            const mcpUrl = cfg?.url || st?.url;
            if (!mcpUrl) {
              await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `server MCP <b>${escHtml(name)}</b> belum terdaftar atau tidak memakai URL HTTP.`);
              return;
            }
            await beginMcpOAuthPrompt({
              serverName: name,
              mcpUrl,
              chatId,
              env,
              wwwAuthenticate: st?.wwwAuthenticate || "",
              store: mgr.getOAuthStore?.(),
              sendMessage: sendTelegramMessage,
            });
            return;
          }

          if (sub === "callback") {
            const rawCb = tokens.slice(2).join(" ");
            const parsed = parseOAuthCallbackInput(rawCb);
            if (!parsed) {
              await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "format: `/mcp callback &lt;url_redirect_oauth&gt;` (harus berisi code &amp; state).");
              return;
            }
            const done = await completeMcpOAuth({ code: parsed.code, state: parsed.state, env, store: mgr.getOAuthStore?.() });
            const statuses = await mgr.reload();
            const cnt = statuses.find((s) => s.name === done.serverName)?.toolCount || 0;
            await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `✅ MCP <b>${escHtml(done.serverName)}</b> berhasil terhubung (${cnt} tool aktif)!`);
            return;
          }

          if (sub === "remove" || sub === "rm") {
            const name = tokens[2];
            if (!name) {
              await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "format: `/mcp remove &lt;nama&gt;`");
              return;
            }
            const res = await mgr.removeServer(name);
            await sendTelegramMessage(
              env.TELEGRAM_BOT_TOKEN,
              chatId,
              res.removed ? `🗑️ MCP <b>${escHtml(res.name)}</b> dihapus (${mgr.getToolCount()} tool tersisa).` : `server MCP <b>${escHtml(res.name)}</b> tidak ditemukan.`,
            );
            return;
          }

          await sendTelegramMessage(
            env.TELEGRAM_BOT_TOKEN,
            chatId,
            "perintah /mcp:\n• `/mcp` — lihat status\n• `/mcp reload` — muat ulang\n• `/mcp add &lt;nama&gt; &lt;url&gt;` — pasang remote MCP\n• `/mcp auth &lt;nama&gt;` — login OAuth\n• `/mcp callback &lt;url&gt;` — selesaikan OAuth manual\n• `/mcp remove &lt;nama&gt;` — hapus server",
          );
        } catch (err) {
          console.error("MCP command error:", err);
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `gagal memproses /mcp: ${escHtml(err?.message || err)}`);
        }
      })());
      return new Response("OK", { status: 200 });
    }

    if (normalizedText === "/routine" || normalizedText.startsWith("/routine ")) {
      ctx.waitUntil((async () => {
        await markUpdateSeen(env, chatId, updateId);
        const escHtml = (s) => String(s || "").replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
        try {
          const { getRoutines, getRoutineById, setRoutineEnabled, deleteRoutine } = await import("../db/index.js");
          const { formatRoutineSummary, runRoutine } = await import("../agent/routines.js");
          const tokens = text.trim().split(/\s+/);
          const sub = (tokens[1] || "").toLowerCase();
          const argId = Number(tokens[2]);

          if (!sub || sub === "list") {
            const list = await getRoutines(env, chatId);
            const body = list.length === 0
              ? "belum ada routine proaktif terjadwal.\n\ncontoh buat lewat chat:\n<i>\"buatin routine jam 06:30 WIB tiap senin-jumat buat cek jadwal + deadline kulino hari ini\"</i>"
              : `<b>Proactive Routines (${list.length}):</b>\n\n${list.map(formatRoutineSummary).join("\n")}\n\nperintah: <code>/routine run &lt;id&gt;</code> · <code>/routine off &lt;id&gt;</code> · <code>/routine on &lt;id&gt;</code> · <code>/routine delete &lt;id&gt;</code>`;
            await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, body);
            return;
          }

          if (sub === "run") {
            if (!Number.isInteger(argId) || argId <= 0) {
              await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "format: <code>/routine run &lt;id&gt;</code>");
              return;
            }
            const routine = await getRoutineById(env, chatId, argId);
            if (!routine) {
              await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `routine #${argId} tidak ditemukan.`);
              return;
            }
            await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `⏳ menjalankan routine <b>#${argId} ${escHtml(routine.name)}</b>...`);
            const outcome = await runRoutine(routine, env);
            if (outcome.status === "no_alert") {
              await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `✅ routine <b>#${argId}</b> selesai: tidak ada alert baru (<code>[NO_ALERT]</code>).`);
            } else if (outcome.status === "busy") {
              await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `⏳ chat sedang sibuk memproses pesan lain, coba lagi sebentar.`);
            } else if (outcome.status === "error") {
              await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `❌ routine <b>#${argId}</b> gagal: ${escHtml(outcome.error || "unknown")}`);
            }
            return;
          }

          if (sub === "on" || sub === "off") {
            if (!Number.isInteger(argId) || argId <= 0) {
              await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `format: <code>/routine ${sub} &lt;id&gt;</code>`);
              return;
            }
            const ok = await setRoutineEnabled(env, chatId, argId, sub === "on");
            await sendTelegramMessage(
              env.TELEGRAM_BOT_TOKEN,
              chatId,
              ok ? `routine #${argId} ${sub === "on" ? "diaktifkan 🟢" : "dijeda ⏸️"}.` : `routine #${argId} tidak ditemukan.`,
            );
            return;
          }

          if (sub === "delete" || sub === "rm") {
            if (!Number.isInteger(argId) || argId <= 0) {
              await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "format: <code>/routine delete &lt;id&gt;</code>");
              return;
            }
            const ok = await deleteRoutine(env, chatId, argId);
            await sendTelegramMessage(
              env.TELEGRAM_BOT_TOKEN,
              chatId,
              ok ? `🗑️ routine #${argId} dihapus.` : `routine #${argId} tidak ditemukan.`,
            );
            return;
          }

          await sendTelegramMessage(
            env.TELEGRAM_BOT_TOKEN,
            chatId,
            "perintah /routine:\n• <code>/routine</code> — lihat daftar\n• <code>/routine run &lt;id&gt;</code> — jalankan sekarang\n• <code>/routine on &lt;id&gt;</code> / <code>off &lt;id&gt;</code>\n• <code>/routine delete &lt;id&gt;</code> — hapus",
          );
        } catch (err) {
          console.error("Routine command error:", err);
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `gagal memproses /routine: ${escHtml(err?.message || err)}`);
        }
      })());
      return new Response("OK", { status: 200 });
    }

    if (normalizedText === "/browser" || normalizedText.startsWith("/browser ")) {
      ctx.waitUntil((async () => {
        await markUpdateSeen(env, chatId, updateId);
        const escHtml = (s) => String(s || "").replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
        try {
          const {
            getBrowserBridge,
            issueBrowserPairToken,
            revokeBrowserPairToken,
            grantBrowserAutoSession,
            revokeBrowserAutoSession,
            hasBrowserAutoSession,
          } = await import("../browser/bridge.js");
          const { cancelActiveRun } = await import("../agent/active-runs.js");
          const bridge = env?.BROWSER_BRIDGE || getBrowserBridge();
          const tokens = text.trim().split(/\s+/);
          const sub = (tokens[1] || "").toLowerCase();

          if (!sub || sub === "status") {
            const st = bridge.getStatus(chatId);
            const auto = await hasBrowserAutoSession(env, chatId);
            const origin = String(env.WORKER_URL || "https://cocoa.insm.web.id").replace(/\/+$/, "");
            const lines = [
              `<b>Browser Companion (${escHtml(origin)})</b>`,
              st.connected
                ? `• Status: 🟢 <b>Terhubung</b> (${escHtml(st.browser)} v${escHtml(st.version)})`
                : "• Status: 🔴 <b>Offline</b> (buka Chrome/Brave dengan Cocoa Extension aktif)",
              `• Mode Approval: ${auto ? "⚡ Auto-approve sesi aktif" : "🛡️ Wajib konfirmasi tombol tiap aksi"}`,
              "",
              "Perintah:",
              "• <code>/browser pair</code> — buat pairing token baru",
              "• <code>/browser auto [menit]</code> — izinkan aksi browser tanpa tombol tiap klik (maks 60 menit)",
              "• <code>/browser lock</code> — kembali minta izin tiap aksi",
              "• <code>/browser stop</code> — hentikan aksi browser aktif",
              "• <code>/browser revoke</code> — putus & hapus token extension",
            ];
            await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, lines.join("\n"));
            return;
          }

          if (sub === "pair") {
            const { token } = await issueBrowserPairToken(env, chatId);
            const origin = String(env.WORKER_URL || "https://cocoa.insm.web.id").replace(/\/+$/, "");
            await sendTelegramMessage(
              env.TELEGRAM_BOT_TOKEN,
              chatId,
              `<b>Pairing Token Browser Companion</b>\n\n1. Muat folder <code>extension/</code> di <code>brave://extensions</code> atau <code>chrome://extensions</code> (Developer Mode → Load unpacked).\n2. Isi Server URL: <code>${escHtml(origin)}</code>\n3. Tempel Pairing Token ini di popup extension (ketuk untuk salin):\n<pre>${escHtml(token)}</pre>\n<i>Token bersifat rahasia — jangan bagikan ke siapa pun. Kapan pun bisa dicabut lewat /browser revoke.</i>`,
            );
            return;
          }

          if (sub === "auto") {
            const mins = Number(tokens[2]) || 10;
            const res = await grantBrowserAutoSession(env, chatId, mins);
            await sendTelegramMessage(
              env.TELEGRAM_BOT_TOKEN,
              chatId,
              `⚡ Mode auto-approve browser aktif selama <b>${res.minutes} menit</b>. (Catatan: jika halaman mengandung pola prompt injection, izin tombol tetap diminta. Ketik <code>/browser lock</code> untuk kunci kembali kapan saja.)`,
            );
            return;
          }

          if (sub === "lock") {
            await revokeBrowserAutoSession(env, chatId);
            await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "🛡️ Mode ketat aktif: setiap aksi tulis browser wajib konfirmasi tombol Telegram.");
            return;
          }

          if (sub === "stop") {
            bridge.abortSession(chatId, "telegram_stop");
            await revokeBrowserAutoSession(env, chatId);
            cancelActiveRun(chatId);
            await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "🛑 Aksi browser dihentikan.");
            return;
          }

          if (sub === "revoke") {
            await revokeBrowserPairToken(env, chatId, bridge);
            await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "🗑️ Pairing token browser dicabut dan koneksi diputus.");
            return;
          }

          await sendTelegramMessage(
            env.TELEGRAM_BOT_TOKEN,
            chatId,
            "perintah /browser:\n• <code>/browser</code> — cek status\n• <code>/browser pair</code> — buat pairing token\n• <code>/browser auto [menit]</code> — izinkan sesi otomatis\n• <code>/browser lock</code> — wajib izin tiap aksi\n• <code>/browser stop</code> — hentikan aksi\n• <code>/browser revoke</code> — cabut token",
          );
        } catch (err) {
          console.error("Browser command error:", err);
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `gagal memproses /browser: ${escHtml(err?.message || err)}`);
        }
      })());
      return new Response("OK", { status: 200 });
    }

    if (normalizedText === "/policy" || normalizedText === "/policy reload") {
      ctx.waitUntil((async () => {
        await markUpdateSeen(env, chatId, updateId);
        try {
          const { reloadPolicy, getActivePolicy, getActivePolicyMeta, formatPolicyStatus } = await import("../agent/policy.js");
          const cfgPath = env.POLICY_CONFIG_PATH || "/etc/kokoa-altare/policy.json";
          if (normalizedText === "/policy reload") {
            reloadPolicy(cfgPath);
          }
          const msg = formatPolicyStatus(getActivePolicy(env), { ...getActivePolicyMeta(), path: cfgPath });
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, msg);
        } catch (err) {
          console.error("Policy command error:", err);
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "gagal memproses perintah /policy.");
        }
      })());
      return new Response("OK", { status: 200 });
    }

    if (normalizedText === "/help" || normalizedText === "/menu") {
      ctx.waitUntil((async () => {
        await markUpdateSeen(env, chatId, updateId);
        const helpMsg =
          "<b>Halo! Pilih menu cepat di bawah ini atau ketik langsung permintaanmu:</b>";
        const inlineKeyboard = {
          inline_keyboard: [
            [
              { text: "📊 Status Kuota", callback_data: "/quota" },
              { text: "🔄 Reset Chat", callback_data: "/reset" }
            ],
            [
              { text: "📝 Mode Plan", callback_data: "/plan" },
              { text: "🔨 Mode Build", callback_data: "/build" }
            ],
            [
              { text: "🔍 Skill: Review PR", callback_data: "/skill review-pr" },
              { text: "📋 Skill: Trello", callback_data: "/skill trello-triage" }
            ],
            [
              { text: "🗺️ Skill: Repo Tour", callback_data: "/skill repo-tour" },
              { text: "🐞 Debug Logs", callback_data: "/logs" }
            ],
            [
              { text: "🔓 Unblock Cooldown", callback_data: "/unblock" },
              { text: "🗜️ Compact Chat", callback_data: "/compact" },
              { text: "🛑 Stop Tugas", callback_data: "/cancel" }
            ]
          ]
        };
        await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, helpMsg, inlineKeyboard);
      })());
      return new Response("OK", { status: 200 });
    }

    if (normalizedText === "/unblock") {
      ctx.waitUntil((async () => {
        try {
          await markUpdateSeen(env, chatId, updateId);
          const geminiKeys = (env.GEMINI_API_KEYS || "").split(",").map((k) => k.trim()).filter(Boolean);
          const groqKeys = (env.GROQ_API_KEY || "").split(",").map((k) => k.trim()).filter(Boolean);
          const cerebrasKeys = (env.CEREBRAS_API_KEY || "").split(",").map((k) => k.trim()).filter(Boolean);
          const openrouterKeys = (env.OPENROUTER_API_KEY || "").split(",").map((k) => k.trim()).filter(Boolean);
          const nvidiaKeys = (env.NVIDIA_API_KEY || "").split(",").map((k) => k.trim()).filter(Boolean);
          const allKeys = [...geminiKeys, ...groqKeys, ...cerebrasKeys, ...openrouterKeys, ...nvidiaKeys];
          const deletePromises = [
            ...allKeys.map(key => env.CHAT_HISTORY.delete(`cooldown:${key.slice(-6)}`)),
            ...["gemini", "cerebras", "openrouter", "groq", "nvidia"].map(p => env.CHAT_HISTORY.delete(`cooldown_provider:${p}`)),
          ];
          await Promise.all([
            ...deletePromises,
            releaseChatLock(env, chatId),
          ]);
          await sendTelegramMessage(
            env.TELEGRAM_BOT_TOKEN,
            chatId,
            "oke, semua status yang macet udh direset ya! aku siap lagi nih",
          );
        } catch (err) {
          console.error("Unblock Error:", err);
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "aduh, gagal reset blacklist nih...");
        }
      })());
      return new Response("OK", { status: 200 });
    }

    // /retry: ulangi tugas terakhir (prompt teks terakhir).
    if (normalizedText === "/retry") {
      const last = await env.CHAT_HISTORY.get(`last_prompt:${chatId}`);
      if (!last) {
        ctx.waitUntil(sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "ga ada tugas terakhir yang bisa diulang wkwk"));
        return new Response("OK", { status: 200 });
      }
      message = { ...message, text: last, caption: undefined, photo: undefined, voice: undefined, document: undefined };
      text = last;
      normalizedText = last.trim().toLowerCase();
    }

    // /trace: jejak langkah demi langkah tugas terakhir (LLM, tool, approval, durasi).
    if (normalizedText === "/trace") {
      ctx.waitUntil((async () => {
        await markUpdateSeen(env, chatId, updateId);
        const { getLatestTaskTrace } = await import("../db/index.js");
        const { formatTrace } = await import("../agent/trace.js");
        await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, formatTrace(await getLatestTaskTrace(env, chatId)));
      })());
      return new Response("OK", { status: 200 });
    }

    if (normalizedText === "/logs" || normalizedText === "/error" || normalizedText === "/debug") {
      ctx.waitUntil((async () => {
        try {
          await markUpdateSeen(env, chatId, updateId);
          const errors = await getRecentErrors(env, chatId, 10);
          if (errors.length === 0) {
            await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "belum ada error yg tercatat.");
            return;
          }
          const lines = errors.map((e, i) => {
            const time = new Date(e.timestamp).toLocaleString("id-ID", { timeZone: "Asia/Jakarta" });
            return `${i + 1}. [${time}] (${e.context})\n   ${e.message}`;
          });
          const msg = `<b>error log terbaru:</b>\n\n${lines.join("\n\n")}`;
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, msg);
        } catch (err) {
          console.error("Logs fetch error:", err);
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "gagal ambil log error.");
        }
      })());
      return new Response("OK", { status: 200 });
    }

    if (normalizedText === "/quota" || normalizedText === "/keys") {
      ctx.waitUntil((async () => {
        try {
          await markUpdateSeen(env, chatId, updateId);
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "sip, tunggu bentar ya! aku cek dulu status koneksinya...");
          const geminiStatus = env.GEMINI_API_KEYS ? await checkGeminiQuota(env) : "";
          const groqStatus = env.GROQ_API_KEY ? await checkGroqQuota(env) : "";
          const quotaStatus = [geminiStatus, groqStatus].filter(Boolean).join("\n\n");
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, quotaStatus);
        } catch (err) {
          console.error("Quota Check Error:", err);
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "aduh, ada eror pas lagi cek kuota. coba lagi nanti ya!");
        }
      })());
      return new Response("OK", { status: 200 });
    }

    const lastReqTimeStr = chatState.lastRequestAt != null ? String(chatState.lastRequestAt) : null;
    const now = Date.now();
    if (lastReqTimeStr) {
      const lastReqTime = parseInt(lastReqTimeStr);
      if (now - lastReqTime < RATE_LIMIT_SECONDS * 1000) {
        console.log(`Chat ${chatId} hit rate limit cooldown, skipping.`);
        return new Response("OK", { status: 200 });
      }
    }

    const acquired = await acquireChatLock(env, chatId);
    if (!acquired) {
      if (
        hasActiveRun(chatId)
        && !message.photo
        && !message.voice
        && !message.document
        && text.trim()
        && !normalizedText.startsWith("/")
      ) {
        if (enqueueSteering(chatId, text.trim())) {
          await markUpdateSeen(env, chatId, updateId);
          ctx.waitUntil(sendTelegramMessage(
            env.TELEGRAM_BOT_TOKEN,
            chatId,
            "🧭 arahanmu diteruskan ke proses yang sedang jalan...",
          ));
          return new Response("OK", { status: 200 });
        }
      }
      console.log(`Chat ${chatId} locked (SQLite), queueing message.`);
      await env.CHAT_HISTORY.put(`pending:${chatId}`, JSON.stringify({
        updateId, text: message.text, caption: message.caption,
        photo: message.photo, voice: message.voice, document: message.document,
        timestamp: Date.now(),
      }), { expirationTtl: 300 });
      ctx.waitUntil(sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        "oke, pesanmu masuk antrian ya! bentar aku selesain dulu yg sebelumnya, nanti langsung aku bales.",
      ));
      return new Response("OK", { status: 200 });
    }

    await markUpdateSeen(env, chatId, updateId, { requestAt: now });

    const requestUrl = new URL(request.url);
    const workerUrl = requestUrl.origin;
    const dynamicEnv = { ...env, WORKER_URL: workerUrl };

    ctx.waitUntil(processMessage(message, dynamicEnv));

    return new Response("OK", { status: 200 });

  } catch (err) {
    console.error("Critical Webhook Error:", err);
    await logError(env, "global", "webhook", err).catch(() => {});
    return new Response("OK", { status: 200 });
  }
}