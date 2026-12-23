"""Offline regressions for the proxy's upstream retry; no network is touched.

upstream_with_retry is only for callers that do not own retries (model lookups
and non-DSH clients). DSH chat POSTs carry X-UM-Retry-Owner: dsh and skip this
loop, so retries are never multiplied by both layers.
"""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def load_vendor():
    spec = importlib.util.spec_from_file_location(
        "um_opencode_setup", ROOT / "vendor" / "um_opencode_setup.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


setup = load_vendor()


class FakeResponse:
    def __init__(self, status):
        self.status = status
        self.drained = False
        self.closed = False

    def read(self):
        self.drained = True
        return b"{}"

    def close(self):
        self.closed = True


class FakeConnection:
    def __init__(self):
        self.closed = False

    def close(self):
        self.closed = True


class FakeHandler:
    """Stands in for ProxyHandler: only the pieces upstream_with_retry touches."""

    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.calls = 0
        self.connections = []
        self.responses = []

    def log_message(self, *_):
        pass

    def upstream(self, method, path, body=None):
        self.calls += 1
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        connection, response = FakeConnection(), FakeResponse(outcome)
        self.connections.append(connection)
        self.responses.append(response)
        return connection, response


class UpstreamRetry(unittest.TestCase):
    def run_retry(self, outcomes, method="GET", attempts=None):
        handler = FakeHandler(outcomes)
        with patch.object(setup, "PROXY_STATS", {
            "requests": 0, "upstreamFailures": 0, "upstreamRetries": 0,
            "lastUpstreamError": None, "lastUpstreamErrorAt": None,
        }), patch.object(setup.time, "sleep") as sleep:
            result = setup.ProxyHandler.upstream_with_retry(
                handler, method, "/api/models", attempts=attempts
            )
        return handler, result, sleep

    def test_a_healthy_response_is_not_retried(self):
        handler, (connection, response), sleep = self.run_retry([200])
        self.assertEqual(response.status, 200)
        self.assertEqual(handler.calls, 1)
        sleep.assert_not_called()
        self.assertFalse(connection.closed)

    def test_retries_a_transient_503_with_bounded_backoff(self):
        handler, (connection, response), sleep = self.run_retry([503, 503, 503, 503])
        self.assertEqual(response.status, 503)
        self.assertEqual(handler.calls, 4)
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [1.0, 3.0, 6.0])
        for failed in (handler.connections[:3], handler.responses[:3]):
            for item in failed:
                self.assertTrue(item.closed)
        self.assertFalse(handler.responses[-1].closed)
        self.assertFalse(handler.responses[-1].drained)

    def test_a_503_can_recover(self):
        handler, (connection, response), sleep = self.run_retry([503, 200])
        self.assertEqual(response.status, 200)
        self.assertEqual(handler.calls, 2)
        self.assertTrue(handler.connections[0].closed)
        self.assertFalse(handler.connections[1].closed)
        self.assertEqual(sleep.call_count, 1)

    def test_502_and_504_are_retried_too(self):
        handler, (_, response), sleep = self.run_retry([502, 504, 200])
        self.assertEqual(response.status, 200)
        self.assertEqual(handler.calls, 3)
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [1.0, 3.0])

    def test_connection_errors_are_retried_then_raised(self):
        with self.assertRaises(OSError):
            self.run_retry([OSError("boom")] * 4)

    def test_a_connection_error_can_recover(self):
        handler, (_, response), sleep = self.run_retry([OSError("boom"), 200])
        self.assertEqual(response.status, 200)
        self.assertEqual(handler.calls, 2)

    def test_post_transport_error_after_dispatch_is_not_replayed(self):
        with self.assertRaises(OSError):
            self.run_retry([OSError("connection reset after send")], method="POST")

    def test_post_connect_error_before_dispatch_may_be_retried(self):
        handler, (_, response), sleep = self.run_retry(
            [setup.UpstreamConnectError("tls connect failed"), 200], method="POST"
        )
        self.assertEqual(response.status, 200)
        self.assertEqual(handler.calls, 2)

    def test_attempts_one_is_a_single_diagnostic_probe(self):
        handler, (_, response), sleep = self.run_retry([503, 200], attempts=1)
        self.assertEqual(response.status, 503)
        self.assertEqual(handler.calls, 1)
        sleep.assert_not_called()


if __name__ == "__main__":
    unittest.main()
