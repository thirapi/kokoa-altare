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
mkdir -p /var/lib/kokoa-altare /var/backups/kokoa-altare
chmod 700 /var/lib/kokoa-altare /var/backups/kokoa-altare

mkdir -p /opt/kokoa-altare/releases /etc/kokoa-altare
chmod 700 /etc/kokoa-altare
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
chmod 600 /etc/kokoa-altare/env

install -m 700 "$HERE/run-kokoa-altare.sh" /usr/local/bin/run-kokoa-altare.sh
install -m 644 "$HERE/kokoa-altare.conf" /etc/supervisor/conf.d/kokoa-altare.conf

if [ -e /opt/kokoa-altare/current ]; then
  supervisorctl reread
  supervisorctl update kokoa-altare
  supervisorctl status kokoa-altare || true
else
  echo ">> belum ada rilis di /opt/kokoa-altare/current; jalankan deploy.sh dari laptop."
fi
