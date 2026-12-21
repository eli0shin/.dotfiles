#!/usr/bin/env bash
# Keep quickshell's runtime logs from filling $XDG_RUNTIME_DIR (a small tmpfs).
#
# Quickshell writes log.log and log.qslog into each instance's runtime dir and
# never trims them. Its detailed log (log.qslog) records every DEBUG message of
# every quickshell.* category, whatever the log rules say, so a long-running
# shell grows it without bound; the dirs of instances that exit stay behind.
#
# `install` (the default, run by `dot service start`) installs a systemd user
# timer that runs `trim` every few minutes. `trim` removes the runtime dirs of
# dead instances and punches out the middle of any live log grown past the
# limit, keeping its head (header and startup) and whatever is written next.
set -euo pipefail

readonly unit=dotfiles-quickshell-logs
readonly unit_dir="${QUICKSHELL_LOGS_UNIT_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user}"
readonly run_dir="${QUICKSHELL_RUN_DIR:-${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/quickshell}"
# Per log file, counted in allocated bytes: a punched hole uses no memory.
readonly limit_bytes="${QUICKSHELL_LOG_LIMIT_BYTES:-$((32 * 1024 * 1024))}"
readonly keep_bytes="${QUICKSHELL_LOG_KEEP_BYTES:-$((1024 * 1024))}"
# A starting instance creates its dir a moment before it locks instance.lock.
readonly grace_seconds="${QUICKSHELL_DEAD_GRACE_SECONDS:-300}"
source_script=$(realpath "$0")
readonly source_script

write_service() {
    cat <<EOF
[Unit]
Description=Trim quickshell logs and remove dead quickshell instances' runtime dirs

[Service]
Type=oneshot
ExecStart=/bin/bash $source_script trim
EOF
}

write_timer() {
    cat <<EOF
[Unit]
Description=Keep quickshell logs from filling the runtime dir

[Timer]
OnStartupSec=2min
OnUnitActiveSec=10min
AccuracySec=1min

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

install_units() {
    if [[ "$(uname -s)" != Linux ]] || ! command -v quickshell >/dev/null 2>&1; then
        exit 0
    fi
    if [[ ! -d /run/systemd/system ]] || ! command -v systemctl >/dev/null 2>&1; then
        echo "Skipping quickshell log trimming: requires systemd." >&2
        exit 0
    fi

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
}

# An instance is live while its process holds the POSIX lock on instance.lock
# (quickshell's own test), or while a running pid's by-pid link points at it.
# Both checks err toward keeping a dir.
instance_is_live() {
    local dir=$1 lock="$1/instance.lock" major minor inode link target pid

    if [[ -f "$lock" ]]; then
        read -r major minor inode < <(stat -c '%Hd %Ld %i' "$lock")
        if grep -q " $(printf '%02x:%02x' "$major" "$minor"):$inode " /proc/locks; then
            return 0
        fi
    fi

    for link in "$run_dir"/by-pid/*; do
        [[ -L "$link" ]] || continue
        target=$(readlink "$link")
        [[ "${target##*/}" == "${dir##*/}" ]] || continue
        pid=${link##*/}
        [[ -d /proc/$pid ]] && return 0
    done
    return 1
}

trim_log() {
    local file=$1 allocated size
    read -r allocated size < <(stat -c '%b %B %s' "$file" | awk '{ print $1 * $2, $3 }')
    (( allocated > limit_bytes && size > keep_bytes )) || return 0

    # Quickshell keeps writing at its own offset, past the hole.
    fallocate --punch-hole --offset "$keep_bytes" --length "$((size - keep_bytes))" "$file"
    echo "Trimmed $file ($allocated bytes allocated)"
}

trim() {
    [[ -d "$run_dir/by-id" ]] || exit 0

    local now dir log link
    now=$(date +%s)

    for dir in "$run_dir"/by-id/*/; do
        dir=${dir%/}
        [[ -d "$dir" && ! -L "$dir" ]] || continue

        if instance_is_live "$dir"; then
            for log in "$dir"/log.log "$dir"/log.qslog; do
                if [[ -f "$log" ]]; then
                    trim_log "$log"
                fi
            done
        elif (( now - $(stat -c %Y "$dir") > grace_seconds )); then
            rm -rf -- "$dir"
            echo "Removed dead instance $dir"
        fi
    done

    # Links into removed instance dirs.
    for link in "$run_dir"/by-pid/* "$run_dir"/by-shell/*/*; do
        if [[ -L "$link" && ! -e "$link" ]]; then
            rm -f -- "$link"
        fi
    done
}

case "${1:-install}" in
    install)
        install_units
        ;;
    trim)
        trim
        ;;
    *)
        echo "Usage: $0 [install|trim]" >&2
        exit 2
        ;;
esac
