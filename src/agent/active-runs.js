// Registri tugas yang sedang berjalan per chatId (in-memory di server Altare).
// Memungkinkan /cancel membatalkan agent loop secara langsung lewat AbortSignal.

const activeRuns = new Map();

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
    prev.abort(new RunCancelledError("digantikan tugas baru"));
  }
  const controller = new AbortController();
  activeRuns.set(key, controller);
  return {
    controller,
    signal: controller.signal,
    cleanup() {
      if (activeRuns.get(key) === controller) {
        activeRuns.delete(key);
      }
    },
  };
}

export function cancelActiveRun(chatId) {
  const key = String(chatId);
  const controller = activeRuns.get(key);
  if (!controller) return false;
  activeRuns.delete(key);
  controller.abort(new RunCancelledError("dibatalkan user lewat /cancel"));
  return true;
}

export function hasActiveRun(chatId) {
  return activeRuns.has(String(chatId));
}
