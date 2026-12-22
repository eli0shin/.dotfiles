#!/usr/bin/env bash
# Keep a Linux box's dotfiles current with no one at the keyboard.
#
# `install` (the default, run by `dot service start`) schedules `dot update`
# once a day:
# - With systemd, as the dotfiles-update user timer, logging to the journal
#   (`journalctl --user -u dotfiles-update`). Lingering keeps the user's
#   systemd running, and the timer with it, while the user is logged out.
# - Without systemd (a container such as devbox), as a user crontab entry that
#   runs `run`, logging to ~/.local/state/dotfiles/update.log.
#
# `dot` runs through the user's login shell so it sees the same PATH an
# interactive session does; `dot` decides whether to install or update a tool
# by finding it on PATH. Does nothing on macOS.
set -euo pipefail

# Before any Linux-only lookup: macOS has no getent.
if [[ "$(uname -s)" != Linux ]]; then
    exit 0
fi

readonly unit=dotfiles-update
readonly unit_dir="${DOT_UPDATE_UNIT_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user}"
readonly systemd_run_dir="${DOT_UPDATE_SYSTEMD_RUN_DIR:-/run/systemd/system}"
readonly log_dir="${DOT_UPDATE_LOG_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/dotfiles}"
readonly log_file="$log_dir/update.log"
# The cron log keeps this much before it rotates to update.log.1.
readonly log_limit_bytes="${DOT_UPDATE_LOG_LIMIT_BYTES:-$((1024 * 1024))}"
readonly cron_marker="# $unit"
source_script=$(realpath "$0")
readonly source_script
dotfiles_dir=$(cd "$(dirname "$source_script")/../.." && pwd)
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

install_timer() {
    mkdir -p "$unit_dir"
    local changed=0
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
}

install_cron() {
    local entry current wanted
    entry="17 4 * * * /bin/bash '$source_script' run $cron_marker"
    # `crontab -l` fails when the user has no crontab yet.
    current=$(crontab -l 2>/dev/null || true)
    wanted=$(
        printf '%s\n' "$current" | grep -vF -- "$cron_marker" | sed '/^$/d' || true
        printf '%s\n' "$entry"
    )
    if [[ "$current" != "$wanted" ]]; then
        printf '%s\n' "$wanted" | crontab -
        echo "Scheduled the daily dot update in $user's crontab."
    fi

    if ! pgrep -x cron >/dev/null 2>&1 && ! pgrep -x crond >/dev/null 2>&1; then
        echo "No cron daemon is running: the daily dot update will not run until one starts." >&2
        return 1
    fi
}

install() {
    if [[ -d "$systemd_run_dir" ]] && command -v systemctl >/dev/null 2>&1; then
        install_timer
    elif command -v crontab >/dev/null 2>&1; then
        install_cron
    else
        echo "Skipping the daily dot update: requires systemd or cron." >&2
        return 1
    fi
}

# Cron gives its jobs only /usr/bin:/bin, and the login shell adds no sbin
# dir, so `dot` would miss system tools such as update-ca-certificates and
# skip their steps. Appends the system dirs missing from PATH, keeping the
# caller's own dirs and their order.
with_system_path() {
    local dir path=${PATH:-}
    for dir in /usr/local/sbin /usr/local/bin /usr/sbin /usr/bin /sbin /bin; do
        [[ ":$path:" == *":$dir:"* ]] || path=${path:+$path:}$dir
    done
    echo "$path"
}

# Cron's run: one dated, appended section of update.log per run.
run() {
    mkdir -p "$log_dir"
    if [[ -f "$log_file" ]] && (( $(stat -c %s "$log_file") > log_limit_bytes )); then
        mv -f "$log_file" "$log_file.1"
    fi

    local status=0
    {
        echo "=== $(date -Is) dot update"
        PATH="$(with_system_path)" DOTFILES_DIR="$dotfiles_dir" "$login_shell" -l -c "exec '$dotfiles_dir/dot' update" </dev/null \
            || status=$?
        echo "=== $(date -Is) dot update exited $status"
    } >> "$log_file" 2>&1
    return "$status"
}

case "${1:-install}" in
    install)
        install
        ;;
    run)
        run
        ;;
    *)
        echo "Usage: $0 [install|run]" >&2
        exit 2
        ;;
esac
