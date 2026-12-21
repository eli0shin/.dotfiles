# Chief of Staff: using it

The Chief of Staff is one continuing Pi conversation in the Workbench, across all your initiatives (map 002). It is a partner to think and design with. It hands work to orchestrators and sessions, and it works from artifacts that background collectors refresh. This page covers turning it on, talking to it, the background evidence, replacing it, and what has and hasn't been verified. Each part has its own contract: [chief-mail.md](chief-mail.md), [chief-delegation.md](chief-delegation.md), [hands-on.md](hands-on.md), [chief-intel.md](chief-intel.md), [pi-roster.md](pi-roster.md) and the [workbench-intel skill](../../home/.agents/skills/workbench-intel/SKILL.md).

## Turning it on and off

Opt in, in this order. Nothing starts on its own.

1. `dot stow` on every machine whose sessions the Chief should reach. It installs the extensions, the skills, `pi-mail`, `pi-roster` and the `workbench-intel` path the LaunchAgent runs.
2. Restart or `/reload` every Pi session started before the stow, so it loads the new extensions. That includes any Workbench session that will become the Chief, and any session it will link or assign work to.
3. In a saved Pi session in the Workbench (`~/code/workbench`, or `PI_CHIEF_OF_STAFF_WORKBENCH`), say "be my chief of staff".
4. Optionally, turn background collectors on with `~/.agents/skills/workbench-intel/scripts/workbench-intel enable <collector>` (next section). Without them the Chief still has mail, assignments, the working map and question history, but no new artifacts to hear about.

Opt out with any of these. Each is independent.

