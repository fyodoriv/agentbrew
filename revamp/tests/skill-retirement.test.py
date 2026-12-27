import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "skill-retirement.py"
NOW = "2026-12-26T20:00:00Z"


class RetirementTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        archive = self.home / ".agentsview"
        archive.mkdir()
        self.db = sqlite3.connect(archive / "sessions.db")
        self.addCleanup(self.db.close)
        self.db.executescript("""
            create table sessions(id text, started_at text);
            create table tool_calls(session_id text, skill_name text);
            create table messages(session_id text, role text, content text, timestamp text);
            insert into sessions values ('old','2026-11-26T10:00:00Z'), ('fresh','2026-12-26T10:00:00Z');
            insert into tool_calls values ('old','retire-me'), ('fresh','plugin:keep-used');
        """)

    def command(self, *args):
        self.db.commit()
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--as-of", NOW, *args],
            env={**os.environ, "HOME": str(self.home)},
            text=True, capture_output=True, check=False,
        )

    def inventory(self):
        skills = self.home / ".claude/skills"
        skills.mkdir(parents=True)
        receipts = {}
        for name in ["retire-me", "keep-used", "keep-guard", "retargeted", "unowned"]:
            source = self.home / "source" / name
            source.mkdir(parents=True)
            (source / "SKILL.md").touch()
            target = skills / name
            target.symlink_to(source, target_is_directory=True)
            if name != "unowned":
                receipts[str(target)] = str(source if name != "retargeted" else self.home / "other")
        (skills / "broken").symlink_to(self.home / "gone", target_is_directory=True)
        config = self.home / ".config/agentbrew"
        config.mkdir(parents=True)
        (config / "manifest.json").write_text(json.dumps({"localSkillLinks": receipts}))
        self.keep = self.home / "keep.txt"
        self.keep.write_text("keep-guard\n")

    def test_plan_keeps_used_protected_and_unowned_skills(self):
        self.inventory()
        result = self.command("plan", "--keep-file", str(self.keep))
        self.assertEqual(result.returncode, 0, result.stderr)
        plan = json.loads(result.stdout)
        self.assertEqual(plan["skillsOff"], {"retire-me": "no use in 28 days"})
        self.assertEqual(plan["baseline"], {"installed": 5, "unused": 4, "percent": 80})
        self.assertEqual(plan["projected"], {"installed": 4, "unused": 3, "percent": 75})
        self.assertEqual(self.command("baseline").stdout.strip(), "80 1")

    def test_stale_or_empty_sources_do_not_read_as_zero(self):
        self.inventory()
        self.db.execute("delete from sessions where id = 'fresh'")
        result = self.command("baseline")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def audit(self, since):
        plan = self.home / "plan.json"
        plan.write_text(json.dumps({"skillsOff": {"retire-me": "no use in 28 days"}}))
        result = self.command("audit", "--plan", str(plan), "--since", since)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_audit_waits_for_full_window_and_ignores_pre_rollout_and_other_skills(self):
        self.db.execute("insert into messages values ('old','user','/retire-me private text','2026-12-01T10:00:00Z')")
        self.db.execute("insert into messages values ('fresh','user','/retire-me-longer private text','2026-12-26T10:00:00Z')")
        self.assertEqual(self.audit("2026-12-14T10:00:00Z")["status"], "monitoring")
        self.assertEqual(self.audit("2026-12-12T10:00:00Z"), {"status": "passed", "requests": {}})

    def test_audit_counts_named_requests_and_reports_pivot_without_chat_text(self):
        self.db.executescript("""
            insert into sessions values ('after','2026-12-24T10:00:00Z');
            insert into tool_calls values ('fresh','plugin:retire-me');
            insert into messages values ('fresh','user','/retire-me private text','2026-12-26T10:00:00Z');
            insert into messages values ('after','user','/retire-me another private value','2026-12-24T10:00:00Z');
            insert into messages values ('after','assistant','/retire-me','2026-12-24T10:01:00Z');
        """)
        audit = self.audit("2026-12-12T10:00:00Z")
        self.assertEqual(audit, {"status": "pivot", "requests": {"retire-me": 2}})


if __name__ == "__main__":
    unittest.main()
