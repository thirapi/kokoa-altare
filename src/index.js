import { handleWebhook } from "./handlers/webhook.js";
import { handleCron } from "./handlers/cron.js";
import { handleAPI } from "./handlers/api.js";
import { isValidTelegramWebhook } from "./utils/auth.js";
import { forwardToAltare } from "./gateway.js";

// Modul utama Worker hanya boleh meng-export handler (workerd menolak export lain).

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
