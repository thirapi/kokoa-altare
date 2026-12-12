// Batas waktu per runtime jarak jauh, dipakai bersama oleh server Altare (berapa lama
// agent loop boleh jalan) dan Worker (kapan lock kedaluwarsa & kapan watchdog menyerah).

// Altare = server sendiri (supervisord), tidak ada maxDuration platform. Tetap dibatasi
// supaya tugas macet tidak memegang lock chat & slot job selamanya.
export const ALTARE_EXECUTION_TIMEOUT_MS = 15 * 60 * 1000;
// Vercel: maxDuration 300 detik, loop berhenti di 270 detik.
export const VERCEL_EXECUTION_TIMEOUT_MS = 270000;

// Waktu untuk mengantar hasil ke Worker setelah loop selesai (retry deliverToWorker).
const DELIVERY_GRACE_SECONDS = 120;

export function altareTimeoutMs(env = {}) {
  const n = Number(env.ALTARE_EXECUTION_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 60000 ? n : ALTARE_EXECUTION_TIMEOUT_MS;
}

// Umur maksimal tugas (detik) sebelum watchdog menganggapnya mati.
export function staleAfterSeconds(runtime, env = {}) {
  if (runtime === "altare") return Math.ceil(altareTimeoutMs(env) / 1000) + DELIVERY_GRACE_SECONDS;
  return 360; // Vercel 300 detik + pengantaran (nilai lama)
}

// TTL lock chat selama ada runtime jarak jauh: harus >= umur tugas terlama yang mungkin.
export function remoteLockTtlSeconds(env = {}) {
  return env.ALTARE_AGENT_URL ? staleAfterSeconds("altare", env) : 330;
}
