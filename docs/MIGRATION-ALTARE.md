# Migrasi ke Server Altare

Repo ini (`kokoa-altare`) adalah turunan `kokoa-agent` untuk menjalankan Cocoa di server
Altare. Bot Telegram, Worker Cloudflare, D1/KV, dan token tetap sama. Yang berubah adalah
tempat **tugas panjang** dikerjakan.

## Kenapa

| Batasan lama | Dengan Altare |
|---|---|
| Agent loop di Worker ~23 detik, Vercel 270 detik, Spaces 240 detik | 15 menit (bisa diatur), proses hidup terus |
| HF Spaces bisa tidur, `api.telegram.org` diblokir, ada TLS reset dari NAT | Egress normal, tidak tidur |
| Fallback berantai Worker → Vercel → Spaces → Worker | Altare dulu, Vercel cadangan, Spaces bisa dipensiunkan |

## Profil server (yang membatasi desain)

- Container unprivileged (`tini` + `proot -0`, `CapEff: 0`): **tidak ada Docker, tidak ada isolasi user**.
- 4 GiB RAM (cgroup) dan 1,25 core, **dipakai bersama** nginx, MariaDB, Redis, Prometheus,
  Grafana, cloudflared, dan `komunikasi` (production).
- Tidak bisa bind port < 1024. Akses publik lewat cloudflared (tunnel token-based, dikelola dari dashboard Zero Trust).
- IP datacenter (Servers.com). YouTube kemungkinan memblokir `yt-dlp`, jadi konverter MP3 tetap di mesin rumahan.
- supervisord tidak otomatis nyala kalau container restart.

### Aturan keamanan

**Tidak ada eksekusi kode buatan model di Altare.** Karena semua proses sebenarnya user yang
sama, `runCommand` di sini bisa membaca `/etc/komunikasi/.env`, kredensial MariaDB, dan
secret lain. Jalur Altare memakai `executeRemoteJob` (tool yang sama dengan Vercel, tanpa
`runCommand`/`cloneRepo`). Clone repo, shell, dan commit tetap di GitHub Actions.

Server ini juga tidak menyimpan key provider. Isinya hanya `RUNNER_SECRET`, dan Worker
meneruskan key per job lewat kanal ber-auth (sama seperti ke Vercel).

## Arsitektur setelah migrasi

```
Telegram ──► Worker (webhook, allowlist, dedupe, lock, D1/KV, cron)
               ├─ obrolan umum ──► agent loop di Worker
               └─ tugas repo/panjang ──► Altare  POST /api/agent  (cloudflared → 127.0.0.1:8090)
                        │                  └─ hasil ──► Worker /api/agent-result ──► Telegram + D1
                        ├─ Altare 503 (penuh/shutdown) / mati ──► Vercel ──► HF Spaces ──► Worker
                        └─ butuh shell/commit/PR ──► GitHub Actions
```

| Bagian | File |
|---|---|
| Server Altare | `server/altare.js` (maks 2 job bersamaan, body maks 25 MB, drain saat SIGTERM) |
| Batas waktu bersama (loop, lock, watchdog) | `src/agent/runtime-limits.js` |
| Urutan Altare → Vercel → Spaces | `src/handlers/message.js` (`runOnHttpRuntime`) |
| Resume approval ke runtime asal | `src/handlers/webhook.js` |
| Watchdog per runtime | `src/handlers/cron.js` (`reapStaleRemoteJobs`) |
| Ops | `deploy/altare/{setup.sh,deploy.sh,run-kokoa-altare.sh,kokoa-altare.conf}` |

Batas waktu default:

| | Vercel | Altare |
|---|---|---|
| Agent loop | 270 detik | 900 detik (`ALTARE_EXECUTION_TIMEOUT_MS`) |
| Watchdog menganggap mati | 360 detik | 1020 detik (loop + 120 detik pengantaran) |
| TTL lock chat | 330 detik | 1020 detik |

> `ALTARE_EXECUTION_TIMEOUT_MS` dibaca di **dua** tempat: server Altare (`/etc/kokoa-altare/env`)
> dan Worker (untuk watchdog & lock). Kalau diubah, ubah di keduanya.

---

## Fase 0: kode (selesai di repo ini)

- [x] `server/altare.js` dan tesnya
- [x] Worker: Altare dulu, fallback ke Vercel kalau 503 atau gagal jaringan
- [x] Lock, watchdog, dan TTL pesan progres mengikuti batas runtime
- [x] Selftest `altare:health`
- [x] Skrip deploy dan supervisord
- [x] `deploy.yml` hanya manual (Worker yang sama juga di-deploy dari `kokoa-agent`)

## Fase 1: pasang di Altare (bot belum terpengaruh)

