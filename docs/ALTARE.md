# Cocoa di Altare (Server Native)

Bot ini berjalan penuh secara **native di server Altare** (`server/altare.js` di Node.js 22 + SQLite lokal via `server/sqlite-bindings.js`).

```
Telegram ──► server/telegram-polling.js (getUpdates, default)
         └─ atau Webhook HTTP POST / (bila TELEGRAM_TRANSPORT=webhook)
               │
               ▼
         server/altare.js (HTTP + cron tiap menit + backup harian SQLite)
               └─ state di SQLite /var/lib/kokoa-altare/kokoa.db
Tugas shell/commit/PR ──► GitHub Actions (kokoa-dev.yml) ──► callback /api/runner-callback
```

| Parameter | Nilai default (`ALTARE_DEFAULTS` & `src/config.js`) |
|---|---|
| Transport Telegram | `polling` (`TELEGRAM_TRANSPORT=polling` / `webhook`) |
| Agent loop timeout | 10 menit (`EXECUTION_TIMEOUT_MS=600000`) |
| Satu langkah model/tool | 90 detik (`AGENT_ITERATION_TIMEOUT_MS=90000`) |
| Iterasi maksimal | 80 (`MAX_AGENT_ITERATIONS=80`) |
| Riwayat per chat | 40 pasang / maks 400 baris (`MAX_HISTORY=40`) |
| Lock TTL | 660 detik (`LOCK_TTL_SECONDS=660`) |
| Provider request timeout | 60 detik (`PROVIDER_REQUEST_TIMEOUT_MS=60000`) |
| State & KV | SQLite lokal (WAL + prepared statement cache), backup harian (7 hari) |

Nilai bawaan bisa ditimpa lewat `/etc/kokoa-altare/env`. Konfigurasi persona, daftar model, dan urutan provider ada di `config.json`.

### Uji end-to-end lokal (model AI sungguhan, Telegram dicegat)

```bash
node scripts/e2e-altare.js --keys /path/ke/.env      # GEMINI_API_KEY(S), GROQ/CEREBRAS/OPENROUTER_API_KEY
```

Skenarionya: sapaan, memori lintas pesan, reminder tersimpan, riset web, dan cron reminder.

## Batasan server Altare

- Container unprivileged (`tini` + `proot -0`, `CapEff: 0`): tidak ada Docker, tidak ada isolasi user.
- RAM 4 GiB dan CPU 1,25 core, **dipakai bersama** nginx, MariaDB, Redis, Prometheus, Grafana, cloudflared, dan `komunikasi`. Heap Node dibatasi 768 MB.
- Node 22 resmi di `/opt/node` (dipasang `setup.sh`; `nodejs` apt masih v20, tanpa `node:sqlite`).
- IP datacenter: konverter YouTube MP3 tetap di mesin rumahan.
- supervisord tidak otomatis nyala kalau container restart: `supervisord -c /etc/supervisor/supervisord.conf`.

**Tidak ada eksekusi kode buatan model di Altare.** Semua proses berjalan sebagai user yang sama, sehingga `runCommand` tidak disediakan di Altare. Shell/commit tetap di GitHub Actions.
Secret bot (token Telegram, key provider, PAT) disimpan di `/etc/kokoa-altare/env` (`chmod 600`).

| Bagian | File |
|---|---|
| Host Altare (HTTP, cron, backup, drain) | `server/altare.js` |
| Telegram Long Polling | `server/telegram-polling.js` |
| D1-style wrapper & KV di atas SQLite | `server/sqlite-bindings.js` |
| Konfigurasi aplikasi | `config.json` |
| Ops & deploy | `deploy/altare/` |
| Uji E2E | `scripts/e2e-altare.js` |

## Jalan di lokal

File lokal (diabaikan git, `chmod 600`): `.env`.

```bash
npm test                    # unit test
npm run e2e                 # model AI asli, Telegram dicegat
npm run altare              # host Altare lokal (data di .data/)
```

## Operasional

```bash
bash deploy/altare/deploy.sh                 # deploy server Altare dari laptop (tes → rilis → restart → /health)
ssh altare supervisorctl tail -f kokoa-altare stderr
ssh altare cat /sys/fs/cgroup/memory.current # RAM container, batas ~4,4 GB
```

Rollback server: `ls /opt/kokoa-altare/releases`, arahkan `current` ke rilis sebelumnya,
lalu `supervisorctl restart kokoa-altare`.
Restore data: hentikan service, salin `/var/backups/kokoa-altare/kokoa-<tanggal>.db` ke
`/var/lib/kokoa-altare/kokoa.db` (hapus `-wal`/`-shm` lama), lalu start lagi.

## Peningkatan berikutnya

1. Jawaban streaming & live progress: aktifkan `sendProgress()` untuk mengedit pesan progres bertahap.
2. `/cancel` untuk menghentikan tugas panjang yang sedang berjalan (`AbortController` per chat).
3. Antrian pesan FIFO & debounce di memori proses.
4. Memori semantik lokal (SQLite FTS5 + embedding vektor lokal).
5. `/metrics` lokal untuk Prometheus/Grafana yang sudah berjalan di Altare.
6. Telegram Bot API server lokal (`telegram-bot-api`) untuk file sampai 2 GB & tool media `ffmpeg`.
