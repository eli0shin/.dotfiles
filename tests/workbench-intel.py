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

SYSTEMCTL = """#!/bin/sh
printf '%s\\n' "$*" >> "$SYSTEMCTL_CALLS"
case "$2" in is-active) [ -e "$SYSTEMCTL_ACTIVE" ] ;; restart) touch "$SYSTEMCTL_ACTIVE" ;; disable) rm -f "$SYSTEMCTL_ACTIVE" ;; esac
"""

# A synthetic collector: writes notes/ per STUB_<NAME> (unchanged, changed, fail, hang, dirty-fail).
SYNTHETIC_RUN = """#!/bin/sh
name=$WORKBENCH_INTEL_COLLECTOR
mode=$(printenv "STUB_$(echo "$name" | tr a-z- A-Z_)")
mode=${mode:-unchanged}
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
case "$mode" in edit-same|commit-other|commit-same) mode=unchanged ;; esac
if [ "$mode" = changed ]; then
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
mode = os.environ.get("STUB_PI", "unchanged")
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
if mode == "changed":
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
            "WORKBENCH_INTEL_SCHEDULER": "launchd",  # on Linux too, where the tests also run
            "WORKBENCH_INTEL_PROGRAM": "/opt/workbench-intel",
            "WORKBENCH_INTEL_LOCK_WAIT_SECONDS": "0",
            "LAUNCHCTL_CALLS": str(self.tmp / "launchctl.log"),
            "LAUNCHCTL_LOADED": str(self.tmp / "launchctl.loaded"),
            "RUN_LOG": str(self.tmp / "runs.log"),
            "WORKBENCH_INTEL_NOW": "2026-12-18T18:00:00Z",
            # Never the skill's own merged config: a test writes its own here.
            "WORKBENCH_INTEL_CONFIG": str(self.tmp / "config.json"),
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

    def test_on_linux_the_schedule_is_a_systemd_user_timer(self):
        units = self.tmp / "units"
        self.env.update({"WORKBENCH_INTEL_SCHEDULER": "systemd", "WORKBENCH_INTEL_UNITS_DIR": str(units),
                         "WORKBENCH_INTEL_SYSTEMCTL": str(write(self.bin / "systemctl", SYSTEMCTL, 0o755)),
                         "SYSTEMCTL_CALLS": str(self.tmp / "systemctl.log"), "SYSTEMCTL_ACTIVE": str(self.tmp / "systemctl.active")})
        self.collector("alpha")
        self.collector("beta")
        self.assertEqual(self.cli("enable", "alpha").stdout, "alpha: scheduled every 60m\n")
        self.assertEqual(self.cli("enable", "beta").stdout, "beta: scheduled every 60m\n")
        service, timer = (units / f"workbench-intel.{kind}" for kind in ("service", "timer"))
        self.assertIn("\nExecStart=/opt/workbench-intel tick\n", service.read_text())
        self.assertIn(f'\nEnvironment="WORKBENCH_DIR={self.workbench}"\n', service.read_text())
        self.assertIn("\nOnUnitActiveSec=300\n", timer.read_text())
        calls = Path(self.env["SYSTEMCTL_CALLS"]).read_text().splitlines()
        self.assertEqual(calls.count("--user restart workbench-intel.timer"), 1)  # unchanged units aren't restarted
        self.assertTrue(json.loads(self.cli("status", "--json").stdout)["schedule_installed"])

        self.assertEqual(self.cli("stop").stdout, "schedule stopped (alpha, beta)\n")
        self.assertFalse(service.exists() or timer.exists() or self.agents.exists())
        self.assertFalse(Path(self.env["SYSTEMCTL_ACTIVE"]).exists())
        self.assertFalse(json.loads(self.cli("status", "--json").stdout)["schedule_installed"])

    def test_each_collector_runs_on_its_own_cadence(self):
        self.collector("alpha")
        self.collector("beta")
        self.cli("enable", "alpha", "--every", "60")
        self.cli("enable", "beta", "--every", "15")
        self.assertEqual(self.cli("tick").stdout, "")
        self.assertEqual(self.runs(), ["alpha unchanged", "beta unchanged"])
        self.cli("tick", WORKBENCH_INTEL_NOW="2026-12-18T18:10:00Z")
        self.assertEqual(len(self.runs()), 2)
        self.cli("tick", WORKBENCH_INTEL_NOW="2026-12-18T18:20:00Z")
        self.assertEqual(self.runs()[2:], ["beta unchanged"])
        self.cli("tick", WORKBENCH_INTEL_NOW="2026-12-18T19:00:00Z")
        self.assertEqual(self.runs()[3:], ["alpha unchanged", "beta unchanged"])

    def test_unknown_collector_and_too_short_cadence_are_refused(self):
        self.collector("alpha")
        result = self.cli("enable", "nope")
        self.assertEqual(result.returncode, 2)
        self.assertIn("unknown collector 'nope' (collectors: alpha)", result.stderr)
        self.assertEqual(self.cli("enable", "alpha", "--every", "1").returncode, 2)
        self.assertFalse(self.agents.exists())


class RunTests(Harness):
    def test_unchanged_run_commits_only_its_own_paths(self):
        self.collector("alpha")
        write(self.workbench / "people.md", "# People\n\nEdited by hand, uncommitted.\n")
        result = self.cli("refresh", "alpha")
        self.assertEqual(result.stdout, "alpha: unchanged, covers start – 2026-12-18T18:00:00Z\n")
        self.assertEqual(self.subjects()[0], "alpha: through 2026-12-18T18:00:00Z")
        self.assertEqual(self.git("show", "--name-only", "--format=", "HEAD").split(), ["alpha/cursor"])
        self.assertEqual(self.git("status", "--porcelain").strip(), "M people.md")
        entry = self.status("alpha")
        self.assertEqual(entry["state"], "fresh")
        self.assertEqual(entry["covers_through"], "2026-12-18T18:00:00Z")
        self.assertIsNone(entry["latest_change"])

    def test_changed_run_exposes_its_artifact(self):
        self.collector("alpha")
        self.cli("refresh", "alpha", STUB_ALPHA="changed")
        self.cli("refresh", "alpha", WORKBENCH_INTEL_NOW="2026-12-18T19:00:00Z")
        entry = self.status("alpha")
        self.assertEqual(entry["latest_change"]["artifacts"], ["alpha/report.md"])
        self.assertEqual(entry["latest_change"]["coverage"]["through"], "2026-12-18T18:00:00Z")
        self.assertEqual([c["commit"] for c in entry["recent_changes"]], [entry["latest_change"]["commit"]])  # changed runs only
        self.assertEqual(entry["last_success"]["outcome"], "unchanged")
        self.assertEqual(entry["last_success"]["coverage"]["from"], "2026-12-18T18:00:00Z")
        line = self.cli("status", "alpha", WORKBENCH_INTEL_NOW="2026-12-18T19:30:00Z").stdout
        self.assertIn("alpha: fresh; covers through 2026-12-18T19:00:00Z (30m ago)", line)
        self.assertIn("latest change: alpha changed [alpha/report.md]", line)

    def test_a_run_never_touches_the_checkout_until_it_lands(self):
        self.collector("alpha")
        write(self.workbench / "people.md", "# People\n\nStaged by hand.\n")
        self.git("add", "people.md")
        write(self.workbench / "notes.md", "untracked by hand\n")
        self.cli("refresh", "alpha", STUB_ALPHA="changed")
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
        self.assertEqual(self.runs(), ["alpha unchanged"])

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
        self.assertEqual(self.runs(), ["alpha unchanged"])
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
        self.assertEqual(self.runs(), ["alpha unchanged"])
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
        self.assertEqual(self.status("alpha")["last_attempt"]["result"], "unchanged")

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
        self.assertIn("alpha: unchanged", out, err)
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

    def test_window_without_a_report_advances_the_cursor_and_commits_with_the_skill_message(self):
        result = self.cli("refresh", "ffs-changes")
        self.assertEqual(result.stdout, "ffs-changes: unchanged, covers 2026-12-18T17:00:00Z – 2026-12-18T18:00:00Z\n")
        self.assertEqual(self.subjects()[0], "changes: Dec 18 12:00 PM – Dec 18 1:00 PM")
        self.assertEqual(self.git("status", "--porcelain"), "")
        entry = self.status("ffs-changes")
        self.assertEqual(entry["last_success"]["summary"], "No new report, Dec 18 12:00 PM – Dec 18 1:00 PM")
        self.assertIsNone(entry["latest_change"])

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

    def test_hex_meetings_are_read_beside_macparakeets_when_present(self):
        hex_dir = self.tmp / "Hex Meetings"
        hex_dir.mkdir()
        self.cli("refresh", "ffs-changes", WORKBENCH_INTEL_HEX_MEETINGS_DIR=str(hex_dir))
        call = self.pi_call()
        roots = [str(Path(p).resolve()) for p in call["env"]["WORKBENCH_INTEL_READ_ROOTS"].split(":")]
        self.assertEqual(roots[2:], [str((self.tmp / "meetings").resolve()), str(hex_dir.resolve())])
        self.assertIn(f"Hex meetings are under {hex_dir}, one Markdown file per meeting", call["argv"][-1])

    def test_github_pr_defaults_to_the_clones_origin(self):
        clone = self.tmp / "ffs-mono-repo"
        subprocess.run(["git", "init", "-q", str(clone)], check=True)
        subprocess.run(["git", "-C", str(clone), "remote", "add", "origin", "git@github.com:owner/name.git"], check=True)
        self.cli("refresh", "ffs-changes")
        self.assertEqual(self.pi_call()["env"]["WORKBENCH_INTEL_GITHUB_REPO"], "owner/name")

    def test_a_second_refresh_in_the_same_minute_is_an_unchanged_no_op(self):
        self.cli("refresh", "ffs-changes", STUB_PI="changed")
        commits = self.subjects()
        Path(self.env["GATHER_ARGS"]).unlink()
        Path(self.env["PI_ARGS"]).unlink()
        result = self.cli("refresh", "ffs-changes", WORKBENCH_INTEL_NOW="2026-12-18T18:00:40Z")
        self.assertEqual((result.returncode, result.stdout),
                         (0, "ffs-changes: unchanged, covers 2026-12-18T18:00:00Z – 2026-12-18T18:00:00Z\n"))
        self.assertFalse(Path(self.env["GATHER_ARGS"]).exists())
        self.assertFalse(Path(self.env["PI_ARGS"]).exists())
        self.assertEqual(self.subjects(), commits)
        entry = self.status("ffs-changes")
        self.assertEqual((entry["state"], entry["covers_through"], entry["consecutive_failures"]), ("fresh", "2026-12-18T18:00:00Z", 0))
        self.assertEqual(entry["latest_change"]["artifacts"], ["changes/2026-12-18-1300.md"])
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

    def test_window_with_a_report_exposes_the_new_report(self):
        self.cli("refresh", "ffs-changes", STUB_PI="changed")
        entry = self.status("ffs-changes")
        changed = entry["latest_change"]
        self.assertEqual(changed["artifacts"], ["changes/2026-12-18-1300.md"])
        self.assertEqual(changed["summary"], "FFS changes, Dec 18 12:00 PM – 1:00 PM: 2 items")
        self.assertEqual(changed["coverage"], {"from": "2026-12-18T17:00:00Z", "through": "2026-12-18T18:00:00Z"})
        self.assertEqual(sorted(self.git("show", "--name-only", "--format=", "HEAD").split()),
                         ["changes/2026-12-18-1300.md", "changes/efforts.md"])

    def test_unreadable_source_is_a_failure_not_an_unchanged_window(self):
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


# Stands in for `pi --print` on one meeting: copies $STUB_EVIDENCE/<meeting>.json to the file the
# prompt names, per STUB_MEETINGS_PI (evidence, nothing, garbage, crash, notools).
STUB_MEETINGS_PI = """#!/usr/bin/env python3
import json, os, re, sys, pathlib
prompt = sys.argv[-1]
out = pathlib.Path(re.search(r"write_file writes only (\\S+\\.json)\\.", prompt).group(1))
keys = ("WORKBENCH_INTEL_TOOLS", "WORKBENCH_INTEL_READ_ROOTS", "WORKBENCH_INTEL_WRITE_ROOTS", "WORKBENCH_INTEL_GIT_REPOS",
        "WORKBENCH_INTEL_SLACK_READER", "WORKBENCH_INTEL_GITHUB_REPO")
with open(os.environ["PI_CALLS"], "a") as log:
    log.write(json.dumps({"argv": sys.argv[1:], "cwd": os.getcwd(), "meeting": out.stem,
                          "env": {k: os.environ.get(k) for k in keys}}) + "\\n")
mode = os.environ.get("STUB_MEETINGS_PI", "evidence")
if mode != "notools":
    pathlib.Path(os.environ["WORKBENCH_INTEL_RUN_DIR"], "tools-loaded.json").write_text("{}")
if mode == "crash":
    print("provider error", file=sys.stderr); sys.exit(1)
if mode == "nothing":
    print("transcript.md: permission denied"); sys.exit(0)
if mode == "nothing-reworded":  # the same failure in different words each time
    print(f"couldn't read transcript.md (attempt by pid {os.getpid()})"); sys.exit(0)
if mode == "garbage":
    out.write_text("not json"); sys.exit(0)
