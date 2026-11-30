#!/usr/bin/env python
"""Count proxy requests per day from proxy.log.

The proxy's access log only carries method, path and status - no model and no
tokens - so this is the one number that can be backfilled. Token usage is
recorded by the plugin itself (the only place that sees the stream).

Writes ``um-log-usage.json`` next to the plugin's own ledger. Two files rather
than one: the host writes the token ledger, the watchdog writes this one, and
neither needs a cross-process lock.
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import time

HOME = pathlib.Path(os.environ.get("UM_OPENCODE_HOME", pathlib.Path.home() / ".um-opencode"))
OUTPUT = HOME / "um-log-usage.json"
BACKUPS = 3

MONTHS = {
    "Jan": 1, "Feb": 2, "Mar": 3, "Apr": 4, "May": 5, "Jun": 6,
    "Jul": 7, "Aug": 8, "Sep": 9, "Oct": 10, "Nov": 11, "Dec": 12,
}

# [01/Dec/2026 03:26:58] 127.0.0.1 "POST /v1/chat/completions HTTP/1.1" 200 -
LINE = re.compile(
    r'^\[(\d{2})/([A-Za-z]{3})/(\d{4}) \d{2}:\d{2}:\d{2}\]\s+\S+\s+'
    r'"([A-Z]+)\s+(\S+)\s+HTTP/[\d.]+"\s+(\d{3})'
)


def empty_day() -> dict:
    return {"requests": 0, "chat": 0, "failed": 0}


def parse_line(line: str) -> tuple[str, str, int] | None:
    """(day, path, status) for a request line; None for anything else."""
    match = LINE.match(line)
    if not match:
        return None
    day = int(match.group(1))
    month = MONTHS.get(match.group(2)[:3].title())
    year = int(match.group(3))
    if month is None:
        return None
    path = match.group(5)
    status = int(match.group(6))
    return f"{year:04d}-{month:02d}-{day:02d}", path, status


def scan_file(path: pathlib.Path, days: dict) -> int:
    """Merge one log file into `days`; returns how many /v1/ lines were counted."""
    counted = 0
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                parsed = parse_line(line.rstrip("\n"))
                if parsed is None:
                    continue
                day, request_path, status = parsed
                # Skip /health and /diagnostics: they are the tooling talking to
                # itself, not usage. Everything under /v1/ is a real call.
                if not request_path.startswith("/v1/"):
                    continue
                bucket = days.setdefault(day, empty_day())
                bucket["requests"] += 1
                if request_path.startswith("/v1/chat/completions"):
                    bucket["chat"] += 1
                if status >= 400:
                    bucket["failed"] += 1
                counted += 1
    except OSError:
        return 0
    return counted


def collect(proxy_log: pathlib.Path | None = None) -> dict:
    base = proxy_log or (HOME / "proxy.log")
    targets = [base] + [base.with_name(f"{base.name}.{index}") for index in range(1, BACKUPS + 1)]
    days: dict[str, dict] = {}
    files = []
    for target in targets:
        if not target.exists():
            continue
        counted = scan_file(target, days)
        files.append({"path": str(target), "counted": counted})
    totals = empty_day()
    for bucket in days.values():
        for key in totals:
            totals[key] += bucket[key]
    ordered = dict(sorted(days.items()))
    return {
        "checkedAt": int(time.time()),
        "since": _epoch_of(next(iter(ordered), "")),
        "source": "proxy.log",
        "files": files,
        "totals": totals,
        "byDay": ordered,
    }


def _epoch_of(day: str) -> int | None:
    if not day:
        return None
    try:
        return int(time.mktime(time.strptime(day, "%Y-%m-%d")))
    except (ValueError, OverflowError):
        return None


def write_atomic(path: pathlib.Path, text: str) -> bool:
    temporary = f"{path}.{os.getpid()}.tmp"
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(temporary, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.replace(temporary, path)
        return True
    except OSError:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        return False


def maintenance(proxy_log: pathlib.Path | None = None) -> dict:
    data = collect(proxy_log)
    write_atomic(OUTPUT, json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    return data


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--json", action="store_true", help="print the result as JSON")
    parser.add_argument("--proxy-log", default=None, help="override the proxy log path")
    parser.add_argument("--no-write", action="store_true", help="do not write um-log-usage.json")
    args = parser.parse_args(argv)
    target = pathlib.Path(args.proxy_log) if args.proxy_log else None
    data = collect(target) if args.no_write else maintenance(target)
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
    else:
        totals = data["totals"]
        print(
            f"{totals['requests']} request(s), {totals['chat']} chat, "
            f"{totals['failed']} failed, {len(data['byDay'])} day(s) from {data['source']}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
