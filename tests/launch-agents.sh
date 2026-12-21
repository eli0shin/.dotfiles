#!/usr/bin/env bash
# LaunchAgents are macOS-only: on Linux, `dot` setup skips them without
# creating ~/Library or calling launchctl.
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d)
trap 'rm -rf "$TEST_ROOT"' EXIT

fail() { echo "FAIL: $1" >&2; exit 1; }
pass() { echo "PASS: $1"; }

export HOME="$TEST_ROOT/home"
export XDG_STATE_HOME="$TEST_ROOT/state"
export DOTFILES_DIR="$TEST_ROOT/dotfiles"
mkdir -p "$HOME/.local/bin" "$DOTFILES_DIR/settings" "$TEST_ROOT/stub"

printf '#!/bin/sh\n' > "$HOME/.local/bin/agent"
chmod +x "$HOME/.local/bin/agent"
cat > "$DOTFILES_DIR/settings/launch-agents.json" <<'JSON'
[{"label": "com.example.agent", "script": "~/.local/bin/agent"}]
JSON

COMMAND_LOG="$TEST_ROOT/launchctl.log"
cat > "$TEST_ROOT/stub/launchctl" <<STUB
#!/usr/bin/env bash
printf '%s\\n' "\$*" >> "$COMMAND_LOG"
STUB
cat > "$TEST_ROOT/stub/uname" <<'STUB'
#!/usr/bin/env bash
printf 'Linux\n'
STUB
chmod +x "$TEST_ROOT/stub/"*
export PATH="$TEST_ROOT/stub:$PATH"

# shellcheck source=lib/common.sh
source "$REPO_ROOT/lib/common.sh"
# shellcheck source=lib/daemons.sh
source "$REPO_ROOT/lib/daemons.sh"

output=$(cmd_launch_agent install 2>&1)
[[ ! -e "$HOME/Library" ]] || fail "install on Linux created ~/Library"
[[ ! -s "$COMMAND_LOG" ]] || fail "install on Linux called launchctl"
[[ "$output" == *"Skipping LaunchAgents on Linux"* ]] || fail "install on Linux did not say it skipped: $output"
pass "install skips LaunchAgents on Linux"

output=$(cmd_launch_agent unload 2>&1)
[[ ! -s "$COMMAND_LOG" ]] || fail "unload on Linux called launchctl"
pass "unload skips LaunchAgents on Linux"
