#!/usr/bin/env python3
"""Run with python3 tests/workbench-intel.py (synthetic Workbench, stub pi and launchctl)."""

import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from datetime import datetime, timezone

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "home/.agents/skills/workbench-intel/scripts/workbench-intel"
REAL_COLLECTORS = ROOT / "home/.agents/skills/workbench-intel/collectors"
EXTENSION = ROOT / "home/.pi/agent/extensions/workbench-intel/collector.ts"

LAUNCHCTL = """#!/bin/sh
printf '%s\\n' "$*" >> "$LAUNCHCTL_CALLS"
case "$1" in print) [ -e "$LAUNCHCTL_LOADED" ] ;; bootstrap) touch "$LAUNCHCTL_LOADED" ;; bootout) rm -f "$LAUNCHCTL_LOADED" ;; esac
"""

# A synthetic collector: writes notes/ per STUB_<NAME> (quiet, material, fail, hang, dirty-fail).
SYNTHETIC_RUN = """#!/bin/sh
name=$WORKBENCH_INTEL_COLLECTOR
mode=$(printenv "STUB_$(echo "$name" | tr a-z- A-Z_)")
mode=${mode:-quiet}
echo "$name $mode" >> "$RUN_LOG"
out=$WORKBENCH_DIR/$name
mkdir -p "$out"
main=$WORKBENCH_INTEL_CHECKOUT
commit_main() { git -C "$main" add -A && git -C "$main" commit -qm "$1"; }
case "$mode" in
  edit-same) echo "Eli's edit" > "$main/$name/cursor" ;;
  commit-other) echo "Eli's note" >> "$main/people.md"; commit_main "people: note" ;;
  commit-same) echo "Eli's cursor" > "$main/$name/cursor"; commit_main "$name: by hand" ;;
esac
case "$mode" in
  fail) echo "partial" > "$out/partial.md"; echo "source unreachable" >&2; exit 4 ;;
  hang) echo "partial" > "$out/partial.md"; sleep 30 ;;
  noresult) exit 0 ;;
esac
echo "$WORKBENCH_INTEL_NOW" > "$out/cursor"
artifacts='[]'
case "$mode" in edit-same|commit-other|commit-same) mode=quiet ;; esac
if [ "$mode" = material ]; then
  echo "# Report" > "$out/report.md"
  artifacts="[\\"$name/report.md\\"]"
fi
cat > "$WORKBENCH_INTEL_RESULT" <<EOF
{"outcome": "$mode", "coverage": {"from": "${WORKBENCH_INTEL_PREVIOUS_THROUGH:-start}", "through": "$WORKBENCH_INTEL_NOW"},
 "summary": "$name $mode", "artifacts": $artifacts, "commit_message": "$name: through $WORKBENCH_INTEL_NOW"}
EOF
"""

# Stands in for `pi --print` running the ffs-changes skill, per STUB_PI.
STUB_PI = """#!/usr/bin/env python3
import json, os, sys, pathlib
keys = ("WORKBENCH_INTEL_READ_ROOTS", "WORKBENCH_INTEL_WRITE_ROOTS", "WORKBENCH_INTEL_GIT_REPOS", "WORKBENCH_INTEL_SLACK_READER",
        "WORKBENCH_INTEL_GITHUB_REPO")
pathlib.Path(os.environ["PI_ARGS"]).write_text(json.dumps(
    {"argv": sys.argv[1:], "cwd": os.getcwd(), "env": {k: os.environ.get(k) for k in keys},
     "gathered": pathlib.Path(os.environ["WORKBENCH_INTEL_RUN_DIR"], "dossier.md").is_file()}))
mode = os.environ.get("STUB_PI", "quiet")
if mode != "notools":  # the real collector extension records this when Pi loads it
    pathlib.Path(os.environ["WORKBENCH_INTEL_RUN_DIR"], "tools-loaded.json").write_text("{}")
efforts = pathlib.Path("changes/efforts.md")
if mode == "crash":
    print("provider error", file=sys.stderr); sys.exit(1)
if mode == "unreachable":
    print("GitHub: gh auth expired"); sys.exit(0)
if mode == "wrong-cursor":
    os.environ["STUB_THROUGH"] = "2026-12-18T17:30:00Z"
through = os.environ["STUB_THROUGH"]
text = efforts.read_text()
efforts.write_text(text.replace(text.splitlines()[1], "Covers-Through: " + through))
if mode == "material":
    pathlib.Path("changes/2026-12-18-1300.md").write_text(
        "---\\nCovers-From: x\\nCovers-Through: y\\n---\\n\\n# FFS changes, Dec 18 12:00 PM – 1:00 PM\\n\\n"
        "- **Synthetic effort starts.** Alex, Dec 18. First PR (#1).\\n- **New page.** Sam, Dec 18. Added (#2).\\n")
    print("# FFS changes, Dec 18 12:00 PM – 1:00 PM")
else:
    print("Nothing material, Dec 18 12:00 PM – 1:00 PM.")
"""

