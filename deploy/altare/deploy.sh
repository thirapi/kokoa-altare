#!/bin/bash
# Deploy dari laptop ke Altare (repo privat, jadi server tidak perlu akses GitHub):
#   bash deploy/altare/deploy.sh            # deploy HEAD
#   ALTARE_SSH=altare bash deploy/altare/deploy.sh
# Kirim snapshot `git archive HEAD` -> /opt/kokoa-altare/releases/<sha>, npm ci,
# pindahkan symlink current, restart lewat supervisord, cek /health. Simpan 3 rilis terakhir.
set -euo pipefail
SSH_HOST="${ALTARE_SSH:-altare}"
cd "$(git rev-parse --show-toplevel)"

if [ -n "$(git status --porcelain)" ]; then
  echo "working tree kotor; commit dulu supaya yang dideploy = yang ada di git" >&2
  exit 1
fi
SHA="$(git rev-parse --short HEAD)"
echo ">> tes lokal"
npm test --silent > /tmp/kokoa-altare-test.log 2>&1 || { tail -40 /tmp/kokoa-altare-test.log; exit 1; }
grep -E "Tests +[0-9]" /tmp/kokoa-altare-test.log || true

echo ">> kirim rilis $SHA ke $SSH_HOST"
git archive --format=tar HEAD | ssh "$SSH_HOST" "set -e
  R=/opt/kokoa-altare/releases/$SHA
  rm -rf \"\$R\" && mkdir -p \"\$R\" && tar -x -C \"\$R\"
  bash \"\$R/deploy/altare/setup.sh\"   # idempoten: Node, env, wrapper & conf supervisord
  cd \"\$R\" && PATH=/opt/node/bin:\$PATH npm ci --omit=dev --no-audit --no-fund --silent
  ln -sfn \"\$R\" /opt/kokoa-altare/current.new && mv -T /opt/kokoa-altare/current.new /opt/kokoa-altare/current
  supervisorctl reread >/dev/null && supervisorctl update kokoa-altare kokoa-yt-mp3 >/dev/null
  supervisorctl restart kokoa-altare kokoa-yt-mp3 || supervisorctl restart kokoa-altare
  ls -1dt /opt/kokoa-altare/releases/* | tail -n +4 | xargs -r rm -rf
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS -m 3 http://127.0.0.1:8090/health; then echo; exit 0; fi
    sleep 1
  done
  echo 'health check gagal; lihat /var/log/supervisor/kokoa-altare.err.log' >&2
  exit 1"
echo ">> rilis $SHA live di $SSH_HOST"
