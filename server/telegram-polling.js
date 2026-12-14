// Telegram Long Polling (getUpdates) untuk host Altare native.
// Menghapus webhook saat start agar update langsung masuk ke server ini tanpa butuh
// domain publik/tunnel, sambil menyimpan offset terakhir di SQLite KV.

const OFFSET_KEY = "tg_poll_offset";

function abortableSleep(ms, signal) {
  if (!ms || ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function startTelegramPolling({
  token,
  kv,
  onUpdate,
  fetchImpl = fetch,
  pollTimeoutSec = 20,
  retryBaseMs = 1000,
  log = console,
} = {}) {
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN wajib diisi untuk polling");
  const baseUrl = `https://api.telegram.org/bot${token}`;
  const stopController = new AbortController();
  let stopped = false;
  let offset = undefined;
  let running = true;
  let lastError = null;

  async function callTelegram(method, body, timeoutMs) {
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([stopController.signal, timeoutSig]);
    const res = await fetchImpl(`${baseUrl}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, ok: res.ok, data };
  }

  async function clearWebhookWithRetry() {
    let attempt = 0;
    while (!stopped) {
      try {
        const res = await callTelegram("deleteWebhook", { drop_pending_updates: false }, 10000);
        if (res.ok && res.data?.ok) {
          log.log("[polling] webhook Telegram dibersihkan (drop_pending_updates=false)");
          return true;
        }
        throw new Error(res.data?.description || `HTTP ${res.status}`);
      } catch (e) {
        if (stopped) return false;
        lastError = e?.message || String(e);
        const delay = Math.min(15000, retryBaseMs * Math.pow(2, attempt++));
        log.warn(`[polling] gagal deleteWebhook (${lastError}), coba lagi ${delay}ms`);
        await abortableSleep(delay, stopController.signal);
      }
    }
    return false;
  }

  const loopPromise = (async () => {
    try {
      const saved = await kv?.get(OFFSET_KEY).catch(() => null);
      if (saved != null && saved !== "") {
        const parsed = Number.parseInt(String(saved), 10);
        if (Number.isFinite(parsed) && parsed > 0) offset = parsed;
      }

      await clearWebhookWithRetry();

      let attempt = 0;
      while (!stopped) {
        try {
          const payload = {
            timeout: pollTimeoutSec,
            allowed_updates: ["message", "edited_message", "callback_query"],
          };
          if (offset !== undefined) payload.offset = offset;

          const res = await callTelegram("getUpdates", payload, (pollTimeoutSec + 10) * 1000);

          if (res.status === 409) {
            lastError = "409 Conflict (webhook/poller lain masih aktif)";
            log.warn(`[polling] ${lastError}, hapus ulang webhook...`);
            await clearWebhookWithRetry();
            await abortableSleep(5000, stopController.signal);
            continue;
          }

          if (!res.ok || !res.data?.ok) {
            throw new Error(res.data?.description || `getUpdates HTTP ${res.status}`);
          }

          attempt = 0;
          lastError = null;
          const updates = Array.isArray(res.data.result) ? res.data.result : [];
          for (const update of updates) {
            if (typeof update?.update_id === "number") {
              offset = update.update_id + 1;
              if (kv) await kv.put(OFFSET_KEY, String(offset)).catch(() => {});
            }
            try {
              await onUpdate(update);
            } catch (err) {
              log.error("[polling] onUpdate error:", err?.message || err);
            }
          }
        } catch (e) {
          if (stopped) break;
          const cause = e?.cause?.code || e?.cause?.message;
          lastError = cause ? `${e?.message || e} (${cause})` : (e?.message || String(e));
          const delay = Math.min(15000, retryBaseMs * Math.pow(2, attempt++));
          log.warn(`[polling] getUpdates error (${lastError}), ulangi ${delay}ms`);
          await abortableSleep(delay, stopController.signal);
        }
      }
    } finally {
      running = false;
    }
  })();

  return {
    async stop() {
      if (stopped) return loopPromise;
      stopped = true;
      stopController.abort();
      await loopPromise;
    },
    status() {
      return { running, offset: offset ?? null, lastError };
    },
  };
}