# The skill's gather script: records its arguments and writes the dossier, or fails.
STUB_GATHER = """#!/bin/sh
printf '%s\\n' "$*" > "$GATHER_ARGS"
[ "$STUB_GATHER" = fail ] && { echo "gh: HTTP 401" >&2; exit 1; }
while [ $# -gt 0 ]; do [ "$1" = --out ] && out=$2; shift; done
echo "# Dossier" > "$out"
"""

EFFORTS = "---\nCovers-Through: 2026-12-18T17:00:00Z\n---\n\n# Efforts\n\n## Synthetic effort\n"


def write(path, text, mode=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    if mode:
        path.chmod(mode)
    return path


class Harness(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="workbench-intel-test-"))
        self.home = self.tmp / "home"
        self.workbench = self.tmp / "workbench"
        self.state = self.tmp / "state"
        self.collectors = self.tmp / "collectors"
        self.agents = self.tmp / "LaunchAgents"
        self.bin = self.tmp / "bin"
        self.env = {
            "PATH": f"{self.bin}:{os.environ['PATH']}",
            "HOME": str(self.home),
            "GIT_CONFIG_GLOBAL": str(write(self.tmp / "gitconfig", "[user]\n\tname = Test\n\temail = test@example.com\n")),
            "GIT_CONFIG_NOSYSTEM": "1",
            "WORKBENCH_DIR": str(self.workbench),
            "WORKBENCH_INTEL_STATE_DIR": str(self.state),
            "WORKBENCH_INTEL_COLLECTORS_DIR": str(self.collectors),
            "WORKBENCH_INTEL_LAUNCH_AGENTS_DIR": str(self.agents),
            "WORKBENCH_INTEL_LAUNCHCTL": str(write(self.bin / "launchctl", LAUNCHCTL, 0o755)),
            "WORKBENCH_INTEL_PROGRAM": "/opt/workbench-intel",
            "WORKBENCH_INTEL_LOCK_WAIT_SECONDS": "0",
            "LAUNCHCTL_CALLS": str(self.tmp / "launchctl.log"),
            "LAUNCHCTL_LOADED": str(self.tmp / "launchctl.loaded"),
            "RUN_LOG": str(self.tmp / "runs.log"),
            "WORKBENCH_INTEL_NOW": "2026-12-18T18:00:00Z",
        }
        self.workbench.mkdir()
        self.git("init", "-q", "-b", "main")
        write(self.workbench / "people.md", "# People\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "init")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def git(self, *args):
        return subprocess.run(["git", "-C", str(self.workbench), *args], env={**os.environ, **self.env},
                              capture_output=True, text=True, check=True).stdout

    def cli(self, *args, **env):
        return subprocess.run([sys.executable, str(CLI), *args], env={**self.env, **env}, capture_output=True, text=True)

    def collector(self, name, **spec):
        spec = {"description": f"{name} test", "every_minutes": 60, "timeout_minutes": 5, "owned_paths": [name], **spec}
        write(self.collectors / name / "collector.json", json.dumps(spec))
        write(self.collectors / name / "run", SYNTHETIC_RUN, 0o755)

    def status(self, name):
        data = json.loads(self.cli("status", name, "--json").stdout)
        return data["collectors"][0]

    def runs(self):
        log = Path(self.env["RUN_LOG"])
        return log.read_text().splitlines() if log.exists() else []

    def subjects(self):
        return self.git("log", "--format=%s").splitlines()


class ScheduleTests(Harness):
    def test_nothing_runs_until_a_collector_is_enabled(self):
        self.collector("alpha")
        result = self.cli("tick")
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))
        self.assertEqual(self.runs(), [])
        self.assertFalse(self.agents.exists())
        self.assertFalse(self.status("alpha")["scheduled"])

    def test_enable_installs_one_launch_agent_and_stop_removes_it(self):
        self.collector("alpha")
        self.collector("beta", every_minutes=15)
        self.assertEqual(self.cli("enable", "alpha").stdout, "alpha: scheduled every 60m\n")
        self.assertEqual(self.cli("enable", "beta", "--every", "30").stdout, "beta: scheduled every 30m\n")
        plist = plistlib.loads((self.agents / "com.elioshinsky.workbench-intel.plist").read_bytes())
        self.assertEqual(plist["ProgramArguments"], ["/opt/workbench-intel", "tick"])
        self.assertEqual(plist["StartInterval"], 300)
        self.assertEqual(plist["EnvironmentVariables"]["WORKBENCH_DIR"], str(self.workbench))
        calls = Path(self.env["LAUNCHCTL_CALLS"]).read_text().splitlines()
        self.assertEqual(sum(call.startswith("bootstrap") for call in calls), 1)  # unchanged plist isn't reloaded

        self.assertEqual(self.cli("disable", "alpha").stdout, "alpha: taken off the schedule\n")
        self.assertTrue((self.agents / "com.elioshinsky.workbench-intel.plist").exists())
        self.assertEqual(self.cli("stop").stdout, "schedule stopped (beta)\n")
        self.assertFalse((self.agents / "com.elioshinsky.workbench-intel.plist").exists())
        self.assertFalse(Path(self.env["LAUNCHCTL_LOADED"]).exists())
        self.assertEqual(self.cli("tick").returncode, 0)
        self.assertEqual(self.runs(), [])

    def test_each_collector_runs_on_its_own_cadence(self):
        self.collector("alpha")
        self.collector("beta")
        self.cli("enable", "alpha", "--every", "60")
        self.cli("enable", "beta", "--every", "15")
        self.assertEqual(self.cli("tick").stdout, "")
        self.assertEqual(self.runs(), ["alpha quiet", "beta quiet"])
        self.cli("tick", WORKBENCH_INTEL_NOW="2026-12-18T18:10:00Z")
        self.assertEqual(len(self.runs()), 2)
        self.cli("tick", WORKBENCH_INTEL_NOW="2026-12-18T18:20:00Z")
        self.assertEqual(self.runs()[2:], ["beta quiet"])
        self.cli("tick", WORKBENCH_INTEL_NOW="2026-12-18T19:00:00Z")
        self.assertEqual(self.runs()[3:], ["alpha quiet", "beta quiet"])

    def test_unknown_collector_and_too_short_cadence_are_refused(self):
        self.collector("alpha")
        result = self.cli("enable", "nope")
        self.assertEqual(result.returncode, 2)
        self.assertIn("unknown collector 'nope' (collectors: alpha)", result.stderr)
        self.assertEqual(self.cli("enable", "alpha", "--every", "1").returncode, 2)
        self.assertFalse(self.agents.exists())


