# pi-roster: the live Pi roster

`pi-roster` (`home/.local/bin/pi-roster`, on `PATH` after `dot stow`) prints every live Pi session herdr-core can see as one JSON document: this machine and each machine added with `hc machine add`. It covers orchestrators, their workers and independent sessions. The Chief (map 002, tickets 009 and 012) and the scheduled agent-status artifact read it. It only reads, and it contacts no session.

Tests: `python3 tests/pi-roster.py`, which uses a fake `hc connect` and synthetic fixtures.

## Calling it

```sh
pi-roster                 # JSON on stdout, exit 0
pi-roster --timeout 5     # seconds to wait for each hc reply (default 10)
```

- It exits 1, with `pi-roster: <reason>` on stderr, only when this machine's core fails to answer, or `hc` is missing. Unreachable machines and unreadable layouts are reported in the output, and it still exits 0.
- From Pi or Node, `execFile("pi-roster", [], { timeout: 30000 })` and parse stdout. From a scheduled job, run it the same way. Scheduled jobs run outside an hc terminal, so the roster reads hc only when a core's socket exists (`${XDG_STATE_HOME:-~/.local/state}/herdr-core/default/default.sock`, or on Linux `$XDG_RUNTIME_DIR/herdr-core/default.sock`). Without a core, it returns a `not_running` machine and no sessions, because asking hc would start a core.
- Cost: one `hc connect` making `server.status`, one `terminal.list` and one `doc.get herdr-app` per connected machine. It reads no transcript, session file or PR, and makes no per-terminal call, so it is cheap enough for every refresh tick.

## Output (version 1)

```jsonc
{
  "version": 1,
  "generated_ms": 1797000000000,
  "complete": false,          // true only when every machine was connected and its layout read
  "machines": [
    { "name": null, "id": "<core id>", "host": "<hostname>", "local": true, "state": "connected",
      "why": null, "since_ms": null, "sessions_known": true, "layout": "read" },
    { "name": "vps", "id": "<core id>", "host": "…", "local": false, "state": "unreachable",
      "why": "…", "since_ms": 1797000000000, "sessions_known": false, "layout": null }
  ],
  "sessions": [ /* one per live Pi terminal, below */ ],
  "orchestrations": { "<orchestration id>": { "orchestrator": "<session id field>" | null, "candidates": ["…"], "workers": ["…"] } },
  "unconfirmed": [ { "id", "terminal", "machine", "session_file", "hands_on", "reason" } ]
}
```

A session:

| Field | Meaning |
|---|---|
| `id` | `<machine core id>/<terminal address on that machine>`. Unique per row. It stays the same while the terminal lives and across `hc keep` recovery, and through machine renames. It is the key for a live session. |
| `session` | `{ key, id, file }`. `id` is Pi's session UUID, parsed from the session file name. `key` (`<machine core id>/<session UUID>`) recognizes the same conversation across terminals and resumes. All three are `null` when the session is unknown. |
| `machine` | `{ name, id, local }`. `name` is this core's name for it (`null` here). Use `id` for identity. |
| `terminal` | The hc address from this core (`t3`, `vps/t3`), for `hc get` and `hc read`. |
| `this` | The roster's own terminal. |
| `role` | `orchestrator`, `worker` or `independent`. A role string it does not know (a future Chief role) passes through unchanged. `unknown` means the `dotfiles.pi_pr_watch` label is unreadable. |
| `orchestration`, `orchestrator`, `workers`, `ticket` | Affiliation from the label. A worker's `orchestrator` is the orchestrator's `id`, on any reachable machine. It is `null` when none is live, or when several terminals claim the orchestration (below). An orchestrator lists its live workers' ids. |
| `status` | `{ state, message, unseen, since_ms, turn }`. `state` is Pi's own report: `idle`, `working`, `done`, `blocked` or `error`. `message` is Pi's word with it: the session name while working or done, a dialog title when blocked, an error's first line, or `Compacting context`. `unseen` is a done turn nobody has viewed on any client (`herdr.seen`); a seen done turn is no news. |
| `title` | Pi's session name, known only while working or done (else `null`). Display only. |
| `cwd` | Current folder, else launch folder. |
| `place` | `{ workspace, tab }`, Horde's names for display, or `null` when the terminal is in no tab or its machine's layout was unreadable. |
| `route` | `{ terminal, space_id, tab_id, pane_id }`, the way back to the right tab. |
| `prs`, `sha`, `paused`, `questions` | From the label: watched PRs (`owner/repo#N`), a SHA watch, paused delivery, and open `ask_user` questions (`{ id, question, asked_ms, store }`). |
| `hands_on` | `{ since_ms, from, orchestration, assignments }` while the user directs work there in place of its agent (docs/agents/hands-on.md): since when, the agent the user took it from and it goes back to (`orchestrator` or `chief-of-staff`), the worker's orchestration, or the Chief's assignment IDs. `null` otherwise. From the `dotfiles.pi_hands_on` label. |
| `warnings` | Why a field is missing or doubtful (sentences, listed below). |

