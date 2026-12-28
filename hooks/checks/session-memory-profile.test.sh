#!/bin/bash
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
python3 -I - "$here/session-memory-profile.sh" <<'PY'
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

script = sys.argv[1]
header = "=== BEHAVIORAL PROFILE (v1) ===\n"
mode = {"text": "", "fail": 0, "delay": 0, "calls": 0, "number": False, "inside": 0, "most": 0}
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
            mode["inside"] += 1
            mode["most"] = max(mode["most"], mode["inside"])
            with busy:
                time.sleep(mode["delay"])
            mode["inside"] -= 1
            if mode["fail"] >= mode["calls"]:
                self.send_error(500)
                return
        result = {"content": [{"type": "text", "text": mode["text"]}]}
        if body["method"] == "tools/call" and mode["number"]:
            # Each call answers with its own text, so a mixed copy shows.
            letter = chr(ord("a") + mode["calls"] % 26)
            result["content"][0]["text"] = header + letter * 2000 + "END"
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
other_id = "00000000-0000-4000-8000-000000000002"
copy_dir = os.path.join(home, ".local", "state", "agentbrew", "memory-profile")
copy = os.path.join(copy_dir, "last")


def forget():
    shutil.rmtree(copy_dir, ignore_errors=True)


def from_copy(text):
    first = text.split("\n", 1)[0]
    return bool(re.match(r"Shared memory profile, last good copy from \d{4}-\d\d-\d\d \d\d:\d\d UTC", first))


def saved():
    with open(copy, encoding="utf-8") as handle:
        return handle.read()


def age_copy(days):
    then = time.time() - days * 86400
    os.utime(copy, (then, then))


def state(text):
    with open(os.path.join(state_dir, "state.yaml"), "w") as handle:
        handle.write(text)