source = pathlib.Path(os.environ["STUB_EVIDENCE"], out.stem + ".json")
out.write_text(source.read_text() if source.is_file() else '{"items": []}')
print("saved")
"""

# A fictional planning meeting. Others 1 and Others 2 are unnamed speakers.
TURNS = [
    ("Me", "0:05", "Morning. Let's settle the export format for the widget report."),
    ("Others 1", "0:40", "I think we go with CSV. JSON is overkill for the finance folks."),
    ("Me", "1:10", "Agreed, CSV it is. We'll drop the JSON export."),
    ("Others 2", "2:00", "Someone should write up the migration note for the old JSON consumers."),
    ("Others 1", "2:15", "Eli can probably do that."),
    ("Me", "2:30", "Sure, I'll write the migration note by Friday."),
    ("Others 2", "3:00", "Maybe we could add a dark mode to the report someday."),
    ("Others 1", "3:20", "Do we know whether the archive job still reads the JSON files?"),
    ("Me", "3:40", "No idea. Let's find out later."),
    ("Others 1", "4:00", "The dashboard owners will handle the alerting change, I heard."),
    ("Others 2", "4:30", "Let me take the alerting change."),
    ("Others 1", "4:45", "Robin, could you check the archive job?"),
]
ACTION_ITEMS = "# Action Items & Decisions\n\n- Decision: CSV replaces JSON.\n- Eli: write the migration note.\n- Eli: update the alerting dashboard.\n"
SUMMARY = "# Summary\n\nThe team chose CSV for the widget report.\n"

DECISION = {"kind": "decision", "statement": "The widget report exports CSV and drops JSON.",
            "passages": [{"speaker": "Me", "at": "1:10", "quote": "Agreed, CSV it is. We'll drop the JSON export."},
                         {"speaker": "Others 1", "at": "0:41", "quote": "I think we go with CSV"}],
            "topics": ["widget report export"], "links": ["changes/efforts.md#Widget reports move to CSV"]}
COMMITMENT = {"kind": "commitment", "statement": "Eli writes the migration note for JSON consumers by Friday.", "owner": "Eli",
              "owner_speaker": "Me", "owner_status": "verified",
              "passages": [{"speaker": "Others 1", "at": "2:15", "quote": "Eli can probably do that."},
                           {"speaker": "Me", "at": "2:30", "quote": "Sure, I'll write the migration note by Friday."}]}
GENERATED_OWNER = {"kind": "commitment", "statement": "Eli updates the alerting dashboard.", "owner": "Eli", "owner_speaker": "Me",
                   "owner_status": "verified",
                   "passages": [{"speaker": "Others 1", "at": "4:00", "quote": "The dashboard owners will handle the alerting change"}]}
IDEA = {"kind": "tentative", "statement": "A dark mode for the report.",
        "passages": [{"speaker": "Others 2", "at": "3:00", "quote": "Maybe we could add a dark mode to the report someday."}]}
QUESTION = {"kind": "open_question", "statement": "Does the archive job still read the JSON files?",
            "passages": [{"speaker": "Others 1", "at": "3:20", "quote": "Do we know whether the archive job still reads the JSON files?"}],
            "links": [".tickets/todo/001-archive-job.md"]}
MISATTRIBUTED = {"kind": "decision", "statement": "Eli decided on dark mode.",
                 "passages": [{"speaker": "Me", "at": "3:00", "quote": "Maybe we could add a dark mode"}]}
UNSUPPORTED = {"claim": "Eli: update the alerting dashboard.", "source": "Action Items & Decisions",
               "reason": "Others 1 says the dashboard owners handle it; no turn gives it to Eli"}

EARLY = "2026-12-18T15:00:00Z"  # 10:00 AM Eastern


class MeetingsHarness(Harness):
    def setUp(self):
        super().setUp()
        self.env["WORKBENCH_INTEL_COLLECTORS_DIR"] = str(REAL_COLLECTORS)
        self.recordings = self.tmp / "meeting-recordings"
        self.recordings.mkdir()
        self.evidence = self.tmp / "evidence"
        self.evidence.mkdir()
        write(self.workbench / "changes/efforts.md", "---\nCovers-Through: x\n---\n\n# Efforts\n\n## Widget reports move to CSV\n")
        write(self.workbench / ".tickets/todo/001-archive-job.md", "# Archive job\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "seed")
        self.agent_dir = self.home / ".pi/agent"
        write(self.agent_dir / "settings.json", json.dumps({"defaultProvider": "fake-bridge"}))
        write(self.agent_dir / "extensions/fake-bridge/index.ts", "export default () => {};\n")
        self.env.update({
            "WORKBENCH_INTEL_MEETINGS_DIR": str(self.recordings),
            "WORKBENCH_INTEL_PI": str(write(self.bin / "pi", STUB_MEETINGS_PI, 0o755)),
            "WORKBENCH_INTEL_EXTENSION": str(EXTENSION),
            "STUB_EVIDENCE": str(self.evidence),
            "PI_CALLS": str(self.tmp / "pi-calls.jsonl"),
        })

    def recording(self, mid, created=EARLY, title="Widget report sync", status="completed", turns=TURNS,
                  results=(("01-Action Items & Decisions.md", ACTION_ITEMS), ("02-Summary.md", SUMMARY)), updated=None,
                  calendar=True, duration_ms=None):
        folder = self.recordings / mid
        meeting = {"id": f"session-{mid.lower()}", "createdAt": created, "updatedAt": updated or created, "status": status, "title": title}
        if duration_ms:
            meeting["durationMs"] = duration_ms  # MacParakeet's createdAt is the recording's end
        write(folder / "manifest.json", json.dumps({"schema": "com.macparakeet.meeting-session", "meeting": meeting}))
        snapshot = {"title": title, "organizer": {"name": "Pat Example", "email": "pat@example.com"},
                    "attendees": [{"name": "Pat Example", "email": "pat@example.com"}, {"name": "Robin Sample", "email": "robin@example.com"}]}
        write(folder / "meeting-recording-metadata.json", json.dumps({"calendarEventSnapshot": snapshot} if calendar else {}))
        if turns:
            body = "".join(f"**{s} · [{t}]**\n\n{x}\n\n" for s, t, x in turns)
            write(folder / "meeting.md", f"---\nmeetingID: {mid}\ncreatedAt: {created}\n---\n\n# {title}\n\n## Transcript\n\n{body}"
                                         f"## Prompt Results\n- 1. Summary: {folder}/prompt-results/02-Summary.md\n\n## Artifacts\n- Artifact folder: {folder}\n")
        for name, content in results or ():
            write(folder / "prompt-results" / name, content)
        return folder

    def evidence_for(self, mid, items=(), unsupported=()):
        write(self.evidence / f"{mid}.json", json.dumps({"items": list(items), "unsupported": list(unsupported)}))

    def refresh(self, now="2026-12-18T18:00:00Z", **env):
        return self.cli("refresh", "meetings", WORKBENCH_INTEL_NOW=now, **env)

    def assert_reported_once(self, gap, refresh_line):
        """The runner shows a meeting's gap: status is partial, and each line names it exactly once."""
        entry = self.status("meetings")
        self.assertEqual((entry["state"], entry["gaps"]), ("partial", [gap]))
        line = self.cli("status", "meetings").stdout
        self.assertTrue(line.startswith("meetings: partial;"), line)
        for text in (line, refresh_line):
            self.assertEqual(text.count(gap["error"]), 1, text)
            self.assertEqual(text.count("gaps:"), 1, text)

    def assert_no_gaps(self, refresh_line):
        entry = self.status("meetings")
        self.assertEqual((entry["state"], entry["gaps"]), ("fresh", []))
        self.assertNotIn("gaps:", refresh_line + self.cli("status", "meetings").stdout)

    def last_result(self):
        runs = sorted((self.state / "collectors/meetings/runs").iterdir())
        return json.loads((runs[-1] / "result.json").read_text())

    def calls(self):
        log = Path(self.env["PI_CALLS"])
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def ledger(self):
        return json.loads(self.git("show", "HEAD:meetings/ledger.json"))["meetings"]

    def artifact(self, mid, suffix=".md"):
        name = self.ledger()[mid]["artifact"]
        return self.git("show", f"HEAD:{name[:-3]}{suffix}")



