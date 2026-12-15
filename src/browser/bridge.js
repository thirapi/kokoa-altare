// Browser Bridge: menghubungkan Altare (Cocoa) ke Extension Chrome/Brave lewat SSE outbound
// dan POST result, tanpa perlu membuka port di perangkat user.
import { createHash, randomBytes, randomUUID } from "node:crypto";

export function hashBrowserToken(token) {
  return createHash("sha256").update(String(token || "")).digest("hex");
}

export async function issueBrowserPairToken(env, chatId) {
  const cid = String(chatId || "");
  if (!cid || !env?.CHAT_HISTORY?.put) {
    throw new Error("Penyimpanan token browser tidak tersedia.");
  }
  const prevHash = await env.CHAT_HISTORY.get(`browser_chat_token:${cid}`).catch(() => null);
  if (prevHash) {
    await env.CHAT_HISTORY.delete(`browser_token:${prevHash}`).catch(() => {});
  }
  const token = `cocoa_br_${randomBytes(24).toString("hex")}`;
  const hash = hashBrowserToken(token);
  await env.CHAT_HISTORY.put(
    `browser_token:${hash}`,
    JSON.stringify({ chatId: cid, createdAt: Date.now() }),
  );
  await env.CHAT_HISTORY.put(`browser_chat_token:${cid}`, hash);
  return { token, chatId: cid };
}

export async function verifyBrowserToken(env, rawToken) {
  const tok = String(rawToken || "").trim();
  if (!tok || !env?.CHAT_HISTORY?.get) return null;
  const hash = hashBrowserToken(tok);
  const raw = await env.CHAT_HISTORY.get(`browser_token:${hash}`).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed?.chatId) return null;
    return { chatId: String(parsed.chatId), tokenHash: hash };
  } catch (_) {
    return null;
  }
}

export async function revokeBrowserPairToken(env, chatId, bridge = getBrowserBridge()) {
  const cid = String(chatId || "");
  if (!cid) return false;
  const hash = await env?.CHAT_HISTORY?.get?.(`browser_chat_token:${cid}`).catch(() => null);
  if (hash) {
    await env.CHAT_HISTORY.delete(`browser_token:${hash}`).catch(() => {});
  }
  await env?.CHAT_HISTORY?.delete?.(`browser_chat_token:${cid}`).catch(() => {});
  await revokeBrowserAutoSession(env, cid).catch(() => {});
  bridge?.abortSession?.(cid, "token_revoked");
  bridge?.disconnect?.(cid);
  return Boolean(hash);
}

export async function grantBrowserAutoSession(env, chatId, minutes = 10) {
  const cid = String(chatId || "");
  const mins = Math.max(1, Math.min(60, Math.round(Number(minutes) || 10)));
  const expiresAt = Date.now() + mins * 60_000;
  await env?.CHAT_HISTORY?.put?.(`browser_auto_session:${cid}`, String(expiresAt), {
    expirationTtl: mins * 60,
  });
  return { chatId: cid, minutes: mins, expiresAt };
}

export async function revokeBrowserAutoSession(env, chatId) {
  const cid = String(chatId || "");
  await env?.CHAT_HISTORY?.delete?.(`browser_auto_session:${cid}`).catch(() => {});
}

export async function hasBrowserAutoSession(env, chatId) {
  const cid = String(chatId || "");
  if (!cid || !env?.CHAT_HISTORY?.get) return false;
  const val = await env.CHAT_HISTORY.get(`browser_auto_session:${cid}`).catch(() => null);
  if (!val) return false;
  return Number(val) > Date.now();
}

