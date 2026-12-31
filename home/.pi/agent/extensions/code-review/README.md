# pi code-review

Runs code review in an isolated in-process pi SDK session, without polluting the
main conversation context.

Two entry points:

- **`/code-review`** — slash command. Runs the review, then surfaces findings in a UI
  overlay with **Send to agent / Save to file / Ignore**. Nothing is injected into
  the conversation unless you choose *Send to agent*.
- **`run_code_review`** — tool the main agent can call to start a self-review.
  In interactive Pi it returns the persistent review session ID at once and the
  review runs in the background (see [Background reviews](#background-reviews)).
  In print, JSON, and RPC modes it waits and returns the findings, because a
  headless run can end before a background result arrives. Its `worktree`
  names the branch of the worktree holding the changes; the reviewer still
  starts in the caller's checkout and finds the worktree from the prompt, so a
  continued review keeps it from the first prompt.
- **`continue_code_review`** — tool the main agent can call with that exact ID to
  re-review changes in the same reviewer conversation. It runs the same way as
  `run_code_review` and has no slash command.

All entry points present findings to the agent through the same advisory wrapper.
They use isolated, persistent SDK sessions. Other user extensions stay disabled;
`extensions/web-tools/` is loaded for `web_search` and `web_fetch`. When the
reviewer uses a `claude-bridge` model, the local
`extensions/claude-bridge/index.ts` extension is loaded too so the
reviewer can use the same model without an installed Git or npm package. The explicit tool allowlist is `read`, `grep`, `find`, `ls`,
`bash`, `web_search`, and `web_fetch`. Review JSONL files are stored in
`~/.pi/agent/code-review-sessions/`, separate from normal Pi sessions, so they do
not affect `pi -c` or `/resume`. The subagent is instructed to use the
`code-review` skill and not modify files.

## Reviewer model

Reviews run on the `review` role's model from `~/.pi/agent/roles.json`, which
`dot merge` generates from `roles.base.json` and its profile layers:

```json
{
  "review": {
    "default": "openai-codex/gpt-6.2-astra",
    "eligible": ["claude-bridge/claude-opus-5-5", "claude-bridge/claude-fable-5-2"]
  }
}
```

`default` is a full `provider/model` ID. Without one, a review uses the
caller's model. `run_code_review` takes an optional `model`: a name from
`eligible` (or the default) without its provider, such as `gpt-6.2-astra`. To get
reviews from several models, the agent calls `run_code_review` once per model in
the same response. `continue_code_review` takes no model; it keeps the model the
review started with. `/code-review` always uses the default. Each result names
its reviewer model. The same file's `worker` role sets the model
`spawn-worker` launches orchestration workers with.

## `/code-review` usage

```text
/code-review                          # current changes, or branch/PR changes vs base
/code-review FCC-114: add retry limits # same review, with task context
```

Arguments are treated as optional task context: the ticket key or path for the
change. The context does not select review areas or establish findings. Scoped review
arguments such as `branch <ref>` and `commit <sha>` are not currently parsed.

## Background reviews

A tool-started review no longer blocks the session: an orchestrator can take new
requests and PR Watch events while reviews run. When a review finishes, its
findings (or its failure) arrive as a `code-review-result` message that starts a
turn if the agent is idle, or follows the current run if it is busy. Reviews
started in the same assistant response are a batch: a finished review waits
until every review in its batch has finished, and then the batch's results
arrive together, with one turn for all of them. The message
names the review session ID, reviewer model, and task context, so parallel
reviews stay distinguishable. It renders as a collapsed `▸ code-review-result`
(or `▸ code-review-failed`) row. In compact activity it joins the surrounding
activity group; open the group and click the title, or press `Ctrl+O`, to show
the full text.

While any review the session started is running, the footer of a terminal 39 rows or taller shows `reviewing`
in the warning color.

The session's `code-review-state` custom entry lists its active reviews: a
review is added when the tool starts it and removed when its result message
reaches the transcript.

Reviews run in the Pi process and survive `/reload` and session switches; a
review that finishes while its session is not active is delivered when that
session starts again in the same process. Escape, dequeue, and `/tree` clear
Pi's message queue, so a result queued behind a running turn can be dropped; it
is resent when that run settles, and after Escape it is added to the transcript
without starting a turn. Quitting Pi aborts running reviews. On session start
and tree navigation, the branch's state is reset to the reviews still running in
this process: a review that stopped without delivering (after a quit)
is cleared so it cannot suppress settlements, and a running review that a `/tree`
target predates is restored. A review that a restart, a lost terminal or a crash
ended stays listed until the agent hears about it: the message it gets after the
restart names the review, and starts a turn when the agent is idle
(`docs/agents/restart.md`).
There is no cancel command, and the turn's Escape does not stop a background
review. `continue_code_review` rejects a review session that is still running.

## Review continuation

`run_code_review` returns a full review session ID, and its result message repeats it. To re-review fixes, call
`continue_code_review` with that exact ID. It takes no task context: the
continued reviewer retains its prior prompt, research, tool calls, and findings,
and reads the current diff itself. The continuation prompt tells
it to retract prior findings when new evidence shows that they were false or out
of scope.

Continuation never selects the latest review and does not accept partial IDs.
It rejects IDs that are not in the dedicated review directory for the current
working directory.

While running, a widget appears above the editor. When the review finishes you get
an overlay with the markdown-rendered findings and the action choices.

## Files

- `index.ts` — command + tool registration, background delivery, and footer status
- `review-jobs.ts` — process-wide registry of running background reviews
- `state.ts` — the `code-review-state` entry and `code-review-result` message types
- `code-review-runner.ts` — creates the isolated SDK session, streams output, and reports failures
- `code-review-message.ts` — builds the review task prompt and the advisory message
- `code-review-ui.ts` — the overlay and in-progress widget
- `role-models.ts` — reads `roles.json` and resolves model names for a role
- `types.ts` — shared types

## Development

This directory uses the parent `extensions/` workspace. Run these commands there:

```bash
npm install
npm run typecheck
npm test
```
