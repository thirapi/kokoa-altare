import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAltareHost } from "../server/altare.js";
import { openDatabase, createD1, createKV } from "../server/sqlite-bindings.js";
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
import {
  needsApproval,
  isDangerousBrowserAction,
  approvalButtons,
  saveApproval,
  ApprovalPending,
} from "../src/agent/approval.js";
import { resumeApprovalDecision } from "../src/agent/approval-resume.js";
import { safeTruncate } from "../src/tools/harness.js";
import {
  runAgentLoop,
  looksLikeLazyBrowserDelegation,
  shouldRequireLiveBrowserTool,
  wantsLiveBrowserAction,
  claimsBrowserActionWithoutTool,
} from "../src/handlers/message.js";
import { wrapUntrusted, EXTERNAL_WRITE_TOOLS } from "../src/agent/injection.js";
import { selectTools, buildBrowserStatusBlock } from "../src/services/groq.js";
import { fakeKV, req } from "./helpers.js";

const SCHEMA_SQL = readFileSync(join(process.cwd(), "src/db/schema.sql"), "utf8");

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
    expect(isReadOnlyTool("browserScroll")).toBe(true);
    expect(isReadOnlyTool("browserClick")).toBe(false);

    expect(needsApproval("browserReadPage", {})).toBe(false);
    expect(needsApproval("browserScroll", { direction: "down" })).toBe(false);
    expect(EXTERNAL_WRITE_TOOLS.has("browserScroll")).toBe(false);
    expect(needsApproval("browserNavigate", { url: "https://example.com" })).toBe(false);
    expect(needsApproval("browserNavigate", { url: "https://shop.ex/checkout/pay" })).toBe(true);
    expect(needsApproval("browserClick", { ref: "e1" })).toBe(true);
    expect(needsApproval("browserType", { ref: "e2", text: "halo" })).toBe(true);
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

  it("approvalButtons menambah tombol sesi hanya untuk browser, & isDangerousBrowserAction mendeteksi aksi kritis", () => {
    expect(approvalButtons("ap-1").inline_keyboard).toHaveLength(1);
    const brBtns = approvalButtons("ap-2", "browserClick").inline_keyboard;
    expect(brBtns).toHaveLength(2);
    expect(brBtns[1][0].callback_data).toBe("approve_session:ap-2");

    expect(isDangerousBrowserAction("browserClick", { description: "tombol Cari kontak" })).toBe(false);
    expect(isDangerousBrowserAction("browserClick", { description: "tombol Hapus akun permanen" })).toBe(true);
    expect(isDangerousBrowserAction("browserNavigate", { url: "https://web.whatsapp.com" })).toBe(false);
    expect(isDangerousBrowserAction("browserNavigate", { url: "https://shop.ex/checkout/pay" })).toBe(true);
    expect(isDangerousBrowserAction("browserType", { ref: "e1", text: "calina" })).toBe(false);
    expect(isDangerousBrowserAction("browserType", { ref: "e2", description: "input password akun", text: "x" })).toBe(true);
  });

  it("resumeApprovalDecision menangani ApprovalPending berantai tanpa error palsu & approve_session mengaktifkan auto-sesi", async () => {
    const rawDb = openDatabase(":memory:");
    rawDb.exec(SCHEMA_SQL);
    const kv = createKV(rawDb);
    const bridge = createBrowserBridge();
    const env = {
      DB: createD1(rawDb),
      CHAT_HISTORY: kv,
      BROWSER_BRIDGE: bridge,
    };

    const snap = {
      chatId: "99",
      contents: [{ role: "user", parts: [{ text: "buka wa" }] }],
      historyLen: 1,
      pending: { tool: "browserClick", args: { ref: "e13" }, key: "browserClick:k1" },
    };
    await saveApproval(env, "ap-chain", { status: "pending", snapshot: snap });

    const r1 = await resumeApprovalDecision({
      env,
      chatId: "99",
      approvalId: "ap-chain",
      decision: "approve_session",
      source: "browser",
      buildProvidersImpl: async () => [],
      runLoopImpl: async () => {
        throw new ApprovalPending("ap-next");
      },
    });
    expect(r1).toEqual({ status: "pending_next", approvalId: "ap-next" });
    expect(await hasBrowserAutoSession(env, "99")).toBe(true);

    // Uji endpoint POST /api/browser/approval (401 tanpa token, 200 dengan token valid)
    const unauth = await handleAPI(new Request("https://cocoa.insm.web.id/api/browser/approval", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approvalId: "ap-x", decision: "approve" }),
    }), env, {});
    expect(unauth.status).toBe(401);

    const { token } = await issueBrowserPairToken(env, "99");
    await saveApproval(env, "ap-done", { status: "pending", snapshot: snap });
    const authed = await handleAPI(new Request("https://cocoa.insm.web.id/api/browser/approval", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ approvalId: "ap-done", decision: "deny" }),
    }), env, {});
    expect(authed.status).toBe(200);
    expect(await authed.json()).toEqual({ ok: true });
  });

  it("browserScreenshot, safeTruncate(__inlineImage), klik koordinat (x,y), & lampiran vision di runAgentLoop", async () => {
    expect(isReadOnlyTool("browserScreenshot")).toBe(true);
    expect(needsApproval("browserScreenshot", {})).toBe(false);

    // safeTruncate harus menjaga __inlineImage tetap utuh walau properti lain panjang
    const big = { url: "https://x.com/i/chat", content: "A".repeat(200), __inlineImage: { mimeType: "image/jpeg", data: "BASE64IMG" } };
    const truncated = safeTruncate(big, 50);
    expect(truncated.is_truncated).toBe(true);
    expect(truncated.__inlineImage).toEqual({ mimeType: "image/jpeg", data: "BASE64IMG" });

    // browserClick dengan koordinat (x,y) tanpa ref diterima; tanpa ref & tanpa x/y ditolak
    const bridge = createBrowserBridge();
    const rawDb = openDatabase(":memory:");
    rawDb.exec(SCHEMA_SQL);
    const env = { DB: createD1(rawDb), CHAT_HISTORY: createKV(rawDb), BROWSER_BRIDGE: bridge };
    const { stream } = bridge.openStream("33", { browser: "Brave" });
    const reader = stream.getReader();
    await reader.read();

    await expect(executeTool("browserClick", {}, env, "33")).rejects.toThrow(/wajib menyertakan/);
    const clickP = executeTool("browserClick", { x: 420, y: 260, description: "Obrolan raph" }, env, "33");
    const cmdChunk = new TextDecoder().decode((await reader.read()).value);
    const cmd = JSON.parse(/data:\s*(.+)/.exec(cmdChunk)[1]);
    expect(cmd).toMatchObject({ action: "click", params: { x: 420, y: 260 } });
    bridge.submitResult("33", { id: cmd.id, ok: true, result: { clicked: "420,260" } });
    expect(await clickP).toEqual({ clicked: "420,260" });

    // runAgentLoop mengekstrak __inlineImage dari browserScreenshot menjadi inline_data vision
    // sementara tanpa membocorkannya ke returned contents/history
    let callIdx = 0;
    const seenContents = [];
    const providerConfigs = [{
      name: "gemini",
      keys: ["k1"],
      models: ["m1"],
      callAI: async (_m, _k, contents) => {
        seenContents.push(JSON.parse(JSON.stringify(contents)));
        callIdx++;
        if (callIdx === 1) {
          return { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "browserScreenshot", args: {} } }] } }] };
        }
        return { candidates: [{ content: { role: "model", parts: [{ text: "terlihat chat raph di kanan!" }] } }] };
      },
    }];

    const res = await runAgentLoop(
      [{ role: "user", parts: [{ text: "lihat chat x ku" }] }],
      env,
      "33",
      "lihat chat x ku",
      providerConfigs,
      [],
      Date.now(),
      {
        toolExecutor: async (name) => {
          if (name === "browserScreenshot") {
            return { url: "https://x.com/i/chat", width: 1280, height: 720, __inlineImage: { mimeType: "image/jpeg", data: "JPGDATA123" } };
          }
          return {};
        },
      },
    );

    expect(res.finalText).toBe("terlihat chat raph di kanan!");
    // Pada callAI ke-2, model melihat pesan vision dengan inline_data gambar
    const secondCallParts = seenContents[1].flatMap((c) => c.parts || []);
    expect(secondCallParts.some((p) => p.inline_data?.data === "JPGDATA123")).toBe(true);
    // Di returned contents (untuk history), base64 gambar sudah dibersihkan
    expect(JSON.stringify(res.contents)).not.toContain("JPGDATA123");

    bridge.closeAll();
    await reader.cancel().catch(() => {});
  });

  it("endSession mengirim SSE session_end setelah browser turn selesai, natural selectTools aktif tanpa /browser, & anti-ngeyel", async () => {
    // 1. bridge.endSession mengirim SSE event: session_end
    const bridge = createBrowserBridge();
    const { stream } = bridge.openStream("55", { browser: "Brave" });
    const reader = stream.getReader();
    await reader.read(); // connected

    expect(bridge.endSession("55", "turn_complete")).toBe(true);
    const endChunk = new TextDecoder().decode((await reader.read()).value);
    expect(endChunk).toContain("event: session_end");
    expect(endChunk).toContain("turn_complete");

    // 2. runAgentLoop memanggil endSession saat selesai normal, dan TIDAK saat ApprovalPending
    const endSpy = vi.spyOn(bridge, "endSession");
    const rawDb = openDatabase(":memory:");
    rawDb.exec(SCHEMA_SQL);
    const env = { DB: createD1(rawDb), CHAT_HISTORY: createKV(rawDb), BROWSER_BRIDGE: bridge };

    let step = 0;
    const providerFinish = [{
      name: "gemini",
      keys: ["k1"],
      models: ["m1"],
      callAI: async () => {
        step++;
        if (step === 1) {
          return { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "browserScroll", args: { direction: "down" } } }] } }] };
        }
        return { candidates: [{ content: { role: "model", parts: [{ text: "sudah digulir ke bawah!" }] } }] };
      },
    }];
    const doneRes = await runAgentLoop(
      [{ role: "user", parts: [{ text: "scroll ke bawah" }] }],
      env,
      "55",
      "scroll ke bawah",
      providerFinish,
      [],
      Date.now(),
      { toolExecutor: async () => ({ scrolled: true }) },
    );
    expect(doneRes.finalText).toBe("sudah digulir ke bawah!");
    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(endSpy).toHaveBeenCalledWith("55", "turn_complete");

    endSpy.mockClear();
    const providerPause = [{
      name: "gemini",
      keys: ["k1"],
      models: ["m1"],
      callAI: async () => ({
        candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "browserClick", args: { ref: "e6" } } }] } }],
      }),
    }];
    await expect(runAgentLoop(
      [{ role: "user", parts: [{ text: "klik e6" }] }],
      env,
      "55",
      "klik e6",
      providerPause,
      [],
      Date.now(),
      { notifyApproval: async () => {} },
    )).rejects.toBeInstanceOf(ApprovalPending);
    expect(endSpy).not.toHaveBeenCalled();

    // 3. selectTools memicu browser tools dari perintah natural tanpa /browser
    const naturalTools = selectTools("coba buka x ku dan cek dm", [], { dropNicheTools: false, browserConnected: false })
      .map((t) => t.function.name);
    expect(naturalTools).toContain("browserNavigate");
    expect(naturalTools).toContain("browserReadPage");
    expect(naturalTools).toContain("browserClick");

    // 4. looksLikeLazyBrowserDelegation menangkap pesan menyuruh user klik/buka sendiri kecuali CAPTCHA/login
    expect(looksLikeLazyBrowserDelegation("coba kamu klik tombol Obrolan di sidebar (ref e6) atau buka x.com/i/chat di browser kamu")).toBe(true);
    expect(looksLikeLazyBrowserDelegation("ada CAPTCHA di halaman ini, coba kamu selesaikan dulu di browser ya")).toBe(false);
    expect(looksLikeLazyBrowserDelegation("aku udah klik tombol Obrolan (ref e6) dan ini isi chatnya")).toBe(false);

    bridge.closeAll();
    await reader.cancel().catch(() => {});
  });

  it("shouldRequireLiveBrowserTool menolak balasan halusinasi dari riwayat lama & memaksa cek browser live di runAgentLoop", async () => {
    expect(wantsLiveBrowserAction("coba buka x ku lagi (/browser), cek pesan di akunku raph dan rangkum isinya")).toBe(true);
    expect(claimsBrowserActionWithoutTool("udah aku cek lagi di halaman obrolan X-nya raph. isinya masih sama kayak tadi")).toBe(true);
    expect(
      shouldRequireLiveBrowserTool(
        "coba buka x ku lagi (/browser), cek pesan di akunku raph dan rangkum isinya",
        "udah aku cek lagi di halaman obrolan X-nya raph (@insomeniacism). isinya masih sama kayak tadi",
        true,
      ),
    ).toBe(true);
    expect(shouldRequireLiveBrowserTool("halo lagi apa", "lagi santai aja nih", true)).toBe(false);
    expect(shouldRequireLiveBrowserTool("apakah kamu bisa buka browser?", "bisa dong!", true)).toBe(false);

    const bridge = createBrowserBridge();
    const { stream } = bridge.openStream("77", { browser: "Brave" });
    const reader = stream.getReader();
    await reader.read(); // connected

    const endSpy = vi.spyOn(bridge, "endSession");
    const rawDb = openDatabase(":memory:");
    rawDb.exec(SCHEMA_SQL);
    const env = { DB: createD1(rawDb), CHAT_HISTORY: createKV(rawDb), BROWSER_BRIDGE: bridge };

    let step = 0;
    const providerConfigs = [{
      name: "gemini",
      keys: ["k1"],
      models: ["m1"],
      callAI: async () => {
        step++;
        if (step === 1) {
          // Simulasi halusinasi ulang dari history tanpa memanggil tool apa pun
          return {
            candidates: [{
              content: {
                role: "model",
                parts: [{ text: "udah aku cek lagi di halaman obrolan X-nya raph (@insomeniacism). isinya masih sama kayak tadi." }],
              },
            }],
          };
        }
        if (step === 2) {
          return {
            candidates: [{
              content: {
                role: "model",
                parts: [{ functionCall: { name: "browserReadPage", args: {} } }],
              },
            }],
          };
        }
        return {
          candidates: [{
            content: {
              role: "model",
              parts: [{ text: "hasil cek live barusan: ada pesan baru dari raph!" }],
            },
          }],
        };
      },
    }];

    const res = await runAgentLoop(
      [{ role: "user", parts: [{ text: "coba buka x ku lagi (/browser), cek pesan di akunku raph dan rangkum isinya" }] }],
      env,
      "77",
      "coba buka x ku lagi (/browser), cek pesan di akunku raph dan rangkum isinya",
      providerConfigs,
      [],
      Date.now(),
      { toolExecutor: async () => ({ url: "https://x.com/i/chat", text: "pesan baru" }) },
    );

    expect(step).toBe(3);
    expect(res.finalText).toBe("hasil cek live barusan: ada pesan baru dari raph!");
    expect(JSON.stringify(res.contents)).not.toContain("DITOLAK HARNESS");
    expect(endSpy).toHaveBeenCalledWith("77", "turn_complete");

    bridge.closeAll();
    await reader.cancel().catch(() => {});
  });
});
