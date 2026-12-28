#!/usr/bin/env python3
"""Run with python3 tests/tbird.py (a synthetic Thunderbird profile; needs uv)."""

import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
from pathlib import Path

TBIRD = Path(__file__).resolve().parents[1] / "home/.local/bin/tbird"
NOW = datetime.now(timezone.utc).replace(microsecond=0)
CALDAV = "https://apidata.googleusercontent.com/caldav/v2/eli%40example.com/events/"
SCHEMA = """
CREATE TABLE cal_events (cal_id TEXT, id TEXT, time_created INTEGER, last_modified INTEGER, title TEXT, priority INTEGER, privacy TEXT, ical_status TEXT,
  flags INTEGER, event_start INTEGER, event_end INTEGER, event_stamp INTEGER, event_start_tz TEXT, event_end_tz TEXT, recurrence_id INTEGER,
  recurrence_id_tz TEXT, alarm_last_ack INTEGER, offline_journal INTEGER);
CREATE TABLE cal_recurrence (item_id TEXT, cal_id TEXT, icalString TEXT);
CREATE TABLE cal_attendees (item_id TEXT, recurrence_id INTEGER, recurrence_id_tz TEXT, cal_id TEXT, icalString TEXT);
CREATE TABLE cal_properties (item_id TEXT, key TEXT, value BLOB, recurrence_id INTEGER, recurrence_id_tz TEXT, cal_id TEXT);
"""


def message(ident, subject, hours, sender="Sam <sam@example.com>", body="Hello there", extra="", status="0001"):
    when = format_datetime(NOW - timedelta(hours=hours))
    return (f"From - Mon Dec 28 12:00:00 2026\r\nX-Mozilla-Status: {status}\r\nX-Mozilla-Status2: 00000000\r\n{extra}"
            f"Date: {when}\r\nFrom: {sender}\r\nTo: eli@example.com\r\nMessage-ID: <{ident}>\r\nSubject: {subject}\r\n\r\n{body}\r\n\r\n").encode()


class TbirdTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="tbird-test-"))
        self.profile = self.tmp / "profile"
        self.box = self.profile / "ImapMail/imap.gmail.com"
        (self.box / "[Gmail].sbd").mkdir(parents=True)
        (self.profile / "calendar-data").mkdir()
        prefs = {"mail.accountmanager.accounts": "account1,account2", "mail.account.account1.server": "server1", "mail.account.account1.identities": "id1",
                 "mail.account.account2.server": "server2", "mail.server.server2.type": "none", "mail.server.server1.type": "imap",
                 "mail.server.server1.name": "eli@example.com", "mail.server.server1.directory-rel": "[ProfD]ImapMail/imap.gmail.com",
                 "mail.identity.id1.useremail": "Eli@example.com", "calendar.registry.c1.name": "Eli", "calendar.registry.c1.type": "caldav",
                 "calendar.registry.c1.uri": CALDAV, "calendar.registry.c2.name": "Home", "calendar.registry.c2.type": "storage", "calendar.registry.c2.disabled": True}
        (self.profile / "prefs.js").write_text("".join(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k, v in prefs.items()))
        self.env = {**os.environ, "TBIRD_PROFILE": str(self.profile), "TBIRD_STATE_DIR": str(self.tmp / "state"), "TZ": "America/New_York"}

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def folder(self, name, *messages, mode="wb"):
        path = self.box / name
        path.with_name(path.name + ".msf").touch()
        with path.open(mode) as handle:
            handle.write(b"".join(messages))
        return path

    def run_it(self, *args, code=0):
        done = subprocess.run([str(TBIRD), *args], env=self.env, capture_output=True)
        self.assertEqual(done.returncode, code, done.stderr.decode())
        return done.stdout.decode()

    def search(self, *args):
        return json.loads(self.run_it("mail", "search", *args, "--json"))

    def ids(self, *args):
        return [m["id"] for m in self.search(*args)]

    def test_search_reads_each_message_once_and_what_arrives_later(self):
        self.folder("[Gmail].sbd/All Mail", message("a@x", "Budget review", 30), message("b@x", "Lunch", 2, body="see\r\n>From here to there\r\nFrom - not a separator"))
        self.folder("INBOX", message("b@x", "Lunch", 2))
        self.folder("[Gmail].sbd/Trash", message("t@x", "Thrown away", 1))
        self.assertEqual(self.ids(""), ["b@x", "a@x"])
        self.assertEqual(self.search("")[0]["mailbox"], "All Mail")
        self.assertEqual(self.ids("", "--all"), ["t@x", "b@x", "a@x"])
        self.assertEqual(self.ids("review budget"), ["a@x"])
        self.assertEqual(self.ids('"review budget"'), [])
        self.assertEqual(self.ids("", "--since", "1"), ["b@x"])
        self.assertEqual(self.ids("", "--limit", "1"), ["b@x"])
        self.assertEqual(self.ids("separator", "--field", "content"), ["b@x"])
        self.assertIn("\nFrom here to there\n", self.run_it("mail", "export", "b@x"))
        self.folder("[Gmail].sbd/All Mail", message("c@x", "Third", 1), mode="ab")
        self.assertEqual(self.ids(""), ["c@x", "b@x", "a@x"])
        self.assertIn("Subject: Third", self.run_it("mail", "export", "c@x"))

    def test_a_message_half_written_is_read_again_and_a_compacted_folder_afresh(self):
        whole = message("b@x", "Second", 2, body="the end of it")
        self.folder("INBOX", message("a@x", "First", 3), whole[:-20])
        self.assertEqual(self.ids(""), ["b@x", "a@x"])
        self.folder("INBOX", whole[-20:], message("c@x", "Third", 1), mode="ab")
        self.assertEqual(self.ids(""), ["c@x", "b@x", "a@x"])
        self.assertIn("the end of it", self.run_it("mail", "export", "b@x"))
        self.folder("INBOX", whole, message("c@x", "Third", 1), message("d@x", "Fourth, with a longer body", 0.5, body="x" * 900))
        self.assertEqual(self.ids(""), ["d@x", "c@x", "b@x"])
        self.assertIn("the end of it", self.run_it("mail", "export", "b@x"))
        self.folder("INBOX", message("c@x", "Third", 1, status="0009"))
        self.assertEqual(self.ids(""), [])

    def test_what_a_message_says_about_itself(self):
        self.folder("INBOX", message("n@x", "=?utf-8?Q?Caf=C3=A9_news?=", 1, extra="List-Unsubscribe: <https://x.example/u>\r\nPrecedence: bulk\r\n"),
                    message("p@x", "Hi", 2), message("late@x", "Late", 50, extra=f"Received: by mx.example; {format_datetime(NOW - timedelta(hours=1.5))}\r\n"))
        found = {m["id"]: m for m in self.search("")}
        self.assertEqual((found["n@x"]["subject"], found["n@x"]["bulk"], found["n@x"]["unsubscribe"]), ("Café news", True, True))
        self.assertEqual((found["p@x"]["bulk"], found["p@x"]["unsubscribe"]), (False, False))
        self.assertEqual(self.ids(""), ["n@x", "late@x", "p@x"])  # by when it arrived
        self.assertEqual(json.loads(self.run_it("mail", "accounts", "--json")), [{"name": "eli@example.com", "addresses": ["eli@example.com"]}])
        self.run_it("mail", "export", "missing@x", code=1)
        account = lambda: json.loads(self.run_it("status", "--json"))["mail"][0]
        self.assertNotIn("all_mail_newest", account())
        (self.box / "[Gmail].sbd/All Mail.msf").touch()  # known to Thunderbird, and not a message of it here yet
        self.assertIsNone(account()["all_mail_newest"])
        self.folder("[Gmail].sbd/All Mail", message("n@x", "News", 1))
        self.assertEqual(account()["all_mail_newest"], account()["newest"])
        # Gmail has a draft in All Mail too, where it would pass for sent mail; once sent, it is no draft.
        draft, sent = message("draft@x", "Reply", 2), message("sent@x", "Done", 2)
        self.folder("[Gmail].sbd/All Mail", draft, sent, mode="ab")
        self.folder("[Gmail].sbd/Drafts", draft, sent)
        self.folder("[Gmail].sbd/Sent Mail", sent)
        boxes = {m["id"]: m["mailbox"] for m in json.loads(self.run_it("mail", "search", "", "--json"))}
        self.assertEqual((boxes["draft@x"], boxes["sent@x"]), ("Drafts", "All Mail"))

    def test_attachments_are_saved_inside_the_directory_and_never_over_a_file(self):
        body = ('--B\r\nContent-Type: text/plain\r\n\r\nAttached.\r\n--B\r\nContent-Type: application/pdf\r\n'
                'Content-Disposition: attachment; filename="../../bill.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nUERG\r\n--B--')
        self.folder("INBOX", message("a@x", "Bill", 1, body=body, extra='MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="B"\r\n'))
        out = self.tmp / "out"
        for name in ("bill.pdf", "bill-2.pdf"):
            saved = json.loads(self.run_it("mail", "attachments", "a@x", "--save", str(out)))
            self.assertEqual(saved[0]["saved"], str(out / name))
        self.assertEqual((out / "bill.pdf").read_bytes(), b"PDF")
        self.assertTrue(self.search("", "--has-attachment"))

    def test_calendar_expands_series_with_their_exceptions(self):
        micros = lambda *at: int(datetime(*at, tzinfo=timezone.utc).timestamp() * 1_000_000)
        db = sqlite3.connect(self.profile / "calendar-data/cache.sqlite")
        db.executescript("PRAGMA journal_mode=WAL; PRAGMA locking_mode=EXCLUSIVE;" + SCHEMA)  # as Thunderbird holds it open
        zone = "America/New_York"
        event = lambda ident, title, start, end, flags=0, tz=zone, this=None, status=None: db.execute(
            "INSERT INTO cal_events (cal_id, id, title, ical_status, flags, event_start, event_end, event_start_tz, event_end_tz, recurrence_id, recurrence_id_tz) "
            "VALUES ('c1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", (ident, title, status, flags, start, end, tz, tz, this, zone if this else None))
        # 9:00 AM in New York every day: 14:00 UTC, until summer time makes it 13:00.
        event("daily", "Standup", micros(2027, 3, 12, 14), micros(2027, 3, 12, 14, 15), 16)
        event("daily", "Standup, moved", micros(2027, 3, 15, 19), micros(2027, 3, 15, 19, 15), this=micros(2027, 3, 15, 13))
        db.execute("INSERT INTO cal_recurrence VALUES ('daily', 'c1', 'RRULE:FREQ=DAILY\r\n')")
        db.execute("INSERT INTO cal_recurrence VALUES ('daily', 'c1', 'EXDATE;TZID=America/New_York:20270316T090000\r\n')")
        event("trip", "Trip", micros(2027, 3, 13), micros(2027, 3, 15), 8, "floating")
        event("off", "Called off", micros(2027, 3, 14, 18), micros(2027, 3, 14, 19), status="CANCELLED")
        db.execute("INSERT INTO cal_properties VALUES ('trip', 'LOCATION', 'Bogotá, Colombia; north', NULL, NULL, 'c1')")
        db.execute("INSERT INTO cal_attendees VALUES ('trip', NULL, NULL, 'c1', 'ATTENDEE;CN=Eli;PARTSTAT=NEEDS-ACTION:mailto:eli@example.com\r\n')")
        db.execute("INSERT INTO cal_attendees VALUES ('trip', NULL, NULL, 'c1', 'ORGANIZER;CN=Cami:mailto:cami@example.com\r\n')")
        db.commit()
        self.addCleanup(db.close)
        events = json.loads(self.run_it("calendar", "events", "--from", "2027-03-13", "--to", "2027-03-17", "--json"))
        self.assertEqual([(e["title"], e["start"]) for e in events], [
            ("Trip", "2027-03-13T00:00:00-05:00"), ("Standup", "2027-03-13T09:00:00-05:00"), ("Standup", "2027-03-14T09:00:00-04:00"),
            ("Standup, moved", "2027-03-15T15:00:00-04:00"), ("Standup", "2027-03-17T09:00:00-04:00")])
        trip = events[0]
        self.assertEqual((trip["allDay"], trip["end"], trip["location"], trip["my_status"], trip["organizer"]["name"], trip["calendar_address"]),
                         (True, "2027-03-15T00:00:00-04:00", "Bogotá, Colombia; north", "pending", "Cami", "eli@example.com"))

    def test_calendars_that_were_never_stored_are_an_error_not_an_empty_day(self):
        self.run_it("calendar", "events", "--json", code=1)


if __name__ == "__main__":
    unittest.main()
