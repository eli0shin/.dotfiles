#!/usr/bin/env python3
"""Run with python3 tests/pi-roster.py (a fake hc serves `hc connect`)."""

import copy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
SCRIPT = Path(__file__).resolve().parents[1] / "home/.local/bin/pi-roster"

# Answers JSON-RPC from $FIXTURE and records each request in $CALLS. A
# machine in "hang" never answers doc.get; one in "doc_errors" fails it.
HC = """#!/usr/bin/env python3
import json, os, sys
fixture = json.load(open(os.environ["FIXTURE"]))
if sys.argv[1:] != ["connect"]:
    sys.exit(2)
for line in sys.stdin:
    request = json.loads(line)
    method, params = request["method"], request.get("params") or {}
    with open(os.environ["CALLS"], "a") as calls:
        calls.write(json.dumps([method, params]) + "\\n")
    on = params.get("on") or ""
    reply = {"jsonrpc": "2.0", "id": request["id"]}
    if method == "server.status":
        reply["result"] = {"core": fixture["core"]}
    elif method == "terminal.list":
        reply["result"] = {"terminals": fixture["terminals"], "machines": fixture["machines"], "hidden_finished": 0}
    elif method == "doc.get" and on in fixture.get("hang", []):
        continue
    elif method == "doc.get" and on in fixture.get("doc_errors", {}):
        kind = fixture["doc_errors"][on]
        reply["error"] = {"code": -32000, "message": kind, "data": {"kind": kind}}
    elif method == "doc.get":
        reply["result"] = {"value": fixture["layouts"].get(on), "version": 3}
    else:
        reply["error"] = {"code": -32601, "message": "unexpected", "data": {"kind": "unexpected"}}
    print(json.dumps(reply), flush=True)
"""


def session_file(session_id):
    return f"/home/u/.pi/agent/sessions/--w--/2026-01-01T00-00-00-000Z_{session_id}.jsonl"


def pi(address, state="idle", turn=1, labels=None, cwd="/w", msg=""):
    return {"address": address, "state": "live", "cwd": cwd, "foreground": {"cwd": cwd}, "turn": turn,
            "status": {"app": "pi", "state": state, "msg": msg}, "status_ms": 1000, "labels": labels or {}}


def tab(tab_id, name, *panes):
    return {"id": tab_id, "name": name, "root": {"id": tab_id, "type": "row", "children": [
        {"id": pane, "type": "block", "content": {"terminal": terminal}} for pane, terminal in panes]}}


ORCHESTRATION = "0a1b2c3d-0000-4000-8000-000000000001"
ORCH_SESSION = "11111111-1111-4111-8111-111111111111"
WORKER_SESSION = "22222222-2222-4222-8222-222222222222"
SOLO_SESSION = "33333333-3333-4333-8333-333333333333"

