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
