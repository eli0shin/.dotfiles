# Chief of Staff mail

Two-way native Pi messages between the Workbench Chief of Staff and the existing sessions it links (map 002, ticket 009). Code: `home/.pi/agent/extensions/chief-of-staff/` (`mail.ts` store, `courier.ts` transport, `mail-extension.ts` Pi tools and delivery, `mail-cli.ts` for `pi-mail`). Tests: `node --test test/chief-mail.test.ts` in `home/.pi/agent/extensions`, with isolated state roots per simulated machine, a fake transport and a fake `hc`.

## Relationships

- **Discovery is universal, management is selective.** `list_sessions` shows every live session from `pi-roster` (docs/agents/pi-roster.md). Only a session the Chief linked has mail.
- A link names a session by its **session key** (`<machine core id>/<Pi session id>`), never by terminal, tab or title. The Chief's tools accept a roster `id`, a session key or ID, a terminal address, or an orchestrator's orchestration ID. Each resolves to exactly one session key, or the call fails with the candidates. Copies of one session (a resumed orchestrator and its standby, which advertise the same label) are one recipient. Different sessions behind one reference are never chosen between by order.
- Linkable: orchestrators and ordinary sessions. A worker is reached through its orchestrator. Neither the Chief nor a session with an unreadable role can be linked.
- Each link has a `linkId`. Relinking after an unlink makes a new one; messages sent under an earlier one are still accepted from that session.

## Who reads mail

- **The Chief's side** belongs to the role, not a Pi session: `<chief root>/mail/chief/` (`state.json` holds links, queues and machine reachability; `messages/<id>.json` holds every message). Only the process holding the Chief role (`chiefRole(sessionId) === "held"`) moves or reads it, so a replacement Chief receives what arrived while none ran.
- **A session's side** is `<chief root>/mail/sessions/<session id>/` on that session's machine. One live Pi process reads it: the holder of `holder.json` (claimed with `claimRoleFile`), and only where PR Watch has resolved the session and holds it (`prWatchHolds(sessionId) === true`). An orchestrator's standby copy therefore never consumes its mail, and a resumed copy waits until the holder exits.

## Transport

Only the Chief's holder moves mail. Every five seconds it runs one `exchange()` per machine with linked sessions. On its own machine that call runs in process. On another machine it goes through `hc exec --on <name> -i sh -c 'exec "$HOME/.local/bin/pi-mail" exchange'`, with `<name>` looked up by machine ID in `hc machine ls --json` each time. Remote machines are asked every 30 seconds, and sooner after a link, unlink or message for them. Each round writes link states, delivers queued messages, reads delivery receipts, collects and acknowledges the sessions' outboxes, and reports deliveries back to senders. Every step is keyed by message ID, so a round that fails or loses its answer is repeated without loss or duplication. An unreachable machine is recorded with the time it became unreachable, and its mail stays queued in order. The hc path is tested against a fake `hc` that runs the real `pi-mail`; no real remote machine was configured.

## Message states

| Status | Meaning |
|---|---|
| `queued` | Written by its sender, not yet on the recipient's machine (Chief → session), or not yet in the Chief's conversation (session → Chief). |
| `on-its-machine` | Chief → session only: in the session's inbox, waiting for its Pi to read it. |
| `delivered` | Its marker (`<!-- chief-mail:<id> -->`) is in the recipient's transcript branch and the session file exists on disk. The recipient records this, and the sender hears of it on the next round. It does not mean the recipient acted on it. |
| `answered` | It asked for a reply and a later message names it in `replyTo`. |
| `cancelled` | Its link ended before it reached the session's machine (that machine says so on the next exchange), or its link ended (unlinked, or replaced by a relink) and the session's own Pi reported that its transcript never had it. |

When a link ends, the Chief cancels nothing by itself: an exchange can put a message in the session's inbox and lose its answer, so only that machine knows what reached it. On the next exchange a message still queued is cancelled if its inbox lacks it. A message in the session's inbox is settled by the session's Pi: it records `delivered/<id>.json` when its transcript on disk has the message, and `closed/<id>.json` when the transcript doesn't. A steer still on its way waits until it lands or is dropped. The Chief keeps asking that machine until each one is settled. Until then `session_mail` shows it on its machine, waiting for the session to say whether it read it. A delivered message is never later called cancelled.

Delivery is a custom message (`customType: "chief-mail"`). It steers a running turn (`deliverAs: "steer"`) or starts a turn when idle, and waits while Pi compacts. A steer still missing from the transcript when the run settles is sent again: the same ID twice is preferred over a lost message. Mail is never typed into an editor or sent in the user's role.

## Envelope

`{ version: 1, id, linkId, from: "chief-of-staff" | "session", text, quotes: [{ text, source }], replyTo?, expectsReply, createdAt, assignment?, report?, director? }`. `assignment` names the assignment a message is about, and `report` (`settled`, `failed`, `paused`, `stopped`, from a session only) marks one its Pi wrote without the model (docs/agents/chief-delegation.md). `director` (from a session only, with `assignment`) says the user took that assignment over there (`user`) or handed it back there (`chief-of-staff`, and the text is the handoff; docs/agents/hands-on.md). IDs are `<20-digit ns timestamp>-<32 hex>` and sort in write order per sender. The sender's identity is where the message was filed (machine and session directory), checked against the link. A message ID that already belongs to another message is dropped. `quotes` are the user's decisions as the sender reports them, with the source. Delivery renders them apart from the sender's own text, and the orchestrator checkpoint keeps them attributed. A reply (`replyTo`) answers a message that reached the replier's conversation: recorded delivered, or already in its transcript in the turn it arrived. A reply to a cancelled message, or one not yet read, is refused, and only such reached requests are listed as owed a reply after compaction. Loop guards: replying to a message that asked for no reply is refused, and the Chief's identical message to the same session is not queued again while the first copy is still on its way (a retry). Once that copy is delivered, the same words are a new message, so a repeated request such as "what changed?" is never swallowed.

## Interfaces for later tickets

- **010 (delegation and return path):** built; see docs/agents/chief-delegation.md. Each link carries its session's open assignments (`PeerLink.assignments`, written on the session's machine as `assignments.json`), and an assignment's state stays separate from these message states.
- **011 (hands-on by voice):** built per assignment, not per link; see docs/agents/hands-on.md. The assignment's `direction` travels in the briefs. A session's change comes back in the envelope's `director` field.
- **012 (agent status):** `pi-mail history` prints the Chief's mail as JSON with statuses; `state.json`'s `machines` carries unreachable machines and since when.
- After compaction, each side gets one hidden message (`chief-mail-open`, no turn) listing its links and open threads: IDs, senders, first lines and quoted decisions.

## Not in 009

No PR or worker-stream linkage, subscription to every session, or terminal typing. Starting sessions and the automatic reports of sessions that own assignments came with 010; a linked session without an assignment still writes only when its model calls `message_chief_of_staff`.
