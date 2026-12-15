// Provider berformat OpenAI Chat Completions (OpenRouter, Cerebras).
// Semua berbagi: system prompt, konversi riwayat Gemini -> OpenAI, seleksi tool
// sesuai scope, pemangkasan budget token, dan konversi balik ke format Gemini.
import { PROVIDER_REQUEST_TIMEOUT_MS } from "../config.js";
import { buildSystemMessage, convertContentsToMessages, convertGroqResponse, selectTools, fitMessagesForBudget } from "./groq.js";
import { detectScope, isRepoTool, extractLatestUserText, recentUserTexts } from "../agent/scope.js";
import { withNetworkRetry } from "../utils/net.js";
import { buildSkillsBlock, getForcedSkill } from "../agent/skills.js";

// Timeout satu request ke provider. Default 60 detik untuk server native Altare; dapat ditimpa env.
export function providerTimeoutMs(env) {
  const n = Number(env?.PROVIDER_REQUEST_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 5000 ? n : PROVIDER_REQUEST_TIMEOUT_MS;
}

export async function buildOpenAIPayload(model, contents, env, chatId, { temperature, totalBudget = 28000, dropNicheTools = false } = {}) {
  const latestText = extractLatestUserText(contents);
  const scope = detectScope(latestText, recentUserTexts(contents, 4));
  const temp = temperature ?? (scope === "general" ? 0.7 : 0.5);
  const forcedSkill = await getForcedSkill(env, chatId).catch(() => null);
  const skillsBlock = buildSkillsBlock(latestText, forcedSkill);
  const systemMessage = await buildSystemMessage(env, chatId, scope, skillsBlock);
  const messages = convertContentsToMessages(contents);
  const userText = contents.filter((c) => c.role === "user").flatMap((c) => (c.parts || []).map((p) => p.text || "")).join(" ");
  let tools = selectTools(userText, recentUserTexts(contents, 4), { dropNicheTools, chatId });
  // Mode umum: sembunyikan tool repo/file agar model tidak nyasar ke repo aktif
  if (scope === "general") tools = tools.filter((tool) => !isRepoTool(tool.function.name));
  const { kept } = fitMessagesForBudget(systemMessage, messages, tools, totalBudget);
  return { model, messages: kept, tools: tools.length > 0 ? tools : undefined, temperature: temp };
}

// POST JSON ke endpoint /chat/completions yang kompatibel OpenAI.
export async function postChatCompletions(url, headers, payload, errorPrefix, timeoutMs = PROVIDER_REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await withNetworkRetry(() => fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(payload),
      signal: controller.signal,
    }));
  } catch (err) {
    if (err?.name === "AbortError") throw new Error(`${errorPrefix}: Request Timeout`);
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
  if (!response.ok) {
    const errorData = await response.text();
    throw new Error(`${errorPrefix}: ${response.status} - ${errorData.slice(0, 500)}`);
  }
  return response.json();
}

// ---- OpenRouter ----
export async function fetchOpenRouterGenerate(model, key, contents, env, chatId) {
  const payload = await buildOpenAIPayload(model, contents, env, chatId);
  const data = await postChatCompletions("https://openrouter.ai/api/v1/chat/completions",
    {
      Authorization: `Bearer ${key}`,
      "HTTP-Referer": "https://github.com/thirapi/kokoa-altare",
      "X-Title": "Cocoa",
    }, payload, "OPENROUTER_API_ERROR", providerTimeoutMs(env));
  return convertGroqResponse(data);
}

// ---- NVIDIA NIM (Nemotron dkk, https://integrate.api.nvidia.com/v1) ----
export async function fetchNvidiaGenerate(model, key, contents, env, chatId) {
  const payload = await buildOpenAIPayload(model, contents, env, chatId);
  const scope = detectScope(extractLatestUserText(contents), recentUserTexts(contents, 4));
  const nvidiaPayload = scope === "general"
    ? { ...payload, max_tokens: 4096, chat_template_kwargs: { enable_thinking: false } }
    : { ...payload, max_tokens: 8192, reasoning_effort: "low" };
  const data = await postChatCompletions("https://integrate.api.nvidia.com/v1/chat/completions",
    { Authorization: `Bearer ${key}` }, nvidiaPayload, "NVIDIA_API_ERROR", providerTimeoutMs(env));
  return convertGroqResponse(data);
}

// ---- Cerebras (free tier ~1 juta token/hari, sangat cepat) ----
export async function fetchCerebrasGenerate(model, key, contents, env, chatId) {
  const payload = await buildOpenAIPayload(model, contents, env, chatId);
  const data = await postChatCompletions("https://api.cerebras.ai/v1/chat/completions",
    { Authorization: `Bearer ${key}` }, payload, "CEREBRAS_API_ERROR", providerTimeoutMs(env));
  return convertGroqResponse(data);
}
