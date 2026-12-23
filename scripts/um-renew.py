#!/usr/bin/env python
"""Keep the UM GenAI login token alive without waiting for a failed request.

The on-demand proxy only exists while it is being used, so the token watchdog it
runs itself cannot be relied on: while the proxy is asleep nothing notices that
the JWT expired, and the first request afterwards comes back 401 (the proxy does
try to renew inline, but that needs a browser window and often loses the race).

This watcher is independent of the proxy. Task Scheduler runs it every few
minutes; it decides from two independent signals:

  * the JWT `exp` claim (local clock, optimistic), and
  * a real `GET /api/models` against the UM gateway with the stored token
    (authoritative: the gateway can reject a token whose `exp` is still hours
    away - a just-renewed token was rejected after about an hour of idling, see
    renew-watchdog.log 2026-10-25).

Renewal runs the auto-login script:

    python -B ~/.um-opencode/um_opencode_setup.py login --timeout 120

A login is only reported as successful when the fresh token is accepted by the
gateway. If a leftover Chrome window owns the private profile without exposing a
debug port (the failure mode that blocked every renewal on 2026-10-25), the stale
window is closed first so a new one can open.

The login browser is started on a hidden Win32 desktop first (see
scripts/um_hidden_window.py), so a renewal never puts a window on the user's
screen: the auto-login script attaches to that browser instead of opening one of
its own. When a human really has to finish the sign-in (a Duo push nobody
approved, a changed password), the background attempt times out and DSH shows
that login is required; the watchdog never pops a visible window on its own.
Run ``refresh`` manually if a visible login is needed.

Every decision and every outcome is appended to renew-watchdog.log. When the
token is still accepted the run costs one file read plus one small GET and exits
quietly.

Usage:
    python scripts/um-renew.py --status    # show token state, change nothing
    python scripts/um-renew.py --probe     # ask the gateway whether the token still works
    python scripts/um-renew.py --force     # run the login now
    python scripts/um-renew.py             # what Task Scheduler runs
"""
from __future__ import annotations

import argparse
import base64
import json
import math
import ctypes
import shlex
import os
import pathlib
import subprocess
import sys
import socket
import tempfile
import threading
import time
import urllib.error
import urllib.request

HOME = pathlib.Path(os.environ.get("UM_OPENCODE_HOME", pathlib.Path.home() / ".um-opencode"))
TOKEN_FILE = HOME / "upstream-token"
BROWSER_PROFILE = HOME / "browser-profile"
DEBUG_PORT_FILE = HOME / "browser-debug-port"
HIDDEN_PID_FILE = HOME / "hidden-window.pid"
LOG_FILE = HOME / "renew-watchdog.log"
LOCK_FILE = HOME / "renew-watchdog.lock"
TAKEOVER_FILE = HOME / "renew-watchdog.takeover"
BACKOFF_FILE = HOME / "renew-watchdog.last-fail"
# When the last renewal actually succeeded. The JWT cannot answer this: a fresh
# login for the same session hands back the same token, so `iat` never advances.
LAST_SUCCESS_FILE = HOME / "renew-watchdog.last-success"
LOGIN_REQUIRED_FILE = HOME / "renew-watchdog.login-required"

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from um_dsh_runtime import read_runtime
import um_recovery_state as recovery_state
import um_duo_trust
import um_setup_script

SETUP_SCRIPT = um_setup_script.resolve_setup_script(HOME)
try:  # the module ships next to this script; a missing copy only loses the hiding
    import um_hidden_window
except ImportError:  # pragma: no cover
    um_hidden_window = None
try:  # log hygiene is a convenience; a missing copy must not stop a renewal
    import um_logs
except ImportError:  # pragma: no cover
    um_logs = None
try:  # request counts are statistics; never let them break a renewal
    import um_usage
except ImportError:  # pragma: no cover
    um_usage = None

