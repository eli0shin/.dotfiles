# Chief of Staff: using it

The Chief of Staff is one continuing Pi conversation in the Workbench, across all your initiatives (map 002). It is a partner to think and design with. It hands work to orchestrators and sessions, and it works from artifacts that background collectors refresh. This page covers turning it on, talking to it, the background evidence and replacing it. Each part has its own contract: [chief-mail.md](chief-mail.md), [chief-delegation.md](chief-delegation.md), [hands-on.md](hands-on.md), [chief-intel.md](chief-intel.md), [pi-roster.md](pi-roster.md) and the [workbench-intel skill](../../home/.agents/skills/workbench-intel/SKILL.md).

## Turning it on and off

Opt in, in this order. Nothing starts on its own.

1. `dot stow` on every machine whose sessions the Chief should reach. It installs the extensions, the skills, `pi-mail`, `pi-roster` and the `workbench-intel` path the LaunchAgent runs.
2. Restart or `/reload` every Pi session started before the stow, so it loads the new extensions. That includes any Workbench session that will become the Chief, and any session it will link or assign work to.
3. In a saved Pi session in the Workbench (`~/code/workbench`, or `PI_CHIEF_OF_STAFF_WORKBENCH`), say "be my chief of staff".
4. Optionally, turn background collectors on with `~/.agents/skills/workbench-intel/scripts/workbench-intel enable <collector>` (next section). Without them the Chief still has mail, assignments and the working map, but no new artifacts to hear about.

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
| "work with the orchestrator on X", "hand this to that session" | the Chief | `link_session`, `assign_session`. An orchestrator writes to the Chief only on purpose, though its usage-limit pauses are reported. |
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

While it holds the role, the Chief reads `workbench-intel status --json` and the meeting ledger every minute. It hears each new or changed artifact once, as an `<intel-notice>`, whether or not you are talking with it. It reads the files it chooses, judges what they mean, and usually holds off while you talk. A routine turn reads the evidence and ends with `yield_turn`, usually with no text at all. The agent triage (`agents/status.md`) is never announced. Ask the Chief where things stand, and it reads the triage. A disabled or failing collector keeps its last facts. Its status shows how current they are: unknown after `covers through`, not quiet.

## Replacing it

- **Restart or resume** the Chief's own session (`/reload`, quitting and resuming): it is the Chief again, silently. A second copy of that session running elsewhere waits on standby.
- **Replace** it: quit the old Chief's Pi first, then say "you're the chief of staff now" in another Workbench session. The new one gets the working map and the old one's recent dialogue, corrections after the map's last update included. Mail, assignment results and notices that arrived while no Chief ran are delivered once. Nothing already in its transcript is sent or done again.
- **Compaction** keeps the conversation followable. Pi's kept tail is the last `keepRecentTokens` of everything, and a tool result stays with its call, so a Chief that has been reading evidence keeps tool output and little of what was said. The Chief's checkpoint therefore carries, after the model's summary, the last `keepRecentTokens` of the conversation itself word for word: your messages and the Chief's replies up to where the kept tail starts, without tool calls, results or harness input, read from the session file by the takeover's reader (`recentConversation` in `checkpoint.ts`). The working map follows it.
- The working map is `working-map.md` in the Workbench: standing rules, one section per ongoing initiative, and reference facts. The Chief edits it as a file and commits each edit, overwriting what changed and deleting what is finished, so it holds only what stands now. Read or edit it yourself any time.
- The role, its mail, assignments, evidence journal and the map's checkpoint (the last conversation entry the map accounts for) live under `${XDG_STATE_HOME:-~/.local/state}/pi/chief-of-staff` on the machine where the Chief runs.
- The Pi holding the role labels its herdr-core terminal `dotfiles.pi_chief_of_staff=1`, which Horde reads to pin it. It removes the label when it leaves the role, goes on standby or exits, so one terminal per machine carries it.