class RunTests(Harness):
    def test_quiet_run_commits_only_its_own_paths(self):
        self.collector("alpha")
        write(self.workbench / "people.md", "# People\n\nEdited by hand, uncommitted.\n")
        result = self.cli("refresh", "alpha")
        self.assertEqual(result.stdout, "alpha: quiet, covers start – 2026-12-18T18:00:00Z\n")
        self.assertEqual(self.subjects()[0], "alpha: through 2026-12-18T18:00:00Z")
        self.assertEqual(self.git("show", "--name-only", "--format=", "HEAD").split(), ["alpha/cursor"])
        self.assertEqual(self.git("status", "--porcelain").strip(), "M people.md")
        entry = self.status("alpha")
        self.assertEqual(entry["state"], "fresh")
        self.assertEqual(entry["covers_through"], "2026-12-18T18:00:00Z")
        self.assertIsNone(entry["latest_material"])

    def test_material_run_exposes_its_artifact(self):
        self.collector("alpha")
        self.cli("refresh", "alpha", STUB_ALPHA="material")
        self.cli("refresh", "alpha", WORKBENCH_INTEL_NOW="2026-12-18T19:00:00Z")
        entry = self.status("alpha")
        self.assertEqual(entry["latest_material"]["artifacts"], ["alpha/report.md"])
        self.assertEqual(entry["latest_material"]["coverage"]["through"], "2026-12-18T18:00:00Z")
        self.assertEqual(entry["last_success"]["outcome"], "quiet")
        self.assertEqual(entry["last_success"]["coverage"]["from"], "2026-12-18T18:00:00Z")
        line = self.cli("status", "alpha", WORKBENCH_INTEL_NOW="2026-12-18T19:30:00Z").stdout
        self.assertIn("alpha: fresh; covers through 2026-12-18T19:00:00Z (30m ago)", line)
        self.assertIn("latest material: alpha material [alpha/report.md]", line)

    def test_a_run_never_touches_the_checkout_until_it_lands(self):
        self.collector("alpha")
        write(self.workbench / "people.md", "# People\n\nStaged by hand.\n")
        self.git("add", "people.md")
        write(self.workbench / "notes.md", "untracked by hand\n")
        self.cli("refresh", "alpha", STUB_ALPHA="material")
        self.assertEqual(sorted(self.git("status", "--porcelain").splitlines()), ["?? notes.md", "M  people.md"])
        self.assertEqual(self.git("show", "--name-only", "--format=", "HEAD").split(), ["alpha/cursor", "alpha/report.md"])
        self.assertFalse((self.state / "collectors/alpha/worktree").exists())
        self.assertNotIn("worktree", self.git("worktree", "list"))

    def test_an_uncommitted_edit_to_the_same_file_waits_and_is_kept(self):
        self.collector("alpha")
        self.cli("enable", "alpha")
        self.cli("tick")
        result = self.cli("refresh", "alpha", STUB_ALPHA="edit-same", WORKBENCH_INTEL_NOW="2026-12-18T19:00:00Z")
        self.assertEqual(result.returncode, 0)
        self.assertIn("alpha: waiting: uncommitted Workbench edits stand in the way", result.stdout)
        self.assertEqual((self.workbench / "alpha/cursor").read_text(), "Eli's edit\n")
        self.assertEqual(self.subjects()[0], "alpha: through 2026-12-18T18:00:00Z")
        entry = self.status("alpha")
        self.assertEqual((entry["state"], entry["covers_through"]), ("waiting", "2026-12-18T18:00:00Z"))
        self.assertIn("hasn't landed in the Workbench", self.cli("status", "alpha").stdout)
        # While Eli's edit stands, ticks only retry landing; nothing new is collected.
        self.cli("tick", WORKBENCH_INTEL_NOW="2026-12-18T20:05:00Z")
        self.assertEqual(len(self.runs()), 2)
        self.assertEqual((self.workbench / "alpha/cursor").read_text(), "Eli's edit\n")
        self.git("checkout", "--", "alpha/cursor")  # Eli drops the edit
        self.cli("tick", WORKBENCH_INTEL_NOW="2026-12-18T20:10:00Z")
        self.assertEqual(self.subjects()[0], "alpha: through 2026-12-18T19:00:00Z")
        entry = self.status("alpha")
        self.assertEqual((entry["state"], entry["covers_through"]), ("fresh", "2026-12-18T19:00:00Z"))
        self.assertEqual(entry["last_attempt"]["landed_run"], "20261218T190000Z")
        self.assertEqual(len(self.runs()), 2)

    def test_a_commit_to_other_files_during_a_run_is_kept_and_the_run_lands_on_top(self):
        self.collector("alpha")
        result = self.cli("refresh", "alpha", STUB_ALPHA="commit-other")
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.subjects()[:2], ["alpha: through 2026-12-18T18:00:00Z", "people: note"])
        self.assertIn("Eli's note", (self.workbench / "people.md").read_text())
        self.assertEqual(self.git("status", "--porcelain"), "")

    def test_a_commit_to_the_same_file_during_a_run_is_a_conflict_and_wins(self):
        self.collector("alpha")
        self.cli("refresh", "alpha")
        result = self.cli("refresh", "alpha", STUB_ALPHA="commit-same", WORKBENCH_INTEL_NOW="2026-12-18T19:00:00Z")
        self.assertEqual(result.returncode, 1)
        self.assertIn("alpha: conflict: couldn't replay the run", result.stdout)
        self.assertEqual(self.subjects()[0], "alpha: by hand")
        self.assertEqual((self.workbench / "alpha/cursor").read_text(), "Eli's cursor\n")
        self.assertEqual(self.git("status", "--porcelain"), "")
        kept = self.git("for-each-ref", "--format=%(refname)", "refs/workbench-intel/").split()
        self.assertEqual(kept, ["refs/workbench-intel/alpha/20261218T190000Z"])
        self.assertEqual(self.status("alpha")["covers_through"], "2026-12-18T18:00:00Z")

    def test_failed_run_restores_its_paths_and_keeps_old_coverage(self):
        self.collector("alpha")
        self.cli("refresh", "alpha")
        result = self.cli("refresh", "alpha", STUB_ALPHA="fail", WORKBENCH_INTEL_NOW="2026-12-18T19:00:00Z")
        self.assertEqual(result.returncode, 1)
        self.assertIn("alpha: failed: exit 4: source unreachable; partial edits saved in", result.stdout)
        self.assertEqual(self.git("status", "--porcelain", "--", "alpha"), "")
        run_dir = Path(self.status("alpha")["last_attempt"]["log"]).parent
        self.assertEqual((run_dir / "partial-untracked/alpha/partial.md").read_text(), "partial\n")
        entry = self.status("alpha")
        self.assertEqual((entry["state"], entry["covers_through"], entry["consecutive_failures"]),
                         ("failing", "2026-12-18T18:00:00Z", 1))
        line = self.cli("status", "alpha", WORKBENCH_INTEL_NOW="2026-12-18T19:00:00Z").stdout
        self.assertIn("not the same as nothing happening", line)

    def test_failure_is_reported_once_on_stderr_by_tick(self):
        self.collector("alpha")
        self.cli("enable", "alpha")
        result = self.cli("tick", STUB_ALPHA="fail")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertEqual(len(result.stderr.splitlines()), 1)
        self.assertEqual(self.status("alpha")["state"], "unavailable")  # never succeeded

    def test_timeout_stops_the_collector(self):
        self.collector("alpha", timeout_minutes=0.02)
        result = self.cli("refresh", "alpha", STUB_ALPHA="hang")
        self.assertEqual(result.returncode, 1)
        self.assertIn("alpha: timeout: ran past 0.02 minutes and was stopped", result.stdout)
        self.assertEqual(self.git("status", "--porcelain"), "")

    def test_missing_result_is_a_failure(self):
        self.collector("alpha")
        result = self.cli("refresh", "alpha", STUB_ALPHA="noresult")
        self.assertIn("finished without a valid result.json", result.stdout)

    def test_dirty_owned_paths_defer_without_counting(self):
        self.collector("alpha")
        self.cli("enable", "alpha")
        write(self.workbench / "alpha/cursor", "someone else\n")
        self.assertEqual(self.cli("tick").returncode, 0)
        entry = self.status("alpha")
        self.assertEqual(entry["last_attempt"]["result"], "deferred")
        self.assertEqual(self.runs(), [])
        (self.workbench / "alpha/cursor").unlink()
        self.cli("tick", WORKBENCH_INTEL_NOW="2026-12-18T18:05:00Z")
        self.assertEqual(self.runs(), ["alpha quiet"])

    def test_missing_requirement_is_unavailable(self):
        self.collector("alpha", requires=["skills/alpha/SKILL.md"])
        result = self.cli("refresh", "alpha")
        self.assertEqual(result.stdout, "alpha: unavailable: missing committed skills/alpha/SKILL.md\n")
        self.assertEqual(self.status("alpha")["state"], "unavailable")

    def test_stale_after_twice_the_cadence(self):
        self.collector("alpha")
        self.cli("refresh", "alpha")
        self.assertEqual(self.status("alpha")["state"], "fresh")
        stale = self.cli("status", "alpha", "--json", WORKBENCH_INTEL_NOW="2026-12-18T20:01:00Z")
        self.assertEqual(json.loads(stale.stdout)["collectors"][0]["state"], "stale")

    def test_a_held_lock_serializes_writers(self):
        self.collector("alpha")
        self.collector("beta")
        self.state.mkdir()
        lock = self.state / "workbench.lock"
        lock.mkdir()
        owner = {"pid": os.getpid(), "collector": "beta", "run_id": "r1", "expires": "2026-12-18T19:00:00Z"}
        write(lock / "owner.json", json.dumps(owner))
        self.cli("enable", "alpha")
        self.assertEqual(self.cli("tick").returncode, 0)
        self.assertEqual(self.runs(), [])
        self.assertIsNone(self.status("alpha")["last_attempt"])
        self.assertEqual(self.cli("refresh", "alpha").stdout, "alpha: already running (beta run r1)\n")
        # An expired record no longer holds the lock, even if its PID is alive again.
        self.cli("tick", WORKBENCH_INTEL_NOW="2026-12-18T19:05:00Z")
        self.assertEqual(self.runs(), ["alpha quiet"])
        self.assertFalse(lock.exists())

    def test_restart_recovers_an_interrupted_run(self):
        self.collector("alpha")
        self.cli("enable", "alpha")
        dead = subprocess.Popen(["true"])
        dead.wait()
        tree = self.state / "collectors/alpha/worktree"
        tree.parent.mkdir(parents=True)
        self.git("worktree", "add", "--detach", "-q", str(tree), "HEAD")
        write(tree / "alpha/half-written.md", "half\n")
        write(self.workbench / "people.md", "# People\n\nEli's uncommitted edit.\n")
        (self.state / "workbench.lock").mkdir(parents=True)
        write(self.state / "workbench.lock/owner.json", json.dumps({"pid": dead.pid, "collector": "alpha", "run_id": "old"}))
        write(self.state / "collectors/alpha/status.json", json.dumps({
            "collector": "alpha",
            "running": {"run_id": "20261218T170000Z", "trigger": "schedule", "started": "2026-12-18T17:00:00Z",
                        "pid": dead.pid, "child_pid": dead.pid},
            "last_counted_attempt": {"started": "2026-12-18T16:00:00Z"},
        }))
        self.assertEqual(self.cli("tick").returncode, 0)
        self.assertEqual(self.runs(), ["alpha quiet"])
        saved = self.state / "collectors/alpha/runs/20261218T170000Z/partial-untracked/alpha/half-written.md"
        self.assertEqual(saved.read_text(), "half\n")
        self.assertFalse((self.workbench / "alpha/half-written.md").exists())
        self.assertEqual((self.workbench / "people.md").read_text(), "# People\n\nEli's uncommitted edit.\n")
        self.assertEqual(self.status("alpha")["consecutive_failures"], 0)

    def interrupted_with_live_group(self, started, boot):
        child = subprocess.Popen(["sleep", "60"], start_new_session=True)
        self.addCleanup(lambda: (child.kill(), child.wait()))
        dead = subprocess.Popen(["true"])
        dead.wait()
        write(self.state / "collectors/alpha/status.json", json.dumps({
            "collector": "alpha",
            "running": {"run_id": "20261218T170000Z", "trigger": "schedule", "started": started,
                        "pid": dead.pid, "child_pid": child.pid},
        }))
        self.cli("refresh", "alpha", WORKBENCH_INTEL_BOOT_TIME=boot)
        try:
            return child.wait(timeout=3)  # recovery signals before refresh returns
        except subprocess.TimeoutExpired:
            return None

    def test_recovery_stops_a_live_run_started_since_boot(self):
        self.collector("alpha")
        self.assertIsNotNone(self.interrupted_with_live_group("2026-12-18T17:00:00Z", "2026-12-18T09:00:00Z"))
        self.assertEqual(self.status("alpha")["last_attempt"]["result"], "quiet")

    def test_recovery_never_signals_a_process_group_after_a_reboot(self):
        # The recorded group ID now belongs to an unrelated process: it must survive.
        self.collector("alpha")
        self.assertIsNone(self.interrupted_with_live_group("2026-12-18T17:00:00Z", "2026-12-18T17:30:00Z"))

    def test_a_refresh_that_waited_for_the_lock_expires_from_when_it_got_it(self):
        self.collector("alpha")
        holder = subprocess.Popen(["sleep", "60"])
        self.addCleanup(lambda: (holder.kill(), holder.wait()))
        lock = self.state / "workbench.lock"
        lock.mkdir(parents=True)
        write(lock / "owner.json", json.dumps({"pid": holder.pid, "collector": "beta", "run_id": "r1"}))
        env = {**self.env, "WORKBENCH_INTEL_LOCK_WAIT_SECONDS": "60"}
        env.pop("WORKBENCH_INTEL_NOW")
        waiting = subprocess.Popen([sys.executable, str(CLI), "refresh", "alpha"], env=env,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        time.sleep(3)
        released = datetime.now(timezone.utc).replace(microsecond=0)
        shutil.rmtree(lock)
        out, err = waiting.communicate(timeout=60)
        self.assertIn("alpha: quiet", out, err)
        started = datetime.fromisoformat(self.status("alpha")["last_attempt"]["started"].replace("Z", "+00:00"))
        self.assertGreaterEqual(started, released)

    def test_commit_failure_lands_nothing_and_the_next_run_covers_the_window(self):
        self.collector("alpha")
        hook = write(self.workbench / ".git/hooks/pre-commit", "#!/bin/sh\necho signing unavailable >&2\nexit 1\n", 0o755)
        result = self.cli("refresh", "alpha")
        self.assertEqual(result.returncode, 1)
        self.assertIn("couldn't commit the results", result.stdout)
        self.assertIn("signing unavailable", result.stdout)
        self.assertEqual(self.subjects(), ["init"])
        self.assertEqual(self.git("status", "--porcelain"), "")
        self.assertEqual(self.status("alpha")["state"], "unavailable")
        hook.unlink()
        self.cli("refresh", "alpha", WORKBENCH_INTEL_NOW="2026-12-18T19:00:00Z")
        self.assertEqual(self.subjects()[0], "alpha: through 2026-12-18T19:00:00Z")
        self.assertEqual(self.status("alpha")["last_success"]["coverage"]["from"], "start")

    def test_runs_are_pruned(self):
        self.collector("alpha")
        for minute in range(22):
            self.cli("refresh", "alpha", WORKBENCH_INTEL_NOW=f"2026-12-18T18:{minute:02d}:00Z")
        runs = sorted(p.name for p in (self.state / "collectors/alpha/runs").iterdir())
        self.assertEqual(len(runs), 20)
        self.assertEqual(runs[0], "20261218T180200Z")


class FfsChangesTests(Harness):
    def setUp(self):
        super().setUp()
        self.env["WORKBENCH_INTEL_COLLECTORS_DIR"] = str(REAL_COLLECTORS)
        write(self.workbench / ".agents/skills/ffs-changes/SKILL.md", "---\nname: ffs-changes\n---\n\n# FFS changes\n\nZoom out.\n")
        write(self.workbench / ".agents/skills/ffs-changes/scripts/gather", STUB_GATHER, 0o755)
        write(self.workbench / "changes/efforts.md", EFFORTS)
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "changes: seed")
        self.agent_dir = self.home / ".pi/agent"
        write(self.agent_dir / "settings.json", json.dumps({"defaultProvider": "fake-bridge"}))
        write(self.agent_dir / "extensions/fake-bridge/index.ts", "export default () => {};\n")
        self.skills = self.home / ".agents/skills"
        self.env.update({
            "WORKBENCH_INTEL_AGENTS_SKILLS": str(self.skills),
            "WORKBENCH_INTEL_MEETINGS_DIR": str(self.tmp / "meetings"),
            "WORKBENCH_INTEL_FFS_REPO": str(self.tmp / "ffs-mono-repo"),
            "WORKBENCH_INTEL_PI": str(write(self.bin / "pi", STUB_PI, 0o755)),
            "WORKBENCH_INTEL_EXTENSION": str(EXTENSION),
            "GATHER_ARGS": str(self.tmp / "gather-args"),
            "PI_ARGS": str(self.tmp / "pi-args.json"),
            "STUB_THROUGH": "2026-12-18T18:00:00Z",
        })

    def pi_call(self):
        return json.loads(Path(self.env["PI_ARGS"]).read_text())

    def pi_args(self):
        return self.pi_call()["argv"]

    def test_quiet_window_advances_the_cursor_and_commits_with_the_skill_message(self):
        result = self.cli("refresh", "ffs-changes")
        self.assertEqual(result.stdout, "ffs-changes: quiet, covers 2026-12-18T17:00:00Z – 2026-12-18T18:00:00Z\n")
        self.assertEqual(self.subjects()[0], "changes: Dec 18 12:00 PM – Dec 18 1:00 PM")
        self.assertEqual(self.git("status", "--porcelain"), "")
        entry = self.status("ffs-changes")
        self.assertEqual(entry["last_success"]["summary"], "Nothing material, Dec 18 12:00 PM – Dec 18 1:00 PM")
        self.assertIsNone(entry["latest_material"])

    def test_pi_runs_with_only_the_collector_tools_after_gather(self):
        self.cli("refresh", "ffs-changes", WORKBENCH_INTEL_MODEL="ignored-because-only-the-schedule-sets-it")
        tree = (self.state / "collectors/ffs-changes/worktree").resolve()
        run_dir = next((self.state / "collectors/ffs-changes/runs").iterdir()).resolve()
        gather = Path(self.env["GATHER_ARGS"]).read_text().split()
        gather[-1] = str(Path(gather[-1]).resolve())
        self.assertEqual(gather, ["--since", "2026-12-18T17:00:00Z", "--until", "2026-12-18T18:00:00Z", "--out", f"{run_dir}/dossier.md"])
        call = self.pi_call()
        args = call["argv"]
        self.assertTrue(call["gathered"])
        self.assertEqual(Path(call["cwd"]).resolve(), tree)
        for flag in ("--print", "--no-extensions", "--no-mcp", "--no-skills", "--no-approve", "--no-prompt-templates", "--no-themes"):
            self.assertIn(flag, args)
        self.assertNotIn("--skill", args)
        self.assertEqual(args[args.index("--tools") + 1].split(","), [
            "read_file", "list_files", "search_files", "write_file", "edit_file", "github_pr", "github_search_prs",
            "git_log", "git_show", "git_file", "launchdarkly_flag", "slack_conversation", "slack_search", "jira_issue"])
        extensions = [args[i + 1] for i, arg in enumerate(args) if arg == "-e"]
        self.assertEqual(extensions, [str(EXTENSION), str(self.agent_dir / "extensions/fake-bridge/index.ts")])
        self.assertTrue(args[args.index("--session-dir") + 1].startswith(str(self.state)))
        self.assertNotIn("--model", args)
        prompt = args[-1]
        self.assertIn("window 2026-12-18T17:00:00Z – 2026-12-18T18:00:00Z", prompt)
        self.assertIn(f"{run_dir}/dossier.md", prompt.replace(str(self.state), str(self.state.resolve())))
        self.assertIn("Zoom out.", prompt)
        env = {k: [str(Path(p).resolve()) for p in v.split(":")] if k.endswith("ROOTS") else v for k, v in call["env"].items()}
        self.assertEqual(env["WORKBENCH_INTEL_READ_ROOTS"], [str(tree), str(run_dir), str((self.tmp / "meetings").resolve())])
        self.assertEqual(env["WORKBENCH_INTEL_WRITE_ROOTS"], [str(tree / "changes")])
        self.assertEqual(env["WORKBENCH_INTEL_GIT_REPOS"], f"ffs-mono-repo={self.tmp / 'ffs-mono-repo'}")
        self.assertEqual(env["WORKBENCH_INTEL_SLACK_READER"], str(self.skills / "slack/scripts/read-conversation"))
        self.assertEqual(env["WORKBENCH_INTEL_GITHUB_REPO"], "")  # no clone, so github_pr needs an explicit repo

    def test_github_pr_defaults_to_the_clones_origin(self):
        clone = self.tmp / "ffs-mono-repo"
        subprocess.run(["git", "init", "-q", str(clone)], check=True)
        subprocess.run(["git", "-C", str(clone), "remote", "add", "origin", "git@github.com:owner/name.git"], check=True)
        self.cli("refresh", "ffs-changes")
        self.assertEqual(self.pi_call()["env"]["WORKBENCH_INTEL_GITHUB_REPO"], "owner/name")

    def test_a_second_refresh_in_the_same_minute_is_a_quiet_no_op(self):
        self.cli("refresh", "ffs-changes", STUB_PI="material")
        commits = self.subjects()
        Path(self.env["GATHER_ARGS"]).unlink()
        Path(self.env["PI_ARGS"]).unlink()
        result = self.cli("refresh", "ffs-changes", WORKBENCH_INTEL_NOW="2026-12-18T18:00:40Z")
        self.assertEqual((result.returncode, result.stdout),
                         (0, "ffs-changes: quiet, covers 2026-12-18T18:00:00Z – 2026-12-18T18:00:00Z\n"))
        self.assertFalse(Path(self.env["GATHER_ARGS"]).exists())
        self.assertFalse(Path(self.env["PI_ARGS"]).exists())
        self.assertEqual(self.subjects(), commits)
        entry = self.status("ffs-changes")
        self.assertEqual((entry["state"], entry["covers_through"], entry["consecutive_failures"]), ("fresh", "2026-12-18T18:00:00Z", 0))
        self.assertEqual(entry["latest_material"]["artifacts"], ["changes/2026-12-18-1300.md"])
        self.assertEqual(entry["last_success"]["summary"], "Already covered through Dec 18 1:00 PM")

    def test_a_cursor_ahead_of_now_is_a_failure_not_a_no_op(self):
        write(self.workbench / "changes/efforts.md", EFFORTS.replace("2026-12-18T17:00:00Z", "2026-12-18T19:00:00Z"))
        self.git("commit", "-qam", "changes: by hand")
        result = self.cli("refresh", "ffs-changes")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Covers-Through 2026-12-18T19:00:00Z is ahead of now (2026-12-18T18:00:00Z)", result.stdout)
        self.assertEqual(self.status("ffs-changes")["state"], "unavailable")

    def test_a_failed_gather_never_starts_the_model(self):
        result = self.cli("refresh", "ffs-changes", STUB_GATHER="fail")
        self.assertEqual(result.returncode, 1)
        self.assertIn("gather failed (exit 1): gh: HTTP 401", result.stdout)
        self.assertFalse(Path(self.env["PI_ARGS"]).exists())
        self.assertEqual(self.status("ffs-changes")["state"], "unavailable")

    def test_a_cursor_short_of_the_window_end_is_a_failure(self):
        result = self.cli("refresh", "ffs-changes", STUB_PI="wrong-cursor")
        self.assertIn("Covers-Through is 2026-12-18T17:30:00Z, not the window's end 2026-12-18T18:00:00Z", result.stdout)
        self.assertEqual(self.subjects()[0], "changes: seed")

    def test_a_missing_extension_never_starts_the_model(self):
        result = self.cli("refresh", "ffs-changes", WORKBENCH_INTEL_EXTENSION=str(self.tmp / "missing.ts"))
        self.assertIn("collector extension missing", result.stdout)
        self.assertFalse(Path(self.env["PI_ARGS"]).exists())

    def test_scheduled_model_is_passed_to_pi(self):
        self.cli("enable", "ffs-changes", "--model", "fake-bridge/some-model")
        self.cli("tick")
        args = self.pi_args()
        self.assertEqual(args[args.index("--model") + 1], "fake-bridge/some-model")

    def test_material_window_exposes_the_new_report(self):
        self.cli("refresh", "ffs-changes", STUB_PI="material")
        entry = self.status("ffs-changes")
        material = entry["latest_material"]
        self.assertEqual(material["artifacts"], ["changes/2026-12-18-1300.md"])
        self.assertEqual(material["summary"], "FFS changes, Dec 18 12:00 PM – 1:00 PM: 2 items")
        self.assertEqual(material["coverage"], {"from": "2026-12-18T17:00:00Z", "through": "2026-12-18T18:00:00Z"})
        self.assertEqual(sorted(self.git("show", "--name-only", "--format=", "HEAD").split()),
                         ["changes/2026-12-18-1300.md", "changes/efforts.md"])

    def test_unreadable_source_is_a_failure_not_a_quiet_window(self):
        result = self.cli("refresh", "ffs-changes", STUB_PI="unreachable")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Covers-Through is 2026-12-18T17:00:00Z, not the window's end 2026-12-18T18:00:00Z: GitHub: gh auth expired", result.stdout)
        self.assertEqual(self.status("ffs-changes")["state"], "unavailable")

    def test_a_run_whose_tools_never_loaded_lands_nothing(self):
        result = self.cli("refresh", "ffs-changes", STUB_PI="notools")
        self.assertEqual(result.returncode, 1)
        self.assertIn("did not load, so the model had no tools; discarding this run", result.stdout)
        self.assertEqual(self.subjects()[0], "changes: seed")

    def test_pi_crash_restores_changes(self):
        result = self.cli("refresh", "ffs-changes", STUB_PI="crash")
        self.assertIn("ffs-changes: failed: exit 1", result.stdout)
        self.assertEqual(self.git("status", "--porcelain"), "")

    def test_missing_skill_is_unavailable(self):
        (self.workbench / ".agents/skills/ffs-changes/SKILL.md").unlink()
        self.git("commit", "-qam", "drop skill")
        self.assertIn("unavailable: missing committed .agents/skills/ffs-changes/SKILL.md", self.cli("refresh", "ffs-changes").stdout)

    def test_collectors_lists_ffs_changes(self):
        self.assertIn("ffs-changes: What changed in FFS", self.cli("collectors").stdout)


if __name__ == "__main__":
    unittest.main()
