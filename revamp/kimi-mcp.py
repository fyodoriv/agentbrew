"""Check Kimi Code's global MCP entries without logging its ephemeral token."""

import http.client
import json
import re
import signal
import subprocess
import sys


def timeout(signum, frame):
    raise TimeoutError


def memory_enabled(seconds):
    # --json starts a private server without opening a browser. Port 0 lets
    # Kimi choose a free port so we never attach to an existing session.
    with subprocess.Popen(
        ["kimi", "web", "--json", "--port", "0"],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    ) as server:
        signal.signal(signal.SIGALRM, timeout)
        signal.alarm(seconds)
        try:
            ready = json.loads(server.stdout.readline())
            origin = re.fullmatch(r"http://127\.0\.0\.1:([0-9]+)", ready["origin"])
            if not origin or not ready["token"]:
                return False
            conn = http.client.HTTPConnection("127.0.0.1", int(origin[1]))
            try:
                conn.request("GET", "/api/v1/mcp/entries?scope=global",
                             headers={"Authorization": "Bearer " + ready["token"]})
                response = conn.getresponse()
                if response.status != 200:
                    return False
                entries = json.load(response)["data"]["servers"]
                return any(entry["name"] == "memory" and entry["scope"] == "global"
                           and entry["enabled"] is True for entry in entries)
            finally:
                conn.close()
        finally:
            signal.alarm(0)
            server.terminate()
            try:
                server.wait(timeout=2)
            except subprocess.TimeoutExpired:
                server.kill()


if __name__ == "__main__":
    try:
        sys.exit(0 if memory_enabled(int(sys.argv[1])) else 1)
    except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException):
        sys.exit(2)
