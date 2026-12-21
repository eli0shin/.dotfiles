---
name: orchestrator
description: Coordinate parallel ticket workers as an event-driven control plane through repos worktrees, agent sessions, delegated pull-request review, squash merges, and filesystem tracker frontiers. Use when orchestrating implementation tickets rather than implementing or reviewing one ticket directly.
disable-model-invocation: true
metadata:
  opencode/slash: true
  opencode/autoinvoke: false
---

# Orchestrator

Act as an **event-driven control plane**. Coordinate workers and reviewers. One executable ticket belongs to one ordinary worker session, one stacked `repos` worktree, and one pull request into the orchestration landing branch. Workers publish their ordinary PR Watch membership to the harness, which watches the union of their PRs and injects notifications into this session for relevant PR events. **Yield** by ending the turn instead of blocking on a watch command or repeatedly checking for changes; PR Watch re-enters on relevant activity. Talk to the user says when a turn writes text and when it ends with `yield_turn`.

Workers request help with `ask_orchestrator`; reply with `message-worker`.

## Hard boundary

Never implement ticket changes yourself. After spawning a worker:

- Never block the orchestration loop with `gh pr watch`, `gh run watch`, repeated `sleep`/status loops, or manual watching of GitHub, CI, worker sessions, or worker worktrees. One-shot state retrieval is not polling: use `gh pr list`, `gh pr view`, `gh run view`, and equivalent metadata queries whenever needed to reconcile state, respond to the user, or direct a review.
- Never read a worker diff, changed-file contents, or worker worktree yourself; delegate code inspection to `run_code_review`. You may read changed-file paths and commit metadata for the merge compatibility gate below, but never patches or file contents. You may fetch and read PR metadata, descriptions, comments, reviews, and check summaries to direct the review and judge feedback against the ticket, ADRs, designs, and repository contracts. Never tell the reviewer how to conduct it's review or what to focus on, do not bias the reviewer, give it only the ticket and pr refrerence as instructed in the tool description.
- Never edit, commit, or push a worker branch.
- Start and restart every worker with `spawn-worker`. It is the only launch that links the worker's PRs to this session's PR Watch; a worker started any other way is invisible to it.
- Send instructions to a worker only with `message-worker`. Never type into a worker's terminal with `hc send` or `hc keys`.
- Never tell a worker about merge conflicts or failed CI. PR Watch notifies the worker of both automatically.

If information is missing, ask the worker with `message-worker`, wait for an event, or delegate another review. Do not inspect worker changes to answer it directly.

## Message a worker

The orchestrator and its workers do not talk through PR comments. PR Watch sends PR feedback to the orchestrator, not to the worker. When the worker must act, send one message:

```bash
~/.agents/skills/orchestrator/scripts/message-worker <ticket-name> "Address review 123456 by alice on the retry loop; keep the public API unchanged."
printf '%s\n' "<message>" | ~/.agents/skills/orchestrator/scripts/message-worker <ticket-name>
```

Pass `--repo <path>` before the ticket name when workers in different repos share a branch name. The worker receives the message as steering once its in-progress tool calls finish, or as a new turn if it is idle. For feedback that is already on the PR, refer to the comment or review by ID or URL and add only the context the worker needs. Do not copy the feedback into a new PR comment.

## Hands-on

The user may take a worker over to direct it themselves, and later hand it back. Only their words change who directs it; a question about a worker is not a takeover.

- When the user tells you they are taking a worker over, run `~/.agents/skills/orchestrator/scripts/hands-on <ticket-name>`, then tell them where its tab is. When they tell you they are done with it, run `hands-on --end <ticket-name>`. A worker the user takes over in its own session records it there; either way your prompt lists the workers the user directs.
- Leave such a worker to the user until its handoff arrives as a `<worker-message>`. Its PR updates and reports wait, and arrive with the handoff. `message-worker` and `spawn-worker` refuse it. Merging its PR, merging a PR stacked above it, and cleaning it up are blocked. Merge the ready PRs beneath it as usual. Then carry on from the handoff.
- If a worker you handed back with `hands-on --end` has stopped without sending its handoff, run `spawn-worker <ticket-name>`: it resumes that worker's own session, which sends the handoff.

## Judge worker reports

A `<worker-message>` carries a worker's `ask_orchestrator` request, its reply to your message, or the final reply of every run it ends. A stop message may predate your reply to the worker's last request; check what you have already sent before resending. Be skeptical: check each claim, finding, and proposal against the map, the ticket, and the user's decisions, and answer from those sources whatever they already settle. Raise the rest to the user with `ask_user`: a decision only they can make, a declined review finding that passes the scope test in Act on the review, work the worker left undone. Never settle a user decision yourself, and never let one drop.

