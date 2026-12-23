#!/usr/bin/env python
"""Open a visible UM login window for a human to approve Duo / fix credentials.

Launched detached by the settings page's "立即開啟登入視窗" action. It acquires
the same cross-process recovery lock as the proxy campaign and scheduled
watchdog, closes the hidden login browser so the new Chrome window is really
visible, then runs ``um_opencode_setup.py login --window``. On success it
updates the shared recovery state / token files. On failure it writes a
classified terminal state so the UI can show something more useful than a
generic error.
"""
from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
import time
import urllib.error
import urllib.request

HOME = pathlib.Path(os.environ.get("UM_OPENCODE_HOME", pathlib.Path.home() / ".um-opencode"))
TOKEN_FILE = HOME / "upstream-token"
LOCK_FILE = HOME / "renew-watchdog.lock"
TAKEOVER_FILE = HOME / "renew-watchdog.takeover"
LOG_FILE = HOME / "visible-login.log"
UI_STATE_FILE = HOME / "renew-watchdog.visible-login.json"
RENEW_SUCCESS_FILE = HOME / "renew-watchdog.last-success"
LOGIN_REQUIRED_FILE = HOME / "renew-watchdog.login-required"
BACKOFF_FILE = HOME / "renew-watchdog.last-fail"

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import um_recovery_state as recovery_state
import um_duo_trust
import um_setup_script

SETUP_SCRIPT = um_setup_script.resolve_setup_script(HOME)

try:
    import um_hidden_window
except ImportError:  # pragma: no cover
    um_hidden_window = None

UPSTREAM = os.environ.get("UM_UPSTREAM_BASE", "https://chat.genai.um.edu.mo").rstrip("/")
_lock_handle = None
# The background campaign checks this file and yields its OS lock.  30 s is
# longer than its worst-case check interval (auto_login polls every 0.8 s,
# retry sleeps are at most 10 s, silent capture runs at most 15 s); if an old
# script never notices, fail after this wait instead of hanging the request.
TAKEOVER_WAIT_SECONDS = 30.0


def log(message: str) -> None:
    line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}\n"
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as handle:
            handle.write(line)
    except OSError:
        pass


def python_executable() -> str:
    exe = pathlib.Path(sys.executable)
    if exe.name.lower() == "pythonw.exe":
        candidate = exe.with_name("python.exe")
        if candidate.exists():
            return str(candidate)
    return str(exe)


def read_token() -> str:
    try:
        return TOKEN_FILE.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeError):
        return ""


def acquire_lock() -> bool:
    global _lock_handle
    handle = None
    try:
        HOME.mkdir(parents=True, exist_ok=True)
        handle = open(LOCK_FILE, "a+b")
        if handle.seek(0, os.SEEK_END) == 0:
            handle.write(b"0")
            handle.flush()
        handle.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        _lock_handle = handle
        return True
    except OSError:
        if handle is not None:
            handle.close()
        return False


def release_lock() -> None:
    global _lock_handle
    if _lock_handle is not None:
        _lock_handle.close()
        _lock_handle = None


def request_takeover() -> None:
    """Ask the running background sign-in to stop and hand over the lock."""
    try:
        HOME.mkdir(parents=True, exist_ok=True)
        TAKEOVER_FILE.write_text(f"{time.time()}\n", encoding="utf-8")
    except OSError:
        pass


def clear_takeover() -> None:
    try:
        TAKEOVER_FILE.unlink(missing_ok=True)
    except OSError:
        pass


