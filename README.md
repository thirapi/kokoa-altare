# kokoa-altare

Bot Telegram Cocoa yang berjalan secara **native di server Altare** (Node.js 22 + SQLite lokal). Setup & operasional lengkap: [`docs/ALTARE.md`](docs/ALTARE.md).

## Arsitektur ringkas

- **Runtime utama**: `server/altare.js` (supervisord, Node 22, SQLite WAL di `/var/lib/kokoa-altare/kokoa.db`).
- **Transport Telegram**: Long Polling (`server/telegram-polling.js`, default) yang otomatis membersihkan webhook lama saat startup, atau Webhook HTTP (`TELEGRAM_TRANSPORT=webhook`) bila memakai tunnel publik.
- **Konfigurasi**: non-rahasia di `config.json` (persona, model, urutan provider); secret dan override env di `/etc/kokoa-altare/env` (`chmod 600`).
- **Tugas repo berat / shell**: didelegasikan ke GitHub Actions (`.github/workflows/kokoa-dev.yml`) lewat `triggerDeveloperWorkflow`, dengan callback ke endpoint `/api/runner-callback`.

## Provider AI

Urutan dicoba sesuai `AI_PROVIDERS` di `config.json`; provider tanpa key dilewati.

| Provider | Env key |
|---|---|
| NVIDIA NIM (Nemotron) | `NVIDIA_API_KEY` |
| OpenRouter (model `:free`) | `OPENROUTER_API_KEY` |
| Groq | `GROQ_API_KEY` + `GROQ_ENABLED=true` |
| Gemini | `GEMINI_API_KEYS` |
| Cerebras | `CEREBRAS_API_KEY` |

## Perintah lokal & deploy

```bash
npm test                     # unit test
npm run altare               # jalankan server Altare lokal (butuh .env)
npm run e2e                  # uji E2E dengan model AI asli (Telegram dicegat)
npm run deploy:altare        # deploy ke server Altare via SSH
```
