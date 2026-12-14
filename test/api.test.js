import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db/index.js", () => ({
  updateTaskStatus: vi.fn(), setMemory: vi.fn(), deleteMemoriesByPrefix: vi.fn(),
  getGHAContext: vi.fn(async () => ({ id: "ctx1", instruction: "do it" })),
  consumeGHAContext: vi.fn(), getMemory: vi.fn(async () => "val"), saveGHAContext: vi.fn(),
  getHistory: vi.fn(async () => [{ role: "user", parts: [{ text: "hi" }] }]),
  addHistory: vi.fn(), trimHistory: vi.fn(),
}));

vi.mock("../src/handlers/message.js", () => ({ processMessage: vi.fn(async () => {}) }));

import * as db from "../src/db/index.js";
import { handleAPI } from "../src/handlers/api.js";
import worker from "../src/index.js";
import { baseEnv, fakeCtx, req, bearer } from "./helpers.js";

const PROTECTED = [
  ["POST", "/api/runner-callback"],
  ["GET", "/api/context/abc"],
  ["PUT", "/api/context/abc"],
  ["POST", "/api/memory"],
  ["GET", "/api/memory/1/key"],
  ["GET", "/api/history/123"],
];

let fetchMock;
beforeEach(() => {
  vi.clearAllMocks();
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

const call = (path, opts) => handleAPI(req(path, opts), baseEnv(), fakeCtx());

describe("auth semua endpoint /api/*", () => {
  it("/api/health publik", async () => {
    const res = await call("/api/health");
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("ok");
  });

  it.each(PROTECTED)("%s %s menolak tanpa token", async (method, path) => {
    const res = await call(path, { method, body: method === "GET" ? undefined : {} });
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(PROTECTED)("%s %s menolak token lama yang bocor", async (method, path) => {
    const res = await call(path, { method, auth: "Bearer kokoa-runner-secret", body: method === "GET" ? undefined : {} });
    expect(res.status).toBe(401);
  });

  it("menolak semuanya bila RUNNER_SECRET belum diset", async () => {
    const env = baseEnv({ RUNNER_SECRET: undefined });
    const res = await handleAPI(req("/api/history/1", { auth: "Bearer " }), env, fakeCtx());
    expect(res.status).toBe(401);
  });

  it("endpoint serverless lama sudah dihapus (404 untuk pemegang token, 401 untuk publik)", async () => {
    for (const p of ["/api/agent-result", "/api/ai-proxy/x", "/api/telegram-proxy/sendMessage", "/api/spaces-callback", "/api/web-chat/send"]) {
      expect((await call(p, { method: "POST", body: {} })).status).toBe(401);
      expect((await call(p, { method: "POST", auth: bearer(), body: {} })).status).toBe(404);
    }
  });
});

describe("/api/runner-callback", () => {
  it("workflow_result gagal -> simpan memori & kabari user", async () => {
    const res = await call("/api/runner-callback", {
      method: "POST", auth: bearer(),
      body: { chat_id: "7", type: "workflow_result", data: { status: "failed", error: "boom" } },
    });
    expect(res.status).toBe(200);
    expect(db.setMemory).toHaveBeenCalledWith(expect.anything(), "7", "workflow_status", "failed");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain("api.telegram.org/bot000:TEST/sendMessage");
    expect(JSON.parse(init.body)).toMatchObject({ chat_id: "7", text: expect.stringContaining("boom") });
  });

  it("tipe tak dikenal -> 400", async () => {
    const res = await call("/api/runner-callback", { method: "POST", auth: bearer(), body: { chat_id: "7", type: "zzz", data: {} } });
    expect(res.status).toBe(400);
  });
});

describe("/api/context (GHA runner)", () => {
  it("mengembalikan & mengonsumsi context", async () => {
    const res = await call("/api/context/ctx1", { auth: bearer() });
    expect(res.status).toBe(200);
    expect((await res.json()).id).toBe("ctx1");
    expect(db.consumeGHAContext).toHaveBeenCalledWith(expect.anything(), "ctx1");
  });
});

describe("router utama (src/index.js)", () => {
  it("GET / tidak menyajikan web UI", async () => {
    const res = await worker.fetch(req("/"), baseEnv(), fakeCtx());
    expect(res.status).toBe(405);
  });

  it("/api/* diarahkan ke handleAPI", async () => {
    const res = await worker.fetch(req("/api/health"), baseEnv(), fakeCtx());
    expect(res.status).toBe(200);
  });
});
