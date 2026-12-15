import { getDueReminders, markReminderTriggered } from "../db/index.js";
import { sendTelegramMessage } from "../services/telegram.js";
import { runDueRoutines } from "../agent/routines.js";

// Akun bot (pemilik GITHUB_PAT_TOKEN) otomatis menerima undangan collaborator —
// HANYA dari pemilik (OWNER_GITHUB_LOGIN, default thirapi). Undangan lain diabaikan.
export async function acceptOwnerInvitations(env) {
  if (!env.GITHUB_PAT_TOKEN) return [];
  const { callGitHubAPI } = await import("../services/github.js");
  const owner = String(env.OWNER_GITHUB_LOGIN || "thirapi").toLowerCase();
  const invites = await callGitHubAPI(env, "user/repository_invitations");
  const accepted = [];
  for (const inv of Array.isArray(invites) ? invites : []) {
    if (String(inv?.inviter?.login || "").toLowerCase() !== owner) continue;
    try {
      await callGitHubAPI(env, `user/repository_invitations/${inv.id}`, "PATCH");
      accepted.push(inv.repository?.full_name || String(inv.id));
    } catch (e) {
      console.error(`[Cron] gagal menerima undangan ${inv.id}:`, e.message);
    }
  }
  if (accepted.length) console.log(`[Cron] undangan diterima: ${accepted.join(", ")}`);
  return accepted;
}

export async function handleCron(event, env, ctx) {
  // 1. Handle reminders
  const now = Math.floor(Date.now() / 1000);
  const due = await getDueReminders(env, now);

  for (const reminder of due) {
    try {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        reminder.chat_id,
        `<b>eeh inget!</b>\n${reminder.title}`,
      );

      let nextTrigger = null;
      if (reminder.recurring && reminder.interval_seconds > 0) {
        nextTrigger = now + reminder.interval_seconds;
      }
      await markReminderTriggered(env, reminder.id, now, nextTrigger);
    } catch (e) {
      console.error(`Cron: gagal kirim reminder ${reminder.id}:`, e.message);
    }
  }

  if (due.length > 0) {
    console.log(`Cron: ${due.length} reminder(s) terkirim.`);
  }

  // 2. Sekali sehari (03:00 WIB): buang trace > 7 hari.
  const at = new Date(event?.scheduledTime || Date.now());
  if (at.getUTCHours() === 20 && at.getUTCMinutes() === 0) {
    const { pruneTaskTraces } = await import("../db/index.js");
    await pruneTaskTraces(env);
  }

  // 3. Tiap 15 menit: terima undangan repo dari pemilik.
  const minute = new Date(event?.scheduledTime || Date.now()).getUTCMinutes();
  if (minute % 15 === 0) {
    await acceptOwnerInvitations(env).catch((e) => console.error("[Cron] cek undangan gagal:", e.message));
  }

  // 4. Jalankan proactive agentic routines yang jatuh tempo.
  const nowMs = event?.scheduledTime || Date.now();
  const routinesJob = runDueRoutines(env, nowMs).catch((e) => console.error("[Cron] routines error:", e?.message || e));
  if (ctx?.waitUntil) {
    ctx.waitUntil(routinesJob);
  } else {
    await routinesJob;
  }
}
