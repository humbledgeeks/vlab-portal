#!/usr/bin/env bash
# Updates vLab Portal on Linux in place: git pull, rebuild the image, back up the database, restart.
# Settings, logins, users and history (config.json, data/, catalog/) are kept.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

if [[ -d .git ]]; then
  echo '==> git pull'
  git pull --ff-only || { echo 'git pull failed; resolve it and run update.sh again.' >&2; exit 1; }
fi

echo '==> Rebuilding the portal image'
mkdir -p logs
podman build -t vlab-portal . > logs/build.log 2>&1 || { tail -20 logs/build.log; echo 'The image build failed (logs/build.log); the running portal was left alone.' >&2; exit 1; }

echo '==> Stopping the portal and backing up data/portal.db'
systemctl --user stop vlab-portal.service 2>/dev/null || true
if [[ -f data/portal.db ]]; then
  bak="data/portal-$(date +%Y%m%d-%H%M%S).db.bak"
  cp -pP --remove-destination data/portal.db "$bak"
  # the latest changes may still be in the -wal file; under this name SQLite reads it with the backup
  if [[ -f data/portal.db-wal ]]; then cp -pP --remove-destination data/portal.db-wal "$bak-wal"; fi
fi

echo '==> Starting the portal'
systemctl --user start vlab-portal.service
sleep 5
echo "Service state: $(systemctl --user is-active vlab-portal.service). Log: journalctl --user -u vlab-portal -f"
