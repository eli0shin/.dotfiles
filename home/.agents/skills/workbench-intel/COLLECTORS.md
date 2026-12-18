# Collector contract

A collector is a directory under [`collectors/`](collectors) holding `collector.json` and an executable `run`. [`collectors/ffs-changes`](collectors/ffs-changes) is the reference collector.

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
   - `WORKBENCH_INTEL_RESULT`: where `run` writes its result.
   - `WORKBENCH_INTEL_WRITE_ROOTS`: the owned paths in the worktree plus the run directory, colon-separated.
   - `WORKBENCH_INTEL_PREVIOUS_THROUGH`: the coverage end of the last landed success, empty on the first run.
   - `WORKBENCH_INTEL_MODEL`: set only when the schedule names a Pi model for this collector.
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
  "outcome": "material",
  "coverage": { "from": "2026-12-18T17:00:00Z", "through": "2026-12-18T18:00:00Z" },
  "summary": "One line naming what the artifact holds",
  "artifacts": ["changes/2026-12-18-1300.md"],
  "sources": ["changes/efforts.md", "changes/2026-12-18-1300.md"],
  "commit_message": "changes: Dec 18 12:00 PM – Dec 18 1:00 PM"
}
```

- `outcome` is `material` when the run produced something worth reading, and `quiet` otherwise. Only a `material` result replaces `latest_material`.
- `coverage` is the window the run actually read. Exit nonzero when a source couldn't be read: an unread window must show as failing, never as quiet.
- `artifacts` and `sources` are Workbench-relative paths, or absolute paths for private run files.

Consumers read `workbench-intel status --json`, not `status.json` directly. Its `collectors[]` entries carry `state`, `covers_through`, `last_success`, `last_attempt`, `latest_material`, `consecutive_failures`, and `running` or `pending` when set. Coverage comes only from landed results.

## An unattended Pi collector

The model in a collector reads untrusted text: PR bodies, Slack messages, meeting transcripts. Its capabilities come from the command line and the guard, not from its prompt. To run a Workbench skill, start Pi the way [`collectors/ffs-changes/run`](collectors/ffs-changes/run) does:

- `--print --no-extensions --no-mcp --no-skills --no-prompt-templates --no-themes --no-approve --tools read,bash,edit,write`, then `--skill` for each skill the scan follows. There is no PR Watch, Slack watch, `ask_user`, orchestration, MCP or other skill.
- `-e ~/.pi/agent/extensions/workbench-intel/guard.ts`. Its bash rules:
  - **Allowlisted programs:** only these run, each in its read forms: git history and `fetch` from a named remote; `gh` reads and GET `gh api`; the read subcommands of `slackcli`, `ldcli` and `acli`; and text tools (`rg`, `fd`, `jq`, `sed` without `e`/`w`, …). No interpreter, network client, dynamic program name, or shell reading a script the model was handed runs.
  - **Trusted scripts:** scripts under `WORKBENCH_INTEL_TRUSTED_COMMANDS`, the collector's committed skill scripts, run unexamined. Only their `--out` paths are checked, and a script inside a write root is never trusted.
  - **Writes:** only under `WORKBENCH_INTEL_WRITE_ROOTS` and temp, through write, edit, redirects or file commands.
  - **Repositories:** git and gh never run in a directory the model can write, where planted repository config could run commands. Environment assignments that change how programs run (`PATH`, `GIT_*`, proxies) are refused.
- `-e` the extension that provides the default model's provider (`~/.pi/agent/extensions/<provider>/index.ts`), because `--no-extensions` drops it too.
- `--session-dir "$WORKBENCH_INTEL_RUN_DIR/session"`, so the transcript stays private and gets pruned with its run.
- A prompt that tells the skill this run is unattended, that the runner commits, and that its final reply takes the place of any message to Eli.

The guard writes `guard-loaded.json` to the run directory when Pi loads it. A collector fails the run when the file is missing, so nothing from an unguarded run lands.

Judge the outcome from files, not from the reply. `ffs-changes` requires the skill's `Covers-Through` cursor to move forward, and counts a new dated report as material.

Limits: the model can read any file the account can, and the trusted scripts and read commands still send queries to GitHub, Slack, LaunchDarkly and Jira.

## Testing

Add cases to [`tests/workbench-intel.py`](../../../../tests/workbench-intel.py): a temporary git Workbench, a stub `pi`, a stub `launchctl` and fixed times (`WORKBENCH_INTEL_NOW`). Never run a real collection as a test.
