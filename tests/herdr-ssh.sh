#!/usr/bin/env bash
# herdr-core belongs to the Mac's desktop login: the herdr-core/hc wrapper for SSH sessions, and
# the login agent that takes over a core started before login. Runs anywhere; launchctl, sysctl
# and the core are stubs.
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d)
trap 'rm -rf "$TEST_ROOT"' EXIT

fail() { echo "FAIL: $1" >&2; exit 1; }
pass() { echo "PASS: $1"; }

export HOME="$TEST_ROOT/home" TEST_ROOT
unset XDG_STATE_HOME
mkdir -p "$HOME/.local/bin" "$TEST_ROOT/stub"

# The desktop login exists while $TEST_ROOT/login does, which holds its session ID.
cat > "$TEST_ROOT/stub/launchctl" <<'STUB'
#!/bin/sh
[ "$*" = "print gui/$(id -u)" ] && [ -e "$TEST_ROOT/login" ] || exit 112
printf '\tasid = %s\n' "$(cat "$TEST_ROOT/login")"
STUB
printf '#!/bin/sh\necho BOOT\n' > "$TEST_ROOT/stub/sysctl"
# $TEST_ROOT/session is the launchd session the core runs in.
cat > "$HOME/.local/bin/herdr-core" <<'STUB'
#!/bin/sh
case "$1 $2" in
    "exec launchctl") cat "$TEST_ROOT/session" ;;
    "server restart") echo restart >> "$TEST_ROOT/restarts" ;;
    *) echo "$(basename "$0") $# $* ssh=$SSH_CONNECTION$SSH_CLIENT$SSH_TTY" ;;
esac
STUB
cp "$HOME/.local/bin/herdr-core" "$HOME/.local/bin/hc"
chmod +x "$TEST_ROOT/stub/"* "$HOME/.local/bin/"*
export PATH="$TEST_ROOT/stub:$PATH"

over_ssh() {
    SSH_CONNECTION=connection SSH_CLIENT=client SSH_TTY=tty \
        "$REPO_ROOT/home/.local/libexec/herdr-ssh/$1" "${@:2}"
}

output=$(over_ssh herdr-core connect)
[[ "$output" == "herdr-core 1 connect ssh=connectionclienttty" ]] || fail "before login: $output"
pass "before login, SSH starts the core directly"

echo 100 > "$TEST_ROOT/login"
output=$(over_ssh hc run "two words")
[[ "$output" == "hc 2 run two words ssh=" ]] || fail "after login: $output"
pass "after login, SSH starts it in the desktop login"

agent() { "$REPO_ROOT/home/.local/bin/herdr-core-login"; }
restarts() { if [[ -e "$TEST_ROOT/restarts" ]]; then wc -l < "$TEST_ROOT/restarts" | tr -d ' '; else echo 0; fi; }

echo Aqua > "$TEST_ROOT/session"
agent
[[ "$(restarts)" == 0 ]] || fail "the agent restarted a core in the desktop login"
pass "the login agent leaves a core in the desktop login alone"

echo Background > "$TEST_ROOT/session"
agent
agent
[[ "$(restarts)" == 1 ]] || fail "one login restarted the core $(restarts) times"
echo 200 > "$TEST_ROOT/login"
agent
[[ "$(restarts)" == 2 ]] || fail "the next login did not move the core"
pass "it moves a core started before login, once per login"
