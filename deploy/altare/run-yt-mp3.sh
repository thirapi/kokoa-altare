#!/bin/bash
# /usr/local/bin/run-yt-mp3.sh (chmod 700, dipasang oleh setup.sh)
set -euo pipefail
set -a
# shellcheck disable=SC1091
source /etc/kokoa-altare/env
set +a
export PATH="/opt/node/bin:/usr/local/bin:$PATH"
export HOST="127.0.0.1"
export PORT="${YT_MP3_PORT:-8091}"
export CACHE_DIR="${YT_MP3_CACHE_DIR:-/var/cache/kokoa-yt-mp3}"
export MAX_JOBS="${YT_MP3_MAX_JOBS:-1}"
export YTDLP_COOKIES_FILE="${YTDLP_COOKIES_FILE:-/etc/kokoa-altare/yt-cookies.txt}"
cd /opt/kokoa-altare/current
exec /opt/node/bin/node --no-network-family-autoselection --dns-result-order=ipv4first --max-old-space-size=192 scripts/yt-mp3-server/server.js
