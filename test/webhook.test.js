import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/handlers/message.js", () => ({
  processMessage: vi.fn(async () => {}),
  buildProviderConfigs: vi.fn(async () => [{ name: "gemini", keys: ["k"], models: ["m"] }]),
  runAgentLoop: vi.fn(async () => ({ finalText: "lanjut ok", contents: [{ role: "user", parts: [{ text: "a" }] }, { role: "model", parts: [{ text: "lanjut ok" }] }] })),
}));
vi.mock("../src/services/telegram.js", () => ({
  sendTelegramMessage: vi.fn(async () => [{ message_id: 1 }]),
  editTelegramMessage: vi.fn(async () => {}),
  deleteTelegramMessage: vi.fn(), sendTelegramAction: vi.fn(),
}));
vi.mock("../src/db/index.js", () => ({
  clearHistory: vi.fn(), acquireChatLock: vi.fn(async () => true), releaseChatLock: vi.fn(),
  addHistory: vi.fn(), trimHistory: vi.fn(),
  getLatestTaskTrace: vi.fn(async () => ({ runtime: "altare", status: "ok", duration_ms: 5000, prompt: "cek repo",
    events: JSON.stringify([{ t: 0, kind: "tool", name: "getPRDiff", ok: true, ms: 300 }]) })),
}));
vi.mock("../src/utils/logger.js", () => ({ logError: vi.fn(async () => {}), getRecentErrors: vi.fn(async () => []) }));

import { handleWebhook, isBotMentioned } from "../src/handlers/webhook.js";
import { processMessage, runAgentLoop } from "../src/handlers/message.js";
import { sendTelegramMessage } from "../src/services/telegram.js";
import { registerActiveRun } from "../src/agent/active-runs.js";
import * as db from "../src/db/index.js";
import { baseEnv, fakeCtx, req } from "./helpers.js";

const update = (text, { from = 111, chat = 111, updateId = Math.floor(Math.random() * 1e9) } = {}) => ({
  update_id: updateId,
  message: { message_id: 5, date: 1, text, chat: { id: chat, type: "private" }, from: { id: from, is_bot: false, first_name: "x" } },
});

const post = (body, headers = {}) => req("/", { method: "POST", body, headers });

let env, ctx;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
  env = baseEnv({ ALLOWED_USER_ID: "111", BOT_USERNAME: "kokoa_bot" });
  ctx = fakeCtx();
});

