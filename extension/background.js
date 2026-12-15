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
  attachedTabs.delete(tabId);
  cdpAxMap.delete(tabId);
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

async function ensureContentScript(tabId, allFrames = false) {
  if (!allFrames) {
    try {
      const pong = await chrome.tabs.sendMessage(tabId, { type: "COCOA_PING" }, { frameId: 0 });
      if (pong?.ok) return [{ frameId: 0 }];
    } catch (_) {}
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"],
    });
    return [{ frameId: 0 }];
  }

  let frames = [];
  try {
    frames = await chrome.scripting.getFrames({ tabId });
  } catch (_) {}
  const httpFrames = (frames || []).filter((f) => f.frameId === 0 || /^https?:/i.test(f.url || ""));
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["content.js"],
    });
  } catch (_) {
    await ensureContentScript(tabId, false);
    return [{ frameId: 0 }];
  }
  return httpFrames.length > 0 ? httpFrames : [{ frameId: 0 }];
}

// ---- Chrome DevTools Protocol (chrome.debugger) ----
// Dipakai untuk: (1) Accessibility Tree lintas closed Shadow DOM & iframe,
// (2) input berstatus isTrusted: true (klik, ketik, Enter, scroll wheel), dan (3) screenshot CDP.
const attachedTabs = new Set();
const cdpAxMap = new Map();
let debuggerIdleTimer = null;

function clearDebuggerIdleTimer() {
  if (debuggerIdleTimer) {
    clearTimeout(debuggerIdleTimer);
    debuggerIdleTimer = null;
  }
}

function scheduleDebuggerIdleDetach(delayMs = 25000, { clearOverlay = false } = {}) {
  clearDebuggerIdleTimer();
  debuggerIdleTimer = setTimeout(() => {
    debuggerIdleTimer = null;
    if (clearOverlay) {
      clearAllOverlays().catch(() => {});
    } else {
      detachAllDebuggers().catch(() => {});
    }
  }, delayMs);
}

if (chrome.debugger?.onDetach) {
  chrome.debugger.onDetach.addListener((source) => {
    if (source?.tabId != null) {
      attachedTabs.delete(source.tabId);
      cdpAxMap.delete(source.tabId);
    }
  });
}

async function ensureDebugger(tabId) {
  clearDebuggerIdleTimer();
  if (!chrome.debugger?.attach) return false;
  if (attachedTabs.has(tabId)) return true;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    attachedTabs.add(tabId);
    await cdpSend(tabId, "DOM.enable").catch(() => {});
    await cdpSend(tabId, "Accessibility.enable").catch(() => {});
    await cdpSend(tabId, "Page.enable").catch(() => {});
    return true;
  } catch (_) {
    return false;
  }
}

async function cdpSend(tabId, method, params = {}) {
  return await chrome.debugger.sendCommand({ tabId }, method, params);
}

async function detachAllDebuggers() {
  clearDebuggerIdleTimer();
  if (!chrome.debugger?.detach) return;
  for (const tabId of [...attachedTabs]) {
    attachedTabs.delete(tabId);
    cdpAxMap.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }
}

const AX_INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "combobox",
  "listitem", "option", "row", "tab", "menuitem", "checkbox", "switch",
]);

function flattenFrameTreeIds(frameTree, out = []) {
  if (!frameTree?.frame?.id) return out;
  out.push({ id: frameTree.frame.id, url: frameTree.frame.url || "" });
  for (const child of frameTree.childFrames || []) {
    flattenFrameTreeIds(child, out);
  }
  return out;
}

