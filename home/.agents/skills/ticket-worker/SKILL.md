---
name: ticket-worker
description: Implement one ticket handed off by the orchestrator and open a PR for review.
disable-model-invocation: true
metadata:
  opencode/slash: true
  opencode/autoinvoke: false
---

# Ticket Worker

Implement the handed-off ticket or task.

- A **Ticket** handoff names a tracker ticket. Follow the repository’s tracker instructions: confirm the ticket is unassigned or already assigned to the supplied worker identity, set `Assigned-To` to that identity, and move it to `in-progress`.
- A **Task** handoff has no tracker ticket. Its task text is the assignment; treat it as the ticket everywhere below.

Work only on this ticket. Follow its accepted contracts and the repository’s existing skills and conventions. Run the relevant checks and `run_code_review`.

Commit and push the changes, then open a PR against the supplied PR base using the `creating-prs` skill and `gh pr create --base <supplied-pr-base>`.

Do not merge the PR or resolve the ticket; the orchestrator owns that.

Work autonomously within the accepted ticket and repository contracts. Use `ask_orchestrator` when you need help resolving a blocker or making a decision. A failing or flaky test whose fix lies outside this ticket, such as one already broken on the PR base, goes to the orchestrator with the cause you found. In a repo the user's team owns, ask for its fix to be ticketed. In another team's repo, report it only, and change nothing there that your ticket doesn't ask for. Ask once; follow up when new evidence materially changes the request.

Nobody reads your thread. Once you have a PR, your final reply reaches the orchestrator only when it answers an orchestrator message. In every other turn, such as a CI or conflict repair, send through `ask_orchestrator` anything the orchestrator must act on: a decision you need, a review finding you declined, or work you left undone.

Do not poll the PR or its checks. PR Watch delivers failed CI, merge conflicts, and messages from the orchestrator. It does not deliver passing CI or PR feedback; the orchestrator reviews those and sends you the items to act on. Act on each notification, run the relevant checks and `run_code_review`, then commit and push the fixes.