## Rules for consumers

- **Identity.** Key sessions by `id` or `session.key`. Tab titles, workspace names and `title` are display text: they change, repeat across machines, and are renamed by `auto-session-name`.
- **Absence.** A machine with `sessions_known: false` (`connecting`, `needs_login`, `unreachable`) has unknown sessions, not zero sessions. When `complete` is false, a session missing from this roster may still be running. Keep the last known state and mark it stale instead of concluding it ended.
- **Stale labels.** Pi's labels outlive it: `hc-pi-resume.fish` never clears `dotfiles.pi_session`. A terminal with Pi labels but no Pi status lands in `unconfirmed`, not `sessions`. Treat those as not running. An `unconfirmed` row with `hands_on` is evidence of a handoff the user may have forgotten, not of a live session.
- **Warnings** a consumer may see:
  - `session unknown: …`: the Pi started before `hc-session-label` loaded. Role and status still hold; `/reload` in it fixes this.
  - `unreadable dotfiles.pi_pr_watch label`: the role is `unknown`.
  - `unreadable dotfiles.pi_hands_on label`: `hands_on` is `null`.
  - `<role> label without an orchestration`
  - `its orchestrator is not running on any reachable machine`
  - `several terminals label this orchestration as orchestrator; one is on standby` (on each candidate), and `several terminals label its orchestration as orchestrator; one is on standby` (on its workers). A resumed copy of an orchestrator publishes the same label as the holder, and the label does not say which one holds the role. The roster links neither: `orchestrator` is `null`, the candidates have no `workers`, and `orchestrations[…].candidates` lists both.
  - `the same session also runs in <ids>`: a resumed copy. pr-watch keeps the copy on standby.
  - `not shown in a Horde tab`: a background `hc run` Pi, for example.
  - `its machine's Horde layout could not be read`
- **Routes back.** Eli reaches a session through Horde. `horde do terminal.peek --terminal <route.terminal>` shows it without moving focus, and `horde do agent.focus --terminal <route.terminal>` focuses its pane. Offer these to Eli; the roster does neither. Both are verified only for local addresses. A remote address (`vps/t3`) is the address hc uses, but the roster's tests do not cover Horde accepting it.
- **Contact.** Contacting a session belongs to the caller and its own contract: 009's mail for linked sessions, `message-worker` for an orchestrator's workers, and agent-status `ACTIONS.md` when Eli names a session. The roster is discovery only.

## For later tickets

- **009 (mail):** use `id` or `session.key` with `machine.id` to name a peer, and `terminal` to reach it through hc. Check `sessions_known` before declaring a peer disconnected.
- **012 (agent-status artifact):** the workbench-intel `agent-status` collector ([README](../../home/.agents/skills/workbench-intel/collectors/agent-status/README.md)) reads the roster on every run, and a session's transcript and PRs only when its `status` or `turn` changed. It carries `complete` and each machine's `state` into the artifact.
- The `agent-status` skill's live gather still reads only this machine through its own script.