async function readCdpAccessibility(tabId, existingLabelsSet) {
  const attached = await ensureDebugger(tabId);
  if (!attached) return { elements: [], textChunks: [] };

  const axMap = new Map();
  cdpAxMap.set(tabId, axMap);
  const elements = [];
  const textChunks = [];
  const seenText = new Set();

  let frameIds = [undefined];
  try {
    const ft = await cdpSend(tabId, "Page.getFrameTree");
    const flat = flattenFrameTreeIds(ft?.frameTree);
    if (flat.length > 0) frameIds = flat.map((f) => f.id);
  } catch (_) {}

  let axIdx = 0;
  for (const fid of frameIds) {
    try {
      const tree = await cdpSend(tabId, "Accessibility.getFullAXTree", fid ? { frameId: fid } : {});
      for (const node of tree?.nodes || []) {
        if (node?.ignored) continue;
        const role = String(node?.role?.value || "").toLowerCase();
        const name = String(node?.name?.value || "").replace(/\s+/g, " ").trim();
        if (!name) continue;

        if (["statictext", "inlinetextbox", "heading", "paragraph", "cell"].includes(role) || AX_INTERACTIVE_ROLES.has(role)) {
          if (name.length >= 2 && !seenText.has(name) && textChunks.join(" ").length < 7000) {
            seenText.add(name);
            textChunks.push(name);
          }
        }

        if (AX_INTERACTIVE_ROLES.has(role) && node.backendDOMNodeId && elements.length < 80) {
          const normKey = `${role}:${name.slice(0, 50).toLowerCase()}`;
          if (existingLabelsSet.has(name.slice(0, 50).toLowerCase()) || existingLabelsSet.has(normKey)) continue;
          existingLabelsSet.add(normKey);
          axIdx++;
          const ref = `ax${axIdx}`;
          axMap.set(ref, { backendDOMNodeId: node.backendDOMNodeId, role, label: name.slice(0, 80) });
          elements.push({ ref, tag: `ax[${role}]`, label: name.slice(0, 80) });
        }
      }
    } catch (_) {}
  }

  return { elements, textChunks };
}

async function resolveAxPoint(tabId, ref) {
  const entry = cdpAxMap.get(tabId)?.get(ref);
  if (!entry?.backendDOMNodeId) {
    throw new Error(`Elemen "${ref}" tidak ditemukan. Panggil browserReadPage terlebih dahulu.`);
  }
  const attached = await ensureDebugger(tabId);
  if (!attached) throw new Error(`Debugger tidak terpasang untuk "${ref}".`);
  await cdpSend(tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: entry.backendDOMNodeId }).catch(() => {});
  const box = await cdpSend(tabId, "DOM.getBoxModel", { backendNodeId: entry.backendDOMNodeId });
  const quad = box?.model?.border || box?.model?.content;
  if (!Array.isArray(quad) || quad.length < 8) {
    throw new Error(`Elemen "${ref}" tidak memiliki posisi layar yang terlihat.`);
  }
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  const width = Math.max(4, Math.max(...xs) - left);
  const height = Math.max(4, Math.max(...ys) - top);
  return {
    x: Math.round(left + width / 2),
    y: Math.round(top + height / 2),
    rect: { left, top, width, height },
    label: entry.label,
    isContentEditable: entry.role === "textbox" || entry.role === "searchbox",
  };
}

function parseRefTarget(ref) {
  const clean = String(ref || "").trim();
  const fMatch = /^f(\d+)_(e\d+)$/i.exec(clean);
  if (fMatch) return { kind: "subframe", frameId: Number(fMatch[1]), localRef: fMatch[2] };
  if (/^ax\d+$/i.test(clean)) return { kind: "ax", ref: clean.toLowerCase() };
  return { kind: "top", frameId: 0, localRef: clean };
}

async function cdpClickAt(tabId, x, y) {
  await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
  await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
}

const KEY_CODE_MAP = {
  Enter: { keyCode: 13, code: "Enter", text: "\r" },
  Tab: { keyCode: 9, code: "Tab" },
  Escape: { keyCode: 27, code: "Escape" },
  Backspace: { keyCode: 8, code: "Backspace" },
  ArrowDown: { keyCode: 40, code: "ArrowDown" },
  ArrowUp: { keyCode: 38, code: "ArrowUp" },
  ArrowLeft: { keyCode: 37, code: "ArrowLeft" },
  ArrowRight: { keyCode: 39, code: "ArrowRight" },
};

async function cdpPressKey(tabId, key) {
  const info = KEY_CODE_MAP[key] || { keyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0, code: key };
  await cdpSend(tabId, "Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key,
    code: info.code,
    windowsVirtualKeyCode: info.keyCode,
    nativeVirtualKeyCode: info.keyCode,
  });
  if (info.text) {
    await cdpSend(tabId, "Input.dispatchKeyEvent", {
      type: "char",
      key,
      code: info.code,
      text: info.text,
      unmodifiedText: info.text,
      windowsVirtualKeyCode: info.keyCode,
    });
  }
  await cdpSend(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key,
    code: info.code,
    windowsVirtualKeyCode: info.keyCode,
    nativeVirtualKeyCode: info.keyCode,
  });
}

