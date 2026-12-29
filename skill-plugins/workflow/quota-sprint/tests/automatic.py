"""Exercise the same pace entry point with bounded synthetic probes."""

import contextlib
import io
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from capacity import linux_only_drafts, plan
import capacity
import macos_ci
import pace
import usage
from reset_cases import ResetCases

NOW = 1800000000


class ForegroundWatch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        state = patch.object(pace, "STATE", self.root)
        state.start()
        self.addCleanup(state.stop)

    def test_signal_closes_admission_and_checkpoints_remaining_workers(self):
        def tick(dry, scheduled, stop_requested):
            self.assertEqual((dry, scheduled), (False, True))
            self.assertFalse(stop_requested())
            pace.signal.raise_signal(pace.signal.SIGTERM)
            self.assertTrue(stop_requested())

        with (
            patch.object(pace.Path, "home", return_value=self.root),
            patch.object(pace, "legacy_schedule_loaded", return_value=False),
            patch.object(pace, "pace", side_effect=tick) as cycle,
            patch.object(pace, "pause_remaining_runs") as checkpoint,
            patch.object(pace, "command") as command,
        ):
            pace.watch()
        cycle.assert_called_once()
        checkpoint.assert_called_once()
        command.assert_not_called()
        self.assertFalse((self.root / "enabled").exists())

    def test_existing_timer_blocks_foreground_watch(self):
        legacy = self.root / "Library/LaunchAgents/com.agentbrew.quota-sprint.plist"
        legacy.parent.mkdir(parents=True)
        legacy.touch()
        with (
            patch.object(pace.Path, "home", return_value=self.root),
            patch.object(pace, "pace") as cycle,
            self.assertRaisesRegex(SystemExit, "Legacy quota schedule"),
        ):
            pace.watch()
        cycle.assert_not_called()

    def test_wrong_legacy_owner_does_not_change_state_or_checkpoint(self):
        marker = self.root / "enabled"
        marker.touch()
        legacy = self.root / "Library/LaunchAgents/com.agentbrew.quota-sprint.plist"
        legacy.parent.mkdir(parents=True)
        legacy.write_text("<key>SPRINT_DIR</key><string>/other/sprint</string>")
        with (
            patch.object(pace.Path, "home", return_value=self.root),
            patch.object(pace, "command") as command,
            patch.object(pace, "pause_remaining_runs") as checkpoint,
            self.assertRaisesRegex(RuntimeError, "different sprint directory"),
        ):
            pace.schedule_off()
        command.assert_not_called()
        self.assertTrue(marker.is_file())
        checkpoint.assert_not_called()

    def test_schedule_off_clears_marker_and_calls_cli_off(self):
        state = self.root / "sprint & test"
        state.mkdir()
        marker = state / "enabled"
        marker_bytes = b"\x00enabled\r\n"
        marker.write_bytes(marker_bytes)
        legacy = self.root / "Library/LaunchAgents/com.agentbrew.quota-sprint.plist"
        legacy.parent.mkdir(parents=True)
        legacy_bytes = f"<key>SPRINT_DIR</key><string>{self.root}/sprint &amp; test</string>\r\n".encode()
        legacy.write_bytes(legacy_bytes)

        def remove(*_, **_kwargs):
            legacy.unlink()
            return ""

        with (
            patch.object(pace.Path, "home", return_value=self.root),
            patch.object(pace, "STATE", state),
            patch.object(pace, "legacy_schedule_loaded", return_value=False),
            patch.object(pace, "command", side_effect=remove) as command,
            patch.object(pace, "pause_remaining_runs") as checkpoint,
        ):
            pace.schedule_off()
        self.assertFalse(marker.exists())
        checkpoint.assert_called_once()
        command.assert_called_once_with(
            "agentbrew", "auto-sync", "quota-sprint", "off", str(state), timeout=100
        )
        backup, = (self.root / ".local/state/agentbrew/backups").iterdir()
        self.assertEqual((backup / marker.name).read_bytes(), marker_bytes)
        self.assertEqual((backup / legacy.name).read_bytes(), legacy_bytes)
        self.assertEqual(backup.stat().st_mode & 0o777, 0o700)
        self.assertEqual((backup / marker.name).stat().st_mode & 0o777, 0o600)
        self.assertEqual((backup / legacy.name).stat().st_mode & 0o777, 0o600)

    def test_schedule_off_keeps_marker_when_copy_fails(self):
        marker = self.root / "enabled"
        marker.write_bytes(b"enabled")
        with (
            patch.object(pace.Path, "home", return_value=self.root),
            patch.object(pace, "legacy_schedule_loaded", return_value=False),
            patch("shutil.copyfile", side_effect=OSError("disk full")),
            patch.object(pace, "command") as command,
            patch.object(pace, "pause_remaining_runs") as checkpoint,
            self.assertRaisesRegex(OSError, "disk full"),
        ):
            pace.schedule_off()
        self.assertEqual(marker.read_bytes(), b"enabled")
        checkpoint.assert_not_called()
        command.assert_not_called()

    def test_schedule_off_shows_the_removal_error(self):
        for error, detail in (
            (subprocess.CalledProcessError(1, ["agentbrew"], stderr="launchd denied bootout\n"), "launchd denied bootout"),
            (subprocess.TimeoutExpired(["agentbrew"], 100, stderr=b"launchd timed out\xff\n"), "launchd timed out\ufffd"),
        ):
            with self.subTest(error=type(error).__name__):
                (self.root / "enabled").touch()
                with (
                    patch.object(pace.Path, "home", return_value=self.root),
                    patch.object(pace, "legacy_schedule_loaded", return_value=False),
                    patch.object(pace, "pause_remaining_runs", side_effect=RuntimeError("Orca timed out")),
                    patch.object(pace, "command", side_effect=error),
                    self.assertRaises(RuntimeError) as raised,
                ):
                    pace.schedule_off()
                self.assertEqual(
                    str(raised.exception), f"Orca timed out\nCould not remove the legacy quota schedule: {detail}"
                )

    def test_schedule_off_removes_timer_after_failed_checkpoint(self):
        (self.root / "enabled").touch()
        calls = []

        def fail_checkpoint():
            self.assertFalse((self.root / "enabled").exists())
            calls.append("checkpoint")
            raise RuntimeError("Orca timed out")

        with (
            patch.object(pace.Path, "home", return_value=self.root),
            patch.object(pace, "legacy_schedule_loaded", return_value=False),
            patch.object(pace, "pause_remaining_runs", side_effect=fail_checkpoint),
            patch.object(pace, "command", side_effect=lambda *_, **_kwargs: calls.append("remove") or ""),
            self.assertRaisesRegex(RuntimeError, "Orca timed out"),
        ):
            pace.schedule_off()
        self.assertEqual(calls, ["checkpoint", "remove"])

    def test_schedule_off_is_noop_without_a_legacy_schedule(self):
        with (
            patch.object(sys, "argv", ["pace.py", "schedule", "off"]),
            patch.object(pace.os, "umask"),
            patch.object(pace.Path, "home", return_value=self.root),
            patch.object(pace, "legacy_schedule_loaded", return_value=False),
            patch.object(pace, "pause_remaining_runs") as checkpoint,
            patch.object(pace, "command") as command,
        ):
            pace.main()
        self.assertEqual(list(self.root.iterdir()), [])
        checkpoint.assert_not_called()
        command.assert_not_called()

    def test_watch_refuses_loaded_legacy_launchd_job(self):
        with (
            patch.object(pace.Path, "home", return_value=self.root),
            patch.object(pace, "legacy_schedule_loaded", return_value=True),
            patch.object(pace, "pace") as cycle,
            self.assertRaisesRegex(SystemExit, "Legacy quota schedule"),
        ):
            pace.watch()
        cycle.assert_not_called()

    def test_watch_retries_one_probe_failure_without_checkpointing(self):
        elapsed = 0

        def sleep(seconds):
            nonlocal elapsed
            elapsed += seconds

        def tick(*_):
            if elapsed == 0:
                raise KeyError("temporary probe failure")
            checkpoint.assert_not_called()
            pace.signal.raise_signal(pace.signal.SIGINT)

        output = io.StringIO()
        with (
            patch.object(pace, "legacy_schedule_present", return_value=False),
            patch.object(pace, "pace", side_effect=tick) as cycle,
            patch.object(pace, "pause_remaining_runs") as checkpoint,
            patch.object(pace.time, "monotonic", side_effect=lambda: elapsed),
            patch.object(pace.time, "sleep", side_effect=sleep),
            contextlib.redirect_stderr(output),
        ):
            pace.watch(1)
        self.assertEqual(cycle.call_count, 2)
        self.assertEqual(elapsed, 5)
        self.assertIn("temporary probe failure", output.getvalue())
        checkpoint.assert_called_once()

    def test_watch_exits_at_the_deadline_and_checkpoints(self):
        elapsed = 0

        def tick(_dry, _scheduled, stop_requested):
            nonlocal elapsed
            self.assertFalse(stop_requested())
            elapsed = 60
            self.assertTrue(stop_requested())

        with (
            patch.object(pace, "legacy_schedule_present", return_value=False),
            patch.object(pace, "pace", side_effect=tick) as cycle,
            patch.object(pace, "pause_remaining_runs") as checkpoint,
            patch.object(pace.time, "monotonic", side_effect=lambda: elapsed),
        ):
            pace.watch(1)
        cycle.assert_called_once()
        checkpoint.assert_called_once()

    def test_watch_checkpoints_after_the_probe_retry_fails(self):
        elapsed = 0

        def sleep(seconds):
            nonlocal elapsed
            elapsed += seconds

        with (
            patch.object(pace, "legacy_schedule_present", return_value=False),
            patch.object(pace, "pace", side_effect=ValueError("probe unavailable")) as cycle,
            patch.object(pace, "pause_remaining_runs") as checkpoint,
            patch.object(pace.time, "monotonic", side_effect=lambda: elapsed),
            patch.object(pace.time, "sleep", side_effect=sleep),
            contextlib.redirect_stderr(io.StringIO()),
            self.assertRaisesRegex(RuntimeError, "failed after one retry: probe unavailable"),
        ):
            pace.watch()
        self.assertEqual(cycle.call_count, 2)
        checkpoint.assert_called_once()

    def test_pace_rejects_unsupported_or_unbounded_nonterminal_calls(self):
        for args, reason in (
            (["schedule", "on"], "only schedule off"),
            (["watch", "--scheduled"], "watch accepts only --max-minutes"),
            (["watch", "--max-minutes", "0"], "1 to 1440 minutes"),
            (["watch"], "watch requires a foreground terminal"),
        ):
            with self.subTest(args=args):
                proc = subprocess.run(
                    [sys.executable, "-B", str(pace.SCRIPT.with_name("pace.py")), *args],
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(proc.returncode, 2, proc.stderr)
                self.assertIn(reason, proc.stderr)

    def test_watch_accepts_at_most_1440_minutes(self):
        with (
            patch.object(pace.os, "umask"),
            patch.object(pace, "watch") as watch,
            patch.object(sys, "argv", ["pace.py", "watch", "--max-minutes", "1440"]),
        ):
            pace.main()
            watch.assert_called_once_with(1440)
            watch.reset_mock()
            with (
                patch.object(sys, "argv", ["pace.py", "watch", "--max-minutes", "1441"]),
                contextlib.redirect_stderr(io.StringIO()),
                self.assertRaises(SystemExit) as raised,
            ):
                pace.main()
            self.assertEqual(raised.exception.code, 2)
            watch.assert_not_called()

    def test_watch_rejects_an_unbounded_background_terminal_job(self):
        stderr = io.StringIO()
        with (
            patch.object(sys, "argv", ["pace.py", "watch"]),
            patch.object(pace.os, "umask"),
            patch.object(sys.stdin, "isatty", return_value=True),
            patch.object(sys.stdin, "fileno", return_value=0),
            patch.object(pace.os, "tcgetpgrp", return_value=1),
            patch.object(pace.os, "getpgrp", return_value=2),
            contextlib.redirect_stderr(stderr),
            self.assertRaises(SystemExit) as error,
        ):
            pace.main()
        self.assertEqual(error.exception.code, 2)
        self.assertIn("watch requires a foreground terminal", stderr.getvalue())

    def test_ctrl_c_subprocess_checkpoints_watch(self):
        home = self.root / "home"
        home.mkdir()
        state = self.root / "state"
        run = state / "runs" / "sample@repo-1"
        worker = run / "workers" / "sample@repo-1"
        worker.mkdir(parents=True)
        worktree = self.root / "worktree"
        worktree.mkdir()
        (worker / "path").write_text(str(worktree))
        (worker / "repo").write_text("sample/repo")
        (run / "queue").write_text("sample/repo\trepo-id\t1\n")
        (run / "host").write_text("codex")
        now = int(time.time())
        (run / "reset").write_text(str(now + 3600))
        (state / "settings.json").write_text(
            json.dumps(dict(repos=[], hosts=["codex"], ci=0, review=0, host_cap=0))
        )
        stub_log = self.root / "stub.log"
        sessions = self.root / "sessions"
        sessions.mkdir()
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        account = {
            "status": "ok",
            "updatedAt": now * 1000,
            "weekly": {"usedPercent": 12, "resetsAt": (now + 3600) * 1000},
        }
        stubs = {
            "sysctl": (
                '[[ $* == "-n kern.memorystatus_level kern.memorystatus_vm_pressure_level hw.memsize" ]]\n'
                "printf '%s\\n' 75 1 17179869184\n"
            ),
            "orca": (
                'printf \'orca %s\\n\' "$*" >> "$STUB_LOG"\n'
                'if [[ $1 == agent && $2 == list ]]; then\n'
                '  printf \'{"ok":true,"result":{"truncated":false,"agents":[{"kind":"chat","agent":"codex","state":"working","worktreeId":"wt::%s","orcaSessionId":"sess-1","lastAssistantMessage":"Working"}]}}\\n\' "$STUB_WORKTREE"\n'
                'elif [[ $1 == agent && $2 == models ]]; then\n'
                '  echo \'{"result":{"models":[]}}\'\n'
                'elif [[ $1 == agent && $2 == send ]]; then\n'
                '  echo \'{"ok":true,"result":{"requestId":"req-1"}}\'\n'
                'elif [[ $1 == account && $2 == list ]]; then\n'
                '  printf "%s\\n" "$STUB_ACCOUNT"\n'
                'elif [[ $1 == repo && $2 == list ]]; then\n'
                '  echo \'{"result":{"repos":[]}}\'\n'
                'else\n'
                '  echo \'{"ok":false}\'\n'
                'fi\n'
            ),
            "gh": (
                'printf \'gh %s\\n\' "$*" >> "$STUB_LOG"\n'
                'if [[ $1 == api && $2 == rate_limit ]]; then\n'
                '  echo \'{"resources":{"core":{"remaining":4999,"reset":1800003600}}}\'\n'
                'else\n'
                '  echo \'[]\'\n'
                'fi\n'
            ),
            "launchctl": 'printf \'launchctl %s\\n\' "$*" >> "$STUB_LOG"\nexit 113\n',
        }
        for name, body in stubs.items():
            script = bin_dir / name
            script.write_text("#!/usr/bin/env bash\nset -euo pipefail\n" + body)
            script.chmod(0o755)
        env = {
            key: value
            for key, value in os.environ.items()
            if key not in {"BASH_ENV", "ENV", "SPRINT_DIR", "ORCA_CLI_COMMAND"}
        }
        env.update(
            HOME=str(home),
            SPRINT_DIR=str(state),
            STUB_ACCOUNT=json.dumps(
                {"ok": True, "result": {"rateLimits": {"codex": account}}}
            ),
            STUB_LOG=str(stub_log),
            STUB_WORKTREE=str(worktree),
            CODEX_SESSIONS=str(sessions),
            PATH=f"{bin_dir}:{env.get('PATH', '/usr/bin:/bin')}",
        )
        proc = subprocess.Popen(
            ["bash", str(pace.SCRIPT), "watch", "--max-minutes", "2"],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            start_new_session=True,
        )

        def stop_proc():
            with contextlib.suppress(ProcessLookupError):
                if proc.poll() is None:
                    os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=5)

        self.addCleanup(proc.stdout.close)
        self.addCleanup(stop_proc)
        deadline = time.monotonic() + 15
        while not (state / "samples.json").exists():
            if proc.poll() is not None:
                self.fail(f"watch exited early: {proc.stdout.read()}")
            if time.monotonic() >= deadline:
                self.fail("watch did not finish its first pace cycle")
            time.sleep(0.05)
        self.assertFalse((worker / "paused").exists(), "Worker paused before Ctrl-C")
        os.killpg(proc.pid, signal.SIGINT)
        out, _ = proc.communicate(timeout=15)
        self.assertEqual(proc.returncode, 0, out)
        self.assertIn("Verify worker stop receipts for: sample@repo-1", out)
        self.assertEqual((worker / "paused").read_text().strip(), "req-1")
        calls = stub_log.read_text()
        self.assertEqual(calls.count("orca agent send sess-1 Checkpoint now."), 1)
        self.assertNotIn("worktree create", calls)

    def test_failed_checkpoint_does_not_skip_other_runs(self):
        first, second = self.root / "first", self.root / "second"
        with (
            patch.object(pace, "runs", return_value=[first, second]),
            patch.object(pace, "lifecycle", side_effect=[OSError(), None]) as checkpoint,
            self.assertRaisesRegex(RuntimeError, "first"),
        ):
            pace.pause_remaining_runs()
        self.assertEqual(
            [call.args for call in checkpoint.call_args_list],
            [(first, "pause"), (second, "pause")],
        )


