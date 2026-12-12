#!/usr/bin/env bash
# Removes the vLab Portal service and image from this Linux host.
# Never touches vCenter, ONTAP, Guacamole or any lab. Lab copies keep running.
# By default the portal's data (users, permissions, job history) is kept in ./data;
# add --remove-data to delete it too.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNIT="$HOME/.config/containers/systemd/vlab-portal.container"

if [[ -f "$UNIT" ]] && grep -q "Volume=$ROOT/data:" "$UNIT"; then
  systemctl --user stop vlab-portal.service 2>/dev/null || true
  systemctl --user disable -q --now vlab-portal-diagrams.path 2>/dev/null || true
  systemctl --user disable -q --now vlab-portal-{builder,blueprints}.{path,service} 2>/dev/null || true
  rm -f "$UNIT" "$HOME/.config/systemd/user"/vlab-portal-{diagrams,builder,blueprints}.{path,service}
  systemctl --user daemon-reload
  systemctl --user reset-failed vlab-portal.service 2>/dev/null || true
  echo 'Removed the vlab-portal service.'
elif [[ -f "$UNIT" ]]; then
  echo "The vlab-portal service belongs to another folder; left alone."
  exit 0
fi
podman rmi localhost/vlab-portal >/dev/null 2>&1 && echo 'Removed the image localhost/vlab-portal.' || true
if [[ "${1:-}" == "--remove-data" ]]; then
  rm -rf "$ROOT/data" "$ROOT/builds"
  echo 'Deleted portal data (users, permissions, history).'
else
  echo "Kept portal data in $ROOT/data (use --remove-data to delete)."
fi
