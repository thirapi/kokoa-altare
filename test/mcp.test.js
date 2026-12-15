import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHttpMcpClient, createStdioMcpClient } from "../src/mcp/client.js";
import { createMcpManager, expandEnvTemplate, setActiveMcpManager } from "../src/mcp/manager.js";
import { registerMcpTools, isReadOnlyTool, validateToolArgs } from "../src/agent/registry.js";
import { needsApproval, approvalPromptText } from "../src/agent/approval.js";
import { wrapUntrusted } from "../src/agent/injection.js";
import { executeTool } from "../src/tools/executor.js";
import { selectTools, buildMcpStatusBlock } from "../src/services/groq.js";

const cleanups = [];
afterEach(async () => {
  registerMcpTools([]);
  setActiveMcpManager(null);
  while (cleanups.length) {
    await cleanups.pop()();
  }
});

function startMockHttpMcpServer() {
  let seenSession = null;
  let seenAuth = null;
  let useSse = false;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      seenAuth = req.headers.authorization || null;
      if (req.headers["mcp-session-id"]) seenSession = req.headers["mcp-session-id"];
      const rpc = JSON.parse(body || "{}");
      if (rpc.method === "notifications/initialized") {
        res.writeHead(202);
        return res.end();
      }
      if (rpc.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sess-123" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2024-11-05" } }));
      }
      if (rpc.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            tools: [
              {
                name: "query_docs",
                description: "Search internal docs",
                annotations: { readOnlyHint: true },
                inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
              },
              {
                name: "create_ticket",
                description: "Create external ticket",
                inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
              },
            ],
          },
        }));
      }
      if (rpc.method === "tools/call") {
        const resultObj = {
          jsonrpc: "2.0",
          id: rpc.id,
          result: { content: [{ type: "text", text: JSON.stringify({ echoed: rpc.params?.arguments, viaSse: useSse }) }] },
        };
        if (useSse) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(`event: message\ndata: ${JSON.stringify(resultObj)}\n\n`);
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(resultObj));
        }
        return;
      }
      res.writeHead(404).end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      cleanups.push(() => new Promise((r) => server.close(r)));
      resolve({
        url: `http://127.0.0.1:${server.address().port}/mcp`,
        setSse: (v) => { useSse = v; },
        getSeen: () => ({ seenSession, seenAuth }),
      });
    });
  });
}

