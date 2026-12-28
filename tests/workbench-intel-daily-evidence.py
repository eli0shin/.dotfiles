#!/usr/bin/env python3
"""Run with python3 tests/workbench-intel-daily-evidence.py.

The daily-evidence collector against a synthetic Workbench, through the real
runner, with stub gh, slackcli, apple and acli that answer from a fixture file and
log every call. Nothing reaches a real service.
"""

import copy
import hashlib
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
    if args[:2] == ["search", "prs"]:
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
        elif args[2].startswith("is:dm"):  # every DM and group DM
            out = {"matches": fx.get("dms", []), "page": 1, "pages": 1}
        elif args[2].startswith("in:#"):  # a channel he watches
            out = {"matches": fx.get("in", {}).get(args[2].split()[0][4:], []), "page": 1, "pages": 1}
        else:
            out = {"matches": fx.get("workspace_mentions", {}).get(workspace, fx["mentions"]), "page": 1, "pages": 1}
    elif args[:2] == ["users", "info"]:
        out = fx.get("users", {}).get(args[2])
    elif args[:2] == ["conversations", "read"] and "--exclude-replies" in args:  # a channel's posts since --oldest
        channel = fx.get("channels", {}).get(args[2], {"messages": []})
        out = {**channel, "messages": [m for m in channel["messages"] if float(m["ts"]) > float(opt("--oldest"))]}
    elif args[:2] == ["conversations", "read"]:
        out = {"messages": fx["threads"].get(f"{args[2]}:{opt('--thread-ts')}", [])}
elif tool in ("apple", "tbird"):
    if args == ["status", "--json"]:
        out = {"running": True, "mail": fx.get("tbird_mail", [])}
    elif args[:2] == ["mail", "search"]:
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
    elif args[:2] == ["whatsapp", "status"]:
        out = {"usable": True, "last_message": max(m["date"] for c in fx["chats"] for m in c["messages"] or [c])}
    elif args[:2] == ["whatsapp", "chats"]:
        out = [{"id": c["id"], "jid": f"{c['id']}@s.whatsapp.net", "type": "chat", "title": c["title"], "archived": False,
                "date": c.get("date") or max(m["date"] for m in c["messages"]), "message_count": len(c["messages"])} for c in fx["chats"]]
    elif args[:2] == ["whatsapp", "export"]:
        found = sorted((m for c in fx["chats"] if str(c["id"]) == args[2] for m in c["messages"]), key=lambda m: m["date"])
        out = {"messages": found[-int(opt("--limit")):]}
elif tool == "wacli":
    if args[:2] != ["--read-only", "--json"]:
        print("stub: wacli must be read-only", file=sys.stderr); sys.exit(9)
    args, zero, wrap = args[2:], "0001-01-01T00:00:00Z", lambda data: {"success": True, "data": data, "error": None}
    if args[:1] == ["doctor"]:
        out = wrap({"authenticated": fx.get("linked", True)})
    elif args[:2] == ["sync", "health"]:
        if fx.get("sync_down"):
            print("sync health requires a running, responsive sync --follow", file=sys.stderr); sys.exit(1)
        out = wrap({"generation": 1})
    elif args[:2] == ["chats", "list"]:
        out = wrap([{"jid": f"{c['id']}@s.whatsapp.net", "kind": "dm", "name": c["title"], "archived": False,
                     "last_message_ts": max((m["Timestamp"] for m in c["wacli"]), default=zero)} for c in fx["chats"]]
                   + [{"jid": "555@g.us", "kind": "group", "name": "A group", "archived": False, "last_message_ts": "2026-12-18T15:00:00Z"}])
    elif args[:2] == ["messages", "list"]:
        out = wrap({"messages": sorted((m for c in fx["chats"] if f"{c['id']}@s.whatsapp.net" == opt("--chat") for m in c["wacli"]), key=lambda m: m["Timestamp"], reverse=True)})