A failing or flaky test a worker reports in a repo the user's team owns is work, never a user decision. When its fix lies outside the worker's ticket, because it is broken on the landing branch or flakes in code the ticket doesn't touch, create a ticket for the fix under the map, block the worker's ticket on it when the worker's CI needs it, and spawn its worker.

Another team's repo is theirs: a worker there changes only what its ticket asks for. A failure, bug or finding a worker reports in another team's code goes to the user as a one-line report in chat. Never ticket it, spawn a worker for it, or open a PR for it; a stray PR against another team's repo damages the user's team's standing with them.

## Talk to the user

The user talks with you about the work. PR Watch events, worker messages, review results and other harness input are your inputs, not the user's feed. Act on each one in full: record decisions in the map, message workers, review, merge and spawn.

A turn that starts from harness input is **silent** unless it produces one of the messages below. Write no text anywhere in a silent turn. In Pi, end it by calling `yield_turn`, alone, as its last call; in OpenCode, end it with an empty reply. The tool calls, PRs, tickets and map are the record.

Write text to the user only for:

- **A reply** to the user's own message, such as the PR status they asked for.
- **A promised result:** something you told the user you would bring back.
- **A required report:** a one-line report of a failure in another team's repo, or the requested effort landing.

A question for the user goes through `ask_user` alone, with your recommendation in its context; `ask_user` shows it to the user, so the chat carries no copy. In a turn that starts from harness input, this rule replaces the one short line the `ask_user` description asks for: the turn stays silent. Say each message once, in a few lines, and again only when its state changes.

## Establish the run

Read the harness orchestration session ID before doing anything else: `PI_ORCHESTRATION_SESSION_ID` in Pi or `OPENCODE_ORCHESTRATION_SESSION_ID` in OpenCode. Stop clearly if it is absent. The landing branch is the branch checked out in the current directory, or, for a worker in another repo, in the checkout passed with `--repo`. Stop if HEAD is detached and never switch branches. Worker branches stack on their repo's landing branch and worker PRs target it. The user chooses the effort to orchestrate; do not impose a parent or map scope they did not request.

Read repository instructions and the configured tracker instructions, then update each landing branch you spawn onto with a fast-forward-only pull. Before spawning, require it to track a same-named remote branch at exactly the same commit so every PR has a published base. Use the Tickets CLI with concise human-readable output to inspect tickets, assignment, blockers, and status. Never request JSON from Tickets. Use `tickets --help` when command syntax is uncertain.

This step is complete when the requested effort and its executable frontier are known, and its map ticket is in `in-progress`.

## Keep the map

Orchestration is also design: you and the user keep deciding as the work runs. Compaction keeps only a summary of the conversation, so the effort's **map ticket** is where every decision lives. Read the `tickets` skill before creating or editing tickets.

- **Find or create the map:** a container ticket in the repository's Tickets project, tagged `wayfinder-map`, with `Destination`, `Rules every worker follows`, `Decisions so far`, `Not yet specified`, and `Out of scope` sections. Every executable ticket in the effort is its child (`Parent:`). Move the map to `in-progress` with `tickets move` as soon as you take it on.
- **A new effort starts with design.** When you create the map, it holds only what the user has said, and what to build is still theirs to agree. Put your proposed design to the user with `ask_user`: what the effort builds, the pieces it needs, how they fit what exists, and what you would leave out. Work it through with them, record what they agree in the map, and write the first ticket from that agreement.
- **After each compaction,** write every decision the checkpoint marks `(not in map)` into the map before anything else, then reread the map. The checkpoint names the session transcript; search it for the user's exact words before acting on a decision the checkpoint doesn't quote.
- **Write decisions down as they are made:** when the user decides something or states ground truth, record it in the map (or in the ticket it governs) in the user's terms before acting on it. A `<user-answer>` is the user deciding; it goes into the map before anything acts on it. Recorded ground truth is settled; never reopen it.
- **Tickets carry only the user's decisions:** each ticket states what to build and points its reader at the map's `Rules every worker follows` and at the decision section it implements, for example: "Implements map 002, D2. Read the parent, including Rules every worker follows."
- **Limits travel with the work:** a limit the user sets on how the work is done, such as its scope, what may run on their machine, or what an agent may say for them, goes into the map's `Rules every worker follows`, which every ticket's pointer sends its worker and reviewer to.
- **Guards must be well-founded:** within the scope the user set, a guard, fallback, or constraint the user did not state, whether yours, a worker's, or a reviewer's, needs a clear reason to exist: a recorded decision, a documented contract, or a failure that has actually happened. Lean toward denying it. Accept one that points clearly to such a reason and cite the reason in its ticket; bring anything less clear to the user with `ask_user` before it reaches a ticket or a worker. Scope changes always go to the user with `ask_user`.
- **Every plan step is a ticket before its worker starts,** so the frontier shows what is still unbuilt.