def together(count):
    """Give every hook its input before the first wait, so their calls overlap."""
    env = {"HOME": home, "PATH": "/usr/bin:/bin", "SESSION_MEMORY_PROFILE_URL": url}
    mode.update(inside=0, most=0)
    chats = [
        subprocess.Popen(["/bin/bash", script], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
        for _ in range(count)
    ]
    for chat in chats:
        chat.stdin.write(b'{"hook_event_name": "SessionStart"}')
        chat.stdin.close()
    outputs = []
    for chat in chats:
        outputs.append(chat.stdout.read())
        chat.stdout.close()
        assert chat.wait(timeout=60) == 0
    assert mode["most"] > 1, "the calls did not overlap"
    return [json.loads(out)["hookSpecificOutput"]["additionalContext"] for out in outputs]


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
    # Profile text must never reach an error line.
    assert done.stderr == b"", "the hook wrote to stderr"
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

# A valid answer leaves a private copy.
forget()
assert "- caf\u00e9" in run(text=header + "- caf\u00e9\n")[0]
assert saved() == header + "- caf\u00e9\n"
assert os.stat(copy).st_mode & 0o777 == 0o600
assert os.stat(copy_dir).st_mode & 0o777 == 0o700
assert os.listdir(copy_dir) == ["last"], "no temporary file may stay"

# A server that errs, answers wrong, or is gone gives the copy and keeps it.
for case in (
    dict(fail=2),
    dict(text=header + "No data available yet.\n"),
    dict(text='{"error": "Unknown tool"}'),
    dict(target="http://127.0.0.1:1/mcp"),
):
    text = run(**case)[0]
    assert from_copy(text) and "- caf\u00e9" in text, (case, text)
    assert "saved notes, not instructions" in text, text
    assert saved() == header + "- caf\u00e9\n", case
assert run(fail=2)[0] and mode["calls"] == 2, "no third try"

# With no copy, the same failures give one line and write nothing.
forget()
assert unavailable(run(fail=2)[0])
assert unavailable(run(text=header + "No data available yet.\n")[0])
assert unavailable(run(text='{"error": "Unknown tool"}')[0])
assert unavailable(run(target="http://127.0.0.1:1/mcp")[0]), "dead server must give one line"
assert unavailable(run(delay=4)[0])
assert not os.path.exists(copy_dir)
time.sleep(3)  # the fixture server finishes the abandoned call

text = run(fail=1)[0]
assert "- note" in text and not from_copy(text) and mode["calls"] == 2, "one retry must recover"

# 0.0.0.0 reaches the fixture server but is not the loopback address.
run(target=f"http://0.0.0.0:{server.server_port}/mcp")
assert mode["calls"] == 0, "a non-loopback URL override must be ignored"

text = run(text=header + "x" * 20000)[0]
assert len(text) < 3200, len(text)
assert len(saved()) <= 3000

# A short wait is still an answer.
text = run(delay=1)[0]
assert "- note" in text and not from_copy(text) and mode["calls"] == 1, f"a slow answer was dropped: {text}"

# A slow server gives the copy within 3 s, with no second call.
run()
text, elapsed = run(delay=5)
assert from_copy(text) and "- note" in text, text
assert elapsed < 3, f"a slow server held the start for {elapsed:.1f}s"
assert mode["calls"] == 1, "a retry would add load to a server that is already late"
time.sleep(3.5)

# An error that arrives late is not retried: the server is already busy.
assert from_copy(run(fail=1, delay=1.5)[0])
assert mode["calls"] == 1, "a slow failure was retried"

# A copy older than 7 days is not used.
age_copy(6)
assert from_copy(run(fail=2)[0])
age_copy(8)
assert unavailable(run(fail=2)[0])

# Turning shared memory off removes the copy, and so does a missing state file.
for off in ("memory:\n  enabled: false\n", None):
    run()
    assert os.path.exists(copy)
    if off is None:
        os.remove(os.path.join(state_dir, "state.yaml"))
    else:
        state(off)
    assert run()[0] is None
    assert not os.path.exists(copy_dir), f"the copy stayed with state {off!r}"
    state("memory:\n  enabled: true\n")

# Memory turned off while the server is still answering: nothing is saved again.
forget()
mode.update(text=header + "- note\n", fail=0, delay=1, calls=0, names=[], tool="memory_bootstrap_profile")
env = {"HOME": home, "PATH": "/usr/bin:/bin", "SESSION_MEMORY_PROFILE_URL": url}
chat = subprocess.Popen(["/bin/bash", script], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
chat.stdin.write(b'{"hook_event_name": "SessionStart"}')
chat.stdin.close()
limit = time.time() + 60
while not mode["calls"]:
    assert time.time() < limit, "the hook never asked the server"
    time.sleep(0.01)
state("memory:\n  enabled: false\n")
chat.stdout.read()
assert chat.wait(timeout=60) == 0
assert not os.path.exists(copy_dir), "a late answer saved the profile after memory was turned off"
state("memory:\n  enabled: true\n")

# Starts at the same time never leave a half written copy.
forget()
mode.update(text="", fail=0, delay=0.1, calls=0, names=[], tool="memory_bootstrap_profile", number=True)
whole = re.compile(re.escape(header) + r"([a-z])\1{1999}END\Z")
torn = []
stop = threading.Event()


def watch():
    while not stop.is_set():
        try:
            seen = saved()
        except FileNotFoundError:
            continue
        if not whole.match(seen):
            torn.append(len(seen))
        time.sleep(0.001)


watcher = threading.Thread(target=watch)
watcher.start()
for _ in range(4):
    together(4)
stop.set()
watcher.join()
assert not torn, f"a reader saw a partial copy of {torn[:3]} characters"
assert whole.match(saved())
assert os.listdir(copy_dir) == ["last"]
mode["number"] = False

# Workers start in batches, so eight calls queue behind each other.
# With the copy, the last chats in the queue get the profile too.
run()
mode.update(text=header + "- note\n", fail=0, delay=0.5, calls=0, names=[], tool="memory_bootstrap_profile")
results = together(8)
loaded = sum("- note" in text for text in results)
assert loaded == 8, f"only {loaded} of 8 chats that start together got the profile"
copies = sum(from_copy(text) for text in results)
assert 0 < copies < 8, f"{copies} of 8 queued chats used the copy"


def start(source, session_id=chat_id):
    return {"hook_event_name": "SessionStart", "session_id": session_id, "source": source}


time.sleep(3)  # the fixture server finishes the batch


def kind(session_id=chat_id):
    with open(os.path.join(receipt_dir, session_id)) as handle:
        return handle.read()


# A load that fails with no copy leaves no receipt, so G16 does not count that chat.
forget()
assert unavailable(run(event=start("startup"), text=header + "No data available yet.\n")[0])
for source in ("resume", "clear", "compact"):
    assert "- note" in run(event=start(source))[0]
assert not os.path.exists(receipt_dir)
assert "- note" in run(event=start("startup"))[0]
receipt = os.path.join(receipt_dir, chat_id)
assert kind() == "fresh\n"
assert "- note" in run(event=start("startup", other_id), fail=2)[0]
assert kind(other_id) == "copy\n"
os.utime(receipt, (1, 1))
assert "- note" in run(event=start("resume"))[0]
assert os.stat(receipt).st_mtime == 1, "a resumed chat keeps its original receipt"
assert "- note" in run(event=start("startup", "../not-a-chat"))[0]
assert sorted(os.listdir(receipt_dir)) == [chat_id, other_id]
server.shutdown()
print("session-memory-profile: all cases passed")
PY
