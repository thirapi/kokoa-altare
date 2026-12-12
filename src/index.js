import { handleWebhook } from "./handlers/webhook.js";
import { handleCron } from "./handlers/cron.js";
import { handleAPI } from "./handlers/api.js";
import { isValidTelegramWebhook } from "./utils/auth.js";

// Gateway: update Telegram diteruskan ke host Altare (otak utama). Kalau Altare tidak
// menjawab 2xx dalam waktu ini, Worker memproses sendiri (cadangan, state di D1).
export const GATEWAY_TIMEOUT_MS = 10000;

export async function forwardToAltare(request, env, body, fetchImpl = fetch) {
  try {
    const headers = { "Content-Type": request.headers.get("Content-Type") || "application/json" };
    const tgSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (tgSecret) headers["X-Telegram-Bot-Api-Secret-Token"] = tgSecret;
    const res = await fetchImpl(env.ALTARE_GATEWAY_URL, {
      method: "POST", headers, body, signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
    });
    if (res.ok) return true;
    console.warn(`[gateway] Altare HTTP ${res.status}, diproses di Worker`);
  } catch (e) {
    console.warn(`[gateway] Altare tidak terjangkau (${e?.message || e}), diproses di Worker`);
  }
  return false;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Route to API handlers
    if (url.pathname.startsWith("/api/")) {
      return handleAPI(request, env, ctx);
    }

    // Hanya update Telegram yang sah yang diteruskan; sisanya ditolak oleh handleWebhook.
    if (env.ALTARE_GATEWAY_URL && request.method === "POST" && isValidTelegramWebhook(request, env)) {
      const body = await request.arrayBuffer();
      if (await forwardToAltare(request, env, body)) return new Response("OK");
      request = new Request(request.url, { method: "POST", headers: request.headers, body });
    }

    // Route to webhook (Telegram)
    return handleWebhook(request, env, ctx);
  },
  async scheduled(event, env, ctx) {
    await handleCron(event, env, ctx);
  },
};
