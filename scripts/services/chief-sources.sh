#!/usr/bin/env bash
# Keep the Chief of Staff's mail, calendar and WhatsApp arriving on omarchy, where no Mac
# app fetches them: Thunderbird for Gmail and Google Calendar (read with `tbird`), and
# `wacli sync` for WhatsApp once a phone has linked it (`wacli auth`). And start herdr-core at
# boot: it reopens the terminals it kept, where the Chief's Pi session resumes
# (conf.d/hc-pi-resume.fish), so a power cut while Eli is away doesn't end it.
#
# Run by `dot service start`. The first two come back after a crash or a closed window. A
# machine without Thunderbird in ~/.local/opt (a Mac, devbox) gets none of them.
set -euo pipefail

[[ "$(uname -s)" == Linux ]] || exit 0

readonly unit_dir="${CHIEF_SOURCES_UNIT_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user}"
readonly thunderbird="${CHIEF_SOURCES_THUNDERBIRD:-$HOME/.local/opt/thunderbird/thunderbird}"

[[ -x "$thunderbird" ]] || exit 0

thunderbird_unit() {
    cat <<EOF
[Unit]
Description=Thunderbird, which fetches the mail and calendars tbird reads
PartOf=graphical-session.target
After=graphical-session.target

[Service]
ExecStart=$thunderbird
Restart=always
RestartSec=10
Slice=app.slice

[Install]
WantedBy=graphical-session.target
EOF
}

# A linked device that receives and stores messages and delivers `wacli send`. It marks nothing read
# and shows no presence. The condition keeps it off until a phone has linked it.
wacli_unit() {
    cat <<EOF
[Unit]
Description=Receive WhatsApp messages for the Chief of Staff
ConditionPathExists=%h/.local/state/wacli/session.db
StartLimitIntervalSec=0

[Service]
ExecStart=$1 sync --follow --presence-mode quiet
Restart=always
RestartSec=60

[Install]
WantedBy=default.target
EOF
}

# Terminals get the desktop's variables from the core's environment, so it waits for the
# desktop, though not forever: without one the Chief is still reachable. `hc server start`
# leaves a running core alone.
core_unit() {
    cat <<EOF
[Unit]
Description=Start herdr-core at boot, which reopens its kept terminals

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStartPre=/bin/sh -c 'for i in \$(seq 60); do systemctl --user --quiet is-active graphical-session.target && break; sleep 1; done'
ExecStart=/bin/sh -c 'export \$(systemctl --user show-environment | grep -E "^(WAYLAND_DISPLAY|DISPLAY|HYPRLAND_INSTANCE_SIGNATURE|XDG_CURRENT_DESKTOP)=") PATH="$HOME/.local/bin:\$PATH"; exec $login_shell -l -c "hc server start"'

[Install]
WantedBy=default.target
EOF
}

# Installs $2 as the user service $1, and starts it when it isn't running.
install_unit() {
    local name=$1 content=$2 path="$unit_dir/$1.service"
    mkdir -p "$unit_dir"
    if [[ ! -f "$path" || "$(cat "$path")" != "$content" ]]; then
        printf '%s\n' "$content" > "$path"
        systemctl --user daemon-reload
    fi
    systemctl --user is-enabled --quiet "$name" || systemctl --user enable "$name"
    systemctl --user is-active --quiet "$name" || systemctl --user start "$name"
}

# Thunderbird reads user.js at each start. By default it downloads an account's whole history,
# 18 GB in Eli's, when Google allows 2.5 GB of IMAP a day before it cuts the account off; and it
# checks only the inbox, where most of his mail never is. Sets settings_changed when it writes one.
settings_changed=
thunderbird_settings() {
    local profile content marker='// Written by dotfiles scripts/services/chief-sources.sh'
    for profile in "${CHIEF_SOURCES_PROFILES:-$HOME/.config/thunderbird}"/*/; do
        [[ -f "$profile/prefs.js" ]] || continue
        if [[ -f "$profile/user.js" ]] && ! grep -qF "$marker" "$profile/user.js"; then
            echo "Leaving $profile/user.js as it is: something else wrote it." >&2
            continue
        fi
        content=$(cat <<EOF
$marker
user_pref("mail.server.default.autosync_max_age_days", 90);
user_pref("mail.server.default.check_all_folders_for_new", true);
user_pref("mail.server.default.check_time", 5);
EOF
)
        [[ -f "$profile/user.js" && "$(cat "$profile/user.js")" == "$content" ]] && continue
        printf '%s\n' "$content" > "$profile/user.js"
        settings_changed=1
    done
}

login_shell=$(getent passwd "$(id -un)" | cut -d: -f7)
install_unit herdr-core-boot "$(core_unit)"
thunderbird_settings
install_unit thunderbird "$(thunderbird_unit)"
# The first start makes the profile, so its settings are written before anyone can sign in.
for _ in {1..30}; do
    compgen -G "${CHIEF_SOURCES_PROFILES:-$HOME/.config/thunderbird}/*/prefs.js" > /dev/null && break
    sleep 1
done
thunderbird_settings
[[ -z "$settings_changed" ]] || systemctl --user restart thunderbird
if wacli=$(command -v wacli); then
    install_unit wacli-sync "$(wacli_unit "$wacli")"
fi