1. Kirim rilis pertama dari laptop (sekalian memasang Node, file env, dan config supervisord):
   ```bash
   bash deploy/altare/deploy.sh
   ```
   Rilis pertama akan gagal health check karena `RUNNER_SECRET` belum diisi. Itu normal.
2. Di Altare, isi secret (nilai sama dengan GitHub Secret `RUNNER_SECRET` di `kokoa-agent`):
   ```bash
   ssh altare
   nano /etc/kokoa-altare/env        # RUNNER_SECRET=...
   supervisorctl restart kokoa-altare
   curl -s http://127.0.0.1:8090/health
   ```
3. Zero Trust → Networks → Connectors → tunnel `altare-debian` → **Public Hostname**:
   `cocoa.insm.web.id` → `HTTP` → `127.0.0.1:8090`.
4. Uji dari laptop:
   ```bash
   curl -s https://cocoa.insm.web.id/health                          # {"status":"ok","runtime":"altare",...}
   curl -s -o /dev/null -w '%{http_code}\n' -X POST https://cocoa.insm.web.id/api/agent   # 401
   ```
5. Pantau pemakaian RAM, harus tetap jauh di bawah 4,4 GB:
   `cat /sys/fs/cgroup/memory.current`

## Fase 2: aktifkan (cutover)

1. Salin GitHub Secrets dari `kokoa-agent` ke repo ini: `RUNNER_SECRET`, `CLOUDFLARE_API_TOKEN`,
   `HF_TOKEN`, `MP3_CONVERTER_URL`, `MP3_CONVERTER_SECRET` (dan `GEMINI_API_KEYS` dll. kalau mau evals).
2. Isi `ALTARE_AGENT_URL` di `wrangler.jsonc` → `https://cocoa.insm.web.id/api/agent`, commit.
3. Jalankan **Actions → Deploy Multi-Target → Run workflow**. Mulai saat ini Worker `tg-bot`
   menjalankan kode repo ini.
4. Kirim `/selftest` atau jalankan workflow `smoke.yml`: `altare:health` harus `altare (0/2 job)`.
5. Kirim tugas repo ke bot, cek `supervisorctl tail -f kokoa-altare` dan `/trace` (runtime `altare`).

**Rollback cepat:**
- Kosongkan `ALTARE_AGENT_URL` lalu deploy. Worker langsung kembali ke Vercel.
- Darurat tanpa deploy: `supervisorctl stop kokoa-altare` di Altare. Request ke Altare gagal
  dan Worker otomatis memakai Vercel.

## Fase 3: rapikan

- [ ] Matikan trigger `push` di `deploy.yml` milik `kokoa-agent` (supaya tidak menimpa Worker),
      lalu aktifkan `push: branches: [main]` di `deploy.yml` repo ini.
- [ ] Tentukan `GHA_DISPATCH_REPO`. Default-nya masih `thirapi/kokoa-agent` (publik, menit GHA
      gratis). Biarkan begitu kecuali `kokoa-dev.yml` juga dipindah.
- [ ] Setelah seminggu stabil: pensiunkan HF Spaces (hapus `HF_SPACES_URL`, langkah sync Space
      di `deploy.yml`, `src/agent-server.js`, `src/services/spaces-poll.js`, `Dockerfile`).
- [ ] Tambah target scrape Prometheus untuk Altare (lihat fase 4) dan alert kalau `kokoa-altare` mati.

## Fase 4: kenyamanan (setelah stabil)

Urutan dari yang paling terasa:

1. **Routing lebih berani.** Kirim lebih banyak pesan ke Altare (riset web panjang, rangkuman
   dokumen), tidak hanya tugas repo. Kalau Worker kehabisan waktu, ulang di Altare.
2. **Jawaban streaming.** Altare mengedit pesan progres bertahap (langkah/tool yang sedang
   jalan). Butuh `TELEGRAM_BOT_TOKEN` per job (sudah diteruskan) dan pembatas laju `editMessageText`.
3. **`/cancel`.** Worker meneruskan ke Altare `POST /api/cancel`, yang meng-abort job lewat `AbortController`.
4. **Redis untuk status job** (sudah ada di Altare) supaya restart server tidak kehilangan
   catatan job yang sedang jalan.
5. **Tool media berbasis ffmpeg** untuk file kiriman user (potong/convert audio-video,
   kompres). Jalankan dengan argumen tetap dari kode, bukan perintah dari model.
6. **Metrik `/metrics`** (job berjalan, durasi, error per provider) untuk Prometheus/Grafana
   yang sudah ada. Endpoint-nya lokal saja, jangan lewat tunnel.

Yang sengaja **tidak** dilakukan: menjalankan `runCommand` di Altare (lihat aturan keamanan),
model chat lokal (RAM/CPU tidak cukup), dan memindahkan konverter YouTube MP3 ke Altare
(IP datacenter; uji `yt-dlp` dulu kalau mau mencoba).
