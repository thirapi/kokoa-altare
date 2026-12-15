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

// ---- Tab kerja agen -------------------------------------------------------------------------
// Seperti manusia (dan Playwright MCP Bridge): agen bekerja di tab miliknya sendiri, dikelompokkan
// di tab group "Cocoa". Tab yang sedang kamu pakai (mis. Telegram Web) tidak pernah di-navigate
// kecuali tabId-nya disebut eksplisit.
const AGENT_GROUP_TITLE = "Cocoa";
let agentCache = null; // { tabId, groupId, owned }
let lastOpenedByAgent = null; // tab baru yang dibuka dari tab tempat agen sedang beraksi (target=_blank, window.open)
let actionTabId = null;

async function loadAgent() {
  if (agentCache) return agentCache;
  const st = await chrome.storage.session.get(["agentTabId", "agentGroupId", "agentOwned"]);
  agentCache = { tabId: st.agentTabId ?? null, groupId: st.agentGroupId ?? null, owned: st.agentOwned === true };
  return agentCache;
}

async function saveAgent(patch) {
  const cur = await loadAgent();
  agentCache = { ...cur, ...patch };
  await chrome.storage.session.set({
    agentTabId: agentCache.tabId,
    agentGroupId: agentCache.groupId,
    agentOwned: agentCache.owned,
  });
}

async function getAgentTab() {
  const ag = await loadAgent();
  if (ag.tabId == null) return null;
  try {
    return await chrome.tabs.get(ag.tabId);
  } catch (_) {
    await saveAgent({ tabId: null, owned: false });
    return null;
  }
}

async function addToAgentGroup(tabId) {
  if (!chrome.tabGroups) return;
  const ag = await loadAgent();
  try {
    if (ag.groupId != null) {
      try {
        await chrome.tabGroups.get(ag.groupId);
        await chrome.tabs.group({ tabIds: [tabId], groupId: ag.groupId });
        return;
      } catch (_) { /* grup sudah ditutup: buat baru */ }
    }
    const groupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(groupId, { title: AGENT_GROUP_TITLE, color: "orange", collapsed: false });
    await saveAgent({ groupId });
  } catch (_) { /* tab group opsional, mis. di browser yang tidak mendukung */ }
}

async function adoptAgentTab(tabId, { owned }) {
  await saveAgent({ tabId, owned });
  if (owned) await addToAgentGroup(tabId);
}

async function openAgentTab(url, openerTabId) {
  const tab = await chrome.tabs.create({
    url,
    active: true,
    ...(openerTabId != null ? { openerTabId } : {}),
  });
  await adoptAgentTab(tab.id, { owned: true });
  return tab;
}

chrome.tabs.onCreated.addListener((tab) => {
  const watched = actionTabId ?? agentCache?.tabId;
  if (watched != null && tab.openerTabId === watched) {
    lastOpenedByAgent = tab.id;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (agentCache?.tabId === tabId) saveAgent({ tabId: null, owned: false }).catch(() => {});
});

// Tab untuk aksi baca/klik/ketik: tabId eksplisit > tab kerja agen > tab aktif (hanya kalau
// agen belum punya tab, mis. "klik tombol X di halaman yang sedang kubuka").
async function resolveTargetTab(tabId) {
  if (tabId !== undefined && tabId !== null) {
    const tab = await chrome.tabs.get(Number(tabId));
    const ag = await loadAgent();
    await adoptAgentTab(tab.id, { owned: ag.tabId === tab.id && ag.owned });
    return tab;
  }
  const agentTab = await getAgentTab();
  if (agentTab) return agentTab;
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tabs[0]) return tabs[0];
  const anyActive = await chrome.tabs.query({ active: true });
  if (anyActive[0]) return anyActive[0];
  throw new Error("Tidak ada tab browser yang aktif.");
}

