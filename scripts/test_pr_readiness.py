import unittest
from unittest.mock import Mock, call, patch

import pr_readiness as pr


def view(state, head="a"):
    return {"mergeStateStatus": state, "headRefOid": head * 40}


class ReadinessTests(unittest.TestCase):
    def run_poll(self, *responses):
        self.gh = Mock(side_effect=responses)
        with patch.object(pr.time, "sleep"):
            return pr.wait(self.gh, pr.time.monotonic() + 60)

    def test_updates_until_current_then_rechecks_head(self):
        green = [{"name": "test", "bucket": "pass"}]
        self.assertEqual(self.run_poll(
            view("BEHIND"), green, None, view("BEHIND", "b"), green, None,
            view("CLEAN", "c"), green, view("CLEAN", "d"),
            view("CLEAN", "d"), green, view("CLEAN", "d"),
        ), "d" * 40)
        self.assertEqual(self.gh.call_args_list.count(call("update-branch")), 2)

    def test_failure_wins_even_when_behind(self):
        for bucket in ("fail", "cancel"):
            with self.assertRaisesRegex(ValueError, "build"):
                self.run_poll(view("BEHIND"), [{"name": "build", "bucket": bucket}])
            self.assertEqual(self.gh.call_count, 2)

    def test_waits_for_checks_and_clean_state(self):
        green = [{"name": "test", "bucket": "pass"}]
        self.assertEqual(self.run_poll(
            view("CLEAN"), [], view("CLEAN"), [{"name": "test", "bucket": "pending"}],
            view("BLOCKED"), green, view("CLEAN"), green, view("CLEAN"),
        ), "a" * 40)

    def test_deadline(self):
        with self.assertRaises(TimeoutError):
            pr.wait(Mock(), pr.time.monotonic() - 1)
