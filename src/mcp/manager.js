// Manajer MCP ringan: membaca mcp.json, mendaftarkan tool dinamis ke registry,
// menamai ulang menjadi mcp__<server>__<tool>, dan merutekan tools/call secara aman.
import { existsSync, readFileSync } from "node:fs";
import { createHttpMcpClient, createStdioMcpClient } from "./client.js";
import { registerMcpTools } from "../agent/registry.js";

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
  env = process.env,
  log = console,
  fetchImpl,
} = {}) {
  const clients = new Map();
  const toolRoutes = new Map();
  let serverStatuses = [];

  async function connectServer(serverName, cfg) {
    if (cfg?.disabled) {
      return { name: serverName, transport: cfg.transport || "http", connected: false, toolCount: 0, readOnly: Boolean(cfg.readOnly), error: "dinonaktifkan" };
    }
    const timeoutMs = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 30000;
    const transport = cfg.transport || (cfg.url ? "http" : "stdio");
    const client = transport === "http"
      ? createHttpMcpClient({ name: serverName, url: cfg.url, headers: cfg.headers || {}, timeoutMs, fetchImpl })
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
        connected: true,
        toolCount: registered.length,
        readOnly: Boolean(cfg.readOnly),
        error: null,
        registered,
      };
    } catch (err) {
      await client.close().catch(() => {});
      log.warn?.(`[MCP] gagal hubung "${serverName}": ${err?.message || err}`);
      return {
        name: serverName,
        transport,
        connected: false,
        toolCount: 0,
        readOnly: Boolean(cfg.readOnly),
        error: err?.message || String(err),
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
      serverStatuses = [{ name: "config", transport: "-", connected: false, toolCount: 0, readOnly: false, error: err?.message || String(err) }];
      registerMcpTools([]);
      return serverStatuses;
    }

    const entries = Object.entries(cfg.servers || {});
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
