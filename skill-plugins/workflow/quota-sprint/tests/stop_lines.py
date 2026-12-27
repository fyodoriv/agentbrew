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

    def run_script(self, *args, cli=None):
        env = dict(
            os.environ,
            PATH=f"{self.root}{os.pathsep}/usr/bin{os.pathsep}/bin",
            HOME=str(self.root),
            CODEX_HOME=str(self.root),
            CODEX_SESSIONS=str(self.root / "sessions"),
        )
        for key in ("BASH_ENV", "ENV", "ORCA_CLI_COMMAND"):
            env.pop(key, None)
        if cli:
            env["ORCA_CLI_COMMAND"] = cli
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

    def test_worker_gets_safe_commands_before_the_first_attempt(self):
        self.meters(claude=10)
        self.assertEqual(self.start("claude").returncode, 0)
        brief = self.brief.read_text()
        self.assertIn("run_in_background: true instead of nohup or &", brief)
        self.assertIn("timeout: 2700000 ms", brief)
        self.assertIn("ci-watch-fail-fast.sh RUN_ID --repo OWNER/REPO", brief)
        self.assertIn("pytest -x", brief)
        self.assertIn("vitest run --bail=1", brief)
        self.assertIn("rustfmt --edition EDITION --config skip_children=true FILE.rs", brief)
        self.assertIn("hosted-only tests and Clippy in CI", brief)
        self.assertIn("Run heavy-run cargo test FILTER only in the foreground where the repo permits local tests. Otherwise use hosted CI.", brief)
        self.assertNotIn("cargo fmt -- FILE", brief)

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
        self.assertEqual(self.brief.read_text().split(), "Do the task. ## Delivery Open a PR.".split())

    def test_text_added_below_the_section_and_a_quoted_heading_stay(self):
        self.meters(codex=10, claude=10)
        quoted = "Fix this:\n```\n## Stop line\nquoted\n```\n"
        self.brief.write_text(quoted)
        self.start("claude")
        added = "\n# Delivery\n\n### Acceptance\n\nPlain review findings.\n"
        self.brief.write_text(self.brief.read_text() + added)
        self.start("codex")
        self.start("codex")
        brief = self.brief.read_text()
        self.assertIn(quoted, brief)
        self.assertIn(added, brief)
        self.assertEqual(brief.count("<!-- stop-line:start -->"), 1)
        self.assertEqual(brief.count("<!-- stop-line:end -->"), 1)
        self.assertNotIn("--agent claude", brief)

    def test_one_bounded_wait_rule_survives_a_worker_change(self):
        self.meters(claude=10, codex=10)
        for agent, args in (("claude", []), ("codex", ["--reviewer"])):
            self.assertEqual(self.start(agent, *args).returncode, 0)
            brief = self.brief.read_text()
            self.assertEqual(brief.count("Reuse the live job handle"), 1)
            self.assertIn("Keep first-failure alerts", brief)
            self.assertIn("Set one completion wait for at least 5 minutes.", brief)
            self.assertIn("If less time is available, use all of it.", brief)
            self.assertIn("Never exceed the tool limit, next checkpoint or deadline.", brief)
            self.assertIn("Never restart a job solely because a wait expired.", brief)
            self.assertIn("Verify target and status on wake", brief)
            self.assertIn("Timeout does not mean completion", brief)

    def test_a_reviewer_is_not_told_to_commit_or_push(self):
        self.meters(codex=10)
        self.start("codex", "--reviewer")
        brief = self.brief.read_text()
        self.assertIn("Do not edit, commit or push.", brief)
        self.assertNotIn("push your branch", brief)
        self.assertNotIn("rustfmt", brief)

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

    def kimi(self, **used):
        now = time.time()
        lines = []
        for name, value in used.items():
            reset = time.strftime("%a %b %d %H:%M UTC", time.gmtime(now + 86400))
            label = {"five_hour": "5-hour"}.get(name, name.title())
            lines.append(f"{label}: {100 - value}% quota left; resets {reset}")
        self.fake("kimi-usage", "cat <<'END'\n" + "\n".join(lines) + "\nEND")
        self.fake("kimi", "exit 0")

    def test_kimi_reads_its_weekly_and_monthly_windows(self):
        self.meters()
        for used in (dict(weekly=91, monthly=10), dict(weekly=10, monthly=91)):
            self.kimi(**{"five_hour": 10}, **used)
            run = self.start("kimi")
            self.assertEqual(run.returncode, 3, run.stdout)
            self.assertIn("91% used", run.stdout)
        self.kimi(five_hour=99, weekly=10, monthly=10)
        self.assertEqual(self.start("kimi").returncode, 0)
        self.kimi(five_hour=10, monthly=10)
        run = self.start("kimi")
        self.assertEqual(run.returncode, 3, run.stdout)
        self.assertIn("kimi meter unreadable", run.stdout)

    def test_the_lines_are_exactly_90_and_95(self):
        self.meters(codex=89)
        self.assertEqual(self.start("codex").returncode, 0)
        self.meters(codex=90)
        self.assertEqual(self.start("codex").returncode, 3)
        for agent in ("codex", "claude"):
            self.meters(**{agent: 94})
            self.assertEqual(self.run_script("--agent", agent, "--running").returncode, 0)
            self.meters(**{agent: 95})
            self.assertEqual(self.run_script("--agent", agent, "--running").returncode, 3)

    def test_a_high_five_hour_window_does_not_count(self):
        now = int(time.time())
        account = dict(
            status="ok",
            updatedAt=now * 1000,
            weekly=dict(usedPercent=10, resetsAt=(now + 86400) * 1000),
            session=dict(usedPercent=99, resetsAt=(now + 3600) * 1000),
        )
        data = json.dumps({"ok": True, "result": {"rateLimits": {"codex": account}}})
        self.fake("orca", f"echo '{data}'")
        self.assertEqual(self.start("codex").returncode, 0)
        self.assertEqual(self.run_script("--agent", "codex", "--running").returncode, 0)

    def test_an_unreadable_meter_keeps_a_running_worker_and_saves_its_work(self):
        self.meters()
        for flags, keep in (((), "commit and push now"), (("--reviewer",), "report your findings")):
            run = self.run_script("--agent", "codex", "--running", *flags)
            self.assertEqual(run.returncode, 0)
            self.assertIn("again outside the agent sandbox", run.stdout)
            self.assertIn(keep, run.stdout)
        run = self.run_script("--agent", "claude", "--running")
        self.assertEqual((run.returncode, run.stdout), (0, "claude meter unreadable: go on\n"))

    def test_no_rate_limits_never_refuses_claude(self):
        for reply in ('{"ok": true, "result": {"rateLimits": null}}', '{"ok": true, "result": null}'):
            self.fake("orca", f"echo '{reply}'")
            run = self.start("claude")
            self.assertEqual(run.returncode, 0, run.stderr)

    def test_extra_usage_starts_no_codex_worker(self):
        self.meters(codex=10)
        self.fake("orca", (self.root / "orca").read_text().split("\n", 1)[1].replace(
            '"status": "ok",', '"status": "ok", "extraUsage": {},'))
        run = self.start("codex")
        self.assertEqual(run.returncode, 3, run.stdout)
        self.assertIn("extra usage reported", run.stdout)

    def test_the_cli_named_by_orca_cli_command_is_used(self):
        self.meters(codex=91)
        (self.root / "orca").rename(self.root / "orca-dev")
        self.meters(codex=10)
        run = self.run_script("--agent", "codex", cli=str(self.root / "orca-dev"))
        self.assertIn("91% used", run.stdout)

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
