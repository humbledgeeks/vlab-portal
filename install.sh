#!/usr/bin/env bash
# Installs vLab Portal on a Linux host (RHEL / Rocky / Alma 9+) as a rootless Podman container
# that starts at boot (systemd user unit, Quadlet). Safe to re-run.
#
#   * builds the portal image: Node 24, PowerShell 7, VCF.PowerCLI and NetApp.ONTAP (nothing is
#     installed on the host itself)
#   * asks for the lab settings (or keeps an existing config.json, e.g. one copied from Windows).
#     With --labbuilder-vars it offers to take them, and the two logins, from LabBuilder's main vars file
#   * asks for the vCenter and ONTAP logins and saves them in ./data, readable by this account only.
#     PowerShell can't encrypt them on Linux as it does on Windows.
#   * finds Guacamole on this host (guacamole/install-guacamole.sh) for the Connect button
#   * installs and starts the vlab-portal service. With --labbuilder-vars it also sets up
#     linux/diagrams.sh, which gives templates that have no diagram one from LabBuilder, and
#     linux/builder.py, which runs LabBuilder builds for the portal
#
# Run as the account that will own the portal, not root:
#   ./install.sh [--port 8090] [--labbuilder-vars ~/LabBuilder/vars/main.yml] [--guacamole-url URL] [--guacamole-key KEY]
#                [--skip-credentials] [--skip-service]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT=""; GUAC_URL=""; GUAC_KEY=""; SKIP_CRED=0; SKIP_SVC=0; LB_VARS=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --labbuilder-vars) LB_VARS="$2"; shift 2 ;;
    --guacamole-url) GUAC_URL="$2"; shift 2 ;;
    --guacamole-key) GUAC_KEY="$2"; shift 2 ;;
    --skip-credentials) SKIP_CRED=1; shift ;;
    --skip-service) SKIP_SVC=1; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

step() { printf '\n==> %s\n' "$1"; }
info() { printf '    %s\n' "$1"; }
warn() { printf '    ! %s\n' "$1"; }
die()  { printf 'ERROR: %s\n' "$1" >&2; exit 1; }
ask()  { local a; read -r -p "    $1${2:+ [$2]}: " a; printf '%s' "${a:-$2}"; }   # [default] shown only when there is one
ask_required() { local v=""; while [[ -z "$v" ]]; do v="$(ask "$1" "$2")"; done; printf '%s' "$v"; }
# runs linux/setup.ps1 inside the image, with config.json and data/ mounted; input on stdin
helper() {
  podman run --rm -i -v "$ROOT/config.json:/portal/config.json:z" -v "$ROOT/data:/portal/data:z" \
    localhost/vlab-portal pwsh -NoProfile -NonInteractive -File /portal/linux/setup.ps1 -Action "$1"
}
value() { sed -n "s/^$1=//p" <<<"$2"; }
yes_no() { local a; a="$(ask "$1 (y/n)" y)"; [[ "$a" == [Yy]* ]]; }
# LabBuilder's main vars file, then its secrets file when there is one (its values win)
lb_vars() { cat "$LB_VARS"; echo; local sec; sec="$(dirname "$LB_VARS")/secrets.yml"; if [[ -f "$sec" ]]; then cat "$sec"; fi; }

# ------------------------------------------------------------------------------- checks
step 'Checking prerequisites'
[[ $EUID -ne 0 ]] || die 'Run this as the account that will own the portal, not root (it runs as a rootless container).'
command -v podman >/dev/null 2>&1 || die 'podman is not installed:  sudo dnf install -y podman'
[[ "$ROOT" != *[[:space:]]* ]] || die "Install the portal in a path without spaces (now: $ROOT)."
[[ -z "$LB_VARS" || -r "$LB_VARS" ]] || die "Can't read the LabBuilder vars file: $LB_VARS"
mkdir -p "$ROOT/data/build-requests" "$ROOT/data/blueprint-requests" "$ROOT/catalog" "$ROOT/logs" "$ROOT/builds"
chmod 700 "$ROOT/data" "$ROOT/builds"
[[ -f "$ROOT/config.json" ]] || ( umask 077; : > "$ROOT/config.json" )
chmod 600 "$ROOT/config.json"
info "Portal folder : $ROOT"
info "Runs as       : $USER"

# -------------------------------------------------------------------------------- image
step 'Building the portal image (several minutes the first time)'
podman build -t vlab-portal "$ROOT" > "$ROOT/logs/build.log" 2>&1 || { tail -20 "$ROOT/logs/build.log"; die "The image build failed (full log: $ROOT/logs/build.log). It needs HTTPS access to registry.access.redhat.com, packages.microsoft.com, the PowerShell Gallery and registry.npmjs.org."; }
info 'Image localhost/vlab-portal ready.'

