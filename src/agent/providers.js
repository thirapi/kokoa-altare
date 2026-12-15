// Konfigurasi provider AI (urutan, key, model). Dipisah dari handlers/message.js.
import { fetchGeminiGenerate } from "../services/gemini.js";
import { fetchGroqGenerate } from "../services/groq.js";
import { fetchOpenRouterGenerate, fetchCerebrasGenerate, fetchNvidiaGenerate } from "../services/openai-compat.js";
import { getValidModelsForProvider } from "./models-discovery.js";

export async function buildProviderConfigs(env) {
  const configs = [];

  if (env.GEMINI_API_KEYS) {
    const key = env.GEMINI_API_KEYS.split(",")[0].trim();
    const models = await getValidModelsForProvider(
      "gemini", key,
      env.GEMINI_MODELS || "gemini-4-hydrogen,gemini-3.6-flash,gemini-3.5-flash-lite,gemini-3.5-flash,gemini-3.1-flash-lite,gemini-3-flash-preview",
      env
    );
    configs.push({
      name: "gemini",
      keys: env.GEMINI_API_KEYS.split(",").map((k) => k.trim()),
      models,
      callAI: fetchGeminiGenerate,
    });
  }

  // Groq DINONAKTIFKAN sementara (default): free tier on_demand hanya 8000 TPM
  // org-wide, sementara SATU step agent loop butuh ~6000 token. Loop yang
  // butuh 3-6 step beruntun dijamin 429 terus. Aktifkan lagi hanya setelah
  // upgrade Dev Tier: set GROQ_ENABLED=true di env.
  if ((env.GROQ_ENABLED || 'false').toLowerCase() === 'true' && env.GROQ_API_KEY) {
    const key = env.GROQ_API_KEY.split(",")[0].trim();
    const models = await getValidModelsForProvider(
      "groq", key,
      env.GROQ_MODELS || "openai/gpt-oss-20b,openai/gpt-oss-120b,qwen/qwen3.8-27b",
      env
    );
    configs.push({
      name: "groq",
      keys: env.GROQ_API_KEY.split(",").map((k) => k.trim()),
      models,
      callAI: fetchGroqGenerate,
    });
  }

  if (env.OPENROUTER_API_KEY) {
    const key = env.OPENROUTER_API_KEY.split(",")[0].trim();
    const models = await getValidModelsForProvider(
      "openrouter", key,
      env.OPENROUTER_MODELS || "openrouter/free,nvidia/nemotron-3-super-120b-a12b:free,openai/gpt-oss-120b:free,openai/gpt-oss-20b:free",
      env
    );
    configs.push({
      name: "openrouter",
      keys: env.OPENROUTER_API_KEY.split(",").map((k) => k.trim()),
      models,
      callAI: fetchOpenRouterGenerate,
    });
  }

  if (env.NVIDIA_API_KEY) {
    const key = env.NVIDIA_API_KEY.split(",")[0].trim();
    const models = await getValidModelsForProvider(
      "nvidia", key,
      env.NVIDIA_MODELS || "nvidia/nemotron-3.5-super-vl-120b-a12b,nvidia/nemotron-3.5-lightning-30b-a3b,nvidia/nemotron-3.5-bolt-e4b,nvidia/nemotron-3-ultra-550b-a55b",
      env
    );
    configs.push({
      name: "nvidia",
      keys: env.NVIDIA_API_KEY.split(",").map((k) => k.trim()),
      models,
      callAI: fetchNvidiaGenerate,
    });
  }

  if (env.CEREBRAS_API_KEY) {
    const key = env.CEREBRAS_API_KEY.split(",")[0].trim();
    const models = await getValidModelsForProvider(
      "cerebras", key,
      env.CEREBRAS_MODELS || "gpt-oss-120b,qwen-3-235b-a22b-instruct-2507,llama-3.3-70b",
      env
    );
    configs.push({
      name: "cerebras",
      keys: env.CEREBRAS_API_KEY.split(",").map((k) => k.trim()),
      models,
      callAI: fetchCerebrasGenerate,
    });
  }

  // Provider yang aktif tapi tidak disebut di AI_PROVIDERS ditaruh paling belakang.
  const priority = (env.AI_PROVIDERS || "gemini,groq")
    .split(",").map((s) => s.trim());
  const rank = (name) => { const i = priority.indexOf(name); return i === -1 ? priority.length : i; };
  configs.sort((a, b) => rank(a.name) - rank(b.name));

  return configs;
}

// Obrolan ringan: dahulukan model "lite" (lebih cepat & hemat kuota model utama).
// Urutan provider tidak berubah — hanya urutan model di dalam tiap provider.
export function preferLightModels(configs) {
  return configs.map((c) => {
    // Cocokkan sebagai segmen nama utuh: "gemini" tidak boleh terbaca "mini".
    const light = c.models.filter((m) => /(^|[-_/.:])(lite|mini|nano|small|instant|8b|bolt|lightning)([-_/.:]|$)/i.test(m));
    if (!light.length) return c;
    return { ...c, models: [...light, ...c.models.filter((m) => !light.includes(m))] };
  });
}

// Saring provider yang benar-benar mendukung format media biner agar request audio/PDF
// tidak dikirim ke endpoint OpenAI-compat teks/vision-only (yang melempar 400).
export function filterProvidersForMedia(configs, mimeType) {
  const mime = String(mimeType || "").toLowerCase().trim();
  if (!mime) return configs;
  if (mime.startsWith("audio/") || mime === "application/pdf") {
    return configs.filter((c) => c.name === "gemini");
  }
  if (mime.startsWith("image/")) {
    const vision = configs.filter((c) => c.name !== "cerebras" && c.name !== "groq");
    return vision.length > 0 ? vision : configs;
  }
  return configs;
}