describe("handleWebhook", () => {
  it("/cancel saat ada tugas aktif membatalkan run & menghapus pending", async () => {
    const { registerActiveRun, hasActiveRun } = await import("../src/agent/active-runs.js");
    const { sendTelegramMessage } = await import("../src/services/telegram.js");
    const run = registerActiveRun("111");
    await env.CHAT_HISTORY.put("pending:111", JSON.stringify({ text: "antri" }));
    await handleWebhook(post(update("/cancel")), env, ctx);
    await ctx.flush();
    expect(run.signal.aborted).toBe(true);
    expect(hasActiveRun("111")).toBe(false);
    expect(await env.CHAT_HISTORY.get("pending:111")).toBeNull();
    expect(sendTelegramMessage).toHaveBeenCalledWith(env.TELEGRAM_BOT_TOKEN, "111", expect.stringContaining("hentikan"));
  });

  it("/cancel saat tidak ada tugas aktif melepas lock dengan aman", async () => {
    const { sendTelegramMessage } = await import("../src/services/telegram.js");
    await handleWebhook(post(update("/cancel")), env, ctx);
    await ctx.flush();
    expect(db.releaseChatLock).toHaveBeenCalledWith(env, "111");
    expect(sendTelegramMessage).toHaveBeenCalledWith(env.TELEGRAM_BOT_TOKEN, "111", expect.stringContaining("ga ada tugas"));
  });

  it("/compact merangkum sesi atau memberi tahu bila obrolan masih singkat", async () => {
    const { sendTelegramMessage } = await import("../src/services/telegram.js");
    db.getHistory = vi.fn(async () => [{ role: "user", parts: [{ text: "hi" }] }]);
    await handleWebhook(post(update("/compact")), env, ctx);
    await ctx.flush();
    expect(sendTelegramMessage).toHaveBeenCalledWith(env.TELEGRAM_BOT_TOKEN, "111", expect.stringContaining("masih singkat"));
  });

  it("/mcp melaporkan status server MCP yang aktif", async () => {
    const { sendTelegramMessage } = await import("../src/services/telegram.js");
    env.MCP_MANAGER = {
      status: () => [{ name: "docs", transport: "http", connected: true, toolCount: 2, readOnly: true, error: null }],
      getToolCount: () => 2,
    };
    await handleWebhook(post(update("/mcp")), env, ctx);
    await ctx.flush();
    expect(sendTelegramMessage).toHaveBeenCalledWith(
      env.TELEGRAM_BOT_TOKEN, "111", expect.stringContaining("docs")
    );
  });

  it("/trace menampilkan jejak tugas terakhir", async () => {
    const { sendTelegramMessage } = await import("../src/services/telegram.js");
    await handleWebhook(post(update("/trace")), env, ctx);
    await ctx.flush();
    expect(sendTelegramMessage).toHaveBeenCalledWith(env.TELEGRAM_BOT_TOKEN, "111", expect.stringContaining("getPRDiff"));
    expect(processMessage).not.toHaveBeenCalled();
  });

  it("/retry mengulang prompt tugas terakhir lewat alur normal", async () => {
    await env.CHAT_HISTORY.put("last_prompt:111", "cek struktur repo thirapi/kokoa-agent");
    await handleWebhook(post(update("/retry")), env, ctx);
    await ctx.flush();
    expect(processMessage).toHaveBeenCalledTimes(1);
    expect(processMessage.mock.calls[0][0].text).toBe("cek struktur repo thirapi/kokoa-agent");
  });

  it("/retry tanpa tugas sebelumnya -> diberi tahu, tidak diproses", async () => {
    await handleWebhook(post(update("/retry")), env, ctx);
    await ctx.flush();
    expect(processMessage).not.toHaveBeenCalled();
  });

  it("GET ditolak", async () => {
    const res = await handleWebhook(req("/"), env, ctx);
    expect(res.status).toBe(405);
  });

  it("user di luar allowlist diabaikan", async () => {
    const res = await handleWebhook(post(update("halo", { from: 999, chat: 999 })), env, ctx);
    expect(res.status).toBe(200);
    await ctx.flush();
    expect(processMessage).not.toHaveBeenCalled();
  });

  it("user yang diizinkan diproses", async () => {
    await handleWebhook(post(update("halo cocoa")), env, ctx);
    await ctx.flush();
    expect(processMessage).toHaveBeenCalledTimes(1);
    expect(processMessage.mock.calls[0][0].text).toBe("halo cocoa");
  });

  it("update duplikat tidak diproses dua kali", async () => {
    const u = update("halo", { updateId: 77 });
    await handleWebhook(post(u), env, ctx);
    await handleWebhook(post(u), env, ctx);
    await ctx.flush();
    expect(processMessage).toHaveBeenCalledTimes(1);
  });

  it("chat terkunci -> pesan masuk antrian", async () => {
    db.acquireChatLock.mockResolvedValueOnce(false);
    await handleWebhook(post(update("pesan kedua")), env, ctx);
    await ctx.flush();
    expect(processMessage).not.toHaveBeenCalled();
    expect(JSON.parse(await env.CHAT_HISTORY.get("pending:111")).text).toBe("pesan kedua");
  });

  it("relay __CB__ lama tidak lagi bisa memanipulasi lock/riwayat", async () => {
    const payload = btoa(JSON.stringify({ token: "kokoa-runner-secret", chatId: "111", isFinal: true, newContents: [] }));
    await handleWebhook(post(update(`__CB__${payload}`)), env, ctx);
    await ctx.flush();
    expect(db.releaseChatLock).not.toHaveBeenCalled();
  });

  describe("TELEGRAM_WEBHOOK_SECRET", () => {
    beforeEach(() => { env.TELEGRAM_WEBHOOK_SECRET = "tg-secret"; });

    it("tanpa header -> 401 & tidak diproses", async () => {
      const res = await handleWebhook(post(update("halo")), env, ctx);
      expect(res.status).toBe(401);
      await ctx.flush();
      expect(processMessage).not.toHaveBeenCalled();
    });

    it("header salah -> 401", async () => {
      const res = await handleWebhook(post(update("halo"), { "X-Telegram-Bot-Api-Secret-Token": "salah" }), env, ctx);
      expect(res.status).toBe(401);
    });

    it("header benar -> diproses", async () => {
      const res = await handleWebhook(post(update("halo"), { "X-Telegram-Bot-Api-Secret-Token": "tg-secret" }), env, ctx);
      expect(res.status).toBe(200);
      await ctx.flush();
      expect(processMessage).toHaveBeenCalledTimes(1);
    });
  });
});

