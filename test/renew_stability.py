import argparse
import io
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from contextlib import ExitStack
from scripts_stability import ROOT, renew, jwt
import um_recovery_state as recovery_state

REAL_ENSURE = renew.ensure_proxy


class RenewalStability(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory(prefix='renew-offline-')))
        for name, value in {
            'HOME': self.root, 'BACKOFF_FILE': self.root / 'backoff',
            'LOCK_FILE': self.root / 'lock', 'TOKEN_FILE': self.root / 'token',
            # 續期時鐘也要隔離：不隔離就會讀到真實的 renew-watchdog.last-success，
            # 於是「距上次成功續期超過 25 分鐘」時這組測試會突然開始登入，
            # 通過與否取決於上一次真實續期是多久以前。
            'LAST_SUCCESS_FILE': self.root / 'last-success',
            'LOGIN_REQUIRED_FILE': self.root / 'login-required',
            'TAKEOVER_FILE': self.root / 'takeover',
            'BROWSER_PROFILE': self.root / 'browser-profile',
        }.items():
            self.stack.enter_context(patch.object(renew, name, value))
        self.stack.enter_context(patch.object(renew, 'log'))
        self.ensure = self.stack.enter_context(patch.object(renew, 'ensure_proxy', return_value=True))
        self.stack.enter_context(patch.object(renew, 'token_expiry', return_value=time.time()+10000))
        self.stack.enter_context(patch.object(renew, 'token_issued', return_value=time.time()))
        self.stack.enter_context(patch.object(renew, 'read_token', return_value='fake'))
        self.gateway = self.stack.enter_context(patch.object(renew, 'gateway_check', return_value=('ok', 'mock')))
        self.login = self.stack.enter_context(patch.object(renew, 'run_login', return_value=True))
        self.stack.enter_context(patch.object(renew.sys, 'argv', ['renew']))

    def test_overlapping_cycle_cannot_start_proxy(self):
        self.assertTrue(renew.acquire_lock(time.time()))
        try:
            self.assertEqual(renew.main(), 1)
            self.ensure.assert_not_called()
            self.gateway.assert_not_called()
        finally:
            renew.release_lock()

    def test_failure_releases_cycle_lock(self):
        self.ensure.side_effect = RuntimeError('failure')
        with self.assertRaises(RuntimeError):
            renew.main()
        self.assertTrue(renew.acquire_lock(time.time()))
        renew.release_lock()

    def test_unhealthy_proxy_is_reported_even_when_token_works(self):
        self.ensure.return_value = False
        self.assertEqual(renew.main(), 2)
        self.login.assert_not_called()

    def test_age_based_renewal_is_preserved(self):
        with patch.object(renew, 'last_renewal_time', return_value=time.time()-1600):
            self.assertEqual(renew.main(), 0)
        self.login.assert_called_once()

    def test_age_based_renewal_waits_when_the_gateway_has_no_healthy_backend(self):
        self.gateway.return_value = ('error', 'HTTP 503')
        with patch.object(renew, 'last_renewal_time', return_value=time.time() - 1800):
            self.assertEqual(renew.main(), 3)
        self.login.assert_not_called()
        self.assertFalse(renew.BACKOFF_FILE.exists())

    def test_gateway_failure_during_login_does_not_start_login_backoff(self):
        self.gateway.side_effect = [('rejected', 'HTTP 401'), ('error', 'HTTP 503')]
        self.login.return_value = False
        self.assertEqual(renew.main(), 3)
        self.assertFalse(renew.BACKOFF_FILE.exists())

    def test_frozen_iat_alone_does_not_trigger_a_login(self):
        # A re-login for the same session returns the same token, so `iat` never
        # advances; keying the age rule on it made the watchdog log in (and pop a
        # window) every five minutes.
        with patch.object(renew, 'last_renewal_time', return_value=time.time()):
            self.assertAlmostEqual(renew.token_issued(), time.time(), delta=5)
            self.assertEqual(renew.main(), 0)
        self.login.assert_not_called()

    def test_failed_login_sets_backoff_and_next_cycle_does_not_login(self):
        self.login.return_value = False
        self.gateway.return_value = ('rejected', 'mock 401')
        self.assertEqual(renew.main(), 1)
        self.assertTrue(renew.BACKOFF_FILE.exists())
        self.assertTrue(renew.LOGIN_REQUIRED_FILE.exists())
        shared = recovery_state.read_state(self.root)
        self.assertEqual(shared["phase"], "login_required")
        self.assertEqual(shared["owner"], "scheduled")
        self.assertIn("sign_in_failed", shared["lastError"])
        self.assertGreater(shared["nextAttemptAt"], time.time())
        # 退避期間跳過是正常狀態，Task Scheduler 不該留下失敗的 Last Result。
        self.assertEqual(renew.main(), 0)
        self.assertEqual(self.login.call_count, 1)

    def test_active_external_campaign_makes_scheduled_tick_successful_skip(self):
        self.assertTrue(renew.acquire_lock(time.time()))
        try:
            recovery_state.begin_campaign(
                self.root, owner="proxy", rejected_token="fake",
                deadline_seconds=120, attempt=1,
            )
            self.assertEqual(renew.main(), 0)
            self.ensure.assert_not_called()
            self.gateway.assert_not_called()
            self.login.assert_not_called()
        finally:
            renew.release_lock()

    def test_successful_cycle_publishes_shared_success_generation(self):
        self.gateway.return_value = ("rejected", "mock 401")
        self.assertEqual(renew.main(), 0)
        self.login.assert_called_once()
        shared = recovery_state.read_state(self.root)
        self.assertEqual(shared["phase"], "idle")
        self.assertEqual(shared["owner"], "")
        self.assertEqual(shared["rejectedHash"], "")
        self.assertEqual(shared["generation"], 1)
        self.assertGreater(shared["lastSuccessAt"], 0)
        self.assertFalse(renew.LOGIN_REQUIRED_FILE.exists())

    def test_shared_next_attempt_blocks_login_even_without_legacy_backoff_file(self):
        self.gateway.return_value = ("rejected", "mock 401")
        recovery_state.mark_failure(
            self.root, owner="scheduled", rejected_token="fake",
            error="sign_in_failed", next_delay=300,
        )
        self.assertEqual(renew.main(), 0)
        self.login.assert_not_called()

    def test_bad_backoff_and_clock_rollback_do_not_block_indefinitely(self):
        now = time.time()
        for value in ['nan', 'inf', 'garbage', str(now+100000)]:
            renew.BACKOFF_FILE.write_text(value)
            self.assertEqual(renew.in_backoff(now), 0)
        renew.BACKOFF_FILE.write_text(str(now-100))
        self.assertAlmostEqual(renew.in_backoff(now), renew.FAIL_BACKOFF_SECONDS-100)

    def test_bad_claim_times_are_rejected(self):
        for value in [10**1000, -1, float('nan'), 253402300800, True]:
            with patch.object(renew, 'token_claims', return_value={'exp': value}):
                self.assertIsNone(renew.claim_time('exp'))

    def test_occupied_unhealthy_port_does_not_spawn(self):
        with patch.object(renew, 'proxy_healthy', return_value=False), patch.object(renew.socket, 'create_connection', return_value=io.BytesIO()), patch.object(renew.subprocess, 'Popen') as spawn:
            self.assertFalse(REAL_ENSURE())
            spawn.assert_not_called()

    def test_transient_wakeup_probe_error_is_retried_before_spawning(self):
        process = Mock(returncode=2)
        process.poll.return_value = 2
        with patch.object(renew, 'proxy_healthy', return_value=False), \
                patch.object(renew.socket, 'create_connection',
                             side_effect=[OSError('network stack still waking'), ConnectionRefusedError]) as connect, \
                patch.object(renew.time, 'sleep'), \
                patch.object(Path, 'exists', return_value=True), \
                patch.object(renew.subprocess, 'Popen', return_value=process) as spawn, \
                patch.object(renew, 'log'):
            self.assertFalse(REAL_ENSURE())
        self.assertEqual(connect.call_count, 2)
        spawn.assert_called_once()

    def test_permanent_port_probe_error_defers_with_the_exception_detail(self):
        with patch.object(renew, 'proxy_healthy', return_value=False), \
                patch.object(renew.socket, 'create_connection', side_effect=OSError('socket stack unavailable')) as connect, \
                patch.object(renew.time, 'sleep'), \
                patch.object(renew, 'log') as logged, \
                patch.object(renew.subprocess, 'Popen') as spawn:
            self.assertFalse(REAL_ENSURE())
        self.assertEqual(connect.call_count, 3)
        spawn.assert_not_called()
        self.assertIn('OSError: socket stack unavailable', logged.call_args.args[0])

    def test_early_exit_does_not_wait_for_startup_timeout(self):
        process = Mock(returncode=2)
        process.poll.return_value = 2
        with patch.object(renew, 'proxy_healthy', return_value=False), patch.object(renew.socket, 'create_connection', side_effect=ConnectionRefusedError), patch.object(Path, 'exists', return_value=True), patch.object(renew.subprocess, 'Popen', return_value=process), patch.object(renew.time, 'sleep') as sleep:
            self.assertFalse(REAL_ENSURE())
            sleep.assert_not_called()
            process.kill.assert_not_called()

    def test_timed_out_start_is_reaped(self):
        process = Mock()
        process.poll.return_value = None
        with patch.object(renew, 'proxy_healthy', return_value=False), patch.object(renew.socket, 'create_connection', side_effect=ConnectionRefusedError), patch.object(Path, 'exists', return_value=True), patch.object(renew.subprocess, 'Popen', return_value=process), patch.object(renew, 'PROXY_START_TIMEOUT', 0):
            self.assertFalse(REAL_ENSURE())
            process.kill.assert_called_once()
            process.wait.assert_called_once_with(timeout=5)

    def test_login_timeout_reaps_owned_parent(self):
        process = Mock()
        process.wait.side_effect = [subprocess.TimeoutExpired('login', 91), 1]
        with patch.object(renew.subprocess, 'Popen', return_value=process):
            with self.assertRaises(subprocess.TimeoutExpired):
                renew.login_process(['fake'], 1)
        process.kill.assert_called_once()
        self.assertEqual(process.wait.call_count, 2)

    def test_login_process_cancel_kills_the_child_and_raises_login_cancelled(self):
        started = time.monotonic()

        def cancelling():
            return time.monotonic() - started > 0.3

        with self.assertRaises(renew.LoginCancelled):
            renew.login_process(
                [sys.executable, '-B', '-c', 'import time; time.sleep(30)'],
                5, cancel=cancelling,
            )
        self.assertLess(time.monotonic() - started, 8)

    def test_visible_login_takeover_cancels_scheduled_login_without_backoff(self):
        self.gateway.return_value = ('rejected', 'mock 401')
        self.login.side_effect = renew.LoginCancelled('visible login waiting')
        self.assertEqual(renew.main(), 0)
        shared = recovery_state.read_state(self.root)
        self.assertEqual(shared['phase'], 'login_required')
        self.assertEqual(shared['lastError'], 'manual_takeover')
        self.assertFalse(renew.BACKOFF_FILE.exists())
        self.assertFalse(renew.LOGIN_REQUIRED_FILE.exists())
        self.login.assert_called_once()

    def test_login_output_tail_is_bounded(self):
        def spawn(*args, **kwargs):
            kwargs['stdout'].write(b'x' * 100000)
            return Mock(wait=Mock(return_value=0))
        with patch.object(renew.subprocess, 'Popen', side_effect=spawn):
            result = renew.login_process(['fake'], 1)
        self.assertEqual(len(result.stdout), 16384)


