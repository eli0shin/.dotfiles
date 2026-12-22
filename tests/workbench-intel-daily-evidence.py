#!/usr/bin/env python3
"""Run with python3 tests/workbench-intel-daily-evidence.py.

The daily-evidence collector against a synthetic Workbench, through the real
runner, with stub gh, slackcli, apple and acli that answer from a fixture file and
log every call. Nothing reaches a real service.
"""

import copy
import importlib.util
import json
import shlex
import sys
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("workbench_intel_tests", HERE / "workbench-intel.py")
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)
Harness, write, REAL_COLLECTORS = base.Harness, base.write, base.REAL_COLLECTORS

NAME = "daily-evidence"

# One stub for gh, slackcli, apple and acli: answers from $FIXTURES by command, logs argv
# to $CALLS, and fails on anything it doesn't know, so an unexpected call shows.
STUB = r"""#!/usr/bin/env python3
import json, os, sys
tool, args = os.path.basename(sys.argv[0]), sys.argv[1:]
with open(os.environ["CALLS"], "a") as log:
    log.write(json.dumps([tool, *args]) + "\n")
fx = json.load(open(os.environ["FIXTURES"]))
if tool in fx.get("fail", {}):
    print(fx["fail"][tool], file=sys.stderr); sys.exit(1)
def opt(name):
    for arg in args:
        if arg.startswith(name + "="):
            return arg.split("=", 1)[1]
    return args[args.index(name) + 1] if name in args else None
out = None
if tool == "gh":
    if args[:2] == ["search", "prs"] and opt("--author") != "@me":  # someone Eli covers for
        out = fx.get("covering_prs", {}).get(opt("--author"), [])
        if out == "FAIL":  # a login GitHub can't search
            print("Invalid search query. The listed users cannot be searched", file=sys.stderr); sys.exit(1)
    elif args[:2] == ["search", "prs"]:
        out = fx["merged"] if "--merged-at" in args else fx["open"]
    elif args[:2] == ["pr", "view"]:
        out = fx["views"].get(args[2])
    elif args[0] == "api":
        out = fx["api"].get(args[1], {"status": "diverged"} if "/compare/" in args[1] else [])
        if out == "FAIL":  # one path the token can't read
            print("gh: HTTP 403: Resource not accessible", file=sys.stderr); sys.exit(1)
elif tool == "slackcli":
    workspace = opt("--workspace")  # a profile; the default workspace's answers are the top-level fixtures
    if (workspace or "") in fx.get("workspace_fail", {}):  # "" fails a call that takes no workspace
        print(fx["workspace_fail"][workspace or ""], file=sys.stderr); sys.exit(1)
    if args[:2] == ["auth", "list"]:
        out = {"workspaces": fx["workspaces"]}
    elif args[:2] == ["auth", "whoami"]:
        out = {"status": "ok", "user_id": fx.get("workspace_me", {}).get(workspace, "U0ELI0001")}
    elif args[:2] == ["search", "messages"]:
        if "search_raw" in fx:  # exactly what slackcli printed, JSON or not
            raw = fx["search_raw"]
            sys.stdout.write(raw["stdout"]); sys.stderr.write(raw["stderr"]); sys.exit(raw["code"])
        if args[2].startswith("from:"):  # what Eli wrote himself
            out = {"matches": fx.get("said", []), "page": 1, "pages": fx.get("said_pages", 1)}
        else:
            out = {"matches": fx.get("workspace_mentions", {}).get(workspace, fx["mentions"]), "page": 1, "pages": 1}
    elif args[:2] == ["users", "info"]:
        out = fx.get("users", {}).get(args[2])
    elif args[:2] == ["conversations", "read"] and "--exclude-replies" in args:  # a channel's posts since --oldest
        channel = fx.get("channels", {}).get(args[2], {"messages": []})
        out = {**channel, "messages": [m for m in channel["messages"] if float(m["ts"]) > float(opt("--oldest"))]}
    elif args[:2] == ["conversations", "read"]:
        out = {"messages": fx["threads"].get(f"{args[2]}:{opt('--thread-ts')}", [])}
elif tool == "apple":
    if args[:2] == ["mail", "search"]:
        # Gmail: no message is under inbox or sent. The newest is in a wide search too, unless that finds nothing.
        out = fx["newest"] if opt("--limit") == "1" else fx["mail"] and fx["mail"] + fx["newest"] if "--mailbox" not in args else []
    elif args[:2] == ["mail", "accounts"]:
        out = [{"name": "Google", "addresses": ["eli@example.com"]}]
    elif args[:2] == ["mail", "status"]:
        out = {"filesystem": {"path": "/synthetic/Envelope Index", "readable": True}}
    elif args[:2] == ["calendar", "events"]:
        out = fx["events"]
    elif args[:2] == ["reminders", "show-all"]:
        out = fx["completed"] if "--only-completed" in args else fx["reminders"]
elif tool == "acli":
    if args[:3] == ["jira", "auth", "status"]:
        sys.stdout.write(fx.get("jira_status", "✓ Authenticated\n  Site: example.atlassian.net\n  Authentication Type: oauth\n")); sys.exit(0)
    elif args[:3] == ["jira", "workitem", "search"]:
        out = fx.get("jira_search", {}).get(opt("--jql"), [])
        if out == "FAIL":  # JQL Jira refuses
            print("✗ Error: failed to parse JQL query", file=sys.stderr); sys.exit(1)
    elif args[:3] == ["jira", "workitem", "view"]:
        out = fx.get("jira_view", {}).get(args[3])
        if out is None or out == "FAIL":  # a story that isn't there, or a read that failed
            print("✗ Error: request timed out" if out else "✗ Error: Issue does not exist or you do not have permission to see it."); sys.exit(1)
elif tool == "sqlite3":
    if fx["classes"] == "FAIL":
        print("Error: no such column: m.automated_conversation", file=sys.stderr); sys.exit(1)
    out = fx["classes"]
if out is None:
    print("stub: unknown command " + " ".join(sys.argv), file=sys.stderr); sys.exit(9)
print(json.dumps(out))
"""

PR = "https://github.com/example-org/widgets/pull/12"
OTHER_PR = "https://github.com/example-org/widgets/pull/30"
BLOCKER_PR = "https://github.com/example-org/gears/pull/7"
MERGE_SHA = "a" * 40
THREAD = "C0SYNTH01:1797606000.000100"  # 2026-12-18T15:00:00Z
TRACKED_THREAD = "C0SYNTH02:1797602400.000200"  # 2026-12-18T14:00:00Z
SLACK = "slack (Example)"  # the one signed-in workspace's source
EXAMPLE = {"profile": "T0EXAMPLE", "workspace_id": "T0EXAMPLE", "workspace_name": "Example", "auth_type": "browser", "is_default": True}
OTHER = {"profile": "T0OTHER01", "workspace_id": "T0OTHER01", "workspace_name": "Other Place", "auth_type": "browser", "is_default": False}

FIXTURES = {
    "open": [
        {"number": 12, "title": "Add the widget endpoint", "url": PR, "repository": {"nameWithOwner": "example-org/widgets"}, "isDraft": False},
    ],
    "merged": [],
    "views": {
        PR: {"reviewDecision": "REVIEW_REQUIRED", "isDraft": False, "mergeable": "MERGEABLE",
             "statusCheckRollup": [{"name": "test", "status": "COMPLETED", "conclusion": "SUCCESS"}]},
        BLOCKER_PR: {"state": "OPEN", "title": "Gear config"},
    },
    "api": {},
    "workspaces": [EXAMPLE],
    "mentions": [
        {"ts": "1797606000.000100", "user": "U0ALEX001", "username": "alex",
         "channel": {"id": "C0SYNTH01", "name": "widgets", "is_im": False},
         "text": "<@U0ELI0001> can you review the widget schema?", "permalink": "https://example.slack.com/archives/C0SYNTH01/p1797606000000100"},
    ],
    "threads": {THREAD: [{"ts": "1797606000.000100", "user": "U0ALEX001", "text": "can you review the widget schema?"}]},
    "newest": [{"id": "900", "date_iso": "2026-12-18T15:20:00Z", "from": "Sam <sam@example.com>", "subject": "Lunch"}],
    "mail": [
        {"id": "901", "date_iso": "2026-12-18T15:10:00Z", "from": "Sam Rivera <sam@example.com>", "subject": "Budget numbers for Friday"},
        {"id": "902", "date_iso": "2026-12-18T15:11:00Z", "from": "GitHub <notifications@github.com>", "subject": "[example-org/widgets] PR #12"},
        {"id": "903", "date_iso": "2026-12-18T15:12:00Z", "from": "Pat <pat@example.com>", "subject": "Invitation: Planning @ Fri"},
        {"id": "904", "date_iso": "2026-12-18T15:13:00Z", "from": "Greenhouse <no-reply@greenhouse.io>", "subject": "Scorecard due for a synthetic candidate"},
    ],
    "classes": [["<901>", 0, 0, 0], ["<904>", 2, 0, 0]],  # message ID, automated_conversation, unwanted category, offers to unsubscribe
    "events": [
        {"id": "evt-standup", "title": "Standup", "start": "2026-12-18T10:00:00-05:00", "end": "2026-12-18T10:15:00-05:00", "allDay": False, "my_status": "accepted"},
        {"id": "evt-review", "title": "Design review", "start": "2026-12-18T14:00:00-05:00", "end": "2026-12-18T15:00:00-05:00", "allDay": False, "my_status": None},
        {"id": "evt-invite", "title": "Pending offsite", "start": "2026-12-18T16:00:00-05:00", "end": "2026-12-18T17:00:00-05:00", "allDay": False, "my_status": "pending"},
        {"id": "evt-ooo", "title": "Alex OOO", "start": "2026-12-21T00:00:00-05:00", "end": "2026-12-23T00:00:00-05:00", "allDay": True,
         "my_status": None, "organizer": {"name": "Alex"}},
    ],
    "reminders": [{"externalId": "rem-1", "title": "Send the vendor form", "dueDate": "2026-12-18T20:00:00Z", "list": "Work"}],
    "completed": [],
}

TICKETS = {
    "todo/001-write-the-widget-guide.md": "---\nAssigned-To: Eli\nTags: []\nBlocked-By: []\n---\n\n# write the widget guide\n\n"
                                          f"**Source:** https://example.slack.com/archives/C0SYNTH02/p1797602400000200\n",
    "waiting/002-ship-gears.md": f"---\nAssigned-To: Eli\nTags: []\nBlocked-By: []\nWaiting-On:\n  - {BLOCKER_PR}\n---\n\n# ship gears\n\nWaits on the gear config PR.\n",
}

READS = [
    ("gh", "search", "prs"), ("gh", "pr", "view"), ("gh", "api"),
    ("slackcli", "auth", "list"), ("slackcli", "auth", "whoami"), ("slackcli", "search", "messages"), ("slackcli", "conversations", "read"),
    ("slackcli", "users", "info"), ("acli", "jira", "auth", "status"), ("acli", "jira", "workitem", "search"), ("acli", "jira", "workitem", "view"),
    ("apple", "mail", "search"), ("apple", "mail", "accounts"), ("apple", "mail", "status"), ("sqlite3", "-readonly"), ("apple", "calendar", "events"), ("apple", "reminders", "show-all"),
]