class MeetingsTests(MeetingsHarness):
    def test_pi_reads_one_meetings_copies_with_file_tools_only(self):
        self.recording("AAAA1111-0000")
        self.evidence_for("AAAA1111-0000", [DECISION])
        self.assertEqual(self.refresh().returncode, 0)
        [call] = self.calls()
        args = call["argv"]
        for flag in ("--print", "--no-extensions", "--no-mcp", "--no-skills", "--no-approve", "--no-prompt-templates", "--no-themes"):
            self.assertIn(flag, args)
        self.assertEqual(args[args.index("--tools") + 1], "read_file,list_files,search_files,write_file")
        self.assertEqual(call["env"]["WORKBENCH_INTEL_TOOLS"], "read_file,list_files,search_files,write_file")
        self.assertEqual([args[i + 1] for i, a in enumerate(args) if a == "-e"],
                         [str(EXTENSION), str(self.agent_dir / "extensions/fake-bridge/index.ts")])
        run_dir = next((self.state / "collectors/meetings/runs").iterdir()).resolve()
        tree = (self.state / "collectors/meetings/worktree").resolve()
        material = run_dir / "material/AAAA1111-0000"
        roots = lambda key: [str(Path(p).resolve()) for p in call["env"][key].split(":")]
        self.assertEqual(roots("WORKBENCH_INTEL_READ_ROOTS"), [str(material), str(tree)])
        self.assertEqual(roots("WORKBENCH_INTEL_WRITE_ROOTS"), [str(run_dir / "evidence")])
        for key in ("WORKBENCH_INTEL_GIT_REPOS", "WORKBENCH_INTEL_SLACK_READER", "WORKBENCH_INTEL_GITHUB_REPO"):
            self.assertIsNone(call["env"][key])
        prompt = args[-1]
        self.assertIn("<skill name=\"search-meetings\">", prompt)
        self.assertIn("Start with summaries, action items and notes", prompt)
        self.assertIn("MacParakeet's generated Action Items & Decisions, Summary.", prompt)
        # The model's copy holds the turns, results and invitee names, not paths or addresses.
        transcript = (material / "transcript.md").read_text()
        self.assertIn("**Others 1 · [0:40]**", transcript)
        self.assertNotIn(str(self.recordings), transcript)
        self.assertEqual(json.loads((material / "calendar.json").read_text()),
                         {"title": "Widget report sync", "organizer": "Pat Example", "invitees": ["Pat Example", "Robin Sample"]})
        self.assertEqual(sorted(p.name for p in (material / "prompt-results").iterdir()),
                         ["01-Action Items & Decisions.md", "02-Summary.md"])

    def test_late_transcript_and_results_are_collected_when_they_arrive(self):
        mid = "BBBB2222-0000"
        self.recording(mid, status="recording", turns=None, results=None)
        self.evidence_for(mid, [DECISION])
        first = self.refresh("2026-12-18T15:30:00Z")
        self.assertEqual(first.stdout, f"meetings: unchanged, covers 2026-12-17T15:30:00Z – {EARLY}\n")
        self.assertEqual(self.ledger()[mid]["waiting_for"], "recording")
        self.assertEqual(self.status("meetings")["last_success"]["summary"], "No new meeting evidence; 1 still recording")

        self.recording(mid, turns=None, results=None, updated="2026-12-18T16:00:00Z")
        self.refresh("2026-12-18T16:05:00Z")
        self.assertEqual(self.ledger()[mid]["waiting_for"], "transcript")

        self.recording(mid, results=None, updated="2026-12-18T16:10:00Z")
        self.refresh("2026-12-18T16:15:00Z")
        self.assertEqual(self.ledger()[mid]["waiting_for"], "results")  # inside the results' grace period
        self.assertEqual(self.calls(), [])

        self.recording(mid, updated="2026-12-18T16:20:00Z")
        result = self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(result.stdout, f"meetings: changed, covers {EARLY} – 2026-12-18T16:30:00Z; meetings/2026-12-18-1000-bbbb2222.md\n")
        self.assertEqual(len(self.calls()), 1)
        entry = self.status("meetings")
        self.assertEqual(entry["latest_change"]["artifacts"], ["meetings/2026-12-18-1000-bbbb2222.md"])
        self.assertEqual(entry["latest_change"]["summary"], "Widget report sync, Dec 18 10:00 AM: 1 decision")
        self.assertEqual(self.ledger()[mid]["state"], "processed")

        # Generated results regenerated later: one revision of the same artifact, with the earlier one as its guide.
        self.recording(mid, results=(("02-Summary.md", SUMMARY + "\nAlso a dark mode idea.\n"),), updated="2026-12-18T17:00:00Z")
        self.evidence_for(mid, [DECISION, IDEA])
        self.refresh("2026-12-18T17:30:00Z")
        calls = self.calls()
        self.assertEqual(len(calls), 2)
        self.assertIn("what an earlier run saved for this meeting", calls[1]["argv"][-1])
        self.assertIn("meetings/2026-12-18-1000-bbbb2222.json", calls[1]["argv"][-1])
        self.assertEqual(sorted(self.git("ls-files", "meetings").split()),
                         ["meetings/2026-12-18-1000-bbbb2222.json", "meetings/2026-12-18-1000-bbbb2222.md", "meetings/ledger.json"])
        report = self.artifact(mid)
        self.assertIn("Revision: 2", report)
        self.assertIn("- **T1. A dark mode for the report.**", report)
        self.assertEqual(self.status("meetings")["latest_change"]["summary"],
                         "Widget report sync, Dec 18 10:00 AM (revised): 1 decision, 1 tentative idea")

    def test_a_transcript_whose_results_never_come_is_processed_alone(self):
        mid = "CCCC3333-0000"
        self.recording(mid, results=None, updated="2026-12-18T16:00:00Z")
        self.evidence_for(mid, [QUESTION])
        self.refresh("2026-12-18T16:20:00Z")
        self.assertEqual(self.calls(), [])
        self.refresh("2026-12-18T16:31:00Z")
        [call] = self.calls()
        self.assertIn("empty: MacParakeet produced no summary or action items", call["argv"][-1])
        self.assertIn("Results: none, transcript only", self.artifact(mid))

    def test_a_verified_decision_keeps_only_the_passages_the_transcript_shows(self):
        mid = "DDDD4444-0000"
        self.recording(mid)
        self.evidence_for(mid, [DECISION, MISATTRIBUTED, IDEA, QUESTION])
        self.refresh()
        evidence = json.loads(self.artifact(mid, ".json"))
        decision = evidence["items"][0]
        self.assertEqual((decision["id"], decision["kind"]), ("D1", "decision"))
        # The model's 0:41 is the turn at 0:40; Others 1 said those words there.
        self.assertEqual([(p["speaker"], p["at"]) for p in decision["passages"]], [("Me", "1:10"), ("Others 1", "0:40")])
        self.assertEqual(decision["links"], ["changes/efforts.md#Widget reports move to CSV"])
        self.assertEqual([i["id"] for i in evidence["items"]], ["D1", "T1", "Q1"])
        self.assertIn({"claim": "Eli decided on dark mode.", "source": "the model's reading",
                       "reason": "no cited passage matches the transcript"}, evidence["unsupported"])
        self.assertTrue(any("not in Me's turn at 3:00" in c for c in evidence["checks"]))
        report = self.artifact(mid)
        # Keyed and named by the recording's folder, whose name MacParakeet's manifest ID never matches.
        self.assertIn(f"Recording: {mid}\n", report)
        self.assertEqual(evidence["recording"], mid)
        self.assertIn("# Widget report sync, Dec 18 10:00 AM", report)
        self.assertIn("Speakers: Me (Eli), Others 1, Others 2.", report)
        self.assertIn("Invited (calendar, not identified speakers): Pat Example, Robin Sample.", report)
        self.assertIn("## Decisions\n\n- **D1. The widget report exports CSV and drops JSON.**\n"
                      "  - Me at 1:10: “Agreed, CSV it is. We'll drop the JSON export.”\n"
                      "  - Others 1 at 0:40: “I think we go with CSV”\n"
                      "  - Related: changes/efforts.md#Widget reports move to CSV\n", report)
        self.assertIn("- **Q1. Does the archive job still read the JSON files?**", report)
        self.assertIn("Related: .tickets/todo/001-archive-job.md", report)
        self.assertNotIn("pat@example.com", report + json.dumps(evidence))

    def test_a_generated_owner_no_turn_supports_is_ambiguous(self):
        mid = "EEEE5555-0000"
        self.recording(mid)
        bad_link = {**COMMITMENT, "links": ["changes/efforts.md#No such effort", "../people.md", "/etc/hosts"]}
        copied_owner = {**GENERATED_OWNER, "statement": "Eli owns the alerting change.", "owner_speaker": "Others 1"}
        self.evidence_for(mid, [bad_link, GENERATED_OWNER, copied_owner], [UNSUPPORTED])
        self.refresh()
        evidence = json.loads(self.artifact(mid, ".json"))
        verified, generated, copied = evidence["items"]
        self.assertEqual((verified["id"], verified["owner_status"], verified["links"]), ("C1", "verified", []))
        self.assertEqual((generated["id"], generated["owner_status"]), ("C2", "ambiguous"))
        self.assertTrue(generated["owner_note"].startswith("No cited turn is the owner's own (Me)."))
        self.assertIn("C2: owner downgraded from verified to ambiguous, no passage from the owner", evidence["checks"])
        # A generated owner (Eli) pinned on another speaker's turn: the turn is that speaker's, not Eli's.
        self.assertEqual((copied["id"], copied["owner_status"]), ("C3", "ambiguous"))
        self.assertIn("C3: owner downgraded from verified to ambiguous, owner Eli but speaker Others 1", evidence["checks"])
        self.assertEqual(sum("dropped link" in c for c in evidence["checks"]), 3)
        self.assertEqual(evidence["unsupported"], [UNSUPPORTED])
        report = self.artifact(mid)
        self.assertIn("- **C1. Eli writes the migration note for JSON consumers by Friday.** Owner: Eli (verified).", report)
        self.assertIn("- **C2. Eli updates the alerting dashboard.** Owner: Eli (ambiguous). No cited turn is the owner's own (Me).", report)
        self.assertIn("## Not supported by the transcript\n\n- Eli: update the alerting dashboard. (Action Items & Decisions): "
                      "Others 1 says the dashboard owners handle it; no turn gives it to Eli", report)
        self.assertEqual(self.status("meetings")["latest_change"]["summary"],
                         "Widget report sync, Dec 18 10:00 AM: 3 commitments, 2 ambiguous owners")

    def test_a_name_the_transcript_doesnt_establish_is_never_verified(self):
        mid = "EEEE7777-0000"
        self.recording(mid)
        idea_turn = [{"speaker": "Others 2", "at": "3:00", "quote": "Maybe we could add a dark mode to the report someday."}]
        self.evidence_for(mid, [
            # The calendar says Pat was invited; the model guesses Others 2 is Pat.
            {"kind": "commitment", "statement": "Pat builds a dark mode.", "owner": "Pat Example", "owner_speaker": "Others 2",
             "owner_status": "verified", "passages": idea_turn},
            {"kind": "commitment", "statement": "Robin changes the alerting.", "owner": "Robin Sample", "owner_status": "assigned",
             "passages": [{"speaker": "Others 1", "at": "4:00", "quote": "The dashboard owners will handle the alerting change"}]},
            {"kind": "commitment", "statement": "Eli writes the migration note.", "owner": "Eli", "owner_status": "assigned",
             "passages": [{"speaker": "Others 1", "at": "2:15", "quote": "Eli can probably do that."}]},
            # "me" in another speaker's turn is that speaker, not Eli.
            {"kind": "commitment", "statement": "Eli takes the alerting change.", "owner": "Eli", "owner_status": "assigned",
             "passages": [{"speaker": "Others 2", "at": "4:30", "quote": "Let me take the alerting change."}]},
        ])
        self.refresh()
        evidence = json.loads(self.artifact(mid, ".json"))
        inferred, unnamed, named, volunteered = evidence["items"]
        self.assertEqual({k: inferred[k] for k in ("owner", "owner_speaker", "owner_status", "owner_inferred")},
                         {"owner": "Others 2", "owner_speaker": "Others 2", "owner_status": "verified", "owner_inferred": "Pat Example"})
        self.assertIn("C1: owner kept as the speaker label Others 2; Pat Example is the model's reading, "
                      "which the transcript doesn't establish", evidence["checks"])
        self.assertEqual((unnamed["owner"], unnamed["owner_status"]), ("Robin Sample", "ambiguous"))
        self.assertIn("C2: owner downgraded from assigned to ambiguous, no passage names Robin Sample", evidence["checks"])
        self.assertEqual((named["owner"], named["owner_status"]), ("Eli", "assigned"))
        self.assertEqual(volunteered["owner_status"], "ambiguous")
        self.assertIn("C4: owner downgraded from assigned to ambiguous, no passage names Eli", evidence["checks"])
        report = self.artifact(mid)
        self.assertIn("- **C1. Pat builds a dark mode.** Owner: Others 2 (verified). "
                      "The model reads Others 2 as Pat Example, which the transcript doesn't establish.", report)
        self.assertIn("Owner: Robin Sample (ambiguous). No cited passage names Robin Sample.", report)
        self.assertIn("Owner: Eli (assigned, acceptance not in the transcript).", report)

    def test_an_invented_owner_speaker_counts_as_no_speaker(self):
        mid = "EEEE8888-0000"
        self.recording(mid)
        unnamed = [{"speaker": "Others 1", "at": "4:00", "quote": "The dashboard owners will handle the alerting change"}]
        naming = [{"speaker": "Others 1", "at": "4:45", "quote": "Robin, could you check the archive job?"}]
        assigned = {"kind": "commitment", "statement": "Someone changes the alerting.", "owner_status": "assigned"}
        self.evidence_for(mid, [
            {**assigned, "owner": "Pat", "owner_speaker": "Pat", "passages": unnamed},  # a name as a label
            {**assigned, "owner": "Pat", "owner_speaker": "Others 3", "passages": unnamed},  # a label no turn has
            {**assigned, "owner": "Pat", "passages": unnamed},  # no label at all
            {**assigned, "statement": "Robin checks the archive job.", "owner": "Robin", "owner_speaker": "Others 9",
             "passages": naming},  # an invented label, but a cited turn names the owner
        ])
        self.refresh()
        evidence = json.loads(self.artifact(mid, ".json"))
        self.assertEqual([(i["owner"], i["owner_speaker"], i["owner_status"]) for i in evidence["items"]],
                         [("Pat", None, "ambiguous"), ("Pat", None, "ambiguous"), ("Pat", None, "ambiguous"),
                          ("Robin", None, "assigned")])
        self.assertTrue(all("owner_inferred" not in i for i in evidence["items"]))
        for item, label in (("C1", "Pat"), ("C2", "Others 3"), ("C4", "Others 9")):
            self.assertIn(f"{item}: dropped owner_speaker {label}, which no turn in the transcript has", evidence["checks"])
        for item in ("C1", "C2", "C3"):
            self.assertIn(f"{item}: owner downgraded from assigned to ambiguous, no passage names Pat", evidence["checks"])

    def test_an_assignment_without_the_assigner_is_ambiguous(self):
        mid = "EEEE6666-0000"
        self.recording(mid)
        self.evidence_for(mid, [{**COMMITMENT, "owner_status": "assigned",
                                 "passages": [{"speaker": "Me", "at": "2:30", "quote": "I'll write the migration note"}]}])
        self.refresh()
        [item] = json.loads(self.artifact(mid, ".json"))["items"]
        self.assertEqual(item["owner_status"], "ambiguous")

    def test_repeated_refreshes_never_duplicate_or_reprocess(self):
        mid = "FFFF6666-0000"
        self.recording(mid)
        self.evidence_for(mid, [DECISION, COMMITMENT])
        self.refresh("2026-12-18T18:00:00Z")
        commits = self.subjects()
        self.assertTrue(commits[0].startswith("meetings: Dec 18 1:00 PM: Widget report sync, Dec 18 10:00 AM: 1 decision, 1 commitment"))
        for now in ("2026-12-18T18:30:00Z", "2026-12-18T19:00:00Z"):
            result = self.refresh(now)
            self.assertEqual(result.stdout, f"meetings: unchanged, covers 2026-12-18T18:00:00Z – {now}\n" if now.endswith("18:30:00Z")
                             else f"meetings: unchanged, covers 2026-12-18T18:30:00Z – {now}\n")
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual(self.subjects(), commits)
        self.assertEqual(self.git("status", "--porcelain"), "")
        entry = self.status("meetings")
        self.assertEqual((entry["state"], entry["covers_through"]), ("fresh", "2026-12-18T19:00:00Z"))
        self.assertEqual(entry["latest_change"]["artifacts"], ["meetings/2026-12-18-1000-ffff6666.md"])

        # Changed results that yield the same evidence: the fingerprint moves, the artifact doesn't.
        self.recording(mid, results=(("02-Summary.md", SUMMARY + "\nReworded.\n"),), updated="2026-12-18T19:10:00Z")
        report = self.artifact(mid)
        result = self.refresh("2026-12-18T19:30:00Z")
        self.assertIn("meetings: unchanged", result.stdout)
        self.assertEqual(len(self.calls()), 2)
        self.assertEqual(self.artifact(mid), report)
        self.assertEqual(self.ledger()[mid]["revision"], 1)
        self.assertEqual(self.git("show", "--name-only", "--format=", "HEAD").split(), ["meetings/ledger.json"])

    def test_a_backlog_is_worked_oldest_first_and_holds_coverage(self):
        for i in range(4):
            self.recording(f"AB{i}00000-0000", created=f"2026-12-18T1{i}:00:00Z", title=f"Sync {i}")
            self.evidence_for(f"AB{i}00000-0000", [IDEA])
        first = self.refresh()
        self.assertEqual([c["meeting"] for c in self.calls()], ["AB000000-0000", "AB100000-0000", "AB200000-0000"])
        self.assertIn("covers 2026-12-17T18:00:00Z – 2026-12-18T13:00:00Z", first.stdout)
        self.assertTrue(self.status("meetings")["last_success"]["summary"].endswith("; 1 queued for the next run"))
        second = self.refresh("2026-12-18T18:30:00Z")
        self.assertEqual(self.calls()[-1]["meeting"], "AB300000-0000")
        self.assertIn("covers 2026-12-18T13:00:00Z – 2026-12-18T18:30:00Z", second.stdout)

    def test_evidence_the_model_never_saves_is_retried_then_reported(self):
        mid = "ACAC0000-0000"
        self.recording(mid)
        for attempt, now in enumerate(("2026-12-18T18:00:00Z", "2026-12-18T18:30:00Z"), 1):
            result = self.refresh(now, STUB_MEETINGS_PI="nothing")
            self.assertIn(f"– {EARLY}", result.stdout)  # coverage holds at the meeting
            self.assertEqual((self.ledger()[mid]["state"], self.ledger()[mid]["attempts"]), ("retrying", attempt))
            self.assertNotIn("gaps", self.last_result())
        result = self.refresh("2026-12-18T19:00:00Z", STUB_MEETINGS_PI="garbage")
        self.assertIn("meetings: changed, covers 2026-12-18T15:00:00Z – 2026-12-18T19:00:00Z", result.stdout)
        entry = self.ledger()[mid]
        self.assertEqual((entry["state"], entry["retry_after"]), ("failed", "2026-12-18T20:00:00Z"))
        self.assertIn("Not processed: the model couldn't produce evidence the collector could check. The collector keeps retrying.",
                      self.artifact(mid))
        gap = {"source": f"recording {mid}", "state": "failed", "since": "2026-12-18T19:00:00Z", "through": None,
               "error": "Widget report sync, Dec 18 10:00 AM: saved evidence that isn't a JSON object"}
        self.assertEqual(self.last_result()["gaps"], [gap])
        self.assert_reported_once(gap, result.stdout)
        # The runner prints gaps itself, so the summary doesn't repeat them.
        self.assertEqual(self.status("meetings")["last_success"]["summary"],
                         "Widget report sync, Dec 18 10:00 AM: not processed after 3 attempts")

        # Retried with backoff (an hour, then two), reported as a gap until it succeeds.
        report = self.artifact(mid)
        self.refresh("2026-12-18T19:30:00Z", STUB_MEETINGS_PI="nothing-reworded")
        self.assertEqual(len(self.calls()), 3)
        self.assertEqual(self.last_result()["gaps"], [gap])
        result = self.refresh("2026-12-18T20:00:00Z", STUB_MEETINGS_PI="nothing-reworded")
        self.assertEqual(len(self.calls()), 4)
        self.assertEqual(self.ledger()[mid]["retry_after"], "2026-12-18T22:00:00Z")
        # The same failure in other words is no new revision and nothing new to read; the gap carries the wording.
        self.assertIn("meetings: unchanged", result.stdout)
        self.assertEqual(self.artifact(mid), report)
        self.assertIn("couldn't read transcript.md", self.last_result()["gaps"][0]["error"])
        self.refresh("2026-12-18T21:00:00Z")
        self.assertEqual(len(self.calls()), 4)
        self.evidence_for(mid, [DECISION])
        result = self.refresh("2026-12-18T22:00:00Z")
        self.assert_no_gaps(result.stdout)
        self.assertEqual(len(self.calls()), 5)
        self.assertEqual(self.ledger()[mid]["state"], "processed")
        self.assertIn("- **D1. The widget report exports CSV and drops JSON.**", self.artifact(mid))
        self.assertNotIn("gaps", self.last_result())

    def test_a_revision_that_keeps_failing_leaves_the_earlier_evidence_marked_stale(self):
        mid = "ACAC1111-0000"
        self.recording(mid)
        self.evidence_for(mid, [DECISION])
        self.refresh("2026-12-18T18:00:00Z")
        report, data = self.artifact(mid), self.artifact(mid, ".json")
        self.recording(mid, results=(("02-Summary.md", "# Summary\n\nRegenerated.\n"),), updated="2026-12-18T18:10:00Z")
        why = "revising it failed (saved no evidence (transcript.md: permission denied)); the collector retries"
        gap = {"source": f"recording {mid}", "state": "stale", "since": "2026-12-18T18:10:00Z", "through": "2026-12-18T18:00:00Z",
               "error": f"Widget report sync, Dec 18 10:00 AM: {why}"}
        for now in ("2026-12-18T18:30:00Z", "2026-12-18T19:00:00Z", "2026-12-18T19:30:00Z"):
            result = self.refresh(now, STUB_MEETINGS_PI="nothing")
            self.assertEqual(self.last_result()["gaps"], [gap])
            self.assert_reported_once(gap, result.stdout)
        entry = self.ledger()[mid]
        self.assertEqual((entry["state"], entry["revision"], entry["attempts"]), ("failed", 1, 3))
        # The earlier evidence stands, under a note saying it's stale and why.
        self.assertEqual(self.artifact(mid, ".json"), data)
        stale = self.artifact(mid)
        note = ("**Stale.** The transcript or its generated results changed by Dec 18 1:10 PM, after this revision. "
                f"Until a new revision lands, this is the meeting as it read at Dec 18 1:00 PM: {why}.\n\n")
        self.assertIn(note, stale)
        self.assertEqual(stale.replace(note, ""), report)
        entry = self.status("meetings")
        # Its evidence landed, so the failing revision is a gap, never a window pulled back to the meeting.
        self.assertEqual(entry["covers_through"], "2026-12-18T19:30:00Z")
        self.assertEqual(entry["last_success"]["coverage"]["from"], "2026-12-18T19:00:00Z")
        self.assertNotIn("gaps", entry["last_success"]["summary"])

        self.evidence_for(mid, [DECISION, IDEA])
        self.refresh("2026-12-18T20:00:00Z")
        self.assertEqual(len(self.calls()), 4)  # backing off until 20:30
        result = self.refresh("2026-12-18T20:30:00Z")
        self.assertEqual(len(self.calls()), 5)
        self.assert_no_gaps(result.stdout)
        revised = self.artifact(mid)
        self.assertIn("Revision: 2", revised)
        self.assertNotIn("Stale", revised)
        self.assertNotIn("gaps", self.last_result())
        self.assertNotIn("stale_since", self.ledger()[mid])

    def test_adding_or_removing_a_stale_note_is_a_change_and_repeating_it_is_not(self):
        mid = "ACAC5555-0000"
        self.recording(mid)
        self.evidence_for(mid, [DECISION])
        self.refresh("2026-12-18T18:00:00Z")
        name = self.ledger()[mid]["artifact"]
        # The results change and the model saves nothing: the published evidence gains a stale note.
        self.recording(mid, results=(("02-Summary.md", SUMMARY + "\nMore.\n"),), updated="2026-12-18T18:10:00Z")
        result = self.refresh("2026-12-18T18:30:00Z", STUB_MEETINGS_PI="nothing")
        self.assertIn("meetings: changed", result.stdout)
        self.assertEqual(self.last_result()["artifacts"], [name])
        self.assertIn("**Stale.**", self.artifact(mid))
        # The same note again: nothing published changed.
        result = self.refresh("2026-12-18T19:00:00Z", STUB_MEETINGS_PI="nothing")
        self.assertIn("meetings: unchanged", result.stdout)
        self.assertEqual(self.last_result()["artifacts"], [])
        # The same evidence from the changed results: the note comes off, which is a change, once.
        result = self.refresh("2026-12-18T19:30:00Z")
        self.assertIn("meetings: changed", result.stdout)
        self.assertEqual(self.last_result()["artifacts"], [name])
        self.assertNotIn("**Stale.**", self.artifact(mid))
        self.assertIn("meetings: unchanged", self.refresh("2026-12-18T20:00:00Z").stdout)

    def test_a_revision_queued_behind_others_is_stale_until_it_lands(self):
        self.recording("AD000000-0000", created="2026-12-18T10:00:00Z", title="Old sync")
        self.evidence_for("AD000000-0000", [IDEA])
        self.refresh("2026-12-18T11:00:00Z")
        for i in range(1, 4):
            self.recording(f"AD{i}00000-0000", created=f"2026-12-18T1{i}:00:00Z", title=f"Sync {i}")
        self.recording("AD400000-0000", created="2026-12-18T14:00:00Z", title="Sync 4")
        self.recording("AD000000-0000", created="2026-12-18T10:00:00Z", title="Old sync",
                       results=(("02-Summary.md", "# Summary\n\nNew.\n"),), updated="2026-12-18T12:00:00Z")
        # Oldest first, three a run: the revisit goes first, and Sync 3 and 4 wait.
        self.refresh("2026-12-18T18:00:00Z")
        self.assertEqual([c["meeting"] for c in self.calls()][1:], ["AD000000-0000", "AD100000-0000", "AD200000-0000"])
        self.assertNotIn("gaps", self.last_result())
        self.assertEqual(self.status("meetings")["covers_through"], "2026-12-18T13:00:00Z")
        # Changed again, behind three older recordings: it waits stale, without holding coverage.
        self.recording("AD000000-0000", created="2026-12-18T10:00:00Z", title="Old sync",
                       results=(("02-Summary.md", "# Summary\n\nNewer.\n"),), updated="2026-12-18T18:10:00Z")
        for i in range(5, 8):
            self.recording(f"AD{i}00000-0000", created=f"2026-12-18T0{i}:00:00Z", title=f"Early {i}")
        self.refresh("2026-12-18T18:30:00Z")
        self.assertEqual([c["meeting"] for c in self.calls()][4:], ["AD500000-0000", "AD600000-0000", "AD700000-0000"])
        self.assertEqual({self.ledger()[m]["state"] for m in ("AD000000-0000", "AD300000-0000", "AD400000-0000")}, {"queued"})
        self.assertEqual([(g["state"], g["error"]) for g in self.last_result()["gaps"]],
                         [("stale", "Old sync, Dec 18 5:00 AM: its new revision is queued for the next run")])
        self.assertIn("**Stale.**", self.artifact("AD000000-0000"))
        self.assertEqual(self.status("meetings")["covers_through"], "2026-12-18T13:00:00Z")  # Sync 3 holds it
        self.refresh("2026-12-18T19:00:00Z")
        self.assertEqual([c["meeting"] for c in self.calls()][7:], ["AD000000-0000", "AD300000-0000", "AD400000-0000"])
        self.assertNotIn("gaps", self.last_result())
        self.assertNotIn("**Stale.**", self.artifact("AD000000-0000"))
        self.assertEqual(self.status("meetings")["covers_through"], "2026-12-18T19:00:00Z")

    def test_malformed_evidence_is_checked_not_trusted(self):
        mid = "ACAC2222-0000"
        self.recording(mid)
        write(self.evidence / f"{mid}.json", json.dumps({"items": [
            {"kind": "decision", "statement": "Shape is wrong", "passages": {"speaker": "Me"}, "links": "x", "topics": 3},
            {"kind": "verdict", "statement": "Unknown kind", "passages": DECISION["passages"]},
            "not an item"], "unsupported": {"claim": "x"}}))
        self.assertEqual(self.refresh().returncode, 0)
        evidence = json.loads(self.artifact(mid, ".json"))
        self.assertEqual(evidence["items"], [])
        self.assertEqual([u["claim"] for u in evidence["unsupported"]], ["Shape is wrong"])
        self.assertIn("item 2: dropped, no statement or an unknown kind 'verdict'", evidence["checks"])
        self.assertIn("Nothing decided, committed to, floated or left open.", self.artifact(mid))
        self.assertEqual(self.status("meetings")["last_attempt"]["result"], "changed")  # its artifact was written, though empty

    def test_a_deleted_pending_recording_is_gone_and_holds_nothing(self):
        mid = "ACAC3333-0000"
        folder = self.recording(mid, turns=None, results=None)
        self.refresh("2026-12-18T16:00:00Z")
        shutil.rmtree(folder)
        result = self.refresh("2026-12-18T16:30:00Z")
        self.assertIn("covers 2026-12-18T15:00:00Z – 2026-12-18T16:30:00Z", result.stdout)
        self.assertEqual(self.ledger()[mid]["state"], "gone")

    def test_a_recording_without_a_transcript_after_a_day_is_reported(self):
        mid = "ADAD0000-0000"
        self.recording(mid, created="2026-12-17T15:00:00Z", turns=None, results=None)
        self.refresh("2026-12-17T16:00:00Z")
        result = self.refresh("2026-12-18T16:00:00Z")
        self.assertIn("meetings: changed", result.stdout)
        self.assertIn("No transcript: MacParakeet still had no transcript 24 hours after it began.", self.artifact(mid))
        self.assertEqual(self.ledger()[mid]["state"], "stalled")
        commits = self.subjects()
        self.assertIn("covers 2026-12-18T16:00:00Z – 2026-12-18T16:30:00Z", self.refresh("2026-12-18T16:30:00Z").stdout)
        self.assertEqual(self.subjects(), commits)

    def test_a_stalled_recording_whose_transcript_arrives_weeks_later_is_still_processed(self):
        mid = "ADAD1111-0000"
        self.recording(mid, created="2026-12-17T15:00:00Z", turns=None, results=None)
        self.refresh("2026-12-17T16:00:00Z")
        self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual(self.ledger()[mid]["state"], "stalled")
        self.recording(mid, created="2026-12-17T15:00:00Z", updated="2027-01-30T15:00:00Z")
        self.evidence_for(mid, [DECISION])
        result = self.refresh("2027-01-30T16:00:00Z")  # past the 30-day horizon for finished recordings
        self.assertIn("meetings: changed", result.stdout)
        self.assertEqual(self.ledger()[mid]["state"], "processed")
        self.assertIn("## Decisions", self.artifact(mid))

    def test_a_deleted_stalled_recording_is_gone(self):
        mid = "ADAD2222-0000"
        folder = self.recording(mid, created="2026-12-17T15:00:00Z", turns=None, results=None)
        self.refresh("2026-12-17T16:00:00Z")
        self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual(self.ledger()[mid]["state"], "stalled")
        shutil.rmtree(folder)
        self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(self.ledger()[mid]["state"], "gone")
        self.refresh("2027-01-30T16:00:00Z")  # finished, so it leaves the ledger once the horizon passes
        self.assertNotIn(mid, self.ledger())

    def test_pi_crash_lands_nothing(self):
        self.recording("AEAE0000-0000")
        result = self.refresh(STUB_MEETINGS_PI="crash")
        self.assertIn("meetings: failed: exit 3", result.stdout)
        self.assertIn("pi exited 1 on AEAE0000-0000", result.stdout)
        self.assertEqual(self.subjects()[0], "seed")

    def test_a_run_whose_tools_never_loaded_lands_nothing(self):
        self.recording("AFAF0000-0000")
        result = self.refresh(STUB_MEETINGS_PI="notools")
        self.assertIn("did not load, so the model had no tools; discarding this run", result.stdout)
        self.assertEqual(self.subjects()[0], "seed")

    def test_an_unreadable_recording_is_a_failure_not_an_unchanged_window(self):
        folder = self.recording("BABA0000-0000")
        (folder / "manifest.json").write_text("{")
        os.utime(folder / "manifest.json", (time.time() - 3600, time.time() - 3600))
        result = self.cli("refresh", "meetings", WORKBENCH_INTEL_NOW=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                          WORKBENCH_INTEL_MEETINGS_LOOKBACK_HOURS="1000000")
        self.assertIn("meetings: failed", result.stdout)
        self.assertIn("can't read a recording", result.stdout)
        self.assertEqual(self.calls(), [])

    def test_missing_recordings_are_a_failure(self):
        shutil.rmtree(self.recordings)
        result = self.refresh()
        self.assertIn("meeting recordings missing at", result.stdout)
        self.assertEqual(self.status("meetings")["state"], "unavailable")

    def test_collectors_lists_meetings(self):
        self.assertIn("meetings: Meeting evidence", self.cli("collectors").stdout)


