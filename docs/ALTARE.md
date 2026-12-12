# Cocoa di Altare (bot mandiri)

Bot ini berdiri sendiri, terpisah dari `kokoa-agent`. **Otak utamanya adalah host Altare**:
kode Worker yang sama (`src/index.js`) dijalankan di Node oleh `server/altare.js`, dengan D1
dan KV digantikan SQLite lokal (`server/sqlite-bindings.js`). Worker Cloudflare cuma jadi
gerbang dan cadangan.

```
Telegram ──► Worker kokoa-altare (gateway: cek secret Telegram)
               ├─ teruskan update ──► Altare https://cocoa.insm.web.id/ (cloudflared → 127.0.0.1:8090)
               │     └─ webhook, agent loop, riwayat, memori, task, reminder (cron tiap menit),
               │        callback GitHub Actions; state di SQLite /var/lib/kokoa-altare/kokoa.db
               └─ Altare tidak menjawab 2xx dalam 10 detik ──► Worker memproses sendiri (state D1)
Tugas shell/commit/PR ──► GitHub Actions (kokoa-dev.yml) ──► callback ke Altare
```

| | Worker (cadangan) | Altare |
|---|---|---|
| Agent loop | 23 detik | 10 menit (`EXECUTION_TIMEOUT_MS`) |
| Satu langkah model/tool | 5 detik | 90 detik (`AGENT_ITERATION_TIMEOUT_MS`) |
| Iterasi maksimal | 50 | 80 (`MAX_AGENT_ITERATIONS`) |
| Riwayat | 10 | 40 (`MAX_HISTORY`) |
| State | D1 + KV (kuota gratis) | SQLite lokal, backup harian (7 hari) |
| Memori semantik (Vectorize) | ada | belum (binding Cloudflare) |

Nilai Altare ada di `ALTARE_DEFAULTS` (`server/altare.js`) dan bisa ditimpa lewat `/etc/kokoa-altare/env`.
Saat Altare mati, percakapan cadangan tersimpan di D1 dan **tidak** ikut ke riwayat Altare.

### Uji end-to-end lokal (model AI sungguhan, Telegram dicegat)

```bash
node scripts/e2e-altare.js --keys /path/ke/.env      # GEMINI_API_KEY(S), GROQ/CEREBRAS/OPENROUTER_API_KEY
```

Skenarionya: sapaan, memori lintas pesan, reminder tersimpan, riset web, dan cron reminder.

## Batasan server Altare

- Container unprivileged (`tini` + `proot -0`, `CapEff: 0`): tidak ada Docker, tidak ada isolasi user.
- RAM 4 GiB dan CPU 1,25 core, **dipakai bersama** nginx, MariaDB, Redis, Prometheus, Grafana,
  cloudflared, dan `komunikasi`. Heap Node dibatasi 768 MB.
- Node 22 resmi di `/opt/node` (dipasang `setup.sh`; `nodejs` apt masih v20, tanpa `node:sqlite`).
- IP datacenter: konverter YouTube MP3 tetap di mesin rumahan.
- supervisord tidak otomatis nyala kalau container restart: `supervisord -c /etc/supervisor/supervisord.conf`.

**Tidak ada eksekusi kode buatan model di Altare.** Semua proses sebenarnya user yang sama,
jadi `runCommand` bisa membaca secret `komunikasi` dan MariaDB. Host Altare memakai tool
jalur Worker (tanpa `runCommand`/`cloneRepo`). Shell/commit tetap di GitHub Actions.
Secret bot (token Telegram, key provider, PAT) disimpan di `/etc/kokoa-altare/env` (`chmod 600`).

| Bagian | File |
|---|---|
| Host Altare (HTTP, cron, backup, drain) | `server/altare.js` |
| D1/KV di atas SQLite | `server/sqlite-bindings.js` |
| Gateway Worker → Altare | `src/index.js` (`forwardToAltare`) |
| Ops | `deploy/altare/` |
| Uji E2E | `scripts/e2e-altare.js` |

## Status setup