async function readTabFull(tabId, statusText = "Membaca elemen halaman...") {
  const frames = await ensureContentScript(tabId, true);
  const frameIds = [...new Set([0, ...frames.map((f) => f.frameId)])];

  const frameSnaps = await Promise.all(frameIds.map(async (fid) => {
    try {
      const snap = await chrome.tabs.sendMessage(tabId, {
        type: "COCOA_CMD",
        action: "read_page",
        params: { statusText },
      }, { frameId: fid });
      if (!snap || snap.__cocoaError) return null;
      return { fid, snap };
    } catch (_) {
      return null;
    }
  }));

  const valid = frameSnaps.filter(Boolean);
  const topSnap = valid.find((v) => v.fid === 0)?.snap || valid[0]?.snap || {
    url: "", title: "", captchaDetected: false, elements: [], text: "",
  };

  const mergedElements = [...(topSnap.elements || [])];
  const seenLabels = new Set(mergedElements.map((e) => String(e.label || "").slice(0, 50).toLowerCase()).filter(Boolean));
  const textSections = [];
  if (topSnap.text) textSections.push(topSnap.text);
  let captchaDetected = Boolean(topSnap.captchaDetected);

  for (const item of valid) {
    if (item.fid === 0) continue;
    const s = item.snap;
    if (s.captchaDetected) captchaDetected = true;
    for (const el of s.elements || []) {
      if (mergedElements.length >= 180) break;
      mergedElements.push({ ...el, ref: `f${item.fid}_${el.ref}` });
      if (el.label) seenLabels.add(String(el.label).slice(0, 50).toLowerCase());
    }
    if (s.text && s.text.length > 20) {
      textSections.push(`[Frame: ${String(s.url || "").slice(0, 100)}]\n${s.text}`);
    }
  }

  // Lengkapi dengan CDP Accessibility Tree (menembus closed Shadow DOM & komponen SPA tersembunyi).
  const axRes = await readCdpAccessibility(tabId, seenLabels).catch(() => ({ elements: [], textChunks: [] }));
  for (const el of axRes.elements) {
    if (mergedElements.length >= 220) break;
    mergedElements.push(el);
  }
  const combinedDomText = textSections.join("\n\n");
  const missingAxText = axRes.textChunks.filter((t) => !combinedDomText.includes(t));
  if (missingAxText.length > 0 && (combinedDomText.length < 1500 || missingAxText.join(" ").length > 120)) {
    textSections.push(`[Accessibility Tree]\n${missingAxText.join("\n")}`);
  }

  return {
    url: topSnap.url || "",
    title: topSnap.title || "",
    tabId,
    captchaDetected,
    interactiveCount: mergedElements.length,
    elements: mergedElements,
    text: textSections.join("\n\n").slice(0, 9000),
  };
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
  await detachAllDebuggers().catch(() => {});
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

  if (action === "read_page") {
    return await readTabFull(tab.id, params.statusText || "Membaca elemen halaman...");
  }

  if (action === "screenshot") {
    await focusTab(tab);
    await ensureContentScript(tab.id, false);
    const vp = await chrome.tabs.sendMessage(tab.id, { type: "COCOA_CMD", action: "get_viewport", params: {} }).catch(() => ({}));
    let base64Data = null;
    if (await ensureDebugger(tab.id)) {
      const shot = await cdpSend(tab.id, "Page.captureScreenshot", { format: "jpeg", quality: 70 }).catch(() => null);
      if (shot?.data) base64Data = shot.data;
    }
    if (!base64Data) {
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 70 });
      base64Data = String(dataUrl || "").replace(/^data:image\/\w+;base64,/, "");
    }
    if (!base64Data) throw new Error("Gagal mengambil tangkapan layar tab.");
    return {
      url: vp?.url || tab.url || "",
      title: vp?.title || tab.title || "",
      tabId: tab.id,
      width: vp?.width || 1280,
      height: vp?.height || 720,
      __inlineImage: { mimeType: "image/jpeg", data: base64Data },
    };
  }

  const mayNavigate = action === "click" || action === "press_key" || (action === "type" && params.pressEnter);
  await focusTab(tab);
  await ensureContentScript(tab.id, false);
  lastOpenedByAgent = null;
  actionTabId = tab.id;

  let res = null;
  const parsedTarget = params.ref ? parseRefTarget(params.ref) : null;
  const debuggerReady = await ensureDebugger(tab.id);

  // Jalur utama: CDP input (isTrusted: true) untuk top-frame ref, AXTree ref, koordinat (x,y), & mouseWheel scroll.
  if (action === "click" && debuggerReady && parsedTarget?.kind !== "subframe") {
    let pt;
    if (params.x !== undefined && params.y !== undefined && !params.ref) {
      pt = { x: Number(params.x), y: Number(params.y), label: params.description || `(${params.x},${params.y})`, rect: null };
    } else if (parsedTarget?.kind === "ax") {
      pt = await resolveAxPoint(tab.id, parsedTarget.ref);
    } else {
      pt = await chrome.tabs.sendMessage(tab.id, {
        type: "COCOA_CMD", action: "resolve_ref", params: { ref: parsedTarget.localRef },
      }, { frameId: 0 });
      if (pt?.__cocoaError) throw new Error(pt.__cocoaError);
    }

    if (pt.openInNewTab) {
      await chrome.tabs.sendMessage(tab.id, {
        type: "COCOA_CMD",
        action: "visual_glide",
        params: { x: pt.x, y: pt.y, rect: pt.rect, ripple: true, statusText: `Membuka link: ${pt.label}`, doneText: "Membuka tab baru" },
      }, { frameId: 0 }).catch(() => {});
      const blockedNew = isUrlBlocked(pt.openInNewTab, cfg.blockedDomains);
      if (blockedNew) throw new Error(blockedNew);
      const newTab = await openAgentTab(pt.openInNewTab, tab.id);
      return await readAfterLoad(newTab.id, cfg, { clicked: params.ref, openedNewTab: true });
    }

    await chrome.tabs.sendMessage(tab.id, {
      type: "COCOA_CMD",
      action: "visual_glide",
      params: { x: pt.x, y: pt.y, rect: pt.rect, ripple: true, statusText: `Mengklik: ${params.description || pt.label}`, doneText: "Klik selesai" },
    }, { frameId: 0 }).catch(() => {});
    await cdpClickAt(tab.id, pt.x, pt.y);
    res = { clicked: params.ref || `${pt.x},${pt.y}` };
  } else if (action === "type" && debuggerReady && parsedTarget?.kind !== "subframe") {
    const pt = parsedTarget?.kind === "ax"
      ? await resolveAxPoint(tab.id, parsedTarget.ref)
      : await chrome.tabs.sendMessage(tab.id, {
          type: "COCOA_CMD", action: "resolve_ref", params: { ref: parsedTarget.localRef },
        }, { frameId: 0 });
    if (pt?.__cocoaError) throw new Error(pt.__cocoaError);

    const text = String(params.text ?? "");
    await chrome.tabs.sendMessage(tab.id, {
      type: "COCOA_CMD",
      action: "visual_glide",
      params: { x: pt.x, y: pt.y, rect: pt.rect, ripple: true, keepBusy: true, statusText: `Mengetik ke ${params.ref}...` },
    }, { frameId: 0 }).catch(() => {});
    await cdpClickAt(tab.id, pt.x, pt.y);
    await new Promise((r) => setTimeout(r, 80));
    if (params.clear !== false) {
      // Ctrl+A / Meta+A + Backspace aman di semua input & contenteditable (Lexical/DraftJS)
      await cdpSend(tab.id, "Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: 2, windowsVirtualKeyCode: 65, code: "KeyA", key: "a" });
      await cdpSend(tab.id, "Input.dispatchKeyEvent", { type: "keyUp", modifiers: 2, windowsVirtualKeyCode: 65, code: "KeyA", key: "a" });
      await cdpPressKey(tab.id, "Backspace");
    }
    if (text) {
      await cdpSend(tab.id, "Input.insertText", { text });
    }
    if (params.pressEnter) {
      await new Promise((r) => setTimeout(r, 80));
      await cdpPressKey(tab.id, "Enter");
    }
    await new Promise((r) => setTimeout(r, 420));
    await chrome.tabs.sendMessage(tab.id, {
      type: "COCOA_CMD", action: "visual_done", params: { statusText: "Ketik selesai" },
    }, { frameId: 0 }).catch(() => {});

    let inputAfter = "";
    if (parsedTarget?.kind === "top") {
      const afterRes = await chrome.tabs.sendMessage(tab.id, {
        type: "COCOA_CMD", action: "get_input_after", params: { ref: parsedTarget.localRef },
      }, { frameId: 0 }).catch(() => null);
      inputAfter = afterRes?.inputAfter ?? "";
    }
    res = { typed: params.ref, length: text.length, inputAfter };
  } else if (action === "scroll" && debuggerReady && !["top", "bottom"].includes(String(params.direction || "").toLowerCase())) {
    const vp = await chrome.tabs.sendMessage(tab.id, { type: "COCOA_CMD", action: "get_viewport", params: {} }, { frameId: 0 }).catch(() => ({ width: 1200, height: 800 }));
    const sx = params.x !== undefined ? Number(params.x) : Math.round((vp?.width || 1200) / 2);
    const sy = params.y !== undefined ? Number(params.y) : Math.round((vp?.height || 800) / 2);
    const dir = String(params.direction || "down").toLowerCase();
    const dy = dir === "up" ? -Math.abs(Number(params.amount) || 500) : Math.abs(Number(params.amount) || 500);
    await cdpSend(tab.id, "Input.dispatchMouseEvent", { type: "mouseWheel", x: sx, y: sy, deltaX: 0, deltaY: dy });
    await new Promise((r) => setTimeout(r, 380));
    res = { scrolled: dir, x: sx, y: sy };
  } else if (action === "press_key" && debuggerReady) {
    await cdpPressKey(tab.id, String(params.key || "Enter"));
    await new Promise((r) => setTimeout(r, 350));
    res = { pressed: String(params.key || "Enter") };
  } else {
    // Fallback content.js (juga dipakai untuk elemen di dalam sub-iframe f<fid>_e<N>).
    const targetFrameId = parsedTarget?.kind === "subframe" ? parsedTarget.frameId : 0;
    const localParams = parsedTarget?.kind === "subframe"
      ? { ...params, ref: parsedTarget.localRef }
      : params;
    await ensureContentScript(tab.id, targetFrameId !== 0);
    try {
      res = await chrome.tabs.sendMessage(tab.id, { type: "COCOA_CMD", action, params: localParams }, { frameId: targetFrameId });
    } catch (err) {
      // Halaman pindah di tengah aksi (klik link biasa / submit form): port pesan tertutup. Itu bukan gagal.
      if (mayNavigate && /port closed|Receiving end does not exist|back\/forward cache|message channel/i.test(err?.message || "")) {
        return await readAfterLoad(tab.id, cfg, { navigated: true, afterAction: action });
      }
      throw err;
    }
    if (res?.__cocoaError) throw new Error(res.__cocoaError);
  }

  // Link target=_blank dari jalur content.js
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

  const snap = await readTabFull(tab.id);
  return { ...snap, ...pickActionInfo(res), ...(res?.inputAfter !== undefined ? { inputAfter: res.inputAfter } : {}), ...(res?.warning ? { warning: res.warning } : {}) };
}

