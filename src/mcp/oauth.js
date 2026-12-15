// MCP Authorization (OAuth 2.1 + PKCE S256 + Dynamic Client Registration + Auto-Refresh)
// Tanpa SDK eksternal: hanya modul bawaan Node dan fetch.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const DEFAULT_FETCH = (...args) => fetch(...args);

export function createMcpOAuthStore(filePath = null) {
  let data = { servers: {} };
  if (filePath && existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      if (parsed?.servers && typeof parsed.servers === "object") {
        data = { servers: { ...parsed.servers } };
      }
    } catch (_) {}
  }

  function persist() {
    if (!filePath) return;
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    try { chmodSync(filePath, 0o600); } catch (_) {}
  }

  return {
    get: (name) => (data.servers[name] ? { ...data.servers[name] } : null),
    set: (name, patch) => {
      if (!name) return null;
      const next = { ...(data.servers[name] || {}), ...(patch || {}), updatedAt: Date.now() };
      data.servers[name] = next;
      persist();
      return { ...next };
    },
    delete: (name) => {
      if (!name || !(name in data.servers)) return false;
      delete data.servers[name];
      persist();
      return true;
    },
    all: () => ({ ...data.servers }),
  };
}

function parseResourceMetadataUrl(wwwAuthenticate = "") {
  const m = /resource_metadata\s*=\s*["']?([^"'\s,;]+)["']?/i.exec(String(wwwAuthenticate || ""));
  return m ? m[1] : null;
}

export async function discoverOAuthMetadata(mcpUrl, { fetchImpl = DEFAULT_FETCH, wwwAuthenticate = "" } = {}) {
  const origin = new URL(mcpUrl).origin;
  let resource = mcpUrl;
  let authOrigin = origin;

  const resourceMetaUrl = parseResourceMetadataUrl(wwwAuthenticate)
    || `${origin}/.well-known/oauth-protected-resource`;

  try {
    const res = await fetchImpl(resourceMetaUrl, { signal: AbortSignal.timeout(10000) });
    if (res.ok) {
      const pr = await res.json().catch(() => null);
      if (pr?.resource) resource = pr.resource;
      if (Array.isArray(pr?.authorization_servers) && pr.authorization_servers[0]) {
        authOrigin = String(pr.authorization_servers[0]).replace(/\/+$/, "");
      }
    }
  } catch (_) {}

  const candidates = [
    `${authOrigin}/.well-known/oauth-authorization-server`,
    `${authOrigin}/.well-known/openid-configuration`,
  ];

  let authMeta = null;
  for (const metaUrl of candidates) {
    try {
      const res = await fetchImpl(metaUrl, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) continue;
      const json = await res.json().catch(() => null);
      if (json?.authorization_endpoint && json?.token_endpoint) {
        authMeta = json;
        break;
      }
    } catch (_) {}
  }

  if (!authMeta) {
    throw new Error(`Server MCP (${origin}) tidak mengiklankan metadata OAuth 2.1 (authorization_endpoint/token_endpoint tidak ditemukan).`);
  }

  return {
    resource,
    authorizationEndpoint: authMeta.authorization_endpoint,
    tokenEndpoint: authMeta.token_endpoint,
    registrationEndpoint: authMeta.registration_endpoint || null,
    scopesSupported: Array.isArray(authMeta.scopes_supported) ? authMeta.scopes_supported : [],
  };
}

export async function registerOAuthClient(registrationEndpoint, redirectUri, fetchImpl = DEFAULT_FETCH) {
  if (!registrationEndpoint) {
    throw new Error("Server OAuth tidak mendukung Dynamic Client Registration dan client_id belum diisi.");
  }
  const res = await fetchImpl(registrationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: "Cocoa (kokoa-altare)",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.client_id) {
    throw new Error(`Dynamic Client Registration gagal (HTTP ${res.status}): ${data?.error_description || data?.error || "tidak ada client_id"}`);
  }
  return {
    clientId: data.client_id,
    clientSecret: data.client_secret || null,
  };
}

