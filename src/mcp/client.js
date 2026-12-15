// Klien MCP ringan (JSON-RPC 2.0) untuk transport HTTP/SSE dan Stdio tanpa SDK eksternal.
import { spawn } from "node:child_process";
import { sanitizedChildEnv } from "../utils/sanitized-env.js";

const MCP_PROTOCOL_VERSION = "2024-11-05";

function parseSseMessages(sseText) {
  const messages = [];
  for (const line of String(sseText || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const dataStr = trimmed.slice(5).trim();
    if (!dataStr || dataStr === "[DONE]") continue;
    try {
      messages.push(JSON.parse(dataStr));
    } catch (_) {}
  }
  return messages;
}

export function createHttpMcpClient({
  name = "mcp-http",
  url,
  headers = {},
  getAuthToken = null,
  timeoutMs = 30000,
  fetchImpl = (...args) => fetch(...args),
} = {}) {
  if (!url) throw new Error(`MCP server "${name}" wajib memiliki url.`);
  let nextId = 1;
  let sessionId = null;

  async function sendRpc(method, params, isNotification = false, { retriedAuth = false, overrideToken = null } = {}) {
    const id = isNotification ? undefined : nextId++;
    const body = isNotification
      ? { jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }
      : { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };

    const reqHeaders = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    };
    const usedDynamicAuth = typeof getAuthToken === "function" && !reqHeaders.Authorization && !reqHeaders.authorization;
    if (usedDynamicAuth) {
      const token = overrideToken || await getAuthToken({ forceRefresh: false }).catch(() => null);
      if (token) reqHeaders.Authorization = `Bearer ${token}`;
    }
    if (sessionId) reqHeaders["Mcp-Session-Id"] = sessionId;

    const res = await fetchImpl(url, {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const sid = res.headers?.get?.("mcp-session-id");
    if (sid) sessionId = sid;

    if (isNotification) return null;
    if (!res.ok) {
      if (res.status === 401 && !retriedAuth && usedDynamicAuth) {
        const freshToken = await getAuthToken({ forceRefresh: true }).catch(() => null);
        if (freshToken) {
          return await sendRpc(method, params, false, { retriedAuth: true, overrideToken: freshToken });
        }
      }
      const errText = await res.text().catch(() => "");
      const err = new Error(`MCP HTTP ${res.status} (${name}): ${errText.slice(0, 200)}`);
      err.status = res.status;
      err.wwwAuthenticate = res.headers?.get?.("www-authenticate") || "";
      throw err;
    }

    const contentType = String(res.headers?.get?.("content-type") || "").toLowerCase();
    let rpc = null;
    if (contentType.includes("text/event-stream")) {
      const rawSse = await res.text();
      const events = parseSseMessages(rawSse);
      rpc = events.find((m) => m.id === id) || events.find((m) => "result" in m || "error" in m) || null;
    } else {
      rpc = await res.json().catch(() => null);
    }

    if (!rpc) throw new Error(`MCP (${name}): respons JSON-RPC kosong.`);
    if (rpc.error) {
      throw new Error(`MCP Error (${name} / ${rpc.error.code}): ${rpc.error.message || "unknown"}`);
    }
    return rpc.result;
  }

  return {
    name,
    transport: "http",
    async initialize() {
      const result = await sendRpc("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "kokoa-altare", version: "1.0.0" },
      });
      await sendRpc("notifications/initialized", {}, true).catch(() => {});
      return result;
    },
    async listTools() {
      const tools = [];
      let cursor;
      for (let page = 0; page < 5; page++) {
        const res = await sendRpc("tools/list", cursor ? { cursor } : {});
        if (Array.isArray(res?.tools)) tools.push(...res.tools);
        if (!res?.nextCursor) break;
        cursor = res.nextCursor;
      }
      return tools;
    },
    async callTool(toolName, args = {}) {
      return await sendRpc("tools/call", { name: toolName, arguments: args || {} });
    },
    async close() {},
  };
}

export function createStdioMcpClient({
  name = "mcp-stdio",
  command,
  args = [],
  env = {},
  cwd,
  timeoutMs = 30000,
} = {}) {
  if (!command) throw new Error(`MCP server "${name}" wajib memiliki command.`);

  let child = null;
  let nextId = 1;
  let closed = false;
  let buffer = "";
  const pending = new Map();

  function rejectAll(err) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
  }

  function ensureStarted() {
    if (closed) throw new Error(`MCP stdio (${name}) sudah ditutup.`);
    if (child) return;

    child = spawn(command, args, {
      cwd: cwd || undefined,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...sanitizedChildEnv(), ...env },
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (_) {
          continue;
        }
        if (msg?.id !== undefined && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(`MCP Error (${name} / ${msg.error.code}): ${msg.error.message || "unknown"}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });

    child.on("error", (err) => {
      child = null;
      rejectAll(new Error(`MCP stdio (${name}) gagal start: ${err.message}`));
    });

    child.on("exit", (code, sig) => {
      child = null;
      if (!closed) {
        rejectAll(new Error(`MCP stdio (${name}) keluar mendadak (code=${code}, sig=${sig})`));
      }
    });
  }

  function sendRpc(method, params, isNotification = false) {
    ensureStarted();
    const id = isNotification ? undefined : nextId++;
    const msg = isNotification
      ? { jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }
      : { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
    const line = JSON.stringify(msg) + "\n";

    if (isNotification) {
      child.stdin.write(line);
      return Promise.resolve(null);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`MCP (${name}) timeout pada "${method}" (${Math.round(timeoutMs / 1000)}s)`));
        }
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(line);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  return {
    name,
    transport: "stdio",
    async initialize() {
      const result = await sendRpc("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "kokoa-altare", version: "1.0.0" },
      });
      await sendRpc("notifications/initialized", {}, true).catch(() => {});
      return result;
    },
    async listTools() {
      const tools = [];
      let cursor;
      for (let page = 0; page < 5; page++) {
        const res = await sendRpc("tools/list", cursor ? { cursor } : {});
        if (Array.isArray(res?.tools)) tools.push(...res.tools);
        if (!res?.nextCursor) break;
        cursor = res.nextCursor;
      }
      return tools;
    },
    async callTool(toolName, args = {}) {
      return await sendRpc("tools/call", { name: toolName, arguments: args || {} });
    },
    async close() {
      closed = true;
      rejectAll(new Error(`MCP (${name}) ditutup.`));
      if (child) {
        try { child.stdin.end(); } catch (_) {}
        try { child.kill("SIGTERM"); } catch (_) {}
        const proc = child;
        child = null;
        setTimeout(() => { try { proc.kill("SIGKILL"); } catch (_) {} }, 500).unref?.();
      }
    },
  };
}
