---
name: workbench-intel
description: Background Workbench intelligence — collectors such as FFS changes that refresh Workbench artifacts outside any conversation. Use when checking what the latest background results say or how fresh they are, refreshing a collector now, turning a collector's schedule on or off, or adding a collector.
---

# Workbench intelligence

**Collectors** refresh Workbench artifacts in the background, each in its own unattended run, so their scans, tool calls and routine reports stay out of every conversation. You work off the **artifacts** they leave: you read results from the files, and you never run a collector's skill (such as the `ffs-changes` scan) in your own thread.

[`scripts/workbench-intel`](scripts/workbench-intel) is the one interface. Its `--help` lists every command.

## Read the results

Run `scripts/workbench-intel status` (add `--json` for every field). It prints one line per collector with its state, coverage and latest material result:

- **fresh**: covered recently enough for its cadence.
- **stale**: its coverage is older than twice its cadence.
- **failing**: the last attempt failed; its earlier coverage still holds.
- **waiting**: a run finished, but an uncommitted edit in the Workbench overlaps its files, so it hasn't landed. It lands once the edit is committed or dropped.
- **unavailable**: it has never succeeded, or its prerequisites are missing.
- **running**: a run is in progress.

Coverage is evidence only up to its `covers through` time. With a stale, failing, waiting or unavailable collector, what happened after that time is unknown, which is different from nothing happening. When a fact matters, check its source yourself.

`latest material` names the artifact holding the newest material result, such as `changes/2026-12-18-1300.md` in the Workbench. Read that file for the substance. A quiet run updates coverage only. A new artifact is a result for you to read. It isn't a message for Eli: you decide separately whether it bears on what he is doing.

## Refresh now

When a result must be current, refresh the collector in a background terminal and end your turn:

```sh
hc run --bg --name ffs-refresh ~/.agents/skills/workbench-intel/scripts/workbench-intel refresh ffs-changes
```

Its exit event carries the one-line result. A refresh waits for any other collector holding the Workbench lock. If the same collector is already running, it reports that and exits; that run's result lands the same way.

## Schedule

Change the schedule only when Eli asks. Enabling starts real unattended runs on his machine.

- `enable <collector> [--every <minutes>]`: run it on its cadence (the collector's default otherwise). The first enable installs the `com.elioshinsky.workbench-intel` LaunchAgent, which checks every five minutes for collectors that are due.
- `disable <collector>`: take one collector off the schedule. Removing the last one also removes the LaunchAgent.
- `stop`: take every collector off and remove the LaunchAgent.

`collectors` lists what exists. Runs work in a private worktree, and their results reach the Workbench only by fast-forward, which leaves uncommitted edits alone. The schedule, statuses, worktrees, run logs and run transcripts are private state under `~/.local/state/workbench-intel/`. A run's directory, named in its status, holds its log, reply, result and any partial edits it left.

## Add a collector

Follow [COLLECTORS.md](COLLECTORS.md), the contract between a collector and the runner.
