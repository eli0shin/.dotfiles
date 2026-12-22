# Chief of Staff intel

What the Workbench Chief of Staff hears from the background collectors, and how it ends a turn silently (map 002, D2, D3, D4, D6, D8, D9; ticket 015). Code: `home/.pi/agent/extensions/chief-of-staff/` (`intel.ts` facts, journal, notices and the briefing text; `intel-extension.ts` Pi glue; `quiet.ts` the idle report). Tests: `node --test test/chief-intel.test.ts` in `home/.pi/agent/extensions`, with a synthetic Workbench, injected sources, a fake clock and a captured terminal; evidence on assignments is in `test/chief-delegation.test.ts`.

## No programmed judgment (D9)

The code moves facts and keeps receipts. It never decides when the Chief hears something, what matters, what to do or whether to speak. Every change is delivered as soon as it is found, unranked and unfiltered. Nothing waits on the user's conversation, and no output of the model is read for its text or rewritten. The Chief's shell is not policed. The role instructions (`~/.agents/skills/chief-of-staff/SKILL.md`) carry the behaviour: stay with the user's thread, judge what a notice means, and end a turn with `yield_turn` when it has nothing for the user.

## What the Chief hears, and what it reads

Sessions reach the Chief only by writing to it: Chief mail and assignment reports (D2/D4). A question a session asks the user is that session's to ask and the user's to answer, and is not announced; the open ones are in the agent triage. Artifact ingestion is no second relay of agent turns, worker messages, PRs, CI or reviews. A notice says that an artifact is new or changed, and where; the Chief reads what it chooses. The agent triage (`agents/status.md`, `agents/status.json`) is never announced: it changes with every agent turn, and the Chief reads it when it wants to know where sessions stand.

## Facts and the journal

Only the process holding the Chief role reads or writes this. Every minute (`TICK_MS`) it reads, and writes nothing but its own state:

| Source | Fact key | Its version (a change when it differs) |
|---|---|---|
| `workbench-intel status --json` collectors | `collector:<name>` | its `state`, and for `partial` the gap sources; a running collector keeps its last |
| the same, `latest_change`, for every collector but the agent inventory (`agent-status`, read, not announced) and `meetings` (announced per file, next row) | `material:<name>` | the change's commit; the line is its summary, whole, and artifact paths, followed by those of every other run since the version last recorded (`recent_changes`), such as a dated FFS report or the day's daily-evidence file |
| `meetings/ledger.json` | `meeting:<recording>` | revision and state; the line names the meeting and its evidence file, or why it has none |

A version is the evidence, never a polling time: a run that only moved `covers_through` is no change, and `checkedAt` (when the sources were last read) is kept apart from the journal. No content of an artifact is copied: a meeting's items, the day's events and the triage's sessions stay in their files.

The first round is the **baseline**, not news. After it, each new, changed or cleared fact is one journal entry (`seq`, time, line, source, `evidence`), so a repeated scan of the same evidence adds nothing. A source that can't be read, or whose file disappears, keeps its last facts, clears nothing, and is listed in `unread` with since when. A check more than ten minutes after the last one records a **gap**, when no holder was reading; the next notice and read name it. The state lives in `<chief root>/intel/state.json` (`PI_CHIEF_OF_STAFF_STATE_DIR` or `${XDG_STATE_HOME:-~/.local/state}/pi/chief-of-staff`), written atomically. It belongs to the role, so a replacement Chief continues from it. An unreadable state file is left alone and nothing is sent.

A processed meeting whose revisit failed or stalled is stale evidence that still stands; one never processed has none. One whose recording was deleted (`gone`) says so. Each line names the ledger state (`pending`, `queued`, `retrying`, `failed`, `stalled`, `gone`), so each move between states reads as the change it is.

**Evidence keys:** a meeting is `meeting:<recording>@r<revision>`, and an item in its file `…#<item id>` (item ids are renumbered in each revision); a collector's change `material:<collector>:<artifact>`, its health `collector:<name>`.

## Notices

Each round that finds changes sends one `chief-intel` custom message wrapped in `<intel-notice>`, which `HARNESS_WRAPPER` reads as harness input. It carries every change no notice has carried yet, in the order found (at most 14 changes and 60,000 characters, then `… N more; read_briefing lists them`), and ends with `<!-- chief-intel:<id> -->`. Its only framing is what it is (background evidence, not the user speaking; read what you choose) and any gap or unread source. When a meeting in it was revised, it lists the open assignments whose evidence names an earlier revision of that meeting.

- **Delivery** is Chief mail's: steered into a running turn, the user's included, or starting a turn when idle.
- **Receipts:** a notice is resent each minute until its marker is in the transcript and the session file is on disk. One steered into a running turn waits for that run to settle first, since Pi writes a steer only after the turn's tool calls. A successor whose transcript lacks it gets it. Each change is in one notice.

## read_briefing

`read_briefing` (holder only) reads the sources and lists the changes after the Chief's own **read receipt** (`readThrough`, `readAt`), oldest first, at most 40 (`… N newer changes; read again for them`), with every collector's health. It lists no sessions and no questions; where they stand is in the agent inventory, `agents/status.md`, read directly. `since` (an ISO time) lists from then instead. The receipt says what the Chief read, not what the user was told, and it holds back no notice.

## Ending a turn silently

The Chief's holder has PR Watch's `yield_turn`; its standby copy doesn't. A turn whose last assistant message called `yield_turn`, not aborted, writes `ESC ]7501;state=idle:app=pi ESC \` once Pi's own `done` report is out, unless another run has started. It writes only in TUI mode, in a herdr-core terminal (`HC_TERMINAL_ID`) or with `PI_PROGRAM_STATUS=1`, and never with `PI_PROGRAM_STATUS=0`. Every other turn keeps Pi's report. Messages are read only to see that call; none is changed.

## Evidence on assignments

`start_errand`, `assign_session` and `start_orchestrator` take `evidence` keys (compared without case) and record them on the assignment. The result names every other assignment on the same evidence, with its status and resolution, and `list_assignments` shows each one's evidence. Nothing is refused for it.

## Upstream fields read

`workbench-intel status --json` (`state`, `covers_through`, `gaps`, `last_attempt.error`, `latest_change` and `recent_changes` with `summary`, `artifacts`, `commit`), `meetings/ledger.json` (`state`, `artifact`, `revision`, `processed`, `stale_since`, `title`, `recorded`). Nothing reads `agents/status.json` or `daily-evidence/ledger.json`. Missing optional fields are left out of a line.

## Not verified live

No real collector, meeting, Slack, mail or Horde session was used. Whether Horde treats `idle` after `done` as no new attention, and how the model handles real notices, are not verified.
