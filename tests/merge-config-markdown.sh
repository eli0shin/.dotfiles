#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d)
trap 'rm -rf "$TEST_ROOT"' EXIT

export DOTFILES_DIR="$TEST_ROOT"
dir="$TEST_ROOT/home"
mkdir -p "$dir"

fail() {
    printf 'FAIL: %s\n' "$1" >&2
    exit 1
}

merge() {
    "$REPO_ROOT/scripts/merge-config.sh" "$dir/AGENTS.base.md" >/dev/null
}

expect() {
    local description="$1" expected="$2"
    merge
    [[ "$(cat "$dir/AGENTS.md"; printf x)" == "${expected}x" ]] ||
        fail "$description: got $(od -c "$dir/AGENTS.md")"
}

# Empty profile variants leave the base byte-identical on every profile
printf '# Base\n\nline\n' > "$dir/AGENTS.base.md"
: > "$dir/AGENTS.work.md"
printf '  \n\n' > "$dir/AGENTS.personal.md"
for profile in work personal ""; do
    printf '%s\n' "$profile" > "$TEST_ROOT/.dotprofile"
    cmp -s "$dir/AGENTS.base.md" <(merge; cat "$dir/AGENTS.md") ||
        fail "profile '$profile' changed the base content"
done

# Base, then the active profile's variant, then local, each after a blank line
printf 'work rule\n' > "$dir/AGENTS.work.md"
printf 'personal rule\n' > "$dir/AGENTS.personal.md"
printf 'local rule\n' > "$dir/AGENTS.local.md"
printf 'work\n' > "$TEST_ROOT/.dotprofile"
expect "work layers" $'# Base\n\nline\n\nwork rule\n\nlocal rule\n'

# A base without a trailing newline still gets a blank line before the next layer
printf 'personal\n' > "$TEST_ROOT/.dotprofile"
printf 'base' > "$dir/AGENTS.base.md"
rm "$dir/AGENTS.local.md"
expect "unterminated base" $'base\n\npersonal rule\n'

printf 'PASS: Markdown config layers merge in order\n'
