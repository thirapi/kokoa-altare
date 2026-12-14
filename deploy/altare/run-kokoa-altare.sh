#!/bin/bash
# /usr/local/bin/run-kokoa-altare.sh (chmod 700, dipasang oleh setup.sh)
# Secret dibaca dari file, bukan argumen, supaya tidak muncul di `ps aux`.
set -euo pipefail
set -a
# shellcheck disable=SC1091
source /etc/kokoa-altare/env
set +a
cd /opt/kokoa-altare/current
# RAM container 4 GiB dipakai bersama MariaDB, Grafana, komunikasi, dll.
# Batasi heap supaya kebocoran memori tidak memicu OOMKill seluruh container.
exec /opt/node/bin/node --no-network-family-autoselection --dns-result-order=ipv4first --max-old-space-size="${KOKOA_MAX_HEAP_MB:-768}" server/altare.js
