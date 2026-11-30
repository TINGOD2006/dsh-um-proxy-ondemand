"""Request counting from proxy.log; every path is a temporary directory."""
import json
import tempfile
import time
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

from scripts_stability import usage


class UsageCase(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory(prefix="um-usage-")))
        self.proxy = self.root / "proxy.log"
        self.stack.enter_context(patch.object(usage, "HOME", self.root))
        self.stack.enter_context(patch.object(usage, "OUTPUT", self.root / "um-log-usage.json"))


class Parsing(UsageCase):
    def test_chat_line_is_parsed(self):
        parsed = usage.parse_line('[01/Dec/2026 03:26:58] 127.0.0.1 "POST /v1/chat/completions HTTP/1.1" 200 -')
        self.assertEqual(parsed, ("2026-12-01", "/v1/chat/completions", 200))

    def test_startup_banner_and_blank_lines_are_ignored(self):
        self.assertIsNone(usage.parse_line("UM OpenCode proxy listening on http://127.0.0.1:8788/v1"))
        self.assertIsNone(usage.parse_line(""))

    def test_unknown_month_is_ignored(self):
        self.assertIsNone(usage.parse_line('[01/Foo/2026 03:26:58] 127.0.0.1 "GET /v1/models HTTP/1.1" 200 -'))


class Collect(UsageCase):
    def write(self, name="proxy.log", body=""):
        (self.root / name).write_text(body, encoding="utf-8")

    def test_only_v1_paths_are_counted(self):
        # /health 是工具在問自己，不算用量。
        self.write(
            body="\n".join(
                [
                    '[01/Dec/2026 10:00:00] 127.0.0.1 "GET /health HTTP/1.1" 200 -',
                    '[01/Dec/2026 10:00:01] 127.0.0.1 "POST /v1/chat/completions HTTP/1.1" 200 -',
                    '[01/Dec/2026 10:00:02] 127.0.0.1 "GET /v1/models HTTP/1.1" 200 -',
                    '[01/Dec/2026 10:00:03] 127.0.0.1 "POST /v1/chat/completions HTTP/1.1" 502 -',
                ]
            )
            + "\n"
        )
        data = usage.collect(self.proxy)
        self.assertEqual(data["totals"], {"requests": 3, "chat": 2, "failed": 1})
        self.assertEqual(data["byDay"]["2026-12-01"]["chat"], 2)
        self.assertEqual(sorted(data["byDay"]), ["2026-12-01"])

    def test_rotated_backups_are_merged_by_day(self):
        self.write("proxy.log", '[02/Dec/2026 10:00:00] 127.0.0.1 "POST /v1/chat/completions HTTP/1.1" 200 -\n')
        self.write("proxy.log.1", '[01/Dec/2026 10:00:00] 127.0.0.1 "POST /v1/chat/completions HTTP/1.1" 200 -\n')
        self.write("proxy.log.2", '[30/Nov/2026 10:00:00] 127.0.0.1 "POST /v1/chat/completions HTTP/1.1" 200 -\n')
        data = usage.collect(self.proxy)
        self.assertEqual(list(data["byDay"]), ["2026-11-30", "2026-12-01", "2026-12-02"])
        self.assertEqual(data["totals"]["requests"], 3)
        self.assertEqual(data["since"], int(time.mktime(time.strptime("2026-11-30", "%Y-%m-%d"))))

    def test_missing_log_is_all_zeroes_not_an_error(self):
        data = usage.collect(self.proxy)
        self.assertEqual(data["totals"], {"requests": 0, "chat": 0, "failed": 0})
        self.assertEqual(data["byDay"], {})
        self.assertIsNone(data["since"])

    def test_maintenance_writes_the_snapshot(self):
        self.write("proxy.log", '[01/Dec/2026 10:00:00] 127.0.0.1 "POST /v1/chat/completions HTTP/1.1" 200 -\n')
        data = usage.maintenance(self.proxy)
        saved = json.loads((self.root / "um-log-usage.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["checkedAt"], data["checkedAt"])
        self.assertEqual(saved["totals"]["chat"], 1)

    def test_main_never_raises_on_a_broken_log(self):
        # 統計不能因為日誌壞掉就讓看門狗週期失敗。
        (self.root / "proxy.log").write_bytes(b"\xff\xfe\x00garbage\n")
        self.assertEqual(usage.main(["--proxy-log", str(self.proxy), "--json"]), 0)


if __name__ == "__main__":
    unittest.main()