class DailyEvidenceTests(Harness):
    def setUp(self):
        super().setUp()
        self.env["WORKBENCH_INTEL_COLLECTORS_DIR"] = str(REAL_COLLECTORS)
        write(self.workbench / ".agents/skills/daily-update/SKILL.md", "---\nname: daily-update\n---\n\n# Daily update\n")
        write(self.workbench / ".tickets/project.md", "---\nName: workbench\n---\n")
        for rel, text in TICKETS.items():
            write(self.workbench / ".tickets" / rel, text)
        write(self.workbench / ".tickets/done/.keep", "")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "seed")
        for tool in ("gh", "slackcli", "apple", "acli", "sqlite3"):
            write(self.bin / tool, STUB, 0o755)
        self.fixtures = copy.deepcopy(FIXTURES)
        self.env.update({"FIXTURES": str(self.tmp / "fixtures.json"), "CALLS": str(self.tmp / "calls.log")})

    def refresh(self, now: str):
        write(Path(self.env["FIXTURES"]), json.dumps(self.fixtures))
        self.env["WORKBENCH_INTEL_NOW"] = now  # status reads freshness at the same time
        result = self.cli("refresh", NAME)
        for call in self.calls():
            self.assertTrue(any(tuple(call[: len(read)]) == read for read in READS), f"not a read: {shlex.join(call)}")
            if call[:2] == ["gh", "api"]:
                self.assertIn(call[3:], ([], ["--jq", "{status: .status}"]), "gh api takes only a GET path")
                self.assertNotIn("-X", call)
            if call[0] == "slackcli" and call[1:3] != ["auth", "list"]:
                self.assertEqual(sum(arg.startswith("--workspace=") for arg in call), 1, f"no one workspace: {shlex.join(call)}")
        return result

    def calls(self):
        log = Path(self.env["CALLS"])
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def ledger(self):
        return json.loads((self.workbench / NAME / "ledger.json").read_text())

    def item(self, key):
        return self.ledger()["items"].get(key)

    def digest(self, day="2026-12-18"):
        return (self.workbench / NAME / f"{day}.md").read_text()

    def section(self, title, day="2026-12-18"):
        text = self.digest(day)
        if f"## {title}\n" not in text:
            return ""
        return text.split(f"## {title}\n", 1)[1].split("\n## ", 1)[0]

    def events_at(self, now):
        return [(e["key"], e["change"]) for e in self.ledger()["events"] if e["at"] == now]

    def follow(self, value):
        """Eli's follow.json, committed as he would."""
        write(self.workbench / NAME / "follow.json", value if isinstance(value, str) else json.dumps(value))
        self.git("add", "-A")
        self.git("commit", "-qm", "daily-evidence: follow")

    def settings(self, **settings):
        write(Path(self.env["WORKBENCH_INTEL_CONFIG"]), json.dumps({"collectors": {NAME: settings}}))

    def correct(self, line):
        path = self.workbench / NAME / "corrections.md"
        path.write_text(path.read_text() + line + "\n")
        self.git("commit", "-qam", "daily-evidence: correction")
        return path.read_text()

    # --- the first run --------------------------------------------------

    def test_first_run_records_each_source_and_commits_only_its_own_files(self):
        result = self.refresh("2026-12-18T15:30:00Z")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("daily-evidence: changed, covers 2026-12-11T15:30:00Z – 2026-12-18T15:30:00Z; daily-evidence/2026-12-18.md", result.stdout)
        self.assertEqual(self.subjects()[0], "daily-evidence: Dec 11 10:30 AM – Dec 18 10:30 AM")
        self.assertEqual(sorted(self.git("show", "--name-only", "--format=", "HEAD").split()),
                         ["daily-evidence/2026-12-18.md", "daily-evidence/corrections.md", "daily-evidence/follow.json", "daily-evidence/ledger.json"])
        self.assertEqual(self.git("status", "--porcelain"), "")
        self.assertEqual(self.status(NAME)["state"], "fresh")

        keys = set(self.ledger()["items"])
        self.assertTrue({"pr:example-org/widgets#12", f"slack:{THREAD}", "action:001", "action:002", "reminder:rem-1"} <= keys)
        self.assertEqual(sorted(k.split(":")[0] for k in keys if k.startswith(("event:", "ooo:"))), ["event", "event", "ooo"])
        mail = [i for i in self.ledger()["items"].values() if i["kind"] == "mail"]
        self.assertEqual(sorted(i["title"] for i in mail),
                         ["Mail from Greenhouse: Scorecard due for a synthetic candidate", "Mail from Sam Rivera: Budget numbers for Friday", "Mail from Sam: Lunch"])

        digest = self.digest()
        self.assertIn("Covers-From: 2026-12-11T15:30:00Z\nCovers-Through: 2026-12-18T15:30:00Z\n", digest)
        self.assertIn("Sources: action items ok, github ok, slack (Example) ok, mail ok, calendar ok, reminders ok", digest)
        self.assertIn("nothing here has been sent anywhere", digest)
        self.assertIn('**Slack mention from alex in #widgets (Example)**', self.section("Mentions and mail with no reply from Eli seen"))
        self.assertIn('"<@U0ELI0001> can you review the widget schema?"', self.section("Mentions and mail with no reply from Eli seen"))
        calendar = self.section("Today's calendar")
        self.assertIn("10:00 AM – 10:15 AM **Standup**", calendar)
        self.assertIn("2:00 PM – 3:00 PM **Design review**", calendar)
        self.assertNotIn("Pending offsite", digest)  # a pending invite is never evidence
        self.assertIn("Out: **Alex OOO**, Mon Dec 21 – Tue Dec 22", calendar)
        self.assertIn("Reminder: **Send the vendor form**, due Dec 18 3:00 PM", calendar)
        self.assertNotIn("notifications@github.com", json.dumps(self.ledger()))
        self.assertIn("**ship gears**", self.section("Waiting on others"))
        self.assertIn("example-org/gears#7 open", self.section("Waiting on others"))
        self.assertIn("one line per correction", (self.workbench / NAME / "corrections.md").read_text())
        self.assertEqual(json.loads((self.workbench / NAME / "follow.json").read_text()), {"slack_channels": {}, "jira": {}, "covering": []})
        self.assertFalse([c for c in self.calls() if c[0] == "acli"])  # Jira is read only where its setting is on
        self.assertNotIn("jira", digest)

    # --- no nagging -----------------------------------------------------

    def test_the_same_evidence_again_is_unchanged_and_changes_nothing_but_coverage(self):
        self.refresh("2026-12-18T15:30:00Z")
        events = self.ledger()["events"]
        result = self.refresh("2026-12-18T16:00:00Z")
        self.assertIn("daily-evidence: unchanged, covers 2026-12-18T15:30:00Z – 2026-12-18T16:00:00Z", result.stdout)
        self.assertEqual(self.ledger()["events"], events)
        self.assertEqual(self.status(NAME)["latest_change"]["finished"], "2026-12-18T15:30:00Z")
        self.assertEqual(self.status(NAME)["last_success"]["summary"], "No changes, Dec 18 10:30 AM – Dec 18 11:00 AM")

    def test_a_second_refresh_in_the_same_minute_reads_nothing(self):
        self.refresh("2026-12-18T15:30:00Z")
        calls = len(self.calls())
        result = self.refresh("2026-12-18T15:30:00Z")
        self.assertIn("unchanged", result.stdout)
        self.assertEqual(len(self.calls()), calls)

    # --- a reply ---------------------------------------------------------

    def test_a_slack_ask_answered_later_is_recorded_as_replied_once(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["mentions"] = []  # out of the next search window; the open ask is re-checked anyway
        self.fixtures["threads"][THREAD].append({"ts": "1797608400.000300", "user": "U0ELI0001", "text": "done, looks good"})
        result = self.refresh("2026-12-18T16:00:00Z")
        self.assertIn("changed", result.stdout)
        self.assertEqual(self.events_at("2026-12-18T16:00:00Z"), [(f"slack:{THREAD}", "replied")])
        self.assertEqual(self.item(f"slack:{THREAD}")["resolution"], "Eli replied Dec 18 10:40 AM")
        self.assertNotIn("widget schema", self.section("Mentions and mail with no reply from Eli seen"))
        self.assertIn("Eli replied Dec 18 10:40 AM", self.section("Closed today"))
        self.assertIn("unchanged", self.refresh("2026-12-18T16:30:00Z").stdout)

    def test_a_mail_answered_from_sent_is_replied(self):
        self.refresh("2026-12-18T15:30:00Z")
        reply = {"id": "950", "date_iso": "2026-12-18T15:45:00Z", "from": "Eli <Eli@example.com>", "subject": "RE: Budget numbers for Friday"}
        self.fixtures["mail"].append({**reply, "mailbox": "Drafts"})
        self.refresh("2026-12-18T15:50:00Z")
        self.assertIn("Budget numbers", self.section("Mentions and mail with no reply from Eli seen"))  # a draft is no reply
        self.fixtures["mail"][-1]["mailbox"] = "All Mail"
        self.refresh("2026-12-18T16:00:00Z")
        replied = [i for i in self.ledger()["items"].values() if i["kind"] == "mail" and i["state"] == "replied"]
        self.assertEqual([i["resolution"] for i in replied], ["Eli replied by mail Dec 18 10:45 AM"])

    def test_mail_sent_from_an_address_no_account_lists_is_a_reply_when_filed_as_sent(self):
        self.fixtures["mail"].append({"id": "951", "date_iso": "2026-12-18T15:20:00Z", "from": "alias@example.net",
                                      "subject": "Re: Budget numbers for Friday", "mailbox": "Sent Items"})
        self.refresh("2026-12-18T15:30:00Z")
        states = {i["facts"]["thread"]: i["state"] for i in self.ledger()["items"].values() if i["kind"] == "mail"}
        self.assertEqual(states["budget numbers for friday"], "replied")

    def test_a_persons_mail_is_an_ask_a_machines_is_a_notice_and_bulk_mail_is_left_out(self):
        at = lambda minute: f"2026-12-18T15:{minute}:00Z"
        self.fixtures["mail"] += [
            {"id": "910", "date_iso": at(14), "from": "Support <case_relations@example.com>", "subject": "Your case 1234", "mailbox": "All Mail"},
            {"id": "911", "date_iso": at(15), "from": "MVA <MVA-No-Reply@state.example.gov>", "subject": "Your test is due in 14 days", "mailbox": "All Mail"},
            {"id": "912", "date_iso": at(16), "from": "Shop <orders@shop.example.com>", "subject": "Your parts shipped", "mailbox": "All Mail"},
            {"id": "913", "date_iso": at(17), "from": "Shop <deals@shop.example.com>", "subject": "Half off widgets", "mailbox": "All Mail"},
            {"id": "914", "date_iso": at(18), "from": "Robin <robin@gmail.com>", "subject": "Audio file to fix", "mailbox": "All Mail"},
        ]
        self.fixtures["classes"] += [["<910>", 0, 0, 0], ["<911>", 2, 0, 1], ["<912>", 2, 1, 0], ["<913>", 2, 1, 1], ["<914>", 2, 0, 0]]
        self.refresh("2026-12-18T15:30:00Z")
        asks, notices = self.section("Mentions and mail with no reply from Eli seen"), self.section("Mail from automated senders, last 3 days")
        self.assertIn("**Mail from Support: Your case 1234**", asks)
        self.assertIn("**Mail from Robin: Audio file to fix**", asks)  # a person's, though Mail classed it automated
        self.assertNotIn("due in 14 days", asks)
        self.assertIn("**Mail from MVA: Your test is due in 14 days**", notices)
        self.assertIn("**Mail from Shop: Your parts shipped**", notices)
        self.assertNotIn("Half off widgets", self.digest())
        self.assertIn("unchanged", self.refresh("2026-12-18T16:00:00Z").stdout)  # each notice is new once
        self.fixtures["newest"][0]["date_iso"] = "2026-12-22T15:00:00Z"
        self.refresh("2026-12-22T15:30:00Z")
        self.assertNotIn("Your parts shipped", self.digest("2026-12-22"))
        self.assertIn("Your case 1234", self.digest("2026-12-22"))

    def test_mail_an_earlier_run_did_not_see_is_found_within_the_week(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["mail"].append({"id": "930", "date_iso": "2026-12-14T12:00:00Z", "from": "Lee <lee@example.com>",
                                      "subject": "Can you call me today?", "mailbox": "All Mail"})
        self.refresh("2026-12-18T16:00:00Z")
        self.assertIn("**Mail from Lee: Can you call me today?**", self.section("Mentions and mail with no reply from Eli seen"))

    def test_a_persons_mail_with_no_subject_is_an_ask(self):
        self.fixtures["mail"].append({"id": "931", "date_iso": "2026-12-18T15:18:00Z", "from": "Lee <lee@example.com>", "subject": "", "mailbox": "All Mail"})
        self.refresh("2026-12-18T15:30:00Z")
        self.assertIn("**Mail from Lee: (no subject)**", self.section("Mentions and mail with no reply from Eli seen"))

    def test_new_mail_is_named_in_the_runs_summary(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["mail"] += [
            {"id": "920", "date_iso": "2026-12-18T15:40:00Z", "from": "Shop <no-reply@shop.example.com>", "subject": "Your parts shipped", "mailbox": "All Mail"},
            {"id": "921", "date_iso": "2026-12-18T15:45:00Z", "from": "Sam Rivera <sam@example.com>", "subject": "Re: Budget numbers for Friday", "mailbox": "All Mail"},
        ]
        self.refresh("2026-12-18T16:00:00Z")
        # Another message in a thread already open is new mail too.
        self.assertEqual(self.status(NAME)["latest_change"]["summary"],
                         "2 changes; new mail from Sam Rivera: Re: Budget numbers for Friday; Shop: Your parts shipped")

    def test_a_search_that_misses_the_newest_message_is_a_gap(self):
        self.fixtures["mail"] = []
        result = self.refresh("2026-12-18T15:30:00Z")
        self.assertIn("gaps: mail the search of the last 8 days left out the newest message, from Dec 18 10:20 AM", result.stdout)
        self.assertIn("mail failed", self.digest().split("---")[1])

    def test_mail_whose_classes_cannot_be_read_is_a_gap(self):
        self.fixtures["classes"] = "FAIL"
        result = self.refresh("2026-12-18T15:30:00Z")
        self.assertIn("gaps: mail sqlite3 -readonly", result.stdout)
        self.assertIn("mail failed", self.digest().split("---")[1])

    # --- duplicates ------------------------------------------------------

    def test_repeat_mentions_and_an_ask_an_action_item_tracks_are_not_duplicated(self):
        tracked = {"ts": "1797602400.000200", "user": "U0SAM0001", "username": "sam",
                   "channel": {"id": "C0SYNTH02", "name": "docs"}, "text": "<@U0ELI0001> guide?",
                   "permalink": "https://example.slack.com/archives/C0SYNTH02/p1797602400000200"}
        again = {**FIXTURES["mentions"][0], "ts": "1797606600.000400", "text": "<@U0ELI0001> bump",
                 "permalink": "https://example.slack.com/archives/C0SYNTH01/p1797606600000400?thread_ts=1797606000.000100&cid=C0SYNTH01"}
        self.fixtures["mentions"] = [again, FIXTURES["mentions"][0], tracked]
        self.fixtures["threads"][TRACKED_THREAD] = []
        self.refresh("2026-12-18T15:30:00Z")
        slack = {k: v for k, v in self.ledger()["items"].items() if v["kind"] == "slack"}
        self.assertEqual(sorted(slack), sorted([f"slack:{TRACKED_THREAD}", f"slack:{THREAD}"]))
        self.assertEqual(slack[f"slack:{THREAD}"]["facts"]["text"], "<@U0ELI0001> bump")
        self.assertEqual(slack[f"slack:{TRACKED_THREAD}"]["tracked_by"], "001")
        self.assertNotIn("guide?", self.section("Mentions and mail with no reply from Eli seen"))
        self.assertIn(("new", "already tracked by action item 001"),
                      [(e["change"], e["detail"]) for e in self.ledger()["events"] if e["key"] == f"slack:{TRACKED_THREAD}"])
        self.assertEqual(sum(e["key"] == f"slack:{THREAD}" for e in self.ledger()["events"]), 1)
        self.assertIn("unchanged", self.refresh("2026-12-18T16:00:00Z").stdout)

    # --- more than one workspace ------------------------------------------

    OTHER_THREAD = "C0OTHER01:1797606300.000100"

    def sign_in_other(self):
        self.fixtures["workspaces"] = [OTHER, EXAMPLE]  # the default is read first wherever it is listed
        self.fixtures["workspace_me"] = {"T0OTHER01": "U0ELI0002"}
        self.fixtures["workspace_mentions"] = {"T0OTHER01": [
            {"ts": "1797606300.000100", "user": "U0JO00001", "username": "jo", "channel": {"id": "C0OTHER01", "name": "meetups"},
             "text": "<@U0ELI0002> coming on Thursday?", "permalink": "https://other.slack.com/archives/C0OTHER01/p1797606300000100"}]}
        self.fixtures["threads"][self.OTHER_THREAD] = [{"ts": "1797606300.000100", "user": "U0JO00001", "text": "coming on Thursday?"}]

    def test_each_signed_in_workspace_is_its_own_source_read_as_eli_there(self):
        self.sign_in_other()
        self.refresh("2026-12-18T15:30:00Z")
        other = self.item(f"slack:{self.OTHER_THREAD}")
        self.assertEqual((other["title"], other["facts"]["workspace"]), ("Slack mention from jo in #meetups (Other Place)", "T0OTHER01"))
        self.assertEqual(self.item(f"slack:{THREAD}")["facts"]["workspace"], "T0EXAMPLE")
        self.assertIn("slack (Example) ok, slack (Other Place) ok, mail ok", self.digest())
        searches = [c for c in self.calls() if c[1:3] == ["search", "messages"]]
        self.assertEqual([(c[3].split()[0], c[4]) for c in searches],
                         [("<@U0ELI0001>", "--workspace=T0EXAMPLE"), ("from:<@U0ELI0001>", "--workspace=T0EXAMPLE"),
                          ("<@U0ELI0002>", "--workspace=T0OTHER01"), ("from:<@U0ELI0002>", "--workspace=T0OTHER01")])
        self.assertIn(["slackcli", "conversations", "read", "C0OTHER01", "--workspace=T0OTHER01", "--thread-ts=1797606300.000100",
                       "--limit=200", "--json"], self.calls())

        # One workspace's lapsed session is its own gap; the other still lands.
        self.fixtures["workspace_fail"] = {"T0OTHER01": "HTTP 403"}
        self.fixtures["threads"][THREAD].append({"ts": "1797608400.000300", "user": "U0ELI0001", "text": "done"})
        self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual(self.ledger()["sources"]["slack (Other Place)"]["state"], "failed")
        self.assertEqual(self.ledger()["sources"]["slack (Other Place)"]["through"], "2026-12-18T15:30:00Z")
        self.assertEqual(self.ledger()["sources"][SLACK]["state"], "ok")
        self.assertEqual(self.events_at("2026-12-18T16:00:00Z"), [(f"slack:{THREAD}", "replied")])
        self.assertEqual(self.item(f"slack:{self.OTHER_THREAD}")["state"], "open")

        # Its open mention is re-read in its own workspace, where Eli is a different user.
        self.fixtures["workspace_fail"] = {}
        self.fixtures["workspace_mentions"] = {"T0OTHER01": []}
        self.fixtures["threads"][self.OTHER_THREAD].append({"ts": "1797609000.000100", "user": "U0ELI0002", "text": "yes!"})
        self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(self.events_at("2026-12-18T16:30:00Z"), [(f"slack:{self.OTHER_THREAD}", "replied")])
        self.assertNotIn("## Gaps", self.digest())

    def test_an_open_mention_recorded_before_workspaces_is_reread_in_the_default(self):
        self.refresh("2026-12-18T15:30:00Z")
        ledger = self.ledger()
        del ledger["items"][f"slack:{THREAD}"]["facts"]["workspace"]
        write(self.workbench / NAME / "ledger.json", json.dumps(ledger, indent=2))
        self.git("commit", "-qam", "a ledger from before workspaces")
        self.sign_in_other()
        self.fixtures["mentions"] = []
        calls = len(self.calls())
        self.refresh("2026-12-18T16:00:00Z")
        reads = [c for c in self.calls()[calls:] if c[1:4] == ["conversations", "read", "C0SYNTH01"]]
        self.assertEqual([c[4] for c in reads], ["--workspace=T0EXAMPLE"])
        self.assertEqual(self.item(f"slack:{THREAD}")["facts"]["workspace"], "T0EXAMPLE")

    def test_workspaces_that_cant_be_listed_are_each_a_gap(self):
        self.sign_in_other()
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["workspace_fail"] = {"": "keychain locked"}  # `auth list` takes no workspace
        self.refresh("2026-12-18T16:00:00Z")
        sources = self.ledger()["sources"]
        for name in (SLACK, "slack (Other Place)"):
            self.assertEqual((sources[name]["state"], sources[name]["through"]), ("failed", "2026-12-18T15:30:00Z"))
            self.assertIn("slackcli auth list: exit 1: keychain locked", sources[name]["error"])
        self.assertNotIn("slack", sources)

    # --- event channels -------------------------------------------------------

    def test_event_channel_posts_are_observations_kept_for_thirty_days(self):
        write(Path(self.env["WORKBENCH_INTEL_CONFIG"]), json.dumps({"collectors": {NAME: {"slack_event_channels": {
            "T0EXAMPLE": {"url": "https://example.slack.com", "channels": {"C0EVENTS1": "meetups"}},
            "T0NOTHERE": {"url": "https://elsewhere.slack.com", "channels": {"C0EVENTS9": "events"}},  # not signed in
        }}}}))
        self.fixtures["channels"] = {"C0EVENTS1": {"has_more": False, "messages": [
            {"ts": "1797000000.000100", "user": "U0JO00001", "text": "<@U0JO00001> has joined the channel"},
            {"ts": "1797000100.000200", "user": "U0JO00001", "text": "<https://luma.com/x|luma.com/x>",
             "attachments": [{"title": "Holiday party · Luma", "text": "Dec 22 at 6pm,\nRemington"}, {"text": "no title"}]},
            {"ts": "1797600000.000300", "user": "U0SAM0001", "text": "Code and coffee Saturday!"},
        ], "users": [{"id": "U0JO00001", "name": "jo", "real_name": "Jo Park"}, {"id": "U0SAM0001", "name": "sam"}]}}
        self.refresh("2026-12-18T15:30:00Z")
        party = self.item("slack-post:C0EVENTS1:1797000100.000200")
        self.assertEqual((party["kind"], party["state"], party["title"], party["url"], party["expires"]),
                         ("event-post", "observed", "Post by Jo Park in #meetups (Example)",
                          "https://example.slack.com/archives/C0EVENTS1/p1797000100000200", "2027-01-10T14:41:40Z"))
        self.assertEqual(party["facts"]["text"], "<https://luma.com/x|luma.com/x> [Holiday party · Luma: Dec 22 at 6pm, Remington]")
        self.assertIsNone(self.item("slack-post:C0EVENTS1:1797000000.000100"))  # a join says nothing
        posts = self.section("Slack event channel posts, last 30 days")
        self.assertLess(posts.index("Post by sam"), posts.index("Post by Jo Park"))  # newest first
        self.assertNotIn("Holiday party", self.section("Mentions and mail with no reply from Eli seen"))
        reads = [c for c in self.calls() if "--exclude-replies" in c]
        self.assertEqual(reads, [["slackcli", "conversations", "read", "C0EVENTS1", "--workspace=T0EXAMPLE", "--oldest=1795015800",
                                  "--exclude-replies", "--limit=200", "--json"]])
        self.assertIn("unchanged", self.refresh("2026-12-18T16:00:00Z").stdout)

        # Older than thirty days, a post leaves the evidence.
        self.refresh("2027-01-11T15:30:00Z")
        self.assertIsNone(self.item("slack-post:C0EVENTS1:1797000100.000200"))
        self.assertIsNotNone(self.item("slack-post:C0EVENTS1:1797600000.000300"))

        self.fixtures["channels"]["C0EVENTS1"]["has_more"] = True
        self.refresh("2027-01-11T16:00:00Z")
        self.assertEqual(self.ledger()["sources"][SLACK]["state"], "incomplete")
        self.assertIn("#meetups had more than 200 posts in 30 days; only the newest were read", self.section("Gaps", "2027-01-11"))

    # --- what Eli wrote, what he follows, and whose work he covers -------------

    def test_what_eli_wrote_in_slack_is_evidence_for_a_week(self):
        said = lambda ts, channel, text, link="": {
            "ts": ts, "user": "U0ELI0001", "channel": channel, "text": text,
            "permalink": f"https://example.slack.com/archives/{channel['id']}/p{ts.replace('.', '')}{link}"}
        self.fixtures["said"] = [
            said("1797605000.000100", {"id": "C0SYNTH01", "name": "widgets"}, "I'll write up the widget\nrollout by Friday"),
            said("1797604000.000200", {"id": "C0SYNTH01", "name": "widgets"}, "on it", "?thread_ts=1797603000.000100&cid=C0SYNTH01"),
            said("1797603500.000300", {"id": "D0SAM0001", "name": "U0SAM0001", "user": "U0SAM0001", "is_im": True}, "I have to send you the budget numbers"),
            said("1797603400.000400", {"id": "G0GROUP01", "name": "mpdm-eli--sam--jo-1", "is_mpim": True}, "I'm gonna review it tonight"),
            {**said("1797603300.000500", {"id": "C0SYNTH01", "name": "widgets"}, "not Eli's"), "user": "U0ALEX001"},
            said("1797000100.000600", {"id": "C0SYNTH01", "name": "widgets"}, "more than a week old"),
        ]
        self.fixtures["users"] = {"U0SAM0001": {"id": "U0SAM0001", "name": "sam", "real_name": "Sam Rivera"}}
        self.assertIn("changed", self.refresh("2026-12-18T15:30:00Z").stdout)
        searches = [c for c in self.calls() if c[1:3] == ["search", "messages"] and c[3].startswith("from:")]
        self.assertEqual(searches, [["slackcli", "search", "messages", "from:<@U0ELI0001> after:2026-12-10", "--workspace=T0EXAMPLE", "--limit=100",
                                     "--page=1", "--sort=timestamp", "--sort-dir=desc", "--json"]])
        wrote = self.item("slack-said:C0SYNTH01:1797605000.000100")
        self.assertEqual((wrote["kind"], wrote["state"], wrote["title"], wrote["expires"], wrote["facts"]["text"]),
                         ("said", "observed", "Eli in #widgets (Example)", "2026-12-25T14:43:20Z", "I'll write up the widget rollout by Friday"))
        self.assertEqual(self.item("slack-said:C0SYNTH01:1797604000.000200")["facts"]["root"], "1797603000.000100")
        self.assertEqual(self.item("slack-said:D0SAM0001:1797603500.000300")["title"], "Eli in a DM with Sam Rivera (Example)")
        self.assertEqual(self.item("slack-said:G0GROUP01:1797603400.000400")["facts"]["where"], "a group DM")
        self.assertIsNone(self.item("slack-said:C0SYNTH01:1797603300.000500"))
        self.assertIsNone(self.item("slack-said:C0SYNTH01:1797000100.000600"))
        section = self.section("What Eli wrote in Slack")
        self.assertIn('- Dec 18 9:43 AM, #widgets (https://example.slack.com/archives/C0SYNTH01/p1797605000000100): "I\'ll write up the widget rollout by Friday"', section)
        self.assertLess(section.index("a group DM"), section.index("a DM with Sam Rivera"))  # in the order he wrote them
        self.assertNotIn("slack-said", self.section("Changes today"))  # listed once, in their own section
        self.assertNotIn("I'll write up", self.section("Mentions and mail with no reply from Eli seen"))

        # A name is looked up once; the same messages again change nothing.
        self.assertIn("unchanged", self.refresh("2026-12-18T16:00:00Z").stdout)
        self.assertEqual(len([c for c in self.calls() if c[1:3] == ["users", "info"]]), 1)

        # The next day's file holds that day's messages; a week on, a message leaves the evidence.
        self.fixtures["said"].insert(0, said("1797690000.000700", {"id": "C0SYNTH01", "name": "widgets"}, "rollout note is up"))
        self.refresh("2026-12-19T15:30:00Z")
        self.assertIn("rollout note is up", self.section("What Eli wrote in Slack", "2026-12-19"))
        self.assertNotIn("by Friday", self.section("What Eli wrote in Slack", "2026-12-19"))
        self.assertIsNotNone(self.item("slack-said:C0SYNTH01:1797605000.000100"))
        self.refresh("2026-12-25T15:30:00Z")
        self.assertIsNone(self.item("slack-said:C0SYNTH01:1797605000.000100"))
        self.assertIsNotNone(self.item("slack-said:C0SYNTH01:1797690000.000700"))

        self.fixtures["said_pages"] = 9
        self.refresh("2026-12-25T16:00:00Z")
        self.assertIn("Eli wrote more than 5 pages of messages in 7 days; only the newest were read", self.section("Gaps", "2026-12-25"))

    def test_posts_in_the_channels_eli_follows_are_evidence_for_a_week(self):
        self.refresh("2026-12-18T15:00:00Z")  # the first run writes an empty follow.json
        self.follow({
            "slack_channels": {"T0EXAMPLE": {"url": "https://example.slack.com", "channels": {"C0DATA001": "data-support"}},
                               "nowhere": {"channels": {}}},
            "jira": {"": "project = WID"},
            "covering": [{"name": "Alex"}],
        })
        self.fixtures["channels"] = {"C0DATA001": {"has_more": False, "messages": [
            {"ts": "1797000100.000200", "user": "U0JO00001", "text": "more than a week old"},
            {"ts": "1797600000.000300", "user": "U0JO00001", "text": "The widget events table is missing a column", "reply_count": 4},
            {"ts": "1797601000.000400", "user": "U0SAM0001", "text": "Backfill starts Monday"},
        ], "users": [{"id": "U0JO00001", "name": "jo", "real_name": "Jo Park"}, {"id": "U0SAM0001", "name": "sam"}]}}
        self.refresh("2026-12-18T15:30:00Z")
        post = self.item("slack-channel:C0DATA001:1797600000.000300")
        self.assertEqual((post["kind"], post["state"], post["title"], post["url"], post["expires"], post["facts"]["replies"]),
                         ("channel-post", "observed", "Post by Jo Park in #data-support (Example)",
                          "https://example.slack.com/archives/C0DATA001/p1797600000000300", "2026-12-25T13:20:00Z", 4))
        self.assertIsNone(self.item("slack-channel:C0DATA001:1797000100.000200"))
        section = self.section("Posts in the Slack channels Eli follows")
        self.assertIn('`slack-channel:C0DATA001:1797600000.000300`, Dec 18 8:20 AM, 4 replies: "The widget events table is missing a column"', section)
        self.assertIn('Dec 18 8:36 AM: "Backfill starts Monday"', section)
        self.assertNotIn("slack-channel", self.section("Changes today"))
        self.assertIn(["slackcli", "conversations", "read", "C0DATA001", "--workspace=T0EXAMPLE", "--oldest=1797003000",
                       "--exclude-replies", "--limit=200", "--json"], self.calls())
        # An entry that can't be read is named, and the rest of the file still counts.
        unread = self.section("follow.json entries I couldn't read")
        for entry in ("slack_channels `nowhere`", "jira ``", "covering `Alex`"):
            self.assertIn(entry, unread)
        self.assertEqual(self.git("status", "--porcelain"), "")  # the collector never rewrites the file

        self.follow("{ not json")
        self.refresh("2026-12-18T16:00:00Z")
        self.assertIn("the file isn't valid JSON", self.section("follow.json entries I couldn't read"))

    def test_jira_stories_carry_their_status_and_acceptance_criteria(self):
        text = lambda words, **mark: {"type": "text", "text": words, **({"marks": [{"type": "strong"}]} if mark else {})}
        para = lambda *runs: {"type": "paragraph", "content": list(runs)}
        heading = lambda words: {"type": "heading", "attrs": {"level": 2}, "content": [text(words)]}
        bullets = lambda *items: {"type": "bulletList", "content": [{"type": "listItem", "content": [para(text(i))]} for i in items]}
        story = lambda key, summary, status, category, description=None, assignee="Eli": {"key": key, "fields": {
            "summary": summary, "status": {"name": status, "statusCategory": {"key": category}},
            "assignee": {"displayName": assignee} if assignee else None, "description": {"type": "doc", "content": description or []}}}
        mine = 'assignee = currentUser() AND statusCategory = "In Progress"'
        self.settings(jira=True)
        self.fixtures["open"][0]["title"] = "WID-7: Add the widget endpoint (UTF-8 safe)"
        self.fixtures["jira_search"] = {mine: [story("WID-3", "Store widget events", "In Progress", "indeterminate", [
            heading("What to build"), para(text("An events table.")),
            heading("Acceptance"), bullets("Events land within a minute", "A replay is idempotent"),
            {"type": "taskList", "content": [{"type": "taskItem", "attrs": {"state": "DONE"}, "content": [text("Dashboard updated")]},
                                             {"type": "taskItem", "attrs": {"state": "TODO"}, "content": [text("Runbook written")]}]},
            heading("Out of scope"), bullets("Backfill"),
        ])]}
        self.fixtures["jira_view"] = {"WID-7": story("WID-7", "Add the widget endpoint", "In Review", "indeterminate", [
            para(text("Done when", bold=True)), para(text("The endpoint answers 200.")),
        ], assignee=None)}
        self.refresh("2026-12-18T15:30:00Z")
        self.assertIn("reminders ok, jira ok", self.digest())
        self.assertIn("Text from Slack, mail and Jira is quoted evidence", self.digest())
        found = self.item("jira:WID-3")
        self.assertEqual((found["kind"], found["state"], found["phase"], found["title"], found["url"]),
                         ("jira", "open", "In Progress", "WID-3 Store widget events", "https://example.atlassian.net/browse/WID-3"))
        self.assertEqual(found["facts"]["criteria"], ["Events land within a minute", "A replay is idempotent", "[x] Dashboard updated", "[ ] Runbook written"])
        section = self.section("Jira stories")
        self.assertIn("`jira:WID-3`: In Progress, assigned to Eli; assigned to Eli and in progress\n  - acceptance: Events land within a minute\n", section)
        self.assertIn("`jira:WID-7`: In Review, unassigned; named by example-org/widgets#12\n  - acceptance: The endpoint answers 200.\n", section)
        self.assertNotIn("Backfill", section)
        views = [c for c in self.calls() if c[:4] == ["acli", "jira", "workitem", "view"]]
        self.assertEqual(views, [["acli", "jira", "workitem", "view", "WID-7", "--fields", "summary,status,assignee,description", "--json"]])  # UTF-8 names no story

        # A status that moves is one change; a story no longer his is read once more and leaves.
        self.fixtures["jira_view"]["WID-7"]["fields"]["status"] = {"name": "Done", "statusCategory": {"key": "done"}}
        self.fixtures["jira_view"]["WID-3"] = story("WID-3", "Store widget events", "In Progress", "indeterminate", assignee="Alex")
        self.fixtures["jira_search"] = {}
        self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual(sorted(self.events_at("2026-12-18T16:00:00Z")), [("jira:WID-3", "gone"), ("jira:WID-7", "resolved")])
        self.assertEqual(self.item("jira:WID-7")["resolution"], "moved to Done")
        self.assertEqual(self.section("Jira stories"), "")

        # A story Jira no longer shows leaves; one whose read fails stays, and Jira is unread for the run.
        self.fixtures["open"][0]["title"] = "WID-7: Add the widget endpoint; WID-8"
        self.fixtures["jira_view"]["WID-8"] = story("WID-8", "Widget metrics", "To Do", "new")
        self.refresh("2026-12-18T16:10:00Z")
        self.assertEqual(self.item("jira:WID-8")["state"], "open")
        self.fixtures["jira_view"]["WID-8"] = "FAIL"
        self.refresh("2026-12-18T16:15:00Z")
        self.assertEqual((self.item("jira:WID-8")["state"], self.ledger()["sources"]["jira"]["state"]), ("open", "failed"))
        self.assertEqual(self.events_at("2026-12-18T16:15:00Z"), [])
        del self.fixtures["jira_view"]["WID-8"]
        self.refresh("2026-12-18T16:20:00Z")
        self.assertEqual((self.item("jira:WID-8")["state"], self.item("jira:WID-8")["resolution"]), ("gone", "no longer readable in Jira"))
        self.assertEqual(self.ledger()["sources"]["jira"]["state"], "ok")

        # When Jira can't be read it is a gap of its own, and with its setting off it appears nowhere.
        self.fixtures["fail"] = {"acli": "unauthorized"}
        self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(self.ledger()["sources"]["jira"]["state"], "failed")
        self.assertEqual(self.ledger()["sources"]["github"]["state"], "ok")
        self.settings()
        self.refresh("2026-12-18T17:00:00Z")
        self.assertNotIn("jira", self.ledger()["sources"])
        self.assertIsNone(self.item("jira:WID-7"))

    def test_the_open_work_of_someone_eli_covers_for_is_evidence_until_the_cover_ends(self):
        self.settings(jira=True)
        self.refresh("2026-12-18T15:00:00Z")
        self.follow({"covering": [{"name": "Alex Kim", "github": "alex-example", "jira": "alex@example.com", "until": "2026-12-22"},
                                  {"name": "Past Cover", "github": "past-example", "until": "2026-12-01"}]})
        theirs = 'assignee = "alex@example.com" AND statusCategory = "In Progress"'
        prs = [{"number": 44, "title": "Rotate the gear keys", "url": "https://github.com/example-org/gears/pull/44",
                "repository": {"nameWithOwner": "example-org/gears"}, "isDraft": True}]
        stories = [{"key": "WID-9", "fields": {"summary": "Gear key rotation", "status": {"name": "In Progress", "statusCategory": {"key": "indeterminate"}},
                                               "assignee": {"displayName": "Alex Kim"}, "description": None}}]
        self.fixtures["covering_prs"] = {"alex-example": prs}
        self.fixtures["jira_search"] = {theirs: stories}
        self.refresh("2026-12-18T15:30:00Z")
        pr = self.item("covering-pr:example-org/gears#44")
        self.assertEqual((pr["kind"], pr["state"], pr["phase"], pr["facts"]["for"]), ("covering-pr", "open", "draft", "Alex Kim"))
        self.assertIn("- **Alex Kim**, until 2026-12-22\n  - **Rotate the gear keys** (https://github.com/example-org/gears/pull/44) `covering-pr:example-org/gears#44`: draft\n",
                      self.section("Covering for others"))
        self.assertNotIn("Past Cover", self.digest())
        self.assertIn("`jira:WID-9`: In Progress, assigned to Alex Kim; covering for Alex Kim until 2026-12-22", self.section("Jira stories"))
        self.assertEqual([c[3] for c in self.calls() if c[:3] == ["gh", "search", "prs"] and c[3:5] != ["--author", "@me"]], ["--author"])
        self.assertNotIn(["gh", "pr", "view", "https://github.com/example-org/gears/pull/44"], [c[:4] for c in self.calls()])

        self.assertIn("github ok, covering ok, slack (Example) ok", self.digest())

        # A login GitHub can't search and JQL Jira refuses are gaps of their own: Eli's own PRs and
        # stories land, and the covered work stays as last read.
        self.fixtures["covering_prs"]["alex-example"] = self.fixtures["jira_search"][theirs] = "FAIL"
        self.refresh("2026-12-18T16:00:00Z")
        sources = self.ledger()["sources"]
        self.assertEqual((sources["github"]["state"], sources["covering"]["state"], sources["jira"]["state"]), ("ok", "failed", "incomplete"))
        self.assertIn("Alex Kim: gh search prs: exit 1", sources["covering"]["error"])
        self.assertIn("covering for Alex Kim until 2026-12-22: acli jira workitem: exit 1", sources["jira"]["error"])
        self.assertEqual((pr["state"], self.item("jira:WID-9")["state"]), ("open", "open"))
        self.assertEqual(self.events_at("2026-12-18T16:00:00Z"), [])

        # An entry of follow.json that can't be read closes nothing either.
        self.fixtures["covering_prs"]["alex-example"], self.fixtures["jira_search"][theirs] = [], []
        self.follow({"covering": [{"name": "Alex Kim", "github": "alex-example", "jira": "alex@example.com", "until": "Dec 22"}]})
        self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual((self.item("covering-pr:example-org/gears#44")["state"], self.item("jira:WID-9")["state"]), ("open", "open"))
        self.assertIn("covering `Alex Kim`", self.section("follow.json entries I couldn't read"))
        self.follow({"covering": [{"name": "Alex Kim", "github": "alex-example", "jira": "alex@example.com", "until": "2026-12-22"}]})
        self.fixtures["covering_prs"]["alex-example"], self.fixtures["jira_search"][theirs] = prs, stories

        # The day after the cover ends, their work leaves the evidence and is no longer read.
        Path(self.env["CALLS"]).unlink()
        self.fixtures["jira_view"] = {"WID-9": stories[0]}
        self.refresh("2026-12-23T15:30:00Z")
        self.assertEqual({("covering-pr:example-org/gears#44", "gone"), ("jira:WID-9", "gone")} - set(self.events_at("2026-12-23T15:30:00Z")), set())
        self.assertEqual(self.section("Covering for others", "2026-12-23"), "")
        self.assertFalse([c for c in self.calls() if "alex-example" in c or theirs in c])

    # --- a changed fact, recorded once, with no verdict ----------------------

    def test_newly_failing_checks_and_conflicts_are_recorded_once_without_a_flag(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["views"][PR]["statusCheckRollup"] = [{"name": "test", "status": "COMPLETED", "conclusion": "FAILURE"}]
        result = self.refresh("2026-12-18T16:00:00Z")
        self.assertIn("changed", result.stdout)
        self.assertEqual(self.status(NAME)["last_success"]["summary"], "1 change")
        self.assertEqual([(e["key"], e["change"], e["detail"]) for e in self.ledger()["events"] if e["at"] == "2026-12-18T16:00:00Z"],
                         [("pr:example-org/widgets#12", "changed", "review required; checks passing → review required; checks failing: test")])
        self.assertIn("**Add the widget endpoint**", self.section("Open PRs"))
        self.assertIn("review required; checks failing: test", self.section("Open PRs"))
        self.assertNotIn("attention", json.dumps(self.ledger()))
        self.assertNotIn("urgent", json.dumps(self.ledger()["events"]))
        self.assertNotIn("Needs attention", self.digest())
        self.assertIn("unchanged", self.refresh("2026-12-18T16:30:00Z").stdout)
        self.fixtures["views"][PR]["mergeable"] = "CONFLICTING"
        self.refresh("2026-12-18T17:00:00Z")
        self.assertEqual(self.item("pr:example-org/widgets#12")["phase"], "review required; checks failing: test; merge conflicts")

    def test_a_reminder_passing_its_due_time_is_no_event_and_completing_it_resolves(self):
        self.refresh("2026-12-18T19:30:00Z")
        self.refresh("2026-12-18T20:30:00Z")
        self.assertEqual(self.events_at("2026-12-18T20:30:00Z"), [])  # time passing changes no source
        self.assertIn("Reminder: **Send the vendor form**, due Dec 18 3:00 PM", self.section("Today's calendar"))
        self.fixtures["completed"], self.fixtures["reminders"] = self.fixtures["reminders"], []
        self.refresh("2026-12-18T21:30:00Z")
        self.assertEqual(self.events_at("2026-12-18T21:30:00Z"), [("reminder:rem-1", "resolved")])

    # --- deployments -----------------------------------------------------

    DEPLOYS = "repos/example-org/widgets/deployments?per_page=100&page=1"

    def merged_widget(self, body=""):
        self.fixtures["open"] = []
        self.fixtures["merged"] = [{"number": 12, "title": "Add the widget endpoint", "url": PR,
                                    "repository": {"nameWithOwner": "example-org/widgets"}, "closedAt": "2026-12-18T15:50:00Z"}]
        self.fixtures["views"][PR] = {"body": body, "mergeCommit": {"oid": MERGE_SHA}, "mergedAt": "2026-12-18T15:50:00Z", "baseRefName": "main"}

    def deploy_events(self, now):
        return [(e["key"], e["change"], e["detail"]) for e in self.ledger()["events"] if e["at"] == now and e["key"].startswith("deploy:")]

    def test_a_merges_deployments_are_observed_as_they_happen_with_no_open_or_resolved_state(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.merged_widget("Adds it.\n\n- [x] tests\n- [ ] set WIDGET_TOKEN in prod\n")
        api = "repos/example-org/widgets/"
        self.fixtures["api"] = {
            self.DEPLOYS: [
                {"id": 2, "sha": MERGE_SHA, "ref": "main", "environment": "production", "created_at": "2026-12-18T15:55:00Z"},
                {"id": 1, "sha": MERGE_SHA, "ref": "main", "environment": "staging", "created_at": "2026-12-18T15:52:00Z"}],
            f"{api}deployments/1/statuses?per_page=1": [{"state": "success"}],
            f"{api}deployments/2/statuses?per_page=1": [{"state": "in_progress"}],
        }
        self.refresh("2026-12-18T16:00:00Z")
        item = self.item("deploy:example-org/widgets#12")
        self.assertEqual((item["state"], item.get("resolution")), ("observed", None))
        self.assertEqual(item["facts"]["environments"]["production"],
                         {"deployment": 2, "sha": MERGE_SHA, "at": "2026-12-18T15:55:00Z", "state": "in_progress"})
        self.assertEqual(self.deploy_events("2026-12-18T16:00:00Z"),
                         [("deploy:example-org/widgets#12", "new", "production in_progress, staging success")])
        section = self.section("Merged PR deployments")
        self.assertIn("merged Dec 18 10:50 AM; production in_progress, deployed Dec 18 10:55 AM; staging success, deployed Dec 18 10:52 AM", section)
        self.assertIn("unchecked in its body: set WIDGET_TOKEN in prod", section)
        self.assertNotIn("Deployments of", self.section("Closed today"))

        # An in-flight deployment's status is read again until it is final; that change is recorded once.
        self.fixtures["merged"] = []
        self.fixtures["api"][f"{api}deployments/2/statuses?per_page=1"] = [{"state": "success"}]
        self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(self.deploy_events("2026-12-18T16:30:00Z"),
                         [("deploy:example-org/widgets#12", "changed", "production in_progress, staging success → production success, staging success")])
        self.assertEqual(self.item("deploy:example-org/widgets#12")["state"], "observed")
        calls = len(self.calls())
        self.refresh("2026-12-18T17:00:00Z")
        self.assertEqual(self.deploy_events("2026-12-18T17:00:00Z"), [])
        self.assertFalse(any("/statuses" in c[2] for c in self.calls()[calls:] if c[:2] == ["gh", "api"]))  # final: not read again

    def test_a_repo_with_no_deployments_is_one_read_a_run_with_no_gap_and_nothing_owed(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.merged_widget()
        self.refresh("2026-12-18T16:00:00Z")
        self.fixtures["merged"] = []
        for now in ("2026-12-18T16:30:00Z", "2026-12-28T16:30:00Z"):
            calls = len(self.calls())
            self.refresh(now)
            api_calls = [c[2] for c in self.calls()[calls:] if c[:2] == ["gh", "api"]]
            self.assertEqual(api_calls, [self.DEPLOYS])
            self.assertEqual(self.deploy_events(now), [])
            self.assertEqual(self.ledger()["sources"]["github"]["state"], "ok")
        item = self.item("deploy:example-org/widgets#12")
        self.assertEqual((item["state"], item["phase"]), ("observed", "no deployments recorded"))
        self.assertNotIn("github", [g["source"] for g in self.status(NAME)["gaps"]])
        self.assertNotIn("Merged PR deployments", self.digest("2026-12-28"))  # nothing about it today

    def test_a_later_deployment_of_an_old_merge_is_found_in_the_window_it_happens(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.merged_widget()
        self.refresh("2026-12-18T16:00:00Z")
        self.fixtures["merged"] = []
        self.refresh("2027-01-19T16:00:00Z")
        later = "b" * 40
        api = "repos/example-org/widgets/"
        self.fixtures["api"] = {
            self.DEPLOYS: [
                {"id": 7, "sha": later, "ref": "main", "environment": "production", "created_at": "2027-01-20T15:00:00Z"},
                {"id": 6, "sha": "c" * 40, "ref": "main", "environment": "production", "created_at": "2027-01-10T15:00:00Z"}],
            f"{api}compare/{MERGE_SHA}...{later}": {"status": "ahead"},
            f"{api}deployments/7/statuses?per_page=1": [{"state": "success"}],
        }
        self.refresh("2027-01-20T16:00:00Z")
        self.assertEqual(self.deploy_events("2027-01-20T16:00:00Z"),
                         [("deploy:example-org/widgets#12", "changed", "no deployments recorded → production success")])
        self.assertFalse(any(f"...{'c' * 40}" in c[2] for c in self.calls() if c[:2] == ["gh", "api"]))  # before the window
        self.assertIn("production success, deployed Jan 20 10:00 AM", self.section("Merged PR deployments", day="2027-01-20"))
        self.assertEqual(self.item("deploy:example-org/widgets#12")["state"], "observed")

    def test_a_scheduled_release_of_a_later_commit_counts_as_deploying_the_merge(self):
        later, older = "b" * 40, "d" * 40
        self.merged_widget()
        api = "repos/example-org/widgets/"
        self.fixtures["api"] = {
            self.DEPLOYS: [
                {"id": 12, "sha": later, "ref": "main", "environment": "production-scheduled", "created_at": "2026-12-18T16:10:00Z"},
                {"id": 11, "sha": older, "ref": "main", "environment": "production-scheduled", "created_at": "2026-12-18T14:00:00Z"}],
            f"{api}compare/{MERGE_SHA}...{later}": {"status": "ahead"},
            f"{api}deployments/12/statuses?per_page=1": [{"state": "failure"}],
        }
        self.refresh("2026-12-18T16:30:00Z")
        item = self.item("deploy:example-org/widgets#12")
        self.assertEqual(item["facts"]["environments"]["production-scheduled"]["state"], "failure")
        self.assertIn("production-scheduled failure", self.section("Merged PR deployments"))
        compared = [c[2] for c in self.calls() if c[:2] == ["gh", "api"] and "/compare/" in c[2]]
        self.assertNotIn(f"{api}compare/{MERGE_SHA}...{older}", compared)  # deployed before the merge

        # A later release that includes it succeeds: a new deployment replaces the failed one.
        self.fixtures["merged"] = []
        newer = "e" * 40
        self.fixtures["api"][self.DEPLOYS] = [
            {"id": 13, "sha": newer, "ref": "main", "environment": "production-scheduled", "created_at": "2026-12-18T16:50:00Z"}]
        self.fixtures["api"][f"{api}compare/{MERGE_SHA}...{newer}"] = {"status": "ahead"}
        self.fixtures["api"][f"{api}deployments/13/statuses?per_page=1"] = [{"state": "success"}]
        self.refresh("2026-12-18T17:00:00Z")
        item = self.item("deploy:example-org/widgets#12")
        self.assertEqual((item["state"], item["facts"]["environments"]["production-scheduled"]["deployment"]), ("observed", 13))
        self.assertEqual(item["phase"], "production-scheduled success")

    def test_another_prs_deploy_built_on_the_merge_is_not_this_prs_deploy(self):
        branch_ci, release = "e" * 40, "f" * 40
        self.merged_widget()
        api = "repos/example-org/widgets/"
        self.fixtures["api"] = {
            # A later PR's CI merge commit, on a newer main, so it descends from this merge too.
            self.DEPLOYS: [
                {"id": 20, "sha": branch_ci, "ref": "later-feature", "environment": "production", "created_at": "2026-12-18T16:15:00Z"},
                {"id": 21, "sha": release, "ref": "main", "environment": "production", "created_at": "2026-12-18T16:10:00Z"}],
            f"{api}compare/{MERGE_SHA}...{branch_ci}": {"status": "ahead"},
            f"{api}compare/{MERGE_SHA}...{release}": {"status": "ahead"},
            f"{api}deployments/20/statuses?per_page=1": [{"state": "failure"}],
            f"{api}deployments/21/statuses?per_page=1": [{"state": "success"}],
        }
        self.refresh("2026-12-18T16:30:00Z")
        item = self.item("deploy:example-org/widgets#12")
        self.assertEqual(item["phase"], "production success")
        self.assertFalse(any("deployments/20/" in c[2] for c in self.calls() if c[:2] == ["gh", "api"]))
        self.assertFalse(any(f"compare/{MERGE_SHA}...{branch_ci}" in c[2] for c in self.calls() if c[:2] == ["gh", "api"]))

    def test_later_ci_on_main_in_a_test_environment_is_not_this_prs_deploy(self):
        main_ci, release = "1" * 40, "2" * 40
        self.merged_widget()
        api = "repos/example-org/widgets/"
        self.fixtures["api"] = {
            self.DEPLOYS: [
                # This PR's own push to main ran its tests in development and passed.
                {"id": 30, "sha": MERGE_SHA, "ref": "main", "environment": "development", "created_at": "2026-12-18T15:52:00Z"},
                # A later push to main failed its tests there; it isn't this merge's deployment.
                {"id": 31, "sha": main_ci, "ref": "main", "environment": "development", "created_at": "2026-12-18T16:15:00Z"},
                {"id": 32, "sha": release, "ref": "main", "environment": "production-scheduled", "created_at": "2026-12-18T16:20:00Z"}],
            f"{api}compare/{MERGE_SHA}...{main_ci}": {"status": "ahead"},
            f"{api}compare/{MERGE_SHA}...{release}": {"status": "ahead"},
            f"{api}deployments/30/statuses?per_page=1": [{"state": "success"}],
            f"{api}deployments/31/statuses?per_page=1": [{"state": "failure"}],
            f"{api}deployments/32/statuses?per_page=1": [{"state": "success"}],
        }
        self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(self.item("deploy:example-org/widgets#12")["phase"], "development success, production-scheduled success")

    def test_the_merges_own_test_deploy_stays_in_view_however_many_deploys_follow(self):
        self.merged_widget()
        api = "repos/example-org/widgets/"
        self.fixtures["api"] = {
            self.DEPLOYS: [{"id": 40, "sha": MERGE_SHA, "ref": "main", "environment": "development", "created_at": "2026-12-18T15:52:00Z"}],
            f"{api}deployments/40/statuses?per_page=1": [{"state": "failure"}],
        }
        self.refresh("2026-12-18T16:00:00Z")
        self.assertIn("development failure", self.section("Merged PR deployments"))
        self.fixtures["merged"] = []
        # Dozens of later deploys from other branches change nothing for this merge.
        self.fixtures["api"][self.DEPLOYS] = [
            {"id": 100 + n, "sha": f"{n:040x}", "ref": f"branch-{n}", "environment": "production", "created_at": f"2026-12-18T16:{n % 60:02d}:00Z"}
            for n in range(30)]
        self.refresh("2026-12-18T16:30:00Z")
        self.refresh("2026-12-18T17:00:00Z")
        self.assertEqual(self.deploy_events("2026-12-18T16:30:00Z") + self.deploy_events("2026-12-18T17:00:00Z"), [])
        self.assertEqual(self.item("deploy:example-org/widgets#12")["phase"], "development failure")

    def test_a_repo_whose_deployments_cant_be_read_is_its_own_gap_and_the_rest_of_github_lands(self):
        self.refresh("2026-12-18T15:30:00Z")
        secret = "https://github.com/example-org/secret/pull/3"
        self.fixtures["merged"] = [{"number": 3, "title": "Secret change", "url": secret,
                                    "repository": {"nameWithOwner": "example-org/secret"}, "closedAt": "2026-12-18T15:40:00Z"}]
        self.fixtures["views"][secret] = {"body": "", "mergeCommit": {"oid": "3" * 40}, "mergedAt": "2026-12-18T15:40:00Z", "baseRefName": "main"}
        self.fixtures["api"]["repos/example-org/secret/deployments?per_page=100&page=1"] = "FAIL"
        self.fixtures["views"][PR]["statusCheckRollup"] = [{"name": "test", "status": "COMPLETED", "conclusion": "FAILURE"}]
        for now in ("2026-12-18T16:00:00Z", "2026-12-18T16:30:00Z"):
            result = self.refresh(now)
            self.assertEqual(result.returncode, 0, result.stdout)
            self.assertIn("gaps: deployments of example-org/secret gh api repos/example-org/secret/deployments?per_page=100&page=1: exit 1",
                          result.stdout)
            sources = self.ledger()["sources"]
            self.assertEqual(sources["github"]["state"], "ok")
            self.assertEqual({k: sources["deployments of example-org/secret"][k] for k in ("state", "since", "through")},
                             {"state": "failed", "since": "2026-12-18T16:00:00Z", "through": None})
        # The rest of GitHub landed: the merge, its deploy item, and the open PR's failing checks.
        self.assertEqual(self.item("pr:example-org/secret#3")["state"], "resolved")
        self.assertEqual(self.item("deploy:example-org/secret#3")["phase"], "no deployments recorded")
        self.assertIn("checks failing: test", self.item("pr:example-org/widgets#12")["phase"])
        # Readable again, a day later: a deployment made during the outage is still seen, and the gap closes.
        self.fixtures["merged"] = []
        self.fixtures["api"]["repos/example-org/secret/deployments?per_page=100&page=1"] = [
            {"id": 5, "sha": "3" * 40, "ref": "main", "environment": "production", "created_at": "2026-12-18T15:45:00Z"}]
        self.fixtures["api"]["repos/example-org/secret/deployments/5/statuses?per_page=1"] = [{"state": "success"}]
        self.refresh("2026-12-19T17:00:00Z")
        self.assertEqual(self.item("deploy:example-org/secret#3")["phase"], "production success")
        self.assertNotIn("deployments of example-org/secret", self.ledger()["sources"])
        self.assertEqual(self.ledger()["deployments_read"]["example-org/secret"], "2026-12-19T17:00:00Z")

    def test_a_long_backlog_moves_forward_every_run_within_the_page_budget(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.merged_widget()
        self.refresh("2026-12-18T16:00:00Z")
        self.fixtures["merged"] = []
        api = "repos/example-org/widgets/"
        for page in range(1, 11):
            self.fixtures["api"][f"{api}deployments?per_page=100&page={page}"] = [
                {"id": page * 1000 + n, "sha": "9" * 40, "ref": f"b-{n}", "environment": "preview", "created_at": "2026-12-18T16:05:00Z"}
                for n in range(100)]
        self.fixtures["api"][f"{api}deployments?per_page=100&page=11"] = [
            {"id": 7, "sha": MERGE_SHA, "ref": "main", "environment": "production", "created_at": "2026-12-18T16:01:00Z"}]
        self.fixtures["api"][f"{api}deployments/7/statuses?per_page=1"] = [{"state": "success"}]
        read = []
        for now in ("2026-12-18T16:30:00Z", "2026-12-18T17:00:00Z", "2026-12-18T17:30:00Z"):
            calls = len(self.calls())
            self.refresh(now)
            pages = [int(c[2].rsplit("=", 1)[1]) for c in self.calls()[calls:] if c[:2] == ["gh", "api"] and "deployments?per_page" in c[2]]
            self.assertLessEqual(len(pages), 5)
            read.append(pages)
        self.assertEqual(read, [[1, 2, 3, 4, 5], [1, 6, 7, 8, 9], [1, 10, 11]])
        self.assertEqual(self.item("deploy:example-org/widgets#12")["phase"], "production success")
        self.assertNotIn("deployments of example-org/widgets", self.ledger()["sources"])

    def test_more_deployments_than_a_run_reads_are_read_on_into_by_later_runs_until_the_gap_clears(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.merged_widget()
        self.refresh("2026-12-18T16:00:00Z")
        self.fixtures["merged"] = []
        api = "repos/example-org/widgets/"
        # Five full pages of other branches' preview deploys, newest first, then this merge's production deploy on page 6.
        for page in range(1, 6):
            self.fixtures["api"][f"{api}deployments?per_page=100&page={page}"] = [
                {"id": page * 1000 + n, "sha": "9" * 40, "ref": f"b-{n}", "environment": "preview", "created_at": "2026-12-18T16:05:00Z"}
                for n in range(100)]
        self.fixtures["api"][f"{api}deployments?per_page=100&page=6"] = [
            {"id": 7, "sha": MERGE_SHA, "ref": "main", "environment": "production", "created_at": "2026-12-18T16:01:00Z"}]
        self.fixtures["api"][f"{api}deployments/7/statuses?per_page=1"] = [{"state": "success"}]
        self.refresh("2026-12-18T16:30:00Z")
        sources = self.ledger()["sources"]
        self.assertEqual(sources["github"]["state"], "ok")  # only that repo's deployments are short
        source = sources["deployments of example-org/widgets"]
        self.assertEqual((source["state"], source["through"]), ("incomplete", "2026-12-18T15:45:00Z"))
        self.assertIn("deployments from Dec 18 10:45 AM to Dec 18 11:05 AM not read yet; read on from page 6 next run", source["error"])
        self.assertEqual(self.item("deploy:example-org/widgets#12")["phase"], "no deployments recorded")  # not marked covered
        self.assertEqual(self.status(NAME)["state"], "partial")

        # The next run reads what's new, then reads on from page 6: the merge's deployment is reached and the gap clears.
        calls = len(self.calls())
        self.refresh("2026-12-18T17:00:00Z")
        pages = [c[2] for c in self.calls()[calls:] if c[:2] == ["gh", "api"] and "deployments?per_page" in c[2]]
        self.assertEqual(pages, [f"{api}deployments?per_page=100&page=1", f"{api}deployments?per_page=100&page=6"])
        self.assertEqual(self.item("deploy:example-org/widgets#12")["phase"], "production success")
        self.assertNotIn("deployments of example-org/widgets", self.ledger()["sources"])
        self.assertEqual(self.ledger()["deployment_backlog"], {})
        self.assertNotIn("deployments of example-org/widgets", [g["source"] for g in self.status(NAME)["gaps"]])

    # --- left-out repo owners ------------------------------------------

    def leave_out(self, *owners):
        """The skill's merged config.json, as `dot merge` writes it."""
        write(Path(self.env["WORKBENCH_INTEL_CONFIG"]),
              json.dumps({"leave_out": {"machines": {}, "repo_owners": list(owners)}}))

    def test_a_left_out_repo_owners_prs_and_deploys_appear_nowhere_and_are_not_read(self):
        work_open, work_merged, work_blocker = (f"https://github.com/Work-Org/mono/pull/{n}" for n in (5, 6, 7))
        write(self.workbench / ".tickets/waiting/003-ship-mono.md",
              f"---\nAssigned-To: Eli\nTags: []\nBlocked-By: []\nWaiting-On:\n  - {work_blocker}\n  - {BLOCKER_PR}\n---\n\n# ship mono\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "work ticket")
        self.fixtures["open"].append({"number": 5, "title": "Work change", "url": work_open,
                                      "repository": {"nameWithOwner": "Work-Org/mono"}, "isDraft": False})
        self.fixtures["merged"] = [{"number": 6, "title": "Work merge", "url": work_merged,
                                    "repository": {"nameWithOwner": "Work-Org/mono"}, "closedAt": "2026-12-18T15:10:00Z"}]
        self.fixtures["views"].update({
            work_open: {"reviewDecision": "APPROVED", "isDraft": False, "mergeable": "MERGEABLE", "statusCheckRollup": []},
            work_merged: {"body": "", "mergeCommit": {"oid": "6" * 40}, "mergedAt": "2026-12-18T15:10:00Z", "baseRefName": "main"},
            work_blocker: {"state": "OPEN", "title": "Work blocker"},
        })
        self.fixtures["api"]["repos/Work-Org/mono/deployments?per_page=100&page=1"] = "FAIL"  # this login can't read it
        self.leave_out()  # the work profile's merged config: nothing left out, so work is recorded as before
        result = self.refresh("2026-12-18T15:30:00Z")
        self.assertIn("gaps: deployments of Work-Org/mono", result.stdout)
        self.assertTrue({"pr:Work-Org/mono#5", "pr:Work-Org/mono#6", "deploy:Work-Org/mono#6"} <= set(self.ledger()["items"]))
        self.assertIn("Work-Org/mono#7 open", self.section("Waiting on others"))

        self.leave_out("work-org")
        calls = len(self.calls())
        result = self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("gaps", result.stdout)
        self.assertEqual(self.status(NAME)["state"], "fresh")
        # Gone from the ledger, its changes and cursors, and today's file; the rest stays. The action
        # item's Waiting-On list is its ticket's own words, kept as written.
        ledger = self.ledger()
        self.assertIn(work_blocker, ledger["items"]["action:003"]["facts"].pop("waiting_on"))
        self.assertNotIn("work-org", json.dumps(ledger).lower())
        self.assertNotIn("work-org", self.digest().replace(work_blocker, "").lower())
        self.assertIn("pr:example-org/widgets#12", self.ledger()["items"])
        self.assertEqual(self.item("action:003")["facts"]["blockers"], [{"pr": "pr:example-org/gears#7", "state": "open"}])
        self.assertIn("example-org/gears#7 open", self.section("Waiting on others"))
        # And not read: no work PR view or deployment read reaches GitHub.
        self.assertFalse([c for c in self.calls()[calls:] if "work-org" in json.dumps(c).lower()])
        self.assertIn("unchanged", self.refresh("2026-12-18T16:30:00Z").stdout)

    def test_a_merged_blocker_is_recorded_on_the_waiting_action_item(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["views"][BLOCKER_PR] = {"state": "MERGED", "title": "Gear config"}
        self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual([(e["key"], e["change"], e["detail"]) for e in self.ledger()["events"] if e["at"] == "2026-12-18T16:00:00Z"],
                         [("action:002", "blocker", "example-org/gears#7 merged")])
        self.assertIn("**ship gears**", self.section("Waiting on others"))
        self.assertIn("example-org/gears#7 merged", self.section("Waiting on others"))
        self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(self.events_at("2026-12-18T16:30:00Z"), [])

    def test_unreadable_action_items_leave_their_blocker_evidence_alone(self):
        self.fixtures["views"][BLOCKER_PR] = {"state": "MERGED", "title": "Gear config"}
        self.refresh("2026-12-18T15:30:00Z")
        self.assertEqual(self.item("action:002")["facts"]["blockers"], [{"pr": "pr:example-org/gears#7", "state": "merged"}])
        ticket = self.workbench / ".tickets/todo/001-write-the-widget-guide.md"
        original = ticket.read_bytes()
        ticket.write_bytes(original + b"\xff\n")
        self.git("commit", "-qam", "garbled ticket")
        self.refresh("2026-12-18T16:00:00Z")
        self.assertIn("action items unexpected output (UnicodeDecodeError", self.cli("status", NAME).stdout)
        self.assertEqual(self.events_at("2026-12-18T16:00:00Z"), [])
        self.assertEqual(self.item("action:002")["facts"]["blockers"], [{"pr": "pr:example-org/gears#7", "state": "merged"}])
        ticket.write_bytes(original)
        self.git("commit", "-qam", "fixed ticket")
        self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(self.events_at("2026-12-18T16:30:00Z"), [])  # the same state isn't recorded again

    def test_an_action_item_done_by_hand_is_resolved(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.git("mv", ".tickets/todo/001-write-the-widget-guide.md", ".tickets/done/001-write-the-widget-guide.md")
        self.git("commit", "-qm", "001 done")
        self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual(self.events_at("2026-12-18T16:00:00Z"), [("action:001", "resolved")])

    # --- stale and failing sources --------------------------------------

    def test_stale_mail_is_a_gap_and_resolves_nothing(self):
        self.refresh("2026-12-18T15:30:00Z")
        before = {k: v for k, v in self.ledger()["items"].items() if v["kind"] == "mail"}
        self.fixtures["newest"] = [{"id": "800", "date_iso": "2026-12-15T12:00:00Z"}]
        self.fixtures["mail"] = []
        result = self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual(result.returncode, 0)
        self.assertIn("gaps: mail stale since Dec 15 7:00 AM: Mail.app isn't syncing", result.stdout)
        entry = self.status(NAME)
        self.assertEqual(entry["state"], "partial")
        self.assertEqual([g["source"] for g in entry["gaps"]], ["mail"])
        self.assertIn("nothing is known from those sources after their own coverage", self.cli("status", NAME).stdout)
        after = {k: v for k, v in self.ledger()["items"].items() if v["kind"] == "mail"}
        self.assertEqual({k: v["state"] for k, v in after.items()}, {k: v["state"] for k, v in before.items()})
        self.assertIn("mail stale since Dec 15 7:00 AM", self.digest().split("---")[1])
        self.assertIn("Its items are as of Dec 18 10:30 AM; nothing after that is known.", self.section("Gaps"))

    def test_a_failed_source_keeps_its_items_and_rereads_its_window(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["fail"] = {"slackcli": "slack: invalid_auth"}
        self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual(self.item(f"slack:{THREAD}")["state"], "open")
        self.assertEqual(self.ledger()["sources"][SLACK]["through"], "2026-12-18T15:30:00Z")
        # A mention made while Slack was unreadable, before the last run's end.
        late = {**FIXTURES["mentions"][0], "ts": "1797608400.000500", "channel": {"id": "C0SYNTH03", "name": "gears"},
                "permalink": "https://example.slack.com/archives/C0SYNTH03/p1797608400000500"}
        self.fixtures["fail"] = {}
        self.fixtures["mentions"] = [late]
        self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(self.item("slack:C0SYNTH03:1797608400.000500")["state"], "open")
        self.assertEqual(self.status(NAME)["state"], "fresh")
        self.assertNotIn("## Gaps", self.digest())

    def test_unexpected_output_from_one_source_is_its_gap_alone(self):
        self.fixtures["open"] = [{"title": "no number", "url": PR, "repository": {"nameWithOwner": "example-org/widgets"}}]
        result = self.refresh("2026-12-18T15:30:00Z")
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn("gaps: github unexpected output (KeyError", result.stdout)
        self.assertIn(f"slack:{THREAD}", self.ledger()["items"])
        self.assertFalse(any(k.startswith("pr:") for k in self.ledger()["items"]))

    # slackcli 0.21 with no matching messages: nothing on stdout, exit 0, and on stderr its
    # spinner, the result line and a version notice.
    NONE_FOUND = ('- Searching for "<@U0ELI0001> after:2026-12-17"...\r\x1b[32m✔\x1b[39m No messages found\n'
                  "A new version of slackcli is available: 0.22.0\n")

    def test_a_search_with_no_mentions_reads_slack_whole_and_still_rechecks_open_asks(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["search_raw"] = {"stdout": "", "stderr": self.NONE_FOUND, "code": 0}
        calls = len(self.calls())
        result = self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.ledger()["sources"][SLACK], {"state": "ok", "through": "2026-12-18T16:00:00Z"})
        self.assertIn(["slackcli", "conversations", "read", "C0SYNTH01", "--workspace=T0EXAMPLE", "--thread-ts=1797606000.000100", "--limit=200", "--json"],
                      self.calls()[calls:])
        self.assertEqual(self.item(f"slack:{THREAD}")["state"], "open")
        self.assertEqual(self.item(f"slack:{THREAD}")["facts"]["checked"], "2026-12-18T16:00:00Z")
        self.assertEqual(self.status(NAME)["state"], "fresh")
        self.assertNotIn("## Gaps", self.digest())

    def test_a_first_quiet_day_with_no_mentions_lands_without_a_slack_gap(self):
        self.fixtures["search_raw"] = {"stdout": "", "stderr": "✔ No messages found\n", "code": 0}
        result = self.refresh("2026-12-18T15:30:00Z")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.ledger()["sources"][SLACK]["state"], "ok")
        self.assertFalse(any(k.startswith("slack:") for k in self.ledger()["items"]))

    def test_search_output_that_only_looks_empty_is_still_a_slack_gap(self):
        cases = {
            "nothing at all": {"stdout": "", "stderr": "", "code": 0},
            "progress but no result": {"stdout": "", "stderr": '- Searching for "x"...\n', "code": 0},
            "the line inside other text": {"stdout": "", "stderr": "✔ No messages found in #widgets\n", "code": 0},
            "stdout that isn't JSON": {"stdout": "rate limited\n", "stderr": self.NONE_FOUND, "code": 0},
            "truncated JSON": {"stdout": '{"matches": [', "stderr": self.NONE_FOUND, "code": 0},
            "a failed search": {"stdout": "", "stderr": self.NONE_FOUND, "code": 1},
        }
        for minute, (name, raw) in enumerate(cases.items()):
            with self.subTest(name):
                self.fixtures.pop("search_raw", None)
                self.refresh(f"2026-12-18T15:{minute * 2:02d}:00Z")
                self.fixtures["search_raw"] = raw
                result = self.refresh(f"2026-12-18T15:{minute * 2 + 1:02d}:00Z")
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                slack = self.ledger()["sources"][SLACK]
                self.assertEqual(slack["state"], "failed")
                self.assertEqual(slack["through"], f"2026-12-18T15:{minute * 2:02d}:00Z")  # the window is read again
                self.assertIn("exit 1" if raw["code"] else "output isn't JSON", slack["error"])
                self.assertEqual(self.item(f"slack:{THREAD}")["state"], "open")

    def mentions(self, count, start=1797600000):
        """`count` synthetic mention threads, one a minute, each in its own channel."""
        found = []
        for n in range(count):
            ts = f"{start + 60 * n}.000100"
            channel = f"C0MANY{n:04d}"
            found.append({"ts": ts, "user": "U0ALEX001", "username": "alex", "channel": {"id": channel, "name": f"c{n}"},
                          "text": f"<@U0ELI0001> ask {n}", "permalink": f"https://example.slack.com/archives/{channel}/p{ts.replace('.', '')}"})
        return found

    def test_more_mention_threads_than_one_run_reads_are_read_by_the_next(self):
        self.fixtures["mentions"] = self.mentions(45)
        self.refresh("2026-12-18T15:30:00Z")
        slack = [k for k, v in self.ledger()["items"].items() if v["kind"] == "slack"]
        self.assertEqual(len(slack), 40)
        self.assertIn("slack:C0MANY0000:1797600000.000100", slack)  # the oldest are read first
        source = self.ledger()["sources"][SLACK]
        self.assertEqual(source["state"], "incomplete")
        self.assertEqual(source["through"], "2026-12-18T14:00:00Z")  # the first unread mention
        self.assertIn("read 40 of 45 new mention threads", self.section("Gaps"))
        self.assertEqual(self.status(NAME)["state"], "partial")

        self.fixtures["mentions"] = [m for m in self.fixtures["mentions"] if float(m["ts"]) >= 1797600000 + 60 * 25]
        self.refresh("2026-12-18T16:00:00Z")
        slack = [k for k, v in self.ledger()["items"].items() if v["kind"] == "slack"]
        self.assertEqual(len(slack), 45)  # none lost
        source = self.ledger()["sources"][SLACK]
        self.assertEqual(source["through"], "2026-12-18T16:00:00Z")  # every mention read; only re-checks were short
        self.assertNotIn("new mention threads", source["error"])
        self.assertIn("5 open mentions weren't re-checked", source["error"])
        self.assertEqual(source["since"], "2026-12-18T15:30:00Z")  # short since the first short run
        self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(self.ledger()["sources"][SLACK]["state"], "incomplete")  # 45 open asks, 40 a run
        self.assertEqual(self.ledger()["sources"][SLACK]["since"], "2026-12-18T15:30:00Z")
        self.fixtures["mentions"] = []
        for n in range(5):  # Eli answers five; once 40 are open, every one is re-checked each run
            channel, ts = f"C0MANY{n:04d}", f"{1797600000 + 60 * n}.000100"
            self.fixtures["threads"][f"{channel}:{ts}"] = [{"ts": "1797612000.000100", "user": "U0ELI0001", "text": "done"}]
        self.refresh("2026-12-18T17:00:00Z")
        self.refresh("2026-12-18T17:30:00Z")
        replied = [k for k, v in self.ledger()["items"].items() if v["kind"] == "slack" and v["state"] == "replied"]
        self.assertEqual(len(replied), 5)
        self.refresh("2026-12-18T18:00:00Z")
        self.assertEqual(self.ledger()["sources"][SLACK]["state"], "ok")

    def test_open_asks_beyond_the_cap_are_rechecked_in_turn(self):
        self.fixtures["mentions"] = self.mentions(40)
        self.refresh("2026-12-18T15:30:00Z")
        # 35 new threads from 15:30, all with an older floor than now, so the search keeps finding them.
        self.fixtures["mentions"] = [{**m, "channel": {"id": "C0NEW" + m["channel"]["id"][6:], "name": "n"},
                                      "permalink": m["permalink"].replace("C0MANY", "C0NEW")}
                                     for m in self.mentions(35, start=1797607800)]
        self.refresh("2026-12-18T16:30:00Z")
        error = self.ledger()["sources"][SLACK]["error"]
        self.assertIn("read 30 of 35 new mention threads", error)  # 10 of 40 kept for re-checks
        self.assertIn("30 open mentions weren't re-checked this run; they stay as last read", error)
        checked = [v["facts"]["checked"] for k, v in self.ledger()["items"].items() if k.startswith("slack:")]
        self.assertEqual(checked.count("2026-12-18T16:30:00Z"), 40)
        self.refresh("2026-12-18T17:00:00Z")
        self.refresh("2026-12-18T17:30:00Z")
        items = {k: v for k, v in self.ledger()["items"].items() if k.startswith("slack:")}
        self.assertEqual(len(items), 75)  # the 5 cut off by the cap were found from the cut
        # Least recently checked first: no open ask goes more than two runs unchecked.
        self.assertEqual([k for k, v in items.items() if v["facts"]["checked"] < "2026-12-18T17:00:00Z"], [])
        self.assertIn("weren't re-checked", self.ledger()["sources"][SLACK]["error"])  # 75 open asks stay incomplete

    def test_an_old_open_mention_is_still_read_and_records_a_later_reply(self):
        self.refresh("2026-12-18T15:30:00Z")
        # Ten days on, with no new search hits: it is still re-read, and nothing closes for its age.
        self.fixtures["mentions"] = []
        calls = len(self.calls())
        self.refresh("2026-12-28T16:00:00Z")
        self.assertIn(["slackcli", "conversations", "read", "C0SYNTH01", "--workspace=T0EXAMPLE", "--thread-ts=1797606000.000100", "--limit=200", "--json"],
                      self.calls()[calls:])
        self.assertEqual(self.item(f"slack:{THREAD}")["state"], "open")
        self.assertEqual([e for e in self.events_at("2026-12-28T16:00:00Z") if e[0].startswith("slack:")], [])
        self.fixtures["threads"][THREAD].append({"ts": "1798473600.000100", "user": "U0ELI0001", "text": "finally done"})
        self.refresh("2026-12-29T16:00:00Z")
        self.assertIn((f"slack:{THREAD}", "replied"), self.events_at("2026-12-29T16:00:00Z"))

    def test_no_readable_source_lands_nothing(self):
        self.fixtures["fail"] = {"gh": "gh: HTTP 401", "slackcli": "invalid_auth", "apple": "no Full Disk Access"}
        result = self.refresh("2026-12-18T15:30:00Z")
        self.assertEqual(result.returncode, 1)
        self.assertIn("no source outside the Workbench could be read", result.stdout)
        self.assertEqual(self.subjects()[0], "seed")
        self.assertEqual(self.status(NAME)["state"], "unavailable")

    # --- corrections -----------------------------------------------------

    def test_corrections_hold_without_being_rewritten_until_new_activity(self):
        self.fixtures["views"][PR]["statusCheckRollup"] = [{"name": "lint", "status": "COMPLETED", "conclusion": "FAILURE"}]
        self.refresh("2026-12-18T15:30:00Z")
        self.correct(f"- 2026-12-18T15:40:00Z `slack:{THREAD}` resolved — answered on a call")
        text = self.correct("- 2026-12-18T15:41:00Z `pr:example-org/widgets#12` not-urgent — known flake")
        self.refresh("2026-12-18T16:00:00Z")
        # Recorded once, as Eli's: not filtered out as something he already knows.
        self.assertEqual([(e["key"], e["change"], e["detail"]) for e in self.ledger()["events"] if e["at"] == "2026-12-18T16:00:00Z"],
                         [(f"slack:{THREAD}", "resolved", "Eli: answered on a call")])
        self.assertEqual((self.workbench / NAME / "corrections.md").read_text(), text)
        self.assertEqual(self.item(f"slack:{THREAD}")["state"], "resolved")
        self.assertEqual(self.item(f"slack:{THREAD}")["evidence"]["state"], "open")
        self.assertNotIn("widget schema", self.section("Mentions and mail with no reply from Eli seen"))
        # not-urgent changes no fact; it is Eli's word, kept beside the item.
        self.assertEqual(self.item("pr:example-org/widgets#12")["correction"]["verb"], "not-urgent")
        self.assertIn("Eli: not urgent (known flake)", self.section("Open PRs"))
        self.assertIn("unchanged", self.refresh("2026-12-18T16:10:00Z").stdout)

        # A new mention after the correction reopens the ask; the waived check stays waived.
        self.fixtures["mentions"] = [{**FIXTURES["mentions"][0], "ts": "1797610200.000600", "text": "<@U0ELI0001> one more thing",
                                      "permalink": "https://example.slack.com/archives/C0SYNTH01/p1797610200000600?thread_ts=1797606000.000100"}]
        self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(self.events_at("2026-12-18T16:30:00Z"), [(f"slack:{THREAD}", "reopened")])
        self.assertIn("new activity Dec 18 11:10 AM, after the correction", self.section("Mentions and mail with no reply from Eli seen"))
        self.assertEqual((self.workbench / NAME / "corrections.md").read_text(), text)

    def test_a_muted_item_stays_out_entirely(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.correct(f"- 2026-12-18T15:40:00Z `slack:{THREAD}` mute")
        self.correct("- not a correction")
        self.fixtures["threads"][THREAD].append({"ts": "1797608400.000300", "user": "U0ELI0001", "text": "ok"})
        self.assertIn("unchanged", self.refresh("2026-12-18T16:00:00Z").stdout)
        self.assertNotIn(f"slack:{THREAD}", self.digest().split("## Changes today")[0])
        self.assertIn("- - not a correction", self.section("Corrections I couldn't read"))

    def test_an_uncommitted_correction_defers_the_run(self):
        self.refresh("2026-12-18T15:30:00Z")
        path = self.workbench / NAME / "corrections.md"
        path.write_text(path.read_text() + f"- 2026-12-18T15:40:00Z `slack:{THREAD}` mute\n")
        result = self.refresh("2026-12-18T16:00:00Z")
        self.assertIn("deferred", result.stdout)
        self.assertIn("mute", path.read_text())

    # --- the next day ----------------------------------------------------

    def test_a_new_day_starts_a_new_file_and_drops_yesterdays_meetings_without_events(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["events"] = [e for e in FIXTURES["events"] if e["allDay"]]
        self.fixtures["reminders"] = []
        self.refresh("2026-12-19T14:00:00Z")
        self.assertFalse(any(k.startswith("event:") for k in self.ledger()["items"]))
        self.assertNotIn("event:", json.dumps(self.events_at("2026-12-19T14:00:00Z")))
        self.assertIn("Covers-From: 2026-12-18T15:30:00Z", self.digest("2026-12-19"))
        self.assertIn("Standup", self.digest("2026-12-18"))


if __name__ == "__main__":
    unittest.main()
