import { describe, it, expect, vi, afterEach } from "vitest";
import { writeFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAltareHost, buildAltareEnv, loadWranglerVars, stripJsonComments, backupDatabase, ALTARE_DEFAULTS,
} from "../server/altare.js";
import { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../server/sqlite-bindings.js";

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
  it("/health tidak menyentuh aplikasi", async () => {
    const app = { fetch: vi.fn() };
    const { url } = await start(app);
    const r = await fetch(`${url}/health`);
    expect(await r.json()).toEqual({ status: "ok", runtime: "altare", background: 0 });
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it("request diteruskan ke handler Worker dengan URL publik, header & body utuh", async () => {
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

describe("env host Altare", () => {
  it("vars wrangler + default Altare + env proses; URL runtime jarak jauh dibuang", () => {
    const db = openDatabase(":memory:");
    const env = buildAltareEnv({
      vars: { AI_PROVIDERS: "gemini", ALTARE_GATEWAY_URL: "https://x/", VERCEL_AGENT_URL: "https://v" },
      processEnv: { GEMINI_API_KEYS: "k", MAX_HISTORY: "60", HF_SPACES_URL: "https://h", KOSONG: "" },
      db,
    });
    expect(env.AI_PROVIDERS).toBe("gemini");
    expect(env.GEMINI_API_KEYS).toBe("k");
    expect(env.MAX_HISTORY).toBe("60");
    expect(env.EXECUTION_TIMEOUT_MS).toBe(ALTARE_DEFAULTS.EXECUTION_TIMEOUT_MS);
    expect(env.KOSONG).toBeUndefined();
    for (const k of ["ALTARE_GATEWAY_URL", "VERCEL_AGENT_URL", "HF_SPACES_URL", "ALTARE_AGENT_URL"]) expect(env[k]).toBeUndefined();
    expect(env.IS_ALTARE).toBe("1");
    expect(typeof env.DB.prepare).toBe("function");
    expect(typeof env.CHAT_HISTORY.get).toBe("function");
  });

  it("wrangler.jsonc asli terbaca (komentar dibuang, URL dalam string utuh)", () => {
    const vars = loadWranglerVars("wrangler.jsonc");
    expect(vars.GEMINI_SYSTEM_PERSONA).toMatch(/cocoa/);
    expect(vars.WORKER_URL).toMatch(/^https:\/\//);
    expect(stripJsonComments('{"a":"http://x//y", /* c */ "b":1 // z\n}')).toBe('{"a":"http://x//y",  "b":1 \n}');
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
