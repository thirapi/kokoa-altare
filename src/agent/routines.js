// Proactive Agentic Routines: jadwal harian/interval (WIB, UTC+7) yang
// menjalankan agent loop + MCP/Trello/web di latar belakang secara proaktif.
import {
  acquireChatLock,
  releaseChatLock,
  getEnabledRoutines,
  markRoutineRun,
  addHistory,
  saveTaskTrace,
} from "../db/index.js";
import { ApprovalPending } from "./approval.js";
import { createTracer, traceStatus } from "./trace.js";
import { sendTelegramMessage } from "../services/telegram.js";
import { markdownToRichHtml } from "../utils/formatter.js";

const WIB_OFFSET_MS = 7 * 3600_000;
const DAY_NAMES = ["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"];
const runningRoutines = new Set();

export function getWibParts(nowMs = Date.now()) {
  const ms = Number(nowMs) || Date.now();
  const d = new Date(ms + WIB_OFFSET_MS);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  const dayOfWeek = d.getUTCDay();
  const pad = (n) => String(n).padStart(2, "0");
  return {
    year,
    month,
    day,
    hour,
    minute,
    dayOfWeek,
    hhmm: `${pad(hour)}:${pad(minute)}`,
    dateKey: `${year}-${pad(month)}-${pad(day)}`,
    nowSec: Math.floor(ms / 1000),
  };
}

function parseHhmm(raw) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw || "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) {
    return null;
  }
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

export function normalizeActiveDays(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || s === "daily" || s === "everyday" || s === "setiap hari") return "";
  if (s === "weekdays" || s === "sen-jum" || s === "weekday" || s === "hari kerja") return "1,2,3,4,5";
  if (s === "weekend" || s === "akhir pekan") return "0,6";

  const dayMap = new Map([
    ["0", "0"], ["min", "0"], ["minggu", "0"], ["sun", "0"],
    ["1", "1"], ["sen", "1"], ["senin", "1"], ["mon", "1"],
    ["2", "2"], ["sel", "2"], ["selasa", "2"], ["tue", "2"],
    ["3", "3"], ["rab", "3"], ["rabu", "3"], ["wed", "3"],
    ["4", "4"], ["kam", "4"], ["kamis", "4"], ["thu", "4"],
    ["5", "5"], ["jum", "5"], ["jumat", "5"], ["fri", "5"],
    ["6", "6"], ["sab", "6"], ["sabtu", "6"], ["sat", "6"],
  ]);

  const set = new Set();
  for (const part of s.split(/[\s,;]+/).filter(Boolean)) {
    const mapped = dayMap.get(part);
    if (!mapped) {
      throw new Error(`Hari aktif tidak valid: "${part}". Pakai 0-6, nama hari, atau "weekdays".`);
    }
    set.add(mapped);
  }
  return [...set].sort().join(",");
}

export function normalizeRoutineInput(input = {}) {
  const name = String(input.name || "").trim().slice(0, 80);
  if (!name) throw new Error("Nama routine wajib diisi.");
  const prompt = String(input.prompt || "").trim().slice(0, 1500);
  if (!prompt) throw new Error("Prompt routine wajib diisi.");

  const scheduleType = String(input.scheduleType || input.schedule_type || "daily").trim().toLowerCase();
  if (scheduleType !== "daily" && scheduleType !== "interval") {
    throw new Error('scheduleType harus "daily" atau "interval".');
  }

  let scheduleValue;
  if (scheduleType === "daily") {
    scheduleValue = parseHhmm(input.scheduleValue ?? input.schedule_value);
    if (!scheduleValue) {
      throw new Error('Format scheduleValue untuk "daily" harus HH:MM (00:00–23:59 WIB, mis. "06:30").');
    }
  } else {
    const mins = Number(input.scheduleValue ?? input.schedule_value);
    if (!Number.isInteger(mins) || mins < 5 || mins > 1440) {
      throw new Error('Interval routine harus bilangan bulat 5 sampai 1440 menit.');
    }
    scheduleValue = String(mins);
  }

  const activeDays = normalizeActiveDays(input.activeDays ?? input.active_days ?? "");
  const rawStart = String(input.windowStart ?? input.window_start ?? "").trim();
  const rawEnd = String(input.windowEnd ?? input.window_end ?? "").trim();
  let windowStart = "";
  let windowEnd = "";
  if (rawStart || rawEnd) {
    if (!rawStart || !rawEnd) {
      throw new Error("windowStart dan windowEnd harus diisi berpasangan (format HH:MM WIB).");
    }
    windowStart = parseHhmm(rawStart);
    windowEnd = parseHhmm(rawEnd);
    if (!windowStart || !windowEnd) {
      throw new Error("Format windowStart/windowEnd harus HH:MM (mis. 07:00 dan 18:00).");
    }
  }

  return {
    name,
    prompt,
    scheduleType,
    scheduleValue,
    activeDays,
    windowStart,
    windowEnd,
    silentIfOk: Boolean(input.silentIfOk ?? input.silent_if_ok) ? 1 : 0,
  };
}

