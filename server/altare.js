// Host Altare: menjalankan kode Worker (src/index.js) APA ADANYA di Node, dengan
// D1/KV digantikan SQLite lokal (server/sqlite-bindings.js). Altare = otak utama bot:
// webhook Telegram (diteruskan Worker Cloudflare), semua agent loop, riwayat, memori,
// reminder (cron tiap menit di sini), dan callback GitHub Actions.
//
// Bedanya dengan Cloudflare Worker hanya lewat env: batas waktu loop, panjang riwayat,
// dan TTL lock dinaikkan (lihat ALTARE_DEFAULTS). Tidak ada tool shell: jalur ini sama
// dengan jalur Worker (runCommand hanya ada di agent-server.js / GitHub Actions).
import http from "node:http";
import { readFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import worker from "../src/index.js";
import { openDatabase, createD1, createKV } from "./sqlite-bindings.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;

// Nilai bawaan host Altare (bisa ditimpa /etc/kokoa-altare/env).
export const ALTARE_DEFAULTS = {
  EXECUTION_TIMEOUT_MS: "600000",      // agent loop maks 10 menit (Worker: 23 detik)
  AGENT_ITERATION_TIMEOUT_MS: "90000", // satu langkah model/tool maks 90 detik (Worker: 5 detik)
  MAX_AGENT_ITERATIONS: "80",
  MAX_HISTORY: "40",                   // pesan riwayat per chat (Worker: 10)
  LOCK_TTL_SECONDS: "660",             // > EXECUTION_TIMEOUT_MS + pengiriman
  PROVIDER_REQUEST_TIMEOUT_MS: "60000", // satu request ke provider AI (Worker: 25 detik)
};

// URL runtime jarak jauh tidak boleh aktif di sini: Altare sendiri yang mengerjakan.
const FORBIDDEN_KEYS = ["ALTARE_AGENT_URL", "ALTARE_GATEWAY_URL", "VERCEL_AGENT_URL", "HF_SPACES_URL"];

// JSONC -> JSON: buang komentar // dan /* */ di luar string (URL "https://..." aman).
export function stripJsonComments(text) {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === "\\") { out += n ?? ""; i++; } else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "/" && n === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; continue; }
    if (c === "/" && n === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i++; continue; }
    out += c;
  }
  return out;
}

// vars di wrangler.jsonc = satu sumber konfigurasi (persona, model, urutan provider).
export function loadWranglerVars(path = join(ROOT, "wrangler.jsonc")) {
  const cfg = JSON.parse(stripJsonComments(readFileSync(path, "utf8")));
  return cfg.vars || {};
}

export function buildAltareEnv({ vars = {}, processEnv = {}, db }) {
  const env = { ...vars, ...ALTARE_DEFAULTS };
  for (const [k, v] of Object.entries(processEnv)) {
    if (typeof v === "string" && v !== "") env[k] = v;
  }
  for (const k of FORBIDDEN_KEYS) delete env[k];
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
  const ctx = {
    waitUntil(p) {
      const t = Promise.resolve(p).catch((e) => log.error("[altare] background error:", e?.message || e));
      background.add(t);
      t.finally(() => background.delete(t));
    },
    passThroughOnException() {},
  };

  const health = () => ({ status: draining ? "draining" : "ok", runtime: "altare", background: background.size });

  const server = http.createServer(async (req, res) => {
    try {
      const path = new URL(req.url, "http://localhost").pathname;
      if (req.method === "GET" && path === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(health()));
      }
      if (draining) {
        // Telegram akan mengulang webhook yang gagal; Worker gateway akan memproses sendiri.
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
      const out = Buffer.from(await response.arrayBuffer());
      const outHeaders = {};
      response.headers.forEach((v, k) => { outHeaders[k] = v; });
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
    await new Promise((r) => server.close(() => r()));
    await Promise.race([
      Promise.allSettled([...background]),
      new Promise((r) => setTimeout(r, timeoutMs).unref?.()),
    ]);
    return background.size;
  }

  return { server, ctx, runCron, drain, health, background };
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
  const pe = process.env;
  const dataDir = pe.KOKOA_DATA_DIR || "/var/lib/kokoa-altare";
  mkdirSync(dataDir, { recursive: true });
  const db = openDatabase(join(dataDir, "kokoa.db"));
  db.exec(readFileSync(join(ROOT, "src/db/schema.sql"), "utf8")); // idempoten (IF NOT EXISTS)
  const env = buildAltareEnv({ vars: loadWranglerVars(), processEnv: pe, db });
  if (!env.RUNNER_SECRET || env.RUNNER_SECRET.length < 16) console.error("[altare] RUNNER_SECRET belum diset");
  if (!env.TELEGRAM_BOT_TOKEN) console.error("[altare] TELEGRAM_BOT_TOKEN belum diset");

  const port = Number(pe.PORT) || 8090;
  const host = pe.HOST || "127.0.0.1"; // publik hanya lewat cloudflared
  const app = createAltareHost({ env });
  app.server.listen(port, host, () => console.log(`[altare] listen di http://${host}:${port} (publik: ${env.WORKER_URL || "-"})`));

  // Cron tiap awal menit (seperti trigger "* * * * *" di Cloudflare).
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
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}
