// Runtime Altare: server Node biasa (dijalankan supervisord di server Altare) yang
// menerima job agent dari Worker dengan protokol yang sama seperti Vercel (api/agent.js):
//   POST /api/agent  (Bearer RUNNER_SECRET) -> 202, agent loop jalan di latar,
//                    hasil dikirim ke Worker lewat POST /api/agent-result.
//   GET  /api/agent, /health -> status (dipakai selftest Worker).
//
// Bedanya dengan Vercel: tidak ada maxDuration platform (batas loop ALTARE_EXECUTION_TIMEOUT_MS,
// default 15 menit) dan proses hidup terus. Server ini TIDAK menyimpan key provider:
// Worker meneruskannya per job, persis seperti ke Vercel. Tool shell (runCommand/cloneRepo)
// tidak tersedia di jalur ini; server Altare berbagi container dengan service lain
// (proot tanpa isolasi user), jadi eksekusi kode tetap di GitHub Actions.
import http from "node:http";
import { pathToFileURL } from "node:url";
import { isAuthorizedHeader } from "../src/utils/auth.js";
import { executeRemoteJob, deliverToWorker } from "../src/agent/remote-job.js";
import { altareTimeoutMs } from "../src/agent/runtime-limits.js";

export const DEFAULT_MAX_JOBS = 2;          // CPU cuma 1,25 core, berbagi dengan service lain
export const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024; // riwayat + media base64 dari Telegram

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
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
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createAltareServer({
  env = process.env,
  maxJobs = Number(env.ALTARE_MAX_JOBS) || DEFAULT_MAX_JOBS,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  executeJob = executeRemoteJob,
  deliver = deliverToWorker,
  log = console,
} = {}) {
  const running = new Set();
  let draining = false;

  const health = () => ({ status: draining ? "draining" : "ok", runtime: "altare", running: running.size, maxJobs });

  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    if (req.method === "GET" && (path === "/health" || path === "/api/agent" || path === "/")) {
      return sendJson(res, 200, health());
    }
    if (path !== "/api/agent") return sendJson(res, 404, { error: "Not Found" });
    if (req.method !== "POST") return sendJson(res, 405, { error: "Method Not Allowed" });
    if (!isAuthorizedHeader(req.headers.authorization, env)) {
      req.resume();
      return sendJson(res, 401, { error: "Unauthorized" });
    }
    // Penuh / sedang shutdown -> 503: Worker langsung mencoba runtime berikutnya (Vercel).
    if (draining || running.size >= maxJobs) {
      req.resume();
      return sendJson(res, 503, { error: draining ? "draining" : "busy", ...health() });
    }

    let job;
    try {
      const raw = await readBody(req, maxBodyBytes);
      job = JSON.parse(raw || "{}");
    } catch (e) {
      return sendJson(res, e.status || 400, { error: e.status ? e.message : "JSON tidak valid" });
    }
    const workerUrl = job.workerUrl || env.WORKER_URL;
    if (!job.chatId || !workerUrl) return sendJson(res, 400, { error: "Missing chatId/workerUrl" });
    // Cek ulang setelah body terbaca (bisa ada request lain yang masuk bersamaan).
    if (draining || running.size >= maxJobs) return sendJson(res, 503, { error: "busy", ...health() });

    const task = (async () => {
      const startedAt = Date.now();
      try {
        const data = await executeJob(job, env, { runtime: "altare", executionTimeout: altareTimeoutMs(env) });
        const ok = await deliver(workerUrl, env, job.chatId, data);
        log.log(`[altare] chat ${job.chatId} selesai ${Math.round((Date.now() - startedAt) / 1000)}s, terkirim=${ok}`);
      } catch (e) {
        log.error(`[altare] chat ${job.chatId} gagal:`, e?.message || e);
      }
    })();
    running.add(task);
    task.finally(() => running.delete(task));
    sendJson(res, 202, { status: "processing" });
  });

  // Berhenti menerima job baru, tunggu job berjalan selesai (maks timeoutMs), lalu tutup.
  async function drain(timeoutMs = 60000) {
    draining = true;
    await Promise.race([
      Promise.allSettled([...running]),
      new Promise((r) => setTimeout(r, timeoutMs).unref?.()),
    ]);
    await new Promise((r) => server.close(() => r()));
    return running.size;
  }

  return { server, drain, health, running };
}

// Dijalankan langsung: node server/altare.js
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const env = process.env;
  const port = Number(env.PORT) || 8090;
  const host = env.HOST || "127.0.0.1"; // publik hanya lewat cloudflared
  if (!env.RUNNER_SECRET || env.RUNNER_SECRET.length < 16) {
    console.error("[altare] RUNNER_SECRET belum diset (min 16 karakter); semua job akan ditolak");
  }
  const { server, drain } = createAltareServer({ env });
  server.listen(port, host, () => console.log(`[altare] listen di http://${host}:${port}`));
  let stopping = false;
  const stop = async (sig) => {
    if (stopping) return;
    stopping = true;
    // supervisord: stopwaitsecs harus > waktu tunggu ini.
    const graceMs = Number(env.ALTARE_DRAIN_MS) || 90000;
    console.log(`[altare] ${sig}: tunggu job berjalan maks ${graceMs / 1000}s`);
    const left = await drain(graceMs);
    if (left) console.warn(`[altare] ${left} job terputus saat shutdown (watchdog Worker akan memberi tahu user)`);
    process.exit(0);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}
