#!/usr/bin/env bash
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
script="$repo/scripts/services/dot-update.sh"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

# On macOS, install and run do nothing and succeed, before any Linux-only
# lookup: the PATH holds only uname, so any other command fails.
darwin="$root/darwin"
mkdir -p "$darwin"
printf '#!%s\necho Darwin\n' "$BASH" > "$darwin/uname"
chmod +x "$darwin/uname"
for mode in install run; do
    output=$(PATH="$darwin" "$BASH" "$script" "$mode" 2>&1) \
        || fail "$mode on macOS exited $?: $output"
    [[ -z "$output" ]] || fail "$mode on macOS printed: $output"
done
rm -rf "$darwin"

# The rest needs Linux: the cron run uses GNU stat.
[[ "$(uname -s)" == Linux ]] || { echo 'PASS: dot update does nothing on macOS (SKIP: Linux schedule checks)'; exit 0; }

# Stubs record their calls. The timer counts as enabled once `enable --now`
# ran; lingering is on once `enable-linger` ran. The login shell is a stub too.
stub="$root/stub"
calls="$root/calls.log"
mkdir -p "$stub"
cat > "$stub/systemctl" <<STUB
#!/usr/bin/env bash
printf 'systemctl %s\n' "\$*" >> "$calls"
case "\$*" in
    "--user is-enabled"*|"--user is-active"*) [[ -f "$root/enabled" ]] ;;
    "--user enable --now"*) touch "$root/enabled" ;;
esac
STUB
cat > "$stub/loginctl" <<STUB
#!/usr/bin/env bash
printf 'loginctl %s\n' "\$*" >> "$calls"
case "\$1" in
    show-user) [[ -f "$root/linger" ]] && echo yes || echo no ;;
    enable-linger) touch "$root/linger" ;;
esac
STUB
cat > "$stub/crontab" <<STUB
#!/usr/bin/env bash
printf 'crontab %s\n' "\$*" >> "$calls"
case "\$1" in
    -l) [[ -f "$root/crontab" ]] || { echo "no crontab for \$USER" >&2; exit 1; }; cat "$root/crontab" ;;
    -) cat > "$root/crontab" ;;
