---
name: browse
description: Drive the user's real Chrome, with their logins, through browse. Use for any browser or web page task, including opening a site or localhost app, verifying or testing a change in the browser, clicking, filling forms, screenshots as proof, reading page data, capturing network traffic, and handing a login or 2FA step to the user.
---

# browse

Use the browse MCP tools (the `mcp__browse` namespace in code mode); every Pi session has them connected. They run agent tabs in the user's everyday Chrome, signed in wherever they are. Tabs open in the background in a collapsed "Agents" tab group, so you work without the user doing anything.

## Loop

1. Open the page with `navigate` (`:3000` means `http://localhost:3000`). Keep the returned `tab` id and pass it as `tab` to every later call.
2. Inspect with `snapshot` before acting. `interactive` lists only controls; `find` greps a large page.
3. Act on refs from the latest snapshot with `click`, `fill` and the other page tools. Refs reset when the page navigates; take a fresh snapshot after one.
4. Verify with a fresh read (a new snapshot, the URL, or `eval`). A click that returned is not proof the task worked.
5. For proof, take a `screenshot` and look at it. To keep the file, give it a `path` in a private temp subdirectory (`mkdir -p /tmp/<task> && chmod 700 /tmp/<task>`); browse writes files only under temp folders, so copy them elsewhere afterwards.
6. Close the tabs you opened: `tabs` with action `close`.

Multi-step flows fit one `execute` call, with a Playwright-style `page`.

## Tabs

Work only in tabs you opened or the user lent you; `tabs` lists both. Closing a lent tab gives it back to the user without closing it.

## Handoff and demonstrate

`handoff` (login, 2FA, captcha, payment) and `demonstrate` (the user shows you a flow) wait until the user clicks Continue. Wait in a background terminal so your turn can end, and tell the user what to do: they only learn to act from your message.

1. Run `browse handoff` or `browse demonstrate`, with the tool's arguments, in a background terminal through hc; the hc skill shows how. The terminal's exit is the event that wakes you with the result.
2. End your turn with the instructions: open the "Agents" tab group at the left of the tab strip, find the tab by its title, do the step, then click **Continue on the card**. The browse toolbar icon stops the agent and closes an agent tab, so steer the user to the card.
3. When the event arrives, read `outcome` (`continued`, `timeout`, `closed` or `cancelled`), then re-read the page to confirm what changed. On `timeout`, start the wait again if the step is still pending.

## Status

`status` reports the relay, the extension and the paired browser. When no browser is connected, its `nextStep` is for the user: pass it on and wait.