# A fictional Hex call: Hex labels Eli's microphone You and everyone else Them.
HEX_TURNS = [
    ("Them", "00:05", "Morning. Should the widget report export CSV?"),
    ("You", "00:40", "Yes, CSV it is. I'll write the migration note by Friday."),
    ("Them", "01:10", "Great, and we'll handle the alerting change."),
    ("You", "01:30", "Thanks, talk soon."),
]
HEX_NOTES = "## Summary\n\nThe team chose CSV.\n\n_Written by a model; the transcript below has the details._"
HEX_ID = "hex-2026-12-18T1500Z"  # its start minute in UTC: 10:00 AM Eastern
HEX_COMMITMENT = {"kind": "commitment", "statement": "Eli writes the migration note by Friday.", "owner": "Eli", "owner_speaker": "You",
                  "owner_status": "verified",
                  "passages": [{"speaker": "You", "at": "00:40", "quote": "I'll write the migration note by Friday."}]}
HEX_THEIRS = {"kind": "commitment", "statement": "Eli handles the alerting change.", "owner": "Eli", "owner_speaker": "Them",
              "owner_status": "verified",
              "passages": [{"speaker": "Them", "at": "01:10", "quote": "we'll handle the alerting change."}]}


def stamp(moment):
    return datetime.fromisoformat(moment.replace("Z", "+00:00")).timestamp()


