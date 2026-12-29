#!/usr/bin/env python3
"""Run with python3 tests/texted-code.py (a receiver on loopback, with a state folder and systemctl of its own)."""

import http.client
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
PROGRAM = REPO / "home/.local/bin/texted-code"
INSTALLER = REPO / "scripts/services/texted-code.sh"
CODE_TEXT = "Use verification code 1234567890 to sign in to your account"
HOUR = 60 * 60


class Case(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="texted-code-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.held = self.tmp / "texted-code"
        self.env = {**os.environ, "XDG_STATE_HOME": str(self.tmp)}

    def stub(self, name, script):
        path = self.tmp / "bin" / name
        path.parent.mkdir(exist_ok=True)
        path.write_text(f"#!/usr/bin/env bash\n{script}\n")
        path.chmod(0o755)
        self.env["PATH"] = f"{path.parent}:{os.environ['PATH']}"


class ReceiverTests(Case):
    def setUp(self):
        super().setUp()
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.port = probe.getsockname()[1]
        self.log = (self.tmp / "log").open("w+")
        self.addCleanup(self.log.close)
        self.server = subprocess.Popen([sys.executable, str(PROGRAM), "serve", "--address", "127.0.0.1", "--port", str(self.port)],
                                       env={**self.env, "PYTHONUNBUFFERED": "1"}, stdout=self.log, stderr=self.log)
        self.addCleanup(self.stop)
        self.until(lambda: "Receiving texts" in self.logged())

    def stop(self):
        self.server.terminate()
        self.server.wait()

    def logged(self):
        return (self.tmp / "log").read_text()

    def until(self, condition, seconds=15):
        deadline = time.monotonic() + seconds
        while not condition():
            self.assertLess(time.monotonic(), deadline, "timed out")
            time.sleep(0.05)

    def post(self, body):
        phone = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        phone.request("POST", "/", body if isinstance(body, bytes) else json.dumps(body), {"Content-Type": "application/json"})
        status = phone.getresponse().status
        phone.close()
        return status

    def run_it(self, *args, code=0):
        done = subprocess.run([str(PROGRAM), *args], env=self.env, capture_output=True, text=True)
        self.assertEqual(done.returncode, code, done.stderr)
        return done.stdout if code == 0 else done.stderr

    def ids(self, output):
        return [line.removeprefix("id: ") for line in output.splitlines() if line.startswith("id: ")]

    def keep(self, seconds_ago, text):
        """A text that arrived a while ago."""
        self.held.mkdir(exist_ok=True)
        ident = f"{time.time() - seconds_ago:.6f}"
        (self.held / f"{ident}.txt").write_text(text)
        return ident

    def test_a_posted_text_is_read_whole_and_deleted(self):
        text = f"{CODE_TEXT}\nDon’t share it 🔒"
        self.assertEqual(self.post({"text": text}), 200)
        output = self.run_it("latest")
        self.assertIn(text, output)
        self.assertRegex(output, r"arrived: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d, \d s ago")
        self.run_it("delete", *self.ids(output))
        self.assertIn("no texts", self.run_it("latest", code=1))
        self.assertEqual(list(self.held.iterdir()), [])

    def test_latest_is_the_newest(self):
        self.keep(60, "older")
        self.keep(30, "newer")
        output = self.run_it("latest")
        self.assertIn("newer", output)
        self.assertNotIn("older", output)

    def test_only_the_user_can_read_the_files_and_the_log_has_no_text(self):
        self.post({"text": CODE_TEXT})
        self.assertEqual(self.held.stat().st_mode & 0o777, 0o700)
        self.assertEqual([path.stat().st_mode & 0o777 for path in self.held.iterdir()], [0o600])
        self.assertNotIn("1234567890", self.logged())

    def test_wait_takes_no_older_text_for_the_new_one(self):
        self.keep(60, "code 111")
        waiting = subprocess.Popen([str(PROGRAM), "wait", "--since", "30s", "--timeout", "20"], env=self.env, stdout=subprocess.PIPE, text=True)
        time.sleep(1.5)
        self.assertIsNone(waiting.poll())
        self.post({"text": "code 222"})
        output = waiting.communicate(timeout=20)[0]
        self.assertEqual(waiting.returncode, 0)
        self.assertIn("code 222", output)
        self.assertNotIn("111", output)

    def test_wait_finds_a_text_that_came_before_it_was_run(self):
        self.keep(60, "code 111")
        self.keep(5, "code 222")
        self.keep(3, "your promo code")
        output = self.run_it("wait", "--since", str(int(time.time()) - 20))
        self.assertLess(output.index("promo"), output.index("222"))
        self.assertNotIn("111", output)

    def test_wait_goes_on_after_a_text_by_its_id(self):
        wrong = self.keep(5, "your promo code")
        error = self.run_it("wait", "--since", wrong, "--timeout", "0", code=1)
        self.assertRegex(error, r"no new text arrived; the newest is from .* [5-9] s ago")
        self.post({"text": "code 222"})
        self.assertNotIn("promo", self.run_it("wait", "--since", wrong))

    def test_wait_refuses_a_since_that_would_match_anything(self):
        for since in ("90", "5h", str(int(time.time()) + 600), "soon"):
            self.assertIn("--since", self.run_it("wait", "--since", since, code=2))

    def test_delete_takes_the_copies_and_nothing_else(self):
        self.post({"text": CODE_TEXT})
        self.post({"text": CODE_TEXT})
        self.post({"text": "another"})
        ids = self.ids(self.run_it("wait", "--since", "1m"))
        self.assertEqual(len(ids), 3)
        self.run_it("delete", ids[1])
        self.assertEqual(self.ids(self.run_it("wait", "--since", "1m")), ids[:1])
        for ident in (ids[1], "../log", "nothing"):
            self.assertIn("no text with id", self.run_it("delete", ident, code=1))

    def test_a_text_goes_after_four_hours_with_nobody_asking(self):
        old = self.keep(4 * HOUR + 1, "old")
        (self.held / f"{old}.tmp").write_text("half written")
        kept = self.keep(4 * HOUR - 60, "still here")
        self.until(lambda: [path.name for path in self.held.iterdir()] == [f"{kept}.txt"])

    def test_an_expired_text_is_not_read_while_the_receiver_is_down(self):
        self.stop()
        self.keep(4 * HOUR + 1, "old")
        self.run_it("latest", code=1)
        self.assertEqual(list(self.held.iterdir()), [])

    def test_a_bad_post_is_refused_and_the_next_one_taken(self):
        for body in (b"", b"code 123", b"[" * 60000, b"\xff", {"message": "code"}, {"text": ""}, {"text": 123}, ["code"]):
            self.assertEqual(self.post(body), 400, body)
        self.assertEqual(self.post(b" " * 70000), 413)
        self.assertEqual(self.post(b'{"text": "code \\ud800 5"}'), 200)
        self.assertIn("code ? 5", self.run_it("latest"))

    def test_a_stalled_client_holds_up_nobody(self):
        with socket.create_connection(("127.0.0.1", self.port)) as stalled:
            stalled.sendall(b"POST / HTTP/1.1\r\nContent-Length: 50\r\n\r\n")
            self.assertEqual(self.post({"text": CODE_TEXT}), 200)


class ServiceTests(Case):
    def test_serve_stops_while_tailscale_has_no_address(self):
        self.stub("tailscale", "echo 'not running' >&2; exit 1")
        done = subprocess.run([str(PROGRAM), "serve"], env=self.env, capture_output=True, text=True, timeout=20)
        self.assertEqual(done.returncode, 1)
        self.assertIn("Tailscale has no address yet: not running", done.stderr)

    @unittest.skipUnless(sys.platform == "linux", "a systemd service")
    def test_installs_once_and_restarts_on_a_change(self):
        calls, units = self.tmp / "calls", self.tmp / "units"
        self.stub("systemctl", f'echo "$*" >> "{calls}"')
        self.stub("tailscale", "")
        self.env |= {"TEXTED_CODE_UNIT_DIR": str(units), "OMARCHY_PATH": str(self.tmp)}

        def install():
            calls.write_text("")
            subprocess.run([str(INSTALLER)], env=self.env, check=True)
            return calls.read_text()

        first = install()
        for call in ("daemon-reload", "enable texted-code", "restart texted-code"):
            self.assertIn(f"--user {call}\n", first)
        unit = units / "texted-code.service"
        self.assertIn(f"ExecStart=/usr/bin/python3 {PROGRAM} serve\n", unit.read_text())
        self.assertNotIn("restart", install())
        unit.write_text(unit.read_text().replace("# ", "# 0", 1))
        self.assertIn("--user restart texted-code\n", install())

        unit.unlink()
        self.env["OMARCHY_PATH"] = str(self.tmp / "none")
        self.assertEqual(install(), "")
        self.assertFalse(unit.exists())


if __name__ == "__main__":
    unittest.main()