class Admission(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.rows = [
            usage.window("codex", n, "fixture", 12, NOW + seconds, NOW)
            for n, seconds in (("weekly", 302400), ("5-hour", 9000))
        ]
        self.system = dict(
            available=1000,
            total=1000,
            pressure=1,
            cost={"codex": 10},
            cores=100,
            load=0,
        )
        self.conf = dict(hosts=["codex"], ci=90, review=90, host_cap=90)
        self.tasks = [("sample/repo", "repo", i + 1) for i in range(90)]
        self.waiting = self.green = 0
        self.prior = {}
        self.active = 1
        self.work_error = None
        self.models = ["claude-opus-5-6", "claude-sonnet-5-6"]
        self.config = {}
        self.config_error = None
        self.installed = True
        self.lifecycle_effect = None

    def check(self, dry=True):
        (self.root / "settings.json").write_text(json.dumps(self.conf))
        samples = {
            r["window"]: dict(
                r, stamp=NOW - 600, used=self.prior.get(r["window"], 10), active=self.active
            )
            for r in self.rows
        }
        (self.root / "samples.json").write_text(json.dumps({"codex": samples}))
        output = io.StringIO()
        agents = {
            "result": {
                "agents": [{"agent": "codex", "state": "working"}] * self.active,
                "truncated": False,
            }
        }
        models = {"result": {"models": [{"id": i} for i in self.models]}}

        rows = [{"key": k, "value": v} for k, v in self.config.items()]

        def fake(*args, **_):
            if args[0] == "agentbrew":
                if self.config_error:
                    raise self.config_error
                return json.dumps({"settings": rows})
            return json.dumps(models if "models" in args else agents)
        with (
            patch.object(pace, "STATE", self.root),
            patch.object(pace.Path, "home", return_value=self.root),
            patch.object(pace.time, "time", return_value=NOW),
            patch.object(pace, "mac_queue", return_value=(self.waiting, 5)),
            patch.object(pace, "jobs_per_push", return_value=0),
            patch.object(pace, "machine", return_value=self.system),
            patch.object(pace, "command", side_effect=fake),
            patch.object(pace.shutil, "which", side_effect=lambda name: name if self.installed else None),
            patch.object(
                pace,
                "work",
                return_value=(self.tasks, self.waiting, self.green),
                side_effect=self.work_error,
            ),
            patch.object(pace, "orca_accounts", return_value={}),
            patch.object(pace, "read", return_value=self.rows),
            patch.object(
                pace, "lifecycle", side_effect=self.lifecycle_effect
            ) as launch,
            contextlib.redirect_stdout(output),
        ):
            self.launch = launch
            pace.pace(dry, False)
            if dry or not (self.root / "enabled").exists():
                launch.assert_not_called()
        self.actions = [c.args[1] for c in launch.call_args_list]
        return output.getvalue()

    def test_early_target_preserves_real_reset_and_bank_credits(self):
        file = self.root / ".local/state/agentbrew/quota-sprint/next-reset.json"
        file.parent.mkdir(parents=True)
        for kind, ready, target in (
            ("regular", NOW + 60480, 85.5),
            ("regular", NOW + 500000, 47.5),
            ("regular", NOW - 21600, 47.5),
            ("banked", None, 47.5),
        ):
            answer = dict(state="announced", reset_type=kind, ready=ready,
                          announced_at=NOW - 43200)
            if ready is None:
                del answer["ready"]
            saved = json.dumps(dict(looks=[], checked=NOW, answer=answer))
            file.write_text(saved)
            output = self.check()
            self.assertIn(f"target={target}% reset={NOW + 302400}", output)
            self.assertEqual("unconfirmed" in output, ready == NOW - 21600)
            self.assertEqual(file.read_text(), saved)

    def test_reaped_task_leaves_slot_for_next_task(self):
        (self.root / "enabled").touch()
        self.tasks = self.tasks[:2]
        self.conf["review"] = 1
        runs = self.root / "runs"
        old = runs / "sample@repo-1"
        worker = old / "workers" / old.name
        worker.mkdir(parents=True)
        (worker / "reaped").write_text("finished")
        (old / "reset").write_text(str(NOW))
        (old / "queue").write_text("sample/repo\trepo\t1\n")

        self.check(False)

        self.assertEqual(self.actions, ["launch"])
        self.assertEqual((runs / "sample@repo-2" / "queue").read_text(), "sample/repo\trepo\t2\n")
        self.assertEqual((worker / "reaped").read_text(), "finished")

    def due_run(self, name):
        run = self.root / "runs" / name
        (run / "workers" / name).mkdir(parents=True)
        (run / "reset").write_text(str(NOW))
        (run / "queue").write_text("")
        return run

    def test_failed_pause_for_one_run_does_not_stop_the_others(self):
        # #1879: a run whose sprint call fails must not skip later runs.
        (self.root / "enabled").touch()
        self.tasks = []
        a, b = self.due_run("sample@repo-1"), self.due_run("sample@repo-2")

        def effect(run, action):
            if run == a:
                raise pace.subprocess.CalledProcessError(1, "sprint.sh")

        self.lifecycle_effect = effect
        with self.assertRaises(pace.subprocess.SubprocessError):
            self.check(False)
        self.assertIn(("pause", b), [(x.args[1], x.args[0]) for x in self.launch.call_args_list])
        self.assertIn(("reap", b), [(x.args[1], x.args[0]) for x in self.launch.call_args_list])

    def test_usage_history_keeps_35_days_of_known_readings(self):
        # #2027: weekly model reports need a meter reading for every hour.
        history = self.root / "usage-history.tsv"
        old = f"{NOW - 35 * 86400 - 1}\tcodex\tweekly\t1\t{NOW}\n"
        kept = f"{NOW - 35 * 86400}\tcodex\tweekly\t2\t{NOW}\n"
        history.write_text(old + kept + "garbage\n")
        self.rows.append(usage.window("codex", "monthly", "fixture", stamp=NOW))
        self.check()
        self.assertEqual(history.read_text(), old + kept + "garbage\n")
        (self.root / "enabled").touch()
        self.tasks = []
        self.check(False)
        self.check(False)
        self.assertEqual(
            history.read_text(),
            kept
            + f"{NOW}\tcodex\tweekly\t12\t{NOW + 302400}\n"
            + f"{NOW}\tcodex\t5-hour\t12\t{NOW + 9000}\n",
        )

    def test_behind(self):
        self.assertIn("workers=10", self.check())
        self.assertFalse((self.root / "runs").exists())

    def test_reassign_to_host_with_more_room_after_each_admission(self):
        limits = {"codex": {"usage": 4}, "kimi": {"usage": 4}}
        samples = {h: {"weekly": {"target": 50, "used": 10, "rate": 1}} for h in limits}
        self.system["cost"]["kimi"] = 10
        self.assertEqual(
            pace.allocate(
                limits, samples, self.system, {"codex": 40, "kimi": 39}, 3, 3
            ),
            ["codex", "kimi", "codex"],
        )

    def handoff_fixture(self, claude_used):
        # #1825: claude near its limit, codex and kimi below 95%, 5 slots.
        hosts = ("claude", "codex", "kimi")
        limits = {h: {"usage": 5} for h in hosts}
        samples = {
            h: {"weekly": {"target": 50, "used": 10, "rate": 0.01}} for h in hosts
        }
        samples["claude"]["weekly"].update(target=95, used=claude_used)
        self.system["cost"].update(claude=10, kimi=10)
        ranking = {"claude": 95 - claude_used, "codex": 40, "kimi": 39}
        return pace.allocate(limits, samples, self.system, ranking, 5, 5)

    def test_handoff_keeps_at_most_a_fifth_on_a_near_limit_host(self):
        result = self.handoff_fixture(96)
        self.assertEqual(result.count("claude"), 1)
        self.assertGreaterEqual(result.count("codex") + result.count("kimi"), 4)

    def test_handoff_share_rounds_down_with_few_slots(self):
        hosts = ("claude", "codex")
        limits = {h: {"usage": 5} for h in hosts}
        samples = {h: {"weekly": {"target": 50, "used": 10, "rate": 0.01}} for h in hosts}
        samples["claude"]["weekly"]["used"] = 96
        self.system["cost"]["claude"] = 10
        result = pace.allocate(limits, samples, self.system, {"claude": -1, "codex": 40}, 4, 4)
        self.assertEqual(result, ["codex"] * 4)

    def test_near_limit_host_admits_until_hard_stop(self):
        # Weekly at 96%, an hour to reset, a slow measured rate: handoff room.
        row = usage.window("claude", "weekly", "fixture", 96, NOW + 3600, NOW)
        prior = dict(row, stamp=NOW - 900, used=95.99, active=1)
        limits, _ = plan("claude", [row], {"weekly": prior}, 1, NOW, self.system, 6, 10, 10, 90)
        self.assertGreater(limits["usage:weekly"], 0)
        for used in (99.5, 99):
            with self.subTest(used=used):
                row = usage.window("claude", "weekly", "fixture", used, NOW + 3600, NOW)
                prior = dict(row, stamp=NOW - 900, used=used - 0.01, active=1)
                limits, _ = plan("claude", [row], {"weekly": prior}, 1, NOW, self.system, 6, 10, 10, 90)
                self.assertEqual(limits["usage:weekly"], 0)

    def test_near_limit_host_stops_when_projection_crosses_100_before_reset(self):
        # 96% with six days left: even one worker would cross 100% first.
        row = usage.window("claude", "weekly", "fixture", 96, NOW + 518400, NOW)
        prior = dict(row, stamp=NOW - 900, used=95.99, active=1)
        limits, _ = plan("claude", [row], {"weekly": prior}, 1, NOW, self.system, 6, 10, 10, 90)
        self.assertEqual(limits["usage:weekly"], 0)
        self.assertTrue(capacity.hard_stop(row, 1, NOW))

    def test_running_workers_keep_running_until_hard_stop(self):
        (self.root / "enabled").touch()
        run = self.root / "runs" / "sample@repo-999"
        (run / "workers" / "sample@repo-999").mkdir(parents=True)
        (run / "queue").write_text("sample/repo\trepo\t999\n")
        (run / "host").write_text("codex")
        (run / "reset").write_text(str(NOW + 3600))
        self.tasks = []
        self.rows[1].update(used=96, reset=NOW + 1800)
        self.prior = {"5-hour": 95.99}
        output = self.check(False)
        self.assertIn("handoff codex>=95: codex=0", output)
        self.assertNotIn("pause", self.actions)
        self.assertIn("tick", self.actions)
        self.rows[1]["used"] = 99.5
        self.prior = {"5-hour": 99.49}
        self.check(False)
        self.assertIn("pause", self.actions)

    def test_damaged_reset_state_cannot_prevent_pause(self):
        (self.root / "enabled").touch()
        run = self.root / "runs" / "sample@repo-999"
        (run / "workers" / run.name).mkdir(parents=True)
        (run / "queue").write_text("sample/repo\trepo\t999\n")
        (run / "host").write_text("codex")
        (run / "reset").write_text(str(NOW + 3600))
        self.tasks = []
        self.rows[1]["used"] = 99.5
        file = self.root / ".local/state/agentbrew/quota-sprint/next-reset.json"
        file.parent.mkdir(parents=True)
        for data in ({"looks": [], "answer": None}, {"looks": None}, []):
            with self.subTest(data=data):
                file.write_text(json.dumps(data))
                self.check(True)
                self.check(False)
                self.assertIn("pause", self.actions)
        with patch.object(pace.next_reset, "check", side_effect=RuntimeError("reader")):
            self.check(False)
            self.assertIn("pause", self.actions)

    def test_backlog_failure_still_pauses_and_saves_check(self):
        (self.root / "enabled").touch()
        run = self.root / "runs" / "sample@repo-999"
        (run / "workers" / run.name).mkdir(parents=True)
        (run / "queue").write_text("sample/repo\trepo\t999\n")
        (run / "host").write_text("codex")
        (run / "reset").write_text(str(NOW + 3600))
        self.active = 2
        self.rows[1].update(used=97, reset=NOW + 1800)
        self.prior = {"5-hour": 93}
        self.work_error = subprocess.CalledProcessError(1, ["gh"])

        output = self.check(False)

        self.assertEqual(self.actions, ["reap", "pause"])
        self.assertIn("Backlog unavailable. Launched 0 workers.", output)
        samples = json.loads((self.root / "samples.json").read_text())
        self.assertEqual(samples["checked"], NOW)
        self.assertAlmostEqual(samples["codex"]["5-hour"]["rate"], 0.2)
        self.assertEqual(sorted((self.root / "runs").iterdir()), [run])
        with (
            patch.object(pace, "STATE", self.root),
            patch.object(pace.time, "time", return_value=NOW + 60),
            patch.object(pace, "lifecycle") as lifecycle,
            patch.object(pace, "read") as read,
            patch.object(pace, "work") as work,
        ):
            pace.pace(False, True)
        lifecycle.assert_not_called()
        read.assert_not_called()
        work.assert_not_called()

    def test_hard_stop(self):
        row = dict(used=96, rate=0.001, reset=NOW + 1800)
        self.assertFalse(capacity.hard_stop(row, 1, NOW))
        self.assertTrue(capacity.hard_stop(dict(row, used=99), 1, NOW))
        self.assertTrue(capacity.hard_stop(dict(row, rate=0.2), 1, NOW))
        # Below 95% a long horizon does not pause; only the next tick counts.
        self.assertFalse(capacity.hard_stop(dict(row, used=60, reset=NOW + 259200), 5, NOW))
        self.assertTrue(capacity.hard_stop(dict(row, used=94, rate=0.2), 2, NOW))

    def test_orca_weekly_reset_jitter(self):
        row = usage.window("claude", "weekly", "Orca account", 34, NOW + 86400, NOW)
        prior = dict(row, reset=row["reset"] - 1, stamp=NOW - 780, used=33, active=9)
        plan("claude", [row], {"weekly": prior}, 9, NOW, self.system, 6, 10, 10, 6)
        self.assertAlmostEqual(row["rate"], 1 / (13 * 9))

    def test_rate_while_worker_count_changes(self):
        # 86% weekly target, as in the 2026-12-12 field run (#1808).
        row = usage.window("claude", "weekly", "fixture", 50, NOW + 57297, NOW)
        prior = dict(row, stamp=NOW - 900, used=49.9, active=15)
        limits, _ = plan(
            "claude", [row], {"weekly": prior}, 14, NOW, self.system, 6, 10, 10, 90
        )
        self.assertAlmostEqual(row["rate"], 0.1 / (15 * 14.5))
        self.assertEqual(row["measured"], NOW)
        self.assertGreater(limits["usage:weekly"], 0)

    def test_no_rate_without_workers_or_old_sample(self):
        row = usage.window("codex", "weekly", "fixture", 50, NOW + 57297, NOW)
        for past_active, active in ((0, 0), (None, 3)):
            with self.subTest(past_active=past_active, active=active):
                prior = dict(row, stamp=NOW - 900, used=49.9, active=past_active)
                plan("codex", [row], {"weekly": prior}, active, NOW, self.system, 6, 10, 10, 90)
                self.assertIsNone(row["rate"])

    def test_claude_weekly_field_rate_before_first_measurement(self):
        rows = [
            usage.window("claude", n, "fixture", 50, NOW + s, NOW)
            for n, s in (("weekly", 57297), ("5-hour", 9000))
        ]
        limits, _ = plan("claude", rows, {}, 0, NOW, self.system, 6, 10, 10, 90)
        self.assertEqual(rows[0]["rate"], 0.00616)
        self.assertEqual(rows[0]["measured"], 0)
        self.assertGreater(limits["usage:weekly"], 0)
        self.assertIsNone(rows[1]["rate"])

    def test_off(self):
        self.assertIn("Launched 0", self.check(False))

    def test_ahead(self):
        self.rows[0]["used"] = 50
        self.assertIn("binding=usage:weekly workers=0", self.check())

    def test_short_window_cap_and_pause(self):
        self.rows[1]["used"] = 95
        self.assertIn("workers=0", self.check())
        self.rows[1].update(used=12, reset=NOW + 300)
        self.assertIn("workers=0", self.check())

    def test_limits(self):
        for key in ("machine", "ci", "review", "backlog", "host"):
            with self.subTest(key=key):
                self.setUp()
                if key == "machine":
                    self.system["pressure"] = 2
                if key == "ci":
                    self.waiting = 90
                if key == "review":
                    self.green = 90
                if key == "backlog":
                    self.tasks = []
                if key == "host":
                    self.conf["host_cap"] = 1
                self.assertIn("binding=" + key + " workers=0", self.check())

    def test_admitted_once(self):
        self.tasks = self.tasks[:1]
        (self.root / "enabled").touch()
        self.assertIn("workers=1", self.check(False))
        with patch.object(pace, "STATE", self.root):
            run = next((self.root / "runs").iterdir())
            self.assertEqual((run / "host").read_text(), "codex")

    def test_skipped_issue_can_retry_but_uncertain_create_cannot(self):
        self.tasks = self.tasks[:1]
        (self.root / "enabled").touch()
        self.check(False)
        run = self.root / "runs" / "sample@repo-1"
        self.assertEqual(self.actions, ["launch"])
        samples = json.loads((self.root / "samples.json").read_text())
        self.assertEqual(samples["admitted"], 0)

        def lose_create_receipt(path, action):
            if action == "launch":
                (path / "workers" / path.name).mkdir()
                raise subprocess.CalledProcessError(1, "sprint.sh")

        self.lifecycle_effect = lose_create_receipt
        with self.assertRaises(subprocess.CalledProcessError):
            self.check(False)
        self.assertEqual(self.launch.call_args_list[-1].args, (run, "launch"))
        samples = json.loads((self.root / "samples.json").read_text())
        self.assertEqual(samples["admitted"], NOW)

        self.check(False)
        self.assertNotIn("launch", self.actions)

    def test_skipped_issue_leaves_its_slot_for_the_next_issue(self):
        (self.root / "enabled").touch()
        self.tasks = [("sample/repo", "repo", number) for number in (41, 42)]
        self.conf["review"] = 1

        def skip_first_issue(run, action):
            if action == "launch" and run.name == "sample@repo-42":
                (run / "workers" / run.name).mkdir()

        self.lifecycle_effect = skip_first_issue
        self.check(False)

        runs = self.root / "runs"
        self.assertEqual(
            [call.args for call in self.launch.call_args_list],
            [(runs / "sample@repo-41", "launch"), (runs / "sample@repo-42", "launch")],
        )
        self.assertFalse((runs / "sample@repo-41/workers/sample@repo-41").exists())
        self.assertTrue((runs / "sample@repo-42/workers/sample@repo-42").is_dir())

    def claude(self, used):
        # Weekly reset 57297 s away puts the pace line at 86%.
        self.rows = [usage.window("claude", "weekly", "fixture", used, NOW + 57297, NOW)]
        self.conf["hosts"] = ["claude"]
        self.system["cost"] = {"claude": 10}

    def launched(self):
        self.tasks = self.tasks[:1]
        (self.root / "enabled").touch()
        output = self.check(False)
        return output, next((self.root / "runs").iterdir())

    def test_claude_behind_pace_still_gets_the_implementer_model(self):
        self.claude(10)
        output, run = self.launched()
        self.assertIn("claude model=claude-sonnet-5-6 effort=medium", output)
        self.assertEqual((run / "model").read_text(), "claude-sonnet-5-6")
        self.assertEqual((run / "effort").read_text(), "medium")

    def test_claude_takes_the_configured_model_and_effort(self):
        self.claude(10)
        self.config = dict(implementerModel="claude-custom-1", implementerEffort="low")
        self.models.append("claude-custom-1")
        _, run = self.launched()
        self.assertEqual((run / "model").read_text(), "claude-custom-1")
        self.assertEqual((run / "effort").read_text(), "low")

    def test_claude_start_beside_an_earlier_run_keeps_the_configured_pair(self):
        # #2482 review: an earlier run's queue row overwrote the model settings.
        self.claude(10)
        self.config = dict(implementerModel="claude-custom-1", implementerEffort="low")
        self.models.append("claude-custom-1")
        old = self.due_run("sample@repo-999")
        (old / "queue").write_text("sample/repo\trepo\t999\n")
        (old / "reset").write_text(str(NOW + 3600))
        (old / "host").write_text("claude")
        self.tasks = self.tasks[:1]
        (self.root / "enabled").touch()
        self.check(False)
        new = self.root / "runs" / "sample@repo-1"
        self.assertEqual((new / "model").read_text(), "claude-custom-1")
        self.assertEqual((new / "effort").read_text(), "low")

    def test_missing_agentbrew_uses_the_defaults_and_says_so_once(self):
        self.claude(10)
        self.config_error = FileNotFoundError("agentbrew")
        output, run = self.launched()
        self.assertEqual(output.count("using the defaults"), 1)
        self.assertEqual((run / "model").read_text(), "claude-sonnet-5-6")

    def test_hosts_follow_implementer_agents_and_skip_unmetered_ones(self):
        del self.conf["hosts"]
        self.config = dict(implementerAgents="gemini,codex")
        output = self.check()
        self.assertIn("gemini skipped: quota-sprint has no usage reader for it", output)
        self.assertIn("codex RSS=", output)
        self.assertNotIn("claude ", output)

    def test_host_that_is_not_installed_is_skipped(self):
        self.installed = False
        output = self.check()
        self.assertEqual(output.count("codex skipped: not installed"), 1)
        self.assertIn("workers=0", output)

    def test_signed_out_host_is_skipped(self):
        self.rows = [usage.window("codex", n, "fixture") for n in ("weekly", "5-hour")]
        output = self.check()
        self.assertEqual(output.count("codex skipped: not signed in"), 1)
        self.assertIn("workers=0", output)

    def test_claude_without_a_listed_model_admits_nothing(self):
        self.claude(50)
        self.models = []
        output = self.check()
        self.assertIn("(not listed by Orca)", output)
        self.assertIn("binding=verified Claude model workers=0", output)

    def test_extra_billing(self):
        self.rows[0]["reason"] = "credits or overage"
        self.assertIn("workers=0", self.check())


class MacQueue(unittest.TestCase):
    def test_changed_draft_workflows(self):
        job = {
            "runs-on": "macos-latest",
            "if": "(github.event_name != 'pull_request' || !github.event.pull_request.draft) && !inputs.probe",
        }
        workflow = {
            "on": {"pull_request": None, "push": {"branches": ["main"]}},
            "jobs": {"smoke": job},
        }
        self.assertTrue(linux_only_drafts(workflow))
        job["if"] += " || always()"
        self.assertFalse(linux_only_drafts(workflow))
        job["runs-on"] = "ubuntu-latest"
        self.assertTrue(linux_only_drafts(workflow))

    def test_draft_linux_runner_and_required_event_guards(self):
        job = {"runs-on": "${{ github.event_name == 'pull_request' && 'ubuntu-latest' || 'macos-latest' }}"}
        flow = {"on": ["pull_request"], "jobs": {"test": job}}
        self.assertTrue(linux_only_drafts(flow))
        flow["on"] = ["push"]
        self.assertFalse(linux_only_drafts(flow))
        flow["on"] = ["pull_request"]
        job["runs-on"] = "macos-latest"
        job["if"] = "github.event_name != 'pull_request' && (inputs.test || inputs.probe)"
        self.assertTrue(linux_only_drafts(flow))
        job["if"] += " || (inputs.override)"
        self.assertFalse(linux_only_drafts(flow))
        job["if"] = "(github.event_name != 'pull_request' || !github.event.pull_request.draft) && github.event.schedule != '53 6 * * 0'"
        self.assertTrue(linux_only_drafts(flow))

    def test_hosted_os_labels_and_job_states(self):
        jobs = [
            {"labels": ["macos-15"], "status": "queued"},
            {"labels": ["macos-latest"], "status": "in_progress"},
            {"labels": ["ubuntu-latest"], "status": "queued"},
            {"labels": ["self-hosted", "macOS"], "status": "queued"},
        ]
        self.assertEqual(
            macos_ci.count_jobs([j for j in jobs if macos_ci.hosted_mac(j)]), (1, 1)
        )
        with self.assertRaises(ValueError):
            macos_ci.hosted_mac({"labels": [], "status": "queued"})


class Readers(unittest.TestCase):
    def test_kimi_leap_day(self):
        reset = 1835444880  # 2028-02-29 13:48 UTC
        rows = usage.parse_kimi(
            "5-hour: 80% quota left; resets Tue Feb 29 13:48 UTC\n"
            "Monthly: 70% quota left; resets Tue Feb 29 13:48 UTC",
            reset - 3600,
        )
        self.assertEqual(
            [(r["used"], r["reset"]) for r in rows[:2]],
            [(20, reset), (30, reset)],
        )

    def test_kimi(self):
        now = 1797082287
        rows = usage.parse_kimi(
            "Weekly: no weekly limit reported for this plan\n5-hour: 84/100 quota units left (84.38%); resets Sat Dec 12 15:48 UTC\nMonthly: 77.55% quota left; resets Fri Jan 8 21:48 UTC",
            now,
        )
        self.assertEqual(
            [(r["used"], r["reset"]) for r in rows],
            [(15.62, 1797090480), (22.45, 1799444880)],
        )
        self.assertTrue(all(r["reason"] for r in usage.parse_kimi("", now)))

    def test_orca_primary_and_billing(self):
        account = {
            "status": "ok",
            "updatedAt": NOW * 1000,
            "weekly": {"usedPercent": 33, "resetsAt": (NOW + 80000) * 1000},
            "session": None,
            "extraUsage": None,
        }
        for host in ("claude", "codex"):
            rows = usage.read(host, {host: account}, NOW)
            self.assertEqual(
                [(r["source"], r["used"], r["reset"]) for r in rows],
                [("Orca account", 33, NOW + 80000)],
            )
        account["session"] = {"usedPercent": 95, "resetsAt": (NOW + 600) * 1000}
        self.assertEqual(usage.account_rows("claude", account, NOW)[1]["used"], 95)
        account["extraUsage"] = {}
        self.assertTrue(
            all(
                r["reason"] == "extra usage reported"
                for r in usage.account_rows("claude", account, NOW)
            )
        )
        self.assertIsNotNone(usage.read("claude", {}, NOW)[0]["reason"])

    def test_codex(self):
        with (
            tempfile.TemporaryDirectory() as root,
            patch.dict(os.environ, CODEX_SESSIONS=root),
        ):
            self.assertTrue(all(r["reason"] for r in usage.codex()))
            day = Path(root) / "2027/01/15"
            day.mkdir(parents=True)
            (day / "session.jsonl").write_text(
                json.dumps(
                    {
                        "timestamp": "2027-01-15T08:00:00Z",
                        "rate_limits": {
                            "primary": {
                                "window_minutes": 300,
                                "resets_at": NOW,
                                "used_percent": 23,
                            },
                            "secondary": {
                                "window_minutes": 10080,
                                "resets_at": NOW,
                                "used_percent": 30,
                            },
                        },
                    }
                )
            )
            self.assertEqual([r["used"] for r in usage.codex()], [23, 30])


class Lifecycle(unittest.TestCase):
    def run_failing(self, action):
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / "sprint.sh"
            script.write_text("exit 1\n")
            with patch.object(pace, "SCRIPT", script):
                pace.lifecycle(Path(tmp), action)

    def test_failed_actions_raise_for_contain_to_record(self):
        for action in ("pause", "tick", "reap"):
            with self.assertRaises(pace.subprocess.CalledProcessError):
                self.run_failing(action)

    def test_contain_pauses_the_other_runs_after_one_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / "sprint.sh"
            script.write_text('[ "$(basename "$SPRINT_DIR")" = bad ] && exit 1\nexit 0\n')
            runs = [Path(tmp) / "bad", Path(tmp) / "good"]
            failed = []
            with patch.object(pace, "SCRIPT", script), contextlib.redirect_stdout(io.StringIO()):
                pace.contain(runs, "pause", failed)
            self.assertEqual(failed, ["bad"])


class TimedOutSprintCall(unittest.TestCase):
    def test_timeout_releases_the_sprint_lock(self):
        # #1879: SIGKILL skipped the EXIT trap, so lock/ blocked every later call.
        with tempfile.TemporaryDirectory() as tmp:
            temp = Path(tmp)
            (temp / "bin").mkdir()
            slow = temp / "bin" / "orca"
            # The killed call leaves its timeout child behind, and that child holds
            # the test's pipes open until it ends, so keep the delay short.
            slow.write_text("#!/usr/bin/env bash\nexec sleep 4\n")
            slow.chmod(0o755)
            run = temp / "run"
            run.mkdir()
            (run / "reset").write_text(str(NOW + 9999))
            env = dict(os.environ, PATH=f"{temp / 'bin'}:{os.environ['PATH']}")
            # The host BASH_ENV can shim timeout and hide the stub's delay.
            env = {k: v for k, v in env.items() if k not in ("BASH_ENV", "ENV", "ORCA_CLI_COMMAND")}
            with patch.dict(os.environ, env, clear=True):
                with self.assertRaises(pace.subprocess.TimeoutExpired):
                    pace.lifecycle(run, "pause", timeout=1, grace=1)
                self.assertFalse((run / "lock").exists())
                # The next call must not fail with "mkdir: lock: File exists".
                slow.write_text("#!/usr/bin/env bash\necho '{\"result\":{\"agents\":[]}}'\n")
                pace.lifecycle(run, "pause", timeout=30)


if __name__ == "__main__":
    unittest.main()