class AgeRule(unittest.TestCase):
    def test_age_is_measured_from_the_last_renewal(self):
        now = 1_000_000.0
        exp = now + 10_000
        self.assertFalse(renew.needs_renewal(exp, now, now - 60))
        self.assertTrue(renew.needs_renewal(exp, now, now - renew.MAX_TOKEN_AGE_SECONDS))
        self.assertFalse(renew.needs_renewal(exp, now, None))
        self.assertTrue(renew.needs_renewal(now + 600, now, now))
        self.assertTrue(renew.needs_renewal(None, now, now))

    def test_the_recorded_renewal_becomes_the_clock(self):
        # A missing record falls back to the stored token's mtime; missing both
        # means there is no clock to age, not a crash.
        fixtures = ROOT / 'test' / 'fixtures'
        stored = fixtures / 'proxy.py'
        with patch.object(renew, 'LAST_SUCCESS_FILE', fixtures / 'missing-last-success'), \
                patch.object(renew, 'TOKEN_FILE', stored):
            self.assertEqual(renew.last_renewal_time(), stored.stat().st_mtime)
        with patch.object(renew, 'LAST_SUCCESS_FILE', fixtures / 'missing-last-success'), \
                patch.object(renew, 'TOKEN_FILE', fixtures / 'missing-token'):
            self.assertIsNone(renew.last_renewal_time())


