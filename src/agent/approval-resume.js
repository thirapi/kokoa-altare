// Unified approval resume handler untuk callback Telegram dan klik tombol di ekstensi Brave/Chrome.
import { MAX_HISTORY } from "../config.js";
import { acquireChatLock, releaseChatLock, addHistory, trimHistory } from "../db/index.js";
import { loadApproval, saveApproval, ApprovalPending } from "./approval.js";
import { getBrowserBridge, grantBrowserAutoSession } from "../browser/bridge.js";
import { sendTelegramMessage } from "../services/telegram.js";
import { markdownToRichHtml } from "../utils/formatter.js";
import { noFinalTextMessage } from "../utils/net.js";

async function clearTelegramButtons(botToken, chatId, messageId) {
  if (!botToken || !chatId || !messageId) return;
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/editMessageReplyMarkup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: Number(chatId),
        message_id: Number(messageId),
        reply_markup: { inline_keyboard: [] },
      }),
    });
  } catch (_) {}
}

export async function resumeApprovalDecision({
  env,
  chatId,
  approvalId,
  decision, // "approve" | "approve_session" | "deny"
  messageId = null,
  source = "telegram",
  runLoopImpl = null,
  buildProvidersImpl = null,
} = {}) {
  const cid = String(chatId || "");
  const approval = await loadApproval(env, approvalId);
  if (!approval || !approval.snapshot) {
    if (source === "telegram" && env?.TELEGRAM_BOT_TOKEN) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        cid,
        "approval-nya udah kedaluwarsa wkwk (berlaku 1 jam). kirim ulang aja perintahnya",
      );
    }
    return { status: "expired" };
  }

  if (approval.status === "approved" || approval.status === "denied") {
    if (source === "telegram" && env?.TELEGRAM_BOT_TOKEN) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        cid,
        `yang ini udah aku proses tadi (${approval.status === "approved" ? "lanjut" : "batal"}) wkwk. tunggu hasilnya ya, atau ketuk tombol approval yang paling baru kalo ada`,
      );
    }
    return { status: "already_processed", previous: approval.status };
  }

  if (approval.status !== "pending") {
    if (source === "telegram" && env?.TELEGRAM_BOT_TOKEN) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        cid,
        "approval-nya udah kedaluwarsa wkwk (berlaku 1 jam). kirim ulang aja perintahnya",
      );
    }
    return { status: "expired" };
  }

  const acquired = await acquireChatLock(env, cid);
  if (!acquired) {
    if (source === "telegram" && env?.TELEGRAM_BOT_TOKEN) {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, cid, "bentar, masih ada yg jalan. klik lagi tombolnya abis ini ya");
    }
    return { status: "busy" };
  }

  const isApproved = decision === "approve" || decision === "approve_session";
  const bridge = env?.BROWSER_BRIDGE || getBrowserBridge();
  try {
    // Tandai consumed (BUKAN hapus) agar ketukan ganda tidak divonis "kedaluwarsa".
    await saveApproval(
      env,
      approvalId,
      {
        status: isApproved ? "approved" : "denied",
        snapshot: approval.snapshot,
        telegramMessageId: messageId || approval.telegramMessageId || null,
      },
      300,
    );

    bridge?.clearApprovalRequest?.(cid, approvalId);
    await clearTelegramButtons(env?.TELEGRAM_BOT_TOKEN, cid, messageId || approval.telegramMessageId);

    if (decision === "approve_session") {
      await grantBrowserAutoSession(env, cid, 15);
    }

    const snap = approval.snapshot;
    const snapChatId = String(snap.chatId || cid);
    const resume = {
      contents: snap.contents,
      historyLen: snap.historyLen || 0,
      pendingTool: snap.pending || null,
      grantedKey: isApproved ? snap.pending?.key : null,
      deniedKey: decision === "deny" ? snap.pending?.key : null,
    };

    let runLoop = runLoopImpl;
    let buildProviders = buildProvidersImpl;
    if (!runLoop || !buildProviders) {
      const msgMod = await import("../handlers/message.js");
      runLoop = runLoop || msgMod.runAgentLoop;
      buildProviders = buildProviders || msgMod.buildProviderConfigs;
    }

    const providerConfigs = await buildProviders(env);
    const result = await runLoop(
      snap.contents,
      env,
      snapChatId,
      snap.userPrompt || "",
      providerConfigs,
      [],
      Date.now(),
      { runtime: "altare", resume },
    );

    const maxHistory = Number(env?.MAX_HISTORY) > 0 ? Number(env.MAX_HISTORY) : MAX_HISTORY;
    const fullContents = result.contents || snap.contents;
    const newContent = fullContents.slice(snap.historyLen || 0);
    if (newContent.length > 0) {
      const cleaned = newContent.map((c) => ({
        role: c.role,
        parts: (c.parts || []).map((p) => (p.inline_data ? { text: `[Media: ${p.inline_data.mime_type}]` } : p)),
      }));
      await addHistory(env, snapChatId, cleaned);
      await trimHistory(env, snapChatId, maxHistory);
    }

    if (env?.TELEGRAM_BOT_TOKEN) {
      if (result.escalationTriggered) {
        await sendTelegramMessage(
          env.TELEGRAM_BOT_TOKEN,
          cid,
          "tugas ini butuh akses sistem yang lebih dalam. aku kerjakan di GitHub Actions ya...",
        );
      } else if (result.finalText) {
        await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, cid, markdownToRichHtml(result.finalText));
      } else {
        await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, cid, noFinalTextMessage(result));
      }
    }
    return { status: "completed", result };
  } catch (e) {
    if (e instanceof ApprovalPending || e?.message === "__APPROVAL_PENDING__") {
      console.log(`[Approval] Chained approval paused for chat ${cid}, approval ${e.approvalId}`);
      return { status: "pending_next", approvalId: e.approvalId };
    }
    console.error("[Approval] Resume failed:", e);
    if (env?.TELEGRAM_BOT_TOKEN) {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, cid, "yah gagal lanjutin tugasnya... coba kirim ulang ya!");
    }
    return { status: "error", error: e?.message || String(e) };
  } finally {
    await releaseChatLock(env, cid);
  }
}
