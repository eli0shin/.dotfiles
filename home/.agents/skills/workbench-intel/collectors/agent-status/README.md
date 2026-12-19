# agent-status collector

Keeps the Workbench's agent triage current all day in `agents/`: every live Pi session [`pi-roster`](../../../../.local/bin/pi-roster) sees, on every machine, in one [agent-status](../../../agent-status/SKILL.md) bucket. The `run` is trusted code with no model: it reads, classifies and writes. It contacts no session and acts on none.

## Reading the artifact

- `agents/status.md` is the triage to read. `agents/status.json` holds the same items with each session's `route` (for `horde do agent.focus --terminal <route.terminal>`), `session_key` and `sources` (transcript path, PR and run URLs).
- The artifact is rewritten only when the triage changes, so its time says when it last changed. `workbench-intel status agent-status` says how current it is: what it shows holds through `covers through`, and after that is unknown.
- Buckets, first match wins: **Needs you**, **Check on worker**, **Stalled owner**, **Drive**, **Close after reply**, **Close**, **Parked**, **Working**. The first four are attention items; a new or changed one makes the run material.
- Each item gives its reasons, the last assistant text when it matters (`said`, its newest 300 characters), `first_seen`, when it entered that bucket, and `changed`, when its reasons or last words last changed. An item whose `changed` is older than your last look is news you already have; a newer `changed` with an old `first_seen` is a new question or decision from a session already waiting.
- **Stalled owner** covers what agent-status leaves to judgment: a worker whose orchestrator is running on no machine, and an idle orchestrator with worker reports queued for 10+ minutes.
- `its last message asks for a decision` and `offers a tidy-up` come from a text match on the message's close. Read the excerpt before you act on either.
- Sessions on a machine that couldn't be read keep their last known state, marked `last_known`. The `Machines:` line names each such machine: its sessions are unknown, not gone.
- The Chief of Staff's own session is left out.
- A worker belongs to its orchestrator: its questions, tidy-up offers and closing are the orchestrator's, so an idle worker is Parked. It comes to Eli only as a missed escalation (Check on worker) or a dialog it's blocked on, or as Stalled owner when its orchestrator runs nowhere.
- **A forgotten handoff is Needs you.** pi-roster's optional `hands_on` field (ticket 011's hands-on handoff, `{since_ms, from, assignments?}`) marks a session Eli took hands-on, with when and where it goes back (its orchestrator or the Chief of Staff). Once such a session is idle or done, it's Needs you with that time and destination, and its own questions come to Eli, since he directs it. Nothing infers Close, Check on worker or Stalled owner for it while the handoff stands. An exited Pi whose terminal still carries `hands_on` is listed with `last_known`, unless the same session runs live elsewhere. Without the field, nothing changes.
- Drive follows agent-status: no human review, failing checks nobody is working on, and merge conflicts on someone else's PR. Every session shares one GitHub login, so a PR that login authored is a session's own to resolve.
- **Unknown state is marked, never dropped.** When a PR or run read fails, the item keeps the last good read's claims and adds `unknown`: when that read was and since when reads have failed. A PR never read at all is a Drive item saying its state is unknown. When a transcript can't be read again, the session keeps what was last read from it, marked last known, so an open question stays in Needs you and the session never looks closable. Failed reads are retried every run. The run's result lists each unread source in `gaps` (COLLECTORS.md): a failed PR, run or transcript read, an unreachable machine's sessions, or the GitHub login. `workbench-intel status` then shows the collector as `partial` with those gaps until they're read again, and the summary names them. A gap's `through` is the last landed run that read that source, and null when none did.

## What a run reads

- `pi-roster` on every run: its labels give status, role, orchestration, PRs and open questions.
- A session's transcript tail (up to the last 4 MB) and the PRs and runs its last message links, only when its status, turn or session file changed since the last run.
- Open PRs, through `ghp` and the cache it shares with PR Watch, also once their last read is 30 minutes old. Merged and closed PRs are read once.
- A worker's or orchestrator's pr-watch state file, only when its bucket depends on it.
- Other machines' transcripts and state files aren't read; those items say so.

The per-session cache in `$WORKBENCH_INTEL_COLLECTOR_STATE/cache.json` only saves reads, and is disposable: deleting it costs one full reread and changes nothing in the artifact. It holds no coverage, and a failed transcript, PR or run read is retried on the next run. Each run's roster is saved in its run directory. A run fails, and coverage stops, when `pi-roster` fails or this machine's sessions are unknown.

Tests: `python3 tests/workbench-intel.py AgentStatusTests`, with a stub `pi-roster`, `ghp` and `gh`.
