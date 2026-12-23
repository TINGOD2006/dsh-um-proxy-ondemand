"""Black-box recovery test against a real proxy subprocess and fake gateway.

The proxy runs in its own Python process with a real HTTP server and background
campaign thread. Only the browser parts are stubbed in the child process. A
local HTTP gateway plays UM: an expired token gets 401, a verified token gets
200. This covers the 401 -> fast 503 -> background sign-in -> 200 path that
in-process mocks cannot exercise end to end.
"""
from __future__ import annotations

import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
VENDOR = ROOT / "vendor" / "um_opencode_setup.py"
API_KEY = "local-blackbox-key"
OLD_TOKEN = "old-token"
NEW_TOKEN = "new-token"


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class FakeGateway(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    unauthorized_hits = 0
    authorized_hits = 0
    lock = threading.Lock()

    def log_message(self, *_):
        pass

    def _reply(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        if self.path.split("?", 1)[0] != "/api/models":
            self._reply(404, {"error": "not found"})
            return
        auth = self.headers.get("Authorization", "")
        if auth == f"Bearer {NEW_TOKEN}":
            with self.lock:
                type(self).authorized_hits += 1
            self._reply(200, {"data": [{"id": "fixture-model", "name": "Fixture"}]})
        else:
            with self.lock:
                type(self).unauthorized_hits += 1
            self._reply(401, {"error": "expired"})


class QuietGatewayServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):  # noqa: N802
        pass


def wait_http(url, timeout=8.0):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            connection = http.client.HTTPConnection("127.0.0.1", int(url.rsplit(":", 1)[1]), timeout=0.5)
            connection.request("GET", "/health")
            response = connection.getresponse()
            body = response.read()
            connection.close()
            if response.status == 200 and b"um-opencode-proxy" in body:
                return
        except OSError as exc:
            last = exc
        time.sleep(0.05)
    raise AssertionError(f"proxy did not become healthy: {last}")


def request_models(port, timeout=4.0):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        started = time.monotonic()
        connection.request("GET", "/v1/models", headers={"Authorization": f"Bearer {API_KEY}"})
        response = connection.getresponse()
        raw = response.read()
        return response.status, response.getheader("Retry-After"), raw, time.monotonic() - started
    finally:
        connection.close()


RUNNER = r'''
import importlib.util
import sys
import time

vendor, port, log_file = sys.argv[1], sys.argv[2], sys.argv[3]
spec = importlib.util.spec_from_file_location("um_blackbox_vendor", vendor)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

def fake_silent(**_kwargs):
    time.sleep(2.0)
    return "new-token"

def fake_auto(**_kwargs):
    return "new-token"

module.silent_token_capture = fake_silent
module.auto_login = fake_auto
sys.argv = [vendor, "serve", "--port", str(port), "--ignore-console-events", "--log-file", log_file]
module.main()
'''


class BlackBoxRecoveryTests(unittest.TestCase):
    def test_real_proxy_subprocess_recovers_after_one_fast_503(self):
        FakeGateway.unauthorized_hits = 0
        FakeGateway.authorized_hits = 0
        gateway_port = free_port()
        gateway = QuietGatewayServer(("127.0.0.1", gateway_port), FakeGateway)
        gateway_thread = threading.Thread(target=gateway.serve_forever, args=(0.01,), daemon=True)
        gateway_thread.start()
        try:
            with tempfile.TemporaryDirectory(prefix="dsh-blackbox-", ignore_cleanup_errors=True) as folder:
                home = Path(folder)
                (home / "upstream-token").write_text(OLD_TOKEN + "\n", encoding="utf-8")
                (home / "local-api-key").write_text(API_KEY + "\n", encoding="utf-8")
                runner = home / "run_proxy.py"
                runner.write_text(RUNNER, encoding="utf-8")
                service_log = home / "service.log"
                port = free_port()
                env = {
                    **os.environ,
                    "UM_OPENCODE_HOME": str(home),
                    "UM_UPSTREAM_BASE": f"http://127.0.0.1:{gateway_port}",
                    "UM_RECOVERY_WINDOW_SECONDS": "10",
                    "UM_RECOVERY_SILENT_SECONDS": "2",
                    "UM_RECOVERY_LOGIN_SECONDS": "2",
                }
                creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
                with open(service_log, "wb") as output:
                    process = subprocess.Popen(
                        [sys.executable, "-B", str(runner), str(VENDOR), str(port), str(home / "proxy.log")],
                        cwd=str(home), env=env, stdin=subprocess.DEVNULL,
                        stdout=output, stderr=subprocess.STDOUT, creationflags=creationflags,
                    )
                    try:
                        wait_http(f"http://127.0.0.1:{port}")
                        status, retry_after, raw, elapsed = request_models(port)
                        self.assertEqual(status, 503)
                        self.assertEqual(retry_after, "3")
                        self.assertEqual(json.loads(raw)["error"]["type"], "um_session_renewing")
                        self.assertLess(elapsed, 1.0, "the request thread must not wait for browser login")

                        state_path = home / "renew-watchdog.state.json"
                        deadline = time.monotonic() + 2.0
                        state = None
                        while time.monotonic() < deadline:
                            try:
                                state = json.loads(state_path.read_text(encoding="utf-8"))
                                if state.get("phase") == "renewing":
                                    break
                            except (OSError, ValueError):
                                pass
                            time.sleep(0.01)
                        self.assertIsNotNone(state)
                        self.assertEqual(state.get("phase"), "renewing")
                        self.assertEqual(state["phase"], "renewing")
                        self.assertEqual(state["owner"], "proxy")
                        self.assertEqual(state["generation"], 0)
                        self.assertNotIn(OLD_TOKEN, json.dumps(state))

                        # The campaign itself probes the current token once
                        # before attempting sign-in. Record the resulting count
                        # and require HTTP retries to add nothing to it.
                        time.sleep(0.2)
                        baseline_unauthorized = FakeGateway.unauthorized_hits
                        self.assertLessEqual(baseline_unauthorized, 2)

                        # While the background worker owns the token, retries
                        # must short-circuit with 503 and never hit UM again.
                        for _ in range(3):
                            status2, retry2, raw2, elapsed2 = request_models(port)
                            self.assertEqual((status2, retry2), (503, "3"))
                            self.assertEqual(json.loads(raw2)["error"]["type"], "um_session_renewing")
                            self.assertLess(elapsed2, 1.0)
                        self.assertEqual(FakeGateway.unauthorized_hits, baseline_unauthorized)

                        # Wait for the stubbed background sign-in to write and
                        # verify the token; subsequent model lookup succeeds.
                        deadline = time.monotonic() + 8.0
                        result = None
                        while time.monotonic() < deadline:
                            result = request_models(port)
                            if result[0] == 200:
                                break
                            time.sleep(0.1)
                        self.assertIsNotNone(result)
                        self.assertEqual(result[0], 200, f"last={result!r}")
                        self.assertIn("fixture-model", result[2].decode("utf-8"))
                        self.assertEqual((home / "upstream-token").read_text(encoding="utf-8").strip(), NEW_TOKEN)
                        self.assertEqual(FakeGateway.unauthorized_hits, baseline_unauthorized)
                        self.assertGreaterEqual(FakeGateway.authorized_hits, 1)
                        # The HTTP 200 only proves the token file was written; the
                        # worker records the matching "idle" state a moment later.
                        # Do not read the state in that tiny window and call the
                        # still-"renewing" phase a failure.
                        state_path = home / "renew-watchdog.state.json"
                        state_deadline = time.monotonic() + 2.0
                        recovered = {}
                        while time.monotonic() < state_deadline:
                            recovered = json.loads(state_path.read_text(encoding="utf-8"))
                            if recovered.get("phase") == "idle":
                                break
                            time.sleep(0.01)
                        self.assertEqual(recovered["phase"], "idle")
                        self.assertEqual(recovered["generation"], 1)
                        self.assertEqual(recovered["owner"], "")
                        self.assertEqual(recovered["rejectedHash"], "")
                    finally:
                        process.terminate()
                        try:
                            process.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait(timeout=5)
        finally:
            gateway.shutdown()
            gateway.server_close()
            gateway_thread.join(timeout=5)


if __name__ == "__main__":
    unittest.main()