export function generatePkcePair() {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

export async function startMcpOAuth({
  serverName,
  mcpUrl,
  chatId,
  env,
  redirectUri,
  wwwAuthenticate = "",
  clientId: explicitClientId = null,
  clientSecret: explicitClientSecret = null,
  scope = "",
  store = null,
  fetchImpl = DEFAULT_FETCH,
}) {
  if (!env?.CHAT_HISTORY?.put) {
    throw new Error("CHAT_HISTORY KV tidak tersedia untuk menyimpan state OAuth.");
  }
  const metadata = await discoverOAuthMetadata(mcpUrl, { fetchImpl, wwwAuthenticate });
  const existing = store?.get?.(serverName);

  let clientId = explicitClientId || existing?.clientId || null;
  let clientSecret = explicitClientSecret || existing?.clientSecret || null;

  if (!clientId) {
    const reg = await registerOAuthClient(metadata.registrationEndpoint, redirectUri, fetchImpl);
    clientId = reg.clientId;
    clientSecret = reg.clientSecret;
  }

  const { codeVerifier, codeChallenge } = generatePkcePair();
  const state = randomBytes(16).toString("hex");
  const effectiveScope = scope || existing?.scope || "";

  await env.CHAT_HISTORY.put(
    `mcp_oauth_state:${state}`,
    JSON.stringify({
      serverName,
      mcpUrl,
      chatId: String(chatId),
      codeVerifier,
      redirectUri,
      clientId,
      clientSecret,
      authorizationEndpoint: metadata.authorizationEndpoint,
      tokenEndpoint: metadata.tokenEndpoint,
      registrationEndpoint: metadata.registrationEndpoint,
      resource: metadata.resource,
      scope: effectiveScope,
    }),
    { expirationTtl: 600 }
  );

  const authUrlObj = new URL(metadata.authorizationEndpoint);
  authUrlObj.searchParams.set("response_type", "code");
  authUrlObj.searchParams.set("client_id", clientId);
  authUrlObj.searchParams.set("redirect_uri", redirectUri);
  authUrlObj.searchParams.set("code_challenge", codeChallenge);
  authUrlObj.searchParams.set("code_challenge_method", "S256");
  authUrlObj.searchParams.set("state", state);
  if (effectiveScope) authUrlObj.searchParams.set("scope", effectiveScope);
  if (metadata.resource) authUrlObj.searchParams.set("resource", metadata.resource);

  return {
    authUrl: authUrlObj.toString(),
    state,
    redirectUri,
  };
}

export async function completeMcpOAuth({ code, state, env, store, fetchImpl = DEFAULT_FETCH }) {
  if (!code || !state) {
    throw new Error("Parameter code dan state wajib ada.");
  }
  const kvKey = `mcp_oauth_state:${state}`;
  const raw = await env?.CHAT_HISTORY?.get?.(kvKey);
  if (!raw) {
    throw new Error("State OAuth tidak ditemukan atau sudah kedaluwarsa (maks 10 menit).");
  }
  await env.CHAT_HISTORY.delete?.(kvKey).catch(() => {});

  const pending = JSON.parse(raw);
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: String(code),
    redirect_uri: pending.redirectUri,
    client_id: pending.clientId,
    code_verifier: pending.codeVerifier,
  });
  if (pending.clientSecret) form.set("client_secret", pending.clientSecret);
  if (pending.resource) form.set("resource", pending.resource);

  const res = await fetchImpl(pending.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
    signal: AbortSignal.timeout(15000),
  });
  const tokenData = await res.json().catch(() => null);
  if (!res.ok || !tokenData?.access_token) {
    throw new Error(`Penukaran token OAuth gagal (HTTP ${res.status}): ${tokenData?.error_description || tokenData?.error || "tidak ada access_token"}`);
  }

  const expiresIn = Number(tokenData.expires_in);
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? Date.now() + expiresIn * 1000
    : null;

  store?.set?.(pending.serverName, {
    clientId: pending.clientId,
    clientSecret: pending.clientSecret || null,
    authorizationEndpoint: pending.authorizationEndpoint,
    tokenEndpoint: pending.tokenEndpoint,
    registrationEndpoint: pending.registrationEndpoint || null,
    resource: pending.resource || pending.mcpUrl,
    scope: tokenData.scope || pending.scope || "",
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token || null,
    expiresAt,
  });

  return {
    serverName: pending.serverName,
    chatId: pending.chatId,
    expiresAt,
  };
}

