---
name: hc
description: "Your harness's powers through `hc` (herdr-core): run work in other terminals, get woken when something happens, and work alongside other agents. Use whenever you would start a long or never-ending command (build, test suite, server, deploy); wait for or watch anything (a workflow run, a host, a file, a log line, another agent); reach for `sleep` or a poll loop; start, message, or coordinate other agents; read or type into another terminal; or work on another machine."
---

# hc

You run in a herdr-core terminal, and `$HC_TERMINAL_ID` is your address. Terminals you start are your children. hc turns their news into **events**: a child's exit with its last lines, an agent's report, a message to you. Each event arrives as your next input and starts a turn, even after you have ended yours.

Work event-driven: start the work in a background terminal, keep doing other work or end your turn, and act on the event when it arrives. Your conversation stays open to the user, PR Watch, and other agents the whole time.

`hc --skill` prints the full manual for the installed version. Read it before your first helper agent or remote file edit, and whenever an `hc` command errors. Its `hc wait`, `hc send --wait`, foreground `hc run`, and `--no-notify` recipes hold your turn or drop your events: use the event recipes below in their place.

## Watch for anything

A **watcher** is a background terminal that exits once its condition holds. Start it, then end your turn: its exit is the event.

```sh
hc run --bg --name vm-up 'until ssh <host> true; do sleep 15; done; echo up'
hc run --bg --name report 'until [ -e out/report.json ]; do sleep 10; done'
```

When the event arrives, `hc read <name>` if you need more than its last lines, then `hc rm <name>`.

## PRs and CI

PR Watch sends its own events for watched PRs: CI results, reviews, and a merged PR's commit on the default branch. After a push, end your turn. For one specific workflow run or rerun, use a watcher:

```sh
hc run --bg --name ci -- gh run watch <run-id> --exit-status
```

## Slow commands

Builds, test suites, deploys, installs, disk moves:

```sh
hc run --bg --name build cargo build --release
```

Then keep working or end your turn. Its exit arrives with its code and last lines; `hc read build --lines 40` for more, then `hc rm build`.

## Servers and long-lived processes

Start the server, then a watcher for readiness:

```sh
hc run --bg --name web bun dev
hc run --bg --name web-ready 'until curl -sf localhost:<port> >/dev/null; do sleep 2; done'
```

A server that crashes sends its exit as an event too. Children end when your process ends; `--outlive-parent` keeps one running.

## Other agents and terminals

```sh
hc run --bg --name <name> --cwd <repo> pi "<task with an exact scope>. Report with hc send $HC_TERMINAL_ID when done or stuck."
```

- Check `first_message.sent` in its output, then keep working or end your turn. Its report arrives as an event tagged `<hc from=…>`; read the result before summarizing it. hc also sends an event when a child blocks, errors, or exits.
- Say in the task whether it may start agents of its own. An agent coordinating other agents, including other orchestrators, is fine when you assign that.
- `hc ls` lists every live terminal, `hc read <t>` shows its screen, `hc send <t> "…"` messages an agent, and `hc interrupt <t>` stops its current turn.
- A slash command (`/reload`, `/compact`, any `/…`) is typed with `hc keys`, one key per character, then `enter`: `hc keys <t> / r e l o a d`, then `hc keys <t> enter`. `hc send` delivers text as a chat message, which the agent answers instead of running the command, so send a slash command only through `hc keys`; chat messages still go with `hc send`.
- Orchestrations keep their own contract: workers start only with `spawn-worker` and take messages only through `message-worker`.

## Other machines

`hc machine ls` lists the machines hc reaches. Use hc for those instead of ssh:

```sh
hc exec --on devbox --cwd app git status       # short command, exact output, 60s limit
hc run --bg --on devbox --cwd app cargo test   # address it as devbox/t3
hc file read --on devbox app/src/x.rs          # also file edit, file write
```

Relative remote paths start at that machine's home. Your local shell expands `~` before hc sees it, so leave it out. Hosts missing from that list still use ssh; put long ssh work in a watcher or `hc run --bg`.

## Rules

- Clean up only terminals you started, once you have their results: `hc kill <t>; hc rm <t>`.
- `hc server stop` and `hc server restart` affect every terminal: run them only when asked.
