const DEFAULT_SERVER_URL = "https://cocoa.insm.web.id";
const DEFAULT_BLOCKED_DOMAINS = [
  "klikbca.com",
  "ibank.klikbca.com",
  "ib.bri.co.id",
  "ibank.bni.co.id",
  "livin",
  "bitwarden.com",
  "1password.com",
  "lastpass.com",
];
const BLOCKED_PROTOCOLS = ["chrome:", "brave:", "edge:", "about:", "chrome-extension:", "file:", "view-source:"];

let sseAbort = null;
let reconnectTimer = null;
let connectionState = "disconnected"; // disconnected | connecting | connected | error
let lastErrorMsg = "";
let lastEventAt = 0;

function detectBrowserName() {
  const ua = String(navigator.userAgent || "");
  if (ua.includes("Edg/")) return "Edge";
  if (navigator.brave) return "Brave";
  if (ua.includes("Chrome/")) return "Chrome/Brave";
  return "Browser";
}

function setBadge(state) {
  connectionState = state;
  if (state === "connected") {
    chrome.action.setBadgeText({ text: "ON" });
    chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
  } else if (state === "connecting") {
    chrome.action.setBadgeText({ text: "..." });
    chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
  } else if (state === "error") {
    chrome.action.setBadgeText({ text: "ERR" });
    chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
  } else {
    chrome.action.setBadgeText({ text: "OFF" });
    chrome.action.setBadgeBackgroundColor({ color: "#6b7280" });
  }
}

async function getConfig() {
  const stored = await chrome.storage.local.get(["serverUrl", "token", "blockedDomains", "enabled"]);
  return {
    serverUrl: String(stored.serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, ""),
    token: String(stored.token || "").trim(),
    blockedDomains: Array.isArray(stored.blockedDomains) ? stored.blockedDomains : DEFAULT_BLOCKED_DOMAINS,
    enabled: stored.enabled !== false,
  };
}

function isUrlBlocked(rawUrl, blockedDomains = DEFAULT_BLOCKED_DOMAINS) {
  const s = String(rawUrl || "").trim().toLowerCase();
  if (!s) return "URL kosong";
  for (const proto of BLOCKED_PROTOCOLS) {
    if (s.startsWith(proto)) return `Halaman sistem browser (${proto}) dilindungi dan diblokir.`;
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    return "URL tidak valid.";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `Protokol ${parsed.protocol} diblokir.`;
  }
  const host = parsed.hostname.toLowerCase();
  for (const d of blockedDomains) {
    const clean = String(d || "").trim().toLowerCase();
    if (!clean) continue;
    if (host === clean || host.endsWith(`.${clean}`) || host.includes(clean)) {
      return `Domain "${host}" masuk daftar blokir keamanan (blockedDomains).`;
    }
  }
  return null;
}

async function resolveTargetTab(tabId) {
  if (tabId !== undefined && tabId !== null) {
    return await chrome.tabs.get(Number(tabId));
  }
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tabs[0]) return tabs[0];
  const anyActive = await chrome.tabs.query({ active: true });
  if (anyActive[0]) return anyActive[0];
  throw new Error("Tidak ada tab browser yang aktif.");
}

async function ensureContentScript(tabId) {
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: "COCOA_PING" });
    if (pong?.ok) return;
  } catch (_) {}
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"],
  });
}

function waitTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === "complete") finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

async function clearAllOverlays() {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (!tab.id || !/^https?:/i.test(tab.url || "")) continue;
    chrome.tabs.sendMessage(tab.id, { type: "COCOA_CMD", action: "abort", params: {} }).catch(() => {});
  }
}

async function clearApprovalOverlays(approvalId = "") {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (!tab.id || !/^https?:/i.test(tab.url || "")) continue;
    chrome.tabs.sendMessage(tab.id, {
      type: "COCOA_CMD",
      action: "clear_approval",
      params: { approvalId },
    }).catch(() => {});
  }
}

async function showApprovalOnTab(payload) {
  try {
    const tab = await resolveTargetTab(payload?.args?.tabId);
    if (!tab?.id || !/^https?:/i.test(tab.url || "")) return;
    await ensureContentScript(tab.id);
    await chrome.tabs.sendMessage(tab.id, {
      type: "COCOA_CMD",
      action: "show_approval",
      params: payload || {},
    });
  } catch (_) {}
}

async function executeCommand(action, params = {}, cfg) {
  if (action === "abort") {
    await clearAllOverlays();
    return { aborted: true };
  }

  if (action === "list_tabs") {
    const tabs = await chrome.tabs.query({});
    return {
      tabs: tabs.map((t) => ({
        id: t.id,
        title: String(t.title || "").slice(0, 120),
        url: t.url || "",
        active: Boolean(t.active),
      })),
    };
  }

  if (action === "navigate") {
    const blocked = isUrlBlocked(params.url, cfg.blockedDomains);
    if (blocked) throw new Error(blocked);
    let tab;
    if (params.newTab) {
      tab = await chrome.tabs.create({ url: params.url, active: true });
    } else {
      const target = await resolveTargetTab(params.tabId);
      tab = await chrome.tabs.update(target.id, { url: params.url, active: true });
    }
    await waitTabComplete(tab.id, 15000);
    await new Promise((r) => setTimeout(r, 350));
    const updated = await chrome.tabs.get(tab.id);
    const blockedAfter = isUrlBlocked(updated.url, cfg.blockedDomains);
    if (blockedAfter) throw new Error(blockedAfter);
    await ensureContentScript(updated.id);
    const navRes = await chrome.tabs.sendMessage(updated.id, {
      type: "COCOA_CMD",
      action: "read_page",
      params: { statusText: "Membaca halaman..." },
    });
    if (navRes?.__cocoaError) throw new Error(navRes.__cocoaError);
    return navRes;
  }

  const tab = await resolveTargetTab(params.tabId);
  const blocked = isUrlBlocked(tab.url, cfg.blockedDomains);
  if (blocked) throw new Error(blocked);

  await ensureContentScript(tab.id);
  const res = await chrome.tabs.sendMessage(tab.id, {
    type: "COCOA_CMD",
    action,
    params,
  });
  if (res?.__cocoaError) throw new Error(res.__cocoaError);
  return res;
}

