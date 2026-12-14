# Arsitektur Kokoa Altare (Server Native)

> Lihat [`docs/ALTARE.md`](docs/ALTARE.md) untuk panduan operasional, backup, dan batasan host Altare.

## 1. Runtime

| Komponen | Peran | Batas |
|---|---|---|
| **Altare Host** (`server/altare.js`) | Proses Node.js persisten (supervisord) yang menjalankan server HTTP, Telegram Long Polling / Webhook, cron tiap menit (reminder, trace pruning, auto-accept undangan repo), dan backup SQLite harian. | 10 menit per agent loop (`EXECUTION_TIMEOUT_MS`), 90 detik per iterasi, maks 80 iterasi, riwayat 40 pesan. |
| **SQLite Lokal** (`server/sqlite-bindings.js`) | Penyimpanan persisten tunggal (riwayat percakapan, memori, task plan, reminder, chat lock, trace, KV store TTL) dengan mode WAL dan cache prepared statement. | Backup harian otomatis (`VACUUM INTO`, simpan 7 hari). |
| **GitHub Actions** (`.github/workflows/kokoa-dev.yml`) | Runner terisolasi untuk tugas repo berat yang butuh `git clone`, edit banyak file, eksekusi test/shell, commit, dan PR. | 30 menit per run. |

## 2. Alur Pesan

```
Telegram ──► Long Polling (getUpdates) / Webhook HTTP (POST /)
               │
               ▼
         src/index.js ──► src/handlers/webhook.js (auth secret, allowlist, dedupe, rate limit, chat lock)
               │
               ├─ command (/help, /plan, /build, /skill, /quota, /trace, /logs, /retry, /reset)
               ├─ approval inline button (✅/❌) ──► resume runAgentLoop dari snapshot SQLite
               └─ pesan biasa / media ──► src/handlers/message.js (runAgentLoop)
                                              │
                                              ├─ obrolan, web search, media, Trello, GitHub API (1-2 file)
                                              └─ tugas clone/multi-file/shell ──► triggerDeveloperWorkflow (GHA)
                                                                                        │
                                                                                        ▼
                                                                             POST /api/runner-callback
```

## 3. Keamanan

- **Endpoint internal `/api/*`** (selain `/api/health`) wajib `Authorization: Bearer $RUNNER_SECRET` (min 16 karakter, fail-closed).
- **Telegram**: allowlist `ALLOWED_USER_ID`, plus `X-Telegram-Bot-Api-Secret-Token` bila memakai mode webhook.
- **Isolasi shell**: host Altare tidak menyediakan tool shell (`runCommand`) ke model karena container shared; eksekusi shell tetap di GitHub Actions dengan `sanitizedChildEnv()` (`src/utils/sanitized-env.js`).