class HexMeetingsTests(MeetingsHarness):
    def setUp(self):
        super().setUp()
        self.hex = self.tmp / "Hex Meetings"
        self.hex.mkdir()
        self.store = self.tmp / "hex-store"
        # Hex writes the Mac's local time with no zone; the collector reads it as local time.
        self.env.update({"WORKBENCH_INTEL_HEX_MEETINGS_DIR": str(self.hex), "WORKBENCH_INTEL_HEX_STORE": str(self.store),
                         "TZ": "America/New_York"})

    def export(self, title="Widget report sync", local="Friday, December 18, 2026, 10:00 AM", name="2026-12-18 1000",
               duration="30:00", turns=HEX_TURNS, notes=None, attendees=("pat@example.com", "robin@example.com", "pat@example.com"),
               modified="2026-12-18T15:31:00Z"):
        lines = [f"# {title}", "", f"- **Date:** {local}", f"- **Duration:** {duration}", "- **App:** Zoom"]
        if attendees:
            lines.append("- **Attendees:** " + ", ".join(attendees))
        lines.append("")
        if notes:
            lines += ["<!-- hex:notes -->", notes, "<!-- /hex:notes -->", ""]
        lines += ["## Transcript", ""]
        for speaker, at, words in turns:
            lines += [f"**{speaker}** · {at}", words, ""]
        path = write(self.hex / f"{name} {title}.md", "\n".join(lines))
        os.utime(path, (stamp(modified), stamp(modified)))
        return path

    def held(self, created_ms, status="complete", **fields):
        manifest = {"schema_version": 1, "id": f"{created_ms}-1", "title": "Zoom call", "status": status, "created_at_ms": created_ms, **fields}
        write(self.store / manifest["id"] / "manifest.json", json.dumps(manifest))

    def test_a_hex_export_is_evidence_with_you_as_eli(self):
        path = self.export()
        self.evidence_for(HEX_ID, [HEX_COMMITMENT, HEX_THEIRS])
        result = self.refresh("2026-12-18T16:30:00Z")
        self.assertIn("meetings: changed", result.stdout)
        entry = self.ledger()[HEX_ID]
        self.assertEqual((entry["state"], entry["artifact"], entry["recorded"]),
                         ("processed", "meetings/2026-12-18-1000-hex.md", "2026-12-18T15:00:00Z"))
        [call] = self.calls()
        prompt = call["argv"][-1]
        self.assertIn('"Widget report sync", recorded Dec 18 10:00 AM Eastern (2026-12-18T15:00:00Z) by Hex.', prompt)
        self.assertIn("`You` is Eli's microphone, so it is Eli", prompt)
        self.assertIn("`Them` is everyone else", prompt)
        self.assertIn("(`Eli` for `You`, otherwise", prompt)
        self.assertIn("empty: Hex produced no summary or action items", prompt)
        material = next((self.state / "collectors/meetings/runs").iterdir()) / "material" / HEX_ID
        transcript = (material / "transcript.md").read_text()
        self.assertIn("**You · [00:40]**\n\nYes, CSV it is. I'll write the migration note by Friday.", transcript)
        self.assertNotIn(str(self.hex), transcript)
        self.assertEqual(json.loads((material / "calendar.json").read_text()),
                         {"title": "Widget report sync", "organizer": None, "invitees": ["pat", "robin"]})
        evidence = json.loads(self.artifact(HEX_ID, ".json"))
        self.assertEqual((evidence["recorder"], evidence["source"], evidence["speakers"]), ("hex", str(path), ["You", "Them"]))
        mine, theirs = evidence["items"]
        self.assertEqual((mine["owner"], mine["owner_speaker"], mine["owner_status"]), ("Eli", "You", "verified"))
        # Them is everyone but Eli, so an Eli owner on a Them turn is ambiguous.
        self.assertEqual(theirs["owner_status"], "ambiguous")
        self.assertIn("C2: owner downgraded from verified to ambiguous, owner Eli but speaker Them", evidence["checks"])
        report = self.artifact(HEX_ID)
        self.assertTrue(report.startswith("---\nRecorder: Hex\nRecording: hex-2026-12-18T1500Z\nRecorded: 2026-12-18T15:00:00Z\n"))
        self.assertIn("# Widget report sync, Dec 18 10:00 AM", report)
        self.assertIn("Speakers: You (Eli), Them.\nHex labels Eli's microphone You and all other audio Them", report)
        self.assertIn("Invited (calendar, not identified speakers): pat, robin.", report)
        self.assertNotIn("@example.com", report + json.dumps(evidence))
        self.assertEqual(self.status("meetings")["latest_change"]["summary"],
                         "Widget report sync, Dec 18 10:00 AM: 2 commitments, 1 ambiguous owner")

        # A repeat run reads it again and changes nothing.
        commits = self.subjects()
        self.assertIn("meetings: unchanged", self.refresh("2026-12-18T17:00:00Z").stdout)
        self.assertEqual((len(self.calls()), self.subjects()), (1, commits))

    def test_a_hex_export_without_notes_is_processed_at_once_and_a_late_note_or_new_title_revises_it(self):
        # Hex writes its notes, when it writes any, with the export; one without them is read from the transcript.
        self.export(modified="2026-12-18T15:31:00Z")
        self.evidence_for(HEX_ID, [HEX_COMMITMENT])
        self.refresh("2026-12-18T15:32:00Z")
        self.assertEqual((self.ledger()[HEX_ID]["state"], len(self.calls())), ("processed", 1))
        self.assertIn("Results: none, transcript only", self.artifact(HEX_ID))
        self.assertNotIn("awaiting", self.status("meetings")["last_success"]["summary"])
        self.assertEqual(self.status("meetings")["covers_through"], "2026-12-18T15:32:00Z")

        # Hex writes its notes into the export later: a revision of the same artifact.
        self.export(notes=HEX_NOTES, modified="2026-12-18T16:20:00Z")
        self.refresh("2026-12-18T16:30:00Z")
        calls = self.calls()
        self.assertEqual(len(calls), 2)
        self.assertIn("Hex's generated Notes.", calls[1]["argv"][-1])
        self.assertIn("what an earlier run saved for this meeting", calls[1]["argv"][-1])
        report = self.artifact(HEX_ID)
        self.assertIn("Results: Notes", report)
        self.assertIn("Revision: 2", report)
        files = sorted(self.git("ls-files", "meetings").split())
        self.assertEqual(files, ["meetings/2026-12-18-1000-hex.json", "meetings/2026-12-18-1000-hex.md", "meetings/ledger.json"])

        # Re-exported under its calendar title: the same start minute, so the same meeting, and nothing to redo.
        for old in self.hex.iterdir():
            old.unlink()
        self.export(title="Widget report planning", notes=HEX_NOTES, modified="2026-12-18T16:40:00Z")
        self.refresh("2026-12-18T17:00:00Z")
        self.assertEqual(len(self.calls()), 2)
        self.assertEqual(sorted(self.git("ls-files", "meetings").split()), files)

    def test_a_meeting_both_apps_recorded_is_processed_once(self):
        mid = "CAFE0000-0000"
        # MacParakeet's createdAt is the end, 10:30 AM; Hex's Date line is the start, 10:00 AM.
        self.recording(mid, created="2026-12-18T15:30:30Z", updated="2026-12-18T15:31:00Z", duration_ms=1_830_000)
        path = self.export()
        self.evidence_for(mid, [DECISION, COMMITMENT])
        result = self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual([c["meeting"] for c in self.calls()], [mid])
        ledger = self.ledger()
        self.assertEqual(ledger[HEX_ID], {"title": "Widget report sync", "recorded": "2026-12-18T15:00:00Z", "state": "duplicate",
                                          "same_as": mid, "transcript": str(path)})
        self.assertEqual(sorted(self.git("ls-files", "meetings").split()),
                         ["meetings/2026-12-18-1030-cafe0000.json", "meetings/2026-12-18-1030-cafe0000.md", "meetings/ledger.json"])
        report = self.artifact(mid)
        self.assertIn(f"Also recorded by Hex ({HEX_ID}): {path}. The same meeting, so its transcript isn't processed separately", report)
        self.assertEqual(report.count("## Commitments"), 1)
        self.assertEqual(json.loads(self.artifact(mid, ".json"))["also_recorded"],
                         [{"recorder": "hex", "recording": HEX_ID, "transcript": str(path)}])
        summary = self.status("meetings")["latest_change"]["summary"]
        self.assertIn("Widget report sync, Dec 18 10:30 AM: 1 decision, 1 commitment", summary)
        self.assertIn(f"Widget report sync, Dec 18 10:00 AM: the Hex recording of the same meeting as MacParakeet's {mid}, "
                      "joined to its evidence", summary)
        self.assert_no_gaps(result.stdout)
        commits = self.subjects()
        self.assertIn("meetings: unchanged", self.refresh("2026-12-18T17:00:00Z").stdout)
        self.assertEqual((len(self.calls()), self.subjects()), (1, commits))

    def test_a_hex_export_waits_for_macparakeet_and_joins_it(self):
        mid = "CAFE1111-0000"
        self.recording(mid, created="2026-12-18T15:00:00Z", status="recording", turns=None, results=None)
        self.export()  # no notes: it waits for MacParakeet's recording all the same
        self.refresh("2026-12-18T15:40:00Z")
        self.assertEqual((self.ledger()[HEX_ID]["waiting_for"], self.calls()), ("macparakeet", []))
        self.assertIn("1 awaiting MacParakeet's recording of the same meeting", self.status("meetings")["last_success"]["summary"])
        self.assertEqual(self.status("meetings")["covers_through"], "2026-12-18T15:00:00Z")
        self.recording(mid, created="2026-12-18T15:30:30Z", updated="2026-12-18T15:45:00Z", duration_ms=1_830_000)
        self.evidence_for(mid, [DECISION])
        self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual([c["meeting"] for c in self.calls()], [mid])
        self.assertEqual(self.ledger()[HEX_ID]["state"], "duplicate")
        self.assertIn("Also recorded by Hex", self.artifact(mid))

    def test_a_late_macparakeet_recording_joins_the_hex_evidence(self):
        mid = "CAFE2222-0000"
        self.recording(mid, created="2026-12-18T15:00:00Z", status="recording", turns=None, results=None)
        self.export(notes=HEX_NOTES)
        self.evidence_for(HEX_ID, [HEX_COMMITMENT])
        self.refresh("2026-12-18T16:40:00Z")  # past the hour a Hex export waits
        self.assertEqual([c["meeting"] for c in self.calls()], [HEX_ID])
        folder = self.recording(mid, created="2026-12-18T15:30:30Z", updated="2026-12-18T16:45:00Z", duration_ms=1_830_000)
        self.refresh("2026-12-18T17:30:00Z")
        self.assertEqual(len(self.calls()), 1)
        self.assertEqual((self.ledger()[mid]["state"], self.ledger()[mid]["same_as"]), ("duplicate", HEX_ID))
        self.assertNotIn("artifact", self.ledger()[mid])
        self.assertIn(f"Also recorded by MacParakeet ({mid}): {folder}.", self.artifact(HEX_ID))
        # Deleting the joined recording takes it off the evidence.
        shutil.rmtree(folder)
        self.refresh("2026-12-18T18:00:00Z")
        self.assertEqual(self.ledger()[mid]["state"], "gone")
        self.assertNotIn("Also recorded", self.artifact(HEX_ID))

    def test_a_macparakeet_twin_that_failed_first_joins_the_hex_evidence_when_it_succeeds(self):
        mid = "CAFE5555-0000"
        self.recording(mid, created="2026-12-18T15:30:30Z", updated="2026-12-18T15:31:00Z", duration_ms=1_830_000)
        self.export()
        for now in ("2026-12-18T16:30:00Z", "2026-12-18T17:00:00Z", "2026-12-18T17:30:00Z"):
            self.refresh(now, STUB_MEETINGS_PI="nothing")
        self.assertEqual((self.ledger()[mid]["state"], self.ledger()[HEX_ID]["state"]), ("failed", "duplicate"))
        failed = self.ledger()[mid]["artifact"]
        # MacParakeet's copy failed, so Hex's is processed on its own.
        self.evidence_for(HEX_ID, [HEX_COMMITMENT])
        self.refresh("2026-12-18T18:00:00Z")
        self.assertEqual(self.ledger()[HEX_ID]["state"], "processed")
        # MacParakeet's copy is never retried now: it joins Hex's evidence, and its failed artifact goes.
        self.evidence_for(mid, [DECISION, COMMITMENT])
        for now in ("2026-12-18T19:00:00Z", "2026-12-18T19:30:00Z"):
            self.refresh(now)
        self.assertEqual((self.ledger()[mid]["state"], self.ledger()[mid]["same_as"]), ("duplicate", HEX_ID))
        self.assertNotIn("artifact", self.ledger()[mid])
        self.assertEqual(sorted(self.git("ls-files", "meetings").split()),
                         ["meetings/2026-12-18-1000-hex.json", "meetings/2026-12-18-1000-hex.md", "meetings/ledger.json"])
        self.assertNotIn(failed, self.git("ls-files", "meetings"))
        self.assertIn(f"Also recorded by MacParakeet ({mid})", self.artifact(HEX_ID))
        self.assertEqual(len(self.calls()), 4)  # three failed attempts on MacParakeet's, one on Hex's
        self.assert_no_gaps(self.refresh("2026-12-18T20:00:00Z").stdout)

    def test_a_joined_recording_stays_named_as_long_as_the_evidence_it_joined(self):
        mid = "CAFE6666-0000"
        self.recording(mid, created="2026-12-18T15:30:30Z", updated="2026-12-18T15:31:00Z", duration_ms=1_830_000)
        self.export()
        self.refresh("2026-12-18T16:30:00Z")
        report = self.artifact(mid)
        self.assertIn("Also recorded by Hex", report)
        # Hex's start is 30 days back before MacParakeet's processing is.
        self.assertIn("meetings: unchanged", self.refresh("2027-01-17T15:45:00Z").stdout)
        self.assertEqual((self.ledger()[HEX_ID]["state"], self.artifact(mid)), ("duplicate", report))
        self.refresh("2027-01-17T17:00:00Z")  # both past the horizon: both leave the ledger together
        self.assertEqual(self.ledger(), {})

    def test_an_unfinished_hex_recording_is_examined_however_old(self):
        self.export()
        for now in ("2026-12-18T16:30:00Z", "2026-12-18T17:00:00Z", "2026-12-18T17:30:00Z"):
            self.refresh(now, STUB_MEETINGS_PI="nothing")
        self.assertEqual(self.ledger()[HEX_ID]["state"], "failed")
        for now in ("2027-01-18T12:00:00Z", "2027-01-20T12:00:00Z"):
            self.refresh(now, STUB_MEETINGS_PI="nothing")
            self.assertEqual(self.ledger()[HEX_ID]["state"], "failed")
            self.assertEqual([g["source"] for g in self.last_result()["gaps"]], [f"recording {HEX_ID}"])
        self.evidence_for(HEX_ID, [HEX_COMMITMENT])
        self.refresh("2027-01-21T12:00:00Z")
        self.assertEqual(self.ledger()[HEX_ID]["state"], "processed")

    def test_a_clip_made_as_a_hex_recording_wraps_up_neither_holds_nor_joins_it(self):
        # A 65-minute standup from 10:04 AM; Hex records until it is stopped, at 11:09:02. A 43-second MacParakeet clip
        # of something else starts at 11:08:18, inside it, and ends at 11:09:01, as Hex writes its export.
        standup, clip = "hex-2026-12-22T1504Z", "CAFE9999-0000"
        self.recording(clip, created="2026-12-22T16:08:18Z", title="Player card flyout", status="recording", turns=None,
                       results=None)
        self.export(title="Widget standup", local="Tuesday, December 22, 2026, 10:04 AM", name="2026-12-22 1004",
                    duration="65:02", modified="2026-12-22T16:09:02Z")
        self.evidence_for(standup, [HEX_COMMITMENT])
        self.evidence_for(clip, [DECISION])
        # The clip is still recording, but it isn't the standup: the standup's evidence lands now.
        self.refresh("2026-12-22T16:09:10Z")
        self.assertEqual([c["meeting"] for c in self.calls()], [standup])
        self.assertEqual(self.ledger()[standup]["state"], "processed")
        self.assertEqual(self.ledger()[clip]["waiting_for"], "recording")
        # The clip finishes and is processed on its own; neither recording joins the other.
        self.recording(clip, created="2026-12-22T16:09:01Z", title="Player card flyout", updated="2026-12-22T16:09:20Z",
                       duration_ms=42_801)
        self.refresh("2026-12-22T16:13:00Z")
        self.assertEqual([c["meeting"] for c in self.calls()], [standup, clip])
        ledger = self.ledger()
        self.assertEqual((ledger[standup]["state"], ledger[clip]["state"]), ("processed", "processed"))
        self.assertNotIn("Also recorded", self.artifact(standup) + self.artifact(clip))

    def test_unrelated_meetings_from_both_apps_are_both_processed(self):
        self.recording("CAFE3333-0000", created="2026-12-18T14:30:00Z", duration_ms=1_800_000)  # 9:00 – 9:30 AM
        self.export()  # 10:00 – 10:30 AM
        self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(sorted(c["meeting"] for c in self.calls()), ["CAFE3333-0000", HEX_ID])

    def test_an_unreadable_hex_folder_is_a_gap_and_keeps_what_it_had(self):
        self.export()
        self.refresh("2026-12-18T16:30:00Z")
        self.recording("CAFE4444-0000", created="2026-12-18T16:40:00Z", duration_ms=600_000)
        self.hex.chmod(0)  # as macOS does to a scheduled run without access to Documents
        try:
            result = self.refresh("2026-12-18T17:00:00Z")
            gap = {"source": "Hex recordings", "state": "failed", "since": "2026-12-18T17:00:00Z", "through": "2026-12-18T16:30:00Z",
                   "error": f"can't read Hex meetings at {self.hex}: Permission denied"}
            self.assertEqual(self.last_result()["gaps"], [gap])
            self.assert_reported_once(gap, result.stdout)
            self.assertEqual(self.ledger()[HEX_ID]["state"], "processed")  # not gone: its folder just couldn't be read
            self.assertEqual(self.ledger()["CAFE4444-0000"]["state"], "processed")
            self.assertIn("meetings: unchanged", self.refresh("2026-12-18T17:30:00Z").stdout)
            self.assertEqual(self.last_result()["gaps"], [gap])  # still failing since 17:00
        finally:
            self.hex.chmod(0o755)
        result = self.refresh("2026-12-18T18:00:00Z")
        self.assert_no_gaps(result.stdout)
        self.assertNotIn("unread", json.loads(self.git("show", "HEAD:meetings/ledger.json")))

    def test_a_hex_folder_whose_existence_is_refused_is_a_gap_not_empty(self):
        # macOS privacy refuses even a stat inside ~/Documents; Path.is_dir would read that as no folder.
        locked = self.tmp / "Documents"
        exports = locked / "Hex Meetings"
        exports.mkdir(parents=True)
        self.held(int(stamp("2026-12-18T15:00:00Z") * 1000), ended_at_ms=int(stamp("2026-12-18T15:30:00Z") * 1000))
        locked.chmod(0)
        try:
            self.refresh("2026-12-18T16:30:00Z", WORKBENCH_INTEL_HEX_MEETINGS_DIR=str(exports))
        finally:
            locked.chmod(0o755)
        [gap] = self.last_result()["gaps"]
        self.assertEqual((gap["source"], gap["error"]), ("Hex recordings", f"can't read Hex meetings at {exports}: Permission denied"))

    def test_a_hex_recording_without_an_export_holds_coverage_then_stalls(self):
        start_ms = int(stamp("2026-12-18T15:00:20Z") * 1000)
        self.held(start_ms, status="recording")
        self.refresh("2026-12-18T15:20:00Z")
        self.assertEqual(self.ledger()[HEX_ID]["waiting_for"], "recording")
        self.assertEqual(self.status("meetings")["covers_through"], "2026-12-18T15:00:00Z")
        self.held(start_ms, ended_at_ms=start_ms + 1_800_000, export_error="disk full")
        result = self.refresh("2026-12-19T15:10:00Z")
        self.assertIn("meetings: changed", result.stdout)
        self.assertEqual(self.ledger()[HEX_ID]["state"], "stalled")
        self.assertIn("No transcript: Hex still had no transcript 24 hours after it began.", self.artifact(HEX_ID))
        # The export lands after all: the same meeting, processed.
        self.export(notes=HEX_NOTES, modified="2026-12-19T16:00:00Z")
        self.refresh("2026-12-19T16:30:00Z")
        self.assertEqual((self.ledger()[HEX_ID]["state"], self.ledger()[HEX_ID]["artifact"]),
                         ("processed", "meetings/2026-12-18-1000-hex.md"))

    def test_a_hex_meeting_before_the_last_coverage_is_still_collected(self):
        self.refresh("2026-12-18T18:00:00Z")
        self.assertEqual(self.status("meetings")["covers_through"], "2026-12-18T18:00:00Z")
        # Exports that predate this collector reading Hex: within the ledger's window, so collected.
        self.export()
        self.export(title="Last week", local="Friday, December 11, 2026, 10:00 AM", name="2026-12-11 1000",
                    modified="2026-12-11T15:31:00Z")
        self.refresh("2026-12-18T18:30:00Z")
        self.assertEqual([c["meeting"] for c in self.calls()], [HEX_ID])  # Dec 11 predates the ledger's window
        self.assertEqual(self.ledger()[HEX_ID]["state"], "processed")

    def test_hex_alone_is_enough_when_macparakeet_is_missing(self):
        shutil.rmtree(self.recordings)
        self.export()
        result = self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(self.ledger()[HEX_ID]["state"], "processed")
        gap = self.last_result()["gaps"][0]
        self.assertEqual((gap["source"], gap["state"]), ("MacParakeet recordings", "failed"))
        self.assertIn("MacParakeet recordings missing at", result.stdout)


# Stands in for pi-roster: prints $ROSTER_FIXTURE, or fails per $ROSTER_FAIL.
STUB_ROSTER = """#!/bin/sh
echo roster >> "$ROSTER_CALLS"
[ -n "$ROSTER_FAIL" ] && { echo "pi-roster: $ROSTER_FAIL" >&2; exit 1; }
cat "$ROSTER_FIXTURE"
"""

