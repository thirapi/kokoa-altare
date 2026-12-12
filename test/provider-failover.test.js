// Failover provider/model di runAgentLoop dengan provider tiruan.
import { describe, it, expect, vi } from "vitest";
import { runAgentLoop } from "../src/handlers/message.js";
import { baseEnv } from "./helpers.js";

const text = (t) => ({ candidates: [{ content: { role: "model", parts: [{ text: t }] } }] });
const contents = [{ role: "user", parts: [{ text: "halo" }] }];
const run = (env, providers) => runAgentLoop(contents, env, "1", "halo", providers, [], Date.now(),
  { executionTimeout: 20000, iterationTimeout: 5000 });

describe("failover provider", () => {
  it("timeout di satu model -> ganti model dengan key yang sama, key tidak di-cooldown", async () => {
    const env = baseEnv();
    const callAI = vi.fn(async (model) => {
      if (model === "lambat") throw new Error("GEMINI_RETRY_TRIGGER: Request Timeout");
      return text("ok dari cepat");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await run(env, [{ name: "gemini", keys: ["key-satu-satunya"], models: ["lambat", "cepat"], callAI }]);
    expect(res.finalText).toBe("ok dari cepat");
    expect(callAI.mock.calls.map((c) => c[0])).toEqual(["lambat", "cepat"]);
    expect([...env.CHAT_HISTORY.store.keys()].filter((k) => k.startsWith("cooldown:"))).toEqual([]);

    // pesan berikutnya: model lambat dilewati langsung
    callAI.mockClear();
    await run(env, [{ name: "gemini", keys: ["key-satu-satunya"], models: ["lambat", "cepat"], callAI }]);
    expect(callAI.mock.calls.map((c) => c[0])).toEqual(["cepat"]);
  });

  it("kalau semua model ditandai lambat, tetap dicoba (tidak mati total)", async () => {
    const env = baseEnv();
    await env.CHAT_HISTORY.put("slow_model:gemini:a", "1");
    const callAI = vi.fn(async () => text("ok"));
    const res = await run(env, [{ name: "gemini", keys: ["k"], models: ["a"], callAI }]);
    expect(res.finalText).toBe("ok");
  });

  it("402 payment_required -> key di-cooldown, lanjut ke provider berikutnya", async () => {
    const env = baseEnv();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dead = vi.fn(async () => { throw new Error('CEREBRAS_API_ERROR: 402 - {"code":"payment_required"}'); });
    const ok = vi.fn(async () => text("ok dari groq"));
    const res = await run(env, [
      { name: "cerebras", keys: ["kunci-habis"], models: ["m"], callAI: dead },
      { name: "groq", keys: ["g"], models: ["m"], callAI: ok },
    ]);
    expect(res.finalText).toBe("ok dari groq");
    expect(dead).toHaveBeenCalledTimes(1);
    expect(env.CHAT_HISTORY.store.has("cooldown:-habis")).toBe(true);
  });
});
