#!/usr/bin/env bash
# Keep the T3 Code and OpenCode servers running for their phone apps, reachable only over
# Tailscale. Both listen on loopback, and Tailscale Serve publishes them over HTTPS on the
# machine's MagicDNS name: T3 Code on 443, OpenCode on 8443.
#
# `install` (the default, run by `dot service start`) sets that up. `ensure` starts whichever
# server is down. What keeps each one running:
# - T3 Code: its own background service (systemd or launchd). devbox has neither, so cron runs
#   `ensure` every minute.
# - OpenCode: a systemd user unit; on the Mac, the com.dotfiles.phone-servers LaunchAgent, which
#   runs `ensure` every minute; on devbox, the same cron entry as T3 Code.
#
# The OpenCode server is the one the `opencode` TUI uses, so the phone sees the same sessions.
# Servers start through the login shell, so their agents get the PATH a terminal has.
set -euo pipefail

readonly t3_port=3773 t3_https=443
readonly opencode_port=49374 opencode_https=8443
readonly systemd_run_dir="${PHONE_SERVERS_SYSTEMD_RUN_DIR:-/run/systemd/system}"
readonly unit=opencode-server
readonly unit_dir="${PHONE_SERVERS_UNIT_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user}"
readonly log_dir="${XDG_STATE_HOME:-$HOME/.local/state}/dotfiles"
readonly cron_marker="# phone-servers"
source_script=$(realpath "$0")
readonly source_script

# The LaunchAgent and cron start this with a bare PATH.
export PATH="$HOME/.local/bin:$HOME/.opencode/bin:/opt/homebrew/bin:/home/linuxbrew/.linuxbrew/bin:$PATH"

is_mac() { [[ "$(uname -s)" == Darwin ]]; }
has_systemd() { [[ -d "$systemd_run_dir" ]] && command -v systemctl >/dev/null 2>&1; }
answers() { curl -s -o /dev/null --max-time 5 "http://127.0.0.1:$1/"; }

login_shell() {
    local shell
    if is_mac; then
        shell=$(dscl . -read "/Users/$(id -un)" UserShell | awk '{ print $2 }')
    else
        shell=$(getent passwd "$(id -un)" | cut -d: -f7)
    fi
    echo "${shell:-/bin/bash}"
}

# Publishes loopback port $2 as HTTPS port $1 on the tailnet. tailscaled keeps it across restarts.
publish() {
    local https=$1 target="http://127.0.0.1:$2" current tailscale
    tailscale=$(command -v tailscale)
    current=$("$tailscale" serve status --json | jq -r --arg port ":$https" \
        '.Web // {} | to_entries[] | select(.key | endswith($port)) | .value.Handlers["/"].Proxy // "something else"')
    [[ "$current" == "$target" ]] && return 0
    if [[ -n "$current" ]]; then
        echo "Tailscale Serve already uses port $https for $current." >&2
        return 1
    fi
    # On Linux only root, or the operator tailscaled was given, may change what it serves.
    if is_mac; then
        "$tailscale" serve --bg "--https=$https" "$target" >/dev/null
    else
        sudo -n "$tailscale" serve --bg "--https=$https" "$target" >/dev/null
    fi
    echo "Published port $2 on the tailnet as HTTPS port $https."
}

opencode_unit() {
    # A server the TUI started makes this one exit at once; it takes over when that one stops.
    cat <<EOF
[Unit]
Description=OpenCode server, for the TUI and the phone app
StartLimitIntervalSec=0

[Service]
ExecStart=$(login_shell) -l -c 'exec $HOME/.opencode/bin/opencode serve --service'
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
EOF
}

install_opencode_unit() {
    local path="$unit_dir/$unit.service" content
    content=$(opencode_unit)
    mkdir -p "$unit_dir"
    if [[ ! -f "$path" || "$(cat "$path")" != "$content" ]]; then
        printf '%s\n' "$content" > "$path"
        systemctl --user daemon-reload
    fi
    systemctl --user is-enabled --quiet "$unit" || systemctl --user enable "$unit"
    systemctl --user is-active --quiet "$unit" || systemctl --user start "$unit"
}

install_cron() {
    local current wanted
    # `crontab -l` fails when the user has no crontab yet.
    current=$(crontab -l 2>/dev/null || true)
    wanted=$(
        printf '%s\n' "$current" | grep -vF -- "$cron_marker" | sed '/^$/d' || true
        printf '%s\n' "* * * * * /bin/bash '$source_script' ensure $cron_marker"
    )
    if [[ "$current" != "$wanted" ]]; then
        printf '%s\n' "$wanted" | crontab -
        echo "Scheduled the phone servers in the crontab."
    fi
}

# Without its own service, T3 Code keeps running the old version after `t3 update`.
stop_outdated_t3() {
    local installed running
    installed=$(t3 --version | sed -n 's/^t3 v//p')
    running=$(curl -s --max-time 5 "http://127.0.0.1:$t3_port/.well-known/t3/environment" | jq -r '.serverVersion // empty') || return 0
    if [[ -n "$installed" && -n "$running" && "$installed" != "$running" ]]; then
        pkill -u "$(id -u)" -f "/t3 serve --host 127.0.0.1 --port $t3_port" || true
    fi
}

ensure() {
    local shell
    shell=$(login_shell)
    mkdir -p "$log_dir"
    if ! answers "$opencode_port"; then
        "$shell" -l -c "$HOME/.opencode/bin/opencode service start"
    fi
    # Elsewhere T3 Code has a service of its own.
    if ! is_mac && ! has_systemd && ! answers "$t3_port"; then
        # It logs a pairing code when it starts, so only this user may read the log.
        (umask 077; : >> "$log_dir/t3.log")
        chmod 600 "$log_dir/t3.log"
        # Cron can start a second one while the first is still booting; the lock stops it.
        setsid -f flock -n "$log_dir/t3.lock" \
            "$shell" -l -c "exec $HOME/.local/bin/t3 serve --host 127.0.0.1 --port $t3_port" \
            </dev/null >"$log_dir/t3.log" 2>&1
    fi
}

install() {
    local program
    for program in t3 opencode tailscale jq curl; do
        if ! command -v "$program" >/dev/null 2>&1; then
            echo "The phone servers need $program, which isn't installed." >&2
            return 1
        fi
    done

    if is_mac || has_systemd; then
        if [[ "$(t3 status --json | jq -r .service.installed)" != true ]]; then
            t3 service install
        fi
    else
        stop_outdated_t3
        install_cron
        ensure
    fi
    ! has_systemd || install_opencode_unit

    publish "$t3_https" "$t3_port"
    publish "$opencode_https" "$opencode_port"
}

case "${1:-install}" in
    install) install ;;
    ensure) ensure ;;
    *)
        echo "Usage: $0 [install|ensure]" >&2
        exit 2
        ;;
esac
