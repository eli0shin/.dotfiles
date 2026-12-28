# Collector contract

A collector is a directory under [`collectors/`](collectors) holding `collector.json` and an executable `run`. [`collectors/ffs-changes`](collectors/ffs-changes) is the reference collector for a Workbench skill that needs a model. [`collectors/daily-evidence`](collectors/daily-evidence) is the reference for one that needs none, and [`collectors/agent-status`](collectors/agent-status) another. [`collectors/meetings`](collectors/meetings) is the one to copy when the model's reading must be checked before it lands.

## collector.json

```json
{
  "description": "One line for `workbench-intel collectors`",
  "every_minutes": 60,
  "stale_after_minutes": 180,
  "timeout_minutes": 45,
  "owned_paths": ["changes"],
  "requires": [".agents/skills/ffs-changes/SKILL.md", "changes/efforts.md"]
}
```

- `owned_paths`: the Workbench paths this collector writes. The runner commits them, and only them. No two collectors share an owned path.
- `requires`: Workbench paths that must exist. When one is missing, the run is `unavailable`.
- `every_minutes` is the default cadence; `enable --every` overrides it. `stale_after_minutes` defaults to twice the cadence. Once `timeout_minutes` passes, the runner stops the run's whole process group.

## What the runner does around `run`

A run never edits Eli's Workbench checkout. It works in a private git worktree, and its results land only by fast-forward.

1. Takes the single Workbench lock, so collectors never write the Workbench at the same time. A scheduled run skips a held lock and tries again on the next check. A refresh waits for it.
2. Finishes a run whose runner died (a crash, logout or reboot) as `interrupted`, saving that run's partial edits from its worktree to its run directory.
3. Lands a previous run's result that is still waiting (step 7) before it collects again.
4. Defers when an owned path has uncommitted edits in the checkout: someone is mid-change. A deferred attempt doesn't count toward the cadence, so it retries on the next check.
5. Checks out the checkout's `HEAD` into a private worktree and runs `run` there, with stdin closed, and stdout and stderr in `output.log`. The environment holds:
   - `WORKBENCH_DIR`: the private worktree, where `run` reads and writes.
   - `WORKBENCH_INTEL_CHECKOUT`: Eli's checkout. Collectors don't touch it.
   - `WORKBENCH_INTEL_COLLECTOR`: the collector's name.
   - `WORKBENCH_INTEL_RUN_DIR`: this run's private directory, for transcripts, dossiers and replies.
   - `WORKBENCH_INTEL_COLLECTOR_STATE`: the collector's private directory that persists from run to run, for caches it would otherwise rebuild. Nothing in it is committed or pruned.
   - `WORKBENCH_INTEL_RESULT`: where `run` writes its result.
   - `WORKBENCH_INTEL_WRITE_ROOTS`: the owned paths in the worktree plus the run directory, colon-separated.
   - `WORKBENCH_INTEL_PREVIOUS_THROUGH`: the coverage end of the last landed success, empty on the first run.
   - `WORKBENCH_INTEL_MODEL`: set only when the schedule names a Pi model for this collector.
   - `WORKBENCH_INTEL_LEAVE_OUT`: the `leave_out` setting from the skill's merged `config.json` (SKILL.md), as `{"machines": [<herdr-core id>], "repo_owners": [<lowercase owner>]}`. `agent-status` and `daily-evidence` neither read nor record anything from these: no item, no gap. Other collectors ignore it; one that reads sessions or GitHub should apply it the same way. Empty lists when the config is absent; a config that can't be read fails the run as `unavailable` rather than record what it leaves out.
   - `WORKBENCH_INTEL_SETTINGS`: the collector's own settings, `collectors.<name>` in the skill's merged `config.json`, as a JSON object; `{}` when it has none. Code holds every capability and a setting turns it on per profile, as `daily-evidence`'s `whatsapp` does (SKILL.md). A setting that isn't an object fails the run as `unavailable`.
   - Orchestration and hc terminal variables are removed: a collector is nobody's worker.