async function postJson(url, token, body) {
  await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

async function handleIncomingCommand(payload, cfg) {
  const { id, action, params } = payload || {};
  if (!id || !action) return;
  try {
    const result = await executeCommand(action, params || {}, cfg);
    await postJson(`${cfg.serverUrl}/api/browser/result`, cfg.token, { id, ok: true, result });
  } catch (err) {
    await postJson(`${cfg.serverUrl}/api/browser/result`, cfg.token, {
      id,
      ok: false,
      error: err?.message || String(err),
    }).catch(() => {});
  }
}

function scheduleReconnect(delayMs = 4000) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectStream();
  }, delayMs);
}

async function connectStream() {
  if (sseAbort) {
    sseAbort.abort();
    sseAbort = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const cfg = await getConfig();
  if (!cfg.enabled || !cfg.token) {
    lastErrorMsg = cfg.token ? "Dijeda oleh user." : "Pairing token belum diisi.";
    setBadge("disconnected");
    return;
  }

  setBadge("connecting");
  lastErrorMsg = "";
  const controller = new AbortController();
  sseAbort = controller;

  try {
    const res = await fetch(`${cfg.serverUrl}/api/browser/events`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        "X-Cocoa-Browser": detectBrowserName(),
        "X-Cocoa-Version": "1.0.0",
      },
      signal: controller.signal,
    });

    if (res.status === 401 || res.status === 403) {
      lastErrorMsg = `Token ditolak (${res.status}). Buat ulang token lewat /browser pair di Telegram.`;
      setBadge("error");
      return;
    }
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status}`);
    }

    setBadge("connected");
    lastEventAt = Date.now();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "message";
    let dataLines = [];

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      lastEventAt = Date.now();
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (line === "") {
          if (dataLines.length > 0) {
            const rawData = dataLines.join("\n");
            dataLines = [];
            try {
              const parsed = JSON.parse(rawData);
              if (eventName === "command") {
                handleIncomingCommand(parsed, cfg);
              } else if (eventName === "approval_request") {
                showApprovalOnTab(parsed);
              } else if (eventName === "approval_clear") {
                clearApprovalOverlays(parsed?.approvalId || "");
              } else if (eventName === "abort") {
                clearAllOverlays();
              }
            } catch (_) {}
          }
          eventName = "message";
        } else if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim());
        }
      }
    }
    if (!controller.signal.aborted) {
      setBadge("disconnected");
      scheduleReconnect(3000);
    }
  } catch (err) {
    if (controller.signal.aborted) return;
    lastErrorMsg = err?.message || String(err);
    setBadge("error");
    scheduleReconnect(5000);
  } finally {
    if (sseAbort === controller) sseAbort = null;
  }
}

async function ensureConnected() {
  if (connectionState === "connected" && sseAbort) {
    const cfg = await getConfig();
    if (cfg.token && cfg.enabled) {
      fetch(`${cfg.serverUrl}/api/browser/ping`, {
        headers: { Authorization: `Bearer ${cfg.token}` },
      }).catch(() => {});
      return;
    }
  }
  connectStream();
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create("cocoa-keepalive", { periodInMinutes: 0.5 });
  connectStream();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create("cocoa-keepalive", { periodInMinutes: 0.5 });
  connectStream();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "cocoa-keepalive") {
    ensureConnected();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "BROWSER_APPROVAL_DECISION") {
    (async () => {
      const cfg = await getConfig();
      if (cfg.token && msg.approvalId && msg.decision) {
        await postJson(`${cfg.serverUrl}/api/browser/approval`, cfg.token, {
          approvalId: msg.approvalId,
          decision: msg.decision,
        }).catch(() => {});
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg?.type === "STOP_FROM_PAGE" || msg?.type === "POPUP_STOP") {
    (async () => {
      const cfg = await getConfig();
      await clearAllOverlays();
      if (cfg.token) {
        await postJson(`${cfg.serverUrl}/api/browser/stop`, cfg.token, { source: msg.type }).catch(() => {});
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg?.type === "POPUP_STATUS") {
    getConfig().then((cfg) => {
      sendResponse({
        state: connectionState,
        lastError: lastErrorMsg,
        lastEventAt,
        serverUrl: cfg.serverUrl,
        hasToken: Boolean(cfg.token),
        enabled: cfg.enabled,
        blockedDomains: cfg.blockedDomains,
      });
    });
    return true;
  }

  if (msg?.type === "POPUP_RECONNECT") {
    connectStream().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg?.type === "POPUP_DISCONNECT") {
    if (sseAbort) sseAbort.abort();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    setBadge("disconnected");
    clearAllOverlays().then(() => sendResponse({ ok: true }));
    return true;
  }
});

// Bangunkan koneksi saat service worker dimulai.
chrome.alarms.create("cocoa-keepalive", { periodInMinutes: 0.5 });
connectStream();