# Stands in for ghp: `ghp pr status <urls...> --consumer agent-status`, from $GHP_FIXTURE.
STUB_GHP = """#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
if args == ["whoami", "--consumer", "agent-status"]:
    # ghp's envelope. GHP_LOGIN=stale: a cached login whose refresh failed; empty: no login at all.
    login = os.environ.get("GHP_LOGIN")
    if login == "stale":
        envelope = {"value": {"login": "me"}, "fetchedAt": 1, "stale": True, "error": "HTTP 502"}
    elif login:
        envelope = {"value": {"login": login}, "fetchedAt": 1, "stale": False, "error": None}
    else:
        envelope = {"value": None, "fetchedAt": None, "stale": True, "error": "gh auth: not logged in"}
    print(json.dumps(envelope)); sys.exit(0)
assert args[:2] == ["pr", "status"] and args[-2:] == ["--consumer", "agent-status"], args
urls = args[2:-2]
with open(os.environ["GHP_CALLS"], "a") as calls:
    calls.write(" ".join(urls) + "\\n")
prs = json.load(open(os.environ["GHP_FIXTURE"]))
print(json.dumps([{"value": prs[u]} if u in prs else {"error": "not found"} for u in urls]))
"""

# Stands in for `gh run view <id> -R <repo> --json ...`, from $GH_RUNS.
STUB_GH = """#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ["GH_CALLS"], "a") as calls:
    calls.write(" ".join(args[:4]) + "\\n")
runs = json.load(open(os.environ["GH_RUNS"]))
key = args[4] + "/" + args[2] if args[:2] == ["run", "view"] and args[3] == "-R" else None
if key not in runs:
    print("not found", file=sys.stderr); sys.exit(1)
print(json.dumps(runs[key]))
"""

NOW_MS = int(datetime(2026, 12, 18, 18, 0, tzinfo=timezone.utc).timestamp() * 1000)
MINUTE_MS = 60_000
CORE = "core-here"


def pr(number, state="OPEN", pending=(), failed=(), reviews=(), mergeable="MERGEABLE", author="someone"):
    checks = [{"name": n, "bucket": "pending", "startedAt": "2026-12-18T17:50:00Z"} for n in pending]
    checks += [{"name": n, "bucket": "fail", "state": "FAILURE"} for n in failed]
    return {"url": f"https://github.com/o/r/pull/{number}", "number": number, "state": state, "isDraft": False,
            "author": {"login": author}, "mergeable": mergeable, "checks": checks,
            "reviews": [{"author": {"login": r}, "state": "APPROVED"} for r in reviews], "reviewRequests": [],
            "updatedAt": "2026-12-18T17:00:00Z", "mergedAt": None}