describe("tombol approval di Altare", () => {
  it("✅ -> langsung resume runAgentLoop, trimHistory pakai MAX_HISTORY (40), dan lepas lock", async () => {
    await env.CHAT_HISTORY.put("approval:ap1", JSON.stringify({
      status: "pending",
      snapshot: { runtime: "altare", chatId: "111", historyLen: 0, contents: [], pending: { tool: "mergePullRequest", key: "k" } },
    }));
    const cb = { update_id: 900, callback_query: { id: "q", data: "approve:ap1", from: { id: 111 }, message: { message_id: 3, chat: { id: 111, type: "private" } } } };
    await handleWebhook(post(cb), env, ctx);
    await ctx.flush();
    expect(runAgentLoop).toHaveBeenCalledWith(
      [], env, "111", "", expect.anything(), [], expect.any(Number),
      expect.objectContaining({ runtime: "altare", resume: expect.objectContaining({ grantedKey: "k" }) })
    );
    expect(db.trimHistory).toHaveBeenCalledWith(env, "111", 40);
    expect(db.releaseChatLock).toHaveBeenCalledWith(env, "111");
    expect(JSON.parse(await env.CHAT_HISTORY.get("approval:ap1")).status).toBe("approved");
  });

  it("approval tidak ditemukan -> langsung kedaluwarsa tanpa delay KV retry", async () => {
    const t0 = Date.now();
    const cb = { update_id: 902, callback_query: { id: "q", data: "approve:missing", from: { id: 111 }, message: { message_id: 3, chat: { id: 111, type: "private" } } } };
    await handleWebhook(post(cb), env, ctx);
    await ctx.flush();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(runAgentLoop).not.toHaveBeenCalled();
  });
});

describe("isBotMentioned", () => {
  const bot = { username: "kokoa_bot", id: 42 };
  it("mention bot", () => {
    expect(isBotMentioned({ text: "@kokoa_bot halo", entities: [{ type: "mention", offset: 0, length: 10 }] }, bot)).toBe(true);
  });
  it("mention orang lain tidak dihitung", () => {
    expect(isBotMentioned({ text: "@pacar halo", entities: [{ type: "mention", offset: 0, length: 6 }] }, bot)).toBe(false);
  });
  it("reply ke bot dihitung", () => {
    expect(isBotMentioned({ text: "iya", reply_to_message: { from: { is_bot: true } } }, bot)).toBe(true);
  });
});

describe("Paket C webhook commands (/policy dan steering)", () => {
  it("/policy menampilkan ringkasan aturan policy aktif", async () => {
    env.__POLICY = { rules: [{ tool: "deleteFile", action: "deny", reason: "aman" }], hooks: { preToolUse: [], postToolUse: [] } };
    await handleWebhook(post(update("/policy")), env, ctx);
    await ctx.flush();
    const sent = sendTelegramMessage.mock.calls.at(-1)?.[2] || "";
    expect(sent).toContain("Status Policy & Hooks");
    expect(sent).toContain("deleteFile");
  });

  it("pesan saat run aktif disalurkan ke steeringQueue tanpa menimpa pending KV", async () => {
    db.acquireChatLock.mockResolvedValueOnce(false);
    const active = registerActiveRun("111");
    try {
      await handleWebhook(post(update("ganti fokus ke performa aja")), env, ctx);
      await ctx.flush();
      expect(active.drainSteering()).toEqual(["ganti fokus ke performa aja"]);
      expect(await env.CHAT_HISTORY.get("pending:111")).toBeNull();
      const sent = sendTelegramMessage.mock.calls.at(-1)?.[2] || "";
      expect(sent).toContain("arahanmu diteruskan");
    } finally {
      active.cleanup();
    }
  });
});
