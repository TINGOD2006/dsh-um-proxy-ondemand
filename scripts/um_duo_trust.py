"""Read the expiry of Duo's "remember this browser" cookie for the UM login.

Duo stores that trust in a ``browsertrust|<...>|<...>`` cookie inside the
private login Chrome profile.  While the cookie is valid, a fresh sign-in can go
through without asking for a push/passcode.  Once it expires the silent
auto-login stops on the Duo page and needs a human approval.

This module only reads the cookie's expiry metadata (never its encrypted
value) and writes a tiny credential-free status document for the settings page.
It is deliberately dependency-free (sqlite3 is part of the standard library).
"""
from __future__ import annotations

import json
import os
import pathlib
import sqlite3
import tempfile
import time

DUO_TRUST_FILE_NAME = "renew-watchdog.duo-trust.json"

# Chrome stores cookie expiry as microseconds since 1601-01-01 UTC.
CHROME_EPOCH_OFFSET_SECONDS = 11_644_473_600


def cookie_db_path(profile):
    return pathlib.Path(profile) / "Default" / "Network" / "Cookies"


def read_expiry(profile):
    """Return ``(ok, expires_at)`` for Duo's browser-trust cookie.

    ``ok`` is False when the cookie database exists but could not be read (for
    example Chrome is replacing it at that instant); callers must not treat
    that as "the trust is gone".  ``expires_at`` is an epoch-seconds float, or
    None when no ``browsertrust`` cookie is present.
    """
    db = cookie_db_path(profile)
    if not db.is_file():
        return False, None
    connection = None
    try:
        # immutable=1 lets us read the profile while Chrome holds the database;
        # we only need cookie metadata, so a slightly stale snapshot is fine.
        uri = db.resolve().as_uri() + "?mode=ro&immutable=1"
        connection = sqlite3.connect(uri, uri=True, timeout=1.0)
        rows = connection.execute(
            "SELECT CAST(expires_utc AS TEXT) FROM cookies "
            "WHERE name LIKE 'browsertrust|%' "
            "AND lower(host_key) LIKE '%duosecurity.com'"
        ).fetchall()
    except sqlite3.Error:
        return False, None
    finally:
        if connection is not None:
            try:
                connection.close()
            except sqlite3.Error:
                pass

    latest = None
    for (raw,) in rows:
        try:
            micros = int(str(raw).strip())
        except (TypeError, ValueError):
            continue
        if micros <= 0:
            continue  # session cookie: no fixed expiry
        expires_at = micros / 1_000_000 - CHROME_EPOCH_OFFSET_SECONDS
        if expires_at <= 0:
            continue
        if latest is None or expires_at > latest:
            latest = expires_at
    return True, latest


def write_document(home, expires_at, now=None):
    home = pathlib.Path(home)
    document = {
        "version": 1,
        "expiresAt": expires_at,
        "readAt": time.time() if now is None else float(now),
    }
    home.mkdir(parents=True, exist_ok=True)
    target = home / DUO_TRUST_FILE_NAME
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=home,
            prefix=f".{DUO_TRUST_FILE_NAME}.",
            suffix=".tmp",
            delete=False,
        ) as handle:
            temporary = pathlib.Path(handle.name)
            handle.write(json.dumps(document, ensure_ascii=False, separators=(",", ":")) + "\n")
        os.replace(temporary, target)
        temporary = None
        return document
    except OSError:
        return None
    finally:
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass


def record(home, profile=None, now=None):
    """Refresh ``renew-watchdog.duo-trust.json`` from the login profile."""
    home = pathlib.Path(home)
    profile = pathlib.Path(profile) if profile is not None else home / "browser-profile"
    ok, expires_at = read_expiry(profile)
    if not ok:
        return None
    return write_document(home, expires_at, now=now)


def read_document(home):
    """Read the previously recorded document, or None when absent/invalid."""
    try:
        raw = json.loads((pathlib.Path(home) / DUO_TRUST_FILE_NAME).read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeError):
        return None
    if not isinstance(raw, dict):
        return None
    expires_at = raw.get("expiresAt")
    if not isinstance(expires_at, (int, float)) or isinstance(expires_at, bool):
        expires_at = None
    read_at = raw.get("readAt")
    if not isinstance(read_at, (int, float)) or isinstance(read_at, bool):
        read_at = None
    return {"version": 1, "expiresAt": expires_at, "readAt": read_at}
