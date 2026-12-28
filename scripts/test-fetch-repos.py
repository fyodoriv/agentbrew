"""Synthetic checks for the fetch queue and its wrap-up caller."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest


ROOT = Path(__file__).resolve().parents[1]
CALLER = ROOT / "skill-plugins/workflow/wrap-up/scripts/open-work.sh"
HELPER = CALLER.with_name("fetch-repos.sh")
STUB = """#!/bin/bash
case "$3" in
  rev-parse) echo "$2"; exit ;;
  symbolic-ref) echo origin/main; exit ;;
  branch) echo main; exit ;;
  rev-list) echo 0; exit ;;
  config)
    [ "$5" = core.sshCommand ] || exit 1
    echo 'ssh -F config'; exit ;;
  fetch) ;;
  *) exit 0 ;;
esac
echo start >> events
trap 'echo stop >> events' EXIT
case "$2" in
  slow*) sleep 0.4; exit ;;
  bad) exit 1 ;;
  hang)
    trap 'touch terminated; exit 1' TERM
    (trap '' TERM; exec sleep 600) &
    echo $! > child
    wait ;;
  a|b)
    touch "$2.started"
    for ((i=0; i<250; i++)); do
      [ -e a.started ] && [ -e b.started ] && break
      sleep 0.02
    done
    [ "$i" -lt 250 ] || exit 1
    touch released ;;
  c) test -e released || exit 1 ;;
esac
[ "$GIT_TERMINAL_PROMPT" = 0 ] && [[ "$GIT_SSH_COMMAND" == "$EXPECTED_SSH"*BatchMode=yes* ]] &&
  ! "$GIT_ASKPASS" && ! "$SSH_ASKPASS" &&
  ! read -r input
"""


class Fetch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cwd = Path(tmp.name)
        git = self.cwd / "git"
        git.write_text(STUB)
        git.chmod(0o700)
        self.env = dict(os.environ, PATH=f"{self.cwd}:{os.environ['PATH']}",
                        OPEN_WORK_NO_GH="1", OPEN_WORK_NO_FETCH="0", EXPECTED_SSH="ssh -F config")
        self.env.pop("GIT_SSH_COMMAND", None)
        self.env.pop("BASH_ENV", None)
        self.env.pop("ENV", None)

    def invoke(self, *args):
        return subprocess.run(args, cwd=self.cwd, env=self.env, timeout=30,
                              input="unexpected input\n", text=True, capture_output=True)

    def test_caller(self):
        result = self.invoke("bash", CALLER, "a", "b", "bad")
        self.assertEqual(result.returncode, 1, result)
        self.assertIn("a\nb\nbad\n  unknown", result.stdout)
        self.assertEqual(result.stdout.count("git fetch failed"), 1)

    def test_queue(self):
        self.env["GIT_SSH_COMMAND"] = self.env["EXPECTED_SSH"] = "ssh -p 2222"
        result = self.invoke(HELPER, "--jobs", "2", "--timeout", "8", "a", "b", "c")
        self.assertEqual(result.returncode, 0, result)
        self.assertEqual(result.stdout.splitlines(), ["ok a", "ok b", "ok c"])
        live = peak = 0
        for event in (self.cwd / "events").read_text().splitlines():
            live += 1 if event == "start" else -1
            peak = max(peak, live)
        self.assertEqual((peak, live), (2, 0))

    def test_timeout(self):
        result = self.invoke(HELPER, "--jobs", "1", "--timeout", "3", "hang", "bad", "with space")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout.splitlines(), ["timeout hang", "fail bad", "ok with space"])
        pid = (self.cwd / "child").read_text().strip()
        self.assertTrue((self.cwd / "terminated").exists())
        state = subprocess.run(["ps", "-o", "stat=", "-p", pid], capture_output=True, text=True)
        self.assertTrue(not state.stdout.strip() or state.stdout.strip().startswith("Z"))

    def test_usage(self):
        for args in [[], ["--jobs", "0", "a"], ["--timeout", "x", "a"], ["--unknown"]]:
            self.assertEqual(self.invoke(HELPER, *args).returncode, 2)

    def test_shared_single_branch(self):
        self.env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")

        def git(*args):
            result = self.invoke("git", *args)
            result.check_returncode()
            return result.stdout

        git("init", "-q", "-b", "main")
        git("config", "user.name", "Fixture")
        git("config", "user.email", "test@example.com")
        git("commit", "-qm", "seed", "--allow-empty")
        git("clone", "-q", "--single-branch", ".", "clone")
        for name in ("first", "second"):
            git("-C", "clone", "worktree", "add", "-q", "--detach", f"../{name}")
        git("commit", "-qm", "advance remote", "--allow-empty")
        git("branch", "excluded")
        trace = self.cwd / "trace.json"
        self.env["GIT_TRACE2_EVENT"] = str(trace)
        result = self.invoke(HELPER, "second", "clone", "first")
        self.assertEqual(result.stdout.splitlines(), ["ok second", "ok clone", "ok first"])
        events = [json.loads(line) for line in trace.read_text().splitlines()]
        fetches = [e for e in events if e["event"] == "start" and "fetch" in e["argv"]]
        self.assertEqual(len(fetches), 1)
        self.assertEqual(git("-C", "first", "rev-parse", "origin/main"), git("rev-parse", "HEAD"))
        self.assertNotIn("origin/excluded", git("-C", "clone", "branch", "-r"))

    def test_refs(self):
        self.env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")

        def git(*args):
            result = self.invoke("git", *args)
            result.check_returncode()
            return result.stdout

        git("init", "-q", "-b", "main")
        git("-c", "user.name=Fixture", "-c", "user.email=test@example.com",
            "commit", "-qm", "seed", "--allow-empty")
        git("branch", "topic")
        git("tag", "incoming")
        git("clone", "-q", "--no-tags", ".", "work")
        before = git("-C", "work", "rev-parse", "refs/heads/main")
        git("-c", "user.name=Fixture", "-c", "user.email=test@example.com",
            "commit", "-qm", "advance remote", "--allow-empty")
        git("branch", "-D", "topic")
        git("-C", "work", "config", "--unset", "remote.origin.tagOpt")
        git("-C", "work", "config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/heads/copied/*")
        git("-C", "work", "tag", "local")
        git("-C", "work", "config", "fetch.pruneTags", "true")
        git("branch", "new")
        self.invoke(HELPER, "work").check_returncode()
        self.assertEqual(git("-C", "work", "rev-parse", "refs/heads/main"), before)
        self.assertEqual(git("-C", "work", "rev-parse", "origin/main"), git("rev-parse", "HEAD"))
        self.assertEqual(git("-C", "work", "tag"), "local\n")
        self.assertEqual(git("-C", "work", "branch", "--format=%(refname:short)"), "main\n")
        refs = git("-C", "work", "branch", "-r")
        self.assertIn("origin/new", refs)
        self.assertNotIn("origin/topic", refs)

    def test_measure(self):
        repos = [f"slow{i}" for i in range(4)]
        start = time.monotonic()
        for repo in repos:
            self.invoke("git", "-C", repo, "fetch", "-q", "--prune", "origin").check_returncode()
        middle = time.monotonic()
        self.invoke(HELPER, *repos).check_returncode()
        print(f"Four repos: serial {middle-start:.3f}s, parallel {time.monotonic()-middle:.3f}s")


if __name__ == "__main__":
    unittest.main()
