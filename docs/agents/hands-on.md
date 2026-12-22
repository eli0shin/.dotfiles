# Hands-on: the user directs work in place of its agent

The user can take over one unit of delegated work and later hand it back (map 002, D5). The user says so in plain words in either conversation that matters, the agent records it, and the harness remembers it. A unit is an orchestrator's worker, or one Chief of Staff assignment. While the user directs it, nothing else directs, narrates or cleans it up. When they hand it back, it returns with one handoff.

Code: `home/.pi/agent/extensions/hands-on/` (`worker.ts` record, `label.ts` terminal label), PR Watch (`pr-watch.ts`) for workers, Chief mail (`chief-of-staff/direction.ts`, `assignments.ts`, `mail-extension.ts`) for assignments, and `~/.agents/skills/orchestrator/scripts/hands-on`. Tests: `node --test test/pr-watch.test.ts test/chief-delegation.test.ts` in `home/.pi/agent/extensions` (the hands-on cases are at the end of each file), and `python3 tests/pi-roster.py`. They use synthetic sessions, isolated state roots and a fake `hc`.

## Taking over and handing back

| Said in | Takes over | Hands back |
|---|---|---|
| the worker | `worker_direction` `user_directs: true` | `worker_direction` `user_directs: false` with `handoff` |
| the orchestrator | `hands-on <ticket>` | `hands-on --end <ticket>` |
| the session that owns an assignment | `assignment_direction` `user_directs: true` (`assignment` when it owns several) | `assignment_direction` `user_directs: false` with `handoff` |
| the Chief | `set_assignment_direction` `user_directs: true` | `set_assignment_direction` `user_directs: false` |

- Only the user's words change it. A question or a quick instruction from the user is not a takeover. No timer, idle period or detach hands anything back.
- A hand-back said in the unit's own session sends the handoff with the call. A hand-back said in the director's conversation (the orchestrator's or the Chief's) marks the handoff **owed**. Until the handoff arrives, every hold below stays in place. The orchestrator's prompt lists the worker as owing its handoff. A new session would never send the old one's handoff, so `spawn-worker` never starts one for it. While its Pi runs, `spawn-worker` refuses. Once its Pi has exited, `spawn-worker <ticket>` in that worker's repo resumes that same session (`pi --session <id>`), still linked to the orchestration, and sends nothing itself. The worker's PR Watch asks for the handoff through the hand-back request. That is the one waiting if it never arrived, otherwise one copy for that start, never on `/reload`. Ordinary orchestrator messages keep waiting for the handoff. The unit's conversation gets one notice asking for it. If a run ends without the tool call, the reply that run ended with is sent as the handoff, so the hold can't outlive a model that forgot.
- Either side can make either change, and the later one wins. Each side records a `since` later than the one it replaces.
- An assignment's direction is separate from its `hands_on` review flag, which holds a finished result for the user to review.

## While the user directs it

| | Worker | Assignment |
|---|---|---|
| Direction from its agent | `message-worker` refuses (exit 3). A message already in the inbox waits there. | `message_session` about it is refused. A message about it that was already on its way waits on the session's machine. A message that names no assignment waits only when the user directs every assignment the session owns. |
| Narration | Its settled runs reach the orchestrator neither as settlements nor as replies. The orchestrator's PR updates for its PRs stay pending. | No `settled` or `failed` reports for it. The takeover reaches the Chief like any other message from the session. |
| Cleanup | The orchestrator's merge of its PR, and its `repos clean <branch>`, are blocked. So is a stack merge (`merge-async`, `gh pr merge`) of a PR stacked above it, which would take its PR along. PR Watch walks the target's bases down through the worker PRs to find out. A `gh api` path with `{owner}/{repo}` or `:owner/:repo` is the current repo, as gh fills it in. The PRs beneath it and other stacks still merge. A stack that can't be read while such a hold exists is refused. So is `gh stack merge` in that repo, since it names a stack (with no argument, the current branch's), never a PR for certain. `spawn-worker` refuses to restart it. | `resolve_assignment`, `unlink_session` and `resume_assignment` refuse it. |
| Still delivered | PR Watch's failed CI and conflict notices to the worker, quota notices, and `ask_orchestrator`. | The session's other assignments, its deliberate `message_chief_of_staff`, its `paused` report at a usage limit, its `stopped` report on exit (a session or errand, not an orchestrator), and the roster liveness check. |
| Prompt | The worker's `hands_on` section, and the orchestrator's `hands_on` section listing those workers. | The owner's `chief_of_staff_assignment` section, per assignment. `list_assignments` and the post-compaction list say who directs it. |

Everything held is delivered after the handoff. For a worker, the handoff goes to the orchestrator's inbox as a `<worker-message>` before the record changes. The orchestrator then gets the handoff together with the PR updates it had been holding. An assignment's handoff is a `<session-message>` naming the assignment, and the Chief records it as a result (`reported`, or `review` for a `hands_on` assignment).

## Records

- **Worker:** `<orchestration dir>/direction/<worker session>.json`, under `PI_PR_WATCH_STATE_DIR` or `${XDG_STATE_HOME:-~/.local/state}/pi/pr-watch/orchestrations`. Fields: `{ version: 1, orchestrationId, workerSessionId, branch, director: "user" | "orchestrator", since, by: "worker" | "orchestrator", handsOnSince?, handoffOwed? }`. The worker's PR Watch and the `hands-on` script both write it. Worker snapshots, `holders/` and the inboxes ignore the folder.
- **Assignment, Chief's view:** `direction` on the assignment (`assignments/open/<id>.json`): `{ director: "user" | "chief-of-staff", since, by: "session" | "chief-of-staff", handsOnSince?, handoffOwed? }`. It travels to the session in the link's briefs, and `pi-mail assignments` prints it.
- **Assignment, session's view:** `<chief root>/mail/sessions/<session id>/direction.json`, `{ version: 1, assignments: { <id>: <direction> } }`, written only by the session's mail holder. A change made in the session reaches the Chief as a message with `director` (`"user"`, or `"chief-of-staff"` with the handoff as its text).

Records are read before anything is delivered, at every start, so a restart or a `/reload` keeps the hold. A record that can't be read leaves the last known direction in place.

## Finding a forgotten handoff

While the user directs a unit, its session labels its terminal `dotfiles.pi_hands_on` with `{ since_ms, from: "orchestrator" | "chief-of-staff", orchestration?, assignments? }`. It clears the label on hand-back. `pi-roster` reads it into each session's `hands_on` (docs/agents/pi-roster.md). Labels outlive Pi, so an `unconfirmed` row with `hands_on` is evidence of a handoff the user may have forgotten in a session that has exited. It does not show that the session is live. For agent status, a session with `hands_on` belongs to the user until they hand it back. The durable records above, the orchestrator's `hands_on` section, and `list_assignments` give the same facts when the terminal is gone. A session or errand that exits while the user directs one of its assignments tells the Chief so in its `stopped` report; an orchestrator's assignment shows it in its direction and state.

## Not covered

No timeout or inactivity release, by decision. The orchestrator-side holds cover PR updates for the worker's watched PRs. The stack walk follows worker PRs only: a PR from outside the orchestration in the middle of a stack ends the walk. A real Horde terminal label, a real GitHub stack and a remote machine were not exercised; the tests use a fake `hc` and `gh`.
