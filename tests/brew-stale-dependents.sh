#!/usr/bin/env bash
set -euo pipefail

REPO_DIR=$(cd "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d)
trap 'rm -rf "$TEST_ROOT"' EXIT

# shellcheck source=../lib/common.sh
source "$REPO_DIR/lib/common.sh"
# shellcheck source=../lib/packages.sh
source "$REPO_DIR/lib/packages.sh"
info() { :; }
warn() { echo "WARN: $1" >> "$TEST_ROOT/warnings"; }

fail() {
    echo "FAIL: $1" >&2
    exit 1
}

calls="$TEST_ROOT/brew.log"
info_json="$TEST_ROOT/info.json"
brew() {
    case "$1" in
        info) cat "$info_json" ;;
        *) printf '%s\n' "$*" >> "$calls" ;;
    esac
}

# A keg: name, install time, whether outdated and pinned, and the runtime
# dependencies it was built against.
formula() {
    local name=$1 time=$2 outdated=$3 pinned=$4
    shift 4
    jq -n --arg name "$name" --argjson time "$time" --argjson outdated "$outdated" \
        --argjson pinned "$pinned" --args '{
            full_name: $name, outdated: $outdated, pinned: $pinned,
            installed: [{time: $time, runtime_dependencies: [$ARGS.positional[] | {full_name: .}]}]
        }' "$@"
}

# The bundle that broke node on omarchy: libgit2 pulled llhttp forward at
# time 200, and node, built at 100, was left outdated against the old llhttp.
# The old llhttp keg stays in the Cellar until cleanup.
{
    formula node 100 true false llhttp simdjson
    formula llhttp 200 false false
    jq -n '{full_name: "simdjson", outdated: false, pinned: false,
            installed: [{time: 50, runtime_dependencies: []}]}'
    formula libgit2 201 false false llhttp
    # Outdated, but its dependencies are older than it: not stale.
    formula tmux 300 true false simdjson
    # Stale, but pinned.
    formula pinned-tool 100 true true llhttp
    # Stale, from a tap.
    formula owner/tap/tool 150 true false llhttp
    # Not outdated: Homebrew has nothing newer to give it.
    formula current-tool 100 false false llhttp
} | jq -s '{formulae: .}' > "$info_json"

# llhttp has two kegs; the newest counts.
jq '(.formulae[] | select(.full_name == "llhttp") | .installed) += [{time: 10, runtime_dependencies: []}]' \
    "$info_json" > "$info_json.tmp" && mv "$info_json.tmp" "$info_json"

_upgrade_stale_dependents
[[ "$(cat "$calls")" == "upgrade --formula node owner/tap/tool" ]] \
    || fail "expected node and owner/tap/tool upgraded, got: $(cat "$calls")"

# Nothing stale: no upgrade.
: > "$calls"
jq '{formulae: [.formulae[] | select(.full_name != "node" and .full_name != "owner/tap/tool")]}' \
    "$info_json" > "$info_json.tmp" && mv "$info_json.tmp" "$info_json"
_upgrade_stale_dependents
[[ ! -s "$calls" ]] || fail "upgraded with nothing stale: $(cat "$calls")"

# brew info failing warns and carries on.
brew() { return 1; }
_upgrade_stale_dependents
grep -q "Could not check Homebrew formulae" "$TEST_ROOT/warnings" || fail "brew info failure did not warn"

echo 'PASS: outdated, unpinned formulae older than a dependency are upgraded; others are left alone'
