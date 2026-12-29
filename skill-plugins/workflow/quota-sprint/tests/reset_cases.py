import json
from pathlib import Path
import unittest

import next_reset as reset


class ResetCases(unittest.TestCase):
    def setUp(self):
        self.status = json.loads(Path(__file__).with_name("reset_status.json").read_text())
        self.now = reset.epoch("2027-01-13T14:00:00Z")
        self.history = {"data": [
            {"reset_type": "regular", "announced_at": f"2027-01-{day:02}T{hour}:21:00Z"}
            for day, hour in zip(range(12, 6, -1), [23, 23, 22, 23, 23, 16])
        ]}

    def test_ready_is_earliest_recent_clock_on_announced_day(self):
        answer = reset.parse(self.status, self.history, self.now)
        self.assertEqual(answer["state"], "announced")
        self.assertEqual(answer["ready"], reset.epoch("2027-01-13T22:21:00Z"))
