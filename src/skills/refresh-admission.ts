import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const refreshRoot = join(homedir(), ".config", "agentbrew");
export const pending = join(refreshRoot, "refresh-pending");
export const interrupted = "Refresh interrupted. Check refresh-pending and run install <name> --recover-refresh.";
const busy = "Cannot coordinate skill writers. Check permissions and retry when other commands finish.";

export function hasPending(): boolean {
  return !!lstatSync(pending, { throwIfNoEntry: false });
}

function checkPrivateRoot(): void {
  const current = lstatSync(refreshRoot);
  if (realpathSync(refreshRoot) !== refreshRoot || current.uid !== process.getuid?.() || current.mode & 0o022)
    throw new Error(busy);
}

// Ordinary CLI invocations share admission. Only publication needs exclusive
// access. The kernel releases the descriptor on exit, including SIGKILL.
// The separate pending journal survives a crash and always needs review.
export function admitSkillWriter(exclusive: boolean): number {
  if (!exclusive && process.platform !== "darwin" && process.platform !== "linux") return -1;
  if (!exclusive && !lstatSync(refreshRoot, { throwIfNoEntry: false })) return -1;
  const fd = openSync(refreshRoot, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const result =
      process.platform === "linux"
        ? spawnSync("/usr/bin/flock", [exclusive ? "-x" : "-s", "-n", "3"], {
            stdio: ["ignore", "ignore", "ignore", fd],
            timeout: 3000,
          })
        : spawnSync(
            "/usr/bin/perl",
            ["-e", 'open(my $d, "<&=3") or exit 1; flock($d, $ARGV[0] | 4) or exit 1;', exclusive ? "2" : "1"],
            { stdio: ["ignore", "ignore", "ignore", fd], timeout: 3000 },
          );
    const held = fstatSync(fd);
    const current = lstatSync(refreshRoot);
    if (result.status !== 0 || held.dev !== current.dev || held.ino !== current.ino) throw new Error(busy);
    if (exclusive) checkPrivateRoot();
    if (!exclusive && hasPending()) throw new Error(interrupted);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