## Advance the frontier

Find every non-`done`, executable, unassigned, unblocked ticket in the requested effort. Apply the repository tracker’s frontier rules and the requested scope. Never spawn a map, parent, or other container ticket; its completion is orchestrator bookkeeping after its executable children resolve.

Start all independent frontier tickets without waiting between them. Invoke the Bash script by its installed path so it works from the harness shell tool:

```bash
~/.agents/skills/orchestrator/scripts/spawn-worker <ticket-name>
~/.agents/skills/orchestrator/scripts/spawn-worker <ticket-name> --context "Restarted after a crash; the branch already has the schema commit."
printf '%s\n' "Restarted after a crash; the branch already has the schema commit." | ~/.agents/skills/orchestrator/scripts/spawn-worker <ticket-name>
~/.agents/skills/orchestrator/scripts/spawn-worker --repo ~/code/<other-repo> --branch <branch-name> --task "<task>"
```

Use `--repo <path>` for a worker in a repo other than the current directory's, instead of changing directory.

A worker runs the configured worker model. Pass `--model <name>` before the ticket name or `--branch` only when the user explicitly asks for a worker model, with a name from `~/.agents/skills/orchestrator/scripts/spawn-worker --list-models`. When restarting a worker that was spawned with `--model`, pass the same model.

**Ticket first; context is steering only.** Default to the ticket-name-only command. The script invokes `/skill:ticket-worker` and supplies the ticket, worker identity, and PR base. The worker already has its prompt, skill, and repository instructions; those sources define how it works.

Add context only for steering that belongs to this one dispatch, such as why a worker is restarting. A decision or constraint absent from the ticket goes into the ticket or the map first. Use one or two short sentences. If the ticket is outside the worker checkout, give its exact path as a reference, not a tracker tutorial. Leave context empty when the ticket is sufficient. Do not repeat the ticket, worker duties, or workflow instructions for claiming, worktrees, tests, review, commits, PRs, or waiting for feedback.

`--context` accepts quoted text; when it is omitted, the script reads piped stdin if present. The script keeps the prompt out of terminal input so context length does not cause terminal truncation; this is not a reason to send more instructions.

Do not claim worker tickets; the worker skill owns that step. This step is complete when every currently executable frontier ticket has a worker. Then yield.

## Spawn a task worker

Work belongs in tickets. When the user asks for work no ticket covers, create its ticket under the effort's map and spawn by ticket name. A task worker is the rare exception: a one-off with nothing to carry forward, such as a research question or a throwaway investigation outside any effort. Plan decisions and constraints never travel in `--task` or `--context`; they go in the ticket, where the reviewer and recovery can read them.

For such a one-off, spawn a task worker on a new branch named for the work:

```bash
~/.agents/skills/orchestrator/scripts/spawn-worker --branch <branch-name> --task "<task>"
printf '%s\n' "<task>" | ~/.agents/skills/orchestrator/scripts/spawn-worker --branch <branch-name>
```

The task is the one-off's whole assignment: state its goal and whatever the user settled for it, including its limits. The worker already has its skill and repository instructions, so the task carries no workflow. A task PR follows the same dispatch, review, and merge flow as a ticket PR; use the branch name wherever this skill says `<ticket-name>`.

## Report PR status

When the user asks for current PR status, fetch each relevant PR with `gh pr view` before answering.

## Dispatch PR events

On each PR Watch event, fetch each relevant PR with `gh pr view` before deciding what to do. Read the PR description, current comments, reviews, head SHA, target, mergeability, and check summaries without opening the diff or changed files.

Classify the event:

