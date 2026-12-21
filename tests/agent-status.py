#!/usr/bin/env python3
"""Run with python3 tests/agent-status.py (fake hc and hc-layout)."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
SCRIPT = Path(__file__).resolve().parents[1] / "home/.agents/skills/agent-status/scripts/agent-status"

# Horde's layout: one named space with a split tab and a second tab, and an
# unnamed space named after its first terminal's checkout.
HC_LAYOUT = """#!/bin/sh
printf 'hc-layout %s\\n' "$*" >> "$CALLS"
[ "$1" = get ] || exit 1
cat <<'EOF'
{"version":3,"value":{"spaces":[
 {"id":"sp1","name":"repo@fix","folder":"/w","tabs":[
  {"id":"tb1","name":"pi","root":{"id":"tb1","type":"row","children":[
   {"id":"pa3","type":"block","content":{"terminal":"t3"}},
   {"id":"pa4","type":"block","content":{"terminal":"t4"}}]}},
  {"id":"tb2","name":"","root":{"id":"tb2","type":"row","children":[
   {"id":"pa6","type":"block","content":{"terminal":"t6"}}]}}]},
 {"id":"sp2","name":"","folder":"/elsewhere","tabs":[
  {"id":"tb3","name":"review","root":{"id":"tb3","type":"row","children":[
   {"id":"pa7","type":"block","content":{"terminal":"t7"}}]}}]}]}}
EOF
"""

HC = """#!/bin/sh
printf 'hc %s\\n' "$*" >> "$CALLS"
case "$1 $2" in
  "ls --json") echo '{"terminals":[{"address":"t3","agent":"pi","status":"done"},{"address":"t4","agent":"fish"},{"address":"t6","agent":"claude","status":"done"},{"address":"t7","agent":"pi","status":"working"},{"address":"vps/t1","agent":"pi","status":"idle"}]}' ;;
  "get t3") printf '{"cwd":"/w","foreground":{"cwd":"/w/sub"},"turn":2,"labels":{"herdr.seen":"1","dotfiles.pi_session":"%s"}}\\n' "$SESSION" ;;
  "get t4") echo '{"cwd":"/w"}' ;;
  "get t6") echo '{"cwd":"/w","turn":4,"labels":{"herdr.seen":"4"}}' ;;
  "get t7") printf '{"cwd":"%s","labels":{"dotfiles.pi_hands_on":%s}}\\n' "$CHECKOUT/sub" "$HANDS_ON" ;;
  *) exit 1 ;;
