#!/bin/bash
# Setup sekali di server Altare (jalankan SEBAGAI root di Altare, dari folder rilis):
#   bash deploy/altare/setup.sh
# Idempoten: aman dijalankan ulang. Tidak pernah menimpa /etc/kokoa-altare/env yang sudah ada.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"

# Node >= 22.13 (node:sqlite tanpa flag). nodejs dari apt Debian 13 masih v20, jadi pasang
# biner resmi nodejs.org ke /opt/node (checksum SHA-256 diverifikasi).
node_ok() {
  [ -x /opt/node/bin/node ] && /opt/node/bin/node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)'
}
if ! node_ok; then
  command -v xz >/dev/null || { apt-get update -qq && apt-get install -y -qq --no-install-recommends xz-utils; }
  BASE=https://nodejs.org/dist/latest-v22.x
  TMP=$(mktemp -d)
  curl -fsSL "$BASE/SHASUMS256.txt" -o "$TMP/SHASUMS256.txt"
  TARBALL=$(grep -o 'node-v22[0-9.]*-linux-x64.tar.xz' "$TMP/SHASUMS256.txt" | head -1)
  curl -fsSL "$BASE/$TARBALL" -o "$TMP/$TARBALL"
  (cd "$TMP" && grep " $TARBALL\$" SHASUMS256.txt | sha256sum -c -)
  DIR="/opt/${TARBALL%.tar.xz}"
  rm -rf "$DIR" && mkdir -p "$DIR" && tar -xJf "$TMP/$TARBALL" -C "$DIR" --strip-components=1
  ln -sfn "$DIR" /opt/node
  rm -rf "$TMP"
fi
node_ok || { echo "gagal memasang Node 22 di /opt/node" >&2; exit 1; }
echo ">> node $(/opt/node/bin/node -v) di /opt/node"

# Konverter MP3 lokal: ffmpeg + yt-dlp (untuk youtubeMp3 di Altare).
if ! command -v ffmpeg >/dev/null 2>&1; then
  apt-get update -qq && apt-get install -y -qq --no-install-recommends ffmpeg
fi
if [ ! -x /usr/local/bin/yt-dlp ]; then
  curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux" -o /usr/local/bin/yt-dlp
  chmod 755 /usr/local/bin/yt-dlp
fi

mkdir -p /var/lib/kokoa-altare /var/backups/kokoa-altare /var/cache/kokoa-yt-mp3
chmod 700 /var/lib/kokoa-altare /var/backups/kokoa-altare /var/cache/kokoa-yt-mp3

mkdir -p /opt/kokoa-altare/releases /etc/kokoa-altare /etc/kokoa-altare/skills
chmod 700 /etc/kokoa-altare /etc/kokoa-altare/skills
if [ ! -f /etc/kokoa-altare/env ]; then
  (umask 077; cat > /etc/kokoa-altare/env <<'ENV'
# Altare = host native utama bot: semua secret bot ada di sini (chmod 600).
# RUNNER_SECRET sama dengan GitHub Secret (dipakai callback GitHub Actions).
RUNNER_SECRET=
TELEGRAM_BOT_TOKEN=
TELEGRAM_WEBHOOK_SECRET=
TELEGRAM_TRANSPORT=polling
ALLOWED_USER_ID=
GEMINI_API_KEYS=
NVIDIA_API_KEY=
CEREBRAS_API_KEY=
OPENROUTER_API_KEY=
GROQ_API_KEY=
GROQ_ENABLED=false
GITHUB_PAT_TOKEN=
# URL publik host ini (cloudflared): dipakai callback GitHub Actions & link.
WORKER_URL=https://cocoa.insm.web.id
PORT=8090
HOST=127.0.0.1
KOKOA_DATA_DIR=/var/lib/kokoa-altare
KOKOA_BACKUP_DIR=/var/backups/kokoa-altare
ALTARE_DRAIN_MS=90000
KOKOA_MAX_HEAP_MB=768
NODE_OPTIONS="--no-network-family-autoselection --dns-result-order=ipv4first --disable-warning=ExperimentalWarning"
ENV
  )
  echo ">> /etc/kokoa-altare/env dibuat. ISI RUNNER_SECRET dulu sebelum start."
fi
# Pastikan MP3_CONVERTER_URL & MP3_CONVERTER_SECRET terisi (tanpa menimpa yang sudah ada / mencetak secret).
/opt/node/bin/node -e '
const fs = require("fs"), crypto = require("crypto");
const p = "/etc/kokoa-altare/env";
let lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
const ensure = (k, val) => {
  const idx = lines.findIndex((l) => l.startsWith(k + "="));
  if (idx === -1) lines.push(k + "=" + val);
  else if (!lines[idx].slice(k.length + 1).trim()) lines[idx] = k + "=" + val;
};
ensure("MP3_CONVERTER_URL", "http://127.0.0.1:8091");
ensure("MP3_CONVERTER_SECRET", crypto.randomBytes(24).toString("hex"));
fs.writeFileSync(p, lines.join("\n").replace(/\n*$/, "\n"), { mode: 0o600 });
'
chmod 600 /etc/kokoa-altare/env

if [ ! -f /etc/kokoa-altare/policy.json ]; then
  (umask 077; cat > /etc/kokoa-altare/policy.json <<'POLICY'
{
  "rules": [
    {
      "tool": "createOrUpdateFile",
      "match": { "path": "(^|/)\\.env(\\.|$)|credentials|secret" },
      "action": "deny",
      "reason": "Dilarang mengubah file secret/.env lewat bot."
    },
    {
      "tool": "deleteFile",
      "match": { "path": "(^|/)\\.env(\\.|$)|credentials|secret" },
      "action": "deny",
      "reason": "Dilarang menghapus file secret/.env lewat bot."
    }
  ],
  "hooks": {
    "postToolUse": [
      {
        "tool": "webFetch",
        "redactPatterns": ["ghp_[A-Za-z0-9_]+", "github_pat_[A-Za-z0-9_]+", "sk-[A-Za-z0-9_-]{16,}"]
      },
      {
        "tool": "mcp__*",
        "redactPatterns": ["ghp_[A-Za-z0-9_]+", "github_pat_[A-Za-z0-9_]+", "sk-[A-Za-z0-9_-]{16,}"]
      }
    ]
  }
}
POLICY
  )
fi
chmod 600 /etc/kokoa-altare/policy.json

install -m 700 "$HERE/run-kokoa-altare.sh" /usr/local/bin/run-kokoa-altare.sh
install -m 700 "$HERE/run-yt-mp3.sh" /usr/local/bin/run-yt-mp3.sh
install -m 644 "$HERE/kokoa-altare.conf" /etc/supervisor/conf.d/kokoa-altare.conf
install -m 644 "$HERE/yt-mp3.conf" /etc/supervisor/conf.d/kokoa-yt-mp3.conf

if [ -e /opt/kokoa-altare/current ]; then
  supervisorctl reread
  supervisorctl update kokoa-altare kokoa-yt-mp3
  supervisorctl status kokoa-altare kokoa-yt-mp3 || true
else
  echo ">> belum ada rilis di /opt/kokoa-altare/current; jalankan deploy.sh dari laptop."
fi