# ------------------------------------------------------------------------------ settings
have="$(helper config </dev/null)"
if [[ -n "$(value vcenter "$have")" ]]; then
  step 'Keeping existing settings (config.json)'
  o="$(value ontap "$have")"; info "vCenter $(value vcenter "$have"); ONTAP ${o:-none (cloning off)}"; unset o
  answers=""
else
  step 'Lab infrastructure settings'
  answers="port=${PORT:-8090}"$'\n'
  preset=""   # settings taken from LabBuilder; those questions are not asked
  if [[ -n "$LB_VARS" ]]; then
    found="$(lb_vars | helper labbuilder)"
    LB_LOGINS="$(value logins "$found")"
    if [[ -n "$(value vcenter "$found")$(value esxiHost "$found")" ]]; then
      info "LabBuilder's settings ($LB_VARS):"
      while IFS='=' read -r k v; do [[ "$k" == logins ]] || printf '      %-13s %s\n' "$k" "$v"; done <<<"$found"
      if yes_no 'Use these for the portal?'; then preset="$found"; else LB_LOGINS=""; fi
    else
      info "No vCenter or ESXi host in $LB_VARS (the portal needs one); asking instead."
      LB_LOGINS=""
    fi
    unset found
  fi
  add() { local v; v="$(value "$1" "$preset")"; answers+="$1=${v:-$(ask_required "$2" "$3")}"$'\n'; }
  add siteName     'Portal name shown in the browser' 'vLab Portal'
  # no vCenter, or vCenter is the ESXi host itself: a standalone host (LabBuilder's test), labs in resource pools
  vc="$(value vcenter "$preset")"; esx="$(value esxiHost "$preset")"
  [[ -n "$vc$esx" ]] || vc="$(ask 'vCenter server (FQDN or IP); leave empty for a standalone ESXi host' '')"
  answers+="vcenter=$vc"$'\n'
  if [[ -n "$vc" && "$vc" != "$esx" ]]; then
    [[ -z "$esx" ]] || answers+="esxiHost=$esx"$'\n'
    add cluster      'vSphere cluster that runs the labs' ''
  else
    answers+="esxiHost=${esx:-$(ask_required 'ESXi host (FQDN or IP)' '')}"$'\n'
  fi
  unset vc esx
  add vswitchType  'Switch type for lab port groups: standard or distributed' 'standard'
  add vswitch      'vSwitch for lab port groups: a standard vSwitch on every host of that cluster, or a distributed switch' 'vSwitch0'
  add wanPortgroup "Port group for the lab gateways' WAN side" 'VM Network'
  add vlanBase     'Lab VLANs are allocated above this number (your switches must trunk the range)' '1000'
  # without ONTAP there is nothing to clone: built labs only, on a local datastore (LabBuilder's lab_vm_datastore)
  nc="$(value ontapCluster "$preset")"
  [[ -n "$nc" || -n "$(value vmDatastore "$preset")" ]] || nc="$(ask 'ONTAP cluster management address; leave empty for none (cloning off)' '')"
  answers+="ontapCluster=$nc"$'\n'
  if [[ -n "$nc" ]]; then
    add svm          'ONTAP SVM that holds the lab volumes' ''
    add datastore    'NFS datastore (from that SVM) whose junction holds the lab volumes' ''
  else
    add vmDatastore  'Datastore the built labs are on (LabBuilder lab_vm_datastore)' ''
  fi
  unset nc
  add firstId      'Lab copies are numbered after this' '1000'
  add autostart    'Start lab copies right after provisioning (true/false)' 'false'
  add rdpDomain    'Default RDP domain for lab jumphosts' 'lab'
  add rdpUser      'Default RDP user for lab jumphosts' 'administrator'
  read -r -s -p '    Default RDP password for lab jumphosts: ' rdp_pw; echo
  answers+="rdpPassword=$rdp_pw"$'\n'; unset rdp_pw
fi