async function focusTab(tab) {
  if (!tab?.id) return;
  try {
    if (!tab.active) await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
  } catch (_) {}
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
    // Kalau tab sudah "complete" (mis. navigasi selesai sebelum listener terpasang), jangan tunggu timeout.
    setTimeout(() => {
      chrome.tabs.get(tabId).then((t) => { if (t?.status === "complete") finish(); }).catch(finish);
    }, 150);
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
    await getAgentTab();
    const tabs = await chrome.tabs.query({});
    return {
      tabs: tabs.map((t) => ({
        id: t.id,
        title: String(t.title || "").slice(0, 120),
        url: t.url || "",
        active: Boolean(t.active),
        ...(agentCache?.tabId === t.id ? { agentTab: true } : {}),
      })),
    };
  }

  if (action === "navigate") {
    const blocked = isUrlBlocked(params.url, cfg.blockedDomains);
    if (blocked) throw new Error(blocked);
    let tab;
    const agentTab = await getAgentTab();
    if (params.tabId !== undefined && params.tabId !== null) {
      // tabId eksplisit: user/agen memang memilih tab itu.
      tab = await chrome.tabs.update(Number(params.tabId), { url: params.url, active: true });
      await adoptAgentTab(tab.id, { owned: agentTab?.id === tab.id && agentCache?.owned === true });
    } else if (!params.newTab && agentTab && agentCache?.owned) {
      // Lanjut di tab kerja agen sendiri, seperti mengetik URL baru di address bar tab yang sama.
      tab = await chrome.tabs.update(agentTab.id, { url: params.url, active: true });
    } else {
      // Tugas baru: buka tab baru, tab yang sedang kamu pakai tidak disentuh.
      tab = await openAgentTab(params.url);
    }
    await focusTab(tab);
    return await readAfterLoad(tab.id, cfg, { openedNewTab: tab.id !== agentTab?.id });
  }

  const tab = await resolveTargetTab(params.tabId);
  const blocked = isUrlBlocked(tab.url, cfg.blockedDomains);
  if (blocked) throw new Error(blocked);

  const mayNavigate = action === "click" || action === "press_key" || (action === "type" && params.pressEnter);
  if (action !== "read_page") await focusTab(tab);
  await ensureContentScript(tab.id);
  lastOpenedByAgent = null;
  actionTabId = tab.id;

  let res;
  try {
    res = await chrome.tabs.sendMessage(tab.id, { type: "COCOA_CMD", action, params });
  } catch (err) {
    // Halaman pindah di tengah aksi (klik link biasa / submit form): port pesan tertutup. Itu bukan gagal.
    if (mayNavigate && /port closed|Receiving end does not exist|back\/forward cache|message channel/i.test(err?.message || "")) {
      return await readAfterLoad(tab.id, cfg, { navigated: true, afterAction: action });
    }
    throw err;
  }
  if (res?.__cocoaError) throw new Error(res.__cocoaError);

  // Link target=_blank: buka sendiri di tab baru (event sintetis kena popup blocker), lalu pindah ke sana.
  if (res?.openInNewTab) {
    const blockedNew = isUrlBlocked(res.openInNewTab, cfg.blockedDomains);
    if (blockedNew) throw new Error(blockedNew);
    const newTab = await openAgentTab(res.openInNewTab, tab.id);
    return await readAfterLoad(newTab.id, cfg, { clicked: res.clicked, openedNewTab: true });
  }

  if (mayNavigate) {
    // Klik bisa membuka tab baru (window.open / target=_blank dari script) atau memulai navigasi.
    await new Promise((r) => setTimeout(r, 500));
    if (lastOpenedByAgent != null) {
      const newId = lastOpenedByAgent;
      lastOpenedByAgent = null;
      await adoptAgentTab(newId, { owned: true });
      const newTab = await chrome.tabs.get(newId);
      await focusTab(newTab);
      return await readAfterLoad(newId, cfg, { ...pickActionInfo(res), openedNewTab: true });
    }
    const now = await chrome.tabs.get(tab.id).catch(() => null);
    if (now && (now.status === "loading" || (now.url && now.url !== tab.url))) {
      return await readAfterLoad(tab.id, cfg, { ...pickActionInfo(res), navigated: true });
    }
  }
  return res;
}

function pickActionInfo(res) {
  const out = {};
  for (const k of ["clicked", "typed", "pressed", "warning"]) if (res?.[k] !== undefined) out[k] = res[k];
  return out;
}

async function readAfterLoad(tabId, cfg, extra = {}) {
  await waitTabComplete(tabId, 15000);
  await new Promise((r) => setTimeout(r, 350));
  const updated = await chrome.tabs.get(tabId);
  const blockedAfter = isUrlBlocked(updated.url, cfg.blockedDomains);
  if (blockedAfter) throw new Error(blockedAfter);
  await ensureContentScript(updated.id);
  const snap = await chrome.tabs.sendMessage(updated.id, {
    type: "COCOA_CMD",
    action: "read_page",
    params: { statusText: "Membaca halaman..." },
  });
  if (snap?.__cocoaError) throw new Error(snap.__cocoaError);
  return { ...extra, tabId: updated.id, ...snap };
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