UPSTREAM_BASE = os.environ.get("UM_UPSTREAM_BASE", "https://chat.genai.um.edu.mo")
PROBE_PATH = "/api/models"
PROBE_TIMEOUT = 15.0

LEAD_SECONDS = 20 * 60  # renew this long before the JWT expires
# The gateway stops honouring a session token long before the JWT's exp says so:
# 2026-10-25 13:07 issued -> rejected from 14:08 (61 min), 2026-10-27 16:52 ->
# rejected by 17:52 (60 min), 2026-10-27 17:57 -> rejected by 18:27 (30 min),
# all with a ~9 hour exp claim. Refresh on age, not on exp, so a server-side
# cutoff never turns into a 401 the user has to notice. 25 minutes keeps the
# session fresh even for the shortest cutoff seen so far, and the gateway probe
# below still catches any shorter one. The age is counted from the last renewal
# that worked, never from the JWT's `iat`: signing in again for the same session
# returns the same token, so an `iat`-based rule stays true forever (that is what
# made the watchdog run a login, and pop a window, every five minutes).
MAX_TOKEN_AGE_SECONDS = 25 * 60
PROXY_PORT = int(os.environ.get("UM_PROXY_PORT", "8788"))
PROXY_HEALTH_TIMEOUT = 2.0
PROXY_START_TIMEOUT = 30.0
LOGIN_TIMEOUT_SECONDS = 120
FAIL_BACKOFF_SECONDS = 15 * 60  # do not retry a failed login more often than this
# A visible-login helper writes this marker while it asks for the lock.  If the
# helper died mid-flight, ignoring the stale marker must never block renewals.
TAKEOVER_STALE_SECONDS = 10 * 60


class LoginCancelled(Exception):
    """A visible-login helper asked for the lock while this sign-in was running."""


def log(message: str) -> None:
    stamp = time.strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{stamp}] {message}\n"
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as handle:
            handle.write(line)
    except OSError:
        pass


def tidy_logs() -> None:
    """Rotate the logs this toolchain owns and refresh the health snapshot.

    Runs at the top of every cycle, so the cleanup needs no schedule of its own
    and the settings page always has a snapshot younger than five minutes. A
    failure here must never cost a renewal: the token matters more than the log.
    """
    if um_logs is None:
        return
    try:
        um_logs.maintenance(proxy_log=HOME / "proxy.log")
    except Exception as exc:  # noqa: BLE001 - log hygiene is best effort
        log(f"log maintenance failed: {type(exc).__name__}: {exc}")


def python_executable() -> str:
    """python.exe rather than pythonw.exe: the setup script prints a lot, and
    print() into a windowless interpreter (sys.stdout is None) would raise."""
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


def token_claims() -> dict:
    token = read_token()
    parts = token.split(".")
    if len(parts) < 2:
        return {}
    payload = parts[1] + "=" * (-len(parts[1]) % 4)
    try:
        data = json.loads(base64.urlsafe_b64decode(payload.encode("ascii")).decode("utf-8"))
    except (ValueError, UnicodeError):
        return {}
    return data if isinstance(data, dict) else {}


def claim_time(name: str) -> float | None:
    value = token_claims().get(name)
    if type(value) not in (int, float):
        return None
    try:
        value = float(value)
        # Restrict to timestamps supported by Windows and meaningful for a JWT.
        return value if math.isfinite(value) and 0 <= value <= 253402300799 else None
    except (OverflowError, ValueError):
        return None


def token_expiry() -> float | None:
    return claim_time("exp")


def token_issued() -> float | None:
    return claim_time("iat")


def local_time(ts: float) -> str:
    try:
        return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts))
    except (ValueError, OSError, OverflowError):
        return "unrepresentable timestamp"


def describe(exp: float | None, now: float) -> str:
    if exp is None:
        return "no readable JWT in upstream-token"
    remaining = exp - now
    if remaining <= 0:
        return f"expired {local_time(exp)} ({int(-remaining // 60)} min ago)"
    return f"valid until {local_time(exp)} ({int(remaining // 60)} min left)"


