// Manajer MCP ringan: membaca mcp.json, mendaftarkan tool dinamis ke registry,
// menamai ulang menjadi mcp__<server>__<tool>, dan merutekan tools/call secara aman.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createHttpMcpClient, createStdioMcpClient } from "./client.js";
import { registerMcpTools } from "../agent/registry.js";
import { createMcpOAuthStore, getValidMcpAccessToken } from "./oauth.js";

let activeManager = null;

export function getActiveMcpManager() {
  return activeManager;
}

export function setActiveMcpManager(manager) {
  activeManager = manager || null;
}

export function expandEnvTemplate(value, env = process.env) {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Z0-9_]+)\}/gi, (_, key) => String(env?.[key] ?? ""));
  }
  if (Array.isArray(value)) return value.map((item) => expandEnvTemplate(item, env));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = expandEnvTemplate(v, env);
    }
    return out;
  }
  return value;
}

export function loadMcpConfig(configPath, env = process.env) {
  if (!configPath || !existsSync(configPath)) return { servers: {} };
  const raw = JSON.parse(readFileSync(configPath, "utf8"));
  const servers = raw?.servers && typeof raw.servers === "object" ? expandEnvTemplate(raw.servers, env) : {};
  return { servers };
}

export function validateMcpServerName(name) {
  const s = String(name || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(s)) {
    throw new Error(`Nama server MCP "${name}" tidak valid (pakai huruf kecil, angka, '-', '_' maks 32 karakter).`);
  }
  return s;
}

