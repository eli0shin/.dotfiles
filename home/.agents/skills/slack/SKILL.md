---
name: slack
description: Reads Slack channels, threads, and DMs, and signs slackcli back in. Use when the user asks to read, inspect, or summarize a Slack conversation, or when a slackcli command fails because it isn't signed in.
---

# Slack

To read a channel or DM, or a specific thread, run [`scripts/read-conversation`](scripts/read-conversation). For reads exceeding 1,000 messages, follow [reading.md](reading.md):

```bash
./scripts/read-conversation <channel-id> [thread-ts]
```

For message, thread, channel, or DM discovery, follow [search.md](search.md).

slackcli reads the default workspace. Pass `--workspace <id|name>` for another one; `slackcli auth list` shows every signed-in workspace.

## Signing in

When slackcli fails for auth (`slackcli auth whoami --workspace <id|name>` isn't `ok`, `invalid_auth`, HTTP 403), sign it in through the wrapper browser:

```bash
SLACKCLI_BROWSER=~/.local/bin/slackcli-browser slackcli auth login-auto --headless --timeout 60
```

It saves fresh credentials for every workspace slackcli's own browser profile is still signed in to. When it saves none, or misses a workspace, run it without `--headless`: Chrome opens for Eli to sign in to each workspace he follows, so ask him to take the window. Done when `slackcli auth whoami --workspace <id|name> --json` reports `"status": "ok"` for every workspace in `auth list`.

Always sign in through the wrapper. It starts Chrome with device-bound sessions off; otherwise Chrome binds Slack's `dbd` cookie to itself, and the copy slackcli saves stops working within minutes. `slackcli auth logout` deletes slackcli's browser profile, after which every workspace needs Eli to sign in again.
