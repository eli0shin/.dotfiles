# Restart: a cut-off run continues

After a reboot or a lost terminal, an agent that was working carries on by itself once its terminal reopens (map 044). The `restart` extension keeps a record of how each session ended, and after a restart sends the agent one message.

Code: `home/.pi/agent/extensions/restart/` (`record.ts` is the record and what other extensions use, `index.ts` the extension). Tests: `node --test test/restart.test.ts` in `home/.pi/agent/extensions`, with real Pi processes, a fake model and scratch folders. `RESTART_TEST_PI=<path to pi>` runs them against another Pi, such as the installed one. `test/restart-hc.test.ts` does it with a herdr-core of its own.

## What counts as a restart

| How it ended | During a run | While idle |
|---|---|---|
| SIGTERM, SIGHUP, or the terminal is gone | cut off | nothing to continue |
| Pi died without warning: SIGKILL, power loss, a crash | cut off | nothing to continue |
| The run finished or failed, or Esc stopped it | | nothing |
| The user quit, or left with `/new`, `/resume` or `/fork` | nothing | nothing |

A run lasts from its start until it settles, so retries and compaction in between belong to it.

## What happens next

- **Pi starts on the session in the same terminal** (`HC_TERMINAL_ID`): the message starts a turn.
- **Anything else** (another terminal, `/resume`, no herdr-core): no turn starts by itself. The next turn carries the message, whoever starts it. Opening the session and leaving again doesn't use the message up.

The message is a `<restart-notice>`. It says when Pi was cut off, that a run didn't finish, and which tool calls had no result yet, each of which may or may not have finished. Nothing is rerun.

A fork has its own session ID, so it has no record and gets no message.

## Background work

What an idle agent was waiting for when the restart came:

| Waiting for | After the restart |
|---|---|
| A code review | It ended. The `<restart-notice>` names it, and starts a turn in the same terminal. |
| A background terminal (`hc run --bg`) | herdr-core tells the agent itself, idle or not: `<hc>t2 build exited (stopped_by_restart)…</hc>`. It says nothing if the agent has looked the terminal up first, as with `hc get`. |
| Its usage limit to reset | `usage-limit-resume` still resumes the session when it is due, or at once when that time has passed. It does so in whichever terminal the session is open. |
| PRs, Slack, answers to `ask_user`, Chief mail | Watching goes on. These keep their state on disk. |

An agent that was cut off mid-run hears about its code reviews in the same message as the rest. herdr-core's note comes separately, right after it. Quitting Pi drops its code reviews and cancels the usage-limit resume.

## What others hear

A session that a restart ends and that continues by itself isn't stopped: its run was cut off, or it was waiting out a usage limit. PR Watch doesn't report the worker to its orchestrator, and Chief mail doesn't report that the session's Pi exited (docs/agents/chief-delegation.md). A usage-limit pause stays reported as a pause, unless the session reopens more than a day after it was due to resume. It doesn't resume then, and both hear that it stopped. The Chief doesn't when a message, such as the one `resume_assignment` sends, has the session working again. The continued run is reported as any other. When the cut-off run had an orchestrator's message to answer, the continued run's report is the reply.

Everything else is reported as before: Esc, quitting, a restart while idle (also while waiting for a code review or a background terminal), and any restart outside herdr-core, which nothing reopens.

## The record

`${XDG_STATE_HOME:-~/.local/state}/pi/restart/<session id>.json` exists while a Pi has the session open, and after a restart ended that Pi. Quitting removes it. It holds the process, the terminal, whether a run is going and, after a signal or a lost terminal, the tool calls without a result. `session_shutdown` has the same reason for a signal and for quitting, so the extension listens for the signals and the terminal's errors itself.

Two Pis can have one session open, such as an orchestrator and its standby copy. The one with a run going writes the record. One without leaves a record that another process wrote alone, so an idle copy that ends or quits doesn't erase a cut-off run.

When Pi died without warning, the record still says that a run is going, but its process is gone. Something else can have its PID by then, after a reboot or a restart of the container Pi was in (devbox), so the PID only counts when its process is older than the record.

## For other extensions

Import from `restart/record.ts`:

- **`restartOf(ctx.sessionManager)`**: the restart that ended this session, or `undefined`. During a shutdown it answers for that shutdown, already when `agent_settled` arrives. At the next start it answers for the last one until the next run starts. `run` is set when it cut a run off, `terminal` is where the session was. An idle session's restart has no `run`.
- **`restartIsEnding(ctx.sessionManager)`**: whether a restart is ending this Pi now, for what should survive it but not quitting.
- **`addRestartLines(pi, (restart, session) => string[])`**: adds lines to the message, such as background work that ended. Register while the extension loads. One line is enough for an idle session to get the message and, in the same terminal, start a turn.
- **`continuesAfterRestart(ctx)`**: whether a restart is ending this Pi now and the session continues by itself once this terminal reopens. Ask it before reporting a stop, from `agent_settled` or `session_shutdown`. It is false when the user quits.

## Limits

- **A message queued while the agent worked is lost** (checked on Pi 1.12.0, SIGTERM and SIGKILL). Pi keeps the queue in memory only.
- **A new session the user starts is safe from its first prompt on.** Pi writes the session file with that prompt, not with the first answer (checked on 1.12.0).
- **A new session that harness input starts isn't**, such as an errand, whose first input is Chief mail. Pi writes its file with the first assistant message, so a SIGKILL or power loss before that leaves nothing to reopen. A signal or a lost terminal does save it.
- **A terminal closed for good during a run or a usage-limit pause looks the same as a restart.** Neither the orchestrator nor the Chief is told that the session stopped, and a pause stays reported as a pause. Nothing continues it until the session is opened again.
- A half-written answer is lost, and the agent writes it again.
- Without warning, the time in the message is the last thing the session is known to have done.
- When only Pi died, a command it was running can still be running.
- For a codemode script, the message names the script, not the call it was making.
- Only interactive, saved sessions are recorded.
- A usage-limit resume that is more than a day overdue when Pi starts is dropped, as it is after a long sleep.
- A program started with `hc run --keep` comes back as a shell, and its parent isn't told that the program ended.
- After `hc server stop`, which isn't a restart, herdr-core 0.1.23 tells the parent about its ended terminals only once the core has started twice.
- A session has one record. When two Pis run it at the same time, at most one run continues: the last to write the record, which in a shutdown is the last one cut off. If that Pi finishes its run and the other then dies without warning, neither does, because the record says idle.
- **herdr-core has to reopen the terminal** (`hc keep`), and it doesn't always bring Pi back itself. It opens a shell instead when Pi was killed outright, or before Pi's first reply. `hc-pi-resume.fish` then resumes the session from that shell, so don't remove it.

What was checked with an isolated hc 0.1.23 on Linux, with a run going:

| Killed | What came back |
|---|---|
| the terminal's holder, or the core and the holder | Pi, which continued |
| the core, the holder and Pi together, with SIGKILL | usually a shell; with `hc-pi-resume.fish`, Pi, which continued |

A real reboot of omarchy was tried on 2026-12-30, with hc 0.1.23 and Pi 1.12.0. Runs cut off in the middle of a command and of an answer continued by themselves, an idle agent was told its background terminal had ended, and finished and stopped sessions stayed quiet. A power cut was not tried, nor a real restart of a Mac. The tests pass on Linux and macOS with Pi 1.12.0. On macOS, herdr-core was checked only by `test/restart-hc.test.ts`: the core, its holder and the programs in it got SIGTERM while the agent was idle.
