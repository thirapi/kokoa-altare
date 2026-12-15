import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import {
  createMcpOAuthStore,
  discoverOAuthMetadata,
  startMcpOAuth,
  completeMcpOAuth,
  getValidMcpAccessToken,
  parseOAuthCallbackInput,
} from "../src/mcp/oauth.js";
import { createHttpMcpClient } from "../src/mcp/client.js";
import { createMcpManager, validateMcpServerConfig, setActiveMcpManager } from "../src/mcp/manager.js";
import { executeTool } from "../src/tools/executor.js";
import { needsApproval } from "../src/agent/approval.js";
import { EXTERNAL_WRITE_TOOLS } from "../src/agent/injection.js";
import { handleAPI } from "../src/handlers/api.js";
import { fakeKV, req } from "./helpers.js";

const tempDirs = [];
afterEach(() => {
  setActiveMcpManager(null);
  while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("MCP OAuth 2.1 + Self-Installing Manager", () => {
  it("discovery + DCR + PKCE S256 + completeMcpOAuth + auto-refresh berjalan end-to-end", async () => {
    const store = createMcpOAuthStore(null);
    const kv = fakeKV();
    const env = { CHAT_HISTORY: kv };
    let capturedVerifierCheck = null;

    const fetchMock = vi.fn(async (url, init = {}) => {
      const u = String(url);
      if (u === "https://auth.example.com/.well-known/oauth-protected-resource") {
        return new Response(JSON.stringify({
          resource: "https://mcp.example.com/mcp",
          authorization_servers: ["https://auth.example.com"],
        }), { status: 200 });
      }
      if (u === "https://auth.example.com/.well-known/oauth-authorization-server") {
        return new Response(JSON.stringify({
          authorization_endpoint: "https://auth.example.com/authorize",
          token_endpoint: "https://auth.example.com/token",
          registration_endpoint: "https://auth.example.com/register",
        }), { status: 200 });
      }
      if (u === "https://auth.example.com/register") {
        return new Response(JSON.stringify({ client_id: "dyn-client-1" }), { status: 201 });
      }
      if (u === "https://auth.example.com/token") {
        const params = new URLSearchParams(String(init.body || ""));
        if (params.get("grant_type") === "authorization_code") {
          capturedVerifierCheck = params.get("code_verifier");
          return new Response(JSON.stringify({
            access_token: "tok-access-1",
            refresh_token: "tok-refresh-1",
            expires_in: 3600,
          }), { status: 200 });
        }
        if (params.get("grant_type") === "refresh_token") {
          expect(params.get("refresh_token")).toBe("tok-refresh-1");
          return new Response(JSON.stringify({
            access_token: "tok-access-2",
            expires_in: 3600,
          }), { status: 200 });
        }
      }
      return new Response("not found", { status: 404 });
    });

    const meta = await discoverOAuthMetadata("https://mcp.example.com/mcp", {
      fetchImpl: fetchMock,
      wwwAuthenticate: 'Bearer resource_metadata="https://auth.example.com/.well-known/oauth-protected-resource"',
    });
    expect(meta.authorizationEndpoint).toBe("https://auth.example.com/authorize");

    const started = await startMcpOAuth({
      serverName: "notion",
      mcpUrl: "https://mcp.example.com/mcp",
      chatId: "42",
      env,
      redirectUri: "https://cocoa.insm.web.id/api/mcp-oauth/callback",
      wwwAuthenticate: 'Bearer resource_metadata="https://auth.example.com/.well-known/oauth-protected-resource"',
      store,
      fetchImpl: fetchMock,
    });

    const authParsed = new URL(started.authUrl);
    expect(authParsed.searchParams.get("client_id")).toBe("dyn-client-1");
    expect(authParsed.searchParams.get("code_challenge_method")).toBe("S256");

    const done = await completeMcpOAuth({
      code: "auth-code-9",
      state: started.state,
      env,
      store,
      fetchImpl: fetchMock,
    });
    expect(done).toMatchObject({ serverName: "notion", chatId: "42" });

    // Verifikasi PKCE challenge benar-benar SHA256 base64url dari code_verifier.
    const expectedChallenge = createHash("sha256").update(capturedVerifierCheck).digest("base64url");
    expect(authParsed.searchParams.get("code_challenge")).toBe(expectedChallenge);

    expect(await getValidMcpAccessToken("notion", { store, fetchImpl: fetchMock })).toBe("tok-access-1");

    // Simulasikan token kedaluwarsa -> otomatis refresh.
    store.set("notion", { expiresAt: Date.now() - 10_000 });
    expect(await getValidMcpAccessToken("notion", { store, fetchImpl: fetchMock })).toBe("tok-access-2");

    expect(parseOAuthCallbackInput("https://cocoa.insm.web.id/api/mcp-oauth/callback?code=c1&state=s1"))
      .toEqual({ code: "c1", state: "s1" });
  });

  it("createHttpMcpClient mengirim Bearer token dan melemparkan status 401 + wwwAuthenticate", async () => {
    const fetchMock = vi.fn(async (_url, init) => {
      if (!init.headers.Authorization) {
        return new Response("Unauthorized", {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://mcp.ex/.well-known/oauth-protected-resource"' },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const cNoTok = createHttpMcpClient({ name: "x", url: "https://mcp.ex/mcp", fetchImpl: fetchMock });
    await expect(cNoTok.initialize()).rejects.toMatchObject({
      status: 401,
      wwwAuthenticate: expect.stringContaining("oauth-protected-resource"),
    });

    const cWithTok = createHttpMcpClient({
      name: "x",
      url: "https://mcp.ex/mcp",
      getAuthToken: async () => "secret-tok",
      fetchImpl: fetchMock,
    });
    const res = await cWithTok.initialize();
    expect(res.protocolVersion).toBe("2024-11-05");
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe("Bearer secret-tok");
  });

  it("installMcpServer & removeMcpServer wajib approval, memvalidasi URL, menulis mcp.json, dan memicu OAuth pada 401", async () => {
    expect(needsApproval("installMcpServer", {})).toBe(true);
    expect(needsApproval("removeMcpServer", {})).toBe(true);
    expect(EXTERNAL_WRITE_TOOLS.has("installMcpServer")).toBe(true);
    expect(EXTERNAL_WRITE_TOOLS.has("removeMcpServer")).toBe(true);

    expect(() => validateMcpServerConfig({ url: "http://evil.com/mcp" })).toThrow(/https/);
    expect(validateMcpServerConfig({ url: "http://127.0.0.1:9000/mcp" })).toBe(true);
    expect(validateMcpServerConfig({ url: "https://mcp.notion.com/mcp" })).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "kokoa-mcp-oauth-"));
    tempDirs.push(dir);
    const cfgPath = join(dir, "mcp.json");
    const storePath = join(dir, "mcp-oauth.json");

    let authed = false;
    const fetchMock = vi.fn(async (url, init = {}) => {
      const u = String(url);
      if (u === "https://mcp.siadin.local/mcp") {
        if (!init.headers.Authorization && !authed) {
          return new Response("Unauthorized", {
            status: 401,
            headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://auth.siadin.local/.well-known/oauth-protected-resource"' },
          });
        }
        const rpc = JSON.parse(init.body);
        if (rpc.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
        if (rpc.method === "tools/list") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "absen_hari_ini", description: "Absen SIADIN", inputSchema: { type: "object", properties: {} } }] } }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (u === "https://auth.siadin.local/.well-known/oauth-protected-resource") {
        return new Response(JSON.stringify({ resource: "https://mcp.siadin.local/mcp", authorization_servers: ["https://auth.siadin.local"] }), { status: 200 });
      }
      if (u === "https://auth.siadin.local/.well-known/oauth-authorization-server") {
        return new Response(JSON.stringify({ authorization_endpoint: "https://auth.siadin.local/auth", token_endpoint: "https://auth.siadin.local/token", registration_endpoint: "https://auth.siadin.local/reg" }), { status: 200 });
      }
      if (u === "https://auth.siadin.local/reg") {
        return new Response(JSON.stringify({ client_id: "cid-siadin" }), { status: 201 });
      }
      if (u === "https://auth.siadin.local/token") {
        authed = true;
        return new Response(JSON.stringify({ access_token: "siadin-tok", expires_in: 3600 }), { status: 200 });
      }
      if (u.includes("api.telegram.org")) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 55 } }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const kv = fakeKV();
    const mgr = createMcpManager({ configPath: cfgPath, oauthStorePath: storePath, fetchImpl: fetchMock });
    setActiveMcpManager(mgr);
    const env = { CHAT_HISTORY: kv, TELEGRAM_BOT_TOKEN: "tg-tok", WORKER_URL: "https://cocoa.insm.web.id", MCP_MANAGER: mgr };

    const installRes = await executeTool("installMcpServer", { name: "siadin", url: "https://mcp.siadin.local/mcp" }, env, "77");
    expect(installRes.status).toBe("needs_auth");
    expect(installRes.authUrl).toContain("https://auth.siadin.local/auth");
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).servers.siadin.url).toBe("https://mcp.siadin.local/mcp");

    // Simulasikan callback GET /api/mcp-oauth/callback tanpa RUNNER_SECRET header.
    const state = new URL(installRes.authUrl).searchParams.get("state");
    const cbRes = await handleAPI(req(`/api/mcp-oauth/callback?code=ok-code&state=${state}`), env, {});
    expect(cbRes.status).toBe(200);
    expect(await cbRes.text()).toContain("MCP Berhasil Terhubung");

    // Setelah callback: manager ter-reload & tool absen_hari_ini aktif!
    expect(mgr.getToolCount()).toBe(1);
    const listRes = await executeTool("listMcpServers", {}, env, "77");
    expect(listRes.tool_count).toBe(1);

    // State invalid ditolak dengan 400 (bukan 401).
    const badCb = await handleAPI(req("/api/mcp-oauth/callback?code=x&state=bogus"), env, {});
    expect(badCb.status).toBe(400);

    // removeMcpServer membersihkan mcp.json + store.
    const rmRes = await executeTool("removeMcpServer", { name: "siadin" }, env, "77");
    expect(rmRes.removed).toBe(true);
    expect(mgr.getToolCount()).toBe(0);
    expect(mgr.getOAuthStore().get("siadin")).toBeNull();
  });

  it("createHttpMcpClient otomatis refresh token saat HTTP 401 dan retry 1x, serta concurrent refresh dideduplikasi", async () => {
    const store = createMcpOAuthStore(null);
    store.set("siadin", {
      clientId: "cid-1",
      tokenEndpoint: "https://auth.siadin.local/token",
      resource: "https://siadin.insm.web.id/api/mcp",
      accessToken: "expired-access",
      refreshToken: "valid-refresh-1",
      expiresAt: Date.now() + 3600_000,
    });

    let tokenPostCount = 0;
    const fetchMock = vi.fn(async (url, init = {}) => {
      const u = String(url);
      if (u === "https://auth.siadin.local/token") {
        tokenPostCount++;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(JSON.stringify({
          access_token: "fresh-access-2",
          refresh_token: "valid-refresh-2",
          expires_in: 3600,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (u === "https://siadin.insm.web.id/api/mcp") {
        if (init.headers.Authorization === "Bearer expired-access") {
          return new Response("invalid token", { status: 401 });
        }
        if (init.headers.Authorization === "Bearer fresh-access-2") {
          const rpc = JSON.parse(init.body);
          return new Response(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] },
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("unauthorized", { status: 401 });
      }
      return new Response("not found", { status: 404 });
    });

    // Uji deduplikasi concurrent forceRefresh
    const [t1, t2] = await Promise.all([
      getValidMcpAccessToken("siadin", { store, fetchImpl: fetchMock, forceRefresh: true }),
      getValidMcpAccessToken("siadin", { store, fetchImpl: fetchMock, forceRefresh: true }),
    ]);
    expect(t1).toBe("fresh-access-2");
    expect(t2).toBe("fresh-access-2");
    expect(tokenPostCount).toBe(1);

    // Kembalikan token kedaluwarsa untuk menguji client retry saat server balas 401
    store.set("siadin", { accessToken: "expired-access", expiresAt: Date.now() + 3600_000 });
    const client = createHttpMcpClient({
      name: "siadin",
      url: "https://siadin.insm.web.id/api/mcp",
      getAuthToken: (opts) => getValidMcpAccessToken("siadin", { store, fetchImpl: fetchMock, forceRefresh: Boolean(opts?.forceRefresh) }),
      fetchImpl: fetchMock,
    });
    const out = await client.callTool("siadin_profil", {});
    expect(JSON.parse(out.content[0].text)).toEqual({ ok: true });
    expect(tokenPostCount).toBe(2);
  });
});
