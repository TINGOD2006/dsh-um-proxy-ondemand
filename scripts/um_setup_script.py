"""Pick the ``um_opencode_setup.py`` copy the Python helpers should run.

This mirrors ``lib/paths.js``'s ``resolveScript()``: the home-directory copy
wins only when it carries the recovery protocol this plugin needs; otherwise
the bundled ``vendor/um_opencode_setup.py`` is used.  Before this module the
two Python callers always used the home path, so a fresh machine (or a machine
whose home copy was removed) could run the proxy from vendor but the scheduled
watchdog / visible login would still fail with "cannot renew: ... missing".
"""
from __future__ import annotations

import pathlib

# Keep in sync with RECOVERY_PROTOCOL_MARKERS in lib/paths.js.
RECOVERY_PROTOCOL_MARKERS = (
    "CAMPAIGN_BUDGET_SECONDS",
    "def request_token_renewal",
    "def renewal_pending_for",
    "[um_request_not_dispatched]",
    "def login_takeover_requested",
)


def script_has_recovery_protocol(file) -> bool:
    try:
        source = pathlib.Path(file).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return False
    return all(marker in source for marker in RECOVERY_PROTOCOL_MARKERS)


def bundled_script_path(scripts_dir=None) -> pathlib.Path:
    base = pathlib.Path(scripts_dir).resolve() if scripts_dir is not None else pathlib.Path(__file__).resolve().parent
    return base.parent / "vendor" / "um_opencode_setup.py"


def resolve_setup_script(home, scripts_dir=None) -> pathlib.Path:
    """Return the home copy when it has the protocol, else the bundled vendor copy."""
    home = pathlib.Path(home)
    home_script = home / "um_opencode_setup.py"
    bundled = bundled_script_path(scripts_dir)
    try:
        home_file = home_script.is_file()
    except OSError:
        home_file = False
    try:
        bundled_file = bundled.is_file()
    except OSError:
        bundled_file = False
    if home_file:
        if script_has_recovery_protocol(home_script) or not bundled_file:
            return home_script
        return bundled
    if bundled_file:
        return bundled
    return home_script