class LoginWindowStability(unittest.TestCase):
    """run_login prefers the hidden desktop and only then shows a window."""

    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        for name, value in {
            'SETUP_SCRIPT': Path('C:/nope/um_opencode_setup.py'),
            'LAST_SUCCESS_FILE': Path('C:/nope/last-success'),
            'TAKEOVER_FILE': Path('C:/nope/takeover'),
        }.items():
            self.stack.enter_context(patch.object(renew, name, value))
        self.stack.enter_context(patch.object(Path, 'exists', return_value=True))
        self.stack.enter_context(patch.object(renew, 'debug_port_alive', return_value=True))
        self.stack.enter_context(patch.object(renew, 'log'))
        self.record = self.stack.enter_context(patch.object(renew, 'record_renewal'))

    def attempt(self, results):
        return self.stack.enter_context(patch.object(renew, 'attempt_login', side_effect=list(results)))

    def hidden(self, ok):
        return self.stack.enter_context(patch.object(renew, 'hidden_login_report', return_value={'ok': ok}))

    def test_successful_hidden_login_shows_no_window(self):
        self.hidden(True)
        attempt = self.attempt([True])
        self.assertTrue(renew.run_login(5))
        self.assertEqual(attempt.call_count, 1)
        self.record.assert_called_once()

    def test_failed_hidden_login_does_not_launch_a_visible_retry(self):
        self.hidden(True)
        attempt = self.attempt([False])
        self.assertFalse(renew.run_login(5))
        self.assertEqual(attempt.call_count, 1)
        self.record.assert_not_called()

    def test_without_a_hidden_browser_there_is_no_retry(self):
        self.hidden(False)
        attempt = self.attempt([False])
        self.assertFalse(renew.run_login(5))
        self.assertEqual(attempt.call_count, 1)

    def test_watchdog_always_passes_background_to_the_login_process(self):
        completed = subprocess.CompletedProcess([], 0, stdout=b"")
        with patch.object(renew, 'login_process', return_value=completed) as login, \
             patch.object(renew, 'gateway_check', return_value=('ok', 'HTTP 200')):
            self.assertTrue(renew.attempt_login(5))
        self.assertIn('--background', login.call_args.args[0])
        self.assertTrue(callable(login.call_args.kwargs.get('cancel')))


if __name__ == '__main__':
    unittest.main()
