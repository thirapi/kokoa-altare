# kokoa-altare

Agent harness & bot Telegram Cocoa yang berjalan **native di server Altare** (Node.js 22 + SQLite WAL lokal) dengan hanya **1 dependensi runtime** (`@google/generative-ai`). Dokumentasi setup & fitur lengkap: [`docs/ALTARE.md`](docs/ALTARE.md) dan [`docs/features.md`](docs/features.md).

## Arsitektur Agent Harness

- **Lead agent loop & routing**: [`src/handlers/message.js`](src/handlers/message.js), deteksi scope repo vs umum ([`src/agent/scope.js`](src/agent/scope.js)), dan routing model lite/standar ([`src/agent/route.js`](src/agent/route.js)).
- **Parallel sub-agents**: [`src/agent/subagents.js`](src/agent/subagents.js) mendukung orkestrasi paralel (`explorer`, `reviewer`, `researcher`, `analyst`) via `delegateSubagents`.
- **Progressive skills**: [`src/agent/skills.js`](src/agent/skills.js) (`review-pr`, `trello-triage`, `repo-tour`, `debug-error`, `build-feature`, `deep-research`, plus paksa manual via `/skill`).
- **Memori persisten & compaction**: memori semantik ([`src/agent/semantic-memory.js`](src/agent/semantic-memory.js)) serta ringkasan sesi persisten + auto-compaction ([`src/agent/session-compact.js`](src/agent/session-compact.js), manual via `/compact`).
- **Klien MCP tanpa dependensi eksternal**: [`src/mcp/client.js`](src/mcp/client.js) & [`src/mcp/manager.js`](src/mcp/manager.js) mendukung transport HTTP/SSE dan Stdio (`/mcp`, `/mcp reload`), approval gate untuk tool tulis, serta tainting output tidak tepercaya.
- **Keamanan & observabilitas**: approval gate berisiko tinggi ([`src/agent/approval.js`](src/agent/approval.js)), isolasi prompt-injection ([`src/agent/injection.js`](src/agent/injection.js)), task tracing SQLite ([`src/agent/trace.js`](src/agent/trace.js), perintah `/trace`), dan endpoint `/api/selftest`.
- **GitHub & Iterative PR Coding Workflow**: inspeksi cepat lewat `getRepoOverview` (termasuk cache `AGENTS.md`/`CLAUDE.md`) dan `getPRComments`, serta delegasi coding multi-file/test/commit ke GitHub Actions (`.github/workflows/kokoa-dev.yml` & `scripts/runner-executor.js`) via `triggerDeveloperWorkflow` (mendukung revisi lanjutan di `branch` / `pr_number` yang sama dan callback ke `/api/runner-callback`).

## Runtime & Transport

- **Runtime utama**: `server/altare.js` (supervisord, Node 22, SQLite WAL di `/var/lib/kokoa-altare/kokoa.db`).
- **Transport Telegram**: Long Polling (`server/telegram-polling.js`, default) yang otomatis membersihkan webhook lama saat startup, atau Webhook HTTP (`TELEGRAM_TRANSPORT=webhook`) bila memakai tunnel publik.
- **Konfigurasi**: non-rahasia di `config.json` (persona, model, urutan provider); secret dan override env di `/etc/kokoa-altare/env` (`chmod 600`); konfigurasi server MCP opsional di `MCP_CONFIG_PATH` (`/etc/kokoa-altare/mcp.json`).

## Provider AI

Urutan failover dicoba sesuai `AI_PROVIDERS` di `config.json`; provider tanpa key dilewati.

| Provider | Env key |
|---|---|
| NVIDIA NIM (Nemotron) | `NVIDIA_API_KEY` |
| OpenRouter (model `:free`) | `OPENROUTER_API_KEY` |
| Groq | `GROQ_API_KEY` + `GROQ_ENABLED=true` |
| Gemini | `GEMINI_API_KEYS` |
| Cerebras | `CEREBRAS_API_KEY` |

## Perintah Lokal, Eval & Deploy

```bash
npm test                     # 30 file, 267 unit & integrasi test (vitest)
npm run eval                 # 13 skenario behavioral eval live di evals/
npm run altare               # jalankan server Altare lokal (butuh .env)
npm run e2e                  # uji E2E dengan model AI asli (Telegram dicegat)
npm run deploy:altare        # deploy ke server Altare via SSH
```