# ----------------------------------------------------------------------------- guacamole
step 'Remote desktop (Apache Guacamole)'
if [[ -z "$GUAC_URL" && -z "$(value guacamole "$have")" ]]; then
  if [[ -f "$HOME/guacamole/guacamole.env" ]]; then
    gport="$(sed -n 's/^PublishPort=\([0-9]*\):.*/\1/p' "$HOME/.config/containers/systemd/guacamole.pod" 2>/dev/null | head -1)"
    ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
    GUAC_URL="http://${ip:-localhost}:${gport:-8085}/guacamole"
    GUAC_KEY="$(sed -n 's/^JSON_SECRET_KEY=//p' "$HOME/guacamole/guacamole.env")"
    info "Found Guacamole on this host: $GUAC_URL"
  else
    info 'Optional; see README "Remote desktop". Press Enter to skip for now.'
    GUAC_URL="$(ask 'Guacamole URL, e.g. http://10.0.0.5:8085/guacamole' '')"
    [[ -z "$GUAC_URL" ]] || GUAC_KEY="$(ask 'Guacamole JSON secret key (32 hex characters)' '')"
  fi
fi
[[ -z "$GUAC_URL" ]] || answers+="guacamoleUrl=$GUAC_URL"$'\n'
[[ -z "$GUAC_KEY" ]] || answers+="guacamoleKey=$GUAC_KEY"$'\n'
have="$(printf '%s' "$answers" | helper config)"
unset answers GUAC_KEY
PORT="$(value port "$have")"
if [[ -n "$(value guacamole "$have")" ]]; then info "Connect button uses $(value guacamole "$have")"; else info 'Connect button off until configured.'; fi

# ---------------------------------------------------------------------------- credentials
if [[ $SKIP_CRED -eq 0 ]]; then
  step 'vCenter / ONTAP logins (saved in ./data, readable by this account only; not encrypted on Linux)'
  if [[ -n "${LB_LOGINS:-}" ]] && yes_no "Copy the saved login(s) from LabBuilder's vars too (${LB_LOGINS//,/ and })?"; then
    lb_vars | helper labbuildercred >/dev/null
  fi
  vsphere="vCenter $(value vcenter "$have")|administrator@vsphere.local"
  [[ -z "$(value standalone "$have")" ]] || vsphere="ESXi host $(value vcenter "$have")|root"
  logins=("vcenter|$vsphere")
  [[ -z "$(value ontap "$have")" ]] || logins+=("ontap|ONTAP cluster $(value ontap "$have")|admin")
  for c in "${logins[@]}"; do
    IFS='|' read -r name what default_user <<<"$c"
    if [[ -f "$ROOT/data/$name.cred.xml" && "$(printf '%s\n' "$name" | helper credok)" == ok ]]; then
      info "Using the saved login for $what"
      continue
    fi
    user="$(ask_required "User for $what" "$default_user")"
    read -r -s -p "    Password for $user: " pw; echo
    printf '%s\n' "$name" "$user" "$pw" | helper cred >/dev/null
    unset pw
    info "Saved the login for $what"
  done
  step 'Testing the connections'
  helper test </dev/null || warn 'Fix the setting or login (delete data/*.cred.xml to be asked again), then re-run ./install.sh.'
fi

# -------------------------------------------------------------------------------- service
if [[ $SKIP_SVC -eq 1 ]]; then
  step 'Skipping the service (--skip-service)'
else
  step 'Service vlab-portal (rootless Podman, systemd user unit)'
  Q="$HOME/.config/containers/systemd"; mkdir -p "$Q"
  cat > "$Q/vlab-portal.container" <<UNIT
[Unit]
Description=vLab Portal
[Container]
Image=localhost/vlab-portal:latest
ContainerName=vlab-portal
# an init process passes the stop signal on to node, so the portal stops at once and cleanly
RunInit=true
PublishPort=$PORT:$PORT
Volume=$ROOT/config.json:/portal/config.json:z
Volume=$ROOT/data:/portal/data:z
Volume=$ROOT/catalog:/portal/catalog:z
Volume=$ROOT/builds:/portal/builds:ro,z
[Service]
Restart=always
[Install]
WantedBy=default.target
UNIT
  # templates without a diagram get one from LabBuilder (linux/diagrams.sh) whenever the portal's list changes
  LB_DIR=""; [[ -z "$LB_VARS" ]] || LB_DIR="$(cd "$(dirname "$LB_VARS")/.." && pwd)"
  if [[ -n "$LB_DIR" && -x "$LB_DIR/scripts/inv2drawio.py" ]]; then
    U="$HOME/.config/systemd/user"; mkdir -p "$U"
    cat > "$U/vlab-portal-diagrams.path" <<UNIT
[Unit]
Description=vLab Portal: the list of templates without a diagram changed
[Path]
PathChanged=$ROOT/data/diagrams-wanted.txt
[Install]
WantedBy=default.target
UNIT
    # a login shell, so LabBuilder's Python venv is active as it is in a terminal
    cat > "$U/vlab-portal-diagrams.service" <<UNIT
