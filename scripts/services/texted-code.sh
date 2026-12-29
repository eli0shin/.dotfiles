#!/usr/bin/env bash
# Receive the sign-in codes texted to Eli's iPhone on omarchy, so its agents get them without
# the MacBook. The phone posts them over Tailscale; `texted-code` receives, reads and deletes them.
#
# Run by `dot service start`. The service starts at boot, without a login (dot-update.sh enables
# lingering), and comes back when it stops. It can start before Tailscale is up, and retries
# until then. A machine without Omarchy gets none of it.
set -euo pipefail

[[ "$(uname -s)" == Linux ]] || exit 0
[[ -d "${OMARCHY_PATH:-/usr/share/omarchy}" ]] || exit 0

readonly unit=texted-code
readonly unit_dir="${TEXTED_CODE_UNIT_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user}"
readonly path="$unit_dir/$unit.service"
program=$(realpath "$(dirname "$0")/../../home/.local/bin/texted-code")
readonly program

if ! tailscale=$(command -v tailscale); then
    echo "texted-code needs Tailscale, which isn't installed." >&2
    exit 1
fi

# The checksum makes a changed program a changed unit, which restarts it.
content=$(cat <<UNIT
# $(sha256sum < "$program" | cut -d' ' -f1)
[Unit]
Description=Receive sign-in codes texted to Eli's iPhone
StartLimitIntervalSec=0

[Service]
Environment=PATH=$(dirname "$tailscale"):/usr/bin
ExecStart=/usr/bin/python3 $program serve
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
UNIT
)

if [[ ! -f "$path" || "$(cat "$path")" != "$content" ]]; then
    mkdir -p "$unit_dir"
    printf '%s\n' "$content" > "$path"
    systemctl --user daemon-reload
    systemctl --user enable "$unit"
    systemctl --user restart "$unit"
fi
systemctl --user is-enabled --quiet "$unit" || systemctl --user enable "$unit"
systemctl --user is-active --quiet "$unit" || systemctl --user start "$unit"
