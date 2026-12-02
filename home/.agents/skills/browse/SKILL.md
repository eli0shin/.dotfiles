---
name: browse
description: Drive the user's real Chrome, with their logins, through browse. Use for any web page task, including opening a site or localhost app, verifying or testing a change in the browser, clicking, filling forms, screenshots as proof, reading page data, capturing network traffic, and handing a login or 2FA step to the user.
allowed-tools: Bash(browse:*)
---

# browse

browse runs agent tabs in the user's everyday Chrome, signed in wherever they are. Tabs open in the background in a collapsed "Agents" tab group, so you work without the user doing anything.

Use the `browse` MCP tools when the session has them (Pi does). Otherwise use the `browse` CLI: it exposes the same tools. `browse tools` lists them and `browse <tool> --help` shows each tool's options.

## Loop

1. Open the page: `browse navigate <url>` (`:3000` means `http://localhost:3000`). Keep the returned `tab` id and pass `--tab <id>` to every later call.
2. Inspect with `browse snapshot --tab <id>` before acting. `--interactive` lists only controls; `--json '{"find":"text"}'` greps a large page.
3. Act on refs from the latest snapshot: `browse click e12 --tab <id>`, `browse fill e5 "text" --tab <id>`. Refs reset when the page navigates; take a fresh snapshot after one.
4. Verify with a fresh read (a new snapshot, the URL, or `browse eval`). A click that returned is not proof the task worked.
5. For proof, save a screenshot into a private temp subdirectory (`mkdir -p /tmp/<task> && chmod 700 /tmp/<task>`), then read the image: `browse screenshot --tab <id> --output /tmp/<task>/shot.png`. browse writes files only under temp folders; copy them elsewhere afterwards.
6. Close the tabs you opened: `browse tabs close --tab <id>`.

Multi-step flows fit one `browse execute --file script.js --tab <id>` call, with a Playwright-style `page`. Pass arguments that mix a positional value and flags as one object: `--json '{...}'`.

## Tabs

Work only in tabs you opened or the user lent you; `browse tabs` lists both. Closing a lent tab gives it back to the user without closing it.

## Handoff and demonstrate

`handoff` (login, 2FA, captcha, payment) and `demonstrate` (the user shows you a flow) block until the user clicks Continue. The user only learns to act from your message, so:

1. Start the call detached, so your turn can end while it waits:
   `python3 -I -c 'import subprocess,sys; subprocess.Popen(sys.argv[1:], stdout=open("/tmp/<task>/handoff.json","w"), stderr=subprocess.STDOUT, start_new_session=True)' browse handoff --json '{"message":"...","tab":<id>,"timeoutSeconds":1800}'`
2. End your turn with the instructions: open the "Agents" tab group at the left of the tab strip, find the tab by its title, do the step, then click **Continue on the card**. The browse toolbar icon stops the agent and closes an agent tab, so steer the user to the card.
3. When the user says done, read the result file (`outcome` is `continued`, `timeout`, `closed` or `cancelled`), then re-read the page to confirm what changed.

## Status

`browse status` reports the relay, the extension and the paired browser. When no browser is connected, its next step is for the user: pass it on and wait.
