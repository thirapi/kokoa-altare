import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("../src/services/gemini.js", () => ({ fetchGeminiGenerate: vi.fn() }));
vi.mock("../src/services/telegram.js", () => ({
  sendTelegramMessage: vi.fn(async () => [{ message_id: 10 }]),
  sendTelegramAction: vi.fn(async () => {}),
  editTelegramMessage: vi.fn(async () => {}),
  deleteTelegramMessage: vi.fn(async () => {}),
}));

import { openDatabase, createD1, createKV } from "../server/sqlite-bindings.js";
import { fetchGeminiGenerate } from "../src/services/gemini.js";
import { sendTelegramMessage } from "../src/services/telegram.js";
import {
  addRoutine,
  getRoutines,
  getEnabledRoutines,
  getRoutineById,
  setRoutineEnabled,
  deleteRoutine,
  markRoutineRun,
  getHistory,
  acquireChatLock,
  releaseChatLock,
} from "../src/db/index.js";
import {
  normalizeRoutineInput,
  isRoutineDue,
  isNoAlertResponse,
  formatRoutineSummary,
  runRoutine,
} from "../src/agent/routines.js";
import { executeTool } from "../src/tools/executor.js";
import { isReadOnlyTool } from "../src/agent/registry.js";
import { baseEnv } from "./helpers.js";

const SCHEMA_SQL = readFileSync(join(process.cwd(), "src/db/schema.sql"), "utf8");
const text = (t) => ({ candidates: [{ content: { role: "model", parts: [{ text: t }] } }] });

function createDbEnv(extra = {}) {
  const rawDb = openDatabase(":memory:");
  rawDb.exec(SCHEMA_SQL);
  return {
    ...baseEnv({ GEMINI_API_KEYS: "k1", GEMINI_MODELS: "m1", AI_PROVIDERS: "gemini", TELEGRAM_BOT_TOKEN: "tg-tok", ...extra }),
    DB: createD1(rawDb),
    CHAT_HISTORY: createKV(rawDb),
  };
}