[Unit]
Description=vLab Portal: get missing diagrams from LabBuilder
[Service]
Type=oneshot
Environment="LABBUILDER_DIR=$LB_DIR"
ExecStart=/bin/bash -lc $ROOT/linux/diagrams.sh
UNIT
    info "Missing diagrams come from LabBuilder ($LB_DIR)."
  fi
  if [[ -n "$LB_DIR" && -x "$LB_DIR/.venv/bin/ansible-playbook" ]]; then
    U="$HOME/.config/systemd/user"; mkdir -p "$U"
    cat > "$U/vlab-portal-builder.path" <<UNIT
[Unit]
Description=vLab Portal: a LabBuilder build was requested
[Path]
PathExistsGlob=$ROOT/data/build-requests/*.json
[Install]
WantedBy=default.target
UNIT
    cat > "$U/vlab-portal-blueprints.path" <<UNIT
[Unit]
Description=vLab Portal: LabBuilder's blueprints changed, or an admin wants to change one
[Path]
PathExistsGlob=$ROOT/data/blueprint-requests/*.json
PathChanged=$LB_DIR/inventories
PathChanged=$LB_DIR/inventories/priv
PathChanged=$LB_DIR/files
[Install]
WantedBy=default.target
UNIT
    # both also run once at boot: to mark a build that a host restart cut off, and to list the blueprints
    for s in builder blueprints; do
      cat > "$U/vlab-portal-$s.service" <<UNIT
[Unit]
Description=vLab Portal: LabBuilder $([[ $s == builder ]] && echo 'build runner' || echo 'blueprint list')
# copying many files to LabBuilder starts it often; that must not disable it
StartLimitIntervalSec=0
[Service]
Type=oneshot
Environment="LABBUILDER_DIR=$LB_DIR"
ExecStart=/usr/bin/python3 $ROOT/linux/builder.py$([[ $s == builder ]] || echo ' --blueprints')
Restart=on-failure
RestartSec=10
[Install]
WantedBy=default.target
UNIT
    done
    info "Labs can be built with LabBuilder ($LB_DIR)."
  fi
  systemctl --user daemon-reload
  if [[ -f "$HOME/.config/systemd/user/vlab-portal-blueprints.path" ]]; then
    for s in builder blueprints; do
      systemctl --user enable -q "vlab-portal-$s.service"
      systemctl --user enable -q --now "vlab-portal-$s.path"
      systemctl --user restart "vlab-portal-$s.path"   # an update can change what it watches
      systemctl --user start --no-block "vlab-portal-$s.service"
    done
  fi
  [[ ! -f "$HOME/.config/systemd/user/vlab-portal-diagrams.path" ]] || systemctl --user enable -q --now vlab-portal-diagrams.path
  # the path unit runs only when the list changes; one run now covers a list from before this install
  [[ ! -f "$HOME/.config/systemd/user/vlab-portal-diagrams.path" ]] || systemctl --user start --no-block vlab-portal-diagrams.service || true
  systemctl --user restart vlab-portal.service
  ok=0
  for _ in $(seq 1 30); do
    if curl -fs -o /dev/null "http://127.0.0.1:$PORT/"; then ok=1; break; fi
    sleep 2
  done
  [[ $ok -eq 1 ]] || warn "The portal did not answer on port $PORT yet; check:  journalctl --user -u vlab-portal -n 50"
  if [[ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != "yes" ]]; then
    warn 'Run once so the portal keeps running after you log out and starts at boot:'
    info "  sudo loginctl enable-linger $USER"
  fi
  if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active -q firewalld; then
    # listing the ports needs root on some hosts; then we can't tell, so say how to open it anyway
    if ports="$(firewall-cmd --list-ports 2>/dev/null)" && grep -qw "$PORT/tcp" <<<"$ports"; then :; else
      warn "firewalld is on. If port $PORT is not open yet, open it with:"
      info "  sudo firewall-cmd --permanent --add-port=$PORT/tcp && sudo firewall-cmd --reload"
    fi
  fi
fi

# ----------------------------------------------------------------------------------- done
ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo
echo '============================================================'
echo ' vLab Portal installed'
echo "   URL : http://${ip:-<this-host>}:$PORT"
if [[ -f "$ROOT/data/initial-admin-password.txt" ]]; then
  echo "   First sign-in: user 'admin', one-time password in $ROOT/data/initial-admin-password.txt"
fi
echo '   Log : journalctl --user -u vlab-portal -f'
[[ -n "$(value guacamole "$have")" ]] || echo '   Connect button is off until Guacamole is set up; see README "Remote desktop".'
echo '============================================================'
