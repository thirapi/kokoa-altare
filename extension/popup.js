const statusBadge = document.getElementById("statusBadge");
const serverUrlEl = document.getElementById("serverUrl");
const tokenEl = document.getElementById("token");
const blockedEl = document.getElementById("blockedDomains");
const errBox = document.getElementById("errBox");
const saveBtn = document.getElementById("saveBtn");
const pauseBtn = document.getElementById("pauseBtn");
const stopBtn = document.getElementById("stopBtn");

function renderStatus(st) {
  const s = st?.state || "disconnected";
  statusBadge.className = `status ${s}`;
  statusBadge.textContent = s === "connected" ? "Terhubung" : s === "connecting" ? "Menghubungkan" : s === "error" ? "Gagal" : "Tidak aktif";
  errBox.textContent = st?.lastError || "";
}

async function refresh() {
  const stored = await chrome.storage.local.get(["serverUrl", "token", "blockedDomains"]);
  serverUrlEl.value = stored.serverUrl || "https://cocoa.insm.web.id";
  tokenEl.value = stored.token || "";
  blockedEl.value = Array.isArray(stored.blockedDomains)
    ? stored.blockedDomains.join("\n")
    : "klikbca.com\nib.bri.co.id\nibank.bni.co.id\nlivin\nbitwarden.com\n1password.com";
  chrome.runtime.sendMessage({ type: "POPUP_STATUS" }, (st) => {
    if (!chrome.runtime.lastError && st) renderStatus(st);
  });
}

saveBtn.addEventListener("click", async () => {
  const serverUrl = serverUrlEl.value.trim().replace(/\/+$/, "") || "https://cocoa.insm.web.id";
  const token = tokenEl.value.trim();
  const blockedDomains = blockedEl.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  await chrome.storage.local.set({ serverUrl, token, blockedDomains, enabled: true });
  chrome.runtime.sendMessage({ type: "POPUP_RECONNECT" }, () => {
    setTimeout(refresh, 500);
  });
});

pauseBtn.addEventListener("click", async () => {
  await chrome.storage.local.set({ enabled: false });
  chrome.runtime.sendMessage({ type: "POPUP_DISCONNECT" }, () => {
    setTimeout(refresh, 300);
  });
});

stopBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "POPUP_STOP" }, () => {
    errBox.textContent = "Aksi dihentikan";
  });
});

refresh();
