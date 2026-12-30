"""Check daily counts without a viewer or an archive."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


def run(folder):
    return subprocess.run(
        [sys.executable, "-I", Path(__file__).parents[1] / "viewer-sync.py", folder],
        capture_output=True, text=True, check=False,
    )


class ViewerSync(unittest.TestCase):
    def test_rotation_and_privacy(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "debug.log.1").write_text(
                "partial line\n"
                "2026/01/01 23:59:00 full parse claude hidden: cost record\n"
                "2026/01/01 23:59:01 sync operation: state=heartbeat elapsed=7m0s lock_wait=6s error=false\n"
            )
            (root / "debug.log").write_text(
                "2026/01/01 23:59:02 full parse claude hidden: cost record\n"
                "2026/01/01 23:59:03 full parse claude hidden: secret unknown reason\n"
                "2026/01/01 23:59:04 sync operation: state=finished phase=write elapsed=15m33.2s lock_wait=5.001s running=1s error=true\n"
                "2026/01/01 23:59:05 file sync: 1 files (1 synced, 0 skipped, 0 failed) in 200ms\n"
                "2026/01/02 00:00:00 db: InsertMessages (1 msgs): 6s (lock wait 5s)\n"
                "2026/01/02 00:00:01 file sync: 1 files (1 synced, 0 skipped, 0 failed) in 250ms\n"
                "2026/01/02 00:00:02 agentsview session list: exit 69 cannot reach server\n"
            )
            result = run(folder)
            self.assertEqual((result.returncode, result.stderr), (0, ""))
            self.assertEqual(result.stdout.splitlines(), [
                "day\ttitle\tcost\thook\tidentity\tpr\tother\tmax_seconds\twaits_gt5\tfailed_syncs\texit69",
                "2026-01-01\t0\t2\t0\t0\t0\t1\t933.2\t1\t1\t0",
                "2026-01-02\t0\t0\t0\t0\t0\t0\t0.25\t0\t0\t1",
            ])

    def test_missing_logs(self):
        with tempfile.TemporaryDirectory() as folder:
            result = run(folder)
            self.assertNotEqual(result.returncode, 0)
            self.assertNotIn(folder, result.stderr)


if __name__ == "__main__":
    unittest.main()
