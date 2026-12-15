// Integrasi processMessage di server native Altare.
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/config.js", async (orig) => ({ ...(await orig()), EXECUTION_TIMEOUT: 200, WORKER_PROGRESS_DELAY_MS: 20 }));
vi.mock("../src/services/gemini.js", () => ({ fetchGeminiGenerate: vi.fn() }));
vi.mock("../src/services/groq.js", () => ({ fetchGroqGenerate: vi.fn() }));
vi.mock("../src/services/github.js", () => ({ callGitHubAPI: vi.fn(async () => ({ ok: true, content: { sha: "abc" } })) }));
vi.mock("../src/services/search.js", () => ({
  webSearch: vi.fn(async () => ({ results: [] })), webFetch: vi.fn(), imageSearch: vi.fn(),
  songSearch: vi.fn(), youtubeSearch: vi.fn(), freeMusicSearch: vi.fn(), youtubeMp3: vi.fn(),
}));
vi.mock("../src/services/telegram.js", () => ({
  sendTelegramMessage: vi.fn(async () => [{ message_id: 99 }]), sendTelegramAction: vi.fn(async () => {}),
  editTelegramMessage: vi.fn(async () => {}),
  deleteTelegramMessage: vi.fn(async () => {}), sendTelegramPhoto: vi.fn(), sendTelegramAudio: vi.fn(),
  getTelegramUserInfo: vi.fn(),
}));
vi.mock("../src/utils/logger.js", () => ({ logError: vi.fn(async () => {}) }));
vi.mock("../src/db/index.js", async () => {
  const fn = () => vi.fn(async () => {});
  return {
    getHistory: vi.fn(async () => []), addHistory: fn(), trimHistory: fn(), clearHistory: fn(),
    saveGHAContext: fn(), getTasks: vi.fn(async () => []), getAllMemories: vi.fn(async () => []),
    acquireChatLock: vi.fn(async () => true), releaseChatLock: fn(), saveTaskTrace: fn(),
    setMemory: fn(), getMemory: fn(), deleteMemory: fn(), getRecentMemories: vi.fn(async () => []),
    addTask: fn(), updateTaskStatus: fn(), createTasks: fn(), clearTasks: fn(),
    addReminder: fn(), getReminders: vi.fn(async () => []), deleteReminder: fn(),
  };
});

import { processMessage, runAgentLoop, looksLikeDeferredActionNarration, buildProviderConfigs } from "../src/handlers/message.js";
import { cancelActiveRun } from "../src/agent/active-runs.js";
import { fetchGeminiGenerate } from "../src/services/gemini.js";
import { callGitHubAPI } from "../src/services/github.js";
import { sendTelegramMessage } from "../src/services/telegram.js";
import * as db from "../src/db/index.js";
import { baseEnv } from "./helpers.js";

const text = (t) => ({ candidates: [{ content: { role: "model", parts: [{ text: t }] } }] });
const call = (name, args = {}) => ({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args } }] } }] });
const slow = (value, ms = 100) => new Promise((r) => setTimeout(() => r(value), ms));
const msg = (t) => ({ chat: { id: 5, type: "private" }, from: { id: 5 }, text: t });

let env;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
  env = baseEnv({ GEMINI_API_KEYS: "k1", GEMINI_MODELS: "m1", AI_PROVIDERS: "gemini" });
});

const sentTexts = () => sendTelegramMessage.mock.calls.map((c) => c[2]);

