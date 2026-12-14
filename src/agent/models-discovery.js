export async function fetchLiveGroqModels(apiKey) {
  try {
    const res = await fetch("https://api.groq.com/openai/v1/models", {
      headers: { "Authorization": `Bearer ${apiKey}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return (data.data || [])
      .map((m) => m.id)
      .filter((id) => !/whisper|guard|vision|tts|orpheus|playai/i.test(id));
  } catch (_) {
    return null;
  }
}

export async function fetchLiveOpenRouterModels(apiKey) {
  try {
    const res = await fetch("https://openrouter.ai/api/v1/models", {
      headers: { "Authorization": `Bearer ${apiKey}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return (data.data || [])
      .filter((m) => m.id?.endsWith(":free"))
      .map((m) => m.id);
  } catch (_) {
    return null;
  }
}

export async function fetchLiveGeminiModels(apiKey) {
  try {
    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models", { headers: { "x-goog-api-key": apiKey } });
    if (!res.ok) return null;
    const data = await res.json();
    return (data.models || [])
      .map((m) => (m.name || "").replace(/^models\//, ""))
      .filter(Boolean);
  } catch (_) {
    return null;
  }
}

export async function fetchLiveCerebrasModels(apiKey) {
  try {
    const res = await fetch("https://api.cerebras.ai/v1/models", {
      headers: { "Authorization": `Bearer ${apiKey}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return (data.data || []).map((m) => m.id).filter(Boolean);
  } catch (_) {
    return null;
  }
}

export async function fetchLiveNvidiaModels(apiKey) {
  try {
    const res = await fetch("https://integrate.api.nvidia.com/v1/models", {
      headers: { "Authorization": `Bearer ${apiKey}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return (data.data || [])
      .map((m) => m.id)
      .filter((id) => id && !/embed|safety|guard|rerank|parse|ocr|deplot|kosmos|whisper|riva/i.test(id));
  } catch (_) {
    return null;
  }
}

export async function getValidModelsForProvider(providerName, apiKey, defaultModelsStr, env) {
  const fallbackModels = defaultModelsStr.split(",").map((m) => m.trim()).filter(Boolean);
  if (!apiKey || !env?.CHAT_HISTORY) return fallbackModels;

  const cacheKey = `live_models:${providerName}:${fallbackModels.join(",")}`;
  try {
    const cached = await env.CHAT_HISTORY.get(cacheKey);
    if (cached) return JSON.parse(cached);
  } catch (_) {}

  let liveModels = null;
  if (providerName === "groq") {
    liveModels = await fetchLiveGroqModels(apiKey);
  } else if (providerName === "openrouter") {
    liveModels = await fetchLiveOpenRouterModels(apiKey);
  } else if (providerName === "gemini") {
    liveModels = await fetchLiveGeminiModels(apiKey);
  } else if (providerName === "cerebras") {
    liveModels = await fetchLiveCerebrasModels(apiKey);
  } else if (providerName === "nvidia") {
    liveModels = await fetchLiveNvidiaModels(apiKey);
  }

  if (liveModels && liveModels.length > 0) {
    if (providerName === "gemini" || providerName === "cerebras" || providerName === "groq" || providerName === "nvidia") {
      const alive = fallbackModels.filter((m) => liveModels.includes(m));
      if (alive.length > 0) {
        try {
          await env.CHAT_HISTORY.put(cacheKey, JSON.stringify(alive), { expirationTtl: 86400 });
        } catch (_) {}
        return alive;
      }
      return fallbackModels;
    }
    if (providerName === "openrouter") {
      const preferred = fallbackModels.filter((m) => m === "openrouter/free" || liveModels.includes(m));
      const merged = [...new Set([...preferred, ...liveModels])].slice(0, 8);
      if (merged.length > 0) {
        try {
          await env.CHAT_HISTORY.put(cacheKey, JSON.stringify(merged), { expirationTtl: 86400 });
        } catch (_) {}
        return merged;
      }
      return fallbackModels;
    }
    try {
      await env.CHAT_HISTORY.put(cacheKey, JSON.stringify(liveModels), { expirationTtl: 86400 });
    } catch (_) {}
    return liveModels;
  }

  return fallbackModels;
}
