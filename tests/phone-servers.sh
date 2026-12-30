#!/usr/bin/env bash
# phone-servers.sh against stub programs: what it publishes, and how each kind of Linux box
# keeps the servers running.
set -euo pipefail

[[ "$(uname -s)" == Linux ]] || { echo 'SKIP: Linux phone servers test'; exit 0; }

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT="$REPO_ROOT/scripts/services/phone-servers.sh"
TEST_ROOT=$(mktemp -d)
trap 'rm -rf "$TEST_ROOT"' EXIT

fail() { echo "FAIL: $1" >&2; exit 1; }
pass() { echo "PASS: $1"; }

export HOME="$TEST_ROOT/home"
export XDG_STATE_HOME="$TEST_ROOT/state" XDG_CONFIG_HOME="$TEST_ROOT/config"
export PHONE_SERVERS_SYSTEMD_RUN_DIR="$TEST_ROOT/systemd"
export CALLS="$TEST_ROOT/calls" SERVING="$TEST_ROOT/serving.json" CRONTAB="$TEST_ROOT/crontab"
export UP="$TEST_ROOT/up" RUNNING_VERSION=1.0.0
# The script puts these first on PATH.
stub="$HOME/.local/bin"
mkdir -p "$stub" "$HOME/.opencode/bin" "$PHONE_SERVERS_SYSTEMD_RUN_DIR"

stub_program() { { echo '#!/usr/bin/env bash'; cat; } > "$1"; chmod +x "$1"; }
stub_program "$stub/tailscale" <<'S'
if [[ "$*" == "serve status --json" ]]; then cat "$SERVING"; else echo "tailscale $*" >> "$CALLS"; fi
S
stub_program "$stub/sudo" <<'S'
[[ "$1" == -n ]] && shift
exec "$@"
S
stub_program "$stub/t3" <<'S'
case "$1" in
    --version) echo "t3 v1.0.0" ;;
    status) echo '{"service":{"installed":false}}' ;;
    *) echo "t3 $*" >> "$CALLS" ;;
esac
S
stub_program "$HOME/.opencode/bin/opencode" <<'S'
echo "opencode $*" >> "$CALLS"
S
stub_program "$stub/systemctl" <<'S'
case "$2" in is-*) exit 1 ;; esac
echo "systemctl $*" >> "$CALLS"
S
stub_program "$stub/crontab" <<'S'
if [[ "$1" == -l ]]; then cat "$CRONTAB" 2>/dev/null; else cat > "$CRONTAB"; fi
S
stub_program "$stub/curl" <<'S'
[[ -e "$UP" ]] || exit 7
[[ "$*" == *"-o /dev/null"* ]] || echo "{\"serverVersion\":\"$RUNNING_VERSION\"}"
S
stub_program "$stub/getent" <<'S'
echo "me:x:1:1::/:/bin/bash"
S
stub_program "$stub/setsid" <<'S'
shift
exec "$@"
S
stub_program "$stub/pkill" <<'S'
echo "pkill" >> "$CALLS"
S
called() { grep -qF -- "$1" "$CALLS"; }

# With systemd: T3 Code's own service, a unit for OpenCode, and both published.
echo '{}' > "$SERVING"; : > "$CALLS"
"$SCRIPT" >/dev/null
called "t3 service install" || fail "installs T3 Code's service"
called "systemctl --user start opencode-server" || fail "starts the OpenCode unit"
grep -q "opencode serve --service" "$XDG_CONFIG_HOME/systemd/user/opencode-server.service" || fail "unit runs the shared server"
called "tailscale serve --bg --https=443 http://127.0.0.1:3773" || fail "publishes T3 Code"
called "tailscale serve --bg --https=8443 http://127.0.0.1:49374" || fail "publishes OpenCode"
[[ ! -e "$CRONTAB" ]] || fail "leaves cron alone with systemd"
pass "sets up a machine with systemd"

# Already published: changes nothing. Something else on a port: refuses.
cat > "$SERVING" <<'J'
{"Web": {"box.example.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3773"}}},
         "box.example.ts.net:8443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:49374"}}}}}
J
: > "$CALLS"
"$SCRIPT" >/dev/null
! called "tailscale serve --bg" || fail "published twice"
sed -i 's/:3773/:9999/' "$SERVING"
if "$SCRIPT" >/dev/null 2>&1; then fail "took a port another server uses"; fi
! called "tailscale serve --bg" || fail "replaced another server's port"
pass "publishes once, and never over another server"

# Without systemd: cron, beside the entries already there, and only down servers start.
rmdir "$PHONE_SERVERS_SYSTEMD_RUN_DIR"
echo '{}' > "$SERVING"; : > "$CALLS"; echo '1 2 * * * other' > "$CRONTAB"
"$SCRIPT" >/dev/null
"$SCRIPT" >/dev/null
grep -qx '1 2 \* \* \* other' "$CRONTAB" || fail "keeps other cron entries"
[[ "$(grep -c "phone-servers.sh' ensure" "$CRONTAB")" == 1 ]] || fail "one cron entry"
called "opencode service start" || fail "starts OpenCode"
called "t3 serve --host 127.0.0.1 --port 3773" || fail "starts T3 Code on loopback"
! called "t3 service install" || fail "has no T3 Code service without systemd"
touch "$UP"; : > "$CALLS"
"$SCRIPT" ensure
[[ ! -s "$CALLS" ]] || fail "started a server that was up"
"$SCRIPT" >/dev/null
! called pkill || fail "stopped a current T3 Code"
RUNNING_VERSION=0.9.0 "$SCRIPT" >/dev/null
called pkill || fail "stops an outdated T3 Code"
pass "sets up a machine without systemd"
