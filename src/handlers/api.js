import { updateTaskStatus, setMemory, deleteMemoriesByPrefix, getGHAContext, consumeGHAContext, getMemory, saveGHAContext, getHistory, addHistory } from "../db/index.js";
import { isAuthorizedRequest } from "../utils/auth.js";


async function sendTelegramMessage(botToken, chatId, text) {
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "Markdown" }),
    });
  } catch (e) {
    console.error("TG send error:", e);
  }
}

export async function handleAPI(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/api/health") {
    return new Response(JSON.stringify({ status: "ok", ts: Date.now() }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  // OAuth 2.1 callback untuk Remote MCP server (terbuka ke browser user, dilindungi state KV sekali-pakai TTL 10 menit).
  if (path === "/api/mcp-oauth/callback") {
    const esc = (s) => String(s ?? "").replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));
    const htmlPage = (title, body, status = 200) => new Response(
      `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>body{font-family:system-ui,sans-serif;max-width:520px;margin:60px auto;padding:0 20px;line-height:1.5;color:#222}code{background:#f3f4f6;padding:2px 6px;border-radius:4px}</style></head><body><h2>${esc(title)}</h2><p>${body}</p></body></html>`,
      { status, headers: { "Content-Type": "text/html; charset=utf-8" } }
    );
    const oauthErr = url.searchParams.get("error");
    if (oauthErr) {
      const desc = url.searchParams.get("error_description") || oauthErr;
      return htmlPage("Otorisasi MCP Dibatalkan", esc(desc), 400);
    }
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || !state) {
      return htmlPage("Callback OAuth Tidak Lengkap", "Parameter <code>code</code> dan <code>state</code> wajib ada.", 400);
    }
    try {
      const { completeMcpOAuth } = await import("../mcp/oauth.js");
      const { getActiveMcpManager } = await import("../mcp/manager.js");
      const mgr = env?.MCP_MANAGER || getActiveMcpManager();
      const done = await completeMcpOAuth({ code, state, env, store: mgr?.getOAuthStore?.() });
      let toolCount = 0;
      if (mgr) {
        const statuses = await mgr.reload();
        toolCount = statuses.find((s) => s.name === done.serverName)?.toolCount || 0;
      }
      if (env.TELEGRAM_BOT_TOKEN && done.chatId) {
        await sendTelegramMessage(
          env.TELEGRAM_BOT_TOKEN,
          done.chatId,
          `MCP *${done.serverName}* berhasil terhubung! (${toolCount} tool aktif)`,
        );
      }
      if (env?.DB && done.chatId) {
        await addHistory(env, done.chatId, [{
          role: "model",
          parts: [{ text: `MCP ${done.serverName} berhasil terhubung! (${toolCount} tool aktif)` }],
        }]).catch(() => {});
      }
      return htmlPage(
        "MCP Berhasil Terhubung",
        `Server <code>${esc(done.serverName)}</code> sudah terautentikasi (${toolCount} tool aktif). Kamu boleh menutup halaman ini dan kembali ke Telegram.`,
        200,
      );
    } catch (err) {
      return htmlPage("Gagal Menghubungkan MCP", esc(err?.message || "State tidak valid atau kedaluwarsa."), 400);
    }
  }

  // Endpoint Browser Companion Extension (SSE + result + stop), memakai Bearer pairing token per chat.
  if (path.startsWith("/api/browser/")) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Cocoa-Browser, X-Cocoa-Version",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    };
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const { getBrowserBridge, verifyBrowserToken, revokeBrowserAutoSession } = await import("../browser/bridge.js");
    const authHeader = String(request.headers.get("Authorization") || "");
    const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
    const auth = await verifyBrowserToken(env, bearer);
    if (!auth) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    const bridge = env?.BROWSER_BRIDGE || getBrowserBridge();

    if (path === "/api/browser/events" && request.method === "GET") {
      const { stream } = bridge.openStream(auth.chatId, {
        browser: request.headers.get("x-cocoa-browser") || "Chrome/Brave",
        version: request.headers.get("x-cocoa-version") || "1.0",
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          ...corsHeaders,
        },
      });
    }

    if (path === "/api/browser/result" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      if (!body || !body.id) {
        return new Response(JSON.stringify({ error: "id wajib diisi" }), {
          status: 400,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
      const matched = bridge.submitResult(auth.chatId, body);
      return new Response(JSON.stringify({ ok: true, matched }), {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    if (path === "/api/browser/stop" && request.method === "POST") {
      bridge.abortSession(auth.chatId, "browser_stop_button");
      await revokeBrowserAutoSession(env, auth.chatId).catch(() => {});
      const { cancelActiveRun } = await import("../agent/active-runs.js");
      cancelActiveRun(auth.chatId);
      if (env.TELEGRAM_BOT_TOKEN) {
        await sendTelegramMessage(
          env.TELEGRAM_BOT_TOKEN,
          auth.chatId,
          "🛑 Aksi browser dihentikan dari tombol Stop di ekstensi Chrome/Brave.",
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    if (path === "/api/browser/approval" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const approvalId = String(body?.approvalId || "").trim();
      const decision = String(body?.decision || "").trim();
      if (!approvalId || !["approve", "approve_session", "deny"].includes(decision)) {
        return new Response(JSON.stringify({ error: "approvalId & decision wajib valid" }), {
          status: 400,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
      const { resumeApprovalDecision } = await import("../agent/approval-resume.js");
      const job = resumeApprovalDecision({
        env,
        chatId: auth.chatId,
        approvalId,
        decision,
        source: "browser",
      });
      if (ctx?.waitUntil) {
        ctx.waitUntil(job);
      } else {
        await job;
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    if (path === "/api/browser/ping" && request.method === "GET") {
      bridge.touch(auth.chatId);
      return new Response(JSON.stringify({ ok: true, status: bridge.getStatus(auth.chatId) }), {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    });
  }

  // Semua endpoint /api/* lain hanya untuk GHA runner & admin (fail-closed).
  if (!isAuthorizedRequest(request, env)) {
    return new Response("Unauthorized", { status: 401 });
  }

  // Smoke test production (tanpa efek ke user). ?deep=1 menambah 1 panggilan LLM.
  if (path === "/api/selftest") {
    const { runSelftest } = await import("../agent/selftest.js");
    const report = await runSelftest(env, {
      deep: url.searchParams.get("deep") === "1",
      features: url.searchParams.get("features") === "1",
    });
    return new Response(JSON.stringify(report, null, 2), {
      status: report.ok ? 200 : 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (path === "/api/runner-callback") {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }


    try {
      const body = await request.json();
      const { chat_id, type, data } = body;

      if (!chat_id) {
        return new Response("Missing chat_id", { status: 400 });
      }

      switch (type) {
        case "task_update": {
          if (data.task_id && data.status) {
            await updateTaskStatus(env, chat_id, data.task_id, data.status);
          }
          break;
        }
        case "memory": {
          if (data.key && data.value) {
            await setMemory(env, chat_id, data.key, data.value);
          }
          break;
        }
        case "analysis_result": {
          let analysis = data.analysis || "gak ada hasil analisis.";
          const repo = data.repo || "";
          const header = `**Analisis Repo: ${repo}**\n\n`;
          const maxLen = 4000;
          if (analysis.length + header.length > maxLen) {
            analysis = analysis.substring(0, maxLen - header.length - 100) + `\n\n... *(laporan dipotong, terlalu panjang)*`;
          }
          const msg = header + analysis;
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chat_id, msg);

          await deleteMemoriesByPrefix(env, chat_id, "last_analysis_");
          const memoryKey = `last_analysis_${(repo || "unknown").replace(/[^a-zA-Z0-9_]/g, "_")}`;
          const truncated = analysis.length > 2500 ? analysis.substring(0, 2500) + "\n\n... (truncated)" : analysis;
          await setMemory(env, chat_id, memoryKey, truncated);
          await setMemory(env, chat_id, "last_analysis_repo", repo);
          break;
        }
        case "workflow_result": {
          await deleteMemoriesByPrefix(env, chat_id, "workflow_");
          if (data.status) {
            await setMemory(env, chat_id, "workflow_status", data.status);
          }
          if (data.pr_url) {
            await setMemory(env, chat_id, "workflow_pr_url", data.pr_url);
          }
          if (data.branch) {
            await setMemory(env, chat_id, "workflow_branch", data.branch);
          }
          if (data.error) {
            const errTrunc = data.error.length > 1500 ? data.error.substring(0, 1500) + "\n\n...(truncated)" : data.error;
            await setMemory(env, chat_id, "workflow_error", errTrunc);
          }

          let notif = "";
          if (data.status === "success") {
            notif = `selesai! PR: ${data.pr_url || "gak tau"}`;
          } else if (data.status === "no_changes") {
            notif = "selesai! gak ada perubahan yang diperlukan.";
          } else {
            notif = `duh error: ${(data.error || "gak tau kenapa").substring(0, 300)}`;
          }
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chat_id, notif);
          break;
        }
        default:
          return new Response("Unknown type", { status: 400 });
      }

      return new Response("OK", { status: 200 });
    } catch (e) {
      console.error("API callback error:", e);
      return new Response("Bad Request", { status: 400 });
    }
  }

  if (path === "/api/context" || path.startsWith("/api/context/")) {
    const contextId = path.startsWith("/api/context/") ? path.split("/api/context/")[1] : null;

    if (request.method === "GET" && contextId) {
      const ctx = await getGHAContext(env, contextId);
      if (!ctx) {
        return new Response("Not Found", { status: 404 });
      }
      await consumeGHAContext(env, contextId);
      return new Response(JSON.stringify(ctx), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "PUT" && contextId) {
      const body = await request.json();
      await saveGHAContext(env, { id: contextId, ...body });
      return new Response("OK", { status: 200 });
    }

    return new Response("Method Not Allowed", { status: 405 });
  }

  if (path === "/api/memory" || path.startsWith("/api/memory/")) {

    if (request.method === "POST") {
      const body = await request.json();
      const { chat_id, key, value } = body;
      if (chat_id && key && value) {
        await setMemory(env, chat_id, key, value);
        return new Response("OK", { status: 200 });
      }
      return new Response("Missing fields", { status: 400 });
    }

    if (request.method === "GET" && path.startsWith("/api/memory/")) {
      const parts = path.split("/");
      const chatId = parts[3];
      const key = parts.slice(4).join("/");
      if (chatId && key) {
        const value = await getMemory(env, chatId, key);
        return new Response(JSON.stringify({ key, value }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Missing params", { status: 400 });
    }

    return new Response("Method Not Allowed", { status: 405 });
  }

  if (path.startsWith("/api/history/")) {

    const chatId = path.slice("/api/history/".length);
    if (!chatId) {
      return new Response("Missing chatId", { status: 400 });
    }

    try {
      const history = await getHistory(env, chatId);
      return new Response(JSON.stringify(history), {
        headers: { "Content-Type": "application/json" },
      });
    } catch (e) {
      console.error("History fetch error:", e);
      return new Response(JSON.stringify({ error: e.message }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  return new Response("Not Found", { status: 404 });
}
