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
import { fetchCerebrasGenerate, fetchNvidiaGenerate, fetchOpenRouterGenerate } from "../src/services/openai-compat.js";
import { fetchGroqGenerate, convertGroqResponse } from "../src/services/groq.js";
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

  it("NVIDIA NIM aktif bila NVIDIA_API_KEY ada", async () => {
    const cfgs = await buildProviderConfigs(env({ NVIDIA_API_KEY: "nv1", NVIDIA_MODELS: "nvidia/nemotron-3.5-lightning-30b-a3b" }));
    expect(cfgs.find((c) => c.name === "nvidia")).toMatchObject({ keys: ["nv1"], models: ["nvidia/nemotron-3.5-lightning-30b-a3b"] });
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

describe("fetchNvidiaGenerate", () => {
  it("memanggil endpoint NVIDIA NIM dengan key & mengonversi tool call ke format Gemini", async () => {
    const res = await fetchNvidiaGenerate("nvidia/nemotron-3.5-lightning-30b-a3b", "nvapi-k", contents, { CHAT_HISTORY: fakeKV() }, "1");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://integrate.api.nvidia.com/v1/chat/completions");
    expect(init.headers.Authorization).toBe("Bearer nvapi-k");
    const body = JSON.parse(init.body);
    expect(body.model).toBe("nvidia/nemotron-3.5-lightning-30b-a3b");
    expect(body.max_tokens).toBe(4096);
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(res.candidates[0].content.parts[0]).toEqual({ functionCall: { name: "webSearch", args: { query: "hiroshima" } } });
  });

  it("error HTTP diberi prefix NVIDIA_API_ERROR + status", async () => {
    fetchMock.mockResolvedValueOnce(new Response("rate limited", { status: 429 }));
    await expect(fetchNvidiaGenerate("m", "k", contents, { CHAT_HISTORY: fakeKV() }, "1")).rejects.toThrow("NVIDIA_API_ERROR: 429");
  });

  it("NVIDIA/OpenRouter menerima tool GitHub lengkap, temperature 0.5 untuk repo, dan budget > 10K token", async () => {
    const longHistory = [
      { role: "user", parts: [{ text: "tolong cek repo thirapi/kokoa-altare ini" }] },
      { role: "model", parts: [{ text: "A".repeat(28000) }] },
      { role: "user", parts: [{ text: "tolong review dan merge pr di repo thirapi/kokoa-altare" }] },
    ];
    await fetchNvidiaGenerate("nvidia/nemotron-3.5-super-vl-120b-a12b", "nvapi-k", longHistory, { CHAT_HISTORY: fakeKV() }, "1");
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    const toolNames = body.tools.map((t) => t.function.name);
    expect(toolNames).toContain("mergePullRequest");
    expect(toolNames).toContain("deleteFile");
    expect(toolNames).toContain("getRepoOverview");
    expect(toolNames).toContain("createBranch");
    expect(body.temperature).toBe(0.5);
    expect(body.max_tokens).toBe(8192);
    expect(body.reasoning_effort).toBe("low");
    expect(body.messages.some((m) => typeof m.content === "string" && m.content.includes("AAAA"))).toBe(true);

    await fetchOpenRouterGenerate("openrouter/free", "or-k", longHistory, { CHAT_HISTORY: fakeKV() }, "1");
    const orBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(orBody.tools.map((t) => t.function.name)).toContain("mergePullRequest");
  });
});

describe("fetchGroqGenerate emergency compaction", () => {
  it("menjaga minimal satu pesan user saat 413 fallback memotong ke tail [assistant, tool]", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("Payload too large (TPM)", { status: 413 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "oke beres" }, finish_reason: "stop" }],
      }), { status: 200 }));

    const toolTailContents = [
      { role: "user", parts: [{ text: "cek repo thirapi/kokoa-altare" }] },
      { role: "model", parts: [{ functionCall: { name: "getRepoOverview", args: { owner: "thirapi", repo: "kokoa-altare" } } }] },
      { role: "function", parts: [{ functionResponse: { name: "getRepoOverview", response: { content: { ok: true } } } }] },
    ];

    const res = await fetchGroqGenerate("qwen/qwen3.8-27b", "gk", toolTailContents, { CHAT_HISTORY: fakeKV(), GEMINI_SYSTEM_PERSONA: "kamu cocoa" }, "1");
    expect(res.candidates[0].content.parts[0].text).toBe("oke beres");
    const retryBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(retryBody.messages.some((m) => m.role === "user")).toBe(true);
  });

  it("convertGroqResponse melempar EMPTY_MODEL_OUTPUT jika content null & hanya reasoning_content", () => {
    expect(() => convertGroqResponse({
      choices: [{ finish_reason: "length", message: { role: "assistant", content: null, reasoning_content: "berpikir..." } }],
    })).toThrow(/EMPTY_MODEL_OUTPUT.*reasoning_only/);
  });
});