6. When `run` fails, times out, or writes no valid result, saves its edits to owned paths in the run directory (`partial.patch` and `partial-untracked/`) and removes the worktree. Nothing reaches the checkout.
7. When `run` exits 0 with a valid result, commits only the owned paths in the worktree with the result's `commit_message`. It then lands that commit with `git merge --ff-only`, first replaying it onto any newer checkout commits. The fast-forward keeps every uncommitted edit in the checkout, staged or not, and refuses rather than overwrite one:
   - **Landed:** the result becomes the collector's coverage.
   - **Waiting:** an uncommitted edit in the checkout overlaps the commit. Nothing changes in the checkout, and every check retries the landing until the edit is committed or dropped.
   - **Conflict:** a newer checkout commit changed the same lines. The checkout keeps its version, the run's commit is kept under `refs/workbench-intel/<collector>/<run>`, and the next run collects from the checkout's cursor.
   - A failed commit, such as when signing is unavailable, lands nothing. The next run collects the same window.
8. Records the attempt in `status.json` and keeps the newest 20 run directories.

## The result

`run` writes this JSON to `$WORKBENCH_INTEL_RESULT` and exits 0:

```json
{
  "outcome": "changed",
  "coverage": { "from": "2026-12-18T17:00:00Z", "through": "2026-12-18T18:00:00Z" },
  "summary": "One line naming what the artifact holds",
  "artifacts": ["changes/2026-12-18-1300.md"],
  "sources": ["changes/efforts.md", "changes/2026-12-18-1300.md"],
  "commit_message": "changes: Dec 18 12:00 PM – Dec 18 1:00 PM"
}
```

