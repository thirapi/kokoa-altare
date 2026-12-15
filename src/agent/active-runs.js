// Registri tugas yang sedang berjalan per chatId (in-memory di server Altare).
// Memungkinkan /cancel membatalkan agent loop secara langsung lewat AbortSignal,
// dan menyalurkan pesan steering di tengah eksekusi (mid-run steering).

const activeRuns = new Map();
const MAX_STEERING_QUEUE = 10;

export class RunCancelledError extends Error {
  constructor(message = "tugas dibatalkan oleh user") {
    super(message);
    this.name = "RunCancelledError";
    this.code = "RUN_CANCELLED";
  }
}

export function registerActiveRun(chatId) {
  const key = String(chatId);
  const prev = activeRuns.get(key);
  if (prev) {
    prev.controller.abort(new RunCancelledError("digantikan tugas baru"));
  }
  const entry = {
    controller: new AbortController(),
    steeringQueue: [],
  };
  activeRuns.set(key, entry);
  return {
    controller: entry.controller,
    signal: entry.controller.signal,
    drainSteering() {
      return drainSteering(key);
    },
    cleanup() {
      if (activeRuns.get(key) === entry) {
        activeRuns.delete(key);
      }
    },
  };
}

export function enqueueSteering(chatId, text) {
  const entry = activeRuns.get(String(chatId));
  const clean = String(text || "").trim();
  if (!entry || !clean) return false;
  if (entry.steeringQueue.length >= MAX_STEERING_QUEUE) {
    entry.steeringQueue.shift();
  }
  entry.steeringQueue.push(clean);
  return true;
}

export function drainSteering(chatId) {
  const entry = activeRuns.get(String(chatId));
  if (!entry || entry.steeringQueue.length === 0) return [];
  return entry.steeringQueue.splice(0, entry.steeringQueue.length);
}

export function cancelActiveRun(chatId) {
  const key = String(chatId);
  const entry = activeRuns.get(key);
  if (!entry) return false;
  activeRuns.delete(key);
  entry.controller.abort(new RunCancelledError("dibatalkan user lewat /cancel"));
  return true;
}

export function hasActiveRun(chatId) {
  return activeRuns.has(String(chatId));
}
