"""Shared, credential-free state for UM session recovery.

The proxy (single-file ``um_opencode_setup.py``), the scheduled watchdog and
the visible-login helper all coordinate through this one JSON document next to
``renew-watchdog.lock``. It never contains a token: only a SHA-256 digest of the
rejected token plus timestamps / phases.

This module is intentionally dependency-free so it can be imported by every
script next to it. ``vendor/um_opencode_setup.py`` mirrors the same protocol
inline because it must remain a standalone file for installations that do not
ship the DSH plugin.
"""
from __future__ import annotations

import copy
import hashlib
import json
import math
import os
import pathlib
import tempfile
import time

STATE_FILE_NAME = "renew-watchdog.state.json"
VERSION = 1

DEFAULT_STATE = {
    "version": VERSION,
    "generation": 0,
    "phase": "idle",  # idle | renewing | login_required
    "owner": "",  # proxy | scheduled | manual | ""
    "rejectedHash": "",
    "campaignStartedAt": 0.0,
    "deadlineAt": 0.0,
    "attempt": 0,
    "lastAttemptAt": 0.0,
    "lastFinishedAt": 0.0,
    "nextAttemptAt": 0.0,
    "lastSuccessAt": 0.0,
    "lastError": "",
}

_TIME_FIELDS = {
    "campaignStartedAt", "deadlineAt", "lastAttemptAt", "lastFinishedAt",
    "nextAttemptAt", "lastSuccessAt",
}
_TEXT_FIELDS = {"phase", "owner", "rejectedHash", "lastError"}


def _number(value, default=0.0):
    if type(value) in (int, float) and math.isfinite(value) and value >= 0:
        return float(value)
    return float(default)


def sanitize_state(raw):
    state = copy.deepcopy(DEFAULT_STATE)
    if not isinstance(raw, dict):
        return state
    generation = raw.get("generation")
    if type(generation) is int and generation >= 0:
        state["generation"] = generation
    attempt = raw.get("attempt")
    if type(attempt) is int and attempt >= 0:
        state["attempt"] = attempt
    phase = raw.get("phase")
    if phase in {"idle", "renewing", "login_required"}:
        state["phase"] = phase
    owner = raw.get("owner")
    if owner in {"proxy", "scheduled", "manual", ""}:
        state["owner"] = owner
    for key in _TIME_FIELDS:
        state[key] = _number(raw.get(key), 0.0)
    for key in ("rejectedHash", "lastError"):
        value = raw.get(key)
        state[key] = value[:200] if isinstance(value, str) else ""
    return state


def token_hash(token):
    return hashlib.sha256((token or "").encode("utf-8")).hexdigest()


def state_path(home):
    return pathlib.Path(home) / STATE_FILE_NAME


def read_state(home):
    try:
        raw = json.loads(state_path(home).read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeError):
        raw = None
    return sanitize_state(raw)


def write_state(home, state):
    clean = sanitize_state(state)
    path = state_path(home)
    temporary = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent,
            prefix=f".{path.name}.", suffix=".tmp", delete=False,
        ) as handle:
            temporary = pathlib.Path(handle.name)
            handle.write(json.dumps(clean, ensure_ascii=False, separators=(",", ":")) + "\n")
        for attempt in range(12):
            try:
                os.replace(temporary, path)
                temporary = None
                break
            except PermissionError:
                if attempt == 11:
                    raise
                time.sleep(0.05)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        return clean
    except OSError:
        return None
    finally:
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass


def update_state(home, **changes):
    state = read_state(home)
    for key, value in changes.items():
        if key in state:
            state[key] = value
    return write_state(home, state)


def begin_campaign(home, *, owner, rejected_token, deadline_seconds, attempt=1):
    now = time.time()
    state = read_state(home)
    state.update({
        "phase": "renewing",
        "owner": owner,
        "rejectedHash": token_hash(rejected_token),
        "campaignStartedAt": now,
        "deadlineAt": now + max(0.0, float(deadline_seconds)),
        "attempt": max(0, int(attempt)),
        "lastAttemptAt": now,
        "lastFinishedAt": 0.0,
        "nextAttemptAt": 0.0,
        "lastError": "",
    })
    return write_state(home, state)


def mark_success(home, token=""):
    state = read_state(home)
    now = time.time()
    state.update({
        "generation": int(state.get("generation", 0)) + 1,
        "phase": "idle",
        "owner": "",
        "rejectedHash": "",
        "campaignStartedAt": 0.0,
        "deadlineAt": 0.0,
        "attempt": 0,
        "lastFinishedAt": now,
        "nextAttemptAt": 0.0,
        "lastSuccessAt": now,
        "lastError": "",
    })
    return write_state(home, state)


def mark_failure(home, *, owner, rejected_token, error, next_delay=0.0):
    now = time.time()
    state = read_state(home)
    state.update({
        "phase": "login_required",
        "owner": owner,
        "rejectedHash": token_hash(rejected_token),
        "deadlineAt": 0.0,
        "lastFinishedAt": now,
        "nextAttemptAt": now + max(0.0, float(next_delay)),
        "lastError": str(error or "sign_in_failed")[:200],
    })
    return write_state(home, state)


def clear_active(home, error=""):
    """Clear a stale renewing phase without claiming a successful renewal."""
    state = read_state(home)
    if state.get("phase") != "renewing":
        return state
    state.update({
        "phase": "login_required",
        "deadlineAt": 0.0,
        "lastFinishedAt": time.time(),
        "lastError": str(error or "recovery_interrupted")[:200],
    })
    return write_state(home, state)


def active_campaign(state, now=None):
    now = time.time() if now is None else float(now)
    return state.get("phase") == "renewing" and _number(state.get("deadlineAt")) > now


def seconds_until(epoch, now=None):
    now = time.time() if now is None else float(now)
    return max(0.0, _number(epoch) - now)