def gateway_check(token: str, attempts: int = 2) -> tuple[str, str]:
    """Ask the UM gateway whether it still accepts this token.

    Returns (state, detail) where state is "ok", "rejected" or "error".
    "error" means the network or gateway is unavailable: that is not the token's
    fault, so the caller must not trigger a renewal for it. A transient timeout
    is retried once: on 2026-10-27 a single 15 s timeout at 17:52 was enough to
    skip the refresh that the expired session needed.
    """
    state, detail = ("error", "not attempted")
    for attempt in range(max(1, attempts)):
        if attempt:
            time.sleep(1.5)
        state, detail = _gateway_check_once(token)
        if state != "error":
            return state, detail
    return state, detail


def _gateway_check_once(token: str) -> tuple[str, str]:
    if not token:
        return "rejected", "no token stored"
    request = urllib.request.Request(f"{UPSTREAM_BASE}{PROBE_PATH}")
    request.add_header("Authorization", f"Bearer {token}")
    request.add_header("User-Agent", "UMOpenCodeProxy/1.2")
    try:
        with urllib.request.urlopen(request, timeout=PROBE_TIMEOUT) as response:
            if response.status != 200:
                return "error", f"HTTP {response.status}"
            raw = response.read(2 * 1024 * 1024 + 1)
            if len(raw) > 2 * 1024 * 1024:
                return "error", "gateway model catalog exceeds 2 MiB"
            payload = json.loads(raw.decode("utf-8"))
            items = payload.get("data") if isinstance(payload, dict) else payload
            if not isinstance(items, list):
                return "error", "gateway did not return a model catalog"
            return "ok", f"HTTP {response.status}"
    except urllib.error.HTTPError as exc:
        exc.close()
        if exc.code in (401, 403):
            return "rejected", f"HTTP {exc.code}"
        return "error", f"HTTP {exc.code}"
    except (urllib.error.URLError, OSError, ValueError, UnicodeError) as exc:
        return "error", f"{type(exc).__name__}: {exc}"


def last_renewal_time() -> float | None:
    """When the stored token was last refreshed by a renewal that worked.

    The JWT's `iat` is the wrong clock here: signing in again for the same
    session returns the same token, so `iat` never moves and an age rule keyed
    on it stays true forever (that is what made the watchdog re-login, and pop a
    window, every five minutes). The stored token's mtime is the fallback so a
    token captured before this file existed is still aged correctly.
    """
    for path in (LAST_SUCCESS_FILE, TOKEN_FILE):
        try:
            return path.stat().st_mtime
        except OSError:
            continue
    return None


def record_renewal(now: float) -> None:
    """Remember a successful renewal; flushes the age rule in one write."""
    if not write_atomic(LAST_SUCCESS_FILE, f"{now}\n"):
        log("could not record the renewal time")


def write_atomic(path: pathlib.Path, body: str) -> bool:
    temporary = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                         prefix=f"{path.name}-", delete=False) as handle:
            temporary = pathlib.Path(handle.name)
            handle.write(body)
        os.replace(temporary, path)
        return True
    except OSError:
        return False
    finally:
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass


def needs_renewal(exp: float | None, now: float, renewed_at: float | None = None) -> bool:
    """True when the token should be replaced before the next request needs it."""
    if exp is None or exp - now <= LEAD_SECONDS:
        return True
    # exp is optimistic: the gateway drops sessions well before that.
    return renewed_at is not None and now - renewed_at >= MAX_TOKEN_AGE_SECONDS


_lock_handle = None