export function isWithinTimeWindow(hhmm, start, end) {
  if (!start || !end) return true;
  if (start <= end) return hhmm >= start && hhmm <= end;
  return hhmm >= start || hhmm <= end;
}

export function isRoutineDue(routine, nowMs = Date.now()) {
  if (!routine || !routine.enabled) return false;
  const wib = getWibParts(nowMs);

  if (routine.active_days) {
    const allowed = String(routine.active_days).split(",").map((s) => s.trim()).filter(Boolean);
    if (allowed.length > 0 && !allowed.includes(String(wib.dayOfWeek))) {
      return false;
    }
  }

  if (routine.schedule_type === "daily") {
    if (wib.hhmm !== routine.schedule_value) return false;
    if (routine.last_run_at) {
      const lastWib = getWibParts(Number(routine.last_run_at) * 1000);
      if (lastWib.dateKey === wib.dateKey) return false;
    }
    return true;
  }

  if (routine.schedule_type === "interval") {
    if (!isWithinTimeWindow(wib.hhmm, routine.window_start, routine.window_end)) {
      return false;
    }
    const intervalSec = Math.max(5, Number(routine.schedule_value) || 30) * 60;
    if (!routine.last_run_at) return true;
    return (wib.nowSec - Number(routine.last_run_at)) >= intervalSec;
  }

  return false;
}

export function isNoAlertResponse(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return true;
  return /^\[?\s*NO_ALERT\s*\]?\.?$/i.test(trimmed)
    || /^\[NO_ALERT\](?:\s|$)/i.test(trimmed)
    || /(?:^|\s)\[NO_ALERT\]$/i.test(trimmed);
}

const escHtml = (s) => String(s ?? "").replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));

export function formatRoutineSummary(routine) {
  const statusIcon = routine.enabled ? "🟢" : "⏸️";
  const sched = routine.schedule_type === "daily"
    ? `harian ${routine.schedule_value} WIB`
    : `tiap ${routine.schedule_value} menit${routine.window_start && routine.window_end ? ` (${routine.window_start}-${routine.window_end} WIB)` : ""}`;
  const days = routine.active_days
    ? ` [${routine.active_days.split(",").map((d) => DAY_NAMES[Number(d)] || d).join(",")}]`
    : "";
  const flags = routine.silent_if_ok ? " · senyap jika normal" : "";
  const last = routine.last_status ? ` · terakhir: ${escHtml(routine.last_status)}` : "";
  return `${statusIcon} <b>#${routine.id} ${escHtml(routine.name)}</b> — ${escHtml(sched)}${escHtml(days)}${flags}${last}`;
}

