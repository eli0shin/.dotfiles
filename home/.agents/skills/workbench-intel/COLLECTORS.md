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

1. Takes the single Workbench lock, so collectors never write the Workbench at the same time. A scheduled run skips a held lock and tries again on the next check. A refresh waits for it.
2. Finishes a run whose runner died (a crash, logout or reboot) as `interrupted`, saving that run's partial edits to its run directory.
3. Defers when an owned path already has uncommitted edits: another writer is mid-change. A deferred attempt doesn't count toward the cadence, so it retries on the next check.
4. Runs `run` with the Workbench as its working directory, stdin closed, and stdout and stderr in `output.log`. The environment holds:
   - `WORKBENCH_DIR`: the Workbench checkout.
   - `WORKBENCH_INTEL_COLLECTOR`: the collector's name.
   - `WORKBENCH_INTEL_RUN_DIR`: this run's private directory, for transcripts, dossiers and replies.
   - `WORKBENCH_INTEL_RESULT`: where `run` writes its result.
   - `WORKBENCH_INTEL_WRITE_ROOTS`: the owned paths plus the run directory, colon-separated.
   - `WORKBENCH_INTEL_PREVIOUS_THROUGH`: the coverage end of the last success, empty on the first run.
   - `WORKBENCH_INTEL_MODEL`: set only when the schedule names a Pi model for this collector.
   - Orchestration and hc terminal variables are removed: a collector is nobody's worker.
5. When `run` exits 0 with a valid result, commits the owned paths with the result's `commit_message`, leaving every other Workbench change alone. If the commit fails, the results stay in place and the next run commits them first.
6. When `run` fails, times out, or writes no valid result, saves its edits to owned paths in the run directory (`partial.patch` and `partial-untracked/`) and restores those paths to `HEAD`. If another writer committed the same paths during the run, the runner leaves them as they are and records a conflict.
7. Records the attempt in `status.json` and keeps the newest 20 run directories.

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

Consumers read `workbench-intel status --json`, not `status.json` directly. Its `collectors[]` entries carry `state`, `covers_through`, `last_success`, `last_attempt`, `latest_material`, `consecutive_failures`, and `running` or `pending_commit` when set.

## An unattended Pi collector

To run a Workbench skill, start Pi the way [`collectors/ffs-changes/run`](collectors/ffs-changes/run) does:

- `--print --no-extensions --no-mcp --no-prompt-templates --no-themes --no-approve --tools read,bash,edit,write`. There is no PR Watch, Slack watch, `ask_user`, orchestration or MCP. Load the skill with `--skill`.
- `-e ~/.pi/agent/extensions/workbench-intel/guard.ts`. It limits writes to `WORKBENCH_INTEL_WRITE_ROOTS` and temp, and blocks commits, pushes, PR/Slack/LaunchDarkly/Jira writes, hc, nested agents and desktop actions. It is a policy guard, not a sandbox: it can't see inside scripts and interpreters.
- `-e` the extension that provides the default model's provider (`~/.pi/agent/extensions/<provider>/index.ts`), because `--no-extensions` drops it too.
- `--session-dir "$WORKBENCH_INTEL_RUN_DIR/session"`, so the transcript stays private and gets pruned with its run.
- A prompt that tells the skill this run is unattended, that the runner commits, and that its final reply takes the place of any message to Eli.

Judge the outcome from files, not from the reply. `ffs-changes` requires the skill's `Covers-Through` cursor to move forward, and counts a new dated report as material.

## Testing

Add cases to [`tests/workbench-intel.py`](../../../../tests/workbench-intel.py): a temporary git Workbench, a stub `pi`, a stub `launchctl` and fixed times (`WORKBENCH_INTEL_NOW`). Never run a real collection as a test.