def acquire_lock(now: float, *, quiet: bool = False) -> bool:
    """Use an OS lock: crashes release it, and age never evicts a live owner.

    The lock file deliberately persists; unlinking a locked file allows a second
    inode (and a second concurrent login) on POSIX.
    """
    global _lock_handle
    if _lock_handle is not None:
        return False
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
    except OSError as exc:
        if handle is not None:
            handle.close()
        if not quiet:
            log(f"renewal lock unavailable ({type(exc).__name__}); skipping login")
        return False


def release_lock() -> None:
    global _lock_handle
    if _lock_handle is not None:
        _lock_handle.close()
        _lock_handle = None


def in_backoff(now: float) -> float:
    """Seconds left of the failure backoff, 0 when a retry is allowed."""
    try:
        failed_at = float(BACKOFF_FILE.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return 0.0
    if not math.isfinite(failed_at) or failed_at > now:
        return 0.0
    return max(0.0, FAIL_BACKOFF_SECONDS - (now - failed_at))


def record_failure(now: float) -> None:
    if not write_atomic(BACKOFF_FILE, str(now)):
        log("could not persist renewal backoff")


def powershell(script: str, timeout: float = 30.0) -> str:
    try:
        completed = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command",
             "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); " + script],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=timeout,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return completed.stdout.strip()


def debug_port_alive() -> bool:
    try:
        port = int(DEBUG_PORT_FILE.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return False
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=2.0):
            return True
    except (urllib.error.URLError, OSError, ValueError):
        return False


def command_args(command: str) -> list[str]:
    if os.name != "nt":
        return [part.strip('"') for part in shlex.split(command, posix=False)]
    from ctypes import wintypes
    parse = ctypes.windll.shell32.CommandLineToArgvW
    parse.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_int)]
    parse.restype = ctypes.POINTER(wintypes.LPWSTR)
    count = ctypes.c_int()
    pointer = parse(command, ctypes.byref(count))
    if not pointer:
        return []
    try:
        return [pointer[index] for index in range(count.value)]
    finally:
        free = ctypes.windll.kernel32.LocalFree
        free.argtypes = [wintypes.HLOCAL]
        free.restype = wintypes.HLOCAL
        free(ctypes.cast(pointer, wintypes.HLOCAL))


def is_private_login_process(command: str) -> bool:
    args = command_args(command)
    profiles = []
    for index, arg in enumerate(args):
        if arg.startswith("--type=") or arg == "--type":
            return False  # only the browser root, never renderer/utility children
        if arg.startswith("--remote-debugging-port") or arg == "--remote-debugging-pipe":
            return False
        if arg == "--user-data-dir" and index + 1 < len(args):
            profiles.append(args[index + 1])
        elif arg.startswith("--user-data-dir="):
            profiles.append(arg.split("=", 1)[1])
    expected = os.path.normcase(os.path.abspath(BROWSER_PROFILE))
    return len(profiles) == 1 and os.path.normcase(os.path.abspath(profiles[0])) == expected


def close_stale_login_window() -> None:
    """Only close Chrome roots using this exact private profile, without debug."""
    script = (
        "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | "
        "Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"
    )
    try:
        data = json.loads(powershell(script) or "[]")
        rows = data if isinstance(data, list) else [data]
    except (ValueError, TypeError):
        return
    pids = [row.get("ProcessId") for row in rows if isinstance(row, dict)
            and isinstance(row.get("CommandLine"), str)
            and is_private_login_process(row["CommandLine"])]
    pids = [pid for pid in pids if type(pid) is int and pid > 0]
    if not pids:
        return
    log(f"closing stale Chrome holding the private profile: pid {', '.join(map(str, pids))}")
    for pid in pids:
        try:
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True,
                text=True, timeout=20, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except (OSError, subprocess.SubprocessError):
            pass
    time.sleep(2.0)
    # The next login replaces its debug-port file; leave it alone on kill failure.


