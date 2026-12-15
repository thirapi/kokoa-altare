import { describe, it, expect, vi, beforeEach } from "vitest";
import { registerActiveRun, enqueueSteering, drainSteering, cancelActiveRun, hasActiveRun } from "../src/agent/active-runs.js";
import { runAgentLoop } from "../src/handlers/message.js";
import { createTracer } from "../src/agent/trace.js";

function kvMemory() {
  const store = new Map();
  return {
    get: async (k) => (store.has(k) ? store.get(k) : null),
    put: async (k, v) => { store.set(k, v); },
    delete: async (k) => { store.delete(k); },
  };
}

describe("mid-run steering", () => {
  beforeEach(() => {
    cancelActiveRun("chat-steer-1");
  });

  it("enqueueSteering hanya aktif saat run berjalan dan drainSteering mengosongkan antrean", () => {
    expect(enqueueSteering("chat-steer-1", "ubah ke vitest")).toBe(false);
    const run = registerActiveRun("chat-steer-1");
    expect(hasActiveRun("chat-steer-1")).toBe(true);
    expect(enqueueSteering("chat-steer-1", "pakai vitest")).toBe(true);
    expect(enqueueSteering("chat-steer-1", "  ")).toBe(false);
    expect(run.drainSteering()).toEqual(["pakai vitest"]);
    expect(drainSteering("chat-steer-1")).toEqual([]);
    run.cleanup();
    expect(hasActiveRun("chat-steer-1")).toBe(false);
  });

  it("runAgentLoop menyuntikkan arahan steering yang masuk selama generasi jawaban akhir", async () => {
    const run = registerActiveRun("chat-steer-2");
    const tracer = createTracer();
    const calls = [];
    const callAI = vi.fn(async (_model, _key, contents) => {
      calls.push(contents.map((c) => ({ role: c.role, text: c.parts?.map((p) => p.text).join(" ") })));
      if (calls.length === 1) {
        // User mengirim steering saat LLM sedang memproses jawaban pertama.
        enqueueSteering("chat-steer-2", "jangan pakai jest, pakai node:test aja");
        return { candidates: [{ content: { role: "model", parts: [{ text: "rencana awal pakai jest" }] } }] };
      }
      return { candidates: [{ content: { role: "model", parts: [{ text: "oke siap, ganti ke node:test!" }] } }] };
    });

    const env = { CHAT_HISTORY: kvMemory() };
    const contents = [{ role: "user", parts: [{ text: "pilihkan test runner" }] }];
    const res = await runAgentLoop(
      contents, env, "chat-steer-2", "pilihkan test runner",
      [{ name: "mock", keys: ["k"], models: ["m"], callAI }], [], Date.now(),
      { tracer, drainSteering: () => run.drainSteering() }
    );
    run.cleanup();

    expect(calls).toHaveLength(2);
    expect(res.finalText).toBe("oke siap, ganti ke node:test!");
    expect(calls[1].some((m) => m.text?.includes("node:test aja"))).toBe(true);
    expect(tracer.events.some((e) => e.kind === "steer" && e.note.includes("node:test"))).toBe(true);
  });
});
