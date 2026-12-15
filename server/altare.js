// Host Altare: menjalankan bot Cocoa secara native di Node.js + SQLite lokal.
// Mendukung Telegram Long Polling (default) maupun Webhook HTTP, cron tiap menit,
// dan backup harian SQLite.
import http from "node:http";
import { setDefaultAutoSelectFamily } from "node:net";
import { readFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import worker from "../src/index.js";
import { openDatabase, createD1, createKV } from "./sqlite-bindings.js";
import { startTelegramPolling } from "./telegram-polling.js";
import { createMcpManager, setActiveMcpManager } from "../src/mcp/manager.js";
import { getBrowserBridge } from "../src/browser/bridge.js";
import { reloadPolicy } from "../src/agent/policy.js";
import { reloadExternalSkills } from "../src/agent/skills.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;

// Nilai bawaan host Altare (bisa ditimpa /etc/kokoa-altare/env).
export const ALTARE_DEFAULTS = {
  EXECUTION_TIMEOUT_MS: "1800000",      // agent loop maks 30 menit
  AGENT_ITERATION_TIMEOUT_MS: "180000", // satu langkah model/tool maks 3 menit
  MAX_AGENT_ITERATIONS: "120",
  MAX_HISTORY: "40",                    // pesan riwayat per chat
  LOCK_TTL_SECONDS: "1920",             // > EXECUTION_TIMEOUT_MS + pengiriman
  PROVIDER_REQUEST_TIMEOUT_MS: "55000",  // satu request ke provider AI (failover cepat)
  TELEGRAM_TRANSPORT: "polling",        // "polling" (default) atau "webhook"
};

// Konfigurasi non-rahasia aplikasi (persona, model, urutan provider).
export function loadAppConfig(path = join(ROOT, "config.json")) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function buildAltareEnv({ vars = {}, processEnv = {}, db }) {
  const env = { ...vars, ...ALTARE_DEFAULTS };
  for (const [k, v] of Object.entries(processEnv)) {
    if (typeof v === "string" && v !== "") env[k] = v;
  }
  env.IS_ALTARE = "1";
  env.DB = createD1(db);
  env.CHAT_HISTORY = createKV(db);
  return env;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("body terlalu besar"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function createAltareHost({
  env,
  app = worker,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  publicOrigin = env.WORKER_URL || "http://localhost",
  log = console,
} = {}) {
  const background = new Set();
  let draining = false;
  let poller = null;
  const ctx = {
    waitUntil(p) {
      const t = Promise.resolve(p).catch((e) => log.error("[altare] background error:", e?.message || e));
      background.add(t);
      t.finally(() => background.delete(t));
    },
    passThroughOnException() {},
  };

  const transportMode = () => (env.TELEGRAM_TRANSPORT === "webhook" ? "webhook" : "polling");
  const health = () => ({
    status: draining ? "draining" : "ok",
    runtime: "altare",
    transport: transportMode(),
    background: background.size,
  });

  async function dispatchUpdate(update) {
    if (draining) return;
    const headers = new Headers({ "Content-Type": "application/json" });
    if (env.TELEGRAM_WEBHOOK_SECRET) {
      headers.set("X-Telegram-Bot-Api-Secret-Token", env.TELEGRAM_WEBHOOK_SECRET);
    }
    const request = new Request(publicOrigin, {
      method: "POST",
      headers,
      body: JSON.stringify(update),
    });
    await app.fetch(request, env, ctx);
  }

  function startPolling(opts = {}) {
    if (poller || !env.TELEGRAM_BOT_TOKEN) return poller;
    poller = startTelegramPolling({
      token: env.TELEGRAM_BOT_TOKEN,
      kv: env.CHAT_HISTORY,
      onUpdate: dispatchUpdate,
      log,
      ...opts,
    });
    return poller;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const path = new URL(req.url, "http://localhost").pathname;
      if (req.method === "GET" && path === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(health()));
      }
      if (draining) {
        res.writeHead(503, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "draining" }));
      }
      const body = ["GET", "HEAD"].includes(req.method) ? undefined : await readBody(req, maxBodyBytes);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) v.forEach((x) => headers.append(k, x)); else if (v != null) headers.set(k, v);
      }
      // URL publik (bukan 127.0.0.1) supaya kode yang memakai new URL(request.url).origin benar.
      const request = new Request(new URL(req.url, publicOrigin), { method: req.method, headers, body });
      const response = await app.fetch(request, env, ctx);
      const outHeaders = {};
      response.headers.forEach((v, k) => { outHeaders[k] = v; });
      const isSse = String(response.headers.get("content-type") || "").toLowerCase().includes("text/event-stream");
      if (isSse && response.body) {
        res.writeHead(response.status, outHeaders);
        res.flushHeaders?.();
        const reader = response.body.getReader();
        const abortReader = () => { reader.cancel().catch(() => {}); };
        req.on("close", abortReader);
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.writableEnded && value?.length) {
              res.write(Buffer.from(value));
            }
          }
        } finally {
          req.off?.("close", abortReader);
          if (!res.writableEnded) res.end();
        }
        return;
      }
      const out = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, outHeaders);
      res.end(out);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(e.status || 500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: e.status ? e.message : "internal error" }));
      }
      if (!e.status) log.error("[altare] request error:", e);
    }
  });

  let cronRunning = false;
  async function runCron(scheduledTime = Date.now()) {
    if (cronRunning) return false; // jangan tumpuk kalau cron sebelumnya belum selesai
    cronRunning = true;
    try {
      await app.scheduled({ scheduledTime, cron: "* * * * *" }, env, ctx);
      return true;
    } catch (e) {
      log.error("[altare] cron error:", e?.message || e);
      return false;
    } finally {
      cronRunning = false;
    }
  }

  async function drain(timeoutMs = 60000) {
    draining = true;
    getBrowserBridge().closeAll();
    if (poller) {
      await poller.stop().catch((e) => log.error("[altare] poller stop error:", e?.message || e));
    }
    await new Promise((r) => server.close(() => r()));
    await Promise.race([
      Promise.allSettled([...background]),
      new Promise((r) => setTimeout(r, timeoutMs).unref?.()),
    ]);
    return background.size;
  }

  return { server, ctx, runCron, drain, health, background, dispatchUpdate, startPolling };
}

