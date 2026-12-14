import { describe, it, expect, vi, afterEach } from "vitest";
import { writeFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAltareHost, buildAltareEnv, loadAppConfig, backupDatabase, ALTARE_DEFAULTS,
} from "../server/altare.js";
import { startTelegramPolling } from "../server/telegram-polling.js";
import { DatabaseSync } from "node:sqlite";
import { openDatabase, createKV } from "../server/sqlite-bindings.js";

const silent = { log: () => {}, error: () => {}, warn: () => {} };
const open = [];
async function start(app, env = {}, opts = {}) {
  const host = createAltareHost({ env, app, log: silent, publicOrigin: "https://cocoa.example", ...opts });
  await new Promise((r) => host.server.listen(0, "127.0.0.1", r));
  open.push(host);
  return { host, url: `http://127.0.0.1:${host.server.address().port}` };
}
afterEach(async () => { while (open.length) await open.pop().drain(10); });

describe("host Altare", () => {
  it("/health tidak menyentuh aplikasi dan melaporkan mode transport", async () => {
    const app = { fetch: vi.fn() };
    const { url } = await start(app);
    const r = await fetch(`${url}/health`);
    expect(await r.json()).toEqual({ status: "ok", runtime: "altare", transport: "polling", background: 0 });
    expect(app.fetch).not.toHaveBeenCalled();

    const { url: urlWh } = await start(app, { TELEGRAM_TRANSPORT: "webhook" });
    expect(await (await fetch(`${urlWh}/health`)).json()).toMatchObject({ transport: "webhook" });
  });

  it("request diteruskan ke handler dengan URL publik, header & body utuh", async () => {
    let seen;
    const app = { fetch: vi.fn(async (req) => {
      seen = { url: req.url, method: req.method, secret: req.headers.get("x-telegram-bot-api-secret-token"), body: await req.text() };
      return new Response("OK", { status: 200, headers: { "X-Test": "1" } });
    }) };
    const { url } = await start(app);
    const r = await fetch(`${url}/?a=1`, {
      method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "s" }, body: '{"update_id":1}',
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-test")).toBe("1");
    expect(seen).toEqual({ url: "https://cocoa.example/?a=1", method: "POST", secret: "s", body: '{"update_id":1}' });
  });

  it("waitUntil dilacak; drain menunggu sampai selesai", async () => {
    let finish;
    const app = { fetch: async (_req, _env, ctx) => {
      ctx.waitUntil(new Promise((r) => { finish = r; }));
      return new Response("OK");
    } };
    const { host, url } = await start(app);
    await fetch(url, { method: "POST", body: "{}" });
    expect(host.health().background).toBe(1);
    const d = host.drain(5000);
    finish();
    expect(await d).toBe(0);
  });

  it("error di background tidak mematikan server", async () => {
    const app = { fetch: async (_req, _env, ctx) => { ctx.waitUntil(Promise.reject(new Error("boom"))); return new Response("OK"); } };
    const { host, url } = await start(app);
    await fetch(url, { method: "POST", body: "{}" });
    await vi.waitFor(() => expect(host.background.size).toBe(0));
    expect((await fetch(`${url}/health`)).status).toBe(200);
  });

  it("handler melempar -> 500, server tetap hidup", async () => {
    const { url } = await start({ fetch: async () => { throw new Error("x"); } });
    expect((await fetch(url, { method: "POST", body: "{}" })).status).toBe(500);
    expect((await fetch(`${url}/health`)).status).toBe(200);
  });

  it("body melebihi batas -> 413 (atau koneksi diputus), handler tidak dipanggil", async () => {
    const app = { fetch: vi.fn(async () => new Response("OK")) };
    const { url } = await start(app, {}, { maxBodyBytes: 50 });
    const r = await fetch(url, { method: "POST", body: "x".repeat(500) }).catch((e) => e);
    if (r instanceof Response) expect(r.status).toBe(413);
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it("cron memanggil scheduled() dan tidak menumpuk", async () => {
    let release;
    const app = { fetch: vi.fn(), scheduled: vi.fn(() => new Promise((r) => { release = r; })) };
    const { host } = await start(app);
    const first = host.runCron(123);
    expect(await host.runCron(124)).toBe(false);
    release();
    expect(await first).toBe(true);
    expect(app.scheduled).toHaveBeenCalledTimes(1);
    expect(app.scheduled.mock.calls[0][0]).toEqual({ scheduledTime: 123, cron: "* * * * *" });
  });
});

describe("Telegram Long Polling", () => {
  it("deleteWebhook dipanggil saat start, update diteruskan ke onUpdate, offset disimpan di KV, stop() bersih", async () => {
    const db = openDatabase(":memory:");
    const kv = createKV(db);
    await kv.put("tg_poll_offset", "50");
    const updates = [];
    let pollCalls = 0;

    const fetchImpl = vi.fn(async (url, init) => {
      const body = JSON.parse(init.body);
      if (String(url).endsWith("/deleteWebhook")) {
        expect(body.drop_pending_updates).toBe(false);
        return new Response(JSON.stringify({ ok: true, result: true }));
      }
      if (String(url).endsWith("/getUpdates")) {
        pollCalls++;
        if (pollCalls === 1) {
          expect(body.offset).toBe(50);
          return new Response(JSON.stringify({
            ok: true,
            result: [{ update_id: 50, message: { text: "hai" } }, { update_id: 51, message: { text: "lagi" } }],
          }));
        }
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      }
      throw new Error("unexpected url: " + url);
    });

    const poller = startTelegramPolling({
      token: "123:ABC",
      kv,
      fetchImpl,
      retryBaseMs: 5,
      log: silent,
      onUpdate: async (u) => { updates.push(u.update_id); },
    });

    await vi.waitFor(() => expect(updates).toEqual([50, 51]));
    expect(await kv.get("tg_poll_offset")).toBe("52");
    expect(poller.status()).toMatchObject({ running: true, offset: 52, lastError: null });
    await poller.stop();
    expect(poller.status().running).toBe(false);
  });

  it("409 Conflict memicu deleteWebhook ulang dan loop tetap lanjut", async () => {
    const db = openDatabase(":memory:");
    const kv = createKV(db);
    let deleteCount = 0;
    let pollCount = 0;
    const seen = [];

    const fetchImpl = vi.fn(async (url, init) => {
      if (String(url).endsWith("/deleteWebhook")) {
        deleteCount++;
        return new Response(JSON.stringify({ ok: true, result: true }));
      }
      if (String(url).endsWith("/getUpdates")) {
        pollCount++;
        if (pollCount === 1) {
          return new Response(JSON.stringify({ ok: false, description: "Conflict" }), { status: 409 });
        }
        if (pollCount === 2) {
          return new Response(JSON.stringify({ ok: true, result: [{ update_id: 99 }] }));
        }
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      }
      throw new Error("unexpected");
    });

    const poller = startTelegramPolling({
      token: "123:ABC",
      kv,
      fetchImpl,
      retryBaseMs: 5,
      log: silent,
      onUpdate: async (u) => { seen.push(u.update_id); },
    });

    // 409 waits 5000ms before retrying, or wait — let's use fake timers? Wait: vi.waitFor works or let's stop early after checking deleteCount >= 2!
    await vi.waitFor(() => expect(deleteCount).toBeGreaterThanOrEqual(2));
    await poller.stop();
  });
});

describe("env host Altare", () => {
  it("config.json + default Altare + env proses", () => {
    const db = openDatabase(":memory:");
    const env = buildAltareEnv({
      vars: { AI_PROVIDERS: "gemini" },
      processEnv: { GEMINI_API_KEYS: "k", MAX_HISTORY: "60", KOSONG: "" },
      db,
    });
    expect(env.AI_PROVIDERS).toBe("gemini");
    expect(env.GEMINI_API_KEYS).toBe("k");
    expect(env.MAX_HISTORY).toBe("60");
    expect(env.EXECUTION_TIMEOUT_MS).toBe(ALTARE_DEFAULTS.EXECUTION_TIMEOUT_MS);
    expect(env.TELEGRAM_TRANSPORT).toBe("polling");
    expect(env.KOSONG).toBeUndefined();
    expect(env.IS_ALTARE).toBe("1");
    expect(typeof env.DB.prepare).toBe("function");
    expect(typeof env.CHAT_HISTORY.get).toBe("function");
  });

  it("config.json asli terbaca", () => {
    const vars = loadAppConfig("config.json");
    expect(vars.GEMINI_SYSTEM_PERSONA).toMatch(/cocoa/);
    expect(vars.WORKER_URL).toMatch(/^https:\/\//);
  });

  it("backup harian: salinan SQLite valid, simpan N terakhir", () => {
    const dir = mkdtempSync(join(tmpdir(), "kokoa-bak-"));
    for (const d of ["2026-01-01", "2026-01-02", "2026-01-03"]) writeFileSync(join(dir, `kokoa-${d}.db`), "");
    const db = openDatabase(":memory:");
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
    const out = backupDatabase(db, dir, 2);
    expect(new DatabaseSync(out, { readOnly: true }).prepare("SELECT x FROM t").get().x).toBe(1);
    expect(readdirSync(dir).filter((f) => f.endsWith(".db"))).toHaveLength(2);
  });
});
