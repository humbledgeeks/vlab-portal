#!/usr/bin/env bash
# Gives portal templates that have no diagram one from LabBuilder on this host.
# For each name in data/diagrams-wanted.txt (the portal keeps that list) that is also a LabBuilder
# blueprint, it runs LabBuilder's "make diagram" (a no-op when LabBuilder already has the PNG) and
# copies the PNG into catalog/. A diagram that is already in catalog/ is never replaced.
# install.sh --labbuilder-vars sets up a systemd path unit that runs this whenever the list changes.
# By hand:  linux/diagrams.sh     (LabBuilder in ~/LabBuilder, or set LABBUILDER_DIR)
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LB="${LABBUILDER_DIR:-$HOME/LabBuilder}"
WANTED="$ROOT/data/diagrams-wanted.txt"
[[ -f "$WANTED" && -f "$LB/Makefile" ]] || exit 0

while IFS= read -r name; do
  [[ "$name" =~ ^lab_[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$ ]] || continue
  [[ ! -e "$ROOT/catalog/$name.png" && ! -e "$ROOT/catalog/$name.jpg" ]] || continue
  [[ -f "$LB/inventories/$name.yml" || -f "$LB/inventories/priv/$name.yml" ]] || continue
  make -C "$LB" --no-print-directory diagram "$name" </dev/null || true
  if [[ -f "$LB/diagrams/$name.png" ]]; then
    # by way of builds/, which the container can't write to: it could make the copy follow a link to another file
    tmp="$(mktemp "$ROOT/builds/.diagram.XXXXXX")" && cp "$LB/diagrams/$name.png" "$tmp" && mv -T "$tmp" "$ROOT/catalog/$name.png" \
      && echo "$name: diagram taken from LabBuilder"
  else
    echo "$name: LabBuilder could not draw a diagram" >&2
  fi
done < "$WANTED"