def login_process(command: list[str], timeout: int, *, cancel=None):
    """Bound parent memory and reap the login process on timeout.

    ``cancel`` (optional callable) is polled by a small watcher thread.  When it
    returns true — a visible-login helper wrote the takeover marker — the child
    is killed promptly so the OS lock can be handed over instead of waiting out
    the whole login timeout.
    """
    with tempfile.TemporaryFile() as output:
        process = subprocess.Popen(
            command, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        stop = None
        watcher = None
        if cancel is not None:
            stop = threading.Event()

            def watch():
                while not stop.is_set():
                    if process.poll() is not None:
                        return
                    try:
                        requested = bool(cancel())
                    except Exception:  # noqa: BLE001 - cancellation is best effort
                        requested = False
                    if requested:
                        try:
                            process.kill()
                        except OSError:
                            pass
                        return
                    stop.wait(0.25)

            watcher = threading.Thread(target=watch, daemon=True, name="um-login-cancel-watch")
            watcher.start()
        try:
            returncode = process.wait(timeout=timeout + 90)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
            raise
        finally:
            if stop is not None:
                stop.set()
            if watcher is not None:
                watcher.join(timeout=1.0)
        if cancel is not None and returncode != 0:
            try:
                cancelled = bool(cancel())
            except Exception:  # noqa: BLE001
                cancelled = False
            if cancelled:
                raise LoginCancelled("visible login requested the login lock")
        output.seek(0, os.SEEK_END)
        output.seek(max(0, output.tell() - 16384))
        return subprocess.CompletedProcess(command, returncode, stdout=output.read())


def hidden_login_enabled() -> bool:
    return os.environ.get("UM_HIDDEN_LOGIN", "1").strip().lower() not in ("0", "false", "no", "off")


def takeover_requested() -> bool:
    try:
        if not TAKEOVER_FILE.is_file():
            return False
        return time.time() - TAKEOVER_FILE.stat().st_mtime < TAKEOVER_STALE_SECONDS
    except OSError:
        return False


def hidden_login_report() -> dict:
    """Put a browser with a debug port on the hidden desktop.

    The auto-login script reuses whatever browser already exposes a debug port
    (open_login_window() returns None as soon as existing_debug_port() answers,
    and auto_login() attaches to that browser instead of launching one), so this
    keeps Chromium off the user's screen. The login command can also run headless.
    """
    if not hidden_login_enabled():
        log("private desktop disabled (UM_HIDDEN_LOGIN); using headless sign-in")
        return {"ok": False, "disabled": True}
    if um_hidden_window is None:
        log("hidden login unavailable: scripts/um_hidden_window.py is missing")
        return {"ok": False, "error": "um_hidden_window is missing"}
    try:
        report = um_hidden_window.ensure_hidden_chrome(
            profile=BROWSER_PROFILE,
            port_file=DEBUG_PORT_FILE,
            pid_file=HIDDEN_PID_FILE,
            echo=log,
        )
    except Exception as exc:  # a cosmetic step must never break a renewal
        log(f"hidden login window unavailable: {type(exc).__name__}: {exc}")
        return {"ok": False, "error": str(exc)}
    if report.get("ok"):
        state = "reused" if report.get("reused") else "started"
        log(f"login browser {state} on the hidden desktop (port {report.get('port')})")
    else:
        log(f"hidden desktop unavailable ({report.get('error')}); using headless sign-in")
    return report


def attempt_login(timeout: int) -> bool:
    """One auto-login run, confirmed by the gateway rather than by the script."""
    command = [python_executable(), "-B", str(SETUP_SCRIPT), "login", "--background", "--timeout", str(timeout)]
    log("token is due: running the auto-login script")
    try:
        completed = login_process(command, timeout, cancel=takeover_requested)
    except (OSError, subprocess.TimeoutExpired) as exc:
        log(f"auto-login could not run: {type(exc).__name__}: {exc}")
        return False
    output = completed.stdout.decode("utf-8", "replace").strip().splitlines()
    for line in output[-8:]:
        log(f"  login| {line}")
    if completed.returncode != 0:
        log(f"auto-login failed with exit code {completed.returncode}")
        return False

    # The login script only proves that a token was written; the gateway decides
    # whether it is usable. Verify that here, otherwise a renewal that produced a
    # token the gateway refuses (2026-10-25) looks like a success forever.
    state, detail = gateway_check(read_token())
    if state == "rejected":
        log(f"token rejected by the gateway right after login ({detail})")
        return False
    if state == "error":
        log(f"cannot confirm the fresh token yet: gateway unreachable ({detail})")
        return False
    return True


def run_login(timeout: int) -> bool:
    if takeover_requested():
        raise LoginCancelled("visible login requested the login lock")
    if not SETUP_SCRIPT.exists():
        log(f"cannot renew: {SETUP_SCRIPT} is missing")
        return False
    if not debug_port_alive():
        close_stale_login_window()
    hidden_login_report()
    if attempt_login(timeout):
        record_renewal(time.time())
        try:
            LOGIN_REQUIRED_FILE.unlink(missing_ok=True)
        except OSError:
            pass
        return True
    log("background sign-in did not finish")
    return False



def proxy_healthy(port: int = PROXY_PORT, timeout: float = PROXY_HEALTH_TIMEOUT) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=timeout) as response:
            if response.status != 200:
                return False
            raw = response.read(65537)
            if len(raw) > 65536:
                return False
            body = json.loads(raw.decode("utf-8", "replace") or "{}")
    except urllib.error.HTTPError as exc:
        exc.close()
        return False
    except (urllib.error.URLError, OSError, ValueError):
        return False
    return isinstance(body, dict) and body.get("service") == "um-opencode-proxy"


