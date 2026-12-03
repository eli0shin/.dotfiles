---
name: hc
description: "Your harness's powers through `hc` (herdr-core): run work in other terminals, get woken when something happens, and work alongside other agents. Use whenever you would start a long or never-ending command (build, test suite, server, deploy); wait for or watch anything (CI, a host, a file, a log line, another agent); reach for `sleep` or a poll loop; start, message, or coordinate other agents; read or type into another terminal; or work on another machine."
---

# hc

You run in a herdr-core terminal, and `$HC_TERMINAL_ID` is your address. Terminals you start are your children: their exits and reports come back to you as input, even after you end your turn. `hc --skill` prints the full manual for the installed version. Read it before your first helper agent or remote file edit, and whenever an `hc` command errors.

## Watch for anything

A **watcher** is a background terminal that exits once its condition holds. Start it, then end your turn: its exit arrives as your next input, with its last lines.

```sh
hc run --bg --name vm-up 'until ssh <host> true; do sleep 15; done; echo up'
hc run --bg --name report 'until [ -e out/report.json ]; do sleep 10; done'
hc run --bg --name ci -- gh run watch <run-id> --exit-status
```

To get the result within this turn instead, `hc wait <name>`. After reading it, `hc rm <name>`.

PR Watch already reports CI and reviews for watched PRs and a merged PR's commit on the default branch; use a watcher for everything else.

## Slow commands

```sh
hc run --bg --name build cargo build --release
```

Keep working, end your turn, or `hc wait build` for its exit code. Then `hc read build --lines 40; hc rm build`.

## Servers and long-lived processes

```sh
hc run --bg --name web bun dev
hc wait web --output ready         # matches only output printed after the wait starts
hc read web --lines 100
```

Children end when your process ends; `--outlive-parent` keeps one running.

## Other agents and terminals

```sh
hc run --bg --name <name> --cwd <repo> pi "<task with an exact scope>. Report with hc send $HC_TERMINAL_ID when done or stuck."
```

- Check `first_message.sent` in its output. Its report arrives as your next input, tagged `<hc from=…>`; read the result before summarizing it.
- Say in the task whether it may start agents of its own. An agent coordinating other agents, including other orchestrators, is fine when you assign that.
- `hc ls` lists every live terminal, `hc read <t>` shows its screen, `hc send <t> "…"` messages an agent, and `hc interrupt <t>` stops its current turn.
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

- One `hc wait` per tool call. When it returns `reason: message` or `reason: timeout`, end the tool call, read your input, then wait again.
- Clean up only terminals you started, once you have their results: `hc kill <t>; hc rm <t>`.
- `hc server stop` and `hc server restart` affect every terminal: run them only when asked.
