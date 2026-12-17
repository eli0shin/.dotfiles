#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d)
trap 'rm -rf "$TEST_ROOT"' EXIT
COMMAND_LOG="$TEST_ROOT/commands.log"

# Homebrew and the process table are stubs: STUB_CASKS lists the installed
# casks and STUB_RUNNING the executables of the running AeroSpace processes.
mkdir -p "$TEST_ROOT/stub"
cat > "$TEST_ROOT/stub/uname" <<'STUB'
#!/usr/bin/env bash
printf 'Darwin\n'
STUB
cat > "$TEST_ROOT/stub/brew" <<STUB
#!/usr/bin/env bash
case "\$1 \${2:-}" in
    "list --cask") printf '%s\\n' \$STUB_CASKS ;;
    "tap ") printf 'nikitabobko/tap\\n' ;;
    *) printf 'HOMEBREW_NO_AUTOREMOVE=%s brew %s\\n' "\${HOMEBREW_NO_AUTOREMOVE:-}" "\$*" >> "$COMMAND_LOG" ;;
esac
STUB
cat > "$TEST_ROOT/stub/pgrep" <<'STUB'
#!/usr/bin/env bash
[[ "$*" == "-x AeroSpace" && -n "${STUB_RUNNING:-}" ]] || exit 1
pid=100; for _ in $STUB_RUNNING; do printf "%s\n" $((pid += 1)); done
STUB
cat > "$TEST_ROOT/stub/ps" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' $STUB_RUNNING
STUB
chmod +x "$TEST_ROOT/stub/"*
export PATH="$TEST_ROOT/stub:$PATH"
export HOME="$TEST_ROOT/home"
fork_app="$HOME/Applications/AeroSpace.app"

DOTFILES_DIR="$REPO_ROOT"
# shellcheck source=lib/common.sh
source "$REPO_ROOT/lib/common.sh"
# shellcheck source=lib/packages.sh
source "$REPO_ROOT/lib/packages.sh"

run_case() {
    local name="$1" expected="$2"
    : > "$COMMAND_LOG"
    _remove_aerospace_cask > "$TEST_ROOT/output.log"
    if [[ "$(cat "$COMMAND_LOG")" != "$expected" ]]; then
        printf 'FAIL: %s\nexpected:\n%s\ngot:\n%s\n' "$name" "$expected" "$(cat "$COMMAND_LOG")" >&2
        exit 1
    fi
    printf 'PASS: %s\n' "$name"
}

STUB_CASKS="ghostty" STUB_RUNNING="" run_case "no AeroSpace cask is left alone" ""

STUB_CASKS="aerospace" STUB_RUNNING="" run_case "the cask stays until the fork is installed" ""

mkdir -p "$fork_app/Contents/Helpers"
printf '#!/bin/sh\n' > "$fork_app/Contents/Helpers/aerospace"
chmod +x "$fork_app/Contents/Helpers/aerospace"

STUB_CASKS="aerospace" STUB_RUNNING="/Applications/AeroSpace.app/Contents/MacOS/AeroSpace" \
    run_case "the cask stays while its AeroSpace runs" ""

STUB_CASKS="ghostty aerospace@0.21.3" STUB_RUNNING="$fork_app/Contents/MacOS/AeroSpace" \
    run_case "the pinned cask goes once the fork runs" "HOMEBREW_NO_AUTOREMOVE=1 brew uninstall --cask aerospace@0.21.3
HOMEBREW_NO_AUTOREMOVE= brew untap nikitabobko/tap"

STUB_CASKS="aerospace" STUB_RUNNING="" \
    run_case "the cask goes while no AeroSpace runs" "HOMEBREW_NO_AUTOREMOVE=1 brew uninstall --cask aerospace
HOMEBREW_NO_AUTOREMOVE= brew untap nikitabobko/tap"