function pickActionInfo(res) {
  const out = {};
  for (const k of ["clicked", "typed", "pressed", "warning"]) if (res?.[k] !== undefined) out[k] = res[k];
  return out;
}

async function readAfterLoad(tabId, cfg, extra = {}) {
  await waitTabComplete(tabId, 15000);
  await new Promise((r) => setTimeout(r, 450));
  const updated = await chrome.tabs.get(tabId);
  const blockedAfter = isUrlBlocked(updated.url, cfg.blockedDomains);
  if (blockedAfter) throw new Error(blockedAfter);
  let snap = await readTabFull(updated.id, "Membaca halaman...");
  // Tunggu sebentar jika SPA (seperti X Chat / React) baru render kerangka awal.
  if ((snap.elements?.length || 0) <= 18 && String(snap.text || "").length < 300) {
    await new Promise((r) => setTimeout(r, 1200));
    snap = await readTabFull(updated.id, "Membaca halaman...");
  }
  return { ...extra, ...snap };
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
  clearDebuggerIdleTimer();
  try {
    const result = await executeCommand(action, params || {}, cfg);
    await postJson(`${cfg.serverUrl}/api/browser/result`, cfg.token, { id, ok: true, result });
  } catch (err) {
    await postJson(`${cfg.serverUrl}/api/browser/result`, cfg.token, {
      id,
      ok: false,
      error: err?.message || String(err),
    }).catch(() => {});
  } finally {
    if (attachedTabs.size > 0) {
      scheduleDebuggerIdleDetach(25000, { clearOverlay: false });
    }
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
              } else if (eventName === "session_end") {
                scheduleDebuggerIdleDetach(1500, { clearOverlay: true });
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