describe("processMessage di Altare", () => {
  it("obrolan & tugas repo diproses langsung dengan runtime=altare", async () => {
    fetchGeminiGenerate.mockResolvedValueOnce(text("halo jugaa"));
    await processMessage(msg("halo cocoa, lagi ngapain hari ini?"), env);
    expect(sentTexts().some((t) => t.includes("halo jugaa"))).toBe(true);
    expect(db.addHistory).toHaveBeenCalled();
    expect(db.releaseChatLock).toHaveBeenCalledWith(env, "5");
    const saved = db.saveTaskTrace.mock.calls[0][1];
    expect(saved).toMatchObject({ chatId: "5", runtime: "altare", status: "ok" });
    expect(saved.events[0]).toMatchObject({ kind: "llm", ok: true });
  });

  it("prompt teks disimpan ke last_prompt untuk /retry", async () => {
    fetchGeminiGenerate.mockResolvedValueOnce(text("ok"));
    await processMessage(msg("tolong cek bug di repo thirapi/kokoa-agent"), env);
    expect(await env.CHAT_HISTORY.get("last_prompt:5")).toBe("tolong cek bug di repo thirapi/kokoa-agent");
  });

  it("sapaan memakai model lite lebih dulu", async () => {
    env.GEMINI_MODELS = "gemini-3.6-flash,gemini-3.5-flash-lite";
    fetchGeminiGenerate.mockResolvedValueOnce(text("haii"));
    await processMessage(msg("haii"), env);
    expect(fetchGeminiGenerate.mock.calls[0][0]).toBe("gemini-3.5-flash-lite");
  });

  it("self-reflection berjalan otomatis di Altare setelah mengubah repo", async () => {
    fetchGeminiGenerate
      .mockResolvedValueOnce(call("createPullRequest", { owner: "o", repo: "r", title: "feat", head: "feat", base: "main" }))
      .mockResolvedValueOnce(text("udah aku buat PR"))
      .mockResolvedValueOnce(text("sudah dicek, aman!"));
    await processMessage(msg("buat PR dari branch feat di o/r"), env);
    expect(fetchGeminiGenerate).toHaveBeenCalledTimes(3);
    expect(sentTexts().some((t) => t.includes("aman!"))).toBe(true);
  });

  it("tidak auto-eskalasi terlalu dini di iterasi 5 (threshold naik ke >= 15)", async () => {
    for (let i = 0; i < 6; i++) {
      fetchGeminiGenerate.mockResolvedValueOnce(call("getFileContent", { owner: "o", repo: "r", path: `f${i}.js` }));
    }
    fetchGeminiGenerate.mockResolvedValueOnce(text("selesai baca 6 file"));
    await processMessage(msg("baca 6 file di repo o/r"), env);
    expect(db.saveGHAContext).not.toHaveBeenCalled();
    expect(callGitHubAPI).toHaveBeenCalledTimes(6);
    expect(sentTexts().some((t) => t.includes("selesai baca 6 file"))).toBe(true);
  });

  it("timeout saat proses -> pesan error dikirim dan lock tetap dilepas", async () => {
    fetchGeminiGenerate.mockImplementation(() => slow(call("webSearch", { query: "x" }), 250));
    await processMessage(msg("cariin berita terbaru soal hiroshima dong"), env);
    expect(sentTexts().some((t) => /kelamaan/.test(t))).toBe(true);
    expect(db.releaseChatLock).toHaveBeenCalledWith(env, "5");
  });

  it("doom-loop detector memblokir pengulangan tool error yang sama pada percobaan ke-3", async () => {
    callGitHubAPI.mockRejectedValue(new Error("404 Not Found"));
    fetchGeminiGenerate
      .mockResolvedValueOnce(call("getFileContent", { owner: "o", repo: "r", path: "missing.js" }))
      .mockResolvedValueOnce(call("getFileContent", { owner: "o", repo: "r", path: "missing.js" }))
      .mockResolvedValueOnce(call("getFileContent", { owner: "o", repo: "r", path: "missing.js" }))
      .mockResolvedValueOnce(text("filenya memang ga ada"));
    await processMessage(msg("baca file missing.js di repo o/r"), env);
    expect(callGitHubAPI).toHaveBeenCalledTimes(2);
    expect(sentTexts().some((t) => t.includes("ga ada"))).toBe(true);
  });

  it("/cancel menghentikan proses yang sedang berjalan tanpa pesan error", async () => {
    fetchGeminiGenerate.mockImplementationOnce(() => new Promise((r) => setTimeout(() => r(text("terlambat")), 150)));
    const p = processMessage(msg("cariin berita terbaru soal hiroshima dong"), env);
    setTimeout(() => cancelActiveRun("5"), 20);
    await p;
    expect(sentTexts().some((t) => /yah eror/.test(t))).toBe(false);
    expect(db.releaseChatLock).toHaveBeenCalledWith(env, "5");
    expect(db.saveTaskTrace.mock.calls[0][1].status).toBe("cancelled");
  });

  it("setelah triggerDeveloperWorkflow sukses: tidak memicu self-reflection dan memblokir polling checkWorkflowStatus", async () => {
    fetchGeminiGenerate
      .mockResolvedValueOnce(call("triggerDeveloperWorkflow", { target_repo: "o/r", instruction: "bikin fitur" }))
      .mockResolvedValueOnce(call("checkWorkflowStatus", {}))
      .mockResolvedValueOnce(text("udah aku delegasiin ke GitHub Actions ya!"));

    await processMessage(msg("bikin fitur baru di repo o/r"), env);
    // Hanya 1x panggilan GitHub API (repository_dispatch); checkWorkflowStatus tidak memanggil GitHub API!
    expect(callGitHubAPI).toHaveBeenCalledTimes(1);
    // Hanya 3 LLM call (tidak ada extra LLM call dari self-reflection!)
    expect(fetchGeminiGenerate).toHaveBeenCalledTimes(3);
    expect(sentTexts().some((t) => t.includes("GitHub Actions"))).toBe(true);
  });
});