export async function runRoutine(routine, env, options = {}) {
  const id = routine?.id;
  if (!routine || !routine.chat_id) return { status: "invalid" };
  if (id !== undefined && id !== null && runningRoutines.has(id)) {
    return { status: "skipped_running" };
  }
  if (id !== undefined && id !== null) runningRoutines.add(id);

  const nowSec = Math.floor((options.nowMs || Date.now()) / 1000);
  const wib = getWibParts(options.nowMs || Date.now());
  const chatId = String(routine.chat_id);
  const deliver = options.sendMessage || sendTelegramMessage;

  let locked = false;
  try {
    if (!options.skipLock) {
      locked = await acquireChatLock(env, chatId);
      if (!locked) return { status: "busy" };
    }

    const { runAgentLoop, buildProviderConfigs } = await import("../handlers/message.js");
    const providerConfigs = options.providerConfigs || await buildProviderConfigs(env);
    if (!Array.isArray(providerConfigs) || providerConfigs.length === 0) {
      if (id != null) await markRoutineRun(env, id, nowSec, "no_provider");
      return { status: "no_provider" };
    }

    let routinePrompt = `[ROUTINE PROAKTIF TERJADWAL: "${routine.name}" — ${wib.dateKey} ${wib.hhmm} WIB]\n${routine.prompt}\n\nAturan: langsung panggil tool yang diperlukan (MCP/Trello/web/dll) sampai tuntas, lalu tulis ringkasan singkat & siap ditindaklanjuti untuk user.`;
    if (routine.silent_if_ok) {
      routinePrompt += "\nPENTING: Jika tidak ada hal baru, aktif, atau mendesak untuk dilaporkan saat ini, balas HANYA dengan teks persis [NO_ALERT] (tanpa kata lain).";
    }

    const tracer = createTracer();
    const startTime = Date.now();
    let loopRes = null;
    let loopError = null;
    let awaitingApproval = false;

    try {
      loopRes = await runAgentLoop(
        [{ role: "user", parts: [{ text: routinePrompt }] }],
        env,
        chatId,
        routinePrompt,
        providerConfigs,
        [],
        startTime,
        {
          runtime: "routine",
          executionTimeout: options.executionTimeout || 120000,
          iterationTimeout: options.iterationTimeout || 60000,
          toolExecutor: options.toolExecutor,
          tracer,
        },
      );
    } catch (err) {
      if (err instanceof ApprovalPending || err?.message === "__APPROVAL_PENDING__") {
        awaitingApproval = true;
      } else {
        loopError = err;
      }
    }

    if (awaitingApproval) {
      if (id != null) await markRoutineRun(env, id, nowSec, "approval");
      await saveTaskTrace(env, {
        chatId,
        runtime: "routine",
        prompt: `[routine:${routine.name}] ${routine.prompt}`,
        status: traceStatus({ approval: true }),
        durationMs: Date.now() - startTime,
        events: tracer.events,
      });
      return { status: "approval" };
    }

    if (loopError) {
      if (id != null) await markRoutineRun(env, id, nowSec, "error");
      await saveTaskTrace(env, {
        chatId,
        runtime: "routine",
        prompt: `[routine:${routine.name}] ${routine.prompt}`,
        status: traceStatus({ error: loopError }),
        durationMs: Date.now() - startTime,
        events: tracer.events,
      });
      return { status: "error", error: loopError.message || String(loopError) };
    }

    const finalText = String(loopRes?.finalText || "").trim();
    if (routine.silent_if_ok && isNoAlertResponse(finalText)) {
      if (id != null) await markRoutineRun(env, id, nowSec, "no_alert");
      await saveTaskTrace(env, {
        chatId,
        runtime: "routine",
        prompt: `[routine:${routine.name}] ${routine.prompt}`,
        status: "ok",
        durationMs: Date.now() - startTime,
        events: loopRes?.trace || tracer.events,
      });
      return { status: "no_alert" };
    }

    if (finalText) {
      if (env?.TELEGRAM_BOT_TOKEN || options.sendMessage) {
        await deliver(env.TELEGRAM_BOT_TOKEN, chatId, markdownToRichHtml(finalText));
      }
      await addHistory(env, chatId, [{ role: "model", parts: [{ text: finalText }] }]);
      if (id != null) await markRoutineRun(env, id, nowSec, "sent");
      await saveTaskTrace(env, {
        chatId,
        runtime: "routine",
        prompt: `[routine:${routine.name}] ${routine.prompt}`,
        status: "ok",
        durationMs: Date.now() - startTime,
        events: loopRes?.trace || tracer.events,
      });
      return { status: "sent", text: finalText };
    }

    if (id != null) await markRoutineRun(env, id, nowSec, "empty");
    return { status: "empty" };
  } catch (err) {
    if (id != null) await markRoutineRun(env, id, nowSec, "error").catch(() => {});
    return { status: "error", error: err?.message || String(err) };
  } finally {
    if (locked) await releaseChatLock(env, chatId).catch(() => {});
    if (id !== undefined && id !== null) runningRoutines.delete(id);
  }
}

export async function runDueRoutines(env, nowMs = Date.now(), options = {}) {
  const routines = await getEnabledRoutines(env);
  const due = routines.filter((r) => isRoutineDue(r, nowMs)).slice(0, 3);
  const outcomes = [];
  for (const routine of due) {
    outcomes.push({ id: routine.id, ...(await runRoutine(routine, env, { ...options, nowMs })) });
  }
  return outcomes;
}
