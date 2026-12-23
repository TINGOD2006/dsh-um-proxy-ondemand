"""Exercise expired sessions without changing the real UM login or token.

The HTTP path is intentionally non-blocking: a rejected session starts one
background sign-in and answers 503 with Retry-After: 3. DSH retries that at
3-second intervals for up to 3 minutes; the next attempt succeeds as soon as
the worker writes the verified token. Browser login never runs on a request
thread, and concurrent requests share the same worker.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from concurrent.futures import Future
import http.client
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from proxy_transport_stability import CHAT, SCRIPTS, client, load_script, serving

WATCHDOG = Path(__file__).resolve().parents[1] / "scripts" / "um-renew.py"


class Reply(io.BytesIO):
    def __init__(self, status, body):
        super().__init__(body)
        self.status = status

    def getheader(self, name, default=None):
        return "application/json" if name.lower() == "content-type" else default


def wait_for(predicate, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return predicate()


class RecoveryTests(unittest.TestCase):
    def set_renewal_paths(self, setup, folder, stack):
        stack.enter_context(patch.object(setup, "TOKEN_FILE", Path(folder) / "upstream-token"))
        stack.enter_context(patch.object(setup, "RENEW_LOCK_FILE", Path(folder) / "renew-watchdog.lock"))
        stack.enter_context(patch.object(setup, "TAKEOVER_FILE", Path(folder) / "renew-watchdog.takeover"))
        stack.enter_context(patch.object(setup, "RENEW_SUCCESS_FILE", Path(folder) / "renew-watchdog.last-success"))
        stack.enter_context(patch.object(setup, "LOGIN_REQUIRED_FILE", Path(folder) / "renew-watchdog.login-required"))
        stack.enter_context(patch.object(setup, "ensure_private_dir"))
        setup.TOKEN_FILE.write_text("old", encoding="utf-8")

    def test_rejected_request_returns_fast_503_then_recovers_with_shared_worker(self):
        for script in SCRIPTS:
            with self.subTest(script=script), tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
                setup = load_script(script)
                self.set_renewal_paths(setup, folder, stack)
                capture_started = threading.Event()
                release_capture = threading.Event()
                upstream_tokens = []

                def capture(**_):
                    capture_started.set()
                    release_capture.wait(5)
                    return "new"

                renew = stack.enter_context(patch.object(setup, "silent_token_capture", side_effect=capture))
                stack.enter_context(patch.object(setup, "probe_um_token", side_effect=lambda token: token == "new"))
                prompt = stack.enter_context(patch.object(setup, "mark_login_required"))
                stack.enter_context(patch.object(setup, "auto_login", side_effect=AssertionError("silent capture should win")))

                class Proxy(setup.ProxyHandler):
                    def local_authorized(self):
                        return True

                    def upstream(self, method, path, body=None):
                        self._upstream_token = setup.current_token()
                        upstream_tokens.append(self._upstream_token)
                        if self._upstream_token == "old":
                            response = Reply(401, b'{"error":"expired"}')
                        else:
                            response = Reply(200, b'{"ok":true}')
                        return response, response

                def chat(port):
                    started = time.monotonic()
                    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                    try:
                        connection.request("POST", "/v1/chat/completions", body=CHAT)
                        response = connection.getresponse()
                        return response.status, response.getheader("Retry-After"), json.loads(response.read()), time.monotonic() - started
                    finally:
                        connection.close()

                with serving(Proxy) as port, ThreadPoolExecutor(max_workers=4) as pool:
                    try:
                        first = pool.submit(chat, port)
                        self.assertTrue(capture_started.wait(3), "the background worker should start")
                        # The first request already got its fast 503; further retries
                        # short-circuit on the pending marker without hitting UM again.
                        repeated = [pool.submit(chat, port) for _ in range(3)]
                        first_result = first.result(timeout=3)
                        repeated_results = [job.result(timeout=3) for job in repeated]
                        self.assertEqual(first_result[0], 503)
                        self.assertEqual(first_result[1], "3")
                        self.assertEqual(first_result[2]["error"]["type"], "um_session_renewing")
                        self.assertLess(first_result[3], 1.0)
                        for status, retry_after, body, elapsed in repeated_results:
                            self.assertEqual((status, retry_after), (503, "3"))
                            self.assertEqual(body["error"]["type"], "um_session_renewing")
                            self.assertLess(elapsed, 1.0)
                        self.assertEqual(upstream_tokens.count("old"), 1)
                    finally:
                        release_capture.set()
                    self.assertTrue(wait_for(lambda: setup.current_token() == "new" and not setup.renewal_pending_for()))
                    status, retry_after, body, _ = chat(port)
                    self.assertEqual((status, retry_after), (200, None))
                    self.assertEqual(body, {"ok": True})
                self.assertEqual(upstream_tokens.count("new"), 1)
                self.assertEqual(setup.current_token(), "new")
                self.assertTrue(setup.RENEW_SUCCESS_FILE.is_file())
                renew.assert_called_once()
                prompt.assert_not_called()

    def test_scheduled_watchdog_lock_serializes_login_across_processes(self):
        helper = (
            "import pathlib, runpy, sys; "
            "watchdog = runpy.run_path(sys.argv[1]); "
            "assert watchdog['acquire_lock'](0); "
            "print('locked', flush=True); "
            "sys.stdin.read(1); "
            "pathlib.Path(sys.argv[2]).write_text('new', encoding='utf-8'); "
            "watchdog['release_lock']()"
        )
        for script in SCRIPTS:
            with self.subTest(script=script), tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
                setup = load_script(script)
                self.set_renewal_paths(setup, folder, stack)
                renew = stack.enter_context(patch.object(setup, "silent_token_capture"))
                stack.enter_context(patch.object(setup, "probe_um_token", side_effect=lambda token: token == "new"))
                with subprocess.Popen(
                    [sys.executable, "-B", "-c", helper, str(WATCHDOG), str(setup.TOKEN_FILE)],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                    env={**os.environ, "UM_OPENCODE_HOME": folder},
                ) as owner:
                    try:
                        self.assertEqual(owner.stdout.readline().strip(), "locked")
                        self.assertIsNone(setup.try_renewal_lock())
                        with ThreadPoolExecutor(max_workers=1) as pool:
                            result = pool.submit(setup.renew_token_once, rejected_token="old")
                            # Give the worker a moment to start waiting on the lock.
                            time.sleep(0.2)
                            owner.stdin.write("x")
                            owner.stdin.flush()
                            self.assertTrue(result.result(timeout=5))
                        self.assertEqual(owner.wait(timeout=5), 0)
                    finally:
                        if owner.poll() is None:
                            owner.kill()
                renew.assert_not_called()

    def test_missing_token_starts_renewal_and_next_models_request_succeeds(self):
        for script in SCRIPTS:
            with self.subTest(script=script), tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
                setup = load_script(script)
                self.set_renewal_paths(setup, folder, stack)
                setup.TOKEN_FILE.write_text("", encoding="utf-8")
                started = threading.Event()
                release = threading.Event()

                def capture(**_):
                    started.set()
                    release.wait(5)
                    return "new"

                stack.enter_context(patch.object(setup, "silent_token_capture", side_effect=capture))
                stack.enter_context(patch.object(setup, "probe_um_token", side_effect=lambda token: token == "new"))

                class Proxy(setup.ProxyHandler):
                    def local_authorized(self):
                        return True

                    def upstream_with_retry(self, *_):
                        if not setup.current_token():
                            raise setup.MissingUMToken()
                        response = Reply(200, b'{"data":[{"id":"fixture"}]}')
                        return response, response

                    def upstream(self, *_):
                        response = Reply(200, b'{"data":[{"id":"fixture"}]}')
                        return response, response

                try:
                    with serving(Proxy) as port, client(port) as connection:
                        connection.request("GET", "/v1/models")
                        response = connection.getresponse()
                        self.assertEqual(response.status, 503)
                        self.assertEqual(response.getheader("Retry-After"), "3")
                        response.read()
                        self.assertTrue(started.wait(3))
                finally:
                    release.set()
                self.assertTrue(wait_for(lambda: setup.current_token() == "new" and not setup.renewal_pending_for()))
                with serving(Proxy) as port, client(port) as connection:
                    connection.request("GET", "/v1/models")
                    response = connection.getresponse()
                    self.assertEqual(response.status, 200)
                    self.assertTrue(json.loads(response.read())["data"])

    def test_unverified_replacement_does_not_overwrite_the_token(self):
        for script in SCRIPTS:
            with self.subTest(script=script), tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
                setup = load_script(script)
                self.set_renewal_paths(setup, folder, stack)
                stack.enter_context(patch.object(setup, "CAMPAIGN_BUDGET_SECONDS", 0.4))
                stack.enter_context(patch.object(setup, "RECOVERY_RETRY_DELAYS", (0.05,)))
                stack.enter_context(patch.object(setup, "silent_token_capture", return_value="unverified"))
                stack.enter_context(patch.object(setup, "probe_um_token", return_value=None))
                stack.enter_context(patch.object(setup, "auto_login", return_value=None))
                self.assertIsNone(setup.renew_token_once(rejected_token="old"))
                self.assertEqual(setup.current_token(), "old")
                self.assertFalse(setup.RENEW_SUCCESS_FILE.exists())
                self.assertFalse(setup.LOGIN_REQUIRED_FILE.exists())

    def test_visible_login_takeover_makes_the_campaign_yield_the_lock(self):
        for script in SCRIPTS:
            with self.subTest(script=script), tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
                setup = load_script(script)
                self.set_renewal_paths(setup, folder, stack)
                setup.TAKEOVER_FILE.write_text("1\n", encoding="utf-8")
                probe = stack.enter_context(patch.object(setup, "probe_um_token", return_value=False))
                silent = stack.enter_context(patch.object(setup, "silent_token_capture"))
                login = stack.enter_context(patch.object(setup, "auto_login"))
                self.assertIsNone(setup.renew_token_once(rejected_token="old"))
                state = setup.read_shared_state()
                self.assertEqual(state["phase"], "login_required")
                self.assertEqual(state["owner"], "manual")
                self.assertEqual(state["lastError"], "manual_takeover")
                self.assertGreater(state["nextAttemptAt"], time.time())
                probe.assert_not_called()
                silent.assert_not_called()
                login.assert_not_called()
                self.assertEqual(setup.current_token(), "old")

    def test_background_sign_in_does_not_fall_back_to_a_visible_browser(self):
        for script in SCRIPTS:
            with self.subTest(script=script), ExitStack() as stack:
                setup = load_script(script)
                for name, value in {
                    "load_credentials": ("fixture", "fixture"),
                    "existing_debug_port": None,
                    "devtools_targets": [],
                }.items():
                    stack.enter_context(patch.object(setup, name, return_value=value))
                visible = stack.enter_context(patch.object(setup, "open_login_window", return_value=None))
                stack.enter_context(patch.object(setup.time, "sleep"))
                self.assertIsNone(setup.auto_login(allow_window=False))
                self.assertTrue(visible.call_args_list)
                for call in visible.call_args_list:
                    self.assertEqual(call.kwargs, {"background": True})

    def test_started_background_renewal_returns_503_with_three_second_retry(self):
        self.check_failed_request("started", 401, "um_session_renewing", 1, 0, retry_after="3")

    def test_pending_campaign_retry_also_returns_503(self):
        self.check_failed_request("pending", 401, "um_session_renewing", 1, 0, retry_after="3")

    def test_terminal_campaign_returns_401_and_marks_login_required(self):
        self.check_failed_request("terminal", 401, "um_session_expired", 1, 1)

    def test_dsh_owns_transient_chat_retries(self):
        for script in SCRIPTS:
            with self.subTest(script=script):
                setup = load_script(script)
                calls = []

                class Proxy(setup.ProxyHandler):
                    def local_authorized(self):
                        return True

                    def upstream_with_retry(self, *_):
                        calls.append("proxy retry")
                        raise RuntimeError("DSH owns retries")

                    def upstream(self, method, path, body=None):
                        calls.append("one request")
                        reply = Reply(503, b'{"error":"fixture unavailable"}')
                        return reply, reply

                with serving(Proxy) as port, client(port) as connection:
                    connection.request("POST", "/v1/chat/completions", body=CHAT, headers={"X-UM-Retry-Owner": "dsh"})
                    response = connection.getresponse()
                    self.assertEqual(response.status, 503)
                    response.read()
                self.assertEqual(calls, ["one request"])

    def test_403_with_accepted_session_preserves_access_denial(self):
        self.check_failed_request("never", 403, "fixture_denied", 1, 0)

    def test_403_is_an_access_denial_and_never_blocks_on_a_token_probe(self):
        self.check_failed_request("never", 403, "fixture_denied", 1, 0, probe=False)

    def test_request_joins_external_campaign_without_calling_upstream(self):
        for script in SCRIPTS:
            with self.subTest(script=script), tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
                setup = load_script(script)
                self.set_renewal_paths(setup, folder, stack)
                lock = setup.try_renewal_lock()
                self.assertIsNotNone(lock)
                upstream_calls = []
                try:
                    (Path(folder) / "renew-watchdog.state.json").write_text(json.dumps({
                        "phase": "renewing", "owner": "scheduled",
                        "rejectedHash": hashlib.sha256(b"old").hexdigest(),
                        "deadlineAt": time.time() + 60, "attempt": 2,
                        "lastAttemptAt": time.time(), "lastError": "",
                    }), encoding="utf-8")

                    class Proxy(setup.ProxyHandler):
                        def local_authorized(self):
                            return True

                        def upstream(self, *_):
                            upstream_calls.append("upstream")
                            raise AssertionError("an external campaign must short-circuit before upstream")

                    with serving(Proxy) as port, client(port) as connection:
                        connection.request("POST", "/v1/chat/completions", body=CHAT)
                        response = connection.getresponse()
                        self.assertEqual(response.status, 503)
                        self.assertEqual(response.getheader("Retry-After"), "3")
                        self.assertEqual(json.loads(response.read())["error"]["type"], "um_session_renewing")
                    self.assertEqual(upstream_calls, [])
                finally:
                    lock.close()

    def test_shared_terminal_cooldown_separates_foreground_and_background_retries(self):
        for script in SCRIPTS:
            with self.subTest(script=script), tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
                setup = load_script(script)
                self.set_renewal_paths(setup, folder, stack)
                now = time.time()
                (Path(folder) / "renew-watchdog.state.json").write_text(json.dumps({
                    "phase": "login_required", "owner": "scheduled",
                    "rejectedHash": hashlib.sha256(b"old").hexdigest(),
                    "lastFinishedAt": now - setup.REQUEST_TERMINAL_COOLDOWN - 1,
                    "nextAttemptAt": now + 900, "lastError": "duo_timeout",
                }), encoding="utf-8")
                self.assertFalse(setup._shared_terminal_blocks("old", setup.REQUEST_TERMINAL_COOLDOWN))
                self.assertTrue(setup._shared_terminal_blocks("old", setup.BACKGROUND_RENEW_COOLDOWN))
                self.assertFalse(setup._shared_terminal_blocks("different-token", setup.BACKGROUND_RENEW_COOLDOWN))
                status, future = setup.request_token_renewal("old", cooldown=setup.BACKGROUND_RENEW_COOLDOWN)
                self.assertEqual((status, future), ("terminal", None))

    def check_failed_request(self, renewal_status, first_status, error_type, sends, prompts,
                             retry_after=None, probe=True):
        for script in SCRIPTS:
            with self.subTest(script=script), ExitStack() as stack:
                setup = load_script(script)
                requests = []
                renewal = stack.enter_context(patch.object(
                    setup, "request_token_renewal",
                    return_value=(renewal_status, Future() if renewal_status == "started" else None),
                ))
                prompt = stack.enter_context(patch.object(setup, "mark_login_required"))
                stack.enter_context(patch.object(setup, "probe_um_token", return_value=probe))

                class Proxy(setup.ProxyHandler):
                    def local_authorized(self):
                        return True

                    def upstream(self, method, path, body=None):
                        self._upstream_token = "sample"
                        requests.append(path)
                        response = Reply(first_status, b'{"error":{"type":"fixture_denied"}}')
                        return response, response

                with serving(Proxy) as port, client(port) as connection:
                    connection.request("POST", "/v1/chat/completions", body=CHAT)
                    response = connection.getresponse()
                    self.assertEqual(response.status, expected_status_for(error_type))
                    self.assertEqual(response.getheader("Retry-After"), retry_after)
                    self.assertEqual(json.loads(response.read())["error"]["type"], error_type)
                self.assertEqual(len(requests), sends)
                self.assertEqual(prompt.call_count, prompts)
                if first_status == 401:
                    renewal.assert_called_once_with("sample", cooldown=setup.REQUEST_TERMINAL_COOLDOWN)
                else:
                    renewal.assert_not_called()


def expected_status_for(error_type):
    return 503 if error_type in {"um_session_renewing"} else (401 if error_type == "um_session_expired" else 403)
