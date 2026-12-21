#!/usr/bin/env bash
set -euo pipefail

REPO_DIR=$(cd "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d)
trap 'rm -rf "$TEST_ROOT"' EXIT
RUN_LOG="$TEST_ROOT/run.log"

cat > "$TEST_ROOT/packages.json" <<JSON
[
  { "command": "mac-only", "check": "false",
    "platforms": { "darwin": { "install": "echo install mac-only >> '$RUN_LOG'" } } },
  { "command": "linux-only", "check": "false",
    "platforms": { "linux": { "install": "echo install linux-only >> '$RUN_LOG'" } } },
  { "command": "both", "check": "true",
    "platforms": {
      "darwin": { "update": "echo update both darwin >> '$RUN_LOG'" },
      "linux": { "update": "echo update both linux >> '$RUN_LOG'" } } },
  { "command": "anywhere", "check": "true", "update": "echo update anywhere >> '$RUN_LOG'",
    "platforms": { "linux": { "update": "echo update anywhere linux >> '$RUN_LOG'" } } },
  { "command": "no-installer", "check": "false" }
]
JSON

# Processes the fixture as if on $1 (a uname -s value); prints dot's output.
process_on() {
    : > "$RUN_LOG"
    (
        # shellcheck source=../lib/common.sh
        source "$REPO_DIR/lib/common.sh"
        # shellcheck source=../lib/packages.sh
        source "$REPO_DIR/lib/packages.sh"
        uname() { printf '%s\n' "$UNAME_S"; }
        UNAME_S="$1" _process_bash_packages_file "$TEST_ROOT/packages.json" 2>&1
    )
}

fail() {
    printf 'FAIL: %s\n--- output\n%s\n--- ran\n%s\n' "$1" "$output" "$(cat "$RUN_LOG")" >&2
    exit 1
}

for os in Linux Darwin; do
    output=$(process_on "$os")
    if [[ "$os" == Linux ]]; then
        used=linux-only unused=mac-only platform=linux
    else
        used=mac-only unused=linux-only platform=darwin
    fi
    grep -qxF "install $used" "$RUN_LOG" || fail "$used was not installed on $os"
    grep -qxF "update both $platform" "$RUN_LOG" || fail "both was not updated on $os"
    ! grep -q "$unused" "$RUN_LOG" || fail "$unused ran on $os"
    grep -qF "Skipping $unused: not used on $platform" <<< "$output" || fail "$unused was not skipped on $os"
    # The only warning left is the package used everywhere with no installer.
    [[ "$(grep -c 'WARN' <<< "$output")" -eq 1 ]] || fail "unexpected warnings on $os"
    grep -qF 'No install command for no-installer' <<< "$output" || fail "missing installer not reported on $os"
done
output=$(process_on Darwin)
grep -qxF 'update anywhere' "$RUN_LOG" || fail "top-level update not used on Darwin"
output=$(process_on Linux)
grep -qxF 'update anywhere linux' "$RUN_LOG" || fail "Linux update not used on Linux"
printf 'PASS: packages for other platforms are skipped without a warning\n'

# Native claude and opencode installs are what dot manages. omarchy's mise
# wrappers must not count as installed, and on Linux the update drops the
# mise entry the wrappers add.
for cmd in claude opencode; do
    jq -e --arg cmd "$cmd" '.[] | select(.command == $cmd)
        | (.check | length > 0)
          and (.platforms.linux.install | test("mise unuse --global " + $cmd))
          and (.platforms.linux.update | test("mise unuse --global " + $cmd))
          and (.install | test("mise") | not) and (.update | test("mise") | not)' \
        "$REPO_DIR/packages/bash-packages.json" >/dev/null || {
        echo "FAIL: $cmd is not kept out of mise on Linux" >&2
        exit 1
    }
done

home="$TEST_ROOT/home"
mkdir -p "$home/.local/bin" "$home/.local/share/claude/versions" "$home/.opencode/bin"
check() {
    HOME="$home" bash -c "$(jq -r --arg cmd "$1" '.[] | select(.command == $cmd) | .check' \
        "$REPO_DIR/packages/bash-packages.json")"
}
printf '#!/bin/bash\nmise use -g claude\n' > "$home/.local/bin/claude"
! check claude || { echo 'FAIL: a mise claude wrapper counts as installed' >&2; exit 1; }
rm "$home/.local/bin/claude"
touch "$home/.local/share/claude/versions/2.1.354"
ln -s "$home/.local/share/claude/versions/2.1.354" "$home/.local/bin/claude"
check claude || { echo 'FAIL: native claude does not count as installed' >&2; exit 1; }
! check opencode || { echo 'FAIL: missing native opencode counts as installed' >&2; exit 1; }
install -m 0755 /dev/null "$home/.opencode/bin/opencode"
check opencode || { echo 'FAIL: native opencode does not count as installed' >&2; exit 1; }
printf 'PASS: only native claude and opencode installs count, and Linux drops their mise entries\n'
