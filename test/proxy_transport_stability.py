"""Exercise the proxy's HTTP transport without touching the UM account."""
import contextlib
import http.client
import importlib.util
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import threading
import unittest


def load_script(file):
    spec = importlib.util.spec_from_file_location("um_transport_fixture", file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SCRIPTS = [Path(__file__).resolve().parents[1] / "vendor" / "um_opencode_setup.py"]
if os.environ.get("UM_PROXY_TEST_SCRIPT"):
    SCRIPTS.append(Path(os.environ["UM_PROXY_TEST_SCRIPT"]))

FIRST = b'data: {"choices":[{"delta":{"content":"first"}}]}\n\n'
DONE = b"data: [DONE]\n\n"
CHAT = json.dumps({"model": "fixture", "messages": [], "stream": True}).encode()


@contextlib.contextmanager
def serving(handler):
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        try:
            yield server.server_port
        finally:
            server.shutdown()
            thread.join()


@contextlib.contextmanager
def client(port):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=1.5)
    try:
        yield connection
    finally:
        connection.close()


class QuietHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass


class TransportTests(unittest.TestCase):
    def test_small_sse_event_arrives_before_the_upstream_finishes(self):
        for script in SCRIPTS:
            with self.subTest(script=script):
                setup = load_script(script)
                release_tail = threading.Event()

                class Gateway(QuietHandler):
                    def do_POST(self):
                        self.rfile.read(int(self.headers["Content-Length"]))
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.send_header("Transfer-Encoding", "chunked")
                        self.end_headers()
                        self.wfile.write(f"{len(FIRST):x}\r\n".encode() + FIRST + b"\r\n")
                        if release_tail.wait(5):
                            try:
                                self.wfile.write(f"{len(DONE):x}\r\n".encode() + DONE + b"\r\n0\r\n\r\n")
                            except OSError:
                                pass

                with serving(Gateway) as gateway_port:
                    class Proxy(setup.ProxyHandler):
                        def local_authorized(self):
                            return True

                        def upstream(self, method, path, body=None):
                            connection = http.client.HTTPConnection("127.0.0.1", gateway_port, timeout=5)
                            connection.request(method, path, body=body)
                            return connection, connection.getresponse()

                    with serving(Proxy) as port, client(port) as connection:
                        try:
                            connection.request("POST", "/v1/chat/completions", body=CHAT)
                            response = connection.getresponse()
                            self.assertEqual(response.status, 200)
                            self.assertEqual(response.readline(), FIRST.splitlines(keepends=True)[0])
                            self.assertFalse(release_tail.is_set())
                            release_tail.set()
                            self.assertEqual(response.read(), b"\n" + DONE)
                        finally:
                            release_tail.set()

    def test_reused_client_socket_gets_502_for_a_new_upstream_failure(self):
        for script in SCRIPTS:
            with self.subTest(script=script):
                setup = load_script(script)

                class Proxy(setup.ProxyHandler):
                    def local_authorized(self):
                        return True

                    def upstream_with_retry(self, *_):
                        raise ConnectionResetError("fixture upstream reset")

                with serving(Proxy) as port, client(port) as connection:
                    connection.request("GET", "/health")
                    response = connection.getresponse()
                    self.assertEqual(response.status, 200)
                    response.read()
                    socket_before = connection.sock
                    connection.request("POST", "/v1/chat/completions", body=CHAT)
                    self.assertIs(connection.sock, socket_before)
                    response = connection.getresponse()
                    self.assertEqual(response.status, 502)
                    self.assertIn("fixture upstream reset", json.loads(response.read())["error"]["message"])

    def test_broken_upstream_stream_cannot_append_a_second_http_response(self):
        for script in SCRIPTS:
            with self.subTest(script=script):
                setup = load_script(script)

                class BrokenStream:
                    status = 200

                    def getheader(self, name, default):
                        return "text/event-stream"

                    def read1(self, _):
                        if not hasattr(self, "sent"):
                            self.sent = True
                            return FIRST
                        raise http.client.IncompleteRead(b"")

                    read = read1

                    def close(self):
                        pass

                class Proxy(setup.ProxyHandler):
                    def local_authorized(self):
                        return True

                    def upstream_with_retry(self, *_):
                        stream = BrokenStream()
                        return stream, stream

                with serving(Proxy) as port, client(port) as connection:
                    connection.request("POST", "/v1/chat/completions", body=CHAT)
                    response = connection.getresponse()
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.read(), FIRST)

    def test_rejected_post_closes_connection_with_unread_body(self):
        for script in SCRIPTS:
            with self.subTest(script=script):
                setup = load_script(script)

                class Proxy(setup.ProxyHandler):
                    def local_authorized(self):
                        return False

                with serving(Proxy) as port, client(port) as connection:
                    connection.request("POST", "/v1/chat/completions", body=CHAT)
                    response = connection.getresponse()
                    self.assertEqual(response.status, 401)
                    self.assertEqual(response.getheader("Connection"), "close")
                    response.read()

    def test_ambiguous_chat_transport_failure_does_not_replay_post(self):
        for script in SCRIPTS:
            with self.subTest(script=script):
                setup = load_script(script)
                upstream_calls = []

                class Proxy(setup.ProxyHandler):
                    def local_authorized(self):
                        return True

                    def upstream(self, method, path, body=None):
                        upstream_calls.append((method, path))
                        raise TimeoutError("fixture timed out after sending")

                with serving(Proxy) as port, client(port) as connection:
                    connection.request("POST", "/v1/chat/completions", body=CHAT)
                    response = connection.getresponse()
                    self.assertEqual(response.status, 502)
                    response.read()
                    self.assertEqual(upstream_calls, [("POST", "/api/chat/completions")])