describe("notifikasi proses", () => {
  const isProgress = (t) => t === "Cocoa sedang bekerja... ⏳";

  it("kerjaan lama -> notifikasi muncul lalu dihapus sebelum jawaban", async () => {
    const { deleteTelegramMessage } = await import("../src/services/telegram.js");
    fetchGeminiGenerate.mockImplementationOnce(() => slow(text("ini lagunya"), 40));
    await processMessage(msg("kirim lagu lampu merah the lantis"), env);
    const texts = sentTexts();
    expect(texts.filter(isProgress)).toHaveLength(1);
    expect(deleteTelegramMessage).toHaveBeenCalledWith(expect.anything(), "5", 99);
    const delOrder = deleteTelegramMessage.mock.invocationCallOrder[0];
    const answerOrder = sendTelegramMessage.mock.invocationCallOrder[texts.findIndex((t) => t.includes("ini lagunya"))];
    expect(delOrder).toBeLessThan(answerOrder);
  });

  it("kerjaan cepat / basa-basi -> tidak ada notifikasi", async () => {
    fetchGeminiGenerate.mockResolvedValueOnce(text("ini lagunya"));
    await processMessage(msg("kirim lagu lampu merah the lantis"), env);
    fetchGeminiGenerate.mockImplementationOnce(() => slow(text("haii juga"), 40));
    await processMessage(msg("haii"), env);
    expect(sentTexts().filter(isProgress)).toHaveLength(0);
  });
});

describe("anti-narration auto-continue", () => {
  it("looksLikeDeferredActionNarration mendeteksi kalimat janji dan melewatkan pertanyaan/jawaban biasa", () => {
    expect(looksLikeDeferredActionNarration("login udah aktif wkwk. ada kelas Bahasa Inggris (id 75). coba aku lihat isi kelasnya cari link meet.")).toBe(true);
    expect(looksLikeDeferredActionNarration("coba aku coba panggil kulino_kelas sekarang, kalau error artinya belom terhubung. tunggu ya.")).toBe(true);
    expect(looksLikeDeferredActionNarration("kamu kelasnya apa?")).toBe(false);
    expect(looksLikeDeferredActionNarration("klik tombol login dulu ya biar tersambung.")).toBe(false);
    expect(looksLikeDeferredActionNarration("ini link meet kelas Bahasa Inggris A14.7705: https://meet.google.com/cwm-fqbr-yec")).toBe(false);
  });

  it("runAgentLoop otomatis melanjutkan saat model berhenti di kalimat janji tanpa tool call", async () => {
    fetchGeminiGenerate
      .mockResolvedValueOnce(text("ada kelas Bahasa Inggris (id 75). coba aku lihat isi kelasnya cari link meet."))
      .mockResolvedValueOnce(call("webSearch", { query: "link meet" }))
      .mockResolvedValueOnce(text("ketemu! link meet kelas kamu: https://meet.google.com/abc"));

    const res = await runAgentLoop(
      [{ role: "user", parts: [{ text: "carikan link meet bahasa inggris" }] }],
      env,
      "5",
      "carikan link meet bahasa inggris",
      await buildProviderConfigs(env),
      [],
      Date.now(),
    );

    expect(fetchGeminiGenerate).toHaveBeenCalledTimes(3);
    expect(res.finalText).toBe("ketemu! link meet kelas kamu: https://meet.google.com/abc");
    const serialized = JSON.stringify(res.contents);
    expect(serialized).not.toContain("coba aku lihat isi kelasnya");
    expect(serialized).not.toContain("kalimat janji");
  });
});
