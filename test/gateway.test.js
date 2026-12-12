import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/handlers/webhook.js", () => ({ handleWebhook: vi.fn(async (req) => new Response(`worker:${await req.text()}`)) }));
vi.mock("../src/handlers/api.js", () => ({ handleAPI: vi.fn(async () => new Response("api")) }));
vi.mock("../src/handlers/cron.js", () => ({ handleCron: vi.fn() }));

import worker from "../src/index.js";
import { handleWebhook } from "../src/handlers/webhook.js";
import { fakeCtx } from "./helpers.js";

const update = '{"update_id":1,"message":{"text":"hai"}}';
const tgReq = (secret = "tg-secret", path = "/") => new Request(`https://w.example${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(secret ? { "X-Telegram-Bot-Api-Secret-Token": secret } : {}) },
  body: update,
});

let env;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("OK")));
  env = { ALTARE_GATEWAY_URL: "https://cocoa.example/", TELEGRAM_WEBHOOK_SECRET: "tg-secret" };
});

describe("Worker sebagai gateway ke Altare", () => {
  it("update sah diteruskan utuh (body + secret Telegram), Worker tidak memproses", async () => {
    const res = await worker.fetch(tgReq(), env, fakeCtx());
    expect(await res.text()).toBe("OK");
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://cocoa.example/");
    expect(init.headers["X-Telegram-Bot-Api-Secret-Token"]).toBe("tg-secret");
    expect(new TextDecoder().decode(init.body)).toBe(update);
    expect(handleWebhook).not.toHaveBeenCalled();
  });

  it.each([
    ["Altare 503", async () => new Response("busy", { status: 503 })],
    ["Altare 530 (tunnel putus)", async () => new Response("", { status: 530 })],
    ["jaringan gagal", async () => { throw new TypeError("fetch failed"); }],
  ])("%s -> Worker memproses sendiri dengan body yang sama", async (_n, impl) => {
    fetch.mockImplementation(impl);
    const res = await worker.fetch(tgReq(), env, fakeCtx());
    expect(await res.text()).toBe(`worker:${update}`);
    expect(handleWebhook).toHaveBeenCalledTimes(1);
  });

  it("secret Telegram salah -> tidak diteruskan ke Altare", async () => {
    await worker.fetch(tgReq("palsu"), env, fakeCtx());
    expect(fetch).not.toHaveBeenCalled();
    expect(handleWebhook).toHaveBeenCalledTimes(1);
  });

  it("/api/* tetap ditangani Worker", async () => {
    const res = await worker.fetch(tgReq("tg-secret", "/api/health"), env, fakeCtx());
    expect(await res.text()).toBe("api");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("tanpa ALTARE_GATEWAY_URL (mis. di host Altare sendiri) tidak ada penerusan", async () => {
    delete env.ALTARE_GATEWAY_URL;
    await worker.fetch(tgReq(), env, fakeCtx());
    expect(fetch).not.toHaveBeenCalled();
    expect(handleWebhook).toHaveBeenCalledTimes(1);
  });
});
