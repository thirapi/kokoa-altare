import { describe, it, expect, vi } from "vitest";

vi.mock("../src/db/index.js", async () => {
  const fn = () => vi.fn(async () => {});
  return {
    setMemory: fn(), getMemory: fn(), deleteMemory: fn(), getAllMemories: vi.fn(async () => []), getRecentMemories: vi.fn(async () => []),
    addTask: fn(), getTasks: vi.fn(async () => []), updateTaskStatus: fn(), createTasks: fn(), clearTasks: fn(),
    addReminder: fn(), getReminders: vi.fn(async () => []), deleteReminder: fn(),
  };
});
vi.mock("../src/services/github.js", () => ({ callGitHubAPI: vi.fn() }));
vi.mock("../src/services/telegram.js", () => ({ sendTelegramMessage: vi.fn(), sendTelegramPhoto: vi.fn(), sendTelegramAudio: vi.fn(), getTelegramUserInfo: vi.fn() }));

import {
  semanticMemoryAvailable, indexMemory, searchMemories, forgetMemoryVector, memoryVectorId, relevantMemoriesBlock,
} from "../src/agent/semantic-memory.js";
import { executeTool } from "../src/tools/executor.js";

describe("memori semantik (stub non-Vectorize)", () => {
  it("semanticMemoryAvailable false & helper vektor no-op tanpa crash", async () => {
    expect(semanticMemoryAvailable({})).toBe(false);
    expect(await indexMemory({}, 7, "stack", "go + htmx")).toBe(false);
    expect(await searchMemories({}, 7, "stack")).toEqual([]);
    await expect(forgetMemoryVector({}, 7, "stack")).resolves.toBeUndefined();
  });

  it("memoryVectorId stabil per (chat, key)", async () => {
    const id1 = await memoryVectorId(7, "stack");
    const id2 = await memoryVectorId(7, "stack");
    const id3 = await memoryVectorId(8, "stack");
    expect(id1).toHaveLength(32);
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
  });

  it("searchMemory memberi pesan fallback ke recall/recallAll", async () => {
    const res = await executeTool("searchMemory", { query: "x" }, {}, "9");
    expect(res.error).toMatch(/tidak tersedia/);
  });

  it("relevantMemoriesBlock merender daftar memori untuk prompt", () => {
    const list = [{ key: "stack", value: "go + htmx", score: 0.8 }];
    expect(relevantMemoriesBlock(list)).toBe("[memori yang relevan dengan pesan ini:]\n- stack: go + htmx");
    expect(relevantMemoriesBlock([])).toBe("");
  });
});
