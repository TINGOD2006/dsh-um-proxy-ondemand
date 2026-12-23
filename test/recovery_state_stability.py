"""Shared recovery-state protocol tests; no browser or network is touched."""
import json
import tempfile
import time
import unittest
from pathlib import Path

from scripts_stability import ROOT, renew, jwt
import um_recovery_state as recovery_state


class RecoveryStateTests(unittest.TestCase):
    def test_sanitize_rejects_bad_shapes_and_keeps_only_safe_fields(self):
        state = recovery_state.sanitize_state({
            "generation": -1, "phase": "hacked", "owner": "someone",
            "deadlineAt": float("nan"), "attempt": True, "rejectedHash": 123,
            "lastError": "x" * 500, "unknown": "ignored",
        })
        self.assertEqual(state["generation"], 0)
        self.assertEqual(state["phase"], "idle")
        self.assertEqual(state["owner"], "")
        self.assertEqual(state["deadlineAt"], 0.0)
        self.assertEqual(state["attempt"], 0)
        self.assertEqual(state["rejectedHash"], "")
        self.assertEqual(len(state["lastError"]), 200)
        self.assertNotIn("unknown", state)
        self.assertEqual(recovery_state.sanitize_state([]), recovery_state.DEFAULT_STATE)

    def test_state_is_atomic_private_and_never_contains_the_raw_token(self):
        with tempfile.TemporaryDirectory(prefix="dsh-recovery-state-") as directory:
            home = Path(directory)
            token = "super-secret-jwt-value"
            recovery_state.begin_campaign(
                home, owner="proxy", rejected_token=token, deadline_seconds=60, attempt=1,
            )
            raw = recovery_state.state_path(home).read_text(encoding="utf-8")
            self.assertNotIn(token, raw)
            state = recovery_state.read_state(home)
            self.assertEqual(state["phase"], "renewing")
            self.assertEqual(state["owner"], "proxy")
            self.assertEqual(state["rejectedHash"], recovery_state.token_hash(token))
            self.assertTrue(recovery_state.active_campaign(state))
            self.assertEqual(list(home.glob("*.tmp")), [])

    def test_success_and_failure_transitions_share_generation_and_clear_active(self):
        with tempfile.TemporaryDirectory(prefix="dsh-recovery-state-") as directory:
            home = Path(directory)
            recovery_state.begin_campaign(
                home, owner="scheduled", rejected_token="old", deadline_seconds=30,
            )
            failed = recovery_state.mark_failure(
                home, owner="scheduled", rejected_token="old",
                error="sign_in_failed", next_delay=300,
            )
            self.assertEqual(failed["phase"], "login_required")
            self.assertFalse(recovery_state.active_campaign(failed))
            self.assertGreater(failed["nextAttemptAt"], time.time() + 200)
            succeeded = recovery_state.mark_success(home, "new")
            self.assertEqual(succeeded["phase"], "idle")
            self.assertEqual(succeeded["generation"], 1)
            self.assertEqual(succeeded["rejectedHash"], "")
            self.assertEqual(succeeded["nextAttemptAt"], 0.0)
            self.assertGreater(succeeded["lastSuccessAt"], 0)
            # A second success (another process confirming the same renewal)
            # advances generation again, which is the expected cache buster.
            self.assertEqual(recovery_state.mark_success(home)["generation"], 2)

    def test_vendor_and_watchdog_read_the_same_state_file(self):
        with tempfile.TemporaryDirectory(prefix="dsh-recovery-shared-") as directory:
            home = Path(directory)
            # Watchdog writes...
            recovery_state.mark_failure(
                home, owner="scheduled", rejected_token="old",
                error="duo_timeout", next_delay=60,
            )
            # Vendor reads via the same filename, using its inline protocol.
            import importlib.util
            spec = importlib.util.spec_from_file_location("um_shared_fixture", ROOT / "vendor" / "um_opencode_setup.py")
            setup = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(setup)
            from unittest.mock import patch
            with patch.object(setup, "RENEW_LOCK_FILE", home / "renew-watchdog.lock"):
                state = setup.read_shared_state()
                self.assertEqual(state["phase"], "login_required")
                self.assertEqual(state["lastError"], "duo_timeout")
                self.assertEqual(state["rejectedHash"], recovery_state.token_hash("old"))
                setup._mark_shared_success()
            again = recovery_state.read_state(home)
            self.assertEqual(again["phase"], "idle")
            self.assertEqual(again["generation"], 1)


if __name__ == "__main__":
    unittest.main()
