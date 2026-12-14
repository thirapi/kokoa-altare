import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDatabase, createD1 } from "../server/sqlite-bindings.js";
import { addHistory, getHistory } from "../src/db/index.js";
import { compactChatSession, getSessionSummary, clearSessionSummary } from "../src/agent/session-compact.js";
import { buildSystemMessage } from "../src/services/groq.js";
import { fakeKV } from "./helpers.js";

const tmpDirs = [];
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

function setupDbEnv(extra = {}) {
  const db = openDatabase(":memory:");
  db.exec(readFileSync("src/db/schema.sql", "utf8"));
  return {
    DB: createD1(db),
    CHAT_HISTORY: fakeKV(),
    ...extra,
  };
}

describe("session-compact (/compact & auto-compaction)", () => {
  it("mengabaikan sesi pendek (< minMessages) tanpa membuang pesan", async () => {
    const env = setupDbEnv();
    await addHistory(env, "1", [
      { role: "user", parts: [{ text: "halo" }] },
      { role: "model", parts: [{ text: "hai" }] },
    ]);
    const res = await compactChatSession(env, "1", { minMessages: 10 });
    expect(res).toMatchObject({ compacted: false, reason: "too_short", keptCount: 2 });
    expect(await getHistory(env, "1", 10)).toHaveLength(2);
  });

  it("merangkum pesan lama via provider ke KV, menjaga tail dimulai dari user, dan menyuntik ke scope repo", async () => {
    const env = setupDbEnv({ NVIDIA_API_KEY: "nv1", NVIDIA_MODELS: "nvidia/nemotron-3.5-lightning-30b-a3b" });
    const msgs = [];
    for (let i = 0; i < 8; i++) {
      msgs.push({ role: "user", parts: [{ text: `permintaan ke-${i} tentang repo thirapi/htmx` }] });
      msgs.push({ role: "model", parts: [{ text: `jawaban ke-${i} beres` }] });
    }
    await addHistory(env, "7", msgs);

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: "- Repo aktif: thirapi/htmx\n- Progress: langkah 0-5 selesai." } }],
    }), { status: 200 }));

    const res = await compactChatSession(env, "7", { keepRecent: 6, minMessages: 10, fetchImpl: fetchMock });
    expect(res.compacted).toBe(true);
    expect(res.summarizedCount).toBe(10);
    expect(res.keptCount).toBe(6);
    expect(await getSessionSummary(env, "7")).toContain("thirapi/htmx");

    const remaining = await getHistory(env, "7", 50);
    expect(remaining).toHaveLength(6);
    expect(remaining[0].role).toBe("user");

    // Disuntikkan di scope repo, TIDAK bocor ke obrolan general!
    const repoSys = await buildSystemMessage(env, "7", "repo");
    expect(repoSys.content).toContain("Ringkasan sesi sebelumnya");
    expect(repoSys.content).toContain("thirapi/htmx");

    const genSys = await buildSystemMessage(env, "7", "general");
    expect(genSys.content).not.toContain("Ringkasan sesi sebelumnya");

    await clearSessionSummary(env, "7");
    expect(await getSessionSummary(env, "7")).toBeNull();
  });

  it("tetap aman dengan fallback deterministik saat seluruh provider gagal", async () => {
    const env = setupDbEnv();
    const msgs = [];
    for (let i = 0; i < 6; i++) {
      msgs.push({ role: "user", parts: [{ text: `topik penting ${i}` }] });
      msgs.push({ role: "model", parts: [{ text: `respon ${i}` }] });
    }
    await addHistory(env, "9", msgs);
    const res = await compactChatSession(env, "9", { keepRecent: 4, minMessages: 10 });
    expect(res.compacted).toBe(true);
    expect(res.summary).toContain("topik penting 0");
  });
});