def ensure_proxy(port: int = PROXY_PORT) -> bool:
    """Start the local UM proxy when nothing answers on 8788.

    The DSH plugin now runs in always-on mode, but the host can be closed or
    restarting; without this the user's chat would 401/refuse until DSH happens
    to wake the proxy again.
    """
    if proxy_healthy(port):
        return True
    # A failed /health does not mean the port is free. Preserve its listener.
    # After the machine wakes from sleep the loopback stack can answer neither
    # a connection nor a refusal for a moment.  One such blip used to make the
    # scheduled watchdog "defer startup" and leave the proxy down until DSH was
    # restarted (2026-12-17 14:14 after a 7 h sleep).  Retry the probe a few
    # times before giving up, and keep the exception text in the log.
    transient = None
    for attempt in range(3):
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=1):
                log(f"port {port} is occupied but unhealthy; refusing to start a duplicate")
                return False
        except ConnectionRefusedError:
            transient = None
            break
        except OSError as exc:
            transient = exc
            if attempt < 2:
                time.sleep(0.4 * (attempt + 1))
    if transient is not None:
        log(
            f"cannot establish whether port {port} is free "
            f"({type(transient).__name__}: {transient}); deferring startup"
        )
        return False
    if not SETUP_SCRIPT.exists():
        log(f"proxy is down and {SETUP_SCRIPT} is missing; cannot start it")
        return False
    command = [
        python_executable(), "-B", str(SETUP_SCRIPT), "serve",
        "--port", str(port), "--ignore-console-events",
        "--log-file", str(HOME / "proxy.log"),
    ]
    try:
        process = subprocess.Popen(
            command,
            cwd=str(HOME),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=(
                getattr(subprocess, "CREATE_NO_WINDOW", 0)
                | getattr(subprocess, "DETACHED_PROCESS", 0)
            ),
        )
    except OSError as exc:
        log(f"proxy is down and could not be started: {type(exc).__name__}: {exc}")
        return False
    deadline = time.monotonic() + PROXY_START_TIMEOUT
    while time.monotonic() < deadline:
        if process.poll() is not None:
            log(f"proxy exited before becoming healthy (code {process.returncode})")
            return False
        if proxy_healthy(port, timeout=max(0.001, min(PROXY_HEALTH_TIMEOUT, deadline - time.monotonic()))):
            log(f"proxy was down; started it (pid {process.pid})")
            return True
        time.sleep(max(0, min(0.5, deadline - time.monotonic())))
    if process.poll() is None:
        try:
            process.kill()
            process.wait(timeout=5)
        except (OSError, subprocess.SubprocessError):
            log("failed to reap the proxy startup process")
    log(f"proxy was down; started pid {process.pid} but /health stayed silent for {int(PROXY_START_TIMEOUT)}s")
    return False


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--status", action="store_true", help="print the token state and exit")
    parser.add_argument("--probe", action="store_true", help="ask the gateway whether the token is accepted")
    parser.add_argument("--force", action="store_true", help="run the auto-login even if the token looks fine")
    parser.add_argument("--timeout", type=int, default=LOGIN_TIMEOUT_SECONDS, help="auto-login timeout in seconds")
    args = parser.parse_args()
    if args.timeout <= 0 or args.timeout > 600:
        parser.error("--timeout must be between 1 and 600 seconds")

    now = time.time()
    exp = token_expiry()
    issued = token_issued()
    state = describe(exp, now)

    if args.status:
        print(f"token file : {TOKEN_FILE}")
        print(f"token state: {state}")
        if issued:
            print(f"issued at  : {local_time(issued)} ({int((now - issued) // 60)} min ago, "
                  "not the renewal clock: a re-login hands back the same session token)")
        renewed_at = last_renewal_time()
        if renewed_at is not None:
            print(f"renewed at : {local_time(renewed_at)} ({int((now - renewed_at) // 60)} min ago)")
        shared = recovery_state.read_state(HOME)
        next_retry = local_time(shared["nextAttemptAt"]) if shared["nextAttemptAt"] > now else "-"
        print(f"campaign   : {shared['phase']} owner={shared['owner'] or '-'} "
              f"attempt={shared['attempt']} generation={shared['generation']} next={next_retry}")
        if shared["lastError"]:
            print(f"last error : {shared['lastError']}")
        print(f"renew when : expired, less than {LEAD_SECONDS // 60} min left, "
              f"{MAX_TOKEN_AGE_SECONDS // 60} min after the last renewal, or the gateway rejects it")
        print(f"login      : {'hidden desktop' if hidden_login_enabled() else 'headless browser'} "
              "(UM_HIDDEN_LOGIN)")
        print(f"log file   : {LOG_FILE}")
        if um_logs is not None:
            health = um_logs.renewal_health(now)
            age = health["lastSuccessAgeSeconds"]
            last = "never" if age is None else f"{age // 60} min ago"
            print(f"log health : {health['failures24h']} failure(s) in 24h, last success {last}")
        return 0

    if args.probe:
        probe_state, detail = gateway_check(read_token())
        print(f"token state: {state}")
        print(f"gateway    : {probe_state} ({detail})")
        return 0 if probe_state == "ok" else (2 if probe_state == "rejected" else 3)

    if not acquire_lock(time.time(), quiet=True):
        shared = recovery_state.read_state(HOME)
        if recovery_state.active_campaign(shared):
            remaining = max(0, int(shared.get("deadlineAt", 0) - time.time()))
            log(
                "recovery campaign already active "
                f"(owner {shared.get('owner') or 'unknown'}, attempt {shared.get('attempt', 0)}, "
                f"{remaining}s remaining); skipping this scheduled tick"
            )
            return 0
        log("another watchdog cycle is active or its lock is unavailable")
        return 1
    if takeover_requested():
        release_lock()
        log("a visible login was requested; yielding this scheduled tick")
        return 0
    try:
        return watchdog_cycle(args)
    finally:
        release_lock()