// Cadangan harian SQLite (VACUUM INTO = salinan konsisten walau sedang dipakai). Simpan 7.
export function backupDatabase(db, dir, keep = 7) {
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  const target = join(dir, `kokoa-${stamp}.db`);
  rmSync(target, { force: true });
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  const old = readdirSync(dir).filter((f) => /^kokoa-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().reverse().slice(keep);
  for (const f of old) rmSync(join(dir, f), { force: true });
  return target;
}

// Dijalankan langsung: node server/altare.js
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  setDefaultAutoSelectFamily?.(false);
  const pe = process.env;
  const dataDir = pe.KOKOA_DATA_DIR || "/var/lib/kokoa-altare";
  mkdirSync(dataDir, { recursive: true });
  const db = openDatabase(join(dataDir, "kokoa.db"));
  db.exec(readFileSync(join(ROOT, "src/db/schema.sql"), "utf8")); // idempoten (IF NOT EXISTS)
  const env = buildAltareEnv({ vars: loadAppConfig(), processEnv: pe, db });
  if (!env.RUNNER_SECRET || env.RUNNER_SECRET.length < 16) console.error("[altare] RUNNER_SECRET belum diset");
  if (!env.TELEGRAM_BOT_TOKEN) console.error("[altare] TELEGRAM_BOT_TOKEN belum diset");

  const policyStatus = reloadPolicy(pe.POLICY_CONFIG_PATH || "/etc/kokoa-altare/policy.json");
  if (policyStatus.loaded) {
    console.log(`[Policy] aktif: ${policyStatus.ruleCount} aturan, ${policyStatus.preHookCount} pre / ${policyStatus.postHookCount} post hook`);
  }
  const skillStatus = reloadExternalSkills(pe.SKILLS_DIR || "/etc/kokoa-altare/skills");
  if (skillStatus.loaded > 0) {
    console.log(`[Skills] termuat ${skillStatus.loaded} skill eksternal dari ${skillStatus.dir}`);
  }

  const mcpManager = createMcpManager({
    configPath: pe.MCP_CONFIG_PATH || "/etc/kokoa-altare/mcp.json",
    oauthStorePath: pe.MCP_OAUTH_STORE_PATH || join(dataDir, "mcp-oauth.json"),
    env: pe,
  });
  setActiveMcpManager(mcpManager);
  env.MCP_MANAGER = mcpManager;
  mcpManager.init().then((statuses) => {
    if (statuses.length > 0) {
      const okCount = statuses.filter((s) => s.connected).length;
      console.log(`[MCP] aktif: ${okCount}/${statuses.length} server (${mcpManager.getToolCount()} tool)`);
    }
  }).catch((e) => console.error("[MCP] init error:", e?.message || e));

  const port = Number(pe.PORT) || 8090;
  const host = pe.HOST || "127.0.0.1"; // publik hanya lewat cloudflared
  const app = createAltareHost({ env });
  app.server.listen(port, host, () => {
    const mode = env.TELEGRAM_TRANSPORT === "webhook" ? "webhook" : "polling";
    console.log(`[altare] listen di http://${host}:${port} (transport: ${mode}, publik: ${env.WORKER_URL || "-"})`);
    if (mode === "polling" && env.TELEGRAM_BOT_TOKEN) {
      app.startPolling();
    }
  });

  // Cron tiap awal menit.
  const tick = () => {
    app.runCron(Date.now());
    setTimeout(tick, 60000 - (Date.now() % 60000)).unref();
  };
  setTimeout(tick, 60000 - (Date.now() % 60000)).unref();

  const backupDir = pe.KOKOA_BACKUP_DIR || "/var/backups/kokoa-altare";
  const housekeeping = () => {
    try { env.CHAT_HISTORY.sweep(); } catch (e) { console.error("[altare] sweep KV:", e.message); }
    try { backupDatabase(db, backupDir); } catch (e) { console.error("[altare] backup:", e.message); }
  };
  housekeeping();
  setInterval(housekeeping, 24 * 3600 * 1000).unref();

  let stopping = false;
  const stop = async (sig) => {
    if (stopping) return;
    stopping = true;
    const graceMs = Number(pe.ALTARE_DRAIN_MS) || 90000; // supervisord stopwaitsecs harus lebih besar
    console.log(`[altare] ${sig}: tunggu pekerjaan berjalan maks ${graceMs / 1000}s`);
    const left = await app.drain(graceMs);
    if (left) console.warn(`[altare] ${left} pekerjaan terputus saat shutdown`);
    await mcpManager.close().catch(() => {});
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}