export function validateMcpServerConfig(cfg = {}) {
  if (!cfg || typeof cfg !== "object") throw new Error("Konfigurasi MCP harus berupa objek.");
  const hasUrl = Boolean(cfg.url);
  const hasCmd = Boolean(cfg.command);
  if (!hasUrl && !hasCmd) {
    throw new Error("Server MCP wajib memiliki 'url' (HTTP/SSE) atau 'command' (Stdio).");
  }
  if (hasUrl) {
    let parsed;
    try { parsed = new URL(String(cfg.url)); } catch (_) {
      throw new Error(`URL MCP tidak valid: ${cfg.url}`);
    }
    const isHttps = parsed.protocol === "https:";
    const isLoopbackHttp = parsed.protocol === "http:" && ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname.toLowerCase());
    if (!isHttps && !isLoopbackHttp) {
      throw new Error("URL MCP wajib https:// (atau http://127.0.0.1 / localhost untuk server lokal).");
    }
  }
  if (hasCmd) {
    const cmd = String(cfg.command).trim();
    if (!cmd || /[;&|`$<>!\r\n\0]/.test(cmd)) {
      throw new Error("Command Stdio MCP mengandung karakter tidak diizinkan.");
    }
    if (cfg.args !== undefined && (!Array.isArray(cfg.args) || cfg.args.some((a) => typeof a !== "string" || /\0/.test(a)))) {
      throw new Error("Argumen Stdio MCP harus berupa array string yang valid.");
    }
  }
  return true;
}

function readRawMcpFile(configPath) {
  if (!configPath || !existsSync(configPath)) return { servers: {} };
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    return { ...(raw || {}), servers: raw?.servers && typeof raw.servers === "object" ? { ...raw.servers } : {} };
  } catch (_) {
    return { servers: {} };
  }
}

function writeRawMcpFile(configPath, data) {
  if (!configPath) throw new Error("MCP_CONFIG_PATH tidak tersedia.");
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(configPath, 0o600); } catch (_) {}
}

export function upsertMcpServerConfig(configPath, name, cfg) {
  const cleanName = validateMcpServerName(name);
  validateMcpServerConfig(cfg);
  const data = readRawMcpFile(configPath);
  const entry = {};
  if (cfg.url) entry.url = String(cfg.url).trim();
  if (cfg.command) entry.command = String(cfg.command).trim();
  if (Array.isArray(cfg.args) && cfg.args.length > 0) entry.args = cfg.args;
  if (cfg.headers && typeof cfg.headers === "object" && Object.keys(cfg.headers).length > 0) entry.headers = cfg.headers;
  if (cfg.env && typeof cfg.env === "object" && Object.keys(cfg.env).length > 0) entry.env = cfg.env;
  if (cfg.cwd) entry.cwd = String(cfg.cwd);
  if (cfg.readOnly !== undefined) entry.readOnly = Boolean(cfg.readOnly);
  if (cfg.timeoutMs) entry.timeoutMs = Number(cfg.timeoutMs);
  if (cfg.oauth && typeof cfg.oauth === "object") entry.oauth = cfg.oauth;
  data.servers[cleanName] = entry;
  writeRawMcpFile(configPath, data);
  return cleanName;
}

export function removeMcpServerConfig(configPath, name) {
  const cleanName = validateMcpServerName(name);
  const data = readRawMcpFile(configPath);
  if (!(cleanName in data.servers)) return false;
  delete data.servers[cleanName];
  writeRawMcpFile(configPath, data);
  return true;
}

const safeId = (s) => String(s || "").replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+|_+$/g, "") || "tool";

function extractMcpContent(res) {
  if (res == null) return { ok: true };
  if (res.structuredContent !== undefined) return res.structuredContent;
  if (Array.isArray(res.content)) {
    const texts = res.content
      .map((part) => {
        if (part?.type === "text" && typeof part.text === "string") return part.text;
        return JSON.stringify(part);
      })
      .filter(Boolean);
    if (texts.length === 1) {
      try { return JSON.parse(texts[0]); } catch (_) { return texts[0]; }
    }
    if (texts.length > 1) return texts.join("\n\n");
  }
  return res;
}

export function createMcpManager({
  configPath,
  oauthStorePath,
  oauthStore,
  env = process.env,
  log = console,
  fetchImpl,
} = {}) {
  const clients = new Map();
  const toolRoutes = new Map();
  const store = oauthStore || createMcpOAuthStore(
    oauthStorePath !== undefined ? oauthStorePath : (env?.MCP_OAUTH_STORE_PATH || "/var/lib/kokoa-altare/mcp-oauth.json")
  );
  let serverConfigs = {};
  let serverStatuses = [];

  async function connectServer(serverName, cfg) {
    if (cfg?.disabled) {
      return { name: serverName, transport: cfg.transport || "http", connected: false, toolCount: 0, readOnly: Boolean(cfg.readOnly), needsAuth: false, error: "dinonaktifkan" };
    }
    const timeoutMs = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 30000;
    const transport = cfg.transport || (cfg.url ? "http" : "stdio");
    const client = transport === "http"
      ? createHttpMcpClient({
          name: serverName,
          url: cfg.url,
          headers: cfg.headers || {},
          getAuthToken: (opts) => getValidMcpAccessToken(serverName, { store, fetchImpl, forceRefresh: Boolean(opts?.forceRefresh) }),
          timeoutMs,
          fetchImpl,
        })
      : createStdioMcpClient({ name: serverName, command: cfg.command, args: cfg.args || [], env: cfg.env || {}, cwd: cfg.cwd, timeoutMs });

    try {
      await client.initialize();
      const tools = await client.listTools();
      clients.set(serverName, client);
      const registered = [];
      for (const t of tools) {
        const nsName = `mcp__${safeId(serverName)}__${safeId(t.name)}`;
        const isReadOnly = Boolean(cfg.readOnly || t.annotations?.readOnlyHint === true);
        const route = {
          name: nsName,
          serverName,
          toolName: t.name,
          description: `[MCP:${serverName}] ${t.description || t.name}`,
          parameters: t.inputSchema || { type: "object", properties: {} },
          isReadOnly,
          client,
        };
        toolRoutes.set(nsName, route);
        registered.push(route);
      }
      return {
        name: serverName,
        transport,
        url: cfg.url || null,
        connected: true,
        toolCount: registered.length,
        readOnly: Boolean(cfg.readOnly),
        needsAuth: false,
        error: null,
        registered,
      };
    } catch (err) {
      await client.close().catch(() => {});
      const needsAuth = err?.status === 401;
      log.warn?.(`[MCP] gagal hubung "${serverName}": ${err?.message || err}`);
      return {
        name: serverName,
        transport,
        url: cfg.url || null,
        connected: false,
        toolCount: 0,
        readOnly: Boolean(cfg.readOnly),
        needsAuth,
        wwwAuthenticate: needsAuth ? (err.wwwAuthenticate || "") : "",
        error: needsAuth ? `perlu login OAuth (/mcp auth ${serverName})` : (err?.message || String(err)),
        registered: [],
      };
    }
  }

  async function closeAll() {
    toolRoutes.clear();
    const list = [...clients.values()];
    clients.clear();
    await Promise.allSettled(list.map((c) => c.close()));
  }

  async function init() {
    await closeAll();
    let cfg;
    try {
      cfg = loadMcpConfig(configPath, env);
    } catch (err) {
      log.error?.(`[MCP] gagal baca config ${configPath}: ${err?.message || err}`);
      serverConfigs = {};
      serverStatuses = [{ name: "config", transport: "-", connected: false, toolCount: 0, readOnly: false, needsAuth: false, error: err?.message || String(err) }];
      registerMcpTools([]);
      return serverStatuses;
    }

    serverConfigs = cfg.servers || {};
    const entries = Object.entries(serverConfigs);
    if (entries.length === 0) {
      serverStatuses = [];
      registerMcpTools([]);
      return [];
    }

    const outcomes = await Promise.all(entries.map(([name, scfg]) => connectServer(name, scfg)));
    const allRegistered = outcomes.flatMap((o) => o.registered || []);
    registerMcpTools(allRegistered);
    serverStatuses = outcomes.map(({ registered, ...rest }) => rest);
    return serverStatuses;
  }

  return {
    init,
    reload: init,
    close: closeAll,
    status: () => serverStatuses,
    getToolCount: () => toolRoutes.size,
    getConfigPath: () => configPath,
    getOAuthStore: () => store,
    getServerConfig: (name) => {
      const target = String(name || "").trim().toLowerCase();
      return serverConfigs[target] ? { ...serverConfigs[target] } : null;
    },
    async addServer(name, cfg) {
      const cleanName = upsertMcpServerConfig(configPath, name, cfg);
      const statuses = await init();
      return { name: cleanName, statuses, status: statuses.find((s) => s.name === cleanName) || null };
    },
    async removeServer(name) {
      const cleanName = validateMcpServerName(name);
      const removed = removeMcpServerConfig(configPath, cleanName);
      store?.delete?.(cleanName);
      const statuses = await init();
      return { name: cleanName, removed, statuses };
    },
    async callTool(namespacedName, args = {}) {
      const route = toolRoutes.get(namespacedName);
      if (!route) {
        throw new Error(`Tool MCP "${namespacedName}" tidak tersedia atau server-nya sedang offline.`);
      }
      const res = await route.client.callTool(route.toolName, args || {});
      const content = extractMcpContent(res);
      if (res?.isError) {
        const msg = typeof content === "string" ? content : JSON.stringify(content);
        throw new Error(`MCP tool "${route.toolName}" gagal: ${msg.slice(0, 400)}`);
      }
      return content;
    },
  };
}
