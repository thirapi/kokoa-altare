import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db/index.js", async () => {
  const fn = () => vi.fn(async () => {});
  return {
    getHistory: vi.fn(async () => []), addHistory: fn(), trimHistory: fn(), clearHistory: fn(), saveGHAContext: fn(),
    getTasks: vi.fn(async () => []), getAllMemories: vi.fn(async () => []), getRecentMemories: vi.fn(async () => []),
    acquireChatLock: vi.fn(async () => true), releaseChatLock: fn(), saveTaskTrace: fn(), setMemory: fn(), getMemory: fn(),
  };
});

import { buildProviderConfigs } from "../src/handlers/message.js";
import { fetchCerebrasGenerate } from "../src/services/openai-compat.js";
import { fetchGroqGenerate } from "../src/services/groq.js";
import { fakeKV } from "./helpers.js";

const contents = [{ role: "user", parts: [{ text: "cariin berita terbaru soal hiroshima" }] }];
const openAIToolCall = {
  choices: [{ message: { role: "assistant", content: null, tool_calls: [
    { id: "c1", type: "function", function: { name: "webSearch", arguments: '{"query":"hiroshima"}' } }] }, finish_reason: "tool_calls" }],
};

let fetchMock;
beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(JSON.stringify(openAIToolCall), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

describe("buildProviderConfigs", () => {
  const env = (extra) => ({ CHAT_HISTORY: fakeKV(), ...extra });

  it("Cerebras aktif bila CEREBRAS_API_KEY ada", async () => {
    const cfgs = await buildProviderConfigs(env({ CEREBRAS_API_KEY: "a,b", CEREBRAS_MODELS: "gpt-oss-120b" }));
    expect(cfgs.find((c) => c.name === "cerebras")).toMatchObject({ keys: ["a", "b"] });
  });

  it("urutan mengikuti AI_PROVIDERS; provider yang tidak disebut ditaruh PALING BELAKANG", async () => {
    const cfgs = await buildProviderConfigs(env({
      GEMINI_API_KEYS: "g", OPENROUTER_API_KEY: "o", CEREBRAS_API_KEY: "c",
      AI_PROVIDERS: "cerebras,gemini",
    }));
    expect(cfgs.map((c) => c.name)).toEqual(["cerebras", "gemini", "openrouter"]);
  });
});

describe("fetchCerebrasGenerate", () => {
  it("memanggil endpoint Cerebras dengan key & mengonversi tool call ke format Gemini", async () => {
    const res = await fetchCerebrasGenerate("gpt-oss-120b", "ck", contents, { CHAT_HISTORY: fakeKV() }, "1");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.cerebras.ai/v1/chat/completions");
    expect(init.headers.Authorization).toBe("Bearer ck");
    expect(JSON.parse(init.body).model).toBe("gpt-oss-120b");
    expect(res.candidates[0].content.parts[0]).toEqual({ functionCall: { name: "webSearch", args: { query: "hiroshima" } } });
  });

  it("error HTTP diberi prefix + status (agar rotasi key/model bekerja)", async () => {
    fetchMock.mockResolvedValueOnce(new Response("rate limited", { status: 429 }));
    await expect(fetchCerebrasGenerate("m", "k", contents, { CHAT_HISTORY: fakeKV() }, "1")).rejects.toThrow("CEREBRAS_API_ERROR: 429");
  });
});

describe("fetchGroqGenerate", () => {
  it("memanggil endpoint Groq tanpa ReferenceError dan mengonversi tool call ke format Gemini", async () => {
    const res = await fetchGroqGenerate("openai/gpt-oss-20b", "gk", contents, { CHAT_HISTORY: fakeKV() }, "1");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(init.headers.Authorization).toBe("Bearer gk");
    expect(JSON.parse(init.body).model).toBe("openai/gpt-oss-20b");
    expect(res.candidates[0].content.parts[0]).toEqual({ functionCall: { name: "webSearch", args: { query: "hiroshima" } } });
  });
});
