# Chief of Staff assignments

Work the Workbench Chief of Staff hands to a session, with a return path that doesn't depend on any model remembering to write (map 002, D1, D2, D4, D7; ticket 010). Code: `home/.pi/agent/extensions/chief-of-staff/` (`assignments.ts` store and transitions, `launch.ts` Horde launcher, `mail-extension.ts` tools, reports and notices). It rides on the Chief's mail (`docs/agents/chief-mail.md`). Tests: `node --test test/chief-delegation.test.ts` in `home/.pi/agent/extensions`, with an isolated state root, a fake roster, a fake launcher and a fake `hc`/`hc-layout` runner. No real session was started, focused or placed while testing.

## Three ways to hand work out

| Tool | Owner | Reports its runs and its exit on its own |
|---|---|---|
| `assign_session` | an existing orchestrator or ordinary session, linked if it isn't yet | ordinary session: yes; orchestrator: no |
| `start_orchestrator` | a new session in the repository's landing checkout, started with `/orchestrate` | no |
| `start_errand` | a new ordinary session of its own | yes |

- A worker is never an owner; its orchestrator is. Neither is the Chief.
- An errand has no orchestration, no worktree, no PR Watch membership and no worker launcher. It is an ordinary Pi session.
- An errand follows the orchestrator skill's "Talk to the user" contract (map 024, D1). Its `chief_of_staff_assignment` section carries it (`ERRAND_TALK_CONTRACT` in `mail-extension.ts`): a turn that starts from harness input (Chief mail, PR Watch, other notifications) writes text only for a reply to the user's own message, the result or a required report, and otherwise ends with `yield_turn`; a question for the user goes through `ask_user` alone. While its Pi holds the session's mail and the session owns an open errand, the Chief's mail flags it in the shared role registry and PR Watch gives it `yield_turn` on top of an ordinary session's tools. Resolving the errand takes the contract and the tool away. Sessions given work with `assign_session` and orchestrators are unchanged.
- `start_orchestrator` starts a new effort without a map: the user's request is the assignment, and the orchestrator works the design out with the user and writes the map. Given a map the effort already has, it refuses one that an open assignment already carries, and names that owner to route to.
- Giving more work to a session that already owns an assignment reuses its link (owner reuse). Each assignment is tracked and resolved on its own.

## Recorded before it is sent

