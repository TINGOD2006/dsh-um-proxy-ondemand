"""Offline tests for the Duo browser-trust expiry reader (no real Chrome profile)."""
import json
import os
import sqlite3
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts_stability import load

duo = load("um_duo_trust")
renew = load("um-renew")

CHROME_EPOCH_OFFSET_SECONDS = 11_644_473_600


def chrome_micros(epoch_seconds):
    return int((epoch_seconds + CHROME_EPOCH_OFFSET_SECONDS) * 1_000_000)


class DuoTrustTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="dsh-duo-trust-")
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.profile = self.home / "browser-profile"

    def write_cookie_db(self, rows):
        directory = self.profile / "Default" / "Network"
        directory.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(directory / "Cookies")
        connection.execute("CREATE TABLE cookies (name TEXT, host_key TEXT, expires_utc INTEGER)")
        connection.executemany("INSERT INTO cookies VALUES (?, ?, ?)", rows)
        connection.commit()
        connection.close()

    def test_finds_the_latest_duo_browsertrust_expiry(self):
        expiry = 1_800_000_000.0
        self.write_cookie_db([
            ("browsertrust|A|B", "api-abc.duosecurity.com", chrome_micros(expiry)),
            ("browsertrust|old", "api-abc.duosecurity.com", chrome_micros(expiry - 1000)),
            ("browsertrust|elsewhere", "example.com", chrome_micros(expiry + 99999)),
            ("fsc|A", "api-abc.duosecurity.com", chrome_micros(expiry + 99999)),
            ("browsertrust|session", "api-abc.duosecurity.com", 0),
        ])
        ok, expires_at = duo.read_expiry(self.profile)
        self.assertTrue(ok)
        self.assertAlmostEqual(expires_at, expiry, places=3)

    def test_record_writes_credential_free_document(self):
        expiry = 1_800_000_000.0
        self.write_cookie_db([
            ("browsertrust|A|B", "api-abc.duosecurity.com", chrome_micros(expiry)),
        ])
        document = duo.record(self.home, self.profile, now=1234.5)
        self.assertEqual(document["expiresAt"], expiry)
        self.assertEqual(document["readAt"], 1234.5)
        stored = json.loads((self.home / duo.DUO_TRUST_FILE_NAME).read_text(encoding="utf-8"))
        self.assertEqual(stored["expiresAt"], expiry)
        self.assertNotIn("browsertrust", json.dumps(stored))
        self.assertEqual(duo.read_document(self.home)["expiresAt"], expiry)

    def test_readable_database_without_a_cookie_records_no_expiry(self):
        self.write_cookie_db([("fsc|A", "api-abc.duosecurity.com", chrome_micros(1_800_000_000.0))])
        document = duo.record(self.home, self.profile, now=99.0)
        self.assertIsNotNone(document)
        self.assertIsNone(document["expiresAt"])
        self.assertIsNone(duo.read_document(self.home)["expiresAt"])

    def test_unreadable_database_does_not_erase_an_existing_record(self):
        self.write_cookie_db([
            ("browsertrust|A|B", "api-abc.duosecurity.com", chrome_micros(1_800_000_000.0)),
        ])
        duo.record(self.home, self.profile, now=1.0)
        before = (self.home / duo.DUO_TRUST_FILE_NAME).read_text(encoding="utf-8")
        (self.profile / "Default" / "Network" / "Cookies").write_text("not a database", encoding="utf-8")
        self.assertIsNone(duo.record(self.home, self.profile, now=2.0))
        after = (self.home / duo.DUO_TRUST_FILE_NAME).read_text(encoding="utf-8")
        self.assertEqual(before, after)

    def test_watchdog_yields_a_scheduled_tick_while_a_visible_login_was_requested(self):
        takeover = self.home / "renew-watchdog.takeover"
        takeover.write_text("1\n", encoding="utf-8")
        with patch.object(renew, "TAKEOVER_FILE", takeover), \
                patch.object(renew, "acquire_lock", return_value=True), \
                patch.object(renew, "release_lock") as release, \
                patch.object(renew, "watchdog_cycle") as cycle, \
                patch.object(renew, "log") as log, \
                patch.object(sys, "argv", ["um-renew.py"]):
            self.assertEqual(renew.main(), 0)
        cycle.assert_not_called()
        release.assert_called_once()
        self.assertIn("yielding", log.call_args.args[0])

    def test_a_stale_takeover_marker_does_not_block_renewals(self):
        takeover = self.home / "renew-watchdog.takeover"
        takeover.write_text("1\n", encoding="utf-8")
        with patch.object(renew, "TAKEOVER_FILE", takeover):
            self.assertTrue(renew.takeover_requested())
            old = time.time() - renew.TAKEOVER_STALE_SECONDS - 10
            os.utime(takeover, (old, old))
            self.assertFalse(renew.takeover_requested())
            takeover.unlink()
            self.assertFalse(renew.takeover_requested())


if __name__ == "__main__":
    unittest.main()
