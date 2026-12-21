# agent-status collector

Keeps evidence about every live Pi session [`pi-roster`](../../../../.local/bin/pi-roster) sees, on every machine, in the Workbench's `agents/`: what each session's status, questions, last words, handoff and PRs show. The `run` is trusted code with no model: it reads and writes. It judges nothing, contacts no session and acts on none. What matters, and what to do about it, is for whoever reads the artifact.

## Reading the artifact

- `agents/status.md` is the evidence to read. `agents/status.json` holds the same entries as data: `items[]`, one per session (`key` `session:<id>`), and `prs[]`, one per PR any session watches or links (`key` `pr:<owner/repo>#<n>`), plus `coverage` and `github_login`.
- A session entry has its `place`, `role`, `title`, `status` (`state`, `since`, the dialog or error `message`, `unseen`), open `questions`, `said` (its last assistant text: when, and the newest 300 characters), `prs`, linked `runs` (status and `waiting_jobs`), its `orchestrator` or live `workers`, `orchestration`, pi-roster's `warnings`, `route` (for `horde do agent.focus --terminal <route.terminal>`), `session_key` and `sources` (transcript path, PR and run URLs).
- `delivery` is what PR Watch recorded: for a worker, `last_turn_reached_orchestrator`; for an orchestrator, `queued_worker_reports`. A session whose watch state isn't readable here has none.
- `hands_on` is pi-roster's handoff field (ticket 011's hands-on handoff): `since`, `from` and `returns_to`, the orchestrator or the Chief of Staff it goes back to, with any `assignments`. A terminal whose Pi has exited but whose labels still say hands-on is listed with `running: false` and `last_known`, unless the same session runs live elsewhere.
- A PR entry has its `state`, `draft`, `author`, `mergeable`, `review_decision`, `human_reviews`, `review_requests`, `checks` (`passed`, `failed`, `pending`) and the `sessions` and `places` that hold it. Every session shares one GitHub login, `github_login`; compare it with `author`.
- Each entry has `first_seen` and `changed`, when any of its facts last changed. An entry whose `changed` is older than your last look holds nothing new.
- The artifact is rewritten only when a fact in it changes, so its time says when that was. `workbench-intel status agent-status` says how current it is: what it shows holds through `covers through`, and after that is unknown.
- The Chief of Staff's own session is left out.
- Sessions on a machine that couldn't be read keep their last known state, marked `last_known`. The `Machines:` line names each such machine: its sessions are unknown, not gone.
- **Unknown state is marked, never dropped.** When a PR or run read fails, the entry keeps the last good read and adds `unknown`: when that read was and since when reads have failed. A PR never read at all says its state is unknown. When a transcript can't be read again, the session keeps what was last read from it, with `last_read`. Failed reads are retried every run. The run's result lists each unread source in `gaps` (COLLECTORS.md): a failed PR, run or transcript read, an unreachable machine's sessions, or the GitHub login. `workbench-intel status` then shows the collector as `partial` with those gaps until they're read again, and the summary names them. A gap's `through` is the last landed run that read that source, and null when none did.

## What a run reads

- `pi-roster` on every run: its labels give status, role, orchestration, PRs, open questions and handoffs.
- A session's transcript tail (up to the last 4 MB) and the PRs and runs its last message links, only when its status, turn or session file changed since the last run.
- Open PRs, through `ghp` and the cache it shares with PR Watch, also once their last read is 30 minutes old. Merged and closed PRs are read once.
- Each local worker's and orchestrator's pr-watch state file.
- Other machines' transcripts and state files aren't read; those entries say so.
- Nothing from `WORKBENCH_INTEL_LEAVE_OUT` ([SKILL.md](../../SKILL.md#left-out)): a left-out machine is dropped from the roster this run uses, with its sessions, its `Machines:` entry and any gap for it, and a left-out owner's PRs and runs are neither read nor listed, even when a session watches or links them. Entries already in the artifact for either leave it on the next run. pi-roster still lists them all.

The per-session cache in `$WORKBENCH_INTEL_COLLECTOR_STATE/cache.json` only saves reads, and is disposable: deleting it costs one full reread and changes nothing in the artifact. It holds no coverage, and a failed transcript, PR or run read is retried on the next run. Each run's roster is saved in its run directory. A run fails, and coverage stops, when `pi-roster` fails or this machine's sessions are unknown.

Tests: `python3 tests/workbench-intel.py AgentStatusTests`, with a stub `pi-roster`, `ghp` and `gh`.
