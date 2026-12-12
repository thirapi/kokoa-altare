#!/bin/bash
# Setup sekali di server Altare (jalankan SEBAGAI root di Altare, dari folder rilis):
#   bash deploy/altare/setup.sh
# Idempoten: aman dijalankan ulang. Tidak pernah menimpa /etc/kokoa-altare/env yang sudah ada.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"

if ! command -v node >/dev/null; then
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends nodejs npm
fi
node -e 'const [maj]=process.versions.node.split(".").map(Number); if (maj < 20) { console.error("butuh Node >= 20, dapat " + process.version); process.exit(1); }'

mkdir -p /opt/kokoa-altare/releases /etc/kokoa-altare
chmod 700 /etc/kokoa-altare
if [ ! -f /etc/kokoa-altare/env ]; then
  (umask 077; cat > /etc/kokoa-altare/env <<'ENV'
# Isi RUNNER_SECRET dengan nilai yang SAMA dengan GitHub Secret RUNNER_SECRET.
# Key provider (Gemini, dll) TIDAK disimpan di sini: Worker meneruskannya per job.
RUNNER_SECRET=
WORKER_URL=https://kokoa-altare.thirapi.workers.dev
PORT=8090
HOST=127.0.0.1
ALTARE_MAX_JOBS=2
ALTARE_EXECUTION_TIMEOUT_MS=900000
ALTARE_DRAIN_MS=90000
KOKOA_MAX_HEAP_MB=768
NODE_OPTIONS=--dns-result-order=ipv4first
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
