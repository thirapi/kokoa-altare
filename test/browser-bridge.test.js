import { describe, it, expect, vi, afterEach } from "vitest";
import { createAltareHost } from "../server/altare.js";
import {
  createBrowserBridge,
  issueBrowserPairToken,
  verifyBrowserToken,
  revokeBrowserPairToken,
  grantBrowserAutoSession,
  hasBrowserAutoSession,
  setBrowserBridge,
} from "../src/browser/bridge.js";
import { handleAPI } from "../src/handlers/api.js";
import { executeTool } from "../src/tools/executor.js";
import { isReadOnlyTool } from "../src/agent/registry.js";
import { needsApproval } from "../src/agent/approval.js";
import { wrapUntrusted, EXTERNAL_WRITE_TOOLS } from "../src/agent/injection.js";
import { selectTools, buildBrowserStatusBlock } from "../src/services/groq.js";
import { fakeKV, req } from "./helpers.js";

const cleanups = [];
afterEach(() => {
  setBrowserBridge(null);
  while (cleanups.length) cleanups.pop()();
  vi.restoreAllMocks();
});

describe("Browser Bridge & Pairing Token", () => {
  it("issueBrowserPairToken, verifyBrowserToken, & revokeBrowserPairToken mengelola token per chat", async () => {
    const kv = fakeKV();
    const env = { CHAT_HISTORY: kv };
    const { token } = await issueBrowserPairToken(env, "42");
    expect(token).toMatch(/^cocoa_br_/);

    const verified = await verifyBrowserToken(env, token);
    expect(verified).toMatchObject({ chatId: "42" });
    expect(await verifyBrowserToken(env, "cocoa_br_palsu")).toBeNull();

    // Token baru merevokasi token lama
    const { token: token2 } = await issueBrowserPairToken(env, "42");
    expect(await verifyBrowserToken(env, token)).toBeNull();
    expect(await verifyBrowserToken(env, token2)).toMatchObject({ chatId: "42" });

    // Revoke menghapus token
    expect(await revokeBrowserPairToken(env, "42", null)).toBe(true);
    expect(await verifyBrowserToken(env, token2)).toBeNull();
  });

  it("grantBrowserAutoSession & hasBrowserAutoSession mengelola izin sesi sementara", async () => {
    const env = { CHAT_HISTORY: fakeKV() };
    expect(await hasBrowserAutoSession(env, "77")).toBe(false);
    await grantBrowserAutoSession(env, "77", 15);
    expect(await hasBrowserAutoSession(env, "77")).toBe(true);
  });

  it("openStream, dispatchCommand, submitResult, cross-chat isolation, & abortSession", async () => {
    const bridge = createBrowserBridge();
    await expect(bridge.dispatchCommand("10", "read_page", {})).rejects.toThrow(/offline/i);

    const { stream } = bridge.openStream("10", { browser: "Brave", version: "1.0.0" });
    expect(bridge.getStatus("10")).toMatchObject({ connected: true, browser: "Brave" });

    const reader = stream.getReader();
    const dec = new TextDecoder();
    const firstChunk = dec.decode((await reader.read()).value);
    expect(firstChunk).toContain("event: connected");

    // Dispatch click dan baca frame SSE
    const pendingPromise = bridge.dispatchCommand("10", "click", { ref: "e3" }, 5000);
    const cmdChunk = dec.decode((await reader.read()).value);
    expect(cmdChunk).toContain("event: command");
    const match = /data:\s*(.+)/.exec(cmdChunk);
    const cmdPayload = JSON.parse(match[1]);
    expect(cmdPayload).toMatchObject({ action: "click", params: { ref: "e3" } });

    // Chat lain tidak bisa membajak hasil
    expect(bridge.submitResult("999", { id: cmdPayload.id, ok: true, result: { hijacked: true } })).toBe(false);
    expect(bridge.submitResult("10", { id: cmdPayload.id, ok: true, result: { clicked: "e3" } })).toBe(true);
    expect(await pendingPromise).toEqual({ clicked: "e3" });

    // Abort menolak command pending
    const p2 = bridge.dispatchCommand("10", "read_page", {}, 5000);
    bridge.abortSession("10", "stop");
    await expect(p2).rejects.toThrow(/dihentikan/);

    bridge.closeAll();
    await reader.cancel().catch(() => {});
  });

  it("endpoint /api/browser/* fail-closed 401 tanpa token dan melayani result/ping/stop dengan token valid", async () => {
    const kv = fakeKV();
    const bridge = createBrowserBridge();
    const env = { CHAT_HISTORY: kv, BROWSER_BRIDGE: bridge };
    const { token } = await issueBrowserPairToken(env, "55");

    const unauth = await handleAPI(req("/api/browser/ping"), env, {});
    expect(unauth.status).toBe(401);

    const pingOk = await handleAPI(new Request("https://cocoa.insm.web.id/api/browser/ping", {
      headers: { Authorization: `Bearer ${token}` },
    }), env, {});
    expect(pingOk.status).toBe(200);
    expect(await pingOk.json()).toMatchObject({ ok: true, status: { connected: false } });

    const { stream } = bridge.openStream("55", { browser: "Chrome" });
    const reader = stream.getReader();
    await reader.read(); // connected

    const pending = bridge.dispatchCommand("55", "list_tabs", {}, 5000);
    const cmdChunk = new TextDecoder().decode((await reader.read()).value);
    const cmdId = JSON.parse(/data:\s*(.+)/.exec(cmdChunk)[1]).id;

    const postRes = await handleAPI(new Request("https://cocoa.insm.web.id/api/browser/result", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id: cmdId, ok: true, result: { tabs: [{ id: 1, title: "Home" }] } }),
    }), env, {});
    expect(postRes.status).toBe(200);
    expect(await pending).toEqual({ tabs: [{ id: 1, title: "Home" }] });

    const stopRes = await handleAPI(new Request("https://cocoa.insm.web.id/api/browser/stop", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    }), env, {});
    expect(stopRes.status).toBe(200);

    bridge.closeAll();
    await reader.cancel().catch(() => {});
  });

  it("streaming SSE lewat createAltareHost mengirim chunk secara langsung dan drain() menutup bersih", async () => {
    const kv = fakeKV();
    const bridge = createBrowserBridge();
    setBrowserBridge(bridge);
    const env = { CHAT_HISTORY: kv, BROWSER_BRIDGE: bridge };
    const { token } = await issueBrowserPairToken(env, "88");

    const app = {
      fetch: (request, e, ctx) => handleAPI(request, e, ctx),
      scheduled: async () => {},
    };
    const host = createAltareHost({ env, app, log: { error: () => {} } });
    await new Promise((r) => host.server.listen(0, "127.0.0.1", r));
    const port = host.server.address().port;
    cleanups.push(() => host.drain(200).catch(() => {}));

    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/api/browser/events`, {
      headers: { Authorization: `Bearer ${token}`, "X-Cocoa-Browser": "Brave" },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body.getReader();
    const chunk = new TextDecoder().decode((await reader.read()).value);
    expect(chunk).toContain("event: connected");
    ac.abort();
    await reader.cancel().catch(() => {});
  });

  it("keamanan tool browser: approval, URL protocol guard, untrusted_content, & live context", async () => {
    expect(isReadOnlyTool("browserStatus")).toBe(true);
    expect(isReadOnlyTool("browserReadPage")).toBe(true);
    expect(isReadOnlyTool("browserClick")).toBe(false);

    expect(needsApproval("browserReadPage", {})).toBe(false);
    expect(needsApproval("browserClick", { ref: "e1" })).toBe(true);
    expect(needsApproval("browserType", { ref: "e2", text: "halo" })).toBe(true);
    expect(needsApproval("browserNavigate", { url: "https://example.com" })).toBe(true);
    expect(EXTERNAL_WRITE_TOOLS.has("browserClick")).toBe(true);

    const bridge = createBrowserBridge();
    const env = { BROWSER_BRIDGE: bridge };
    await expect(executeTool("browserNavigate", { url: "chrome://settings" }, env, "1")).rejects.toThrow(/Protokol URL diblokir/);
    await expect(executeTool("browserNavigate", { url: "javascript:alert(1)" }, env, "1")).rejects.toThrow(/Protokol URL diblokir/);

    const wrapped = wrapUntrusted("browserReadPage", { title: "SiAdin", text: "halo" });
    expect(wrapped.untrusted_content).toEqual({ title: "SiAdin", text: "halo" });

    expect(buildBrowserStatusBlock(env, "1")).toBeNull();
    const { stream } = bridge.openStream("1", { browser: "Brave" });
    expect(buildBrowserStatusBlock(env, "1")).toContain("TERHUBUNG");
    const tools = selectTools("halo", [], { dropNicheTools: false, browserConnected: true }).map((t) => t.function.name);
    expect(tools).toContain("browserReadPage");
    expect(tools).toContain("browserClick");

    bridge.closeAll();
    await stream.cancel().catch(() => {});
  });
});
