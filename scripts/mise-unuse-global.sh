#!/usr/bin/env bash
# Remove a tool from mise's global config, when mise has it there.
#
# The dotfiles install some tools natively (claude, opencode) that Omarchy's
# wrappers also put in mise's global config. mise's copy then fails to install
# and warns in every shell, or shadows the native one. From mise v2026.11.11
# (jdx/mise#15884), `mise unuse` warns when it removes nothing, so it runs only
# when the tool is declared.
set -euo pipefail

tool="$1"
command -v mise >/dev/null || exit 0
if mise ls --global --json "$tool" | jq -e 'length > 0' >/dev/null; then
    mise unuse --global "$tool"
fi
