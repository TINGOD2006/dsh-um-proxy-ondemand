"""Read the desktop plugin's local lifecycle settings for the watchdog."""
import json


def read_runtime(home):
    try:
        settings = json.loads((home / "um-dsh-runtime.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(settings, dict):
        return {}
    port = settings.get("port")
    if type(port) is not int or not 1 <= port <= 65535 or type(settings.get("alwaysOn")) is not bool:
        return {}
    return settings