def record_log_usage() -> None:
    """Refresh the request counts the settings page reads.

    One pass over the access log (~1.6 MB) per cycle. Best effort: a statistics
    scan must never cost a renewal.
    """
    if um_usage is None:
        return
    try:
        um_usage.maintenance(proxy_log=HOME / "proxy.log")
    except Exception as exc:  # noqa: BLE001 - statistics are optional
        log(f"request-count scan failed: {type(exc).__name__}: {exc}")


def watchdog_cycle(args) -> int:
    tidy_logs()
    record_log_usage()
    runtime = read_runtime(HOME)
    if runtime.get("alwaysOn") is False:
        proxy_ok = True
    elif runtime:
        proxy_ok = ensure_proxy(runtime["port"])
    else:
        proxy_ok = ensure_proxy()
    now = time.time()
    exp = token_expiry()
    renewed_at = last_renewal_time()
    state = describe(exp, now)
    probe_state, probe_detail = gateway_check(read_token())
    if probe_state == "error" and not args.force:
        log(f"gateway unavailable ({probe_detail}); postponing automatic login")
        return 3
    if not (args.force or probe_state == "rejected" or needs_renewal(exp, now, renewed_at)):
        shared = recovery_state.read_state(HOME)
        if shared.get("phase") != "idle" or shared.get("rejectedHash"):
            recovery_state.mark_success(HOME, read_token())
        return 0 if proxy_ok else 2

    shared = recovery_state.read_state(HOME)
    shared_wait = 0.0
    if not args.force and shared.get("phase") == "login_required":
        if not shared.get("rejectedHash") or shared.get("rejectedHash") == recovery_state.token_hash(read_token()):
            shared_wait = recovery_state.seconds_until(shared.get("nextAttemptAt"), now)
    wait = 0.0 if args.force else max(in_backoff(now), shared_wait)
    if wait > 0:
        # int(wait // 60) printed "retrying in 0 min" for the last backoff cycle,
        # which reads like a retry that never came. Say seconds under a minute.
        delay = f"{int(wait // 60)} min" if wait >= 60 else f"{max(1, int(wait))}s"
        log(f"token is due ({state}) but the last attempt failed; retrying in {delay}")
        return 0 if proxy_ok else 2

    log(f"token is due: {state}; gateway {probe_state} ({probe_detail})")
    rejected_token = read_token()
    recovery_state.begin_campaign(
        HOME, owner="scheduled", rejected_token=rejected_token,
        deadline_seconds=max(1, args.timeout) + 60,
    )
    try:
        ok = run_login(args.timeout)
    except LoginCancelled:
        recovery_state.clear_active(HOME, error="manual_takeover")
        log("visible login took over; yielded the scheduled sign-in")
        return 0 if proxy_ok else 2
    if ok:
        fresh = token_expiry()
        log(f"auto-login finished: {describe(fresh, time.time())}")
        recovery_state.mark_success(HOME, read_token())
        try:
            um_duo_trust.record(HOME, BROWSER_PROFILE)
        except Exception:  # noqa: BLE001 - the reminder must not break a renewal
            pass
        try:
            LOGIN_REQUIRED_FILE.unlink(missing_ok=True)
        except OSError:
            pass
        try:
            BACKOFF_FILE.unlink()
        except OSError:
            pass
        return 0 if proxy_ok else 2
    current_state, current_detail = gateway_check(read_token(), attempts=1)
    if current_state == "error":
        recovery_state.clear_active(HOME, error="gateway_unavailable")
        log(f"gateway became unavailable during login ({current_detail}); deferring without a login backoff")
        return 3
    if current_state == "rejected":
        write_atomic(LOGIN_REQUIRED_FILE, f"{time.time()}\n")
    log("auto-login did not produce a usable token; backing off before the next attempt")
    failed_at = time.time()
    record_failure(failed_at)
    recovery_state.mark_failure(
        HOME, owner="scheduled", rejected_token=read_token(),
        error="sign_in_failed", next_delay=FAIL_BACKOFF_SECONDS,
    )
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