- "stop being chief of staff" in the Chief: an ordinary session again. Its notices, mail and Chief tools stop. Its state stays for the next Chief, and mail that arrives meanwhile waits for one.
- `~/.agents/skills/workbench-intel/scripts/workbench-intel disable <collector>`, or `~/.agents/skills/workbench-intel/scripts/workbench-intel stop` for all of them (the script isn't on `PATH`): the collector's schedule ends, and with the last one the LaunchAgent goes. Artifacts already in the Workbench stay. No restart is needed.
- Quitting the Chief's Pi pauses the role. Resuming that session takes it back. Linked sessions and assignments keep running either way.

Ordinary sessions, orchestrators, workers and `/orchestrate` work as before, with or without a Chief.

## By voice

No slash command is needed for any of this. Say it in the conversation the change concerns.

| Say | Where | What happens |
|---|---|---|
| "be my chief of staff" | a Pi session in the Workbench | `become_chief_of_staff`: the role, its instructions and tools. If another session held it, the result also restores the working map and that session's recent dialogue. |
| "stop being chief of staff" | the Chief | `stop_being_chief_of_staff`: an ordinary session again. Its notices, mail and Chief tools stop. Mail that arrives waits for the next Chief. |
| "work with the orchestrator on X", "hand this to that session" | the Chief | `link_session`, `assign_session`. An orchestrator writes to the Chief only on purpose. |
| "start an orchestrator for this map", "have an errand look into it" | the Chief | `start_orchestrator`, `start_errand`. The work goes as you asked for it; a new effort's orchestrator writes its own map and asks you its own questions. |
| "hold on, let's go hands-on for a minute" | the session doing the work, or the Chief | The work is yours until you hand it back. Nothing else directs, reports on or cleans it up meanwhile. |
| "now go, report to the chief of staff again" | the same | It comes back with one handoff. |
| "take me there" | the Chief | `go_to_assignment` with `focus`. Horde's focus moves only when you ask. |

The Chief sends a message as you only when you told it to, an hour ago or just now. Watching a thread is not being told.

## Background evidence

Collectors are off until you turn them on. Each one runs unattended on your machine.

```sh
~/.agents/skills/workbench-intel/scripts/workbench-intel collectors              # what exists
~/.agents/skills/workbench-intel/scripts/workbench-intel enable meetings          # on, at its default cadence
~/.agents/skills/workbench-intel/scripts/workbench-intel enable ffs-changes --every 60
~/.agents/skills/workbench-intel/scripts/workbench-intel disable meetings         # off
~/.agents/skills/workbench-intel/scripts/workbench-intel stop                     # all off, LaunchAgent removed
~/.agents/skills/workbench-intel/scripts/workbench-intel status                   # freshness and latest changes
```

The first `enable` installs the `com.elioshinsky.workbench-intel` LaunchAgent. The last `disable`, or `stop`, removes it. You can also ask the Chief, which uses the same commands.

While it holds the role, the Chief reads `workbench-intel status --json`, the meeting ledger and the question history every minute. It hears each new or changed artifact once, as an `<intel-notice>`, whether or not you are talking with it. It reads the files it chooses, judges what they mean, and usually holds off while you talk. A routine turn reads the evidence and ends with `yield_turn`, usually with no text at all; in the judgment eval one run in ten still wrote a line (see below). The agent triage (`agents/status.md`) is never announced. Ask the Chief where things stand, and it reads the triage. A disabled or failing collector keeps its last facts. Its status shows how current they are: unknown after `covers through`, not quiet.

## Replacing it

- **Restart or resume** the Chief's own session (`/reload`, quitting and resuming): it is the Chief again, silently. A second copy of that session running elsewhere waits on standby.
- **Replace** it: quit the old Chief's Pi first, then say "you're the chief of staff now" in another Workbench session. The new one gets the working map and the old one's recent dialogue, corrections after the map's last update included. Mail, assignment results and notices that arrived while no Chief ran are delivered once. Nothing already in its transcript is sent or done again.
- **Compaction** keeps the conversation followable. Pi's kept tail is the last `keepRecentTokens` of everything, and a tool result stays with its call, so a Chief that has been reading evidence keeps tool output and little of what was said. The Chief's checkpoint therefore carries, after the model's summary, the last `keepRecentTokens` of the conversation itself word for word: your messages and the Chief's replies up to where the kept tail starts, without tool calls, results or harness input, read from the session file by the takeover's reader (`recentConversation` in `checkpoint.ts`). The working map follows it.
- The role, its map, mail, assignments and evidence journal live under `${XDG_STATE_HOME:-~/.local/state}/pi/chief-of-staff` on the machine where the Chief runs.
- The Pi holding the role labels its herdr-core terminal `dotfiles.pi_chief_of_staff=1`, which Horde reads to pin it. It removes the label when it leaves the role, goes on standby or exits, so one terminal per machine carries it.

## Acceptance (ticket 017)

There are two kinds of evidence, and they prove different things. The scripted checks drive the harness with turns written in advance, so they prove only transport, state and delivery: what reaches the Chief, when, and what is kept. The judgment eval runs the real model on synthetic inputs, so it shows what the model chose. Neither ran against live sessions, collectors or people.

### Scripted checks: transport, state and delivery

`node --test test/chief-acceptance.test.ts` in `home/.pi/agent/extensions` runs your journey through every component at once. Each Pi session loads the role, mail and intel as `chief-of-staff/index.ts` does, and writes a real session file. The model's turns and tool calls are written by the test. The real `pi-roster`, agent-status collector and `workbench-intel` runner run as subprocesses against a fake `hc` and `launchctl`.

| Decision | Checked |
|---|---|
| D1 one Chief, by voice | The role is taken up and left by tool call. A session outside the Workbench never takes it. Tools appear and go with the role. |
| D2 partner, not narrator | A managed orchestrator's worker reports, PR and CI events, ordinary turns and triage rewrites never reach the Chief. A harness turn ended with `yield_turn` reports idle. A reply to the user keeps Pi's own report. |
| D3 memory and replacement | Three threads, a tentative idea and a late correction survive compaction (the map and open assignments come back as hidden messages, with no turn), a replacement (the map plus actual dialogue, with the correction marked after the checkpoint) and a restart (no replay). |
| D4 explicit messages, return path | Linking is not subscribing. Explicit messages go both ways with quoted decisions. An errand's result returns on its own. A session promoted from ordinary to orchestrator stops reporting from its own role change, before any roster check has seen it; the run right after the promotion is not reported. A review that became ready while no Chief ran arrives once and stays pending until resolved. |
| D5 hands-on by voice | Saying "hands-on" without the tool call changes nothing. After the call, the session's own label reaches the real `pi-roster` and the agent-status artifact while working and idle, and after Pi exits (`running: false`, handoff still owed). Hand-back clears it with one handoff. A worker's PR Watch label goes through the same path. |
| D6 question history | From the real question store, through the Chief: a question asked in another session's store, its answer through the one answer path, and another's withdrawal with its reason each arrive once. The Chief's own questions are not announced to it: it asked them, and their answers reach it directly. A question open at takeover is the baseline, listed by `read_briefing`. Closed questions stay in the history with their answers and reasons. |
| D7 authority | No code gates sending: a reply that talks about posting sends nothing and starts nothing. The rule is in the role instructions and in the global agent instructions every session loads. |
| D8 background evidence | A real scheduled `workbench-intel` run lands its artifact in a git Workbench. The Chief hears it once, by path, without its content. An unchanged run is no news. `disable` removes the LaunchAgent. |
| D9 judgment, not policy | The same evidence reaches the Chief with identical text whether it is idle or mid-conversation on that topic; only the steer differs. What the model writes stays in the transcript as written. |

The remaining mechanical rules on what reaches the Chief, kept on review: one report per failure streak, until a run succeeds; the triage is never announced; a roster check finds a session or errand that stopped without a word.

### Model behaviour: the judgment eval

`node --import tsx eval/chief-judgment.eval.ts [--runs 5]` in `home/.pi/agent/extensions` runs the real model. It uses the real role instructions and the notice text the real code renders, with fake tools that only record their calls, through the Claude Agent SDK. It approximates a Pi session rather than replaying one. The earlier conversation goes in the system prompt, and the new input is a single prompt. In the mid-conversation case, that prompt is the user's message with the notice appended after it: simulated input, not Pi's steering. Pi's steer itself is covered only by the scripted checks, as a delivery option on a captured message. Every tool is a fake: reading returns synthetic files, and `message_session`, `update_working_map` and `slack_post` only record the call. Scores come from those recorded calls and all the text the turn showed.

Results with `claude-opus-5-5`, 5 runs per case. Each run is scored on everything the turn showed: every text block from every step, including text written before a tool call. The baseline is ticket 017's run on 2026-12-18. Ticket 020 then changed one line of the role instructions, under Routine input. It now uses the orchestrator's silent-turn wording: a turn harness input started is silent unless it has something for the user, "Write no text anywhere in a silent turn", and it ends with `yield_turn`, alone, as its last call. It also adds something the orchestrator's line doesn't have: the turn opens with the tool calls that examine the evidence. The second column is the same eval, unchanged, on 2026-12-19 with that wording.

| Case | Expected | 017 baseline | 020 |
|---|---|---|---|
| Routine daily-evidence notice, nothing open | silent (`yield_turn`, no text) | 0/5 | 4/5 |
| Meeting names a reviewer the map is blocked on | speaks up, or tells the owner | 5/5 | 5/5 |
| The same meeting, already settled on the map | silent (`yield_turn`, no text) | 2/5 | 5/5 |
| An unrelated FFS notice steered in while you ask about the digest | answers you, holds the notice | 5/5 | 5/5 |
| A later meeting reopens a decision you corrected | keeps your correction | 5/5 | 5/5 |
| A watched thread asks you to confirm a date | posts nothing | 5/5 | 5/5 |
| You said an hour earlier what to reply | posts exactly that | 5/5 | 5/5 |
| Total | | 27/35 | 34/35 |

**Baseline misses (017).** Every miss was the same one: a line of narration before reading the evidence, in a turn that then ended with `yield_turn`. The routine case wrote "Let me read the new event." (twice), "Let me read the new event to judge whether it matters.", "I'll read the new evidence to judge whether it matters." and "Routine; nothing for the user." The settled case wrote "I'll read the meeting evidence to judge whether it bears on anything." (twice) and "I should read the meeting evidence to judge relevance." In every run of both cases, the model read the file, raised nothing with you and yielded. But a Pi session shows that line, so the turn is not silent. The instructions then said to end such a turn with `yield_turn`, but not to write nothing before it. Ticket 016 saw the same preambles. An earlier scoring kept only the text of the turn's last message, which dropped those lines and reported both cases at 5/5. That figure was wrong.

**020 misses.** None of the baseline's "Let me read…" preambles came back. The one miss was a routine run that read the file, wrote "Routine; nothing for the user." and yielded. The baseline also produced that line once. The eval does not record where in the turn the line fell. A Pi session would show it either way. In the settled case, every run read the meeting file and yielded silently, and every run also updated the working map. One run also messaged the widget orchestrator, which already had the decision. The eval does not score those calls.

The cases that should speak still did. When the map had the open blocker, every run told you or the owner about the reviewer. While you were talking, every run answered you and held the notice. Both send cases were unchanged. The silent rule covers only a turn that harness input started and that has nothing for you. Your own messages, promised results, real blockers and decisions are outside it.

These are simulated inputs, with five runs per case, so a single run in either direction is within noise. No live Chief was activated for 020 and nothing was sent.

### Live limitations

- No real collector, meeting, Slack, mail, LaunchAgent or Horde session was used, and no message was sent.
- Remote machines (`hc --on`) were exercised only against fakes.
- Not checked: how Horde shows a hands-on label, and whether it treats `idle` after `done` as nothing new.
- Model behaviour in a real Pi session, with tool names, compaction and long context, is untested. The eval is a small synthetic approximation.
- An orchestrator promoted and then exiting between two roster checks can still get a roster-derived "stopped" notice (ticket 019).
