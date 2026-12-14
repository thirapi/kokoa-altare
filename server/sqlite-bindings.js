// Binding SQLite lokal untuk server Altare (node:sqlite, Node >= 22.13).
//   createD1(db) -> { prepare(sql).bind(...).first/all/run, batch([...]) }
//   createKV(db) -> { get, put(k, v, { expirationTtl }), delete, sweep }
import { DatabaseSync } from "node:sqlite";

const MAX_STMT_CACHE = 128;

export function openDatabase(path) {
  const db = new DatabaseSync(path);
  // WAL: pembaca tidak memblokir penulis; busy_timeout: tunggu lock alih-alih langsung gagal.
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
  return db;
}

// node:sqlite hanya menerima null/number/bigint/string/Uint8Array.
function toSqlValue(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number" || typeof v === "bigint" || typeof v === "string") return v;
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return JSON.stringify(v);
}

function makeStatement(getPrepared, sql, params = []) {
  const prepared = () => getPrepared(sql);
  const meta = (info = {}) => ({
    changes: Number(info.changes ?? 0),
    last_row_id: Number(info.lastInsertRowid ?? 0),
  });
  return {
    sql,
    params,
    bind: (...args) => makeStatement(getPrepared, sql, args.map(toSqlValue)),
    async first(column) {
      const row = prepared().get(...params);
      if (row === undefined) return null;
      return column ? (row[column] ?? null) : { ...row };
    },
    async all() {
      const rows = prepared().all(...params).map((r) => ({ ...r }));
      return { results: rows, success: true, meta: { changes: 0 } };
    },
    async run() {
      // Kueri dengan RETURNING menghasilkan baris; kembalikan di results.
      if (/\breturning\b/i.test(sql)) {
        const rows = prepared().all(...params).map((r) => ({ ...r }));
        return { results: rows, success: true, meta: { changes: rows.length } };
      }
      const info = prepared().run(...params);
      return { results: [], success: true, meta: meta(info) };
    },
    // Dipakai batch(): eksekusi sinkron di dalam transaksi.
    _execSync() {
      const stmt = prepared();
      if (stmt.columns().length > 0) {
        return { results: stmt.all(...params).map((r) => ({ ...r })), success: true, meta: { changes: 0 } };
      }
      return { results: [], success: true, meta: meta(stmt.run(...params)) };
    },
  };
}

export function createD1(db) {
  const stmtCache = new Map();
  const getPrepared = (sql) => {
    let stmt = stmtCache.get(sql);
    if (stmt) return stmt;
    stmt = db.prepare(sql);
    if (stmtCache.size >= MAX_STMT_CACHE) {
      const oldestKey = stmtCache.keys().next().value;
      stmtCache.delete(oldestKey);
    }
    stmtCache.set(sql, stmt);
    return stmt;
  };

  return {
    prepare: (sql) => makeStatement(getPrepared, sql),
    // batch = satu transaksi; gagal satu, semua dibatalkan.
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const out = statements.map((s) => s._execSync());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    async exec(sql) {
      db.exec(sql);
      return { count: 0, duration: 0 };
    },
    _stmtCacheSize: () => stmtCache.size,
  };
}

export function createKV(db, { now = () => Date.now() } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS kv_store (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    expires_at INTEGER
  )`);
  const sec = () => Math.floor(now() / 1000);
  const getStmt = db.prepare("SELECT value, expires_at FROM kv_store WHERE key = ?");
  const putStmt = db.prepare(
    "INSERT INTO kv_store (key, value, expires_at) VALUES (?, ?, ?) " +
    "ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at");
  const delStmt = db.prepare("DELETE FROM kv_store WHERE key = ?");
  const sweepStmt = db.prepare("DELETE FROM kv_store WHERE expires_at IS NOT NULL AND expires_at <= ?");

  return {
    async get(key, opts) {
      const row = getStmt.get(String(key));
      if (!row) return null;
      if (row.expires_at != null && row.expires_at <= sec()) {
        delStmt.run(String(key));
        return null;
      }
      const type = typeof opts === "string" ? opts : opts?.type;
      return type === "json" ? JSON.parse(row.value) : row.value;
    },
    async put(key, value, opts = {}) {
      let expiresAt = null;
      if (opts.expiration) expiresAt = Number(opts.expiration);
      else if (opts.expirationTtl) expiresAt = sec() + Number(opts.expirationTtl);
      putStmt.run(String(key), typeof value === "string" ? value : String(value), expiresAt);
    },
    async delete(key) {
      delStmt.run(String(key));
    },
    sweep() {
      return Number(sweepStmt.run(sec()).changes ?? 0);
    },
  };
}