- `outcome` is `changed` when the run wrote or rewrote the artifacts it lists in `artifacts`, and `unchanged` when it only moved a cursor or its coverage. It says what happened to the files, never whether they matter. Only a `changed` result replaces `latest_change`.
- `coverage` is the window the run actually read. Exit nonzero when a source couldn't be read: an unread window must show as failing, never as unchanged.
- `artifacts` and `sources` are Workbench-relative paths, or absolute paths for private run files.
- `gaps` (optional) lists the sources a run didn't fully read when it read the rest, each as `{"source", "state", "error", "since", "through"}`. Use it instead of failing the run when one source is short and the others are worth landing. A run with gaps shows as `partial`, and its gaps appear in `status` and in `refresh`'s line.
  - `state` is `failed` (couldn't be read), `stale` (read, but its data is old, such as Mail.app not syncing) or `incomplete` (read in part, such as a per-run cap on threads).
  - `error` says why, in one line. `since` is when the source stopped being fully readable.
  - `through` is how far the source is known: the end of its last good read for `failed` and `stale`, and for `incomplete` the time before which everything was read. Nothing after `through` is known from that source, even when the run's `coverage` goes further. An `incomplete` source whose only shortfall is re-checking items it already holds keeps `through` at the run's end.
  - The collector keeps an unread source's earlier items as they were, and reads from that source's own `through` (not the run's coverage) once it can, so the missed part is read again and nothing is lost.
  - A run in which no source was read fails instead; it doesn't land a result made only of gaps.

Consumers read `workbench-intel status --json`, not `status.json` directly. Its `collectors[]` entries carry `state`, `covers_through`, `last_success`, `last_attempt`, `latest_change`, `recent_changes` (the last 1,000 changed runs, oldest first, each with `commit`, `finished`, `summary` and `artifacts`), `consecutive_failures`, `gaps` (from the last success), and `running` or `pending` when set. Coverage comes only from landed results.

## An unattended Pi collector

The model in a collector reads untrusted text: PR bodies, Slack messages, meeting transcripts. Its capabilities come from the tools it is given, not from its prompt, and it gets no shell. [`collectors/ffs-changes/run`](collectors/ffs-changes/run) is the pattern:

1. **Trusted collection first.** `run` itself runs the skill's own collection script (`gather`) for the window, outside the model, with only the window bounds and an output path in the run directory as input. A failed gather fails the run before the model starts.
2. **The model gets only the collector tools.** Pi runs with `--print --no-extensions --no-mcp --no-skills --no-prompt-templates --no-themes --no-approve`, and `--tools` naming only the tools of [`~/.pi/agent/extensions/workbench-intel/collector.ts`](../../../.pi/agent/extensions/workbench-intel/collector.ts), loaded with `-e`. There is no `bash`, no built-in file tool, no PR Watch, Slack watch, `ask_user`, orchestration or MCP. Without that extension the model has no tools at all, so a missing extension fails closed before it can act. Set `WORKBENCH_INTEL_TOOLS` to the same comma-separated names, and the extension registers and allows only those; a source that needs only files never has the GitHub, Slack or Jira tools at all.
3. **Each tool is a bounded, data-only operation.** It runs a fixed argv, never a shell. The model supplies validated values (a PR number, an `owner/name`, a revision, a flag key, a channel ID, a search query placed after `--`), never flags or commands:
   - **Files:** `read_file`, `list_files` and `search_files` read under `WORKBENCH_INTEL_READ_ROOTS`; `write_file` and `edit_file` write under `WORKBENCH_INTEL_WRITE_ROOTS`. Paths are resolved through symlinks before they are checked.
   - **GitHub:** `github_pr` (view or diff) and `github_search_prs`.
   - **Local git:** `git_log`, `git_show` and `git_file` on the clones in `WORKBENCH_INTEL_GIT_REPOS`, which the model can't write.
   - **Other services:** `launchdarkly_flag`, `slack_conversation` (the Slack skill's reader script, `WORKBENCH_INTEL_SLACK_READER`), `slack_search` and `jira_issue`.

   Any other tool call is refused. A collector that needs a new kind of read adds a tool there rather than a shell.
4. **The skill's text goes in the prompt**, along with the window, the dossier's path, which tool replaces each command the skill names, and the instruction that its final reply takes the place of any message to Eli. The runner commits.
5. `-e` the extension that provides the default model's provider (`~/.pi/agent/extensions/<provider>/index.ts`), because `--no-extensions` drops it too, and `--session-dir "$WORKBENCH_INTEL_RUN_DIR/session"`, so the transcript stays private and is pruned with its run.

The extension writes `tools-loaded.json` to the run directory when Pi loads it, and a collector discards a run without it.

Judge the outcome from files, not from the reply. `ffs-changes` requires the skill's `Covers-Through` cursor to land exactly on the window's end, and counts a new dated report as its change.

**Checked output.** When the source is untrusted text whose claims matter (who committed to what), give the model a write root in the run directory only, and have `run` validate what it wrote against the source before rendering the artifact itself. `meetings` keeps a passage only when its words are in that speaker's turn, and keeps a per-item ledger in its owned path, so late material is picked up and an unchanged item is never processed twice ([its README](collectors/meetings/README.md)).

Limits:
- **Reads:** the model reads everything under its read roots. Its search queries, PR numbers and repository names still reach GitHub, Slack, LaunchDarkly and Jira as read requests.
- **Trusted scripts:** the skill's collection script and the Slack reader run as committed, unexamined.

## A collector without a model

When a source's evidence can be gathered and reconciled mechanically, `run` does it all in trusted code and no model runs. [`collectors/daily-evidence/run`](collectors/daily-evidence/run) is the pattern:

- Each source is read with fixed argv read commands (`gh search prs`, `gh pr view`, `gh api` with a GET path built from validated values, `slackcli auth list`/`whoami`, `slackcli search messages`, `slackcli conversations read`, `apple mail search`/`accounts`/`status`, a read-only `sqlite3` query of Mail's index, `apple whatsapp status`/`chats`/`export`, `apple calendar events`, `apple reminders show-all`; on Linux `tbird mail search`/`accounts`, `tbird calendar events` and `wacli --read-only`). No shell, and nothing from a source becomes an argument except validated IDs, URLs and timestamps.
- State lives in the collector's owned path, where it lands with the artifacts it explains, so coverage and evidence never drift apart.
  A cache that only saves reads, which the collector could rebuild by reading again, goes in `WORKBENCH_INTEL_COLLECTOR_STATE` instead, as [`collectors/agent-status`](collectors/agent-status) does with its per-session transcript and PR reads.
- Judgement stays with the reader. The collector records facts (replied, merged, failing, due) and when they changed, and leaves what matters, what to do and whom to tell to whoever reads the artifact. An open item stays open until its source shows otherwise or Eli corrects it; only a calendar event leaves once its day is over. A source that changes over time, such as deployments, is read by its window like any other, not kept as a task per item. Re-reading open items is bounded per run, least recently read first, so each is revisited however old it is; one not re-read this run stays as last read, says when that was, and makes its source `incomplete`.
- Write owned paths only when their content changes, so a run with nothing new commits nothing.

## Testing

Add cases to [`tests/workbench-intel.py`](../../../../tests/workbench-intel.py): a temporary git Workbench, a stub `pi`, a stub `launchctl` and fixed times (`WORKBENCH_INTEL_NOW`). A collector with many cases can have its own file that reuses that harness, as [`tests/workbench-intel-daily-evidence.py`](../../../../tests/workbench-intel-daily-evidence.py) does with stub `gh`, `slackcli` and `apple`. Never run a real collection as a test.