describe("MCP Client & Manager", () => {
  it("expandEnvTemplate mengganti ${VAR} secara rekursif", () => {
    const out = expandEnvTemplate({ h: { Authorization: "Bearer ${TOK}" }, arr: ["${X}"] }, { TOK: "abc", X: "1" });
    expect(out).toEqual({ h: { Authorization: "Bearer abc" }, arr: ["1"] });
  });

  it("HTTP MCP client mendukung initialize, Mcp-Session-Id, tools/list, JSON & SSE tools/call", async () => {
    const srv = await startMockHttpMcpServer();
    const client = createHttpMcpClient({ name: "docs", url: srv.url, headers: { Authorization: "Bearer secret-t" } });
    await client.initialize();
    const tools = await client.listTools();
    expect(tools).toHaveLength(2);
    expect(srv.getSeen()).toEqual({ seenSession: "sess-123", seenAuth: "Bearer secret-t" });

    const r1 = await client.callTool("query_docs", { q: "auth" });
    expect(JSON.parse(r1.content[0].text)).toEqual({ echoed: { q: "auth" }, viaSse: false });

    srv.setSse(true);
    const r2 = await client.callTool("query_docs", { q: "sse" });
    expect(JSON.parse(r2.content[0].text)).toEqual({ echoed: { q: "sse" }, viaSse: true });
  });

  it("Stdio MCP client berkomunikasi lewat NDJSON dan menyaring env parent (sanitizedChildEnv)", async () => {
    const mockScript = `
      let buf = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (c) => {
        buf += c;
        let idx;
        while ((idx = buf.indexOf("\\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");
          else if (m.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "ping_env", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");
          else if (m.method === "tools/call") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify({ hasTg: Boolean(process.env.TELEGRAM_BOT_TOKEN), custom: process.env.MCP_CUSTOM || null }) }] } }) + "\\n");
        }
      });
    `;
    process.env.TELEGRAM_BOT_TOKEN = "000:SHOULD_NOT_LEAK";
    try {
      const client = createStdioMcpClient({
        name: "local",
        command: process.execPath,
        args: ["-e", mockScript],
        env: { MCP_CUSTOM: "ok" },
      });
      cleanups.push(() => client.close());
      await client.initialize();
      const tools = await client.listTools();
      expect(tools[0].name).toBe("ping_env");
      const out = await client.callTool("ping_env", {});
      const parsed = JSON.parse(out.content[0].text);
      expect(parsed).toEqual({ hasTg: false, custom: "ok" });
    } finally {
      delete process.env.TELEGRAM_BOT_TOKEN;
    }
  });

  it("createMcpManager mendaftarkan namespace, aturan approval/readOnly/untrusted, routing executeTool, & isolasi server mati", async () => {
    const srv = await startMockHttpMcpServer();
    const dir = mkdtempSync(join(tmpdir(), "kokoa-mcp-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const cfgPath = join(dir, "mcp.json");
    writeFileSync(cfgPath, JSON.stringify({
      servers: {
        docs: { transport: "http", url: srv.url, headers: { Authorization: "Bearer ${TOK}" } },
        broken: { transport: "http", url: "http://127.0.0.1:1/dead", timeoutMs: 300 },
      },
    }));

    const mgr = createMcpManager({ configPath: cfgPath, env: { TOK: "xyz" }, log: { warn: () => {}, error: () => {} } });
    cleanups.push(() => mgr.close());
    const statuses = await mgr.init();
    setActiveMcpManager(mgr);

    expect(statuses.find((s) => s.name === "docs").connected).toBe(true);
    expect(statuses.find((s) => s.name === "broken").connected).toBe(false);
    expect(mgr.getToolCount()).toBe(2);

    // readOnlyHint: true -> bebas /plan & tanpa tombol approval; write tool -> wajib approval!
    expect(isReadOnlyTool("mcp__docs__query_docs")).toBe(true);
    expect(needsApproval("mcp__docs__query_docs", {})).toBe(false);
    expect(isReadOnlyTool("mcp__docs__create_ticket")).toBe(false);
    expect(needsApproval("mcp__docs__create_ticket", {})).toBe(true);
    expect(validateToolArgs("mcp__docs__query_docs", {}).valid).toBe(false);
    expect(validateToolArgs("mcp__docs__query_docs", { q: "ok" }).valid).toBe(true);

    // Output MCP selalu dibungkus untrusted_content
    const execOut = await executeTool("mcp__docs__query_docs", { q: "halo" }, {}, "1");
    expect(execOut).toEqual({ echoed: { q: "halo" }, viaSse: false });
    expect(wrapUntrusted("mcp__docs__query_docs", execOut).untrusted_content).toEqual(execOut);

    // OpenAI tools untuk NVIDIA/OpenRouter menyertakan MCP tools, sedangkan Groq (dropNicheTools=true) melewatinya
    const fullTools = selectTools("cari dokumen", [], { dropNicheTools: false }).map((t) => t.function.name);
    const groqTools = selectTools("cari dokumen", [], { dropNicheTools: true }).map((t) => t.function.name);
    expect(fullTools).toContain("mcp__docs__query_docs");
    expect(groqTools).not.toContain("mcp__docs__query_docs");
  });

  it("approvalPromptText menyensor header rahasia (Authorization/X-Kulino-Token) tetapi menjaga placeholder ${ENV}", () => {
    const redactedText = approvalPromptText("installMcpServer", {
      name: "siadin",
      url: "https://siadin.insm.web.id/api/mcp",
      headers: {
        Authorization: "Basic c2VjcmV0",
        "X-Kulino-Token": "tok123",
      },
    });
    expect(redactedText).toContain("[REDACTED]");
    expect(redactedText).not.toContain("c2VjcmV0");
    expect(redactedText).not.toContain("tok123");

    const envText = approvalPromptText("installMcpServer", {
      name: "siadin",
      url: "https://siadin.insm.web.id/api/mcp",
      headers: {
        Authorization: "Basic ${SIADIN_BASIC_AUTH}",
      },
    });
    expect(envText).toContain("Basic ${SIADIN_BASIC_AUTH}");
    expect(envText).not.toContain("[REDACTED]");
  });

  it("buildMcpStatusBlock menampilkan status LIVE server MCP atau null bila kosong", () => {
    expect(buildMcpStatusBlock({})).toBeNull();
    const mgrMock = {
      status: () => [
        { name: "siadin", connected: true, toolCount: 27, needsAuth: false },
        { name: "notion", connected: false, toolCount: 0, needsAuth: true },
      ],
    };
    const block = buildMcpStatusBlock({ MCP_MANAGER: mgrMock });
    expect(block).toContain("siadin: TERHUBUNG (27 tool aktif");
    expect(block).toContain("notion: BELUM LOGIN OAUTH");
  });
});