esac
STUB
cat > "$stub/pgrep" <<STUB
#!/usr/bin/env bash
[[ -f "$root/cron-running" && "\$*" == "-x cron" ]]
STUB
cat > "$stub/getent" <<STUB
#!/usr/bin/env bash
echo "\$2:x:1000:1000::/home/\$2:$stub/login-shell"
STUB
cat > "$stub/login-shell" <<STUB
#!/usr/bin/env bash
printf 'login-shell %s DOTFILES_DIR=%s PATH=%s\n' "\$*" "\$DOTFILES_DIR" "\$PATH" >> "$calls"
echo "dot update output"
exit "\$(cat "$root/dot-status" 2>/dev/null || echo 0)"
STUB
chmod +x "$stub"/*

# --- With systemd: the user timer ---
units="$root/units"
systemd_dir="$root/run-systemd"
mkdir -p "$systemd_dir"
with_systemd() {
    DOT_UPDATE_UNIT_DIR="$units" DOT_UPDATE_SYSTEMD_RUN_DIR="$systemd_dir" PATH="$stub:$PATH" \
        bash "$script" install
}

with_systemd >/dev/null
service="$units/dotfiles-update.service"
timer="$units/dotfiles-update.timer"
grep -qxF "ExecStart=$stub/login-shell -l -c 'exec $repo/dot update'" "$service" \
    || fail "service does not run dot update through the login shell: $(grep ExecStart "$service")"
grep -qxF "Environment=DOTFILES_DIR=$repo" "$service" || fail "service does not set DOTFILES_DIR"
grep -qxF 'Type=oneshot' "$service" || fail "service is not a oneshot"
grep -qE '^OnCalendar=' "$timer" || fail "timer has no schedule"
grep -qxF 'Persistent=true' "$timer" || fail "timer skips runs missed while the box was off"
grep -qxF 'WantedBy=timers.target' "$timer" || fail "timer is not installable"
grep -qxF 'systemctl --user daemon-reload' "$calls" || fail "first install did not reload systemd"
grep -qxF 'systemctl --user enable --now dotfiles-update.timer' "$calls" \
    || fail "first install did not enable the timer"
grep -qE '^loginctl enable-linger ' "$calls" || fail "first install did not enable lingering"
! grep -q '^crontab' "$calls" || fail "systemd install touched the crontab"

# Rerunning setup leaves the one timer as it is.
: > "$calls"
with_systemd >/dev/null
! grep -qE 'daemon-reload|enable --now|enable-linger' "$calls" || fail "converged install changed systemd: $(cat "$calls")"
[[ "$(find "$units" -type f | wc -l)" -eq 2 ]] || fail "rerun left more than the service and timer: $(ls "$units")"

# --- Without systemd: the user crontab ---
logs="$root/logs"
without_systemd() {
    DOT_UPDATE_UNIT_DIR="$root/no-units" DOT_UPDATE_SYSTEMD_RUN_DIR="$root/no-systemd" \
        DOT_UPDATE_LOG_DIR="$logs" DOT_UPDATE_LOG_LIMIT_BYTES=200 PATH="$stub:$PATH" \
        bash "$script" "$@"
}

# The user's other entries stay.
printf '0 * * * * echo mine\n' > "$root/crontab"
touch "$root/cron-running"
: > "$calls"
without_systemd >/dev/null
[[ ! -e "$root/no-units" ]] || fail "installed systemd units without systemd"
grep -qxF '0 * * * * echo mine' "$root/crontab" || fail "install dropped the user's own cron entry"
entry="17 4 * * * /bin/bash '$script' run # dotfiles-update"
grep -qxF "$entry" "$root/crontab" || fail "crontab lacks the dot update entry: $(cat "$root/crontab")"

# Rerunning setup leaves one entry and does not rewrite the crontab.
: > "$calls"
without_systemd >/dev/null
! grep -qxF 'crontab -' "$calls" || fail "converged install rewrote the crontab"
[[ "$(grep -c 'dotfiles-update' "$root/crontab")" -eq 1 ]] || fail "rerun left more than one entry"

# A changed entry replaces the old one.
sed -i 's/^17 4/0 3/' "$root/crontab"
without_systemd >/dev/null
if [[ "$(grep -c 'dotfiles-update' "$root/crontab")" -ne 1 ]] || ! grep -qxF "$entry" "$root/crontab"; then
    fail "install did not replace the stale entry: $(cat "$root/crontab")"
fi

# With no cron daemon running, install fails so setup warns.
rm "$root/cron-running"
if without_systemd 2>/dev/null; then fail "install succeeded with no cron daemon running"; fi
touch "$root/cron-running"

# A first install, with no crontab yet.
rm "$root/crontab"
without_systemd >/dev/null
[[ "$(cat "$root/crontab")" == "$entry" ]] || fail "first crontab is not just the entry: $(cat "$root/crontab")"

# run: dot update through the login shell, logged with its exit status.
# Cron gives its jobs PATH=/usr/bin:/bin; dot also gets the missing system
# dirs, where tools such as update-ca-certificates live, after the caller's own.
: > "$calls"
DOT_UPDATE_LOG_DIR="$logs" PATH="$stub:/opt/caller-tools/bin:/usr/bin:/bin" /bin/bash "$script" run
grep -qxF "login-shell -l -c exec '$repo/dot' update DOTFILES_DIR=$repo PATH=$stub:/opt/caller-tools/bin:/usr/bin:/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/sbin" "$calls" \
    || fail "run did not keep the caller's PATH and add the system dirs: $(cat "$calls")"
log="$logs/update.log"
grep -q 'dot update output' "$log" || fail "run did not log dot's output"
grep -qE '^=== .* dot update exited 0$' "$log" || fail "run did not log its exit status"

# A failed update fails the run and says so in the log.
echo 3 > "$root/dot-status"
if without_systemd run; then fail "run succeeded when dot update failed"; fi
grep -qE '^=== .* dot update exited 3$' "$log" || fail "run did not log the failure"

# A log past the limit rotates to update.log.1.
rm "$root/dot-status"
head -c 300 /dev/zero > "$log"
without_systemd run
[[ "$(stat -c %s "$log.1")" -eq 300 ]] || fail "run did not rotate the full log"
if ! grep -q 'exited 0' "$log" || (( $(stat -c %s "$log") >= 300 )); then
    fail "run did not start a new log"
fi

# --- Neither: install reports the skip and fails, so setup warns ---
bare="$root/bare"
mkdir -p "$bare"
for tool in uname id realpath dirname cut getent bash; do
    ln -s "$(command -v "$tool")" "$bare/$tool"
done
if DOT_UPDATE_SYSTEMD_RUN_DIR="$root/no-systemd" PATH="$bare" "$BASH" "$script" 2>/dev/null; then
    fail "install succeeded without systemd or cron"
fi

echo 'PASS: dot update runs daily from a systemd timer, or from the crontab without systemd; installs are idempotent'
