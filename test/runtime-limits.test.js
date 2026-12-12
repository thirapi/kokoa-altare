import { describe, it, expect } from "vitest";
import { altareTimeoutMs, staleAfterSeconds, remoteLockTtlSeconds } from "../src/agent/runtime-limits.js";

describe("runtime-limits", () => {
  it("batas Altare default 15 menit, bisa diatur, nilai ngawur diabaikan", () => {
    expect(altareTimeoutMs({})).toBe(900000);
    expect(altareTimeoutMs({ ALTARE_EXECUTION_TIMEOUT_MS: "1200000" })).toBe(1200000);
    expect(altareTimeoutMs({ ALTARE_EXECUTION_TIMEOUT_MS: "5" })).toBe(900000);
    expect(altareTimeoutMs({ ALTARE_EXECUTION_TIMEOUT_MS: "abc" })).toBe(900000);
  });

  it("watchdog: Vercel 6 menit, Altare batas loop + 2 menit", () => {
    expect(staleAfterSeconds("vercel")).toBe(360);
    expect(staleAfterSeconds("altare")).toBe(1020);
  });

  it("lock chat cukup lama untuk tugas Altare terlama", () => {
    expect(remoteLockTtlSeconds({ VERCEL_AGENT_URL: "x" })).toBe(330);
    expect(remoteLockTtlSeconds({ ALTARE_AGENT_URL: "x" })).toBe(1020);
  });
});