Each tool writes, under the Chief's lock and in this order: the assignment, `prepared` (`<chief root>/assignments/open/a<n>.json`); the link; the message carrying it, with the assignment ID; the assignment again, naming that message. Only then does the courier move the message, or the launcher start a session. The message is checked as it will be sent (its rendered length, its quotes) before the assignment is written, so an assignment that could never be sent leaves nothing behind. If a later step fails anyway, the half-written assignment is removed with nothing sent. An assignment holds its kind, title, task, the destination, `handsOn`, the user's quoted decisions, an optional map, the owner (`<machine core id>/<Pi session id>`, the mail link's key), where it runs, and its events. Resolved assignments move to `closed/`. The store belongs to the role, so a replacement Chief continues with it.

An assignment carries no limits, authorizations or promised result. It says what the user asked for, in the task and their quoted words. The owner runs it under its own role, its own process and the user's standing instructions, which every session already loads: an orchestrator reviews and merges as it always does, and asks the user its own questions with `ask_user`. `hands_on` is the one hold: the final step (submit, send, merge, publish) waits for the user. The owner's `chief_of_staff_assignment` system prompt section says this on every turn while the assignment is open.

## Starting a session

`launch.ts` picks the Pi session ID first (`pi --session-id <uuid>`), so the owner's key, link and queued message exist before the session does. Like `spawn-worker`, it runs `hc run --bg --keep --no-parent --json [--on <machine>]` with a login shell that unsets every orchestration variable and stays open after Pi exits. It puts the terminal in a Horde tab with `hc-layout place`, without taking focus. Errands share the space `Chief of Staff errands`. An orchestrator gets the space `<checkout folder> · <map>`. Each gets `--name <title>` and the label `dotfiles.chief_assignment=<id>`. The session outlives the Chief's Pi and terminal, and `--keep` recovers its terminal in place. The machine comes from the roster, by name or core ID, and must be connected. Remote launches build the right `hc run --on`/`hc-layout --on` calls in tests. No remote machine was configured, so a real remote launch is unverified.

An orchestrator's assignment message waits on its machine until PR Watch has made the session an orchestrator: Pi runs `/orchestrate` as the session's first input, after the mail starts.

A launch that fails leaves the assignment `failed`, with its link and message in place. `resume_assignment` starts it again in the same session ID and folder, after queuing a follow-up that tells it to carry on. An orchestrator's session starts again with `/orchestrate`, which restores its saved orchestration (or makes the one its launch never did), so its held mail is delivered once it is an orchestrator again. It refuses while the session runs, and when the machine's sessions are unknown.

## Status

| Status | Meaning |
|---|---|
| `prepared` | Recorded; nothing sent or started yet. |
| `dispatched` | Sent or started; not yet in the owner's conversation. |
| `working` | A message carrying it reached the owner's transcript. A follow-up reaching it (an answer, a change the user asked for) also sets this. |
| `help` | The owner asked the Chief something (a message with `expects_reply`). |
| `reported` | A result came back for the Chief to check. |
| `review` | A result for a `hands_on` assignment: open until the user has acted on it. A failed run after it does not undo it. |
| `failed` | The launch, or a run, failed. |
| `stopped` | The owner stopped, or never received it, without a result. |
| `done` / `cancelled` | Only `resolve_assignment` sets these, with a note saying what settled it. |

Message states (`docs/agents/chief-mail.md`) stay separate: a delivered or answered message never resolves an assignment.

## The return path

What arrives, and how:

- **A settled run** (an assignment that reports): on `agent_settled` the owner's Pi sends the reply each turn of the run ended with, as `report: "settled"`. A run holds more than one when a message queued while the model replied, such as a finished code review, carries it on past the reply; each reply is a report of its own, about the assignment its turn worked on and by who directed that when it ended, whatever the run did next. A reply from before the assignment's mail arrived is not about it, and one Pi cut off and retried is not a reply. It does this once per assistant entry, claimed in `mail/sessions/<id>/reported/`. An interrupted turn, a turn with no reply and a turn that ends with `yield_turn` (whatever text came before the call) are not reported. The exception is a yielded turn that put questions to the user with `ask_user`: it reports those questions, by id and line, and nothing else, so the Chief hears of a question an errand asked on another machine, where its own question history doesn't reach. Whoever started the run, a stop is a stop, as a worker's is to its orchestrator: nothing reads the run to decide whose it was. A session runs the code its Pi loaded, so a change here reaches a running one only with `/reload`. A run while the user directs the assignment (docs/agents/hands-on.md) is theirs and is not sent.
- **A failed run** (an assignment that reports, by the same rule): the run's error, as `report: "failed"`. A run of failures on one assignment, such as a provider retrying, is reported once, until a run works again (`failing/` beside `reported/`).
- **A usage-limit pause** (every assignment, an orchestrator's and one the user directs included): when a run stops at a Claude usage limit and `usage-limit-resume` has scheduled its resume, the owner's Pi sends when it resumes, as `report: "paused"`, once per pause and for each assignment the session owns. The assignment keeps its status and records the event. The resume itself is not announced; the resumed run reports as any other. A limit with no resume scheduled is a failed run. A Chief whose Pi loaded its code before this kind existed drops the message as unreadable, so `/reload` the Chief before its sessions.
- **Its Pi exiting** (an assignment that reports, except on `/reload`): `report: "stopped"`, sent by the copy holding the session's mail before it lets go.
- **An orchestrator** sends nothing on its own but a usage-limit pause: not its settled runs (including those handling its workers' reports), not a failed run, not its exit. It writes to the Chief only with `message_chief_of_staff`, and a handoff the user asked for still comes back. Whether it still runs shows in `list_assignments` and `list_sessions`. A session given an assignment as an ordinary session and made an orchestrator afterwards counts as one from then: its own Pi checks its role at each run and at exit, and the Chief's roster check records the change on the assignment. One that stops orchestrating reports again. A role the roster can't read leaves the recorded one, and the session's own Pi keeps the role PR Watch last showed when PR Watch shuts down before it.
- **A question or result the model writes**: `message_chief_of_staff`. It names the assignment itself when given one, else the one the latest Chief message named, else the newest the session owns.
- **A stop no message reports**: every 30 seconds, while an assignment is `prepared`, `dispatched`, `working` or `help`, the Chief's holder reads `pi-roster`. An owner missing from a machine whose sessions are known, on two checks in a row, is `stopped` (or `failed` when its launch was never confirmed). New and resumed sessions get 90 seconds to appear. A machine whose sessions are unknown proves nothing. A launch never confirmed, and an assignment that reports, get a notice; an orchestrator that stopped is recorded in its assignment's state only.
- **An assignment that never arrived**: its message cancelled (the link ended first) makes it `stopped`.

Each message from the owner is applied to its assignment once, keyed by message ID, before it reaches the Chief's conversation. Its `<session-message>` block then carries the assignment's ID, its status now, whether the report was automatic, and whether it was late. A result after `stopped` or `failed` reopens the assignment as `reported` (or `review`). One after resolution is recorded and leaves the resolution standing. Stops that no message carries, other than an orchestrator's, reach the Chief as `<assignment-notice>` blocks, in the same custom message type and delivery path as mail. Each notice has a `<!-- chief-assignment:a<n>/e<m> -->` marker and is sent until that marker is in the Chief's transcript on disk, so a Chief that was gone hears it on taking over, exactly once. After compaction, the hidden `chief-mail-open` message lists the open assignments.

## Hands-on

`go_to_assignment` says where the owner runs now (Horde workspace › tab, machine, terminal and folder, from the roster), its destination, and why the user would go there. With `focus: true`, and only when the user asks, it runs `horde do agent.focus --terminal <terminal>` for a session on this machine. It never peeks or moves focus otherwise. A remote session gets the place in words: Horde focus is verified for local terminals only.

## The user taking one over

The user can take an assignment over in its session and hand it back with one handoff. `set_assignment_direction` (the Chief) and `assignment_direction` (the owner) record what the user says in each conversation, apart from `hands_on`. While the user directs it, the Chief's messages about it wait, its runs aren't reported, and it is neither resolved nor unlinked. See docs/agents/hands-on.md.

## Reading it elsewhere

`pi-mail assignments` prints every assignment as JSON, open ones first, for agent status (011/012). `readAssignment`, `openAssignments` and `allAssignments` in `assignments.ts` give the same records to other code.

## Compatibility

The envelope's `assignment` and `report` fields and the link update's `assignments` list are optional. A machine still running the earlier `pi-mail` passes them through untouched. It writes no `assignments.json`, so its sessions send no automatic reports until it is stowed again. The Chief still finds them stopped through the roster.