class AgentStatusTests(Harness):
    """The agent-status collector against a synthetic roster, transcripts and GitHub."""

    def setUp(self):
        super().setUp()
        self.env["WORKBENCH_INTEL_COLLECTORS_DIR"] = str(REAL_COLLECTORS)
        self.sessions_dir = self.tmp / "sessions"
        self.watch_dir = self.tmp / "pr-watch"
        self.chief_dir = self.tmp / "chief"
        self.fixtures = self.tmp / "fixtures"
        self.env.update({
            "WORKBENCH_INTEL_PI_ROSTER": str(write(self.bin / "pi-roster", STUB_ROSTER, 0o755)),
            "ROSTER_FIXTURE": str(self.fixtures / "roster.json"),
            "ROSTER_CALLS": str(self.tmp / "roster.calls"),
            "GHP_FIXTURE": str(self.fixtures / "prs.json"),
            "GHP_CALLS": str(self.tmp / "ghp.calls"),
            "GH_RUNS": str(self.fixtures / "runs.json"),
            "GH_CALLS": str(self.tmp / "gh.calls"),
            "PI_PR_WATCH_STATE_DIR": str(self.watch_dir),
            "PI_CHIEF_OF_STAFF_STATE_DIR": str(self.chief_dir),
            "GHP_LOGIN": "me",
        })
        write(self.bin / "ghp", STUB_GHP, 0o755)
        write(self.bin / "gh", STUB_GH, 0o755)
        # A model must never start: this pi records that it was called.
        write(self.bin / "pi", f"#!/bin/sh\ntouch {self.tmp / 'pi-was-called'}\nexit 1\n", 0o755)
        self.prs = {}
        self.runs_fixture = {}
        self.machines = []
        self.roster_sessions = []
        self.next_id = 0
        self.unconfirmed = []

    # --- fixture builders ---

    def transcript(self, name, *texts, user_last=False):
        """A session file whose active branch ends with these assistant texts."""
        session_id = f"{name}-0000-4000-8000-000000000000"
        path = self.sessions_dir / f"2026-12-18T12-00-00-000Z_{session_id}.jsonl"
        entries = [{"type": "session", "id": session_id, "timestamp": "2026-12-18T17:00:00Z", "cwd": "/w"}]
        parent = None
        for n, text in enumerate(texts):
            entries.append({"type": "message", "id": f"{name}-m{n}", "parentId": parent, "timestamp": f"2026-12-18T17:{10 + n:02d}:00Z",
                            "message": {"role": "assistant", "content": [{"type": "text", "text": text}]}})
            parent = f"{name}-m{n}"
        if user_last:
            entries.append({"type": "message", "id": f"{name}-u", "parentId": parent, "timestamp": "2026-12-18T17:40:00Z",
                            "message": {"role": "user", "content": "go on"}})
        write(path, "\n".join(json.dumps(e) for e in entries) + "\n")
        return session_id, path, parent

    def session(self, name, *texts, role="independent", state="idle", turn=1, idle_minutes=5, unseen=False, tab=None,
                prs=(), questions=(), orchestration=None, orchestrator=None, workers=(), machine=None, title=None,
                settled=None, pending_reports=0, warnings=(), hands_on=None):
        session_id, path, last = self.transcript(name, *texts)
        terminal = f"t{len(self.roster_sessions) + 1}"
        local = machine is None
        machine_id = CORE if local else machine
        address = terminal if local else f"{machine}/{terminal}"
        row = {
            "id": f"{machine_id}/{terminal}",
            "session": {"key": f"{machine_id}/{session_id}", "id": session_id, "file": str(path)},
            "machine": {"name": machine, "id": machine_id, "local": local},
            "terminal": address,
            "this": False,
            "role": role,
            "orchestration": orchestration,
            "orchestrator": orchestrator,
            "workers": list(workers),
            "ticket": None,
            "status": {"state": state, "message": title, "unseen": unseen, "since_ms": NOW_MS - idle_minutes * MINUTE_MS, "turn": turn},
            "title": title,
            "cwd": f"/w/{name}",
            "place": {"workspace": "synthetic", "tab": tab or name},
            "route": {"terminal": address, "space_id": "sp1", "tab_id": f"tb-{name}", "pane_id": f"pa-{name}"},
            "prs": list(prs),
            "sha": None,
            "paused": False,
            "questions": [{"id": f"q-{name}", "question": q, "asked_ms": NOW_MS - 15 * MINUTE_MS, "store": "s"} for q in questions],
            "warnings": list(warnings),
        }
        if hands_on is not None:
            row["hands_on"] = hands_on
        self.roster_sessions.append(row)
        state_file = {}
        if role == "worker":
            state_file["latestWorkerSettlement"] = {"assistantEntryId": last if settled else "an-older-entry", "response": "x"}
        if pending_reports:
            state_file["pendingWorkerSettlements"] = [{"id": n} for n in range(pending_reports)]
        if state_file:
            write(self.watch_dir / ".sessions" / f"{session_id}.json", json.dumps(state_file))
        return row

    def save_fixtures(self, complete=None):
        machines = [{"name": None, "id": CORE, "host": "here", "local": True, "state": "connected", "why": None,
                     "since_ms": None, "sessions_known": True, "layout": "read"}] + self.machines
        known = {m["id"] for m in machines if m["sessions_known"]}
        roster = {"version": 1, "generated_ms": NOW_MS, "machines": machines,
                  "complete": all(m["sessions_known"] for m in machines) if complete is None else complete,
                  "sessions": [s for s in self.roster_sessions if s["machine"]["id"] in known],
                  "orchestrations": {}, "unconfirmed": self.unconfirmed}
        write(self.fixtures / "roster.json", json.dumps(roster))
        write(self.fixtures / "prs.json", json.dumps(self.prs))
        write(self.fixtures / "runs.json", json.dumps(self.runs_fixture))

    def standard_roster(self, worker_idle=45):
        """Sessions in each role and state, and the Chief."""
        self.prs = {"https://github.com/o/r/pull/7": pr(7), "https://github.com/o/r/pull/8": pr(8, state="MERGED")}
        self.session("aaaaaaaa", "Migration is ready. Should I ship it now?", state="done", unseen=True, tab="ship")
        self.session("bbbbbbbb", "Waiting on the popup.", tab="ask", questions=["Which cache size?"])
        orchestrator = self.session("cccccccc", "Worker started.", role="orchestrator", orchestration="orch-1",
                                    idle_minutes=40, tab="orchestrate", workers=[f"{CORE}/t4"])
        self.session("dddddddd", "CI still fails on lint; stopping here.", role="worker", orchestration="orch-1",
                     orchestrator=orchestrator["id"], idle_minutes=worker_idle, tab="worker", prs=["o/r#7"], settled=False)
        self.session("eeeeeeee", "Done. Want me to remove the worktree and delete the backup?", tab="tidy")
        self.session("ffffffff", "Merged in https://github.com/o/r/pull/8.", tab="merged")
        self.session("99999999", "Halfway.", state="working", tab="busy", title="Refactor the parser")
        self.session("11111111", "Its orchestrator closed.", role="worker", orchestration="orch-gone", tab="orphan", settled=True)
        chief = self.session("22222222", "What next?", tab="chief")
        write(self.chief_dir / "owner.json", json.dumps({"version": 1, "address": "chief-of-staff", "predecessors": [],
                                                         "owner": {"sessionId": chief["session"]["id"], "sessionFile": "x", "since": 1}}))
        self.save_fixtures()

    # --- reading results ---

    def artifact(self):
        return json.loads((self.workbench / "agents/status.json").read_text())

    def places(self):
        return {i["place"] for i in self.artifact()["items"]}

    def item(self, place):
        return next(i for i in self.artifact()["items"] if i.get("place") == place)

    def pr_item(self, label):
        return next(p for p in self.artifact()["prs"] if p["pr"] == label)

    def result(self):
        """The result.json the last landed run wrote."""
        roster = Path(self.status("agent-status")["last_success"]["sources"][-1])
        return json.loads((roster.parent / "result.json").read_text())

    def calls(self, name):
        path = Path(self.env[f"{name}_CALLS"])
        return path.read_text().splitlines() if path.exists() else []

    # --- tests ---

    def test_every_live_session_is_recorded_with_its_facts_and_the_chief_is_left_out(self):
        self.standard_roster()
        result = self.cli("refresh", "agent-status")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout, "agent-status: changed, covers 2026-12-18T18:00:00Z – 2026-12-18T18:00:00Z; "
                                        "agents/status.md, agents/status.json\n")
        self.assertEqual(self.places(), {f"synthetic / {t}" for t in ("ship", "ask", "orchestrate", "worker", "tidy", "merged", "busy", "orphan")})
        # Facts only: no bucket, reason, attention or guess at what a message asks.
        for entry in self.artifact()["items"] + self.artifact()["prs"]:
            self.assertFalse({"bucket", "reasons", "attention", "asks", "offers_tidy_up"} & set(entry), entry)
        ship = self.item("synthetic / ship")
        self.assertEqual((ship["key"], ship["role"], ship["running"]), (f"session:{CORE}/t1", "independent", True))
        self.assertEqual(ship["status"], {"state": "done", "since": "2026-12-18T17:55:00Z", "unseen": True})
        self.assertEqual(ship["said"], {"at": "2026-12-18T17:10:00Z", "excerpt": "Migration is ready. Should I ship it now?"})
        self.assertEqual(ship["route"]["terminal"], "t1")
        self.assertEqual(self.item("synthetic / ask")["questions"], [{"asked": "2026-12-18T17:45:00Z", "question": "Which cache size?"}])
        worker = self.item("synthetic / worker")
        self.assertEqual(worker["orchestrator"], {"session": f"{CORE}/t3", "place": "synthetic / orchestrate", "state": "idle"})
        self.assertEqual(worker["delivery"], {"last_turn_reached_orchestrator": False})
        self.assertEqual((worker["prs"], worker["sources"][1]), (["o/r#7"], "https://github.com/o/r/pull/7"))
        orphan = self.item("synthetic / orphan")
        self.assertEqual((orphan["orchestration"], orphan.get("orchestrator")), ("orch-gone", None))
        self.assertEqual(self.item("synthetic / orchestrate")["workers"], 1)
        self.assertEqual(self.item("synthetic / busy")["said"]["excerpt"], "Halfway.")  # a working session's words too
        self.assertEqual(self.item("synthetic / merged")["prs"], ["o/r#8"])
        open_pr = self.pr_item("o/r#7")
        self.assertEqual({k: open_pr[k] for k in ("key", "state", "author", "mergeable", "human_reviews", "checks", "sessions")},
                         {"key": "pr:o/r#7", "state": "OPEN", "author": "someone", "mergeable": "MERGEABLE", "human_reviews": {},
                          "checks": {"passed": 0, "failed": [], "pending": []}, "sessions": [f"{CORE}/t4"]})
        self.assertEqual(self.pr_item("o/r#8")["state"], "MERGED")
        self.assertEqual(self.artifact()["github_login"], "me")

        markdown = (self.workbench / "agents/status.md").read_text()
        self.assertIn("as of Dec 18 1:00 PM", markdown)
        self.assertIn("Machines: this machine read. GitHub login: me.", markdown)
        self.assertIn("- **synthetic / ask** (independent, idle since Dec 18 12:55 PM): open question since Dec 18 12:45 PM: Which cache size?", markdown)
        self.assertIn("orchestrator synthetic / orchestrate (idle); its last turn isn't recorded as reaching its orchestrator; orchestration orch-1; PRs o/r#7", markdown)
        self.assertIn("- **o/r#7** (open; by someone; no human reviews), in synthetic / worker.", markdown)
        self.assertNotIn("Needs you", markdown)
        self.assertNotIn("chief", markdown)

        self.assertEqual(self.subjects()[0], "agents: status at Dec 18 1:00 PM")
        self.assertEqual(sorted(self.git("show", "--name-only", "--format=", "HEAD").split()), ["agents/status.json", "agents/status.md"])
        self.assertEqual(self.status("agent-status")["latest_change"]["summary"], "8 sessions (1 done, 6 idle, 1 working); 2 PRs")
        self.assertEqual(self.calls("GHP"), ["https://github.com/o/r/pull/7 https://github.com/o/r/pull/8"])
        self.assertFalse((self.tmp / "pi-was-called").exists())

    def test_an_unchanged_roster_rereads_no_transcript_and_lands_nothing(self):
        self.standard_roster()
        self.cli("refresh", "agent-status")
        commits = self.subjects()
        first = self.artifact()
        # Same status and turn: a different transcript must not be read.
        _, path, _ = self.transcript("aaaaaaaa", "Shipped it.")
        result = self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:10:00Z")
        self.assertEqual(result.stdout, "agent-status: unchanged, covers 2026-12-18T18:00:00Z – 2026-12-18T18:10:00Z\n")
        self.assertEqual(self.subjects(), commits)
        self.assertEqual(self.artifact(), first)
        self.assertEqual(len(self.calls("GHP")), 1)
        log = (Path(self.status("agent-status")["last_success"]["sources"][-1]).parent / "output.log").read_text()
        self.assertIn("reread 0 of 8 sessions, 0 PRs", log)

        # Its turn moves: only it is read again, and what it now says is a change.
        self.roster_sessions[0]["status"]["turn"] = 2
        self.save_fixtures()
        result = self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:20:00Z")
        self.assertIn("agent-status: changed", result.stdout)
        ship = self.item("synthetic / ship")
        self.assertEqual(ship["said"]["excerpt"], "Shipped it.")
        self.assertEqual((ship["first_seen"], ship["changed"]), ("2026-12-18T18:00:00Z", "2026-12-18T18:20:00Z"))
        ask = self.item("synthetic / ask")
        self.assertEqual((ask["first_seen"], ask["changed"]), ("2026-12-18T18:00:00Z", "2026-12-18T18:00:00Z"))
        self.assertIn("(seen since Dec 18 1:00 PM, changed Dec 18 1:20 PM)", (self.workbench / "agents/status.md").read_text())

    def test_open_prs_are_read_again_after_thirty_minutes_and_finished_ones_are_not(self):
        self.standard_roster()
        self.cli("refresh", "agent-status")
        self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:20:00Z")
        self.assertEqual(len(self.calls("GHP")), 1)
        self.prs["https://github.com/o/r/pull/7"] = pr(7, reviews=["reviewer"])
        self.save_fixtures()
        self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:30:00Z")
        self.assertEqual(self.calls("GHP")[1:], ["https://github.com/o/r/pull/7"])
        reviewed = self.pr_item("o/r#7")
        self.assertEqual((reviewed["human_reviews"], reviewed["changed"]), ({"reviewer": "APPROVED"}, "2026-12-18T18:30:00Z"))

    def test_delivery_is_recorded_as_pr_watch_shows_it_and_time_alone_changes_nothing(self):
        orchestrator = self.session("cccccccc", "Waiting.", role="orchestrator", orchestration="orch-1", idle_minutes=1,
                                    tab="orchestrate", pending_reports=2)
        common = {"role": "worker", "orchestration": "orch-1", "orchestrator": orchestrator["id"], "idle_minutes": 1}
        self.session("dddddddd", "Which cache size should I use?", tab="asks", settled=False, **common)
        self.session("eeeeeeee", "Done.", tab="done", settled=True, **common)
        self.save_fixtures()
        self.cli("refresh", "agent-status")
        self.assertEqual(self.item("synthetic / orchestrate")["delivery"], {"queued_worker_reports": 2})
        self.assertEqual(self.item("synthetic / asks")["delivery"], {"last_turn_reached_orchestrator": False})
        self.assertEqual(self.item("synthetic / done")["delivery"], {"last_turn_reached_orchestrator": True})
        # An hour later with nothing new: no threshold turns waiting into news.
        result = self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T19:00:00Z")
        self.assertIn("agent-status: unchanged", result.stdout)

    def test_a_worker_without_a_roster_link_says_only_what_the_roster_says(self):
        standby = "several terminals label its orchestration as orchestrator; one is on standby"
        self.session("dddddddd", "Done.", role="worker", orchestration="orch-1", tab="standby", warnings=[standby])
        self.session("eeeeeeee", "Done.", role="worker", orchestration="orch-2", tab="remote-owner")
        self.machines = [{"name": "vps", "id": "vps", "host": "vps-host", "local": False, "state": "unreachable", "why": "ssh: timed out",
                          "since_ms": NOW_MS, "sessions_known": False, "layout": None}]
        self.save_fixtures()
        self.cli("refresh", "agent-status")
        for place in ("synthetic / standby", "synthetic / remote-owner"):
            self.assertNotIn("orchestrator", self.item(place))  # the link is unknown, not absent
        self.assertEqual(self.item("synthetic / standby")["warnings"], [standby])
        markdown = (self.workbench / "agents/status.md").read_text()
        self.assertIn(f"orchestration orch-1; {standby}", markdown)
        self.assertNotIn("no live orchestrator", markdown)
        self.assertNotIn("orchestrator isn't running", markdown)

    def test_a_linked_run_is_recorded_with_its_waiting_jobs(self):
        self.session("aaaaaaaa", "Deploy started: https://github.com/o/r/actions/runs/55", tab="deploy")
        self.runs_fixture = {"o/r/55": {"url": "https://github.com/o/r/actions/runs/55", "status": "waiting", "conclusion": "",
                                       "workflowName": "Deploy", "jobs": [{"name": "prod", "status": "waiting"}]}}
        self.save_fixtures()
        self.cli("refresh", "agent-status")
        self.assertEqual(self.item("synthetic / deploy")["runs"], [{"ref": "o/r/55", "url": "https://github.com/o/r/actions/runs/55",
                                                                    "workflow": "Deploy", "status": "waiting", "waiting_jobs": ["prod"]}])
        self.assertIn("run Deploy waiting, waiting for approval (prod)", (self.workbench / "agents/status.md").read_text())
        self.assertEqual(self.calls("GH"), ["run view 55 -R"])

    def test_an_unreachable_machine_keeps_its_sessions_last_known_state(self):
        self.session("aaaaaaaa", "Here.", tab="here")
        self.session("bbbbbbbb", "Need a hand.", state="blocked", title="Allow write?", machine="vps", tab="remote")
        vps = {"name": "vps", "id": "vps", "host": "vps-host", "local": False, "state": "connected", "why": None,
               "since_ms": None, "sessions_known": True, "layout": "read"}
        self.machines = [vps]
        self.save_fixtures()
        self.cli("refresh", "agent-status")
        remote = self.item("synthetic / remote (on vps)")
        self.assertEqual(remote["status"]["state"], "blocked")
        self.assertEqual(remote["unread"], "its transcript is on vps")

        self.machines = [{**vps, "state": "unreachable", "why": "ssh: timed out", "since_ms": NOW_MS + 5 * MINUTE_MS,
                          "sessions_known": False, "layout": None}]
        self.save_fixtures()
        result = self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:10:00Z")
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn("agent-status: changed", result.stdout)  # the machine's state changed
        remote = self.item("synthetic / remote (on vps)")
        self.assertEqual((remote["status"]["state"], remote["last_known"]), ("blocked", "vps has been unreachable since Dec 18 1:05 PM"))
        self.assertFalse(self.artifact()["coverage"]["complete"])
        markdown = (self.workbench / "agents/status.md").read_text()
        self.assertIn("vps unreachable since Dec 18 1:05 PM: ssh: timed out, so its sessions are unknown", markdown)
        self.assertIn("Last known state: vps has been unreachable since Dec 18 1:05 PM.", markdown)
        self.assertEqual(self.status("agent-status")["last_success"]["summary"], "2 sessions (1 blocked, 1 idle); 0 PRs; sessions on vps unknown")
        entry = self.status("agent-status")
        self.assertEqual(entry["state"], "partial")
        self.assertEqual(entry["gaps"], [{"source": "sessions on vps", "state": "failed", "error": "ssh: timed out",
                                          "since": "2026-12-18T18:05:00Z", "through": "2026-12-18T18:00:00Z"}])
        # Still down on the next run: still known only through the last run that read it.
        result = self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:20:00Z")
        self.assertIn("agent-status: unchanged", result.stdout)
        self.assertEqual(self.status("agent-status")["gaps"][0]["through"], "2026-12-18T18:00:00Z")

    def test_an_unread_roster_fails_and_the_last_artifact_ages_to_stale(self):
        self.standard_roster()
        self.cli("refresh", "agent-status")
        before = self.artifact()
        result = self.cli("refresh", "agent-status", ROSTER_FAIL="hc connect failed", WORKBENCH_INTEL_NOW="2026-12-18T18:10:00Z")
        self.assertEqual(result.returncode, 1)
        self.assertIn("agent-status: failed: exit 3: pi-roster exited 1: pi-roster: hc connect failed", result.stdout)
        self.assertEqual(self.artifact(), before)
        entry = self.status("agent-status")
        self.assertEqual((entry["state"], entry["covers_through"]), ("failing", "2026-12-18T18:00:00Z"))
        later = json.loads(self.cli("status", "agent-status", "--json", WORKBENCH_INTEL_NOW="2026-12-18T18:31:00Z").stdout)
        self.assertEqual(later["collectors"][0]["state"], "stale")

    def test_no_core_here_means_unknown_sessions_not_none(self):
        write(self.fixtures / "roster.json", json.dumps({
            "version": 1, "generated_ms": NOW_MS, "complete": False, "sessions": [], "orchestrations": {}, "unconfirmed": [],
            "machines": [{"name": None, "id": None, "host": None, "local": True, "state": "not_running",
                          "why": "no herdr-core is running here", "since_ms": None, "sessions_known": False, "layout": None}]}))
        result = self.cli("refresh", "agent-status")
        self.assertEqual(result.returncode, 1)
        self.assertIn("this machine's sessions are unknown (no herdr-core is running here)", result.stdout)
        self.assertFalse((self.workbench / "agents").exists())

    def test_a_transcript_is_read_only_from_its_tail(self):
        # An early answer, then more than the widest tail of tool output with no assistant text.
        session_id, path, _ = self.transcript("aaaaaaaa", "An early answer?")
        filler = "x" * 100_000
        with open(path, "a") as f:
            for n in range(45):
                f.write(json.dumps({"type": "message", "id": f"tool{n}", "parentId": "aaaaaaaa-m0" if n == 0 else f"tool{n - 1}",
                                    "message": {"role": "toolResult", "content": [{"type": "text", "text": filler}]}}) + "\n")
        self.session("bbbbbbbb", "Fine.", tab="big")
        self.roster_sessions[0]["session"].update({"id": session_id, "file": str(path)})
        self.save_fixtures()
        self.cli("refresh", "agent-status")
        big = self.item("synthetic / big")
        self.assertEqual((big["said"], big["unread"]), (None, "no assistant text in the last 4 MB of its transcript"))

    def test_the_cache_is_disposable_and_never_keeps_a_failed_read(self):
        self.standard_roster()
        self.cli("refresh", "agent-status")
        first = self.artifact()
        cache = self.state / "collectors/agent-status/state/cache.json"
        self.assertTrue(cache.is_file())
        cache.unlink()
        result = self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:10:00Z")
        self.assertIn("agent-status: unchanged", result.stdout)
        self.assertEqual(self.artifact(), first)
        self.assertEqual(len(self.calls("GHP")), 2)  # everything read again

    def test_a_failed_read_is_retried_on_the_next_run(self):
        row = self.session("aaaaaaaa", "Should I merge https://github.com/o/r/pull/9?", tab="ship")
        path = Path(row["session"]["file"])
        path.chmod(0)
        self.save_fixtures()  # #9 isn't in GitHub's fixture yet: its read fails
        self.cli("refresh", "agent-status")
        ship = self.item("synthetic / ship")
        self.assertEqual((ship["said"], ship["unread"]), (None, "its transcript can't be read (Permission denied)"))
        self.assertEqual(ship["unknown"], ["its transcript can't be read since Dec 18 1:00 PM; it has never been read"])

        path.chmod(0o644)  # same status and turn, so only a failed read explains a reread
        self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:05:00Z")
        self.assertEqual(self.item("synthetic / ship")["said"]["excerpt"], "Should I merge https://github.com/o/r/pull/9?")
        self.prs["https://github.com/o/r/pull/9"] = pr(9, reviews=["reviewer"])
        self.save_fixtures()
        self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:10:00Z")
        # Read once its link is known (failing), then again on the next run, not 30 minutes later.
        self.assertEqual(self.calls("GHP"), ["https://github.com/o/r/pull/9"] * 2)
        self.assertEqual(self.item("synthetic / ship")["prs"], ["o/r#9"])

    def test_a_pr_that_was_never_read_is_unknown_not_unchanged(self):
        self.session("aaaaaaaa", "Opened https://github.com/o/r/pull/9.", tab="opened")
        self.save_fixtures()  # #9 is missing from GitHub's fixture: its read fails
        result = self.cli("refresh", "agent-status")
        self.assertEqual(result.returncode, 0)  # a useful partial result lands
        self.assertIn("agent-status: changed", result.stdout)
        self.assertIn("; gaps: GitHub PR o/r#9 not found", result.stdout)
        entry = self.status("agent-status")
        self.assertEqual((entry["state"], entry["covers_through"]), ("partial", "2026-12-18T18:00:00Z"))
        self.assertEqual([g["source"] for g in entry["gaps"]], ["GitHub PR o/r#9"])
        unread = self.pr_item("o/r#9")
        self.assertEqual((unread["state"], unread["unknown"]), (None, ["o/r#9 state unknown: never read (not found; since Dec 18 1:00 PM)"]))
        self.assertEqual(self.item("synthetic / opened")["prs"], ["o/r#9"])
        markdown = (self.workbench / "agents/status.md").read_text()
        self.assertIn("- **o/r#9** (state unknown), in synthetic / opened. Unknown: o/r#9 state unknown: never read", markdown)
        self.assertEqual(self.result()["gaps"], [{"source": "GitHub PR o/r#9", "state": "failed", "error": "not found",
                                                  "since": "2026-12-18T18:00:00Z", "through": None}])
        self.assertEqual(self.status("agent-status")["last_success"]["summary"], "1 session (1 idle); 1 PR; unread: GitHub PR o/r#9")

        self.prs["https://github.com/o/r/pull/9"] = pr(9, reviews=["reviewer"])
        self.save_fixtures()
        self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:05:00Z")  # retried at once
        self.assertEqual(self.pr_item("o/r#9")["state"], "OPEN")
        self.assertNotIn("unknown", self.pr_item("o/r#9"))
        self.assertNotIn("gaps", self.result())
        entry = self.status("agent-status")
        self.assertEqual((entry["state"], entry["gaps"]), ("fresh", []))

    def test_a_failing_read_marks_the_last_good_state_as_old(self):
        self.standard_roster()
        self.cli("refresh", "agent-status")
        del self.prs["https://github.com/o/r/pull/7"]
        self.save_fixtures()
        for minute in ("40", "50"):  # past the 30-minute refresh, then the next run
            self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW=f"2026-12-18T18:{minute}:00Z")
        self.assertEqual(self.calls("GHP")[1:], ["https://github.com/o/r/pull/7"] * 2)  # retried every run
        kept = self.pr_item("o/r#7")
        self.assertEqual(kept["state"], "OPEN")  # the last good read, kept
        self.assertEqual(kept["unknown"], ["o/r#7 state as of its read at Dec 18 1:00 PM; reads failing since Dec 18 1:40 PM (not found)"])
        self.assertEqual(self.result()["gaps"], [{"source": "GitHub PR o/r#7", "state": "failed", "error": "not found",
                                                  "since": "2026-12-18T18:40:00Z", "through": "2026-12-18T18:00:00Z"}])
        self.assertIn("unread: GitHub PR o/r#7", self.status("agent-status")["last_success"]["summary"])
        line = self.cli("status", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:50:00Z").stdout
        self.assertIn("agent-status: partial", line)
        self.assertIn("gaps: GitHub PR o/r#7 not found; nothing is known from those sources after their own coverage", line)
        # Back: the next run reads it, drops the note and the gap, and is fresh again.
        self.prs["https://github.com/o/r/pull/7"] = pr(7)
        self.save_fixtures()
        self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:55:00Z")
        self.assertNotIn("unknown", self.pr_item("o/r#7"))
        self.assertEqual(self.status("agent-status")["state"], "fresh")

    def test_conflicts_and_authors_are_recorded_with_the_shared_login(self):
        self.prs = {"https://github.com/o/r/pull/7": pr(7, reviews=["reviewer"], mergeable="CONFLICTING", author="me"),
                    "https://github.com/o/r/pull/8": pr(8, reviews=["reviewer"], mergeable="CONFLICTING", author="teammate")}
        self.session("aaaaaaaa", "Rebasing.", state="working", tab="own", title="Resolve conflicts", prs=["o/r#7"])
        self.session("bbbbbbbb", "Reviewing.", tab="theirs", prs=["o/r#8"])
        self.save_fixtures()
        self.cli("refresh", "agent-status")
        self.assertEqual({p["pr"]: (p["author"], p["mergeable"]) for p in self.artifact()["prs"]},
                         {"o/r#7": ("me", "CONFLICTING"), "o/r#8": ("teammate", "CONFLICTING")})
        self.assertEqual(self.artifact()["github_login"], "me")
        self.assertIn("mergeable conflicting", (self.workbench / "agents/status.md").read_text())
        self.assertNotIn("gaps", self.result())
        # Without the shared login, it's unknown which authors it is. ghp reports that as a null
        # value, or as a stale value whose refresh failed.
        for n, login in enumerate(("", "stale")):
            self.cli("refresh", "agent-status", GHP_LOGIN=login, WORKBENCH_INTEL_NOW=f"2026-12-18T18:4{n}:00Z")
            self.assertIsNone(self.artifact()["github_login"])
            self.assertEqual([g["source"] for g in self.result()["gaps"]], ["GitHub login"])
            self.assertEqual(self.status("agent-status")["state"], "partial")
        self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:50:00Z")
        self.assertEqual(self.artifact()["github_login"], "me")
        self.assertEqual(self.status("agent-status")["state"], "fresh")

    def test_a_handoff_is_recorded_with_when_and_where_it_goes_back(self):
        self.prs = {"https://github.com/o/r/pull/7": pr(7)}
        orchestrator = self.session("cccccccc", "Worker started.", role="orchestrator", orchestration="orch-1", idle_minutes=40,
                                    tab="orchestrate")
        took = NOW_MS - 50 * MINUTE_MS
        self.session("dddddddd", "Prototype is up. Which layout do you prefer?", role="worker", orchestration="orch-1",
                     orchestrator=orchestrator["id"], idle_minutes=45, tab="prototype", prs=["o/r#7"], settled=False,
                     hands_on={"since_ms": took, "from": "orchestrator"})
        self.session("aaaaaaaa", "Draft is ready.", state="done", unseen=True, tab="form",
                     hands_on={"since_ms": took, "from": "chief-of-staff", "assignments": ["a-1"]})
        self.session("bbbbbbbb", "Trying it.", role="worker", orchestration="orch-gone", state="working", tab="detour",
                     title="Try the idea", hands_on={"since_ms": took, "from": "orchestrator"})
        self.session("eeeeeeee", "Done.", tab="plain", hands_on=None)  # null: no handoff
        self.save_fixtures()
        result = self.cli("refresh", "agent-status")
        self.assertIn("agent-status: changed", result.stdout)
        self.assertEqual(self.item("synthetic / prototype")["hands_on"],
                         {"since": "2026-12-18T17:10:00Z", "from": "orchestrator", "returns_to": "its orchestrator, synthetic / orchestrate"})
        self.assertEqual(self.item("synthetic / form")["hands_on"],
                         {"since": "2026-12-18T17:10:00Z", "from": "chief-of-staff", "returns_to": "the Chief of Staff", "assignments": ["a-1"]})
        self.assertEqual(self.item("synthetic / detour")["hands_on"]["returns_to"], "its orchestrator")
        self.assertNotIn("hands_on", self.item("synthetic / plain"))
        self.assertIn("hands-on since Dec 18 12:10 PM, goes back to the Chief of Staff (assignments a-1)",
                      (self.workbench / "agents/status.md").read_text())
        # Unchanged: nothing new to record.
        self.assertIn("agent-status: unchanged", self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:10:00Z").stdout)
        # Handed back: the label is gone, and so is the fact.
        del self.roster_sessions[1]["hands_on"]
        self.save_fixtures()
        self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:20:00Z")
        self.assertNotIn("hands_on", self.item("synthetic / prototype"))
        self.assertEqual(self.item("synthetic / prototype")["changed"], "2026-12-18T18:20:00Z")

    def test_an_exited_handoff_is_last_known_only(self):
        live = self.session("aaaaaaaa", "Still here.", tab="live", hands_on={"since_ms": NOW_MS, "from": "chief-of-staff"})
        handoff = {"since_ms": NOW_MS - 30 * MINUTE_MS, "from": "orchestrator"}
        machine = {"name": None, "id": CORE, "local": True}
        self.unconfirmed = [
            {"id": f"{CORE}/t8", "terminal": "t8", "machine": machine, "session_file": "/s/old.jsonl", "reason": "exited", "hands_on": handoff},
            {"id": f"{CORE}/t9", "terminal": "t9", "machine": machine, "session_file": live["session"]["file"], "reason": "exited",
             "hands_on": handoff},  # the same session runs live in t1
            {"id": f"{CORE}/t10", "terminal": "t10", "machine": machine, "session_file": "/s/other.jsonl", "reason": "exited"},
        ]
        self.save_fixtures()
        self.cli("refresh", "agent-status")
        exited = self.item("terminal t8")
        self.assertEqual((exited["running"], exited["route"]), (False, {"terminal": "t8"}))
        self.assertEqual(exited["hands_on"], {"since": "2026-12-18T17:30:00Z", "from": "orchestrator", "returns_to": "its orchestrator"})
        self.assertEqual(exited["last_known"], "Pi has exited in that terminal; its labels still say hands-on")
        self.assertEqual(self.places(), {"synthetic / live", "terminal t8"})
        markdown = (self.workbench / "agents/status.md").read_text()
        self.assertIn("- **terminal t8** (not running): hands-on since Dec 18 12:30 PM, goes back to its orchestrator.", markdown)
        self.assertIn("Last known state: Pi has exited in that terminal", markdown)
        self.assertEqual(self.status("agent-status")["last_success"]["summary"], "1 session (1 idle), 1 exited with a hands-on label; 0 PRs")

    def test_a_failed_reread_keeps_what_a_session_last_said_as_last_known(self):
        self.session("aaaaaaaa", "Migration is ready. Should I ship it now?", tab="ship")
        self.session("bbbbbbbb", "Done. Want me to delete the backup branches?", tab="tidy")
        self.save_fixtures()
        self.cli("refresh", "agent-status")

        # Both turns move, so both are read again, and neither transcript can be read.
        paths = [Path(r["session"]["file"]) for r in self.roster_sessions]
        for r, path in zip(self.roster_sessions, paths):
            r["status"]["turn"] = 2
            path.chmod(0)
        self.save_fixtures()
        for minute, outcome in (("10", "changed"), ("20", "unchanged")):  # a second failing run records nothing new
            result = self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW=f"2026-12-18T18:{minute}:00Z")
            self.assertEqual(result.returncode, 0, result.stdout)
            self.assertIn(f"agent-status: {outcome}", result.stdout)
            ship = self.item("synthetic / ship")
            self.assertEqual(ship["changed"], "2026-12-18T18:10:00Z")
            self.assertEqual(ship["said"]["excerpt"], "Migration is ready. Should I ship it now?")
            self.assertEqual(ship["unknown"], ["its transcript can't be read since Dec 18 1:10 PM; what it last said is as of Dec 18 1:00 PM"])
            self.assertEqual(ship["last_read"]["through"], "2026-12-18T18:00:00Z")
            entry = self.status("agent-status")
            self.assertEqual(entry["state"], "partial")
            gaps = {g["source"]: g for g in entry["gaps"]}
            self.assertEqual(gaps["transcript of synthetic / ship"], {"source": "transcript of synthetic / ship", "state": "failed",
                                                "error": "its transcript can't be read (Permission denied)",
                                                "since": "2026-12-18T18:10:00Z", "through": "2026-12-18T18:00:00Z"})

        # The cache is gone too: the last-known state comes from the artifact.
        (self.state / "collectors/agent-status/state/cache.json").unlink()
        self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:25:00Z")
        self.assertEqual(self.item("synthetic / ship")["said"]["excerpt"], "Migration is ready. Should I ship it now?")
        self.assertEqual({g["source"]: g["through"] for g in self.status("agent-status")["gaps"]},
                         {"transcript of synthetic / ship": "2026-12-18T18:00:00Z", "transcript of synthetic / tidy": "2026-12-18T18:00:00Z"})

        # Readable again: what it says now replaces the last-known state, and the gaps close.
        for path in paths:
            path.chmod(0o644)
        _, _, _ = self.transcript("aaaaaaaa", "Shipped it.")
        self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:30:00Z")
        ship = self.item("synthetic / ship")
        self.assertEqual(ship["said"]["excerpt"], "Shipped it.")
        self.assertNotIn("unknown", ship)
        self.assertNotIn("last_read", ship)
        entry = self.status("agent-status")
        self.assertEqual((entry["state"], entry["gaps"]), ("fresh", []))

    def leave_out(self, machines=None, repo_owners=()):
        """The skill's merged config.json, as `dot merge` writes it."""
        write(Path(self.env["WORKBENCH_INTEL_CONFIG"]),
              json.dumps({"leave_out": {"machines": machines or {}, "repo_owners": list(repo_owners)}}))

    def work_roster(self, work_state="connected"):
        """A local orchestrator with a local worker and a worker on work-mac, and work PRs and runs."""
        self.prs = {"https://github.com/o/r/pull/7": pr(7)}  # the work PRs can't be read here
        self.runs_fixture = {"o/r/55": {"url": "https://github.com/o/r/actions/runs/55", "status": "completed",
                                       "conclusion": "success", "workflowName": "Deploy", "jobs": []}}
        orchestrator = self.session("cccccccc", "Workers started.", role="orchestrator", orchestration="orch-1", tab="orchestrate",
                                    workers=[f"{CORE}/t2", "wm-core/t3"])
        self.session("dddddddd", "Opened https://github.com/o/r/pull/7 and https://github.com/Fanatics-Gaming/mono/pull/12; "
                     "deploy https://github.com/o/r/actions/runs/55 and https://github.com/fanatics-gaming/mono/actions/runs/66.",
                     role="worker", orchestration="orch-1", orchestrator=orchestrator["id"], tab="worker",
                     prs=["o/r#7", "fanatics-gaming/mono#11"])
        remote = self.session("eeeeeeee", "Work stuff.", role="worker", orchestration="orch-1", orchestrator=orchestrator["id"],
                              machine="wm-core", tab="work", prs=["fanatics-gaming/mono#13"])
        remote["machine"]["name"] = "work-mac"
        known = work_state == "connected"
        self.machines = [{"name": "work-mac", "id": "wm-core", "host": "work", "local": False, "state": work_state,
                          "why": None if known else "ssh: timed out", "since_ms": None if known else NOW_MS,
                          "sessions_known": known, "layout": "read" if known else None}]
        self.unconfirmed = [{"id": "wm-core/t9", "terminal": "wm-core/t9", "machine": {"name": "work-mac", "id": "wm-core", "local": False},
                             "session_file": "/s/work.jsonl", "reason": "exited", "hands_on": {"since_ms": NOW_MS, "from": "orchestrator"}}]
        self.save_fixtures()

    def test_without_a_leave_out_setting_work_machines_and_repos_are_recorded_as_before(self):
        self.work_roster()
        self.leave_out()  # the work profile's merged config: nothing left out
        self.cli("refresh", "agent-status")
        self.assertIn("synthetic / work (on work-mac)", self.places())
        self.assertEqual(self.item("synthetic / orchestrate")["workers"], 2)
        self.assertEqual({p["pr"] for p in self.artifact()["prs"]},
                         {"o/r#7", "Fanatics-Gaming/mono#12", "fanatics-gaming/mono#11", "fanatics-gaming/mono#13"})
        self.assertEqual(self.status("agent-status")["state"], "partial")  # the work PRs and run can't be read here

    def test_left_out_machines_and_repo_owners_appear_nowhere_and_leave_no_gap(self):
        self.work_roster()
        self.cli("refresh", "agent-status")  # before the setting: work-mac's sessions and work PRs are in the artifact
        self.assertIn("synthetic / work (on work-mac)", self.places())
        self.leave_out(machines={"wm-core": "work-mac"}, repo_owners=["fanatics-gaming"])
        ghp_calls, gh_calls = len(self.calls("GHP")), len(self.calls("GH"))

        result = self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:10:00Z")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("agent-status: changed", result.stdout)
        self.assertNotIn("gaps", result.stdout)
        self.assertEqual(self.places(), {"synthetic / orchestrate", "synthetic / worker"})  # work-mac's sessions left
        self.assertEqual(self.item("synthetic / orchestrate")["workers"], 1)
        worker = self.item("synthetic / worker")
        self.assertEqual((worker["prs"], [r["ref"] for r in worker["runs"]]), (["o/r#7"], ["o/r/55"]))
        self.assertEqual([p["pr"] for p in self.artifact()["prs"]], ["o/r#7"])
        self.assertEqual([m["id"] for m in self.artifact()["coverage"]["machines"]], [CORE])
        self.assertTrue(self.artifact()["coverage"]["complete"])
        for name in ("status.json", "status.md"):
            text = (self.workbench / "agents" / name).read_text().lower()
            self.assertNotIn("work-mac", text)
            self.assertNotIn("wm-core", text)
            self.assertNotIn("fanatics-gaming", text.replace("https://github.com/fanatics-gaming/mono/", ""))  # only its own words
        self.assertIn("Machines: this machine read.", (self.workbench / "agents/status.md").read_text())
        # Not read: no work PR or run reaches GitHub.
        self.assertFalse([c for c in self.calls("GHP")[ghp_calls:] if "anatics" in c.lower()])
        self.assertEqual(len(self.calls("GH")), gh_calls)  # o/r/55 is completed; work run 66 isn't read
        self.assertNotIn("gaps", self.result())
        entry = self.status("agent-status")
        self.assertEqual((entry["state"], entry["gaps"]), ("fresh", []))
        self.assertEqual(entry["last_success"]["summary"], "2 sessions (2 idle); 1 PR")

        # work-mac unreachable: still nothing about it, no carried sessions and no gap.
        self.machines[0].update({"state": "unreachable", "why": "ssh: timed out", "since_ms": NOW_MS,
                                 "sessions_known": False, "layout": None})
        self.save_fixtures()
        result = self.cli("refresh", "agent-status", WORKBENCH_INTEL_NOW="2026-12-18T18:20:00Z")
        self.assertIn("agent-status: unchanged", result.stdout)
        self.assertEqual(self.status("agent-status")["state"], "fresh")
        self.assertNotIn("work-mac", (self.workbench / "agents/status.md").read_text())

    def test_a_broken_leave_out_setting_fails_the_run_rather_than_record_what_it_leaves_out(self):
        self.work_roster()
        write(Path(self.env["WORKBENCH_INTEL_CONFIG"]), json.dumps({"leave_out": {"repo_owners": "fanatics-gaming"}}))
        result = self.cli("refresh", "agent-status")
        self.assertEqual(result.returncode, 1)
        self.assertIn("leave_out must be", result.stdout)
        self.assertFalse((self.workbench / "agents").exists())
        self.assertEqual(self.calls("ROSTER"), [])

    def test_the_skills_config_layers_leave_out_work_only_on_the_personal_profile(self):
        skill = CLI.parent.parent
        for profile, expected in (("personal", {"machines": {"e56589bcb3e2278719f4371509f08b15": "work-mac"},
                                                "repo_owners": ["fanatics-gaming"]}),
                                  ("work", {"machines": {}, "repo_owners": []})):
            dotfiles = self.tmp / profile
            write(dotfiles / ".dotprofile", profile + "\n")
            for layer in ("base", "personal", "work"):
                shutil.copy(skill / f"config.{layer}.json", write(dotfiles / f"config.{layer}.json", ""))
            merged = subprocess.run([str(ROOT / "scripts/merge-config.sh"), str(dotfiles / "config.base.json")],
                                    env={**os.environ, "DOTFILES_DIR": str(dotfiles)}, capture_output=True, text=True)
            self.assertEqual(merged.returncode, 0, merged.stderr)
            self.assertEqual(json.loads((dotfiles / "config.json").read_text())["leave_out"], expected, profile)

    def test_collectors_lists_agent_status(self):
        self.assertIn("agent-status: Agent evidence all day", self.cli("collectors").stdout)


if __name__ == "__main__":
    unittest.main()
