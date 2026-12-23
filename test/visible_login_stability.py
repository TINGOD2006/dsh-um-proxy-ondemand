"""Offline tests for the visible UM login helper; no browser or network starts."""
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from scripts_stability import load
import um_recovery_state as recovery_state

visible = load("um-visible-login")


class VisibleLoginTests(unittest.TestCase):
    def test_classify_failure_distinguishes_duo_credentials_and_network(self):
        self.assertEqual(visible.classify_failure("UM wants two-factor approval"), "duo_timeout")
        self.assertEqual(visible.classify_failure("auto-login timed out."), "duo_timeout")
        self.assertEqual(visible.classify_failure("No stored credentials. Run set-credentials"), "no_credentials")
        self.assertEqual(visible.classify_failure("auto-login gave up: the login form kept rejecting the stored credentials"), "bad_credentials")
        self.assertEqual(visible.classify_failure("Cannot reach UM GenAI: URLError"), "gateway_unavailable")
        self.assertEqual(visible.classify_failure("something else"), "sign_in_failed")

    def prepare(self, folder):
        home = Path(folder)
        for name, value in {
            "HOME": home,
            "SETUP_SCRIPT": home / "um_opencode_setup.py",
            "TOKEN_FILE": home / "upstream-token",
            "LOCK_FILE": home / "renew-watchdog.lock",
            "TAKEOVER_FILE": home / "renew-watchdog.takeover",
            "UI_STATE_FILE": home / "renew-watchdog.visible-login.json",
            "LOG_FILE": home / "visible-login.log",
            "RENEW_SUCCESS_FILE": home / "renew-watchdog.last-success",
            "LOGIN_REQUIRED_FILE": home / "renew-watchdog.login-required",
            "BACKOFF_FILE": home / "renew-watchdog.last-fail",
            "UPSTREAM": "http://127.0.0.1:9",
        }.items():
            self.stack.enter_context(patch.object(visible, name, value))
        visible.SETUP_SCRIPT.write_text("# stub\n", encoding="utf-8")
        visible.TOKEN_FILE.write_text("old\n", encoding="utf-8")
        self.stack.enter_context(patch.object(visible, "stop_hidden_login_browser"))
        self.stack.enter_context(patch.object(visible, "python_executable", return_value="python"))
        return home

    def setUp(self):
        from contextlib import ExitStack
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.folder = self.stack.enter_context(tempfile.TemporaryDirectory(prefix="dsh-visible-login-"))

    def test_success_confirms_token_and_publishes_shared_success(self):
        home = self.prepare(self.folder)

        def spawn(*_args, **_kwargs):
            visible.TOKEN_FILE.write_text("fresh\n", encoding="utf-8")
            return Mock(wait=Mock(return_value=0))

        self.stack.enter_context(patch.object(visible.subprocess, "Popen", side_effect=spawn))
        probe = self.stack.enter_context(patch.object(visible, "probe_token", return_value=True))
        self.assertEqual(visible.main(), 0)
        probe.assert_called_once_with("fresh")
        self.assertEqual(visible.read_token(), "fresh")
        self.assertTrue(visible.RENEW_SUCCESS_FILE.exists())
        self.assertFalse(visible.LOGIN_REQUIRED_FILE.exists())
        state = recovery_state.read_state(home)
        self.assertEqual(state["phase"], "idle")
        self.assertEqual(state["generation"], 1)
        self.assertGreater(state["lastSuccessAt"], 0)
        ui = json.loads(visible.UI_STATE_FILE.read_text(encoding="utf-8"))
        self.assertEqual(ui["phase"], "succeeded")

    def test_failure_records_duo_timeout_and_clears_active_phase(self):
        home = self.prepare(self.folder)

        def spawn(*args, **kwargs):
            handle = kwargs.get("stdout")
            if handle is not None:
                handle.write("[17/Dec/2026] UM wants two-factor approval\n")
            return Mock(wait=Mock(return_value=1))

        self.stack.enter_context(patch.object(visible.subprocess, "Popen", side_effect=spawn))
        self.assertEqual(visible.main(), 1)
        state = recovery_state.read_state(home)
        self.assertEqual(state["phase"], "login_required")
        self.assertEqual(state["owner"], "manual")
        self.assertEqual(state["lastError"], "duo_timeout")
        self.assertGreater(state["nextAttemptAt"], time.time())
        self.assertTrue(visible.LOGIN_REQUIRED_FILE.exists())
        self.assertFalse(visible.RENEW_SUCCESS_FILE.exists())
        log = visible.LOG_FILE.read_text(encoding="utf-8")
        self.assertIn("two-factor", log)
        self.assertIn("visible login did not complete", log)
        ui = json.loads(visible.UI_STATE_FILE.read_text(encoding="utf-8"))
        self.assertEqual((ui["phase"], ui["error"]), ("failed", "duo_timeout"))

    def test_exit_zero_with_unverified_token_is_not_reported_as_success(self):
        home = self.prepare(self.folder)
        visible.TOKEN_FILE.write_text("maybe\n", encoding="utf-8")
        self.stack.enter_context(patch.object(visible.subprocess, "Popen", return_value=Mock(wait=Mock(return_value=0))))
        self.stack.enter_context(patch.object(visible, "probe_token", return_value=None))
        self.assertEqual(visible.main(), 1)
        state = recovery_state.read_state(home)
        self.assertEqual(state["phase"], "login_required")
        self.assertEqual(state["lastError"], "gateway_unavailable")
        self.assertFalse(visible.RENEW_SUCCESS_FILE.exists())

    def test_missing_setup_script_fails_without_touching_state(self):
        home = self.prepare(self.folder)
        visible.SETUP_SCRIPT.unlink()
        self.assertEqual(visible.main(), 2)
        self.assertEqual(recovery_state.read_state(home)["phase"], "idle")
        ui = json.loads(visible.UI_STATE_FILE.read_text(encoding="utf-8"))
        self.assertEqual((ui["phase"], ui["error"]), ("failed", "setup_missing"))

    def test_takeover_marker_waits_for_lock_then_clears_itself(self):
        home = self.prepare(self.folder)
        saw_marker = []
        saw_phase = []

        def acquire():
            saw_marker.append(visible.TAKEOVER_FILE.exists())
            saw_phase.append(json.loads(visible.UI_STATE_FILE.read_text(encoding="utf-8"))["phase"])
            return len(saw_marker) >= 3

        self.stack.enter_context(patch.object(visible, "acquire_lock", side_effect=acquire))
        self.stack.enter_context(patch.object(visible, "release_lock"))
        self.stack.enter_context(patch.object(visible.time, "sleep"))

        def spawn(*_args, **_kwargs):
            visible.TOKEN_FILE.write_text("fresh\n", encoding="utf-8")
            return Mock(wait=Mock(return_value=0))

        self.stack.enter_context(patch.object(visible.subprocess, "Popen", side_effect=spawn))
        self.stack.enter_context(patch.object(visible, "probe_token", return_value=True))
        self.assertEqual(visible.main(), 0)
        self.assertEqual(saw_marker, [True, True, True])
        self.assertEqual(saw_phase[0], "waiting")
        self.assertFalse(visible.TAKEOVER_FILE.exists())
        self.assertEqual(
            json.loads(visible.UI_STATE_FILE.read_text(encoding="utf-8"))["phase"], "succeeded"
        )
        log = visible.LOG_FILE.read_text(encoding="utf-8")
        self.assertIn("asking it to hand over", log)

    def test_takeover_gives_up_and_clears_marker_when_lock_never_arrives(self):
        self.prepare(self.folder)
        self.stack.enter_context(patch.object(visible, "TAKEOVER_WAIT_SECONDS", 0.0))
        self.stack.enter_context(patch.object(visible, "acquire_lock", return_value=False))
        self.stack.enter_context(patch.object(visible, "release_lock"))
        self.assertEqual(visible.main(), 3)
        self.assertFalse(visible.TAKEOVER_FILE.exists())
        ui = json.loads(visible.UI_STATE_FILE.read_text(encoding="utf-8"))
        self.assertEqual((ui["phase"], ui["error"]), ("failed", "lock_timeout"))
        log = visible.LOG_FILE.read_text(encoding="utf-8")
        self.assertIn("did not release the login lock", log)


if __name__ == "__main__":
    unittest.main()
