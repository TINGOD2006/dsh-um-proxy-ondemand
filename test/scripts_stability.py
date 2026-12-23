"""Offline regressions; all credentials, browsers, network and taskkill are mocked."""
import argparse
import base64
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
from unittest.mock import patch, Mock

ROOT = Path(__file__).resolve().parents[1]


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), ROOT / "scripts" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


renew, health, models = load("um-renew"), load("um-health"), load("um-models-sync")
logs = load("um_logs")
usage = load("um-usage")


def jwt(payload):
    return "header." + base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=") + ".signature"


class Stability(unittest.TestCase):
    def setUp(self):
        self.proxy_patch = patch.object(renew, "ensure_proxy", return_value=True)
        self.proxy_patch.start()
        self.addCleanup(self.proxy_patch.stop)
        self.takeover_patch = patch.object(renew, "TAKEOVER_FILE", Path("C:/nope/takeover"))
        self.takeover_patch.start()
        self.addCleanup(self.takeover_patch.stop)
        # main() tests must never acquire the user's real lock or read credentials.
        self.lock_patch = patch.object(renew, "acquire_lock", return_value=True)
        self.unlock_patch = patch.object(renew, "release_lock")
        if self._testMethodName == "test_network_failure_is_reported_without_renewal":
            self.lock_patch.start(); self.unlock_patch.start()
            self.addCleanup(self.lock_patch.stop); self.addCleanup(self.unlock_patch.stop)

    def test_jwt_malformed_payloads_do_not_crash(self):
        for payload in [[], None, "oops", {"exp": True}, {"exp": float("inf")}, {"exp": float("nan")}]:
            self.assertIsNone(health.jwt_expiry(jwt(payload)))
            with patch.object(renew, "read_token", return_value=jwt(payload)):
                self.assertIsNone(renew.token_expiry())

    def test_lock_failure_prevents_login(self):
        with patch("builtins.open", side_effect=PermissionError), patch.object(renew, "log"):
            self.assertFalse(renew.acquire_lock(time.time()))

    def test_os_lock_excludes_other_process_and_releases(self):
        with tempfile.TemporaryDirectory(prefix="dsh-renew-lock-") as directory:
            lock = Path(directory) / "renew.lock"
            with patch.object(renew, "HOME", Path(directory)), patch.object(renew, "LOCK_FILE", lock):
                self.assertTrue(renew.acquire_lock(time.time()))
                code = (
                    "import runpy,pathlib,time; "
                    f"m=runpy.run_path({str(ROOT / 'scripts' / 'um-renew.py')!r}); "
                    "f=m['acquire_lock']; "
                    f"f.__globals__['LOCK_FILE']=pathlib.Path({str(lock)!r}); "
                    f"f.__globals__['HOME']=pathlib.Path({directory!r}); "
                    "f.__globals__['log']=lambda m:None; "
                    "print(f(time.time()))"
                )
                try:
                    child = subprocess.run([sys.executable, "-B", "-c", code], capture_output=True, text=True, timeout=10)
                    self.assertEqual(child.returncode, 0, child.stderr)
                    self.assertEqual(child.stdout.strip(), "False")
                finally:
                    renew.release_lock()
                self.assertTrue(renew.acquire_lock(time.time()))
                renew.release_lock()

    def test_private_profile_matching_is_exact(self):
        expected = str(renew.BROWSER_PROFILE)
        self.assertTrue(renew.is_private_login_process(f'chrome.exe --user-data-dir="{expected}"'))
        for command in [
            f'chrome.exe --user-data-dir="{expected}-other"',
            f'chrome.exe --user-data-dir="{expected}" --remote-debugging-port=1234',
            f'chrome.exe --user-data-dir="{expected}" --type=renderer',
            'chrome.exe --user-data-dir="C:\\unrelated\\browser-profile"',
        ]:
            self.assertFalse(renew.is_private_login_process(command), command)

    def test_chrome_cleanup_only_kills_exact_private_root(self):
        rows = [
            {"ProcessId": 101, "CommandLine": f'chrome.exe --user-data-dir="{renew.BROWSER_PROFILE}"'},
            {"ProcessId": 202, "CommandLine": 'chrome.exe --user-data-dir="C:\\other\\browser-profile"'},
        ]
        with patch.object(renew, "powershell", return_value=json.dumps(rows)), patch.object(renew.subprocess, "run") as run, patch.object(renew.time, "sleep"), patch.object(renew, "log"):
            renew.close_stale_login_window()
            self.assertEqual(run.call_count, 1)
            self.assertEqual(run.call_args.args[0], ["taskkill", "/PID", "101", "/T", "/F"])

    def test_unconfirmed_fresh_token_is_not_success(self):
        completed = subprocess.CompletedProcess([], 0, stdout=b"logged in")
        with patch.object(Path, "exists", return_value=True), patch.object(renew, "debug_port_alive", return_value=True), patch.object(renew, "hidden_login_report", return_value={"ok": False}), patch.object(renew, "login_process", return_value=completed), patch.object(renew, "read_token", return_value="fake"), patch.object(renew, "gateway_check", return_value=("error", "offline")), patch.object(renew, "log"):
            self.assertFalse(renew.run_login(1))

    def test_network_failure_is_reported_without_renewal(self):
        # The gateway is unreachable even though the token's JWT is locally valid.
        with patch.object(sys, "argv", ["um-renew.py"]), patch.object(renew, "token_expiry", return_value=time.time()+10000), patch.object(renew, "token_issued", return_value=None), patch.object(renew, "last_renewal_time", return_value=None), patch.object(renew, "read_token", return_value="fake"), patch.object(renew, "gateway_check", return_value=("error", "offline")), patch.object(renew, "run_login") as login, patch.object(renew, "log"):
            self.assertEqual(renew.main(), 3)
            login.assert_not_called()

    def test_gateway_probe_requires_a_real_model_catalog(self):
        for raw, expected in [(b'<html>login</html>', 'error'), (b'{"data":[]}', 'ok'), (b'{}', 'error')]:
            response = io.BytesIO(raw)
            response.status = 200
            with patch.object(renew.urllib.request, "urlopen", return_value=response):
                self.assertEqual(renew.gateway_check("fake", attempts=1)[0], expected)

    def test_health_http_503_is_failure_not_sleep(self):
        checks = health.Checks()
        error = urllib.error.HTTPError("http://127.0.0.1:1", 503, "busy", {}, None)
        with patch.object(health.urllib.request, "urlopen", side_effect=error):
            health.check_proxy(checks, "http://127.0.0.1:1/v1")
        self.assertEqual(checks.worst(), health.FAIL)

    def test_bad_health_response_becomes_failed_row(self):
        for payload in [b"broken", b"[]", b'{"proxy": []}', b'{"proxy":{"uptimeSeconds":"bad"}}']:
            checks = health.Checks()
            response = io.BytesIO(payload)
            response.status = 200
            with patch.object(health.urllib.request, "urlopen", return_value=response), patch.object(health, "read_text", return_value="fake"):
                callback = health.check_proxy if payload in [b"broken", b"[]"] else health.check_diagnostics
                args = ("http://127.0.0.1:1/v1",) if callback == health.check_proxy else ("http://127.0.0.1:1/v1", Path("fake"))
                health.run_check(checks, "response", callback, *args)
            self.assertEqual(checks.worst(), health.FAIL)

    def test_disabled_and_empty_tasks_are_warnings(self):
        for output in ['"task","2026/10/27, 01:00","Disabled"\n', '']:
            checks = health.Checks()
            with patch.object(health.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout=output)):
                health.check_tasks(checks)
            self.assertEqual(checks.worst(), health.WARN)

    def test_fresh_log_snapshot_is_ok(self):
        with tempfile.TemporaryDirectory(prefix="dsh-log-health-") as directory:
            install = Path(directory)
            (install / "log-health.json").write_text(
                json.dumps(
                    {
                        "checkedAt": int(time.time()) - 60,
                        "staleAfterSeconds": 900,
                        "files": [{"name": "renew-watchdog.log"}],
                        "renewal": {"failures24h": 0},
                        "problems": [],
                    }
                ),
                encoding="utf-8",
            )
            checks = health.Checks()
            health.check_logs(checks, install)
            self.assertEqual(checks.worst(), health.OK)
            self.assertIn("1 files", checks.rows[0]["detail"])

    def test_a_frozen_snapshot_is_a_warning(self):
        # 看門狗停擺時檔案仍寫著「沒有問題」，只有年齡看得出來。
        with tempfile.TemporaryDirectory(prefix="dsh-log-health-") as directory:
            install = Path(directory)
            (install / "log-health.json").write_text(
                json.dumps({"checkedAt": int(time.time()) - 3600, "staleAfterSeconds": 900, "problems": []}),
                encoding="utf-8",
            )
            checks = health.Checks()
            health.check_logs(checks, install)
            self.assertEqual(checks.worst(), health.WARN)
            self.assertIn("may have stopped", checks.rows[0]["detail"])

    def test_missing_or_broken_snapshot_is_a_warning(self):
        with tempfile.TemporaryDirectory(prefix="dsh-log-health-") as directory:
            install = Path(directory)
            checks = health.Checks()
            health.check_logs(checks, install)
            self.assertEqual(checks.worst(), health.WARN)
            (install / "log-health.json").write_text("{not json", encoding="utf-8")
            checks = health.Checks()
            health.check_logs(checks, install)
            self.assertEqual(checks.worst(), health.WARN)

    def test_reported_problems_surface_in_the_health_row(self):
        with tempfile.TemporaryDirectory(prefix="dsh-log-health-") as directory:
            install = Path(directory)
            (install / "log-health.json").write_text(
                json.dumps(
                    {
                        "checkedAt": int(time.time()),
                        "staleAfterSeconds": 900,
                        "problems": [{"code": "rotation-failed", "detail": "renew-watchdog.log: PermissionError"}],
                    }
                ),
                encoding="utf-8",
            )
            checks = health.Checks()
            health.check_logs(checks, install)
            self.assertEqual(checks.worst(), health.WARN)
            self.assertIn("PermissionError", checks.rows[0]["detail"])

    def test_sync_rolls_back_first_file_when_second_write_fails(self):
        with tempfile.TemporaryDirectory(prefix="dsh-model-sync-") as directory:
            files = [Path(directory) / name for name in ("first.json", "second.json")]
            for file in files:
                file.write_text("old", encoding="utf-8")
            original_write = models.write_text
            def failing(file, text):
                if file == files[1] and text == "new":
                    raise PermissionError("simulated second write failure")
                original_write(file, text)
            with patch.object(models, "write_text", side_effect=failing), patch.object(models, "log"):
                with self.assertRaises(models.SyncError):
                    models.apply_plans([(file, "old", [], "new") for file in files], None)
            self.assertEqual([file.read_text() for file in files], ["old", "old"])
            self.assertEqual(len(list(Path(directory).glob("*.bak-models-*"))), 2)

    def test_sync_detects_external_edits_before_writing(self):
        with tempfile.TemporaryDirectory(prefix="dsh-model-change-") as directory:
            file = Path(directory) / "config.json"
            file.write_text("user edit", encoding="utf-8")
            with self.assertRaises(models.SyncError):
                models.apply_plans([(file, "old", [], "new")], None)
            self.assertEqual(file.read_text(), "user edit")

    def test_sync_lock_rejects_a_second_writer(self):
        with tempfile.TemporaryDirectory(prefix="dsh-model-lock-") as directory:
            file = Path(directory) / "config.json"
            with models.config_lock(file):
                with self.assertRaises(models.SyncError):
                    with models.config_lock(file):
                        self.fail("second writer acquired an already held lock")
            with models.config_lock(file):
                pass

    def test_sync_invalid_json_and_catalog_shapes_are_controlled_errors(self):
        for raw in [b"invalid", b'{"data":{}}', b'"bad"']:
            response = io.BytesIO(raw)
            with patch.object(models.urllib.request, "urlopen", return_value=response):
                with self.assertRaises(models.SyncError):
                    models.fetch_catalog("http://127.0.0.1:1/v1", "fake")

    def test_sync_rejects_duplicates_and_partial_invalid_catalogs(self):
        for payload in [[{"id": "same"}, {"id": "same"}], [{"id": "good"}, {"id": None}]]:
            with self.assertRaises(models.SyncError):
                models.validate_catalog(payload, "test")

    def test_gateway_can_revoke_registry_image_capability(self):
        registry = {"families": {"Example": {"attachment": True}}}
        info = {"info": {"meta": {"capabilities": {"vision": False, "file_upload": False, "file_context": False}}}}
        self.assertEqual(models.metadata_for("Example", registry, info, [])["input"], ["text"])
        self.assertEqual(models.metadata_for("Example", registry, {}, [])["input"], ["text", "image"])

    def test_file_upload_does_not_advertise_vision_and_known_model_wins(self):
        upload = {"info": {"meta": {"capabilities": {"file_upload": True}}}}
        advertised = {"info": {"meta": {"capabilities": {"vision": True}}}}
        self.assertEqual(models.metadata_for("Unknown", {}, upload, [])["input"], ["text"])
        registry = models.load_registry(models.REGISTRY)
        self.assertEqual(models.metadata_for("gpt-oss-120b", registry, advertised, [])["input"], ["text"])
        self.assertEqual(models.metadata_for("Qwen3.5-397B-A17B", registry, advertised, [])["input"], ["text", "image"])

    def test_check_mode_does_not_write_logs_locks_or_configs(self):
        with tempfile.TemporaryDirectory(prefix="dsh-check-") as directory:
            root = Path(directory)
            config = root / "opencode.json"
            original = '{"provider":{"um-genai":{"models":{}}}}'
            config.write_text(original, encoding="utf-8")
            registry = root / "registry.json"
            registry.write_text('{}', encoding="utf-8")
            key = root / "key"
            key.write_text("fake", encoding="utf-8")
            args = ["sync", "--check", "--target", "opencode", "--opencode", str(config), "--registry", str(registry), "--api-key-file", str(key), "--log", str(root / "sync.log")]
            with patch.object(sys, "argv", args), patch.object(models, "fetch_catalog", return_value=[{"id": "Example"}]), patch("sys.stdout", io.StringIO()):
                self.assertEqual(models.main(), 10)
            self.assertEqual(config.read_text(), original)
            self.assertEqual({file.name for file in root.iterdir()}, {"opencode.json", "registry.json", "key"})

    def test_catalog_json_has_no_extra_text_when_direct_fallback_is_used(self):
        with tempfile.TemporaryDirectory(prefix="dsh-catalog-") as directory:
            key = Path(directory) / "key"
            key.write_text("fixture", encoding="utf-8")
            args = ["sync", "--catalog-json", "--api-key-file", str(key)]
            with patch.object(sys, "argv", args), patch.object(models, "CATALOG_SOURCE", "gateway"), \
                 patch.object(models, "fetch_catalog", return_value=[{"id": "Example"}]), \
                 patch("sys.stdout", io.StringIO()) as output:
                self.assertEqual(models.main(), 0)
                self.assertEqual(json.loads(output.getvalue())[0]["id"], "Example")

    def test_auto_apply_success_exits_zero_for_task_scheduler(self):
        with tempfile.TemporaryDirectory(prefix="dsh-auto-") as directory:
            root = Path(directory)
            profile = root / "cordis.patch.yml"
            profile.write_text(
                '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n'
                '    providers:\n      um-genai:\n        displayName: UM\n        models: []\n',
                encoding="utf-8",
            )
            key = root / "key"
            key.write_text("fixture", encoding="utf-8")
            args = argparse.Namespace(
                auto=True, apply=False, check=False, catalog_json=False, target="dsh",
                profile=profile, opencode=root / "opencode.json", registry=models.REGISTRY,
                api_key_file=key, base_url="http://127.0.0.1:1/v1", log=root / "sync.log",
            )
            catalog = [{
                "id": "DeepSeek-V4.1-Flash-1017", "name": "DeepSeek V4.1 Flash",
                "max_model_len": 1048576,
                "info": {"meta": {"capabilities": {"vision": True}}},
            }]
            with patch.object(models, "read_runtime", return_value={}), \
                 patch.object(models, "fetch_catalog", return_value=catalog):
                self.assertEqual(models.run_sync(args), 0)
            self.assertIn("DeepSeek-V4.1-Flash-1017", profile.read_text(encoding="utf-8"))
            status = json.loads((root / "sync.status.json").read_text(encoding="utf-8"))
            self.assertEqual(status["state"], "updated")

    def test_dsh_models_list_accepts_an_inline_empty_array(self):
        # A YAML writer (the settings page's configEditor) emits `models: []` for an
        # empty list; the rebuilder must splice into that form too, otherwise a fresh
        # install can never fill the list in.
        entries = [
            {"id": "Example-1", "display": "Example", "contextWindow": 1000, "maxTokens": 100, "input": ["text"]}
        ]
        for source in [
            "  um-genai:\n    displayName: UM\n    models: []\n",
            "  um-genai:\n    displayName: UM\n    models:\n",
        ]:
            rebuilt, changes = models.rebuild_dsh_models(source.splitlines(keepends=True), entries)
            text = "".join(rebuilt)
            self.assertIn("    models:\n", text)
            self.assertIn("      - id: Example-1\n", text)
            self.assertNotIn("models: []", text)
            self.assertEqual(len(changes), 1)
            # the rebuilt text must round-trip through the same rebuilder
            again, _ = models.rebuild_dsh_models(rebuilt, entries)
            self.assertEqual("".join(again), text)

    def test_failed_atomic_replace_preserves_original_and_cleans_temporary_file(self):
        with tempfile.TemporaryDirectory(prefix="dsh-replace-") as directory:
            config = Path(directory) / "config.json"
            config.write_text("old", encoding="utf-8")
            with patch.object(models.os, "replace", side_effect=PermissionError):
                with self.assertRaises(PermissionError):
                    models.write_text(config, "new")
            self.assertEqual(config.read_text(), "old")
            self.assertEqual(list(Path(directory).iterdir()), [config])


if __name__ == "__main__":
    unittest.main()