Sudah:
- [x] Worker `kokoa-altare` (gateway), D1/KV/Vectorize, skema D1
- [x] Host Altare di supervisord, Node 22, SQLite `/var/lib/kokoa-altare/kokoa.db`
- [x] `RUNNER_SECRET` sama di Altare, Worker, dan GitHub Secrets
- [x] Key AI (Gemini, Groq, Cerebras) di Altare, Worker, GitHub Secrets, dan `.env` lokal
- [x] Token @kcocoa_bot dan `TELEGRAM_WEBHOOK_SECRET` di Altare dan Worker; token juga di GitHub Secrets

Belum:
1. **Tunnel**: Zero Trust → Networks → Connectors → `altare-debian` → Public Hostname:
   `cocoa.insm.web.id` → `HTTP` → `127.0.0.1:8090`. Sebelum ini ada, Worker memproses sendiri (23 detik).
2. **`ALLOWED_USER_ID`** di Altare (`/etc/kokoa-altare/env`) dan Worker (`wrangler secret put`), lalu
   pindahkan webhook @kcocoa_bot ke `https://kokoa-altare.thirapi.workers.dev/` dengan `secret_token`
   = `TELEGRAM_WEBHOOK_SECRET`. Selama webhook belum dipindah, bot lama (`kokoa-agent`) masih menjawab.
3. **GitHub Secrets**: `CLOUDFLARE_API_TOKEN` (deploy otomatis) dan `GLOBAL_WORKER_PAT` (kokoa-dev.yml);
   `GITHUB_PAT_TOKEN` di Altare & Worker untuk tool GitHub.

Catatan key: key Cerebras dari anti-judol sudah habis kuota (402). Bot otomatis melewatinya
(cooldown 1 jam), tapi sebaiknya diganti key baru.

## Jalan di lokal

File lokal (diabaikan git, `chmod 600`): `.env` (host + e2e) dan `.dev.vars` (wrangler dev).

```bash
npm test                    # unit test
npm run e2e                 # model AI asli, Telegram dicegat: sapaan, memori, reminder, riset web, cron
npm run altare              # host Altare lokal di 127.0.0.1:8090 (data di .data/)
npm run db:init:local && npx wrangler dev --port 8787   # Worker lokal, meneruskan ke host lokal
```

Rantai lokal yang sudah diuji: `wrangler dev` → host lokal → Gemini → SQLite; dan cadangan saat
host mati: `wrangler dev` memproses sendiri → D1 lokal.

## Operasional

```bash
bash deploy/altare/deploy.sh                 # deploy server Altare dari laptop (tes → rilis → restart → /health)
git push                                     # deploy Worker lewat GitHub Actions
ssh altare supervisorctl tail -f kokoa-altare stderr
ssh altare cat /sys/fs/cgroup/memory.current # RAM container, batas ~4,4 GB
```

Rollback server: `ls /opt/kokoa-altare/releases`, arahkan `current` ke rilis sebelumnya,
lalu `supervisorctl restart kokoa-altare`. Kalau Altare mati, Worker tetap menjawab sendiri.
Restore data: hentikan service, salin `/var/backups/kokoa-altare/kokoa-<tanggal>.db` ke
`/var/lib/kokoa-altare/kokoa.db` (hapus `-wal`/`-shm` lama), lalu start lagi.

## Berikutnya (kenyamanan)

1. Jawaban streaming: edit pesan progres bertahap selama tool berjalan.
2. `/cancel` untuk tugas panjang (abort agent loop yang sedang jalan).
3. Memori semantik di Altare (embedding via Workers AI REST + tabel vektor SQLite).
4. Telegram Bot API server lokal (`telegram-bot-api`) untuk file sampai 2 GB.
5. Tool media ffmpeg untuk file kiriman user (argumen tetap dari kode, bukan dari model).
6. `/metrics` lokal untuk Prometheus/Grafana yang sudah ada.
7. Bersihkan kode HF Spaces/Vercel/runtime jarak jauh yang tidak dipakai lagi.
