"""Stop lines through the real script, with a fake orca meter on PATH."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "stop_lines.py"


class StopLines(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.brief = self.root / "brief.md"
        self.brief.write_text("Do the task.\n")
        self.fake("agentbrew", "exit 127")
        for agent in ("codex", "claude"):
            self.fake(agent, "exit 0")

    def fake(self, name, body):
        path = self.root / name
        path.write_text(f"#!/bin/sh\n{body}\n")
        path.chmod(0o755)

    def meters(self, age=0, **used):
        now = int(time.time())
        accounts = {
            agent: dict(
                status="ok",
                updatedAt=(now - age) * 1000,
                weekly=dict(usedPercent=value, resetsAt=(now + 86400) * 1000),
            )
            for agent, value in used.items()
        }
        data = json.dumps({"ok": True, "result": {"rateLimits": accounts}})
        self.fake("orca", f"echo '{data}'")

    def run_script(self, *args):
        env = dict(
            os.environ,
            PATH=f"{self.root}{os.pathsep}/usr/bin{os.pathsep}/bin",
            HOME=str(self.root),
            CODEX_HOME=str(self.root),
            CODEX_SESSIONS=str(self.root / "sessions"),
        )
        for key in ("BASH_ENV", "ENV", "ORCA_CLI_COMMAND"):
            env.pop(key, None)
        return subprocess.run(
            [sys.executable, "-B", str(SCRIPT), *args],
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
        )

    def start(self, agent, *flags):
        return self.run_script("--agent", agent, "--brief", str(self.brief), *flags)

    def test_codex_at_91_refuses_a_new_worker_and_names_another_agent(self):
        self.meters(codex=91, claude=40)
        run = self.start("codex")
        self.assertEqual(run.returncode, 3, run.stderr)
        self.assertIn("codex weekly 91% used: no new codex worker. Use claude.", run.stdout)
        self.assertNotIn("handoff", run.stdout)
        self.assertEqual(self.brief.read_text(), "Do the task.\n")

    def test_codex_at_96_asks_running_workers_for_a_handoff(self):
        self.meters(codex=96, claude=40)
        self.assertIn("save a handoff and end", self.start("codex").stdout)
        run = self.run_script("--agent", "codex", "--running")
        self.assertEqual(run.returncode, 3, run.stderr)
        self.assertIn("save a handoff and end", run.stdout)

    def test_claude_at_96_starts_and_the_brief_asks_for_a_handoff(self):
        self.meters(claude=96)
        self.assertEqual(self.start("claude").returncode, 0)
        self.assertEqual(self.start("claude").returncode, 0)
        brief = self.brief.read_text()
        self.assertEqual(brief.count("## Stop line"), 1)
        self.assertIn("claude weekly 96% used. Save a handoff now", brief)
        self.assertIn("--agent claude --running", brief)
        self.assertIn("Then go on with the task.", brief)
        run = self.run_script("--agent", "claude", "--running")
        self.assertEqual((run.returncode, run.stdout.strip().split(": ")[1]), (3, "save a handoff then go on"))

    def test_a_reused_brief_names_only_the_last_agent(self):
        self.meters(codex=10, claude=10)
        self.start("claude")
        self.brief.write_text(self.brief.read_text() + "\n## Delivery\n\nOpen a PR.\n")
        self.start("codex")
        brief = self.brief.read_text()
        self.assertEqual(brief.count("## Stop line"), 1)
        self.assertNotIn("--agent claude", brief)
        self.assertIn("--agent codex --running", brief)
        self.assertIn("Run it outside the agent sandbox", brief)
        self.assertIn("## Delivery\n\nOpen a PR.", brief)
        self.start("gemini")
        self.assertEqual(self.brief.read_text(), "Do the task.\n\n## Delivery\n\nOpen a PR.\n")

    def test_a_reviewer_is_not_told_to_commit_or_push(self):
        self.meters(codex=10)
        self.start("codex", "--reviewer")
        brief = self.brief.read_text()
        self.assertIn("Do not edit, commit or push.", brief)
        self.assertNotIn("push your branch", brief)

    def test_after_a_reset_by_hand_only_a_current_reading_refuses(self):
        self.meters()
        self.session(96)
        self.assertIn("add --after-reset", self.start("codex").stdout)
        run = self.start("codex", "--after-reset")
        self.assertEqual(run.returncode, 0, run.stdout)
        self.assertIn("codex reset by hand", run.stdout)
        self.assertNotIn("Save a handoff now", self.brief.read_text())
        self.meters(codex=91)
        self.assertEqual(self.start("codex", "--after-reset").returncode, 3)

    def test_below_the_lines_the_brief_only_carries_the_check(self):
        self.meters(codex=89)
        self.assertEqual(self.start("codex").returncode, 0)
        brief = self.brief.read_text()
        self.assertIn("--agent codex --running", brief)
        self.assertNotIn("Save a handoff now", brief)
        self.assertEqual(self.run_script("--agent", "codex", "--running").returncode, 0)

    def test_an_unreadable_meter_stops_codex_and_not_claude(self):
        self.meters()
        run = self.start("codex")
        self.assertEqual(run.returncode, 3)
        self.assertIn("codex meter unreadable: no new codex worker. Use claude.", run.stdout)
        self.assertEqual(self.start("claude").returncode, 0)

    def session(self, used, reset_in=86400):
        """An hour-old Codex session log: the fallback when Orca has no reading."""
        then = time.time() - 3600
        day = self.root / "sessions" / "2026" / "01" / "01"
        day.mkdir(parents=True, exist_ok=True)
        primary = dict(used_percent=used, window_minutes=10080, resets_at=int(time.time()) + reset_in)
        event = dict(
            timestamp=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(then)),
            payload=dict(rate_limits=dict(plan_type="pro", primary=primary, secondary=None)),
        )
        (day / "a.jsonl").write_text(json.dumps(event) + "\n")

    def test_an_old_reading_counts_only_over_the_line_and_before_its_reset(self):
        self.meters()
        self.session(92)
        self.assertIn("92% used", self.start("codex").stdout)
        self.session(10)
        self.assertIn("meter unreadable", self.start("codex").stdout)
        self.session(92, reset_in=-60)
        self.assertIn("meter unreadable", self.start("codex").stdout)

    def test_no_agent_with_room(self):
        self.meters(codex=93, claude=100)
        self.assertIn("No other agent has room: park the task.", self.start("codex").stdout)

    def test_agent_without_a_meter(self):
        self.meters()
        self.assertEqual(self.start("gemini").returncode, 0)


if __name__ == "__main__":
    unittest.main()