const inFlightRefreshes = new Map();

async function refreshMcpTokenOnce(serverName, entry, { store, fetchImpl = DEFAULT_FETCH } = {}) {
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: entry.refreshToken,
    client_id: entry.clientId,
  });
  if (entry.clientSecret) form.set("client_secret", entry.clientSecret);
  if (entry.resource) form.set("resource", entry.resource);

  const res = await fetchImpl(entry.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
    signal: AbortSignal.timeout(15000),
  });
  const tokenData = await res.json().catch(() => null);
  if (!res.ok || !tokenData?.access_token) return null;

  const expiresIn = Number(tokenData.expires_in);
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? Date.now() + expiresIn * 1000
    : null;

  store?.set?.(serverName, {
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token || entry.refreshToken,
    expiresAt,
  });
  return tokenData.access_token;
}

export async function getValidMcpAccessToken(serverName, { store, fetchImpl = DEFAULT_FETCH, forceRefresh = false } = {}) {
  const entry = store?.get?.(serverName);
  if (!entry) return null;

  const isFresh = entry.accessToken && (!entry.expiresAt || Date.now() < entry.expiresAt - 60_000);
  if (!forceRefresh && isFresh) return entry.accessToken;

  if (!entry.refreshToken || !entry.tokenEndpoint || !entry.clientId) {
    return null;
  }

  const refreshKey = `${serverName}:${entry.tokenEndpoint}`;
  const existingRefresh = inFlightRefreshes.get(refreshKey);
  if (existingRefresh) {
    return await existingRefresh;
  }

  const promise = refreshMcpTokenOnce(serverName, entry, { store, fetchImpl })
    .catch(() => null)
    .finally(() => {
      inFlightRefreshes.delete(refreshKey);
    });
  inFlightRefreshes.set(refreshKey, promise);
  return await promise;
}

export function parseOAuthCallbackInput(input) {
  const trimmed = String(input || "").trim();
  if (!trimmed) return null;
  try {
    const url = /^https?:\/\//i.test(trimmed)
      ? new URL(trimmed)
      : new URL(`https://local.invalid/?${trimmed.replace(/^\?/, "")}`);
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || !state) return null;
    return { code, state };
  } catch (_) {
    return null;
  }
}

export function getMcpOAuthRedirectUri(env) {
  const origin = String(env?.WORKER_URL || "https://cocoa.insm.web.id").replace(/\/+$/, "");
  return `${origin}/api/mcp-oauth/callback`;
}

export async function beginMcpOAuthPrompt({
  serverName,
  mcpUrl,
  chatId,
  env,
  wwwAuthenticate = "",
  store = null,
  sendMessage = null,
  fetchImpl = DEFAULT_FETCH,
}) {
  const esc = (s) => String(s ?? "").replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
  const redirectUri = getMcpOAuthRedirectUri(env);
  const started = await startMcpOAuth({
    serverName,
    mcpUrl,
    chatId,
    env,
    redirectUri,
    wwwAuthenticate,
    store,
    fetchImpl,
  });
  if (env?.TELEGRAM_BOT_TOKEN && typeof sendMessage === "function") {
    await sendMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `🔐 MCP <b>${esc(serverName)}</b> butuh login OAuth.\n\nklik tombol di bawah untuk mengizinkan akses! <i>(bila halaman callback gagal dibuka karena DNS, salin URL redirect-nya dan kirim /mcp callback &lt;url&gt;)</i>`,
      { inline_keyboard: [[{ text: `🔗 Login & Hubungkan ${serverName}`, url: started.authUrl }]] },
    );
  }
  return started;
}
