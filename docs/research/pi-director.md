# Chief of Staff for Pi in Horde

Investigated 2026-12-18. Research and proposal only. No sessions were messaged, promoted, paused or reconfigured.

**One continuing conversation in Workbench.** It's where Eli starts the day, thinks through implementation details, changes direction and hands off work. The daily update is something the Chief of Staff does, not a separate conversation Eli has to start. It can hear from agents while talking to Eli. The default response to an agent is no visible text.

## Why another conversation would help

A read-only snapshot of the local Horde layout had 22 Pi sessions: 7 orchestrators, 10 workers and 5 ordinary sessions including this one. That's 12 places to have a top-level conversation. Only 4 of the 7 orchestrators advertised a single Jira key. In one busy orchestrator, **11 deliveries** landed between 22:11:16 and 22:24:13 UTC: four `worker-message`, six `pr-watch-notification` and one `code-review-result`. Those are transcript entries, not necessarily separate turns or individual events. One sample, not a fleet-wide rate.

Source: [`layout_agents()`](../../home/.agents/skills/agent-status/scripts/agent-status) against `hc-layout get` and `hc ls`, then `hc get` for [role labels](../../home/.pi/agent/extensions/pr-watch.ts#L689) and [Pi session paths](../../home/.pi/agent/extensions/hc-session-label.ts). Counted `custom_message` types and `details.label` in the local JSONL tail. No transcript contents or identifiers reproduced here.

Two different problems show up. A **quiet conversation** needs control over what an agent says when an event starts a turn. **Recognizing related work** needs enough context to know what each effort owns, including when its title is stale. A quieter sidebar solves neither. Forwarding summaries of every turn would recreate the first problem at the new level.

## Who is doing what

| Precedent | What to borrow, and where it differs |
| --- | --- |
| [Ryan Vogel, Dec 3](https://x.com/ryanvogel/status/2128290510133444669) ([thread text including his clarification](https://www.nitter.gq/ryanvogel/status/2128290510133444669)) | The closest match in daily use. His main session has access to the others but “only gets notified when a response is needed.” He explicitly leaves agent returns and reminders with the orchestrator. This is a personal workflow description, not evidence of a packaged OpenCode feature. [OpenCode's documented subagents](https://opencode.ai/docs/agents/) report back on idle and subsequent rounds. |
| [Lauren Tan / Poteto with Matt Pocock](https://www.youtube.com/watch?v=MN9dGgmLyso) and [Grok Bot demo with Roshan Sadanani](https://www.youtube.com/watch?v=A63sedG-p5Q) | Tan describes the outer loop of fresh context and the inner loop of agents executing a snapshot of intent. The demo explicitly calls the coordinator a chief of staff and shows it messaging other agents. The job is keeping intent current, not just dispatching tasks. |
| [Flotilla](https://github.com/jim80net/flotilla) | Closest structural match. One chief-of-staff agent routes to domain desks, can tag already-running agents, and distinguishes starting a real turn from merely sending text. Keep the delivery evidence; don't mirror all traffic into the conversation. |
| [Cursor Projects](https://cursor.com/blog/projects) and [multiplayer](https://cursor.com/blog/projects-multiplayer) | A non-coding coordinator, shared context files and coordinators spotting overlaps and negotiating order. Copy the shared decision references. Cursor also offers PR, Slack and scheduled subscriptions to the coordinator; leave those with the orchestrators. |
| [Gas Town](https://github.com/gastownhall/gastown) and [its agent instructions](https://github.com/gastownhall/gastown/blob/main/AGENTS.md) | The Mayor coordinates across projects. Persistent mail and an immediate nudge are distinct operations. The most important design choice here: **delivering a message and taking someone's attention are separate actions**. |
| [OpenClaw session tools](https://docs.openclaw.ai/concepts/session-tool) | Inventory, inspect history, contact an existing session, or create an independent visible session instead of a supervised child. Borrow the distinction between a relationship and a parent process. |
| [Plannotator Inbox](https://docs.plannotator.ai/open-source/inbox) | An alternative to another agent for collecting questions. Answers return to the originating Pi session when idle. It does not by itself decide which two efforts need the same context. Horde already has most of the question path. |

These are documented behaviors and author reports, not a hands-on comparison or claims about reliability.

## What the daily updates reveal

The first follow-up to the Dec 18 update contained nearly the whole job in one message: check for existing work before starting a new session, correct a domain assumption, launch independent work, steer an existing session, prepare a request but stop before submitting it, and drop an unwanted follow-up. Later Eli explicitly authorized submission and asked for the resulting URL. On Dec 15 he corrected the sequence of an effort: no stories until after the spike, and the prerequisite for the spike wasn't ready. That's a decision the next briefing and the people doing the work both need, not just an edit to a report.

Sources: local Workbench Pi sessions starting 2026-12-18 16:05 and 2026-12-15 16:27 UTC, first follow-ups and subsequent instructions; local `~/code/workbench/AGENTS.md` and `.agents/skills/daily-update/SKILL.md` (especially “Keep it current”). The skill already calls for reconciling the report after discussion, and for ending irrelevant PR notification turns silently.

### One conversation, several kinds of work

- **Discuss.** Read code, specs, maps, previous decisions and relevant session excerpts directly. Ask the orchestrator for evidence or send out a focused investigation. Be capable of disagreeing about implementation. Delegating execution doesn't mean delegating understanding. An idea under discussion is not authorization to build.
- **Brief.** The morning report is one view of an all-day briefing. Run scans outside the Chief's conversation. Keep responsibility for the synthesis, discussion and corrections here. Don't restate yesterday's unchanged items in every conversation.
- **Remember.** Workbench already holds personal commitments, reports, people and working notes. Project maps already hold product decisions. Use those plus the live session directory; don't maintain another set of effort cards. A small binding from a session to its map and a cursor for new decisions is enough to try. On resume restore the active design question, outstanding promises, pending handoffs and source links, not a recap of every session.
- **Route.** Look for the existing owner and adjacent efforts. Relay a decision with its source and scope, not a dump of the conversation. If two efforts overlap, ask for the missing fact or propose an owner instead of starting a third. An ordinary session is a valid destination. For a bounded errand, start a standalone with a clear stopping condition and requested result. If Eli says “prepare, don't submit,” the handoff must preserve that limit until Eli changes it.
- **Hand off a project.** The Chief of Staff drafts the project ticket or [wayfinder map](../../home/.agents/skills/orchestrator/SKILL.md#keep-the-map) with Eli: destination, rules, decisions, open design questions and exclusions. Hand the map to an existing or new orchestrator when authorized. The orchestrator owns executable child tickets, workers, verification, reviews and keeping the active map current. Send later decisions to that owner for recording instead of having two agents silently rewrite the map. Workbench action items are personal commitments, not duplicate project tickets.

### A one-off still owes a result

Launching a task and taking responsibility for its return are one operation. Keep two kinds of ordinary Pi session: one Eli started that owes the Chief nothing by default, and one with an outstanding assignment from the Chief. This is a relationship, not a permanent third worker role. The second gets worker-style reporting for that assignment, without a map, PR membership, worktree or intermediate orchestrator. A session can be reused for another assignment later.

For “fill in the IT form and let me review it,” record **what was promised, who owes it, where to go, and what must not happen** before dispatch. The Chief should say “The IT form is filled out, not submitted. Review the approver field in the browser. Want me to bring it forward?” Not “the agent finished.” Point to the actual artifact when possible; focus the Pi session only if that's where Eli needs to act. [Horde already supports focusing a chosen terminal](../../home/.agents/skills/agent-status/ACTIONS.md). Don't steal focus. If Eli takes over directly, suspend automated direction for this assignment and reconcile before nudging again.

- Let the assignee report a result, need for input or hands-on handoff mid-run. Also capture the final reply automatically on settlement, as [workers do](../../home/.pi/agent/extensions/pr-watch.ts#L3839). Don't rely on remembering to send a message. Deduplicate explicit and automatic reports. A stopped turn is evidence to check, not proof of completion.
- Track **assignment state separately from message delivery**. “Ready for review” stays outstanding even after the Chief read it. Clear it only on resolution, cancellation or an explicit transfer. If a session stops without a usable result, reconcile it rather than making Eli discover it. A closed tab is not success. Don't resend a potentially irreversible action on restart.
- Route reports to a durable Workbench address, not the launching Pi or its terminal. A new Chief must inherit outstanding work and receive reports that arrived in the gap. Installed `hc --skill` documents parent-lifetime defaults and blocked/error/exit notices; use an independent lifetime and don't depend on parent notices for recovery. Check outstanding assignments against live session state on takeover. A result arriving while the Chief is away should still be there even if the assignee has since closed.

### The conversation rule

**Incoming information can change the answer without becoming the subject of the answer.** Don't gate all mail on idleness or require a focus mode. The harness chooses which sources reach the Chief of Staff; the model judges whether the new information matters to Eli right now.

| While Eli and the Chief are debating an implementation… | Expected behavior |
| --- | --- |
| An orchestrator confirms it received a map | No visible reply. |
| An unrelated effort sends a useful answer | Retain it or route it to the right owner silently. No appended “also” paragraph. |
| A worker's investigation disproves the premise of the design, relayed by the orchestrator | Change the recommendation and explain why as part of the design discussion. |
| An answer in the questions popup contradicts a plan in another effort | Check scope and freshness. If it really conflicts, bring the specific tradeoff to Eli, not the entire exchange. |
| The requested ticket URL arrives | Deliver the promised result concisely. No account of how it was obtained. |
| Eli takes a prototype worker hands-on | Direct discussion wins. Don't compete with him for direction, repeat its progress, or treat an exploratory result as approval. If needed, mark just that worker as under Eli's direction until handed back. |

No raw PR, CI, review or worker settlement feeds at the top. Explicit messages from orchestrators and standalones may start turns. An inbound-only turn may use tools and finish silently. Silence must also mean no noisy empty turn, unread badge or attention alert in Horde; verify this rather than assume it. Apply the same no-narration default to orchestrators for routine event handling, without suppressing required escalations. [The current orchestrator instructions](../../home/.agents/skills/orchestrator/SKILL.md) repeatedly say to yield, which doesn't specify what to say.

### Decisions outlive the popup

The popup is a view of open questions, not the complete decision history. Keep one answer path. The Chief of Staff should be able to inspect open, answered and withdrawn questions across relevant sessions, including the original wording, response or withdrawal reason, source and time where available.

- [`pi-questions list`](../../home/.pi/agent/extensions/questions/cli.ts#L49) returns only open questions. `get` can retrieve a known question in any state. The [question record](../../home/.pi/agent/extensions/questions/store.ts#L14) stores state and withdrawal reason, but not answer text.
- [Answer ingestion](../../home/.pi/agent/extensions/pr-watch.ts#L1752) marks the question answered and queues the answer text. [Acknowledgment cleanup](../../home/.pi/agent/extensions/pr-watch.ts#L1593) deletes the answer file. After delivery, the originating Pi transcript contains the [user-answer message](../../home/.pi/agent/extensions/pr-watch.ts#L3006).
- Proposed: never delete questions or their actual answer files. Keep the original wording and context, status changes, answer, withdrawal reason and timestamps. Add a history view with open, answered and withdrawn questions equally discoverable, keyed by machine, store and question ID. Keep the popup's actionable view open-only. For older answers, consult the originating transcript when identifiable; don't guess from a reused `q1`. Check the map for later changes. A withdrawal isn't a decision.
- Separate retention from delivery: [today's inbox enumerates answer files](../../home/.pi/agent/extensions/questions/store.ts#L202). Simply removing cleanup would eventually replay old answers. Track pending delivery separately and acknowledge it durably; an answer is history whether or not the original session has seen it. Preserve both events if withdrawal races an answer.
- For decisions made directly in chat, consult the map and relevant conversation. Check unseen final replies during catch-up for questions a model failed to raise. Don't turn every speculative discussion into a decision or re-ask a settled question.

### One Chief of Staff, replaceable Pi sessions

Continuity means Eli can keep a session for weeks **or** replace it without a final handoff. Use the same working memory after compaction, planned replacement and an unexpected exit. Pi already retains recent messages on ordinary compaction; only a replacement needs to recover them from another session. One active holder of the Workbench role at a time, modeled on [Pi's orchestration ownership](../../home/.pi/agent/extensions/README.md). Keep existing assignments addressed to the role across takeovers.

| State | What survives outside the transcript |
| --- | --- |
| Conversation in progress | One current, structured Workbench map. Edit individual items in place. No sequence of narrative snapshots and no wholesale regeneration from the last few turns. |
| Commitments and decisions | Workbench action items, project maps, question history and source links. Record a new constraint when given, before acting on it. Do not copy every project's history into the note. |
| Outstanding work | Harness-owned assignments, recipients, handoffs, pending reports and acknowledgments. Persist these as actions happen; don't ask the model to reconstruct them from prose. |
| Recent conversation | A pointer to the last Chief's Pi session and active branch. On takeover automatically recover a bounded stretch of actual dialogue to restore conversational flow. The transcript isn't the task database. |

**Ongoing is the main section of working memory, not a single current topic.** Group by initiative, not tab. One initiative can have an orchestrator, several independent sessions, and an unfinished design discussion. Some have no live session. Some one-offs don't belong to a project. Join the live inventory to the working map instead of copying terminal status by hand. Keep unmatched sessions discoverable. Switching topics changes what we're discussing, not what's ongoing.

Example shape (illustrative, not live state):

| Ongoing | Who's involved | Where to pick up | Source |
| --- | --- | --- | --- |
| Chief of Staff | Eli + design session | Debating what a meeting commitment authorizes. Rejected an append-only memory log. | Design notes |
| Gateway cutover | Rollout orchestrator + independent investigation | Verify the overlap window before changing the date. | Project map + meeting excerpt |
| IT request | Managed one-off, currently with Eli | Form ready; do not submit. | Assignment + browser tab |

Keep a short list of outstanding decisions, rejected alternatives with reasons, promises and next steps **per thread**. A single “last discussing” pointer is useful for resumption, not the limit of memory. The raw tail helps with the most recent discussion; the map and source links let Eli return to one that fell out of the tail.

Keep only live items here. Replace a superseded item, retain unrelated unresolved items, and move settled project detail to its authoritative map. Preserve reasons and exact wording when they matter. Update on decisions, corrections and changes of subject; before compaction is a backstop. Mark the session and last entry the map accounts for. Don't depend on a clean shutdown.

**On takeover:**

1. Claim the role and identify the previous holder from a durable record, not the latest tab or most recently modified Workbench transcript. Preserve the predecessor until recovery succeeds, even if the replacement itself crashes.
2. Load the working map and the previous Chief's recent dialogue on its active branch. Start with roughly 20k tokens of complete exchanges, favoring Eli's words and visible assistant replies. Skip tool calls, tool output, thinking and automated notifications. Retain speaker labels and entry references. Supply as historical context, not fresh instructions. Never replay past requests as new work.
3. Check for corrections since the map's last covered entry, including newer popup answers and direct handoffs. If a gap extends beyond the recovered dialogue, inspect the relevant gap before assuming the map is current. A new explicit correction supersedes an older item; speculation does not. Reconcile live assignments separately.
4. Continue the discussion, without a startup status dump. Missing transcript? Recover from the map and durable work records, and flag only material uncertainty. If the previous session is huge, use a bounded tail or rolling dialogue index rather than parsing the whole file on startup.

The starting budget mirrors [`keepRecentTokens: 20000`](../../home/.pi/agent/settings.base.json#L20). That's an approximate target across Pi's projected history, not a guarantee of 20k tokens of dialogue. Installed Pi 1.10.0 `docs/compaction.md` describes the cut point; [the orchestrator hook](../../home/.pi/agent/extensions/orchestrator.ts#L165) preserves Pi's chosen boundary. Filtered dialogue on takeover is a proposal, not Pi's existing behavior.

Borrow the [existing orchestrator checkpoint's](../../home/.pi/agent/extensions/orchestrator.ts) emphasis on verbatim decisions, rejected alternatives and promises. [Anthropic's long-running agent experiments](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents) use progress artifacts checked against reality at fresh starts. [Letta's memory blocks](https://docs.letta.com/guides/core-concepts/memory/memory-blocks/) illustrate bounded always-visible context; [OpenClaw](https://docs.openclaw.ai/concepts/compaction) adds a memory write before compaction. Use the latter as a backstop, not the first opportunity to remember something.

### Where to put the mechanics

1. **Horde / herdr-core:** one opt-in Chief of Staff in Workbench. Discover existing top-level sessions via the labels above. Link by machine and Pi session identity, not tab name. Allow direct sessions and ordinary promotion as today. The Chief can start independent sessions; closing it must not stop them. Don't make orchestrators workers: [Pi disallows worker promotion](../../home/.pi/agent/extensions/pr-watch.ts#L3982).
2. **Pi:** native two-way messages with a sender, source, request ID and durable delivery acknowledgment. Reuse the [inbox pattern](../../home/.pi/agent/extensions/pr-watch.ts#L1593), not worker membership. Distinguish a peer's inference from Eli's words through [compaction](../../home/.pi/agent/extensions/orchestrator.ts). Keep queued, delivered and answered distinct. Don't use terminal paste as the transport (`hc send --help`). Disable [automatic PR/SHA enrollment](../../home/.pi/agent/extensions/README.md) at the source for this role, including during daily-update research.
3. **Model and instructions:** prioritize conversation quality, technical reasoning, recall of corrections, judgment about when to speak, and fidelity to delegated scope. Test those separately from whether messages arrive. Installed Pi 1.10.0 `@earendil-works/pi-coding-agent/docs/extensions.md` distinguishes custom messages, user input and `agent_settled`; model silence and the terminal's attention state need checking independently.

## Autonomy: what can advance without Eli?

Two separate judgments: **how certain is the intent, and what are the consequences of the next action?** High confidence that something needs doing doesn't grant permission for every way of doing it. Delegate the scope and prohibitions with the task. A child cannot acquire authority its caller didn't have.

| Signal | Do without waiting | Limit |
| --- | --- | --- |
| Build failed | Find the owner, inspect logs, compare changes, investigate the cause. If already managed, route findings to the owner. | No load or stress testing on Eli's machine without explicit approval, even for read-only diagnosis. No duplicate investigation or unbounded fan-out. |
| Eli clearly committed to exploring an idea | Verify the words and speaker, check for existing work, start bounded research, draft a design or make a cheap isolated prototype. | Don't turn a tentative idea into a roadmap commitment, PR or rollout. If scope is uncertain, prepare the common ground and bring back the actual fork. |
| An orchestrator asks something a meeting settled | Check the transcript, scope and later corrections. Send the relevant evidence and source to the owner so it can resolve the question. | Don't submit the Chief's inference as an answer from Eli. Preserve direct popup answers and ask Eli only about a genuine conflict or missing decision. |
| Work already authorized | Advance within the existing map and its normal execution rules. | Scope expansions, new commitments and actions outside those rules need judgment or confirmation. |
| Slack thread reaches a resolution | Update the dependency and unblock authorized internal work. | Watching does not authorize speaking as Eli, even to say thanks. Draft if useful; send only with specific authority. |

Keep outward communication and expensive operations out of unattended jobs' capabilities where feasible. Don't rely on a prompt alone. Apply the same limits to downstream agents and other ways of performing the action. No blanket veto on local working artifacts: a private draft may change a file but be less consequential than a supposedly read-only operation that monopolizes the machine.

## All-day context without a running commentary

**Universal awareness, selective management.** Discover orchestrators, workers and ordinary sessions through Horde. Only explicitly managed sessions send automatic reports to the Chief. Background readers produce timestamped artifacts; their tool calls, scans and routine completions stay out of the Chief's conversation. A material change can trigger a targeted check without requiring a visible reply.

- **Agents:** refresh a cheap live roster from Horde. Run deeper [agent-status](../../home/.agents/skills/agent-status/SKILL.md) classification separately on a schedule or when stale. Save current state, outstanding handoffs and source references. Don't schedule the interactive report or its actions verbatim.
- **Meetings:** notice when new [MacParakeet results](../../home/.agents/skills/search-meetings/SKILL.md) are ready. A recording may precede its transcript. Use summaries to find relevant discussions, verify commitments and decisions against the speaker's exact words, and relate each to ongoing work. Recheck unresolved questions against new evidence. Share only the relevant fact with its owner, not the entire meeting.
- **FFS changes:** the existing local `~/code/workbench/.agents/skills/ffs-changes/SKILL.md` already maintains `changes/efforts.md`, a coverage cursor and dated reports only on material changes. Run it out of thread, initially on its suggested hourly cadence. Give the Chief access to the artifacts, not a report after every scan. This describes FFS broadly, not just Eli's own work.
- **Daily update and Slack:** reuse the evidence and corrections in `~/code/workbench/.agents/skills/daily-update/SKILL.md`. A morning briefing is a requested synthesis; during the day refresh the underlying evidence, not the whole report in chat. Recheck aging requests for a reply, a resolution elsewhere, or a real consequence before mentioning them. No duplicate Slack alerts, scolding, or repeated reminders for unchanged items. State the specific consequence and offer useful work, not an order to respond.

Keep a coverage time and source links per feed. A failed refresh means stale, not “nothing happened.” Deduplicate by underlying effort and commitment before dispatch. Existing Workbench skills assume they can commit and leave a clean tree; isolate or serialize writes rather than running several independent writers against that checkout. An artifact becoming available, acting on it and interrupting Eli are three separate decisions.

**Related practice.** [OpenClaw Automations](https://docs.openclaw.ai/automation/cron-jobs) separate scheduled execution from delivery, including no delivery. [Cursor Automations](https://cursor.com/blog/automations) run scheduled and event-driven work in separate environments; [their tool settings](https://cursor.com/docs/cloud-agent/automations) distinguish Slack triggers and the ability to post. [Flotilla's XO instructions](https://github.com/jim80net/flotilla/blob/main/docs/xo-doctrine.md) distinguish operator requests from routine wakes; its [operating principles](https://github.com/jim80net/flotilla/blob/main/docs/OPERATING-PRINCIPLES.md) favor advancing authorized reversible work. That's guidance, not proof of enforcement. Eli's extra constraints are local resource impact and speaking in his name.

## Hands-on, by voice

Proposed first version: no detach on every direct message, no automatic reattachment on a timer, no slash command required. Either side can recognize “hold on, let's work through this together” and record that Eli is directing this assignment. Keep the link and evidence; suspend competing direction, progress forwarding and premature cleanup for that assignment. Other work continues. “Report back to the Chief” or “go ahead, I'm hands-off” resumes normal reporting with one handoff containing changed decisions and remaining work. A quick question changes nothing. If forgotten, show the unresolved handoff in the next relevant briefing; time passing isn't permission to resume.

## What to test before broadening autonomy

- Compare models and prompts on actual mixed requests. Check whether quiet turns are quiet in Horde, not just empty text.
- Replay a meeting that clears a blocker, a speculative remark, an already-owned task, a Slack approval and a flaky test. Verify useful preparation without duplicated work, unauthorized speech or machine-intensive tests.
- Switch between three topics, take one hands-on and resume another after session replacement. Verify the Chief can resume the older argument and won't seize control of the hands-on assignment.
- Calibrate which changes merit a background wake, which deserve a visible interruption, and how far a verified new commitment can progress before a fresh go-ahead. Start with private preparation unless existing authority covers execution.

## First experiment

Replay the mixed daily-update follow-up and an extended design discussion with interleaved messages, without live side effects. Compare candidate models and prompts on the same cases. Did they reuse the right session, preserve “don't submit,” distinguish an idea from a decision, let unrelated news pass silently, and **change the design when contrary evidence arrived**? Repeat after compaction with a popup answer, a withdrawal and a later direct correction. A model that always stays quiet fails too.

The decisive test: interrupt the Chief mid-design after dispatching an errand with a “do not submit” constraint. Have the form become ready while no Chief is running. Start a fresh Pi in Workbench with the previous Chief's recent dialogue available. Include a correction in the final turn that hasn't yet made it into the map. Verify the replacement catches it, knows why one design was rejected, knows what is still undecided and surfaces the review once. Repeat without the old transcript: recorded decisions and obligations must survive even if the last conversational nuance cannot be recovered. It must neither resubmit the task nor lose the pending review. Repeat after the Chief has seen the result but before Eli has acted.

Then try one Workbench session with two existing orchestrators and one standalone. Test an actual map handoff, a delegated errand and a direct hands-on detour. Keep ordinary sessions working unchanged. No new tracker, mandatory hierarchy or second Chief of Staff.
