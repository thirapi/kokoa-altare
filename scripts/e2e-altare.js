// Uji end-to-end host Altare di laptop: server native + SQLite in-memory + model AI
// SUNGGUHAN, sedangkan Telegram dicegat (tidak ada pesan terkirim; balasan dicatat).
//
//   node scripts/e2e-altare.js --keys /path/ke/.env [--only nama1,nama2]
//
// File --keys dibaca untuk GEMINI_API_KEY(S), GROQ_API_KEY, CEREBRAS_API_KEY,
// OPENROUTER_API_KEY. Nilainya tidak pernah dicetak.
import { readFileSync } from "node:fs";
import { createAltareHost, buildAltareEnv, loadAppConfig } from "../server/altare.js";
import { openDatabase } from "../server/sqlite-bindings.js";

const args = process.argv.slice(2);
const arg = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const keysPath = arg("--keys");
if (!keysPath) { console.error("pakai: node scripts/e2e-altare.js --keys <file .env>"); process.exit(2); }
const only = arg("--only")?.split(",");

function parseDotenv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    if (v) out[m[1]] = v; // nilai terakhir menang, kosong diabaikan
  }
  return out;
}
const dot = parseDotenv(readFileSync(keysPath, "utf8"));
const keys = {
  GEMINI_API_KEYS: dot.GEMINI_API_KEYS || dot.GEMINI_API_KEY,
  NVIDIA_API_KEY: dot.NVIDIA_API_KEY,
  GROQ_API_KEY: dot.GROQ_API_KEY,
  CEREBRAS_API_KEY: dot.CEREBRAS_API_KEY,
  OPENROUTER_API_KEY: dot.OPENROUTER_API_KEY,
};
for (const k of Object.keys(keys)) if (!keys[k]) delete keys[k];
console.log("provider tersedia:", Object.keys(keys).join(", ") || "(tidak ada)");

// ---- Telegram tiruan: semua request ke api.telegram.org dicatat, sisanya fetch asli ----
const realFetch = globalThis.fetch;
const sent = [];
let msgId = 1000;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input?.url || input);
  if (!url.startsWith("https://api.telegram.org/")) return realFetch(input, init);
  const method = url.split("/").pop().split("?")[0];
  let body = {};
  try { body = typeof init.body === "string" ? JSON.parse(init.body) : {}; } catch { /* form-data */ }
  sent.push({ method, body, at: Date.now() });
  const result = method === "getMe" ? { id: 1, is_bot: true, username: "kokoa_e2e_bot" }
    : method === "getFile" ? { file_path: "x" } : { message_id: ++msgId, chat: { id: 5 } };
  return new Response(JSON.stringify({ ok: true, result }), { headers: { "Content-Type": "application/json" } });
};

const db = openDatabase(":memory:");
db.exec(readFileSync(new URL("../src/db/schema.sql", import.meta.url), "utf8"));
const env = buildAltareEnv({
  vars: loadAppConfig(),
  processEnv: {
    ...keys,
    GROQ_ENABLED: keys.GROQ_API_KEY ? "true" : "false",
    TELEGRAM_BOT_TOKEN: "000:E2E",
    TELEGRAM_TRANSPORT: "webhook",
    ALLOWED_USER_ID: "5",
    RUNNER_SECRET: "e2e-runner-secret-0123456789",
    WORKER_URL: "http://127.0.0.1",
    BOT_USERNAME: "kokoa_e2e_bot",
  },
  db,
});
const host = createAltareHost({ env, publicOrigin: "http://127.0.0.1" });
await new Promise((r) => host.server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${host.server.address().port}`;

let updateId = 1;
let lastSay = 0;
async function say(text) {
  // Bot punya jeda anti-spam 3 detik per chat (RATE_LIMIT_SECONDS).
  const wait = lastSay + 3500 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastSay = Date.now();
  const update = { update_id: updateId++, message: {
    message_id: updateId, date: Math.floor(Date.now() / 1000), text,
    chat: { id: 5, type: "private" }, from: { id: 5, is_bot: false, first_name: "Tester" } } };
  const from = sent.length;
  const t0 = Date.now();
  const r = await realFetch(base, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(update) });
  if (r.status !== 200) throw new Error(`webhook HTTP ${r.status}`);
  await new Promise((r2) => setTimeout(r2, 50));
  while (host.background.size > 0) await new Promise((r2) => setTimeout(r2, 200));
  const replies = sent.slice(from).filter((s) => ["sendMessage", "editMessageText", "sendPhoto", "sendAudio"].includes(s.method));
  const lines = replies.map((s) => s.body.text || s.body.caption || `[${s.method}]`).filter((x) => !/sedang bekerja/.test(x));
  return { ms: Date.now() - t0, text: lines };
}

const strip = (s) => String(s).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
// Balasan error bot ("yah eror...", "kelamaan...") tidak boleh dihitung lulus.
const isErrorReply = (out) => out.some((o) => /yah eror|kelamaan|gak ada provider/i.test(strip(o.text.join(" "))) || o.text.length === 0);
const scenarios = [
  { name: "sapaan", steps: ["haii cocoa"] , check: (out) => out[0].text.length > 0 },
  { name: "memori lintas pesan", steps: ["tolong inget ya, nama panggilanku Pipiq dan aku suka kopi susu", "siapa nama panggilanku dan minuman favoritku?"],
    check: (out) => /pipiq/i.test(strip(out[1].text.join(" "))) },
  { name: "reminder tersimpan", steps: ["ingetin aku minum air 30 menit lagi ya"],
    check: () => db.prepare("SELECT COUNT(*) AS n FROM reminders").get().n > 0 },
  { name: "riset web (> 23 detik boleh)", steps: ["cari di web: apa itu Cloudflare Workers dan batas CPU time-nya di free plan? jawab singkat + sumber"],
    check: (out) => strip(out[0].text.join(" ")).length > 80 },
];

let failed = 0;
for (const sc of scenarios) {
  if (only && !only.includes(sc.name)) continue;
  const out = [];
  for (const step of sc.steps) {
    const res = await say(step);
    out.push(res);
    console.log(`\n▶ ${step}\n  ⏱ ${(res.ms / 1000).toFixed(1)}s\n  ◀ ${strip(res.text.join(" | ")).slice(0, 400) || "(tidak ada balasan)"}`);
  }
  let ok = false;
  try { ok = !isErrorReply(out) && !!sc.check(out); } catch (e) { console.log("  cek error:", e.message); }
  console.log(`  ${ok ? "✅ LULUS" : "❌ GAGAL"}: ${sc.name}`);
  if (!ok) failed++;
}

// Cron Altare mengirim reminder yang jatuh tempo (tanpa AI).
if (!only || only.includes("cron reminder")) {
  const now = Math.floor(Date.now() / 1000);
  db.prepare("INSERT INTO reminders (chat_id, title, trigger_at) VALUES ('5', 'tes cron e2e', ?)").run(now - 1);
  const from = sent.length;
  await host.runCron(Date.now());
  const ok = sent.slice(from).some((x) => x.method === "sendMessage" && /tes cron e2e/.test(x.body.text || ""));
  console.log(`\n  ${ok ? "✅ LULUS" : "❌ GAGAL"}: cron reminder`);
  if (!ok) failed++;
}

const traces = db.prepare("SELECT runtime, status, duration_ms FROM task_traces ORDER BY rowid").all();
console.log("\ntrace:", traces.map((t) => `${t.runtime}/${t.status}/${Math.round(t.duration_ms / 1000)}s`).join("  "));
await host.drain(1000);
process.exit(failed ? 1 : 0);
