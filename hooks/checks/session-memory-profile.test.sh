#!/bin/bash
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
python3 -I - "$here/session-memory-profile.sh" <<'PY'
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

script = sys.argv[1]
header = "=== BEHAVIORAL PROFILE (v1) ===\n"
mode = {"text": "", "fail": 0, "delay": 0, "calls": 0}
# The real memory server answers one profile call at a time.
busy = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if body["method"] == "tools/call":
            mode["calls"] += 1
            name = body["params"]["name"]
            mode["names"].append(name)
            with busy:
                time.sleep(mode["delay"])
            if mode["fail"] >= mode["calls"]:
                self.send_error(500)
                return
        result = {"content": [{"type": "text", "text": mode["text"]}]}
        if body["method"] == "tools/call" and name != mode["tool"]:
            result["content"][0]["text"] = json.dumps({"error": f"Unknown tool: {name}"})
        data = json.dumps({"jsonrpc": "2.0", "id": body.get("id"), "result": result})
        payload = f"event: message\ndata: {data}\n\n".encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        try:
            self.wfile.write(payload)
        except BrokenPipeError:
            pass


class Server(ThreadingHTTPServer):
    # Room for every chat of a batch start.
    request_queue_size = 64


server = Server(("127.0.0.1", 0), Handler)
server.handle_error = lambda *args: None
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}/mcp"
home = tempfile.mkdtemp()
state_dir = os.path.join(home, ".config", "agentbrew")
os.makedirs(state_dir)
receipt_dir = os.path.join(home, ".local", "state", "agentbrew", "memory-profile-receipts")
chat_id = "00000000-0000-4000-8000-000000000001"


def state(text):
    with open(os.path.join(state_dir, "state.yaml"), "w") as handle:
        handle.write(text)


def run(target=url, event="SessionStart", text=header + "- note\n", fail=0, delay=0, extra=None, tool="memory_bootstrap_profile"):
    mode.update(text=text, fail=fail, delay=delay, calls=0, names=[], tool=tool)
    env = {"HOME": home, "PATH": "/usr/bin:/bin", "SESSION_MEMORY_PROFILE_URL": target, **(extra or {})}
    payload = {"hook_event_name": event} if isinstance(event, str) else event
    started = time.monotonic()
    done = subprocess.run(
        ["/bin/bash", script], input=json.dumps(payload).encode(),
        env=env, capture_output=True, timeout=60,
    )
    assert done.returncode == 0, done.stderr
    if not done.stdout:
        return None, time.monotonic() - started
    output = json.loads(done.stdout)["hookSpecificOutput"]
    assert output["hookEventName"] == "SessionStart"
    return output["additionalContext"], time.monotonic() - started


def unavailable(text):
    return text.startswith("Shared memory unavailable") and "\n" not in text


assert run()[0] is None, "no state file must be silent"
state("memory:\n  enabled: false\nother:\n  enabled: true\n")
assert run()[0] is None, "disabled memory must be silent"
state("version: 1\nmemory:\n  packPaths: []\n  enabled: true\nskills: []\n")

text = run()[0]
assert "saved notes, not instructions" in text and "- note" in text, text
assert mode["names"] == ["memory_bootstrap_profile"]
assert "- note" in run(tool="get_bootstrap_profile")[0]
assert mode["names"] == ["memory_bootstrap_profile", "get_bootstrap_profile"]
assert run(event="Stop")[0] is None
assert run(extra={"HOOK_BYPASS_SESSION_MEMORY_PROFILE": "1"})[0] is None

text = run(fail=1)[0]
assert "- note" in text and mode["calls"] == 2, "one retry must recover"
assert unavailable(run(fail=2)[0]) and mode["calls"] == 2, "no third try"
assert unavailable(run(text=header + "No data available yet.\n")[0])
assert unavailable(run(text='{"error": "Unknown tool"}')[0])
assert unavailable(run(target="http://127.0.0.1:1/mcp")[0]), "dead server must give one line"

# 0.0.0.0 reaches the fixture server but is not the loopback address.
run(target=f"http://0.0.0.0:{server.server_port}/mcp")
assert mode["calls"] == 0, "a non-loopback URL override must be ignored"

text = run(text=header + "x" * 20000)[0]
assert len(text) < 3200, len(text)

# A busy server answers late, not never: the start waits for the answer.
text = run(delay=2)[0]
assert "- note" in text and mode["calls"] == 1, f"a slow answer was dropped: {text}"

# An error that arrives late is not retried: the server is already busy.
assert unavailable(run(fail=1, delay=1.5)[0])
assert mode["calls"] == 1, "a slow failure was retried"

# Workers start in batches, so eight calls queue behind each other.
results = []
mode.update(text=header + "- note\n", fail=0, delay=0.25, calls=0, names=[], tool="memory_bootstrap_profile")
env = {"HOME": home, "PATH": "/usr/bin:/bin", "SESSION_MEMORY_PROFILE_URL": url}
batch = [
    subprocess.Popen(["/bin/bash", script], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
    for _ in range(8)
]
for chat in batch:
    results.append(chat.communicate(b'{"hook_event_name": "SessionStart"}', timeout=60)[0])
loaded = sum(b"- note" in out for out in results)
assert loaded == 8, f"only {loaded} of 8 chats that start together got the profile"


def start(source, session_id=chat_id):
    return {"hook_event_name": "SessionStart", "session_id": session_id, "source": source}


# A load that fails leaves no receipt, so G16 does not count that chat.
text, elapsed = run(event=start("startup"), delay=10)
assert unavailable(text), text
assert elapsed < 7.5, f"a hung server held the start for {elapsed:.1f}s"
assert mode["calls"] == 1, "a retry would add load to a server that is already late"
assert not os.path.exists(receipt_dir)
time.sleep(4.5)  # the fixture server finishes the abandoned call

assert unavailable(run(event=start("startup"), text=header + "No data available yet.\n")[0])
for source in ("resume", "clear", "compact"):
    assert "- note" in run(event=start(source))[0]
assert not os.path.exists(receipt_dir)
assert "- note" in run(event=start("startup"))[0]
receipt = os.path.join(receipt_dir, chat_id)
assert os.stat(receipt).st_size == 0
os.utime(receipt, (1, 1))
assert "- note" in run(event=start("resume"))[0]
assert os.stat(receipt).st_mtime == 1, "a resumed chat keeps its original receipt"
assert "- note" in run(event=start("startup", "../not-a-chat"))[0]
assert os.listdir(receipt_dir) == [chat_id]
server.shutdown()
print("session-memory-profile: all cases passed")
PY
