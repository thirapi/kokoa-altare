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

  it("geo-block (FAILED_PRECONDITION) -> lewati sisa model, cooldown provider, langsung pindah ke provider berikutnya", async () => {
    const env = baseEnv();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const geoBlocked = vi.fn(async () => {
      throw new Error('Gemini API Error: 400 - {"error":{"code":400,"message":"User location is not supported for the API use.","status":"FAILED_PRECONDITION"}}');
    });
    const ok = vi.fn(async () => text("ok dari groq"));
    const providers = [
      { name: "gemini", keys: ["k1"], models: ["m1", "m2", "m3"], callAI: geoBlocked },
      { name: "groq", keys: ["g1"], models: ["g-model"], callAI: ok },
    ];
    const res = await run(env, providers);
    expect(res.finalText).toBe("ok dari groq");
    expect(geoBlocked).toHaveBeenCalledTimes(1);
    expect(env.CHAT_HISTORY.store.has("cooldown_provider:gemini")).toBe(true);

    // Pesan berikutnya langsung skip gemini tanpa call lagi
    geoBlocked.mockClear();
    ok.mockClear();
    const res2 = await run(env, providers);
    expect(res2.finalText).toBe("ok dari groq");
    expect(geoBlocked).not.toHaveBeenCalled();
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it("Groq 429 rate limit -> skip model saja (key tidak di-cooldown), catat slow_model, lanjut ke model Groq berikutnya", async () => {
    const env = baseEnv();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const callAI = vi.fn(async (model) => {
      if (model === "openai/gpt-oss-20b") {
        throw new Error("GROQ_RATE_LIMIT: 429 - Rate limit reached. Please try again in 25.5s.");
      }
      return text("ok dari 120b");
    });
    const res = await run(env, [{ name: "groq", keys: ["gsk_only_one"], models: ["openai/gpt-oss-20b", "openai/gpt-oss-120b"], callAI }]);
    expect(res.finalText).toBe("ok dari 120b");
    expect(callAI.mock.calls.map((c) => c[0])).toEqual(["openai/gpt-oss-20b", "openai/gpt-oss-120b"]);
    expect([...env.CHAT_HISTORY.store.keys()].filter((k) => k.startsWith("cooldown:"))).toEqual([]);
    expect(env.CHAT_HISTORY.store.has("slow_model:groq:openai/gpt-oss-20b")).toBe(true);
  });

  it("EMPTY_MODEL_OUTPUT -> skip model tanpa cooldown key, langsung coba model berikutnya", async () => {
    const env = baseEnv();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const callAI = vi.fn(async (model) => {
      if (model === "nemotron-thinking") {
        throw new Error("EMPTY_MODEL_OUTPUT: finish_reason=length (reasoning_only)");
      }
      return text("jawaban lengkap");
    });
    const res = await run(env, [{ name: "nvidia", keys: ["nv-only"], models: ["nemotron-thinking", "nemotron-ok"], callAI }]);
    expect(res.finalText).toBe("jawaban lengkap");
    expect(callAI.mock.calls.map((c) => c[0])).toEqual(["nemotron-thinking", "nemotron-ok"]);
    expect([...env.CHAT_HISTORY.store.keys()].filter((k) => k.startsWith("cooldown:"))).toEqual([]);
  });
});