def write_ui_state(phase: str, *, error: str | None = None, requested_at: float | None = None) -> None:
    """Small status document the settings page polls (waiting/running/failed/succeeded)."""
    previous = {}
    try:
        parsed = json.loads(UI_STATE_FILE.read_text(encoding="utf-8"))
        if isinstance(parsed, dict):
            previous = parsed
    except (OSError, ValueError, UnicodeError):
        pass
    previous_requested = previous.get("requestedAt")
    if not isinstance(previous_requested, (int, float)) or isinstance(previous_requested, bool):
        previous_requested = None
    document = {
        "phase": phase,
        "error": error,
        "requestedAt": requested_at if requested_at is not None else previous_requested or time.time(),
        "updatedAt": time.time(),
    }
    temporary = UI_STATE_FILE.with_name(f".{UI_STATE_FILE.name}.{os.getpid()}.tmp")
    try:
        temporary.write_text(json.dumps(document, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(temporary, UI_STATE_FILE)
    except OSError:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass


def probe_token(token: str) -> bool | None:
    if not token:
        return False
    request = urllib.request.Request(f"{UPSTREAM}/api/models")
    request.add_header("Authorization", f"Bearer {token}")
    request.add_header("User-Agent", "UMOpenCodeProxy/1.2")
    try:
        with urllib.request.urlopen(request, timeout=12) as response:
            raw = response.read(2 * 1024 * 1024 + 1)
            if response.status != 200 or len(raw) > 2 * 1024 * 1024:
                return None
            payload = json.loads(raw.decode("utf-8"))
            items = payload.get("data") if isinstance(payload, dict) else payload
            if not isinstance(items, list):
                return None
            return True if items else None
    except urllib.error.HTTPError as exc:
        exc.close()
        return False if exc.code in (401, 403) else None
    except (urllib.error.URLError, OSError, ValueError, UnicodeError):
        return None


def stop_hidden_login_browser() -> None:
    if um_hidden_window is None:
        return
    try:
        report = um_hidden_window.stop_hidden_chrome(
            profile=HOME / "browser-profile",
            port_file=HOME / "browser-debug-port",
            pid_file=HOME / "hidden-window.pid",
        )
        stopped = report.get("stopped") or []
        if stopped:
            log(f"closed hidden login browser (pid {', '.join(map(str, stopped))})")
    except Exception as exc:  # noqa: BLE001 - closing the hidden browser is best effort
        log(f"could not close hidden login browser: {type(exc).__name__}: {exc}")


def classify_failure(output: str) -> str:
    text = output.lower()
    if "two-factor" in text or "duo" in text or "auto-login timed out" in text:
        return "duo_timeout"
    if "no stored credentials" in text or "credentials" in text and "could not be read" in text:
        return "no_credentials"
    if "rejected the stored credentials" in text or "kept rejecting" in text:
        return "bad_credentials"
    if "unreachable" in text or "cannot reach" in text or "timed out" in text:
        return "gateway_unavailable"
    return "sign_in_failed"


def main() -> int:
    global UPSTREAM
    timeout = 170
    if len(sys.argv) >= 2:
        try:
            timeout = max(30, min(300, int(sys.argv[1])))
        except ValueError:
            pass
    if not SETUP_SCRIPT.exists():
        write_ui_state("failed", error="setup_missing")
        log(f"cannot open visible login: {SETUP_SCRIPT} is missing")
        return 2
    requested_at = time.time()
    request_takeover()
    write_ui_state("waiting", requested_at=requested_at)
    acquire_deadline = time.monotonic() + TAKEOVER_WAIT_SECONDS
    announced_wait = False
    while not acquire_lock():
        if not announced_wait:
            announced_wait = True
            log(
                "background recovery is using the login lock; asking it to hand over "
                "to the visible login"
            )
        if time.monotonic() >= acquire_deadline:
            clear_takeover()
            write_ui_state("failed", error="lock_timeout", requested_at=requested_at)
            log("the background attempt did not release the login lock; not opening a second window")
            return 3
        time.sleep(0.25)
    write_ui_state("running", requested_at=requested_at)
    rejected_token = read_token()
    try:
        stop_hidden_login_browser()
        recovery_state.begin_campaign(
            HOME, owner="manual", rejected_token=rejected_token,
            deadline_seconds=timeout + 20,
        )
        command = [
            python_executable(), "-B", str(SETUP_SCRIPT),
            "login", "--window", "--timeout", str(timeout),
        ]
        log(f"opening visible UM login window (timeout {timeout}s)")
        try:
            start_offset = LOG_FILE.stat().st_size
        except OSError:
            start_offset = 0
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        with open(LOG_FILE, "a", encoding="utf-8") as handle:
            process = subprocess.Popen(
                command, stdin=subprocess.DEVNULL, stdout=handle, stderr=subprocess.STDOUT,
                cwd=str(HOME), creationflags=creationflags,
            )
            try:
                returncode = process.wait(timeout=timeout + 60)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
                returncode = 124
                log("visible login process exceeded its time limit and was terminated")
        if returncode != 0:
            try:
                with open(LOG_FILE, "r", encoding="utf-8", errors="replace") as handle:
                    handle.seek(max(0, start_offset))
                    tail = handle.read()
                    tail = tail[-8192:]
            except OSError:
                tail = ""
            error = classify_failure(tail) if returncode != 124 else "duo_timeout"
            recovery_state.mark_failure(
                HOME, owner="manual", rejected_token=rejected_token,
                error=error, next_delay=60,
            )
            write_ui_state("failed", error=error, requested_at=requested_at)
            try:
                LOGIN_REQUIRED_FILE.write_text(f"{time.time()}\n", encoding="utf-8")
            except OSError:
                pass
            log(f"visible login did not complete (exit {returncode}, {error})")
            return 1

        fresh = read_token()
        verdict = probe_token(fresh)
        if verdict is True:
            recovery_state.mark_success(HOME, fresh)
            write_ui_state("succeeded", requested_at=requested_at)
            try:
                um_duo_trust.record(HOME)
            except Exception:  # noqa: BLE001 - the reminder must not break a login
                pass
            try:
                RENEW_SUCCESS_FILE.write_text(f"{time.time()}\n", encoding="utf-8")
                LOGIN_REQUIRED_FILE.unlink(missing_ok=True)
                BACKOFF_FILE.unlink(missing_ok=True)
            except OSError:
                pass
            log("visible login succeeded and the token was verified")
            return 0
        error = "token_rejected" if verdict is False else "gateway_unavailable"
        recovery_state.mark_failure(
            HOME, owner="manual", rejected_token=rejected_token,
            error=error, next_delay=60,
        )
        write_ui_state("failed", error=error, requested_at=requested_at)
        log(f"visible login exited 0 but the token was not verified ({error})")
        return 1
    finally:
        clear_takeover()
        release_lock()


if __name__ == "__main__":
    raise SystemExit(main())