esac
"""


class AgentStatusTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.TemporaryDirectory()
        root = Path(self.root.name)
        (root / "bin").mkdir()
        for name, body in {"hc": HC, "hc-layout": HC_LAYOUT}.items():
            path = root / "bin" / name
            path.write_text(body)
            path.chmod(0o755)
        self.checkout = root / "my-checkout"
        (self.checkout / "sub").mkdir(parents=True)
        subprocess.run(["git", "init", "-q", str(self.checkout)], check=True)
        self.calls = root / "calls"
        self.session = root / "session.jsonl"
        self.session.write_text(json.dumps({
            "type": "message", "id": "m1", "timestamp": "2026-01-01T00:00:00Z",
            "message": {"role": "assistant", "content": "Done."},
        }) + "\n")
        self.env = {
            "PATH": f"{root / 'bin'}:/usr/bin:/bin", "HOME": str(root), "CALLS": str(self.calls),
            "SESSION": str(self.session), "CHECKOUT": str(self.checkout), "HC_TERMINAL_ID": "t9",
            "HANDS_ON": json.dumps(json.dumps({"since_ms": 1500, "from": "orchestrator"})),
        }

    def tearDown(self):
        self.root.cleanup()

    def signals(self, **env):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--signals"], capture_output=True, text=True, env={**self.env, **env},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def session_row(self, **env):
        """The table row of t3, the pane running the session file."""
        result = subprocess.run([sys.executable, str(SCRIPT)], capture_output=True, text=True, env={**self.env, **env})
        self.assertEqual(result.returncode, 0, result.stderr)
        return next(line for line in result.stdout.splitlines() if line.startswith("| repo@fix | pi |"))

    def test_reports_agents_in_layout_order_with_their_ids(self):
        unseen, seen, unnamed = self.signals()
        self.assertEqual(
            {k: unseen[k] for k in ("workspace", "tab", "terminal", "pane_id", "space_id", "tab_id",
                                     "cwd", "agent", "herdr_status", "session_file")},
            {"workspace": "repo@fix", "tab": "pi", "terminal": "t3", "pane_id": "pa3", "space_id": "sp1",
             "tab_id": "tb1", "cwd": "/w/sub", "agent": "pi", "herdr_status": "done",
             "session_file": str(self.session)},
        )
        self.assertEqual(unseen["last_assistant"]["text"], "Done.")
        # A shell pane is not an agent; another machine's terminal is not in this layout.
        self.assertNotIn("t4", [a["terminal"] for a in (unseen, seen, unnamed)])
        # An unnamed tab is called by its place; a done turn Eli has seen is idle.
        self.assertEqual((seen["tab"], seen["agent"], seen["herdr_status"]), ("2", "claude", "idle"))

    def test_a_session_eli_is_hands_on_with_says_since_when_and_whom_it_returns_to(self):
        unseen, _, unnamed = self.signals()
        self.assertEqual(unnamed["hands_on"], {"since_ms": 1500, "from": "orchestrator"})
        self.assertIsNone(unseen["hands_on"])

    def test_an_unnamed_space_is_named_after_its_first_terminals_checkout(self):
        unnamed = self.signals()[2]
        self.assertEqual((unnamed["workspace"], unnamed["tab"], unnamed["terminal"]), ("my-checkout", "review", "t7"))

    def test_never_asks_hc_without_evidence_of_a_running_core(self):
        # hc starts a core when none is running.
        self.assertEqual(self.signals(HC_TERMINAL_ID=""), [])
        self.assertFalse(self.calls.exists())

    def test_a_running_core_outside_its_terminals_is_read(self):
        socket = Path(self.root.name) / "state/herdr-core/default/default.sock"
        socket.parent.mkdir(parents=True)
        socket.touch()
        agents = self.signals(HC_TERMINAL_ID="", XDG_STATE_HOME=str(Path(self.root.name) / "state"))
        self.assertEqual([a["terminal"] for a in agents], ["t3", "t6", "t7"])

    def test_a_running_core_in_the_linux_runtime_dir_is_read(self):
        runtime = Path(self.root.name) / "run"
        socket = runtime / "herdr-core/default.sock"
        socket.parent.mkdir(parents=True)
        socket.touch()
        agents = self.signals(HC_TERMINAL_ID="", XDG_RUNTIME_DIR=str(runtime))
        self.assertEqual([a["terminal"] for a in agents], ["t3", "t6", "t7"])

    def test_watch_state_comes_from_the_sessions_state_file(self):
        pr = {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7"}
        stale = {"watchedPrs": [{"pr": {**pr, "number": 1, "url": "https://github.com/o/r/pull/1"}}]}
        self.session.write_text("\n".join(json.dumps(entry) for entry in [
            {"type": "session", "id": "s/1", "timestamp": "2026-01-01T00:00:00Z", "cwd": "/w"},
            {"type": "custom", "customType": "pr-watch-state", "id": "c1", "parentId": None, "data": stale},
        ]) + "\n")
        states = Path(self.root.name) / "watch-state"
        (states / ".sessions").mkdir(parents=True)
        (states / ".sessions" / "s%2F1.json").write_text(json.dumps({"watchedPrs": [{"pr": pr}], "orchestrationSessionId": "o1"}))
        self.assertEqual(self.session_row(PI_PR_WATCH_STATE_DIR=str(states)), "| repo@fix | pi | r#7 | **orchestrator** |")

    def test_a_session_saved_before_state_files_reports_its_transcript_state(self):
        pr = {"repo": "o/r", "number": 1, "url": "https://github.com/o/r/pull/1"}
        self.session.write_text("\n".join(json.dumps(entry) for entry in [
            {"type": "session", "id": "s1", "timestamp": "2026-01-01T00:00:00Z", "cwd": "/w"},
            {"type": "custom", "customType": "pr-watch-state", "id": "c1", "parentId": None, "data": {"watchedPrs": [{"pr": pr}]}},
        ]) + "\n")
        state_dir = str(Path(self.root.name) / "watch-state")
        self.assertEqual(self.session_row(PI_PR_WATCH_STATE_DIR=state_dir), "| repo@fix | pi | r#1 | standalone |")

    def test_this_session_knows_its_own_session_file(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT)], capture_output=True, text=True,
            env={**self.env, "SESSION": "", "HC_TERMINAL_ID": "t3", "PI_SESSION_FILE": str(self.session)},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("| Workspace | Tab | Watching | Role |", result.stdout)
        self.assertIn("| repo@fix | pi (this session) | — | — |", result.stdout)


if __name__ == "__main__":
    unittest.main()
