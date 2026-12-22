"""Planner and implementer models from `agentbrew config`; model-defaults.json is the only fallback."""

import json
from pathlib import Path
import re
import subprocess

DEFAULTS_FILE = Path(__file__).with_name("model-defaults.json")
# The same shape `agentbrew config set` accepts: a value reaches a command line.
SAFE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/\[\],-]{0,79}")


def read_settings(run):
    """Return (values, note). `run` runs one command and returns its stdout."""
    values = json.loads(DEFAULTS_FILE.read_text())
    try:
        rows = json.loads(run("agentbrew", "config", "--json"))["settings"]
        found = {r["key"]: r["value"] for r in rows if SAFE.fullmatch(str(r["value"]))}
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
        found = {}
    missing = [key for key in values if key not in found]
    values.update({key: found[key] for key in values if key in found})
    note = f"agentbrew config gave no {', '.join(missing)}; using the defaults" if missing else None
    return values, note