// Bantu buat epoch ms dari tanggal & jam WIB ("2026-12-15T06:30:00+07:00")
const wibMs = (isoWib) => Date.parse(isoWib);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Proactive Agentic Routines", () => {
  it("normalizeRoutineInput memvalidasi jadwal daily, interval, activeDays, dan menolak input cacat", () => {
    expect(normalizeRoutineInput({
      name: "Briefing Pagi",
      prompt: "Cek jadwal hari ini dan deadline kulino",
      scheduleType: "daily",
      scheduleValue: "6:30",
      activeDays: "weekdays",
    })).toEqual({
      name: "Briefing Pagi",
      prompt: "Cek jadwal hari ini dan deadline kulino",
      scheduleType: "daily",
      scheduleValue: "06:30",
      activeDays: "1,2,3,4,5",
      windowStart: "",
      windowEnd: "",
      silentIfOk: 0,
    });

    expect(normalizeRoutineInput({
      name: "Monitor Presensi",
      prompt: "Cek presensi online aktif",
      scheduleType: "interval",
      scheduleValue: "20",
      windowStart: "07:00",
      windowEnd: "18:00",
      silentIfOk: true,
    })).toMatchObject({
      scheduleType: "interval",
      scheduleValue: "20",
      windowStart: "07:00",
      windowEnd: "18:00",
      silentIfOk: 1,
    });

    expect(() => normalizeRoutineInput({ name: "x", prompt: "y", scheduleType: "daily", scheduleValue: "25:99" })).toThrow();
    expect(() => normalizeRoutineInput({ name: "x", prompt: "y", scheduleType: "interval", scheduleValue: "2" })).toThrow();
    expect(() => normalizeRoutineInput({ name: "x", prompt: "y", scheduleType: "interval", scheduleValue: "15", windowStart: "07:00" })).toThrow();
  });

  it("isRoutineDue menghormati jam WIB, anti-double-run per hari, active_days, dan window interval", () => {
    // Selasa 2026-12-15 06:30 WIB (dayOfWeek = 2)
    const tue0630 = wibMs("2026-12-15T06:30:00+07:00");
    const tue0631 = wibMs("2026-12-15T06:31:00+07:00");
    const wed0630 = wibMs("2026-12-16T06:30:00+07:00");
    const sun0630 = wibMs("2026-12-20T06:30:00+07:00");

    const daily = { enabled: 1, schedule_type: "daily", schedule_value: "06:30", active_days: "1,2,3,4,5", last_run_at: null };
    expect(isRoutineDue(daily, tue0630)).toBe(true);
    expect(isRoutineDue(daily, tue0631)).toBe(false);
    expect(isRoutineDue(daily, sun0630)).toBe(false);
    expect(isRoutineDue({ ...daily, last_run_at: Math.floor(tue0630 / 1000) }, tue0630)).toBe(false);
    expect(isRoutineDue({ ...daily, last_run_at: Math.floor(tue0630 / 1000) }, wed0630)).toBe(true);

    const interval = { enabled: 1, schedule_type: "interval", schedule_value: "20", window_start: "07:00", window_end: "18:00", last_run_at: null };
    expect(isRoutineDue(interval, wibMs("2026-12-15T06:55:00+07:00"))).toBe(false);
    expect(isRoutineDue(interval, wibMs("2026-12-15T07:10:00+07:00"))).toBe(true);
    const ranAt0710 = Math.floor(wibMs("2026-12-15T07:10:00+07:00") / 1000);
    expect(isRoutineDue({ ...interval, last_run_at: ranAt0710 }, wibMs("2026-12-15T07:25:00+07:00"))).toBe(false);
    expect(isRoutineDue({ ...interval, last_run_at: ranAt0710 }, wibMs("2026-12-15T07:30:00+07:00"))).toBe(true);
  });

  it("CRUD SQLite routines & tool executeTool berjalan end-to-end", async () => {
    const env = createDbEnv();
    expect(isReadOnlyTool("listRoutines")).toBe(true);
    expect(isReadOnlyTool("createRoutine")).toBe(false);

    const created = await executeTool("createRoutine", {
      name: "Monitor Presensi",
      prompt: "Cek presensi online aktif",
      scheduleType: "interval",
      scheduleValue: "20",
      activeDays: "weekdays",
      windowStart: "07:00",
      windowEnd: "18:00",
      silentIfOk: true,
    }, env, "77");
    expect(created.id).toBeGreaterThan(0);

    const listed = await executeTool("listRoutines", {}, env, "77");
    expect(listed.routines).toHaveLength(1);
    expect(listed.routines[0]).toMatchObject({ name: "Monitor Presensi", enabled: true, silentIfOk: true });
    expect(formatRoutineSummary(await getRoutineById(env, "77", created.id))).toContain("Monitor Presensi");

    await executeTool("toggleRoutine", { id: created.id, enabled: false }, env, "77");
    expect((await getEnabledRoutines(env))).toHaveLength(0);

    const okToggle = await setRoutineEnabled(env, "77", created.id, true);
    expect(okToggle).toBe(true);
    await markRoutineRun(env, created.id, 1700000000, "no_alert");
    expect((await getRoutines(env, "77"))[0].last_status).toBe("no_alert");

    const del = await executeTool("deleteRoutine", { id: created.id }, env, "77");
    expect(del.removed).toBe(true);
    expect((await getRoutines(env, "77"))).toHaveLength(0);
    expect(await deleteRoutine(env, "77", 9999)).toBe(false);
  });

  it("runRoutine senyap pada [NO_ALERT], mengirim & menyimpan history saat ada info, serta skip saat chat sibuk", async () => {
    const env = createDbEnv();
    const id1 = await addRoutine(env, "55", {
      name: "Monitor Presensi",
      prompt: "Cek presensi online aktif",
      scheduleType: "interval",
      scheduleValue: "20",
      silentIfOk: 1,
    });
    const r1 = await getRoutineById(env, "55", id1);

    // 1. silentIfOk + [NO_ALERT] -> tidak spam Telegram
    expect(isNoAlertResponse("[NO_ALERT]")).toBe(true);
    fetchGeminiGenerate.mockResolvedValueOnce(text("[NO_ALERT]"));
    const out1 = await runRoutine(r1, env);
    expect(out1.status).toBe("no_alert");
    expect(sendTelegramMessage).not.toHaveBeenCalled();
    expect((await getRoutineById(env, "55", id1)).last_status).toBe("no_alert");

    // 2. Ada info penting -> kirim ke Telegram + masuk conversations history
    fetchGeminiGenerate.mockResolvedValueOnce(text("Ada presensi online aktif: Pemrograman Web!"));
    const out2 = await runRoutine(r1, env);
    expect(out2.status).toBe("sent");
    expect(sendTelegramMessage).toHaveBeenCalledTimes(1);
    expect(sendTelegramMessage.mock.calls[0][2]).toContain("Pemrograman Web");
    const hist = await getHistory(env, "55", 10);
    expect(hist.some((m) => m.parts?.[0]?.text?.includes("Pemrograman Web"))).toBe(true);

    // 3. Chat sedang locked (busy) -> skip tanpa mengubah last_run_at / last_status
    const before = await getRoutineById(env, "55", id1);
    expect(await acquireChatLock(env, "55")).toBe(true);
    const out3 = await runRoutine(r1, env);
    expect(out3.status).toBe("busy");
    await releaseChatLock(env, "55");
    expect((await getRoutineById(env, "55", id1)).last_run_at).toBe(before.last_run_at);
  });
});