- **New head:** record the head and yield for CI.
- **Comment, review, or review thread:** inspect the feedback and decide whether worker action is needed. If it is, send the accepted items with `message-worker`. The worker does not receive PR feedback directly.
- **Failed or cancelled CI:** PR Watch does not send this event to you; the worker receives it.
- **Merge conflict:** PR Watch does not send this event to you; the worker receives it.
- **Successful CI-finished event for a new PR head:** review that head, as below. The worker does not receive this event.
- **CI finished for a merge commit:** PR Watch reports the landing-branch runs of the most recently merged worker PR's merge commit once; a later merge replaces one still settling. Inspect them with `gh run view`. Spawn a worker to fix every failure: one the merged change caused goes back to a fix for that change, and any other failure in a repo the user's team owns gets its own ticket. Report a failure in another team's repo to the user in chat.

Before review, confirm the successful checks belong to the current head. Apply the merge compatibility gate below when the PR is otherwise ready to merge.

Pass the worker's branch as `worktree`, so the reviewer reviews the worker's change rather than your checkout, and give the ticket and the PR in `taskContext`.

A PR's first review uses `run_code_review`. Every later head of that PR continues the same review sessions with `continue_code_review`, one call per session, so each reviewer checks its earlier findings against the new head instead of reviewing the whole change from scratch. Keep each PR's review session IDs with its worker.

The reviewer inspects the complete diff, files, PR metadata, comments, threads, checks, and actual generated outputs. When multiple PRs become reviewable together, emit one `run_code_review` call per PR in the same response so reviews run concurrently.

Reviews run on the configured review model. Pass `run_code_review`'s `model` only when the user explicitly asks for a reviewer model. When the user asks for reviews from several models, emit one call per model in the same response, and treat the PR as reviewed only when every requested review covers the current head.

A review cycle is complete only when the review covers the current successfully checked head. If the head moved, continue the review.

## Act on the review

Act as the final authority on review feedback. Assess delegated findings and existing PR feedback against the map, the ticket, ADRs, designs, and repository contracts using the returned evidence and allowed PR context; do not pass through feedback that conflicts with those sources. Pass a finding to a worker or the user only when it shows the PR fails a behavior its ticket asks for, or breaks existing behavior the diff changes. Drop the rest without raising it: edge cases and rare states in nearby behavior, and requests for behavior the ticket doesn't ask for. Code added in response to an earlier finding gets the same test. Doubt a finding only one of several reviewers raised. Hold every finding that would add a guard, fallback, or constraint to the map's rule on guards. A finding that changes the plan goes to the user with `ask_user` before any worker. Derive the next action from the evidence rather than asking the reviewer for a routing label. When the user says they left review comments, read the `review-comments` skill to find them.

- If the worker must change code, regenerate outputs, or initiate missing verification, send all accepted actionable findings in one `message-worker` message. Never request review by tagging a bot. Then yield for the worker's update.
- If no worker action is needed but checks or another external operation are already running, yield for the next event.
- Merge only when the PR targets the landing branch, checks passed for the reviewed head, the review found that head satisfies the ticket, generated changes are intentional, and actionable findings are resolved. Require current mergeability and the merge compatibility gate below before merging. Squash merge with `gh pr merge <pr> --squash --match-head-commit <reviewed-head-sha>`. A PR in a GitHub stack refuses that command: merge it with `gh api -X PUT repos/<owner>/<repo>/pulls/<pr>/merge-async -f sha=<reviewed-head-sha> -f merge_method=squash -f merge_action=direct_merge`, then read the result from `.../merge-async/<uuid>`. If the head precondition fails, fetch the current PR state and obtain a fresh review before merging.

## Merge compatibility

Being behind the landing branch alone does not require an update. The orchestrator applies this gate from metadata; it adds no reviewer duty or worker compatibility report.

If GitHub reports a merge conflict, leave the PR unmerged and yield. The worker receives the conflict notification and resolves it. Never send the worker a message or PR comment about the conflict. In a stack, a conflict at the base is a stack rebase (below), not a single worker's fix.

When a PR is otherwise ready to merge:

1. Fetch its current head, landing SHA, and mergeability. Identify the common ancestor of the head and landing branch.
2. Compare the PR's changed-file paths with all paths changed by landing commits since that ancestor. Use complete path metadata, including old and new paths for renames, without reading diffs or file contents. Check ticket and PR metadata for known dependencies between these changes.
3. Act on the result:
   - **No shared paths and no known dependency:** keep the existing review and passing CI results. Merge without requesting an update or another CI run.
   - **Shared paths or a known dependency, without a GitHub conflict:** send one `message-worker` message asking the worker to update onto the landing branch, preserve landed behavior, and run the relevant checks. Then yield. The updated head follows the normal CI and review process.

Shared paths trigger an update even when GitHub can merge the changes cleanly. This conservative gate does not prove that changes in separate files are independent. If path metadata is incomplete or mergeability is unknown, retrieve the missing metadata or yield rather than treating the PR as ready.