# Here: an orchestrator, an independent with an open question, a shell that
# Pi has left its labels on, and a Pi in no tab. On vps: the orchestrator's
# worker. lab is unreachable.
FIXTURE = {
    "core": {"id": "core-here", "name": "here-host"},
    "machines": [
        {"name": "vps", "id": "core-vps", "host": "vps-host", "target": "vps", "version": "0.1.23", "state": "connected"},
        {"name": "lab", "id": "core-lab", "host": "lab-host", "target": "lab", "version": "0.1.23",
         "state": "unreachable", "since_ms": 500, "why": "ssh: connect timed out"},
    ],
    "terminals": [
        pi("t1", state="done", turn=4, msg="Plan the roster", labels={
            "dotfiles.pi_session": session_file(ORCH_SESSION), "herdr.seen": "3",
            "dotfiles.pi_pr_watch": json.dumps({"role": "orchestrator", "orchestration": ORCHESTRATION, "ticket": "ABC-1"}),
        }),
        pi("t2", state="done", turn=2, msg="Some work", labels={
            "dotfiles.pi_session": session_file(SOLO_SESSION), "herdr.seen": "2",
            "dotfiles.pi_pr_watch": json.dumps({
                "questions": [{"id": "q1", "question": "Ship it?", "asked_ms": 900, "store": f"session-{SOLO_SESSION}"}],
                "prs": ["r#7"], "refs": ["o/r#7"],
            }),
        }),
        {"address": "t3", "state": "live", "cwd": "/w", "turn": 0, "status": None,
         "labels": {"dotfiles.pi_session": session_file("44444444-4444-4444-8444-444444444444")}},
        {"address": "t4", "state": "live", "cwd": "/w", "turn": 0, "status": None, "labels": {}},
        pi("t5", state="working"),
        pi("vps/t1", state="working", cwd="/srv/app/sub", labels={
            "dotfiles.pi_session": session_file(WORKER_SESSION),
            "dotfiles.pi_pr_watch": json.dumps({"role": "worker", "orchestration": ORCHESTRATION, "paused": True}),
        }),
    ],
    "layouts": {
        "": {"spaces": [{"id": "sp1", "name": "roster", "folder": "/w", "tabs": [
            tab("tb1", "orchestrate", ("pa1", "t1")),
            tab("tb2", "", ("pa2", "t2"), ("pa4", "t4")),
            tab("tb3", "old", ("pa3", "t3"))]}]},
        "vps": {"spaces": [{"id": "sp9", "name": "", "folder": "/srv", "tabs": [tab("tb9", "fix", ("pa9", "t1"))]}]},
    },
}


class PiRosterTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.TemporaryDirectory()
        root = Path(self.root.name)
        (root / "bin").mkdir()
        (root / "bin" / "hc").write_text(HC)
        (root / "bin" / "hc").chmod(0o755)
        self.calls = root / "calls"
        self.fixture_path = root / "fixture.json"
        self.fixture = copy.deepcopy(FIXTURE)
        self.env = {"PATH": f"{root / 'bin'}:/usr/bin:/bin", "HOME": str(root), "CALLS": str(self.calls),
                    "FIXTURE": str(self.fixture_path), "HC_TERMINAL_ID": "t2"}

    def tearDown(self):
        self.root.cleanup()

    def roster(self, *args, **env):
        self.fixture_path.write_text(json.dumps(self.fixture))
        result = subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True,
                                env={**self.env, **env}, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def session(self, roster, terminal):
        return next(s for s in roster["sessions"] if s["terminal"] == terminal)

    def methods(self):
        return [json.loads(line) for line in self.calls.read_text().splitlines()]

    def test_lists_live_pi_sessions_on_every_connected_machine(self):
        roster = self.roster()
        self.assertEqual([s["terminal"] for s in roster["sessions"]], ["t1", "t2", "t5", "vps/t1"])
        worker = self.session(roster, "vps/t1")
        self.assertEqual(worker["id"], "core-vps/t1")
        self.assertEqual(worker["machine"], {"name": "vps", "id": "core-vps", "local": False})
        self.assertEqual(worker["session"], {"key": f"core-vps/{WORKER_SESSION}", "id": WORKER_SESSION,
                                             "file": session_file(WORKER_SESSION)})
        self.assertEqual(worker["cwd"], "/srv/app/sub")
        self.assertTrue(worker["paused"])
        # Another machine's unnamed space is named after its first terminal's folder.
        self.assertEqual(worker["place"], {"workspace": "sub", "tab": "fix"})
        self.assertEqual(worker["route"], {"terminal": "vps/t1", "space_id": "sp9", "tab_id": "tb9", "pane_id": "pa9"})

    def test_links_workers_to_their_orchestrator_across_machines(self):
        roster = self.roster()
        orchestrator, worker = self.session(roster, "t1"), self.session(roster, "vps/t1")
        self.assertEqual((orchestrator["role"], orchestrator["ticket"], orchestrator["workers"]),
                         ("orchestrator", "ABC-1", ["core-vps/t1"]))
        self.assertEqual((worker["role"], worker["orchestrator"]), ("worker", "core-here/t1"))
        self.assertEqual(roster["orchestrations"], {ORCHESTRATION: {
            "orchestrator": "core-here/t1", "candidates": ["core-here/t1"], "workers": ["core-vps/t1"]}})

    def test_an_independent_session_reports_its_route_status_prs_and_questions(self):
        solo = self.session(self.roster(), "t2")
        self.assertEqual((solo["role"], solo["orchestration"], solo["this"]), ("independent", None, True))
        self.assertEqual(solo["status"], {"state": "done", "message": "Some work", "unseen": False, "since_ms": 1000, "turn": 2})
        # An unnamed tab is called by its place; the title is display only.
        self.assertEqual(solo["place"], {"workspace": "roster", "tab": "2"})
        self.assertEqual((solo["title"], solo["prs"]), ("Some work", ["o/r#7"]))
        self.assertEqual(solo["questions"], [{"id": "q1", "question": "Ship it?", "asked_ms": 900, "store": f"session-{SOLO_SESSION}"}])
        self.assertEqual(solo["warnings"], [])

    def test_a_done_turn_nobody_has_seen_is_unseen(self):
        self.assertTrue(self.session(self.roster(), "t1")["status"]["unseen"])

    def test_an_unreachable_machine_is_unknown_not_empty(self):
        roster = self.roster()
        lab = next(m for m in roster["machines"] if m["name"] == "lab")
        self.assertEqual((lab["state"], lab["sessions_known"], lab["layout"], lab["why"]),
                         ("unreachable", False, None, "ssh: connect timed out"))
        self.assertFalse(roster["complete"])
        self.assertNotIn(["doc.get", {"name": "herdr-app", "on": "lab"}], self.methods())

    def test_everything_reachable_is_complete(self):
        self.fixture["machines"] = self.fixture["machines"][:1]
        self.assertTrue(self.roster()["complete"])

    def test_an_unreadable_layout_still_lists_that_machines_sessions(self):
        self.fixture["doc_errors"] = {"vps": "needs_update"}
        roster = self.roster()
        worker = self.session(roster, "vps/t1")
        self.assertEqual((worker["place"], worker["route"]["tab_id"]), (None, None))
        self.assertEqual(worker["warnings"], ["its machine's Horde layout could not be read"])
        self.assertEqual(next(m for m in roster["machines"] if m["name"] == "vps")["layout"], "unavailable: needs_update")
        self.assertFalse(roster["complete"])

    def test_a_machine_that_never_answers_times_out(self):
        self.fixture["hang"] = ["vps"]
        roster = self.roster("--timeout", "0.5")
        self.assertEqual(next(m for m in roster["machines"] if m["name"] == "vps")["layout"], "unavailable: timeout")
        self.assertEqual(self.session(roster, "t1")["place"]["tab"], "orchestrate")

    def test_labels_pi_left_on_a_shell_are_unconfirmed_not_sessions(self):
        roster = self.roster()
        self.assertNotIn("t3", [s["terminal"] for s in roster["sessions"]])
        self.assertEqual([u["terminal"] for u in roster["unconfirmed"]], ["t3"])
        self.assertIn("no Pi status", roster["unconfirmed"][0]["reason"])

    def test_work_the_user_directs_shows_as_hands_on_with_where_it_returns(self):
        self.fixture["terminals"][5]["labels"]["dotfiles.pi_hands_on"] = json.dumps(
            {"since_ms": 1500, "from": "orchestrator", "orchestration": ORCHESTRATION})
        self.fixture["terminals"][1]["labels"]["dotfiles.pi_hands_on"] = json.dumps(
            {"since_ms": 1700, "from": "chief-of-staff", "assignments": ["a3"]})
        roster = self.roster()
        self.assertEqual(self.session(roster, "vps/t1")["hands_on"],
                         {"since_ms": 1500, "from": "orchestrator", "orchestration": ORCHESTRATION, "assignments": []})
        self.assertEqual(self.session(roster, "t2")["hands_on"],
                         {"since_ms": 1700, "from": "chief-of-staff", "orchestration": None, "assignments": ["a3"]})
        self.assertIsNone(self.session(roster, "t1")["hands_on"])

    def test_a_hands_on_label_left_on_an_exited_pi_is_unconfirmed_evidence(self):
        self.fixture["terminals"][2]["labels"]["dotfiles.pi_hands_on"] = json.dumps(
            {"since_ms": 1500, "from": "chief-of-staff", "assignments": ["a2"]})
        self.fixture["terminals"][3]["labels"] = {"dotfiles.pi_hands_on": json.dumps({"since_ms": 1600, "from": "orchestrator"})}
        roster = self.roster()
        unconfirmed = {u["terminal"]: u for u in roster["unconfirmed"]}
        self.assertEqual(unconfirmed["t3"]["hands_on"]["assignments"], ["a2"])
        self.assertEqual(unconfirmed["t4"]["hands_on"]["from"], "orchestrator")
        self.assertNotIn("t3", [s["terminal"] for s in roster["sessions"]])

    def test_an_unreadable_hands_on_label_is_none_with_a_warning(self):
        for raw in ["{not json", json.dumps({"since_ms": "soon", "from": "orchestrator"}), json.dumps({"since_ms": 1, "from": "someone"})]:
            self.fixture["terminals"][4]["labels"] = {"dotfiles.pi_hands_on": raw}
            session = self.session(self.roster(), "t5")
            self.assertIsNone(session["hands_on"])
            self.assertIn("unreadable dotfiles.pi_hands_on label", session["warnings"])

    def test_a_pi_without_its_session_label_is_session_unknown(self):
        unknown = self.session(self.roster(), "t5")
        self.assertEqual(unknown["session"], {"key": None, "id": None, "file": None})
        self.assertEqual(unknown["id"], "core-here/t5")
        self.assertEqual(unknown["role"], "independent")
        self.assertTrue(unknown["warnings"][0].startswith("session unknown"))
        self.assertIn("not shown in a Horde tab", unknown["warnings"])

    def test_an_unreadable_watch_label_is_an_unknown_role(self):
        self.fixture["terminals"][4]["labels"] = {"dotfiles.pi_pr_watch": "{not json"}
        session = self.session(self.roster(), "t5")
        self.assertEqual(session["role"], "unknown")
        self.assertIn("unreadable dotfiles.pi_pr_watch label", session["warnings"])

    def test_a_role_it_does_not_know_passes_through(self):
        self.fixture["terminals"][4]["labels"] = {"dotfiles.pi_pr_watch": json.dumps({"role": "chief"})}
        self.assertEqual(self.session(self.roster(), "t5")["role"], "chief")

    def test_a_worker_whose_orchestrator_is_gone_has_none(self):
        del self.fixture["terminals"][0]
        roster = self.roster()
        worker = self.session(roster, "vps/t1")
        self.assertIsNone(worker["orchestrator"])
        self.assertIn("its orchestrator is not running on any reachable machine", worker["warnings"])
        self.assertEqual(roster["orchestrations"][ORCHESTRATION], {"orchestrator": None, "candidates": [], "workers": ["core-vps/t1"]})

    def test_the_title_is_pis_session_name_only_while_working_or_done(self):
        for state, msg, title in [("working", "Fix login", "Fix login"), ("done", "Fix login", "Fix login"),
                                  ("idle", "", None), ("blocked", "Allow rm?", None), ("error", "429 rate limit", None),
                                  ("working", "Compacting context", None)]:
            with self.subTest(state=state, msg=msg):
                self.fixture["terminals"][4] = pi("t5", state=state, msg=msg)
                session = self.session(self.roster(), "t5")
                self.assertEqual((session["title"], session["status"]["message"]), (title, msg or None))

    def test_a_standby_copy_of_an_orchestrator_leaves_the_link_unknown(self):
        # A resumed copy publishes the holder's label; the roster can't tell which holds the role.
        self.fixture["terminals"][4]["labels"] = dict(self.fixture["terminals"][0]["labels"])
        roster = self.roster()
        standby = "several terminals label this orchestration as orchestrator; one is on standby"
        self.assertEqual(roster["orchestrations"][ORCHESTRATION], {
            "orchestrator": None, "candidates": ["core-here/t1", "core-here/t5"], "workers": ["core-vps/t1"]})
        for terminal in ("t1", "t5"):
            session = self.session(roster, terminal)
            self.assertEqual(session["workers"], [])
            self.assertIn(standby, session["warnings"])
        worker = self.session(roster, "vps/t1")
        self.assertIsNone(worker["orchestrator"])
        self.assertEqual(worker["warnings"], ["several terminals label its orchestration as orchestrator; one is on standby"])

    def test_one_session_running_in_two_terminals_is_flagged(self):
        self.fixture["terminals"][4]["labels"] = {"dotfiles.pi_session": session_file(SOLO_SESSION)}
        roster = self.roster()
        self.assertIn("the same session also runs in core-here/t5", self.session(roster, "t2")["warnings"])
        self.assertIn("the same session also runs in core-here/t2", self.session(roster, "t5")["warnings"])

    def test_identity_follows_the_machine_not_its_name_or_tab(self):
        self.fixture["machines"][0]["name"] = "renamed"
        for term in self.fixture["terminals"]:
            term["address"] = term["address"].replace("vps/", "renamed/")
        self.fixture["layouts"]["renamed"] = self.fixture["layouts"].pop("vps")
        self.fixture["layouts"][""]["spaces"][0]["tabs"][0]["name"] = "another title"
        roster = self.roster()
        self.assertEqual(self.session(roster, "renamed/t1")["id"], "core-vps/t1")
        self.assertEqual(self.session(roster, "t1")["id"], "core-here/t1")
        self.assertEqual(self.session(roster, "t1")["workers"], ["core-vps/t1"])

    def test_it_only_reads(self):
        self.roster()
        self.assertEqual(self.methods(), [
            ["server.status", {}],
            ["terminal.list", {}],
            ["doc.get", {"name": "herdr-app"}],
            ["doc.get", {"name": "herdr-app", "on": "vps"}],
        ])

    def test_never_asks_hc_without_evidence_of_a_running_core(self):
        # hc starts a core when none is running.
        roster = self.roster(HC_TERMINAL_ID="")
        self.assertEqual((roster["sessions"], roster["complete"]), ([], False))
        self.assertEqual(roster["machines"][0]["state"], "not_running")
        self.assertFalse(self.calls.exists())

    def test_a_running_core_outside_its_terminals_is_read(self):
        socket = Path(self.root.name) / "state/herdr-core/default/default.sock"
        socket.parent.mkdir(parents=True)
        socket.touch()
        roster = self.roster(HC_TERMINAL_ID="", XDG_STATE_HOME=str(Path(self.root.name) / "state"))
        self.assertEqual(len(roster["sessions"]), 4)
        self.assertFalse(any(s["this"] for s in roster["sessions"]))

    def test_a_running_core_in_the_linux_runtime_dir_is_read(self):
        runtime = Path(self.root.name) / "run"
        socket = runtime / "herdr-core/default.sock"
        socket.parent.mkdir(parents=True)
        socket.touch()
        roster = self.roster(HC_TERMINAL_ID="", XDG_RUNTIME_DIR=str(runtime))
        self.assertEqual(len(roster["sessions"]), 4)

    def test_a_core_that_fails_to_answer_is_an_error(self):
        self.fixture_path.write_text("not json")
        result = subprocess.run([sys.executable, str(SCRIPT), "--timeout", "2"], capture_output=True, text=True,
                                env=self.env, timeout=30)
        self.assertEqual(result.returncode, 1)
        self.assertIn("pi-roster:", result.stderr)


if __name__ == "__main__":
    unittest.main()
