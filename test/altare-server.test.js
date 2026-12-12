import { describe, it, expect, vi, afterEach } from "vitest";
import { createAltareServer } from "../server/altare.js";
import { SECRET, bearer } from "./helpers.js";

const silent = { log: () => {}, error: () => {} };
const open = [];

async function start(opts = {}) {
  const env = { RUNNER_SECRET: SECRET, ...opts.env };
  const executeJob = opts.executeJob || vi.fn(async () => ({ finalText: "ok" }));
  const deliver = opts.deliver || vi.fn(async () => true);
  const app = createAltareServer({ env, executeJob, deliver, log: silent, ...opts.server });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  open.push(app);
  const url = `http://127.0.0.1:${app.server.address().port}`;
  return { app, url, env, executeJob, deliver };
}

const post = (url, body, auth = bearer()) => fetch(`${url}/api/agent`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

afterEach(async () => {
  while (open.length) await open.pop().drain(10);
});

describe("server/altare.js", () => {
  it("GET /api/agent = health publik (dipakai selftest)", async () => {
    const { url } = await start();
    const r = await fetch(`${url}/api/agent`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ status: "ok", runtime: "altare", running: 0, maxJobs: 2 });
  });

  it.each([null, "Bearer salah"])("POST tanpa token valid (%s) -> 401", async (auth) => {
    const { url, executeJob } = await start();
    const r = await post(url, { chatId: 1, workerUrl: "https://w" }, auth);
    expect(r.status).toBe(401);
    expect(executeJob).not.toHaveBeenCalled();
  });

  it("fail-closed: tanpa RUNNER_SECRET semua job ditolak", async () => {
    const { url } = await start({ env: { RUNNER_SECRET: "" } });
    expect((await post(url, { chatId: 1, workerUrl: "https://w" }, "Bearer ")).status).toBe(401);
  });

  it("POST valid -> 202, job jalan dengan runtime altare & batas 15 menit, hasil dikirim ke Worker", async () => {
    const { url, env, executeJob, deliver } = await start();
    const r = await post(url, { chatId: 7, workerUrl: "https://w", userPrompt: "x" });
    expect(r.status).toBe(202);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalled());
    expect(executeJob).toHaveBeenCalledWith(expect.objectContaining({ chatId: 7 }), env,
      { runtime: "altare", executionTimeout: 15 * 60 * 1000 });
    expect(deliver).toHaveBeenCalledWith("https://w", env, 7, { finalText: "ok" });
  });

  it("ALTARE_EXECUTION_TIMEOUT_MS bisa diatur", async () => {
    const { url, executeJob, deliver } = await start({ env: { ALTARE_EXECUTION_TIMEOUT_MS: "600000" } });
    await post(url, { chatId: 1, workerUrl: "https://w" });
    await vi.waitFor(() => expect(deliver).toHaveBeenCalled());
    expect(executeJob.mock.calls[0][2].executionTimeout).toBe(600000);
  });

  it("penuh -> 503 supaya Worker lanjut ke Vercel; slot kembali setelah job selesai", async () => {
    let finish;
    const executeJob = vi.fn(() => new Promise((r) => { finish = () => r({ finalText: "ok" }); }));
    const { url, deliver } = await start({ executeJob, server: { maxJobs: 1 } });
    expect((await post(url, { chatId: 1, workerUrl: "https://w" })).status).toBe(202);
    const busy = await post(url, { chatId: 2, workerUrl: "https://w" });
    expect(busy.status).toBe(503);
    expect((await busy.json()).error).toBe("busy");
    finish();
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    await vi.waitFor(async () => expect((await post(url, { chatId: 3, workerUrl: "https://w" })).status).toBe(202));
  });

  it("chatId/workerUrl wajib, JSON rusak -> 400", async () => {
    const { url } = await start();
    expect((await post(url, { chatId: 1 })).status).toBe(400);
    expect((await post(url, "{rusak")).status).toBe(400);
  });

  it("body melebihi batas -> 413", async () => {
    const { url, executeJob } = await start({ server: { maxBodyBytes: 100 } });
    const r = await post(url, { chatId: 1, workerUrl: "https://w", pad: "x".repeat(500) }).catch((e) => e);
    if (r instanceof Response) expect(r.status).toBe(413);
    expect(executeJob).not.toHaveBeenCalled();
  });

  it("drain: job baru ditolak, job berjalan ditunggu sampai selesai", async () => {
    let finish;
    const executeJob = vi.fn(() => new Promise((r) => { finish = () => r({}); }));
    const { app, url, deliver } = await start({ executeJob });
    await post(url, { chatId: 1, workerUrl: "https://w" });
    await vi.waitFor(() => expect(executeJob).toHaveBeenCalled());
    const draining = app.drain(5000);
    expect(app.health().status).toBe("draining");
    finish();
    expect(await draining).toBe(0);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("job yang melempar error tidak membunuh server", async () => {
    const executeJob = vi.fn(async () => { throw new Error("boom"); });
    const { url, app } = await start({ executeJob });
    await post(url, { chatId: 1, workerUrl: "https://w" });
    await vi.waitFor(() => expect(app.running.size).toBe(0));
    expect((await fetch(`${url}/health`)).status).toBe(200);
  });
});
