#!/usr/bin/env bash
# Keep a Linux box's dotfiles current with no one at the keyboard.
#
# Installs the dotfiles-update systemd user timer, which runs `dot update` once
# a day and logs to the journal (`journalctl --user -u dotfiles-update`). The
# service runs `dot` through the user's login shell so it sees the same PATH an
# interactive session does; `dot` decides whether to install or update a tool
# by finding it on PATH. Lingering keeps the user's systemd running, and the
# timer with it, while the user is logged out.
#
# Run by `dot service start`; does nothing on macOS.
set -euo pipefail

if [[ "$(uname -s)" != Linux ]]; then
    exit 0
fi
if [[ ! -d /run/systemd/system ]] || ! command -v systemctl >/dev/null 2>&1; then
    echo "Skipping the daily dot update: requires systemd." >&2
    exit 1
fi

readonly unit=dotfiles-update
readonly unit_dir="${DOT_UPDATE_UNIT_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user}"
dotfiles_dir=$(cd "$(dirname "$(realpath "$0")")/../.." && pwd)
readonly dotfiles_dir
user=$(id -un)
readonly user
login_shell=$(getent passwd "$user" | cut -d: -f7)
readonly login_shell="${login_shell:-/bin/bash}"

write_service() {
    cat <<EOF
[Unit]
Description=Pull the dotfiles and rerun dot setup

[Service]
Type=oneshot
Environment=DOTFILES_DIR=$dotfiles_dir
ExecStart=$login_shell -l -c 'exec $dotfiles_dir/dot update'
TimeoutStartSec=4h
EOF
}

write_timer() {
    cat <<EOF
[Unit]
Description=Run dot update daily

[Timer]
OnCalendar=*-*-* 04:00:00
RandomizedDelaySec=30min
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

# Writes $2 to $1 when it differs; returns 0 when the file changed.
update_file() {
    local path=$1 content=$2
    if [[ -f "$path" && "$(cat "$path")" == "$content" ]]; then
        return 1
    fi
    printf '%s\n' "$content" > "$path"
}

ensure_linger() {
    if [[ "$(loginctl show-user "$user" --property=Linger --value 2>/dev/null)" == yes ]]; then
        return 0
    fi
    if loginctl enable-linger "$user" 2>/dev/null || sudo -n loginctl enable-linger "$user"; then
        echo "Enabled lingering for $user, so the timer runs while $user is logged out."
    else
        echo "Could not enable lingering for $user: the timer stops when $user logs out." >&2
        return 1
    fi
}

mkdir -p "$unit_dir"
changed=0
update_file "$unit_dir/$unit.service" "$(write_service)" && changed=1
update_file "$unit_dir/$unit.timer" "$(write_timer)" && changed=1

if (( changed )); then
    systemctl --user daemon-reload
fi
if ! systemctl --user is-enabled --quiet "$unit.timer" \
    || ! systemctl --user is-active --quiet "$unit.timer"; then
    systemctl --user enable --now "$unit.timer"
fi

ensure_linger
