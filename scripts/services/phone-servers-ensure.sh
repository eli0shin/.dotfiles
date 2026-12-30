#!/usr/bin/env bash
# Run by the com.dotfiles.phone-servers LaunchAgent, which can't pass arguments.
exec "$(dirname "$0")/phone-servers.sh" ensure