elif tool == "acli":
    if args[:3] == ["jira", "auth", "status"]:
        sys.stdout.write(fx.get("jira_status", "✓ Authenticated\n  Site: example.atlassian.net\n  Authentication Type: oauth\n")); sys.exit(0)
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
    ("slackcli", "users", "info"), ("acli", "jira", "auth", "status"), ("acli", "jira", "workitem", "view"),
    ("apple", "mail", "search"), ("apple", "mail", "accounts"), ("apple", "mail", "status"), ("sqlite3", "-readonly"), ("apple", "calendar", "events"), ("apple", "reminders", "show-all"),
    ("apple", "whatsapp", "status"), ("apple", "whatsapp", "chats"), ("apple", "whatsapp", "export"),
    ("tbird", "status", "--json"), ("tbird", "mail", "search"), ("tbird", "mail", "accounts"), ("tbird", "calendar", "events"), ("wacli", "--read-only", "--json"),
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
        for tool in ("gh", "slackcli", "apple", "acli", "sqlite3", "tbird", "wacli"):
            write(self.bin / tool, STUB, 0o755)
        self.fixtures = copy.deepcopy(FIXTURES)
        self.env["WORKBENCH_INTEL_APPS"] = "mac"  # wherever the tests run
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

    # --- on Linux -------------------------------------------------------

    def test_on_linux_mail_calendar_and_whatsapp_come_from_thunderbird_and_wacli(self):
        self.env["WORKBENCH_INTEL_APPS"] = "linux"
        self.settings(whatsapp=True)
        flags = lambda bulk, unsubscribe: {"bulk": bulk, "unsubscribe": unsubscribe}
        self.fixtures["mail"] = [
            {"id": "901", "date_iso": "2026-12-18T15:10:00Z", "from": "Sam Rivera <sam@example.com>", "subject": "Budget numbers", **flags(False, False)},
            {"id": "905", "date_iso": "2026-12-18T15:11:00Z", "from": "Shop <deals@shop.example>", "subject": "Half off", **flags(True, True)},
            {"id": "906", "date_iso": "2026-12-18T15:12:00Z", "from": "Bank <alerts@bank.example>", "subject": "Payment due", **flags(True, True)},
            {"id": "907", "date_iso": "2026-12-18T15:13:00Z", "from": "New Shop <hello@new.example>", "subject": "Hello", **flags(True, True)},
        ]
        write(self.workbench / NAME / "mail-senders.json", json.dumps({"deals@shop.example": [40, 40, 39], "alerts@bank.example": [12, 12, 1]}))
        say = lambda ident, at, text, mine=False, **more: {"MsgID": ident, "Timestamp": at, "FromMe": mine, "Text": text, "MediaType": "", **more}
        chat = {"id": 7, "title": "Dana", "wacli": [say("A1", "2026-12-18T14:00:00Z", "are you coming?"), say("A2", "2026-12-18T14:01:00Z", "", ReactionToID="A0")]}
        self.fixtures["chats"] = [chat, {"id": 8, "title": "Lee", "wacli": [say("B1", "2026-12-14T14:00:00Z", "lunch?")]},
                                   {"id": 447700900123, "title": "Nia", "wacli": [say("C1", "2026-12-14T14:00:00Z", "hi")]}]
        from_mac = lambda key, name, at: {key: {"key": key, "kind": "whatsapp", "state": "open", "title": f"WhatsApp from {name}", "url": "apple whatsapp export 1", "activity": at, "facts": {}, "evidence": {"state": "open"}}}
        # What the Mac recorded of its reminders has nothing here to close it.
        write(self.workbench / NAME / "ledger.json", json.dumps({"version": 1, "events": [], "sources": {"reminders": {"state": "ok"}, "whatsapp": {"state": "ok", "through": "2026-12-18T13:00:00Z"}}, "covers_through": "2026-12-18T13:00:00Z",
              "items": {"reminder:old": {"kind": "reminder", "state": "open", "title": "Old", "facts": {}},
                        "mail:old": {"key": "mail:old", "kind": "mail", "state": "open", "title": "Mail from Kim: Older", "url": "apple mail export k@x", "activity": "2026-12-16T12:00:00Z",
                                     "facts": {"thread": "older", "id": "k@x"}},
                        "event:mac:2026-12-18": {"key": "event:mac:2026-12-18", "kind": "event", "state": "open", "title": "Design review", "facts": {"start": "2026-12-18T19:00:00Z"}},
                        "event:cut:2026-12-18": {"key": "event:cut:2026-12-18", "kind": "event", "state": "open", "title": "Cut", "facts": {"start": "2026-12-18T20:00:00Z"}},
                        **from_mac("whatsapp:mac", "Dana", "2026-12-17T14:00:00Z"), **from_mac("whatsapp:lee", "Lee", "2026-12-14T14:00:00Z"),
                        **from_mac("whatsapp:number", "+44\xa07700\xa0900123", "2026-12-14T14:00:00Z"),
                        **from_mac("whatsapp:kim", "Kim", "2026-12-14T14:00:00Z")}}))
        # A chat answered here before it went on at the Mac, and one Eli muted there.
        key = lambda ident: "whatsapp:" + hashlib.sha1(f"{ident}@s.whatsapp.net".encode()).hexdigest()[:12]
        ledger = json.loads((self.workbench / NAME / "ledger.json").read_text())
        ledger["items"][key(8)] = {"key": key(8), "kind": "whatsapp", "state": "replied", "title": "WhatsApp from Lee", "url": "wacli x", "activity": "2026-12-08T14:00:00Z",
                                   "updated": "2026-12-08T15:00:00Z", "facts": {}, "evidence": {"state": "replied"}}
        ledger["items"] |= from_mac("whatsapp:0123456789ab", "Ola", "2026-12-14T14:00:00Z")
        self.fixtures["chats"].append({"id": 9, "title": "Ola", "wacli": [say("D1", "2026-12-14T14:00:00Z", "hey")]})
        write(self.workbench / NAME / "ledger.json", json.dumps(ledger))
        write(self.workbench / NAME / "corrections.md", "- 2026-12-18T12:00:00Z `whatsapp:0123456789ab` mute\n")
        self.git("add", "-A")
        self.git("commit", "-qm", "from the Mac")
        result = self.refresh("2026-12-18T15:30:00Z")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("apple", {call[0] for call in self.calls()})
        self.assertEqual({s["state"] for s in self.ledger()["sources"].values()}, {"ok"})
        self.assertNotIn("reminders", self.ledger()["sources"])
        titles = {i["title"] for i in self.ledger()["items"].values()}
        self.assertTrue({"Mail from Sam Rivera: Budget numbers", "Mail from Bank: Payment due", "Mail from New Shop: Hello", "WhatsApp from Dana", "Standup"} <= titles, titles)
        self.assertFalse({"Mail from Shop: Half off", "Old"} & titles)
        self.assertEqual(self.item("mail:old")["url"], "tbird mail export k@x")
        # The Mac's ID for an event or a chat that is still there is no cancelled event and no lost chat.
        self.assertIsNone(self.item("event:mac:2026-12-18"))
        open_chats = sorted((i["title"], i["key"] == "whatsapp:kim") for i in self.ledger()["items"].values() if i["kind"] == "whatsapp" and i["state"] == "open" and not i.get("muted"))
        self.assertEqual(open_chats, [("WhatsApp from +44\xa07700\xa0900123", False), ("WhatsApp from Dana", False), ("WhatsApp from Kim", True), ("WhatsApp from Lee", False)])
        self.assertIsNone(self.item("whatsapp:number"))
        self.assertTrue(self.item(key(9))["muted"])
        self.assertNotIn("Ola", self.digest())
        self.assertIsNone(self.item("whatsapp:mac"))
        self.assertIsNone(self.item("whatsapp:lee"))
        self.assertTrue(next(i["url"] for i in self.ledger()["items"].values() if i["title"] == "WhatsApp from Lee").startswith("wacli "))
        self.assertEqual([e["key"] for e in self.ledger()["events"] if e["change"] == "gone"], ["event:cut:2026-12-18"])
        kinds = {i["title"]: i["kind"] for i in self.ledger()["items"].values()}
        self.assertEqual((kinds["Mail from Sam Rivera: Budget numbers"], kinds["Mail from Bank: Payment due"]), ("mail", "mail-notice"))

        # One that synced late, behind the chat's last message, is still told, once.
        chat["wacli"].insert(0, say("A9", "2026-12-18T13:59:00Z", "it's at 6"))
        self.refresh("2026-12-18T16:00:00Z")
        told = [e for e in self.ledger()["events"] if e["at"] == "2026-12-18T16:00:00Z" and e["key"].startswith("whatsapp:")]
        self.assertEqual(len(told), 1)
        self.assertIn("it's at 6", json.dumps(told))
        self.assertNotIn("are you coming", json.dumps(told))
        self.refresh("2026-12-18T16:30:00Z")
        self.assertFalse([e for e in self.ledger()["events"] if e["at"] == "2026-12-18T16:30:00Z"])

        # Mail that skips the inbox is only in Gmail's All Mail, so an account is a gap until some of it is stored.
        account = lambda whole: [{"account": "eli@example.com", "newest": "2026-12-18T15:20:00Z", "all_mail_newest": whole}]
        for whole, state in ((None, "incomplete"), ("2026-12-16T12:00:00Z", "ok")):
            self.fixtures["tbird_mail"] = account(whole)
            self.refresh(f"2026-12-18T16:{35 if whole else 31}:00Z")
            self.assertEqual(self.ledger()["sources"]["mail"]["state"], state, whole)

        # An account that gets mail daily and stopped is a gap, whatever arrives in the others.
        self.fixtures["mail"] += [{"id": f"d{day}", "date_iso": f"2026-12-{day}T12:00:00Z", "from": "Sam <sam@example.com>", "subject": f"Day {day}",
                                   "account": "daily@example.com", **flags(False, False)} for day in range(12, 18)]
        self.refresh("2026-12-18T16:45:00Z")
        self.assertEqual(self.ledger()["sources"]["mail"]["state"], "incomplete")
        self.assertIn("daily@example.com", self.ledger()["sources"]["mail"]["error"])

        self.fixtures["sync_down"] = True
        self.refresh("2026-12-18T17:00:00Z")
        self.assertEqual(self.ledger()["sources"]["whatsapp"]["state"], "failed")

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
        self.assertEqual(json.loads((self.workbench / NAME / "follow.json").read_text()), {"slack_channels": {}})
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

    def test_elis_mail_is_a_change_even_when_answered_since_or_sent_after_an_earlier_reply(self):
        budget = lambda ident, at, who, mailbox="All Mail": {"id": ident, "date_iso": f"2026-12-18T{at}:00Z", "from": who, "subject": "Re: Budget numbers for Friday", "mailbox": mailbox}
        summary = lambda: self.status(NAME)["latest_change"]["summary"]
        told = lambda at: f"replied mail: Mail from Sam Rivera: Re: Budget numbers for Friday (Eli replied by mail Dec 18 {at} AM)"
        eli, sam = "Eli <eli@example.com>", "Sam Rivera <sam@example.com>"
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["mail"] += [budget("960", "15:40", eli), budget("961", "15:41", sam)]
        self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual(summary(), f"2 changes; {told('10:40')}; new mail from Sam Rivera: Re: Budget numbers for Friday")
        self.assertIn("Eli last wrote there Dec 18 10:40 AM", self.section("Mentions and mail with no reply from Eli seen"))
        for ident, at, now in [("962", "16:10", "2026-12-18T16:15:00Z"), ("963", "16:20", "2026-12-18T16:25:00Z")]:
            self.fixtures["mail"].append(budget(ident, at, eli))
            self.refresh(now)
            self.assertEqual(summary(), f"1 change; {told(at.replace('16', '11'))}")
        self.assertIn("unchanged", self.refresh("2026-12-18T16:30:00Z").stdout)

    def test_a_later_mail_of_elis_is_a_change_after_theirs_has_left_the_window(self):
        reply = lambda ident, at: {"id": ident, "date_iso": at, "from": "Eli <eli@example.com>", "subject": "Re: Budget numbers for Friday", "mailbox": "All Mail"}
        self.fixtures["mail"].append(reply("980", "2026-12-18T15:20:00Z"))
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["mail"] = [reply("981", "2026-12-27T15:00:00Z")]
        self.fixtures["newest"][0]["date_iso"] = "2026-12-27T15:00:00Z"
        self.refresh("2026-12-27T15:10:00Z")
        self.assertIn("replied mail: Mail from Sam Rivera: Budget numbers for Friday (Eli replied by mail Dec 27 10:00 AM)",
                      self.status(NAME)["latest_change"]["summary"])

    def test_mail_answered_before_the_collector_saw_it_is_a_change(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["mail"] += [
            {"id": "970", "date_iso": "2026-12-18T15:40:00Z", "from": "Robin <robin@example.com>", "subject": "Lift?", "mailbox": "All Mail"},
            {"id": "971", "date_iso": "2026-12-18T15:42:00Z", "from": "Eli <eli@example.com>", "subject": "Re: Lift?", "mailbox": "All Mail"}]
        self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual(self.status(NAME)["latest_change"]["summary"], "1 change; replied mail: Mail from Robin: Lift? (Eli replied by mail Dec 18 10:42 AM)")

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
        asks, notices = self.section("Mentions and mail with no reply from Eli seen"), self.section("Mail from automated senders")
        self.assertIn("**Mail from Support: Your case 1234**", asks)
        self.assertIn("**Mail from Robin: Audio file to fix**", asks)  # a person's, though Mail classed it automated
        self.assertNotIn("due in 14 days", asks)
        self.assertIn("**Mail from MVA: Your test is due in 14 days**", notices)
        self.assertIn("**Mail from Shop: Your parts shipped**", notices)
        self.assertNotIn("Half off widgets", self.digest())
        self.assertIn("unchanged", self.refresh("2026-12-18T16:00:00Z").stdout)  # each notice is new once

    def test_a_days_file_holds_what_arrived_that_day_and_nothing_older(self):
        shipped = {"id": "912", "date_iso": "2026-12-18T15:16:00Z", "from": "Shop <no-reply@shop.example.com>", "subject": "Your parts shipped", "mailbox": "All Mail"}
        self.fixtures["mail"].append(shipped)
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["newest"][0] = {"id": "950", "date_iso": "2026-12-19T13:00:00Z", "from": "Lee <lee@example.com>", "subject": "Ride on Sunday?"}
        self.refresh("2026-12-19T14:00:00Z")
        text = self.digest("2026-12-19")
        for older in ("Your parts shipped", "Budget numbers", "widget schema"):
            self.assertIn(older, self.digest("2026-12-18"))
            self.assertNotIn(older, text)
        self.assertIn("Ride on Sunday?", text)
        self.assertEqual(self.item(f"slack:{THREAD}")["state"], "open")  # still open in the ledger
        # Written late on the 19th and first read on the 20th, in a thread open since the 18th: news of the 20th.
        self.fixtures["mail"].append({"id": "951", "date_iso": "2026-12-20T04:58:00Z", "from": "Sam Rivera <sam@example.com>", "subject": "Re: Budget numbers for Friday"})
        self.refresh("2026-12-20T05:03:00Z")
        self.assertIn("Budget numbers for Friday", self.digest("2026-12-20"))
        self.assertNotIn("Ride on Sunday?", self.digest("2026-12-20"))

    def test_a_sender_the_settings_leave_out_appears_nowhere(self):
        self.settings(mail_left_out=["News@Shop.example.com"])
        self.fixtures["mail"] += [
            {"id": "960", "date_iso": "2026-12-18T15:16:00Z", "from": "Shop News <news@shop.example.com>", "subject": "Give this season", "mailbox": "All Mail"},
            {"id": "962", "date_iso": "2026-12-18T15:18:00Z", "from": "Shop News <news@shop.example.com>", "subject": "Order 4043 has been delivered!", "mailbox": "All Mail"},
            {"id": "961", "date_iso": "2026-12-18T15:17:00Z", "from": "Shop <service@shop.example.com>", "subject": "Your receipt", "mailbox": "All Mail"},
        ]
        self.fixtures["classes"] += [["<960>", 2, 0, 1], ["<962>", 2, 0, 0], ["<961>", 2, 0, 0]]
        self.refresh("2026-12-18T15:30:00Z")
        self.assertNotIn("Give this season", json.dumps(self.ledger()) + self.digest())
        self.assertIn("Your receipt", self.section("Mail from automated senders"))
        self.assertIn("Order 4043 has been delivered!", self.section("Mail from automated senders"))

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

    def test_two_people_writing_under_one_subject_are_both_named(self):
        hello = lambda ident, minute, who: {"id": ident, "date_iso": f"2026-12-18T15:{minute}:00Z", "from": f"{who} <{who}@example.com>", "subject": "Hello", "mailbox": "All Mail"}
        self.fixtures["mail"] += [hello("932", 21, "Lee"), hello("933", 22, "Kim")]
        self.refresh("2026-12-18T15:30:00Z")
        self.assertIn("**Mail from Kim, Lee: Hello**", self.section("Mentions and mail with no reply from Eli seen"))
        self.assertIn("Kim, Lee: Hello", self.status(NAME)["latest_change"]["summary"])

    def test_a_notice_names_only_who_just_wrote_in_an_open_thread_even_when_it_synced_late(self):
        hello = lambda ident, minute, who: {"id": ident, "date_iso": f"2026-12-18T15:{minute}:00Z", "from": f"{who} <{who}@example.com>", "subject": "Hello", "mailbox": "All Mail"}
        summary = lambda: self.status(NAME)["latest_change"]["summary"]
        self.fixtures["mail"].append(hello("934", 22, "Lee"))
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["mail"].append(hello("935", 35, "Kim"))
        self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual(summary(), "1 change; new mail from Kim: Hello")
        self.fixtures["mail"].append(hello("936", 25, "Ana"))  # written before Kim's, received after
        self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(summary(), "1 change; new mail from Ana: Hello")
        self.assertIn("**Mail from Kim, Ana, Lee: Hello**", self.section("Mentions and mail with no reply from Eli seen"))
        self.assertIn("unchanged", self.refresh("2026-12-18T17:00:00Z").stdout)

    def test_a_thread_recorded_before_senders_were_kept_is_not_announced_again(self):
        self.refresh("2026-12-18T15:30:00Z")
        path = self.workbench / NAME / "ledger.json"
        ledger = json.loads(path.read_text())
        for item in ledger["items"].values():
            if item["kind"] == "mail":
                for fact in ("wrote", "arrived", "subject"):
                    item["facts"].pop(fact)
        path.write_text(json.dumps(ledger, indent=2, sort_keys=True, ensure_ascii=False) + "\n")
        self.git("commit", "-qam", "an earlier ledger")
        self.assertIn("unchanged", self.refresh("2026-12-18T16:00:00Z").stdout)

    def test_new_mail_is_named_in_the_runs_summary(self):
        long = "Action required: " + "the documents you uploaded are incomplete, " * 4 + "due Friday"
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["mail"] += [
            {"id": "920", "date_iso": "2026-12-18T15:40:00Z", "from": "Shop <no-reply@shop.example.com>", "subject": "Your parts shipped", "mailbox": "All Mail"},
            *({"id": f"94{n}", "date_iso": f"2026-12-18T15:3{n}:00Z", "from": f"Bank {n} <no-reply@bank.example.com>", "subject": f"Bill {n} is due", "mailbox": "All Mail"} for n in range(1, 6)),
            {"id": "922", "date_iso": "2026-12-18T15:46:00Z", "from": "City <no-reply@city.example.gov>", "subject": long, "mailbox": "All Mail"},
            {"id": "921", "date_iso": "2026-12-18T15:45:00Z", "from": "Sam Rivera <sam@example.com>", "subject": "Re: Budget numbers for Friday", "mailbox": "All Mail"},
        ]
        self.refresh("2026-12-18T16:00:00Z")
        # Another message in a thread already open is new mail too.
        summary = self.status(NAME)["latest_change"]["summary"]
        self.assertTrue(summary.startswith("8 changes; new mail from Sam Rivera: Re: Budget numbers for Friday; "), summary)
        for named in ["Shop: Your parts shipped", f"City: {long}", *(f"Bank {n}: Bill {n} is due" for n in range(1, 6))]:  # every one
            self.assertIn(named, summary)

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

    def test_another_mention_in_a_thread_already_open_is_a_change(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["mentions"] = [{**FIXTURES["mentions"][0], "ts": "1797608400.000400", "text": "<@U0ELI0001> bump",
                                      "permalink": "https://example.slack.com/archives/C0SYNTH01/p1797608400000400?thread_ts=1797606000.000100"}]
        self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual([(e["key"], e["change"], e["detail"]) for e in self.ledger()["events"] if e["at"] == "2026-12-18T16:00:00Z"],
                         [(f"slack:{THREAD}", "new messages", 'alex, Dec 18 10:40 AM: "<@U0ELI0001> bump"')])
        self.assertIn("unchanged", self.refresh("2026-12-18T16:30:00Z").stdout)

    # --- WhatsApp ---------------------------------------------------------

    def chat(self, *messages, ident=7, title="Kim"):
        """A chat of (minute past 15:00Z, who, text) messages, numbered as they arrive; more are added with say()."""
        self.settings(whatsapp=True)
        self.fixtures.setdefault("chats", []).append({"id": ident, "title": title, "messages": []})
        self.say(*messages, ident=ident)

    def say(self, *messages, ident=7):
        said = next(c["messages"] for c in self.fixtures["chats"] if c["id"] == ident)
        for minute, who, text in messages:
            said.append({"id": len(said) + 1, "date": f"2026-12-18T15:{minute:02}:00+00:00", "from_me": who == "Eli",
                         "kind": "text" if text else "image", "text": text})

    def chat_changes(self, now, title="Kim"):
        return [(e["change"], e["detail"]) for e in self.ledger()["events"] if e["at"] == now and e["title"] == f"WhatsApp from {title}"]

    ASKS = "Mentions, mail and WhatsApp with no reply from Eli seen"

    def test_elis_whatsapp_reply_answered_before_the_next_run_is_a_change_naming_both(self):
        self.chat((3, "Kim", "Can we meet tonight?"))
        self.refresh("2026-12-18T15:13:00Z")
        self.assertEqual(self.chat_changes("2026-12-18T15:13:00Z"), [("new", 'Kim, Dec 18 10:03 AM: "Can we meet tonight?"')])
        self.say((36, "Eli", "Yes, 7pm?"), (36, "Kim", "Yess"))
        self.refresh("2026-12-18T15:46:00Z")
        both = 'Eli, Dec 18 10:36 AM: "Yes, 7pm?"; Kim, Dec 18 10:36 AM: "Yess"'
        self.assertEqual(self.chat_changes("2026-12-18T15:46:00Z"), [("new messages", both)])
        self.assertEqual(self.status(NAME)["latest_change"]["summary"], f"1 change; new messages in chat: WhatsApp from Kim ({both})")
        self.assertIn('"Yess"; Eli last wrote there Dec 18 10:36 AM', self.section(self.ASKS))
        self.assertIn("unchanged", self.refresh("2026-12-18T15:56:00Z").stdout)

    def test_every_new_whatsapp_message_is_told_once_whatever_the_chats_state(self):
        self.chat((3, "Kim", "Hi"))
        self.refresh("2026-12-18T15:05:00Z")
        for now, message, change in [
            ("2026-12-18T15:11:00Z", (10, "Kim", None), ("new messages", "Kim, Dec 18 10:10 AM: [image]")),
            ("2026-12-18T15:21:00Z", (20, "Eli", "Hello"), ("replied", 'Eli, Dec 18 10:20 AM: "Hello"')),
            ("2026-12-18T15:31:00Z", (30, "Eli", "You there?"), ("new messages", 'Eli, Dec 18 10:30 AM: "You there?"')),
            ("2026-12-18T15:41:00Z", (40, "Kim", "Yes"), ("reopened", 'Kim, Dec 18 10:40 AM: "Yes"')),
        ]:
            self.say(message)
            self.refresh(now)
            self.assertEqual(self.chat_changes(now), [change])
        self.assertIn("unchanged", self.refresh("2026-12-18T15:50:00Z").stdout)

    def test_a_whatsapp_chat_eli_starts_is_a_change_and_asks_nothing_of_him(self):
        self.chat((3, "Eli", "Hey, it's Eli"))
        self.refresh("2026-12-18T15:13:00Z")
        self.assertEqual(self.chat_changes("2026-12-18T15:13:00Z"), [("replied", 'Eli, Dec 18 10:03 AM: "Hey, it\'s Eli"')])
        self.assertNotIn("Kim", self.section(self.ASKS))
        self.assertIn("Eli wrote on WhatsApp Dec 18 10:03 AM", self.section("Closed today"))
        self.assertIn("unchanged", self.refresh("2026-12-18T15:23:00Z").stdout)

    def test_a_whatsapp_message_synced_late_is_told_and_old_history_is_not(self):
        self.chat((20, "Kim", "Dinner?"))
        self.refresh("2026-12-18T15:30:00Z")
        self.say((10, "Eli", "On my way"))  # written before Kim's, received after
        self.fixtures["chats"][0]["messages"].append({"id": 3, "date": "2026-11-02T12:00:00+00:00", "from_me": False, "kind": "text", "text": "Old times"})
        self.refresh("2026-12-18T15:40:00Z")
        self.assertEqual(self.chat_changes("2026-12-18T15:40:00Z"), [("new messages", 'Eli, Dec 18 10:10 AM: "On my way"')])

    def test_deleting_messages_from_an_answered_chat_changes_nothing(self):
        self.chat((3, "Eli", "Hey"))  # he starts it, then clears it
        self.chat((4, "Kim", "Hi"), (5, "Eli", "Hello"), ident=8, title="Ana")  # answered, then his reply is deleted
        self.refresh("2026-12-18T15:13:00Z")
        for chat in self.fixtures["chats"]:  # the chat keeps the date of its last message
            chat["date"] = chat["messages"].pop()["date"]
        self.assertIn("unchanged", self.refresh("2026-12-18T15:23:00Z").stdout)
        self.assertNotIn("WhatsApp from", self.section(self.ASKS))

    def test_a_chat_that_resumes_after_a_week_does_not_tell_its_old_messages_again(self):
        self.chat((3, "Kim", "Dinner?"), (5, "Eli", "Yes, 7pm"))
        self.refresh("2026-12-18T15:13:00Z")
        chat = self.fixtures["chats"][0]
        other = {"id": 9, "title": "Ana", "messages": [{"id": 1, "date": "2026-12-26T14:00:00+00:00", "from_me": True, "kind": "text", "text": "Hi"}]}
        self.fixtures["chats"].append(other)
        self.refresh("2026-12-26T15:00:00Z")
        chat["messages"].append({"id": 3, "date": "2026-12-26T15:05:00+00:00", "from_me": False, "kind": "text", "text": "Hi again"})
        self.refresh("2026-12-26T15:10:00Z")
        self.assertEqual(self.chat_changes("2026-12-26T15:10:00Z"), [("reopened", 'Kim, Dec 26 10:05 AM: "Hi again"')])

    def test_a_chat_read_by_an_earlier_collector_tells_only_what_came_after(self):
        self.chat((3, "Kim", "Hi"), (4, "Eli", "Hello"), (5, "Kim", "Free today?"))
        self.refresh("2026-12-18T15:13:00Z")
        path = self.workbench / NAME / "ledger.json"
        ledger = json.loads(path.read_text())
        ledger["whatsapp_read"] = {key: cursor["date"] for key, cursor in ledger["whatsapp_read"].items()}
        path.write_text(json.dumps(ledger, indent=2, sort_keys=True, ensure_ascii=False) + "\n")
        self.git("commit", "-qam", "an earlier ledger")
        self.assertIn("unchanged", self.refresh("2026-12-18T15:20:00Z").stdout)
        self.say((25, "Eli", "Yes"))
        self.refresh("2026-12-18T15:30:00Z")
        self.assertEqual(self.chat_changes("2026-12-18T15:30:00Z"), [("replied", 'Eli, Dec 18 10:25 AM: "Yes"')])

    # --- more than one workspace ------------------------------------------

    OTHER_THREAD = "C0OTHER01:1797606300.000100"

    def sign_in_other(self):
        self.fixtures["workspaces"] = [OTHER, EXAMPLE]  # the default is read first wherever it is listed
        self.fixtures["workspace_me"] = {"T0OTHER01": "U0ELI0002"}
        self.fixtures["workspace_mentions"] = {"T0OTHER01": [
            {"ts": "1797606300.000100", "user": "U0JO00001", "username": "jo", "channel": {"id": "C0OTHER01", "name": "meetups"},
             "text": "<@U0ELI0002> coming on Thursday?", "permalink": "https://other.slack.com/archives/C0OTHER01/p1797606300000100"}]}
        self.fixtures["threads"][self.OTHER_THREAD] = [{"ts": "1797606300.000100", "user": "U0JO00001", "text": "coming on Thursday?"}]

    def test_a_followed_workspace_nothing_is_signed_in_to_is_a_gap(self):
        self.follow({"slack_channels": {"T0OTHER01": ["meetups"]}})
        self.refresh("2026-12-18T15:30:00Z")
        self.assertEqual((self.ledger()["sources"]["slack (T0OTHER01)"]["state"], self.ledger()["sources"]["slack (Example)"]["state"]), ("failed", "ok"))

    def test_each_signed_in_workspace_is_its_own_source_read_as_eli_there(self):
        self.sign_in_other()
        self.refresh("2026-12-18T15:30:00Z")
        other = self.item(f"slack:{self.OTHER_THREAD}")
        self.assertEqual((other["title"], other["facts"]["workspace"]), ("Slack mention from jo in #meetups (Other Place)", "T0OTHER01"))
        self.assertEqual(self.item(f"slack:{THREAD}")["facts"]["workspace"], "T0EXAMPLE")
        self.assertIn("slack (Example) ok, slack (Other Place) ok, mail ok", self.digest())
        searches = [c for c in self.calls() if c[1:3] == ["search", "messages"]]
        self.assertEqual([(c[3].split()[0], c[4]) for c in searches],
                         [("<@U0ELI0001>", "--workspace=T0EXAMPLE"), ("is:dm", "--workspace=T0EXAMPLE"), ("from:<@U0ELI0001>", "--workspace=T0EXAMPLE"),
                          ("<@U0ELI0002>", "--workspace=T0OTHER01"), ("is:dm", "--workspace=T0OTHER01"), ("from:<@U0ELI0002>", "--workspace=T0OTHER01")])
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

    def test_event_channel_posts_are_observations_listed_the_day_they_arrive_and_kept_for_thirty_days(self):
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
        self.assertIn("Code and coffee Saturday!", self.section("Slack event channel posts"))
        self.assertNotIn("Holiday party", self.digest())  # a new channel's backlog, though its event is ahead
        self.assertIn('new event post: Post by sam in #meetups (Example) (Code and coffee Saturday!)', self.status(NAME)["latest_change"]["summary"])
        reads = [c for c in self.calls() if "--exclude-replies" in c]
        self.assertEqual(reads, [["slackcli", "conversations", "read", "C0EVENTS1", "--workspace=T0EXAMPLE", "--oldest=1795015800",
                                  "--exclude-replies", "--limit=200", "--json"]])
        self.assertIn("unchanged", self.refresh("2026-12-18T16:00:00Z").stdout)

        # The next day's file doesn't repeat it, though its event is still ahead.
        self.refresh("2026-12-19T13:00:00Z")
        self.assertNotIn("Code and coffee", self.digest("2026-12-19"))

        # Posted late on the 19th and first read on the 20th, it is in the 20th's file through that day's last run.
        self.fixtures["channels"]["C0EVENTS1"]["messages"].append({"ts": "1797741900.000400", "user": "U0SAM0001", "text": "Dojo night, Jan 7"})
        for now in ("2026-12-20T05:05:00Z", "2026-12-21T04:50:00Z"):
            self.refresh(now)
            self.assertIn("Dojo night", self.section("Slack event channel posts", "2026-12-20"))

        # Older than thirty days, a post leaves the evidence.
        self.refresh("2027-01-11T15:30:00Z")
        self.assertIsNone(self.item("slack-post:C0EVENTS1:1797000100.000200"))
        self.assertIsNotNone(self.item("slack-post:C0EVENTS1:1797600000.000300"))

        self.fixtures["channels"]["C0EVENTS1"]["has_more"] = True
        self.refresh("2027-01-11T16:00:00Z")
        self.assertEqual(self.ledger()["sources"][SLACK]["state"], "incomplete")
        self.assertIn("#meetups had more than 200 posts in 30 days; only the newest were read", self.section("Gaps", "2027-01-11"))

    # --- what Eli wrote, the channels he watches, and the stories his work names ----

    def test_the_slack_conversations_eli_is_in_are_evidence_for_a_week(self):
        def message(ts, channel, text, user="U0ELI0001", username="eli", link=""):
            return {"ts": ts, "user": user, "username": username, "channel": channel, "text": text,
                    "permalink": f"https://example.slack.com/archives/{channel['id']}/p{ts.replace('.', '')}{link}"}
        widgets, gears = {"id": "C0SYNTH01", "name": "widgets"}, {"id": "C0GEARS01", "name": "gears"}
        sam = {"id": "D0SAM0001", "name": "U0SAM0001", "user": "U0SAM0001", "is_im": True}
        group = {"id": "G0GROUP01", "name": "mpdm-eli--sam--jo-1", "is_mpim": True}
        in_thread = "?thread_ts=1797603000.000100&cid=C0SYNTH01"
        promise = message("1797603500.000300", sam, "I have to send you the budget numbers")
        reply = message("1797604000.000200", widgets, "I'll write up the widget\nrollout by Friday", link=in_thread)
        self.fixtures["dms"] = [
            message("1797603600.000350", sam, "thanks, by when?", "U0SAM0001", "sam"), promise,
            message("1797603400.000400", group, "can someone review tonight?", "U0JO00001", "jo"),
            message("1797000100.000600", sam, "more than a week old", "U0SAM0001", "sam"),
        ]
        self.fixtures["said"] = [reply, promise]
        self.fixtures["threads"]["C0SYNTH01:1797603000.000100"] = [
            {"ts": "1797603000.000100", "user": "U0ALEX001", "text": "who owns the widget rollout?"},
            {"ts": "1797604000.000200", "user": "U0ELI0001", "text": "I'll write up the widget\nrollout by Friday"},
            {"ts": "1797604500.000250", "user": "U0ALEX001", "text": "great, thanks"},
        ]
        self.fixtures["in"] = {"gears": [message("1797602000.000700", gears, "gear deploy at noon", "U0JO00001", "jo")],
                               "widgets": [message("1797601000.000800", widgets, "not watched", "U0JO00001", "jo")]}
        self.fixtures["users"] = {"U0SAM0001": {"id": "U0SAM0001", "name": "sam", "real_name": "Sam Rivera"}}
        self.assertIn("changed", self.refresh("2026-12-18T15:30:00Z").stdout)

        # Nothing is watched until Eli names it: DMs, his own messages and their threads only.
        searches = [c[3] for c in self.calls() if c[1:3] == ["search", "messages"]]
        self.assertEqual(searches, ["<@U0ELI0001> after:2026-12-10", "is:dm after:2026-12-10", "from:<@U0ELI0001> after:2026-12-10"])
        self.assertTrue(all("--sort-dir=asc" in c for c in self.calls() if c[1:3] == ["search", "messages"]))
        asked = self.item("slack-msg:D0SAM0001:1797603600.000350")
        self.assertEqual((asked["kind"], asked["state"], asked["title"], asked["expires"], asked["facts"]["text"]),
                         ("message", "observed", "sam in a DM with Sam Rivera (Example)", "2026-12-25T14:20:00Z", "thanks, by when?"))
        self.assertEqual(self.item("slack-msg:D0SAM0001:1797603500.000300")["facts"]["from"], "Eli")
        self.assertEqual(self.item("slack-msg:G0GROUP01:1797603400.000400")["facts"]["where"], "a group DM (eli, sam, jo)")
        self.assertIsNone(self.item("slack-msg:D0SAM0001:1797000100.000600"))
        self.assertIsNone(self.item("slack-msg:C0GEARS01:1797602000.000700"))
        # The thread he wrote in is read whole: what he answered, and what came after.
        self.assertIn(["slackcli", "conversations", "read", "C0SYNTH01", "--workspace=T0EXAMPLE", "--thread-ts=1797603000.000100", "--limit=200", "--json"], self.calls())
        after = self.item("slack-msg:C0SYNTH01:1797604500.000250")
        self.assertEqual((after["facts"]["from"], after["facts"]["root"], after["url"]),
                         ("U0ALEX001", "1797603000.000100", "https://example.slack.com/archives/C0SYNTH01/p1797604500000250?thread_ts=1797603000.000100&cid=C0SYNTH01"))
        section = self.section("Slack conversations Eli is in: DMs, threads he wrote in, and the channels he watches")
        self.assertIn('- **#widgets**\n  - Dec 18 9:10 AM, U0ALEX001 (https://example.slack.com/archives/C0SYNTH01/p1797603000000100?thread_ts=1797603000.000100&cid=C0SYNTH01): '
                      '"who owns the widget rollout?"\n    - Dec 18 9:26 AM, Eli (', section)
        self.assertIn('"I\'ll write up the widget rollout by Friday"\n    - Dec 18 9:35 AM, U0ALEX001 (', section)
        self.assertIn('- **a DM with Sam Rivera**\n  - Dec 18 9:18 AM, Eli (https://example.slack.com/archives/D0SAM0001/p1797603500000300): "I have to send you the budget numbers"\n'
                      '  - Dec 18 9:20 AM, sam (', section)
        self.assertNotIn("slack-msg", self.section("Changes today"))  # each is in its conversation, once

        # A name is looked up once; the same messages again change nothing.
        self.assertIn("unchanged", self.refresh("2026-12-18T16:00:00Z").stdout)
        self.assertEqual(len([c for c in self.calls() if c[1:3] == ["users", "info"]]), 1)

        # A channel he chooses to watch is read from then on, and only that one.
        self.follow({"slack_channels": {"T0EXAMPLE": ["gears", "Not A Name"], "nowhere": []}})
        self.refresh("2026-12-18T16:30:00Z")
        self.assertEqual(self.item("slack-msg:C0GEARS01:1797602000.000700")["title"], "jo in #gears (Example)")
        self.assertIsNone(self.item("slack-msg:C0SYNTH01:1797601000.000800"))
        self.assertIn("in:#gears after:2026-12-10", [c[3] for c in self.calls() if c[1:3] == ["search", "messages"]])
        # His reply there to a thread older than the week brings the whole thread, read once.
        old_thread = "?thread_ts=1796000000.000100&cid=C0GEARS01"
        self.fixtures["said"].insert(0, message("1797612000.000950", gears, "I'm gonna pick this up", link=old_thread))
        self.fixtures["threads"]["C0GEARS01:1796000000.000100"] = [
            {"ts": "1796000000.000100", "user": "U0JO00001", "text": "the gear cache needs an owner"},
            {"ts": "1797612000.000950", "user": "U0ELI0001", "text": "I'm gonna pick this up"}]
        self.refresh("2026-12-18T17:00:00Z")
        self.assertEqual(self.item("slack-msg:C0GEARS01:1796000000.000100")["facts"]["text"], "the gear cache needs an owner")
        self.assertEqual(self.item("slack-msg:C0GEARS01:1796000000.000100")["expires"], "2026-12-25T16:40:00Z")  # with his message
        self.refresh("2026-12-18T17:30:00Z")
        self.assertEqual(len([c for c in self.calls() if "--thread-ts=1796000000.000100" in c]), 1)
        self.assertGreater(len([c for c in self.calls() if "--thread-ts=1797603000.000100" in c]), 3)  # one outside is read every run
        # Once he stops watching the channel, nothing else brings that thread's replies: it is read every run again.
        self.follow({"slack_channels": {"T0EXAMPLE": []}})
        self.refresh("2026-12-18T18:00:00Z")
        self.refresh("2026-12-18T18:30:00Z")
        self.assertEqual(len([c for c in self.calls() if "--thread-ts=1796000000.000100" in c]), 3)
        self.follow({"slack_channels": {"T0EXAMPLE": ["gears", "Not A Name"], "nowhere": []}})
        self.refresh("2026-12-18T19:00:00Z")
        self.assertEqual(len([c for c in self.calls() if "--thread-ts=1796000000.000100" in c]), 3)
        unread = self.section("follow.json entries I couldn't read")
        self.assertIn("slack_channels `T0EXAMPLE`: `Not A Name` isn't a channel name", unread)
        self.assertIn("slack_channels `nowhere`", unread)
        self.assertEqual(self.git("status", "--porcelain"), "")  # the collector never rewrites the file

        # The next day's file holds that day's messages; a week on, a message leaves the evidence.
        self.fixtures["dms"].insert(0, message("1797690000.000900", sam, "numbers sent"))
        self.refresh("2026-12-19T15:30:00Z")
        tomorrow = self.section("Slack conversations Eli is in: DMs, threads he wrote in, and the channels he watches", "2026-12-19")
        self.assertIn("numbers sent", tomorrow)
        self.assertNotIn("budget numbers", tomorrow)
        self.refresh("2026-12-25T15:30:00Z")
        self.assertIsNone(self.item("slack-msg:D0SAM0001:1797603500.000300"))
        self.assertIsNotNone(self.item("slack-msg:D0SAM0001:1797690000.000900"))
        # His last message in the thread is a week old: it is no longer read.
        Path(self.env["CALLS"]).unlink()
        self.refresh("2026-12-25T16:00:00Z")
        self.assertFalse([c for c in self.calls() if "--thread-ts=1797603000.000100" in c])

        self.fixtures["said_pages"] = 9
        self.refresh("2026-12-25T16:30:00Z")
        self.assertIn("Eli's own messages: more than 5 pages of messages; those after Dec 25 10:45 AM are read next run", self.section("Gaps", "2026-12-25"))
        self.assertEqual(self.ledger()["slack_reads"]["T0EXAMPLE"]["from:<@U0ELI0001>"], "2026-12-25T15:45:00Z")

    def test_items_of_kinds_the_collector_no_longer_records_leave_the_ledger(self):
        self.refresh("2026-12-18T15:30:00Z")
        ledger = self.ledger()
        ledger["items"]["slack-said:C0SYNTH01:1797605000.000100"] = {"key": "slack-said:C0SYNTH01:1797605000.000100", "kind": "said", "state": "observed", "facts": {}}
        ledger["events"].append({"at": "2026-12-18T15:30:00Z", "key": "slack-channel:C0DATA001:1.2", "kind": "channel-post", "title": "x", "change": "new", "detail": None})
        write(self.workbench / NAME / "ledger.json", json.dumps(ledger))
        self.git("commit", "-qam", "an earlier collector's ledger")
        self.refresh("2026-12-18T16:00:00Z")
        self.assertFalse([i for i in self.ledger()["items"].values() if i["kind"] in ("said", "channel-post")])
        self.assertFalse([e for e in self.ledger()["events"] if e["kind"] in ("said", "channel-post")])
        self.assertNotIn("slack-channel", self.digest())

    def test_the_jira_stories_elis_open_work_names_carry_their_status_and_acceptance_criteria(self):
        text = lambda words, **mark: {"type": "text", "text": words, **({"marks": [{"type": "strong"}]} if mark else {})}
        para = lambda *runs: {"type": "paragraph", "content": list(runs)}
        heading = lambda words: {"type": "heading", "attrs": {"level": 2}, "content": [text(words)]}
        bullets = lambda *items: {"type": "bulletList", "content": [{"type": "listItem", "content": [para(text(i))]} for i in items]}
        story = lambda key, summary, status, category, description=None, assignee="Eli": {"key": key, "fields": {
            "summary": summary, "status": {"name": status, "statusCategory": {"key": category}},
            "assignee": {"displayName": assignee} if assignee else None, "description": {"type": "doc", "content": description or []}}}
        self.settings(jira=True)
        self.fixtures["open"][0]["title"] = "WID-7: Add the widget endpoint (UTF-8 safe)"
        write(self.workbench / ".tickets/todo/003-wid-3-store-widget-events.md", "---\nAssigned-To: Eli\nTags: []\nBlocked-By: []\n---\n\n# WID-3 store widget events\n")
        self.git("add", "-A")
        self.git("commit", "-qm", "an action item")
        self.fixtures["jira_view"] = {"WID-3": story("WID-3", "Store widget events", "In Progress", "indeterminate", [
            heading("What to build"), para(text("An events table.")),
            heading("Acceptance"), bullets("Events land within a minute", "A replay is idempotent"),
            {"type": "taskList", "content": [{"type": "taskItem", "attrs": {"state": "DONE"}, "content": [text("Dashboard updated")]},
                                             {"type": "taskItem", "attrs": {"state": "TODO"}, "content": [text("Runbook written")]}]},
            heading("Out of scope"), bullets("Backfill"),
        ]), "WID-7": story("WID-7", "Add the widget endpoint", "In Review", "indeterminate", [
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
        self.assertIn("`jira:WID-3`: In Progress, assigned to Eli; named by action item 003\n  - acceptance: Events land within a minute\n", section)
        self.assertIn("`jira:WID-7`: In Review, unassigned; named by example-org/widgets#12\n  - acceptance: The endpoint answers 200.\n", section)
        self.assertNotIn("Backfill", section)
        self.assertIn(["acli", "jira", "workitem", "view", "WID-7", "--fields", "summary,status,assignee,description", "--json"], self.calls())
        self.assertIsNone(self.item("jira:UTF-8"))  # a token with a key's shape names no story
        self.assertEqual({c[2] for c in self.calls() if c[0] == "acli"}, {"auth", "workitem"})
        self.assertFalse([c for c in self.calls() if c[:4] == ["acli", "jira", "workitem", "search"]])  # stories are read by key, never searched

        # A story that is done closes; one his work no longer names is read once more and leaves.
        self.fixtures["jira_view"]["WID-7"]["fields"]["status"] = {"name": "Done", "statusCategory": {"key": "done"}}
        self.git("mv", ".tickets/todo/003-wid-3-store-widget-events.md", ".tickets/done/003-wid-3-store-widget-events.md")
        self.git("commit", "-qm", "done")
        self.refresh("2026-12-18T16:00:00Z")
        self.assertEqual(sorted(e for e in self.events_at("2026-12-18T16:00:00Z") if e[0].startswith("jira:")), [("jira:WID-3", "gone"), ("jira:WID-7", "resolved")])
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

    # --- a changed fact, recorded once, with no verdict ----------------------

    def test_newly_failing_checks_and_conflicts_are_recorded_once_without_a_flag(self):
        self.refresh("2026-12-18T15:30:00Z")
        self.fixtures["views"][PR]["statusCheckRollup"] = [{"name": "test", "status": "COMPLETED", "conclusion": "FAILURE"}]
        result = self.refresh("2026-12-18T16:00:00Z")
        self.assertIn("changed", result.stdout)
        self.assertEqual(self.status(NAME)["last_success"]["summary"],
                         "1 change; changed PR: Add the widget endpoint (review required; checks passing → review required; checks failing: test)")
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
