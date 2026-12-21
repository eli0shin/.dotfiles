#!/usr/bin/env bash
set -euo pipefail

REPO_DIR=$(cd "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d)
trap 'rm -rf "$TEST_ROOT"' EXIT
export HOME="$TEST_ROOT/home"
export DOTFILES_DIR="$HOME/.dotfiles"
mkdir -p "$HOME"

# shellcheck source=../lib/common.sh
source "$REPO_DIR/lib/common.sh"
# shellcheck source=../lib/dotfiles.sh
source "$REPO_DIR/lib/dotfiles.sh"
info() { :; }
success() { :; }
warn() { :; }
error() { :; }
cmd_merge() { :; }
# shellcheck disable=SC2034 # Read by cmd_stow.
SYMLINKS=()

fail() {
    echo "FAIL: $1" >&2
    exit 1
}

# A dotfiles repo with a kept file, a file and a directory that get deleted,
# and a renamed file. ~/.config/tool is a real directory, so stow links its
# files one by one; ~/.config/old-tool does not exist, so stow folds it.
mkdir -p "$DOTFILES_DIR/home/.config/tool" "$DOTFILES_DIR/home/.config/old-tool" "$DOTFILES_DIR/home/.local/bin"
mkdir -p "$HOME/.config/tool" "$HOME/.local/bin"
printf 'keep\n' > "$DOTFILES_DIR/home/.config/tool/keep.conf"
printf 'gone\n' > "$DOTFILES_DIR/home/.config/tool/gone.conf"
printf 'old\n' > "$DOTFILES_DIR/home/.config/old-tool/old.conf"
printf 'renamed\n' > "$DOTFILES_DIR/home/.local/bin/before-rename"
git -C "$DOTFILES_DIR" init -q
git -C "$DOTFILES_DIR" add -A
git -C "$DOTFILES_DIR" -c user.name=test -c user.email=test@example.com commit -qm initial

cmd_stow >/dev/null 2>&1
[[ -L "$HOME/.config/tool/gone.conf" ]] || fail "setup did not link gone.conf"
[[ -L "$HOME/.config/old-tool" ]] || fail "setup did not fold old-tool"

git -C "$DOTFILES_DIR" rm -q home/.config/tool/gone.conf
git -C "$DOTFILES_DIR" rm -rq home/.config/old-tool
git -C "$DOTFILES_DIR" mv home/.local/bin/before-rename home/.local/bin/after-rename
git -C "$DOTFILES_DIR" -c user.name=test -c user.email=test@example.com commit -qm remove

# Dangling links that are not the repo's stale links stay untouched.
ln -s "$TEST_ROOT/missing" "$HOME/.config/tool/foreign"
ln -s "../../elsewhere/home/.config/tool/gone.conf" "$HOME/.config/tool/other-repo"

cmd_stow >/dev/null 2>&1

[[ ! -L "$HOME/.config/tool/gone.conf" ]] || fail "stale link to a deleted file survived"
[[ ! -L "$HOME/.config/old-tool" ]] || fail "stale folded link to a deleted directory survived"
[[ ! -L "$HOME/.local/bin/before-rename" ]] || fail "stale link to a renamed file survived"
[[ -L "$HOME/.local/bin/after-rename" ]] || fail "renamed file was not linked"
[[ "$(cat "$HOME/.config/tool/keep.conf")" == keep ]] || fail "kept link was removed"
[[ -L "$HOME/.config/tool/foreign" ]] || fail "link outside the repo was removed"
[[ -L "$HOME/.config/tool/other-repo" ]] || fail "link into another directory was removed"
[[ -f "$DOTFILES_DIR/home/.config/tool/keep.conf" ]] || fail "repo file was removed"

printf 'PASS: dot stow removes links to files deleted from the repo\n'