export function createBrowserBridge() {
  const connections = new Map();
  const pending = new Map();

  function rejectPendingForChat(cid, message) {
    for (const [cmdId, entry] of pending.entries()) {
      if (entry.chatId !== cid) continue;
      clearTimeout(entry.timer);
      pending.delete(cmdId);
      entry.reject(new Error(message));
    }
  }

  function disconnect(chatId) {
    const cid = String(chatId || "");
    const existing = connections.get(cid);
    if (existing) {
      connections.delete(cid);
      existing.close?.();
    }
    rejectPendingForChat(cid, "Koneksi extension browser ditutup.");
  }

  function openStream(chatId, meta = {}) {
    const cid = String(chatId || "");
    const existing = connections.get(cid);
    if (existing) {
      connections.delete(cid);
      existing.close?.();
    }

    const clientId = randomUUID();
    const encoder = new TextEncoder();
    let controllerRef = null;
    let heartbeat = null;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (connections.get(cid)?.clientId === clientId) {
        connections.delete(cid);
      }
      try {
        controllerRef?.close();
      } catch (_) {}
    };

    const sendRaw = (chunk) => {
      if (closed || !controllerRef) return false;
      try {
        controllerRef.enqueue(encoder.encode(chunk));
        return true;
      } catch (_) {
        cleanup();
        return false;
      }
    };

    const sendEvent = (event, data) => {
      return sendRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const stream = new ReadableStream({
      start(controller) {
        controllerRef = controller;
        const now = Date.now();
        connections.set(cid, {
          clientId,
          sendEvent,
          close: cleanup,
          connectedAt: now,
          lastSeenAt: now,
          meta: {
            browser: meta.browser || "Chrome/Brave",
            version: meta.version || "1.0",
          },
        });
        sendEvent("connected", { clientId, chatId: cid, ts: now });
        heartbeat = setInterval(() => {
          sendRaw(": ping\n\n");
        }, 20000);
        heartbeat.unref?.();
      },
      cancel() {
        cleanup();
      },
    });

    return { stream, clientId };
  }

  function dispatchCommand(chatId, action, params = {}, timeoutMs = 25000) {
    const cid = String(chatId || "");
    const conn = connections.get(cid);
    if (!conn) {
      return Promise.reject(
        new Error("Extension Browser Chrome/Brave sedang offline. Buka Chrome/Brave dengan Cocoa Extension terhubung (atau ketik /browser pair)."),
      );
    }

    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) {
          reject(new Error(`Perintah browser "${action}" timeout (${Math.round(timeoutMs / 1000)} detik). Pastikan tab tidak freeze atau extension masih aktif.`));
        }
      }, timeoutMs);
      timer.unref?.();

      pending.set(id, { chatId: cid, action, resolve, reject, timer });
      const ok = conn.sendEvent("command", { id, action, params });
      if (!ok) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error("Gagal mengirim perintah ke extension browser (koneksi SSE terputus)."));
      }
    });
  }

  function submitResult(chatId, payload = {}) {
    const cid = String(chatId || "");
    const id = String(payload?.id || "");
    const entry = pending.get(id);
    if (!entry || entry.chatId !== cid) return false;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (payload.ok === false) {
      entry.reject(new Error(String(payload.error || `Aksi browser "${entry.action}" gagal.`)));
    } else {
      entry.resolve(payload.result ?? { ok: true });
    }
    return true;
  }

  function abortSession(chatId, reason = "user_stop") {
    const cid = String(chatId || "");
    rejectPendingForChat(cid, "Aksi browser dihentikan oleh user.");
    const conn = connections.get(cid);
    conn?.sendEvent?.("abort", { reason, ts: Date.now() });
  }

  function endSession(chatId, reason = "turn_complete") {
    const cid = String(chatId || "");
    const conn = connections.get(cid);
    if (!conn) return false;
    return conn.sendEvent("session_end", { reason, ts: Date.now() });
  }

  function sendApprovalRequest(chatId, payload = {}) {
    const cid = String(chatId || "");
    const conn = connections.get(cid);
    if (!conn) return false;
    return conn.sendEvent("approval_request", { ...payload, ts: Date.now() });
  }

  function clearApprovalRequest(chatId, approvalId) {
    const cid = String(chatId || "");
    const conn = connections.get(cid);
    if (!conn) return false;
    return conn.sendEvent("approval_clear", { approvalId: String(approvalId || ""), ts: Date.now() });
  }

  function touch(chatId) {
    const cid = String(chatId || "");
    const conn = connections.get(cid);
    if (conn) conn.lastSeenAt = Date.now();
    return Boolean(conn);
  }

  function getStatus(chatId) {
    const cid = String(chatId || "");
    const conn = connections.get(cid);
    if (!conn) return { connected: false };
    return {
      connected: true,
      clientId: conn.clientId,
      connectedAt: conn.connectedAt,
      lastSeenAt: conn.lastSeenAt,
      browser: conn.meta?.browser || "Chrome/Brave",
      version: conn.meta?.version || "1.0",
    };
  }

  function closeAll() {
    for (const cid of [...connections.keys()]) {
      disconnect(cid);
    }
  }

  return {
    openStream,
    dispatchCommand,
    submitResult,
    abortSession,
    endSession,
    sendApprovalRequest,
    clearApprovalRequest,
    disconnect,
    touch,
    getStatus,
    closeAll,
  };
}

let activeBridge = null;

export function getBrowserBridge() {
  if (!activeBridge) activeBridge = createBrowserBridge();
  return activeBridge;
}

export function setBrowserBridge(bridge) {
  activeBridge = bridge || null;
}