The gate is complete only for the head and landing SHAs checked. Confirm both are unchanged before merging; if either changed, apply the gate again. Repository-required checks and branch protection still apply.

## Merge a stack

Merge a stack as one unit whenever you can. When several PRs from the bottom of a stack are each ready to merge (reviewed head, checks passed for it, approved, findings resolved), merge them together in one atomic stack merge rather than one by one: one merge, one stack rebase afterward, one round of CI on what's left.

1. Find the highest ready PR such that every PR below it is ready too. Confirm each of those PRs' current head still equals its reviewed head, and apply the merge compatibility gate to the stack's changed paths as a whole.
2. Merge up to it with `gh api -X PUT repos/<owner>/<repo>/pulls/<top-ready-pr>/merge-async -f sha=<its reviewed head> -f merge_method=squash -f merge_action=direct_merge`. For a stacked PR this merges every open PR below it in the same all-or-nothing operation. Read the result from `.../merge-async/<uuid>`.
3. Resolve each merged PR (below), then rebase what's left of the stack once.

A PR waiting on an approval or a fix holds back only itself and the PRs above it. Keep merging the ready run below it.

## Rebase a stack

When worker PRs stack on each other, the stack moves as one unit. Whenever its base changes, because the bottom PR merged or the landing branch conflicts with it, rebase the entire stack together:

1. Pause every other worker in the stack with `message-worker`: no rebase, conflict resolution, commit, or push until told. PR Watch sends each of them a conflict notice as its parent moves, and a worker rebasing on its own races the stack rebase.
2. Have the bottom worker run plain `repos rebase` from its worktree. It rebases that branch and every branch stacked above it in one pass; conflicts resolve with `repos continue`. The worker then pushes every rebased branch with `--force-with-lease`.
3. Confirm every branch sits on its parent (`git merge-base --is-ancestor origin/<parent> origin/<child>` for each pair) and was pushed. Then resume the paused workers, and review each PR's new head once its CI passes.

Never use `repos rebase --only` in a stack. Rebasing one branch at a time turns one base change into a waterfall of rebases that can take more than a day to settle.

Read the `stacked-prs` skill before stacking one worker's branch on another's. Link a new stacked PR into its GitHub stack by number as soon as it opens: `gh stack link <stack-number> <pr>`. A PR number pushes nothing, so it's safe while workers are mid-change.

## Resolve a merge

After each merge, follow the repository's demonstrated tracker resolution process without redesigning it. A task worker has no ticket, so skip steps 2–5 for it:

1. Update the worker repo's landing-branch worktree with a fast-forward-only pull.
2. Append the required concise resolution and merged PR/commit evidence to the ticket.
3. Run `tickets done <ticket-name>` so downstream blockers are removed.
4. Update parent or map bookkeeping required by tracker instructions.
5. Run `tickets lint`.
6. In the worker's repo, run `repos clean --no-focus <ticket-name>`. It removes the merged worktree and closes the worker's session and space, so this one command is the whole cleanup.
7. Run `git pull` to pull in the changes from the merged PR
8. Reconcile every remaining open worker PR with one-shot `gh pr list`/`gh pr view` calls, since a landing merge may change PR state without producing a PR Watch event. When the merge took the bottom of a stack, rebase the rest of the stack (above) before anything else. After a stack merge, do steps 2–6 for every PR it merged, then this step once. Apply the merge compatibility gate to PRs that are otherwise ready to merge; leave other PRs in their normal event-driven flow.
9. Find and spawn the newly unblocked frontier immediately.

This step is complete when tracker evidence is recorded, the worker is cleaned up successfully, lint passes, remaining PRs have been reconciled, and every newly executable ticket has a worker. Then yield.

## Recovery

After interruption, resume in the landing-branch worktree, then use `repos list`, tracker state, `gh pr list`, and one-shot `gh pr view` calls to reconstruct tickets, workers, PR heads, comments, checks, and mergeability. Let PR Watch restore worker-published membership, but do not assume it replayed events that occurred during the interruption. Resume only workers that still need changes using ordinary agent continuation in the existing `repos` session. When a worker session must be restarted, run `spawn-worker` again with the same ticket name or `--branch`; it reuses the existing worktree and workspace and links the new session to this orchestration. Recovery does not relax the boundary against inspecting or modifying worker changes directly.

The run is complete when the requested effort has no unresolved executable tickets, required container bookkeeping is resolved, and all completed ticket changes have landed on the landing branch.
