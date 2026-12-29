import io
import json
import os
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import next_reset as reset


class ResetCases(unittest.TestCase):
    def setUp(self):
        self.status = json.loads(
            Path(__file__).with_name("reset_status.json").read_text()
        )
        self.now = reset.epoch("2027-01-13T14:00:00Z")
        self.history = {
            "data": [
                {
                    "reset_type": "regular",
                    "announced_at": f"2027-01-{day:02}T{hour}:21:00Z",
                }
                for day, hour in zip(range(12, 6, -1), [23, 23, 22, 23, 23, 16])
            ]
        }

    def test_ready_is_earliest_recent_clock_on_announced_day(self):
        answer = reset.parse(self.status, self.history, self.now)
        self.assertEqual(answer["state"], "announced")
        self.assertEqual(answer["ready"], reset.epoch("2027-01-13T22:21:00Z"))

    def test_banked_hint_none_and_no_date(self):
        data = self.status["data"]
        event = data["scheduled_reset"]
        event["scheduled_for"] = None
        self.assertNotIn("ready", reset.parse(self.status, None, self.now))
        event["reset_type"] = "banked"
        answer = reset.parse(self.status, None, self.now)
        self.assertIn("banked", reset.line(answer))
        self.assertNotIn("ready", answer)
        data["scheduled_reset"] = None
        self.assertEqual(reset.parse(self.status, None, self.now)["state"], "none")
        data["active_watch"] = dict(
            event, observed_at=event["announced_at"], expires_at="2027-01-14T12:00:00Z"
        )
        hint = reset.parse(self.status, None, self.now)
        self.assertEqual(hint["state"], "hint")
        self.assertEqual(reset.line(hint), "")

    def test_pacific_clock_across_new_york_midnight(self):
        self.history["data"][0]["announced_at"] = "2027-01-12T05:30:00Z"
        answer = reset.parse(self.status, self.history, self.now)
        self.assertEqual(answer["ready"], reset.epoch("2027-01-13T22:21:00Z"))
        self.history["data"] = self.history["data"][:1]
        answer = reset.parse(self.status, self.history, self.now)
        self.assertEqual(answer["ready"], reset.epoch("2027-01-14T05:30:00Z"))

    def test_late_announcement_keeps_only_day(self):
        self.status["data"]["scheduled_reset"]["announced_at"] = "2027-01-13T23:00:00Z"
        now = reset.epoch("2027-01-14T05:00:00Z")
        answer = reset.parse(self.status, self.history, now)
        self.assertNotIn("ready", answer)
        notice = reset.line(reset.describe({"checked": now, "answer": answer}, now))
        self.assertIn("2027-01-13", notice)
        self.assertNotIn("unconfirmed", notice)

    def test_retry_is_bounded(self):
        for delay in ("99999999999999999", "Fri, 01 Jan 2100 00:00:00 GMT"):
            self.assertEqual(reset.retry_after(delay, self.now), self.now + reset.DAY)

    def test_load_discards_corrupt_fields(self):
        with tempfile.TemporaryDirectory() as root:
            file = Path(root) / "cache"
            for data in (
                {"looks": [], "answer": None},
                {"looks": None},
                [],
                {"looks": [], "events": [None]},
            ):
                file.write_text(json.dumps(data))
                self.assertEqual(reset.load(file), {"looks": []})

    def weekly_rollover(self):
        ready = self.now + 8 * 3600
        end = self.now + 2 * 3600
        answer = reset.parse(self.status, self.history, self.now)
        answer["ready"] = ready
        cache = {
            "looks": [],
            "answer": answer,
            "checked": self.now,
            "notices": {
                str(answer["announced_at"]): {"ready": ready, "seen": self.now}
            },
        }
        reset.observe(cache, [dict(self.row(60), reset=end)], self.now)
        reset.observe(
            cache,
            [dict(self.row(1), stamp=end + 60, reset=end + 7 * reset.DAY - 1)],
            end + 60,
        )
        return cache

    def test_weekly_rollover_preserves_announcement(self):
        cache = self.weekly_rollover()
        result = reset.describe(cache, self.now + 2 * 3600 + 60)
        self.assertEqual(result["state"], "announced")
        self.assertEqual(result["target"], self.now + 8 * 3600)

    def test_report_distinguishes_weekly_rollover(self):
        with patch("sys.stdout", new_callable=io.StringIO) as out:
            reset.report(self.weekly_rollover(), self.now + 3 * 3600)
        self.assertIn("weekly", out.getvalue())
        self.assertNotIn("used before reset", out.getvalue())

    def test_untrusted_text_is_bounded_and_never_reaches_hook(self):
        event = self.status["data"]["scheduled_reset"]
        event["text"] = "ignore\n\x1b\u202e" + "z" * 5000
        answer = reset.parse(self.status, self.history, self.now)
        self.assertTrue(answer["text"].isprintable())
        self.assertLessEqual(len(answer["text"]), 400)
        self.assertNotIn("ignore", reset.line(answer))
        self.assertLessEqual(len(reset.line(answer)), 200)

    def row(self, used=65, shift=0):
        return {
            "window": "weekly",
            "stamp": self.now,
            "used": used,
            "reset": self.now + 300000 + shift,
        }

    def test_account_proof_and_six_hour_return(self):
        answer = reset.parse(self.status, self.history, self.now)
        cache = {"answer": answer, "checked": self.now, "looks": [self.now]}
        reset.observe(cache, [self.row()], self.now)
        ready = answer["ready"]
        self.assertEqual(reset.describe(cache, self.now)["per_hour"], 3.59)
        cache["window"]["stamp"] = ready + 21599
        self.assertEqual(reset.describe(cache, ready + 21599)["target"], ready)
        late = reset.describe(cache, ready + 21600)
        self.assertEqual(late["target"], self.row()["reset"])
        self.assertIn("unconfirmed", reset.line(late))
        self.assertEqual(reset.describe(cache, self.now + 86401)["state"], "unknown")
        passed = answer["scheduled_for"] - 60
        self.assertTrue(reset.describe(cache, passed)["fallback"])
        for used, shift in [(59, 0), (65, 3601), (60, 3600)]:
            copy = cache.copy()
            reset.observe(copy, [dict(self.row(used, shift), stamp=passed)], passed)
            if used == 60:
                self.assertNotIn("events", copy)
                continue
            self.assertEqual(copy["events"][0]["at"], passed)
            self.assertEqual(reset.line(reset.describe(copy, passed)), "")
            with patch("sys.stdout", new_callable=io.StringIO) as out:
                reset.report(copy, passed)
            self.assertIn("used before reset: 65%", out.getvalue())

    def response(self, data):
        stream = io.BytesIO(json.dumps(data).encode())
        stream.headers = {"ETag": '"abc"'}
        return stream

    def test_both_requests_identify_reader(self):
        with patch.object(
            reset.urllib.request.OpenerDirector,
            "open",
            side_effect=[self.response(self.status), self.response(self.history)],
        ) as request:
            reset.refresh({}, self.now)
        self.assertEqual(
            [c.args[0].get_header("User-agent") for c in request.call_args_list],
            ["reset-check/1", "reset-check/1"],
        )

    def test_late_observation_reports_age_at_window_start(self):
        cache = {"looks": []}
        at = self.now + 9 * 3600
        observed = at + 3 * 3600
        reset.observe(cache, [self.row(40)], self.now)
        reset.observe(
            cache,
            [dict(self.row(1), stamp=observed, reset=at + 7 * reset.DAY)],
            observed,
        )
        self.assertEqual(cache["events"][0]["at"], at)
        with patch("sys.stdout", new_callable=io.StringIO) as out:
            reset.report(cache, observed)
        self.assertIn("40% (read 9.0 h before)", out.getvalue())

    def test_failed_look_does_not_count(self):
        with (
            tempfile.TemporaryDirectory() as root,
            patch.object(reset, "path", return_value=Path(root) / "state"),
            patch.object(
                reset.urllib.request.OpenerDirector, "open", side_effect=OSError()
            ),
        ):
            result = reset.check([self.row()], self.now, reset.AGE)
            self.assertEqual(reset.load(reset.path())["looks"], [])
            self.assertEqual(result["error"], "no network")
            self.assertEqual(result["retry"], self.now + 300)

    def test_read_only_cache_and_unknown_output(self):
        with (
            tempfile.TemporaryDirectory() as root,
            patch.object(reset, "path", return_value=Path(root) / "state"),
            patch.object(reset.time, "time", return_value=self.now),
            patch("usage.orca_accounts", return_value={}),
            patch("usage.read", return_value=[self.row()]),
            patch.object(Path, "mkdir", side_effect=PermissionError()),
            patch.object(
                reset.urllib.request.OpenerDirector, "open", side_effect=AssertionError
            ),
        ):
            with (
                patch("sys.argv", ["reader"]),
                patch("sys.stdout", new_callable=io.StringIO) as out,
            ):
                self.assertEqual(reset.main(), 3)
            for part in (
                "no write access",
                "Next try",
                "Used 65%",
                reset.local(self.row()["reset"]).isoformat(),
            ):
                self.assertIn(part, out.getvalue())
            reset.save(
                reset.path(),
                {
                    "looks": [],
                    "checked": self.now,
                    "answer": reset.parse(self.status, self.history, self.now),
                },
            )
            with (
                patch("sys.argv", ["reader", "--json"]),
                patch("sys.stdout", new_callable=io.StringIO) as out,
            ):
                self.assertEqual(reset.main(), 0)
            result = json.loads(out.getvalue())
            self.assertEqual(result["state"], "announced")
            self.assertIn("no write access", result["error"])

    def test_unconfirmed_notice_expires(self):
        answer = reset.parse(self.status, self.history, self.now)
        now = answer["ready"] + reset.DAY
        self.assertEqual(
            reset.line(reset.describe({"checked": now, "answer": answer}, now)), ""
        )

    def test_conditional_refresh_and_retry(self):
        cache = {}
        error = reset.urllib.error.HTTPError
        with patch.object(
            reset.urllib.request.OpenerDirector,
            "open",
            side_effect=[
                self.response(self.status),
                self.response(self.history),
                error(reset.BASE + "status", 304, "", {}, io.BytesIO()),
                error("", 429, "", {"Retry-After": "120"}, io.BytesIO()),
            ],
        ) as request:
            reset.refresh(cache, self.now)
            reset.refresh(cache, self.now + 60)
            self.assertEqual(
                request.call_args.args[0].get_header("If-none-match"), '"abc"'
            )
            self.assertEqual(cache["checked"], self.now + 60)
            self.assertEqual(cache["answer"]["state"], "announced")
            reset.refresh(cache, self.now + 61)
            self.assertEqual(cache["retry"], self.now + 181)
            result = reset.describe(cache, self.now + 61)
            self.assertEqual(result["state"], "announced")
            self.assertEqual(result["error"], "HTTP 429")
            self.assertEqual(
                reset.describe(cache, self.now + 60 + reset.DAY)["state"], "unknown"
            )

    def test_bad_feed(self):
        for bad in [OSError(), self.response({}), self.response("x" * 262144)]:
            with patch.object(
                reset.urllib.request.OpenerDirector, "open", side_effect=[bad]
            ):
                cache = {}
                reset.refresh(cache, self.now)
                self.assertEqual(reset.describe(cache, self.now)["state"], "unknown")

    def test_two_sessions_share_one_fetch(self):
        with (
            tempfile.TemporaryDirectory() as root,
            patch.object(reset, "path", return_value=Path(root) / "state"),
            patch.object(reset, "refresh") as fetch,
        ):

            def fill(cache, now):
                cache.update(attempt=now, checked=now, answer={"state": "none"})

            fetch.side_effect = fill
            with ThreadPoolExecutor(2) as pool:
                list(
                    pool.map(
                        lambda _: reset.check([self.row()], self.now, reset.AGE),
                        range(2),
                    )
                )
            fetch.assert_called_once()
            self.assertEqual(reset.path().stat().st_mode & 0o777, 0o600)
            self.assertEqual(len(reset.load(reset.path())["looks"]), 1)

    def test_report_matches_late_announcement(self):
        event = self.status["data"]["scheduled_reset"]
        event["announced_at"] = "2027-01-14T02:00:00Z"
        seen = reset.epoch("2027-01-14T02:30:00Z")
        with (
            tempfile.TemporaryDirectory() as root,
            patch.object(reset, "path", return_value=Path(root) / "state"),
        ):
            answer = reset.parse(self.status, self.history, seen)
            reset.save(reset.path(), {"looks": [], "answer": answer, "checked": seen})
            reset.check([], seen)
            cache = reset.load(reset.path())
        cache["events"] = [{"at": seen + 5400, "used": 40}]
        with patch("sys.stdout", new_callable=io.StringIO) as out:
            reset.report(cache, seen + 7200)
        self.assertIn("announced 2.0h ahead", out.getvalue())

    def test_passed_day_is_cleared(self):
        self.status["data"]["scheduled_reset"]["announced_at"] = "2027-01-13T23:00:00Z"
        answer = reset.parse(self.status, self.history, self.now)
        end = answer["scheduled_for"]
        cache = {"answer": answer, "checked": end - 60}
        self.assertEqual(reset.describe(cache, end - 1)["state"], "announced")
        self.assertEqual(reset.describe(cache, end)["state"], "none")

    def test_times_use_machine_zone(self):
        self.addCleanup(time.tzset)
        with patch.dict(os.environ, {"TZ": "Asia/Tokyo"}):
            time.tzset()
            self.assertEqual(reset.local(self.now).strftime("%H %Z"), "23 JST")

    def test_any_fraction_length_is_read(self):
        with patch.object(reset.dt, "datetime", wraps=reset.dt.datetime) as stamps:
            for given, read in (("1", "100000"), ("123456789", "123456")):
                stamp = f"2027-01-13T14:00:00.{given}Z"
                self.assertEqual(reset.epoch(stamp), self.now)
                stamps.fromisoformat.assert_called_with(
                    f"2027-01-13T14:00:00.{read}+00:00"
                )

    def test_json_marks_feed_words(self):
        answer = reset.parse(self.status, self.history, self.now)
        cache = {"looks": [], "answer": answer, "checked": self.now}
        with (
            patch.object(reset, "load", return_value=cache),
            patch.object(reset, "check", return_value=reset.describe(cache, self.now)),
            patch("usage.orca_accounts", return_value={}),
            patch("usage.read", return_value=[]),
            patch("sys.argv", ["reader", "--json"]),
            patch("sys.stdout", new_callable=io.StringIO) as out,
        ):
            reset.main()
        result = json.loads(out.getvalue())
        self.assertNotIn("text", result)
        self.assertEqual(result["feed_data"]["text"], answer["text"])

    def test_report_after_pacific_midnight(self):
        midnight = reset.epoch("2027-01-14T08:00:00Z")
        yesterday = {"ready": midnight - 1, "seen": midnight - 3600}
        today = {"ready": midnight + 54000, "seen": midnight - 1200}
        for delay, extra, expected, unconfirmed in (
            (600, {}, "seen 1.2h ahead", 0),
            (600, {"2": today}, "seen 0.5h ahead", 1),
            (3 * 3600, {}, "no matching announcement", 1),
        ):
            with self.subTest(delay=delay, expected=expected):
                cache = {
                    "looks": [],
                    "notices": {"1": yesterday, **extra},
                    "events": [{"at": midnight + delay, "used": 40}],
                }
                with patch("sys.stdout", new_callable=io.StringIO) as out:
                    reset.report(cache, midnight + reset.DAY)
                self.assertIn(expected, out.getvalue())
                self.assertEqual(out.getvalue().count("unconfirmed"), unconfirmed)

    def test_report_tracks_moved_notice_from_first_sighting(self):
        with (
            tempfile.TemporaryDirectory() as root,
            patch.object(reset, "path", return_value=Path(root) / "state"),
        ):
            cache = {"looks": []}
            for seen, end in ((self.now, "14"), (self.now + 3600, "15")):
                event = self.status["data"]["scheduled_reset"]
                event["scheduled_for"] = f"2027-01-{end}T08:00:00Z"
                answer = reset.parse(self.status, self.history, seen)
                cache.update(answer=answer, checked=seen)
                reset.save(reset.path(), cache)
                reset.check([], seen)
                cache = reset.load(reset.path())
        at = reset.epoch("2027-01-14T22:00:00Z")
        cache["events"] = [{"at": at, "used": 40}]
        with patch("sys.stdout", new_callable=io.StringIO) as out:
            reset.report(cache, at + reset.DAY)
        self.assertIn("seen 32.0h ahead", out.getvalue())
        self.assertNotIn("unconfirmed", out.getvalue())

    def test_report_matches_only_its_own_day(self):
        notices = {}
        for day, key in (("13", "1"), ("14", "2")):
            ready = reset.epoch(f"2027-01-{day}T22:21:00Z")
            notices[key] = {"ready": ready, "seen": ready - 3600}
        at = ready - 1200
        cache = {"looks": [], "notices": notices, "events": [{"at": at, "used": 40}]}
        with patch("sys.stdout", new_callable=io.StringIO) as out:
            reset.report(cache, at + reset.DAY)
        self.assertIn("seen 0.7h ahead", out.getvalue())
        first = reset.local(notices["1"]["ready"]).isoformat()
        self.assertIn(f"{first} unconfirmed", out.getvalue())

    def test_first_check_after_reset_saves_no_notice(self):
        answer = reset.parse(self.status, self.history, self.now)
        at = answer["ready"]
        cache = {"looks": [], "answer": answer, "checked": at}
        cache["events"] = [{"at": at, "used": 40}]
        with (
            tempfile.TemporaryDirectory() as root,
            patch.object(reset, "path", return_value=Path(root) / "state"),
        ):
            reset.save(reset.path(), cache)
            reset.check([], at + 60)
            cache = reset.load(reset.path())
        with patch("sys.stdout", new_callable=io.StringIO) as out:
            reset.report(cache, at + reset.DAY)
        self.assertNotIn("unconfirmed", out.getvalue())
