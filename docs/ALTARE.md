# Cocoa di Altare (bot mandiri)

Bot ini berdiri sendiri, terpisah dari `kokoa-agent`: punya token Telegram, Worker
(`kokoa-altare`), D1 (`kokoa-altare-db`), KV, dan Vectorize (`kokoa-altare-memory`) sendiri.
Tugas panjang dikerjakan di server Altare. Vercel dan HF Spaces tidak dipakai.

```
Telegram ──► Worker kokoa-altare (webhook, allowlist, dedupe, lock, D1/KV, cron)
               ├─ obrolan umum ──► agent loop di Worker (~23 detik)
               ├─ tugas repo/panjang ──► Altare POST /api/agent (cloudflared → 127.0.0.1:8090)
               │        └─ hasil ──► Worker /api/agent-result ──► Telegram + D1
               │        └─ Altare penuh/mati ──► dikerjakan Worker
               └─ butuh shell/commit/PR ──► GitHub Actions (kokoa-dev.yml di repo ini)
```

## Batasan server Altare

- Container unprivileged (`tini` + `proot -0`, `CapEff: 0`): tidak ada Docker, tidak ada isolasi user.
- RAM 4 GiB dan CPU 1,25 core, **dipakai bersama** nginx, MariaDB, Redis, Prometheus, Grafana,
  cloudflared, dan `komunikasi`. Heap Node dibatasi 768 MB, maksimal 2 job bersamaan.
- IP datacenter: konverter YouTube MP3 tetap di mesin rumahan.
- supervisord tidak otomatis nyala kalau container restart: `supervisord -c /etc/supervisor/supervisord.conf`.

**Tidak ada eksekusi kode buatan model di Altare.** Semua proses sebenarnya user yang sama,
jadi `runCommand` bisa membaca secret `komunikasi` dan MariaDB. Jalur Altare memakai tool
yang sama dengan Vercel dulu (tanpa `runCommand`/`cloneRepo`). Shell/commit tetap di GitHub Actions.
Altare juga hanya menyimpan `RUNNER_SECRET`; key provider diteruskan Worker per job.

| Bagian | File |
|---|---|
| Server Altare | `server/altare.js` |
| Batas waktu (loop 15 menit, watchdog & lock 17 menit) | `src/agent/runtime-limits.js` |
| Routing Worker → Altare | `src/handlers/message.js` (`runOnHttpRuntime`) |
| Ops | `deploy/altare/` |

`ALTARE_EXECUTION_TIMEOUT_MS` dibaca server (`/etc/kokoa-altare/env`) **dan** Worker. Ubah di keduanya.

## Status setup

Sudah:
- [x] D1/KV/Vectorize dibuat, skema D1 terpasang
- [x] Worker `kokoa-altare` ter-deploy (https://kokoa-altare.thirapi.workers.dev)
- [x] Server Altare jalan di supervisord (`127.0.0.1:8090`), `RUNNER_SECRET` terpasang
- [x] `RUNNER_SECRET` sama di Altare, Worker, dan GitHub Secrets

Belum (butuh pemilik akun):
1. **Tunnel**: Zero Trust → Networks → Connectors → `altare-debian` → Public Hostname:
   `cocoa.insm.web.id` → `HTTP` → `127.0.0.1:8090`.
   Cek: `curl https://cocoa.insm.web.id/health`.
2. **Bot Telegram baru** dari @BotFather, lalu secret Worker:
   ```bash
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put ALLOWED_USER_ID        # user id Telegram kamu
   npx wrangler secret put GEMINI_API_KEYS        # dipisah koma
   npx wrangler secret put CEREBRAS_API_KEY       # opsional
   npx wrangler secret put OPENROUTER_API_KEY     # opsional
   npx wrangler secret put GITHUB_PAT_TOKEN
   TG_SECRET=$(openssl rand -hex 32)
   printf %s "$TG_SECRET" | npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   curl -s "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d url=https://kokoa-altare.thirapi.workers.dev/ -d secret_token="$TG_SECRET"
   ```
3. **GitHub Secrets** repo ini:
   - `CLOUDFLARE_API_TOKEN` (deploy otomatis tiap push; tanpa ini deploy dilewati)
   - untuk `kokoa-dev.yml`: `GEMINI_API_KEYS`, `TELEGRAM_BOT_TOKEN`, `GLOBAL_WORKER_PAT`, `GROQ_API_KEY` (opsional)
   - opsional: `MP3_CONVERTER_URL`, `MP3_CONVERTER_SECRET`
4. Cek semuanya: `curl -H "Authorization: Bearer $RUNNER_SECRET" https://kokoa-altare.thirapi.workers.dev/api/selftest`.

## Operasional

```bash
bash deploy/altare/deploy.sh                 # deploy server Altare dari laptop (tes → rilis → restart → /health)
git push                                     # deploy Worker lewat GitHub Actions
ssh altare supervisorctl tail -f kokoa-altare stderr
ssh altare cat /sys/fs/cgroup/memory.current # RAM container, batas ~4,4 GB
```

Rollback server: `ls /opt/kokoa-altare/releases`, arahkan `current` ke rilis sebelumnya,
lalu `supervisorctl restart kokoa-altare`. Kalau Altare mati, Worker tetap menjawab sendiri.

## Berikutnya (kenyamanan)

1. Routing lebih berani: lebih banyak pesan ke Altare, dan ulang di Altare kalau Worker kehabisan waktu.
2. Jawaban streaming: edit pesan progres bertahap selama tool berjalan.
3. `/cancel`: `POST /api/cancel` di Altare yang meng-abort job.
4. Redis untuk status job supaya restart tidak kehilangan catatan.
5. Tool media ffmpeg untuk file kiriman user (argumen tetap dari kode, bukan dari model).
6. `/metrics` lokal untuk Prometheus/Grafana yang sudah ada.
7. Bersihkan kode HF Spaces/Vercel yang sudah tidak dipakai (`src/agent-server.js`,
   `src/services/spaces-poll.js`, `src/tools/spaces-executor.js`).
