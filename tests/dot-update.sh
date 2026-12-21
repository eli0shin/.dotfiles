#!/usr/bin/env bash
set -euo pipefail

# The installer only acts on Linux with systemd.
if [[ "$(uname -s)" != Linux || ! -d /run/systemd/system ]]; then
    echo 'SKIP: dot update timer test needs Linux with systemd'
    exit 0
fi

repo=$(cd "$(dirname "$0")/.." && pwd)
script="$repo/scripts/services/dot-update.sh"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

# Stubs record their calls. The timer counts as enabled once `enable --now`
# ran; lingering is on once `enable-linger` ran.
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
chmod +x "$stub/systemctl" "$stub/loginctl"

units="$root/units"
install() { DOT_UPDATE_UNIT_DIR="$units" PATH="$stub:$PATH" bash "$script"; }

install >/dev/null
service="$units/dotfiles-update.service"
timer="$units/dotfiles-update.timer"
shell=$(getent passwd "$(id -un)" | cut -d: -f7)
grep -qxF "ExecStart=$shell -l -c 'exec $repo/dot update'" "$service" \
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

# Rerunning setup leaves the one timer as it is.
: > "$calls"
install >/dev/null
! grep -qE 'daemon-reload|enable --now|enable-linger' "$calls" || fail "converged install changed systemd: $(cat "$calls")"
[[ "$(find "$units" -type f | wc -l)" -eq 2 ]] || fail "rerun left more than the service and timer: $(ls "$units")"

# Without systemd, the installer reports the skip and fails, so setup warns.
no_systemd="$root/no-systemd"
mkdir -p "$no_systemd"
for tool in uname bash; do
    ln -s "$(command -v "$tool")" "$no_systemd/$tool"
done
if DOT_UPDATE_UNIT_DIR="$root/no-units" PATH="$no_systemd" "$BASH" "$script" 2>/dev/null; then
    fail "installer succeeded without systemctl"
fi
[[ ! -e "$root/no-units" ]] || fail "installed units without systemctl"

echo 'PASS: the dot update timer is installed and enabled once, with lingering on'
