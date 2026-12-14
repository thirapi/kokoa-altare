// Binding SQLite host Altare diuji lewat src/db/index.js ASLI + schema.sql ASLI:
// kalau kueri D1 mana pun tidak jalan di SQLite lokal, tes ini yang menangkap.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { openDatabase, createD1, createKV } from "../server/sqlite-bindings.js";
import * as db from "../src/db/index.js";

let raw, env;
beforeEach(() => {
  raw = openDatabase(":memory:");
  raw.exec(readFileSync("src/db/schema.sql", "utf8"));
  env = { DB: createD1(raw), CHAT_HISTORY: createKV(raw) };
  vi.spyOn(console, "error").mockImplementation((...a) => { throw new Error("console.error dipanggil: " + a.join(" ")); });
});

describe("D1 di atas SQLite (kueri asli src/db/index.js)", () => {
  it("schema.sql idempoten", () => {
    expect(() => raw.exec(readFileSync("src/db/schema.sql", "utf8"))).not.toThrow();
  });

  it("riwayat: batch insert, baca urut, trim", async () => {
    await db.addHistory(env, "1", [
      { role: "user", parts: [{ text: "halo" }] },
      { role: "model", parts: [{ text: "hai" }] },
    ]);
    expect(await db.getHistory(env, "1")).toEqual([
      { role: "user", parts: [{ text: "halo" }] },
      { role: "model", parts: [{ text: "hai" }] },
    ]);
    for (let i = 0; i < 20; i++) await db.addHistory(env, "1", [{ role: "user", parts: [{ text: `m${i}` }] }]);
    await db.trimHistory(env, "1", 2); // 2 pasang -> maks 12 baris
    const h = await db.getHistory(env, "1", 100);
    expect(h.length).toBeLessThanOrEqual(12);
    expect(h.at(-1).parts[0].text).toBe("m19");
  });

  it("trimHistory dengan maxPairs=40 tidak lagi terpotong di 60 baris", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ role: "user", parts: [{ text: `msg-${i}` }] }));
    await db.addHistory(env, "1", rows);
    await db.trimHistory(env, "1", 40); // maks 240 baris
    const kept = await db.getHistory(env, "1", 200);
    expect(kept).toHaveLength(100);
  });

  it("prepared statement cache dipakai ulang dan dibatasi ukuran maks", async () => {
    const spy = vi.spyOn(raw, "prepare");
    const d1 = createD1(raw);
    await d1.prepare("SELECT ? AS n").bind(1).first();
    await d1.prepare("SELECT ? AS n").bind(2).first();
    expect(spy).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 140; i++) {
      await d1.prepare(`SELECT ${i} AS v`).first();
    }
    expect(d1._stmtCacheSize()).toBe(128);
    spy.mockRestore();
  });

  it("memori: upsert dan baca", async () => {
    await db.setMemory(env, "1", "nama", "faiq");
    await db.setMemory(env, "1", "nama", "thirafi");
    expect(await db.getMemory(env, "1", "nama")).toBe("thirafi");
    expect((await db.getAllMemories(env, "1")).map((m) => m.key ?? m)).toHaveLength(1);
  });

  it("task: batch dengan RETURNING id", async () => {
    const ids = await db.createTasks(env, "1", [{ title: "a" }, { title: "b", priority: "high" }]);
    expect(ids).toHaveLength(2);
    expect((await db.getTasks(env, "1")).map((t) => t.title)).toEqual(["a", "b"]);
  });

  it("reminder: tambah, jatuh tempo, tandai", async () => {
    const now = Math.floor(Date.now() / 1000);
    const id = await db.addReminder(env, "1", "minum", now - 5);
    expect(id).toBeGreaterThan(0);
    expect((await db.getDueReminders(env, now)).map((r) => r.id)).toEqual([id]);
    await db.markReminderTriggered(env, id, now, null);
    expect(await db.getDueReminders(env, now)).toEqual([]);
  });

  it("lock chat: hanya satu pemegang, TTL dari env", async () => {
    const e = { ...env, LOCK_TTL_SECONDS: "660" };
    expect(await db.acquireChatLock(e, "1")).toBe(true);
    expect(await db.acquireChatLock(e, "1")).toBe(false);
    await db.releaseChatLock(e, "1");
    expect(await db.acquireChatLock(e, "1")).toBe(true);
  });

  it("first(kolom) dan bind boolean/undefined", async () => {
    const d1 = env.DB;
    expect(await d1.prepare("SELECT ? AS a, ? AS b").bind(true, undefined).first()).toEqual({ a: 1, b: null });
    expect(await d1.prepare("SELECT 42 AS x").first("x")).toBe(42);
    expect(await d1.prepare("SELECT 1 WHERE 0").first()).toBeNull();
  });

  it("batch gagal = rollback semua", async () => {
    const s = env.DB.prepare("INSERT INTO memories (chat_id, key, value) VALUES (?, ?, ?)");
    await expect(env.DB.batch([s.bind("1", "k", "v"), env.DB.prepare("INSERT INTO tabel_tidak_ada VALUES (1)")])).rejects.toThrow();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM memories").first("n")).toBe(0);
  });
});

describe("KV di atas SQLite", () => {
  it("get/put/delete, json, TTL kedaluwarsa", async () => {
    let t = 1_000_000_000_000;
    const kv = createKV(raw, { now: () => t });
    await kv.put("a", "1");
    await kv.put("j", JSON.stringify({ x: 1 }));
    await kv.put("ttl", "x", { expirationTtl: 60 });
    expect(await kv.get("a")).toBe("1");
    expect(await kv.get("j", "json")).toEqual({ x: 1 });
    expect(await kv.get("j", { type: "json" })).toEqual({ x: 1 });
    expect(await kv.get("ttl")).toBe("x");
    t += 61_000;
    expect(await kv.get("ttl")).toBeNull();
    await kv.delete("a");
    expect(await kv.get("a")).toBeNull();
    expect(await kv.get("tidak-ada")).toBeNull();
  });

  it("sweep membuang yang kedaluwarsa", async () => {
    let t = 1_000_000_000_000;
    const kv = createKV(raw, { now: () => t });
    await kv.put("a", "1", { expirationTtl: 10 });
    await kv.put("b", "2");
    t += 11_000;
    expect(kv.sweep()).toBe(1);
  });
});
