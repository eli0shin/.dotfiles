#!/usr/bin/env bash
set -euo pipefail

# Needs Linux: POSIX locks in /proc/locks, GNU stat, and hole punching.
[[ "$(uname -s)" == Linux ]] || { echo 'SKIP: Linux quickshell log test'; exit 0; }

script=$(realpath "$(dirname "$0")/../scripts/services/quickshell-logs.sh")
root=$(mktemp -d)
locker=""
cleanup() {
    [[ -n "$locker" ]] && kill "$locker" 2>/dev/null
    rm -rf "$root"
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

# Runtime dirs live on tmpfs; the test's must support holes too.
run="$root/quickshell"
mkdir -p "$run"/by-id "$run"/by-pid "$run"/by-shell/shell

new_instance() {
    local id=$1
    mkdir "$run/by-id/$id"
    : > "$run/by-id/$id/instance.lock"
    ln -s "$run/by-id/$id" "$run/by-shell/shell/$id"
}
allocated() { stat -c '%b %B' "$1" | awk '{ print $1 * $2 }'; }

# live: holds its lock, like a running quickshell, with an oversized detailed log.
new_instance live
head -c $((3 * 1024 * 1024)) /dev/urandom > "$run/by-id/live/log.qslog"
head -c 1000 /dev/urandom > "$run/by-id/live/log.log"
head_before=$(head -c 65536 "$run/by-id/live/log.qslog" | md5sum)
coproc LOCK { exec python3 -c '
import fcntl, sys, time
f = open(sys.argv[1], "r+")
fcntl.lockf(f, fcntl.LOCK_EX)
print("locked", flush=True)
time.sleep(600)
' "$run/by-id/live/instance.lock"; }
locker=$LOCK_PID
read -r ready <&"${LOCK[0]}"
[[ "$ready" == locked ]] || fail "lock holder did not start"

# dead: unlocked and old, with a by-pid link to a pid that cannot exist.
new_instance dead
head -c 4096 /dev/urandom > "$run/by-id/dead/log.qslog"
ln -s "$run/by-id/dead" "$run/by-pid/999999999"
touch -d '1 hour ago' "$run/by-id/dead"

# starting: unlocked but just created, so still within the grace period.
new_instance starting

# pid-linked: unlocked and old, but a running pid's by-pid link points at it.
new_instance pid-linked
ln -s "$run/by-id/pid-linked" "$run/by-pid/$$"
touch -d '1 hour ago' "$run/by-id/pid-linked"

trim() {
    QUICKSHELL_RUN_DIR="$run" \
        QUICKSHELL_LOG_LIMIT_BYTES=$((1024 * 1024)) \
        QUICKSHELL_LOG_KEEP_BYTES=65536 \
        bash "$script" trim
}

output=$(trim)

[[ ! -e "$run/by-id/dead" ]] || fail "dead instance dir was kept"
[[ ! -L "$run/by-pid/999999999" ]] || fail "dead instance's by-pid link was kept"
[[ ! -L "$run/by-shell/shell/dead" ]] || fail "dead instance's by-shell link was kept"
for id in live starting pid-linked; do
    [[ -d "$run/by-id/$id" ]] || fail "$id instance dir was removed"
    [[ -L "$run/by-shell/shell/$id" ]] || fail "$id instance's by-shell link was removed"
done

qslog="$run/by-id/live/log.qslog"
(( $(stat -c %s "$qslog") == 3 * 1024 * 1024 )) || fail "trim changed the log's size"
(( $(allocated "$qslog") <= 65536 + 4096 )) || fail "trim left $(allocated "$qslog") bytes allocated"
[[ "$(head -c 65536 "$qslog" | md5sum)" == "$head_before" ]] || fail "trim lost the log's head"
(( $(allocated "$run/by-id/live/log.log") > 0 )) || fail "trim touched a log under the limit"
[[ "$output" == *"Trimmed $qslog"* ]] || fail "trim did not report the trimmed log: $output"

# The writer keeps appending at its own offset; new data stays allocated.
printf 'after trim' >> "$qslog"
[[ "$(tail -c 10 "$qslog")" == 'after trim' ]] || fail "log is not writable after trim"

# A converged run changes nothing.
[[ -z "$(trim)" ]] || fail "second trim was not a no-op"

# Without the lock, the old live dir is dead too.
kill "$locker"; wait "$locker" 2>/dev/null || true; locker=""
touch -d '1 hour ago' "$run/by-id/live"
trim >/dev/null
[[ ! -e "$run/by-id/live" ]] || fail "unlocked old instance dir was kept"

# install writes the user units once and enables the timer once.
stub="$root/stub"
mkdir -p "$stub"
calls="$root/systemctl.log"
cat > "$stub/systemctl" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$calls"
case "\$*" in
    "--user is-enabled"*|"--user is-active"*) [[ -f "$root/enabled" ]] ;;
    "--user enable --now"*) touch "$root/enabled" ;;
esac
STUB
printf '#!/usr/bin/env bash\n' > "$stub/quickshell"
chmod +x "$stub/systemctl" "$stub/quickshell"

if [[ -d /run/systemd/system ]]; then
    units="$root/units"
    QUICKSHELL_LOGS_UNIT_DIR="$units" PATH="$stub:$PATH" bash "$script" install
    grep -qxF "ExecStart=/bin/bash $script trim" "$units/dotfiles-quickshell-logs.service" \
        || fail "service does not run trim"
    grep -qxF 'WantedBy=timers.target' "$units/dotfiles-quickshell-logs.timer" \
        || fail "timer is not installable"
    grep -qxF -- '--user daemon-reload' "$calls" || fail "first install did not reload systemd"
    grep -qxF -- '--user enable --now dotfiles-quickshell-logs.timer' "$calls" \
        || fail "first install did not enable the timer"

    : > "$calls"
    QUICKSHELL_LOGS_UNIT_DIR="$units" PATH="$stub:$PATH" bash "$script"
    ! grep -qE 'daemon-reload|enable --now' "$calls" || fail "converged install changed systemd"
else
    echo 'SKIP: install check needs systemd'
fi

# Without quickshell, install does nothing.
no_qs="$root/no-quickshell"
mkdir -p "$no_qs"
ln -s "$stub/systemctl" "$no_qs/systemctl"
for tool in uname id realpath mkdir cat; do
    ln -s "$(command -v "$tool")" "$no_qs/$tool"
done
QUICKSHELL_LOGS_UNIT_DIR="$root/no-units" PATH="$no_qs" "$BASH" "$script" install
[[ ! -e "$root/no-units" ]] || fail "installed units without quickshell"

echo 'PASS: dead instances removed, live and starting ones kept, oversized logs trimmed, install idempotent'
