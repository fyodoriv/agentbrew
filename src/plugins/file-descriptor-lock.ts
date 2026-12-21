import { spawnSync } from "node:child_process";

/** The calling process holds the lock until it closes the descriptor. */
export function tryLockPluginDescriptor(fd: number): "locked" | "busy" | "unavailable" | "unsupported" {
  const command =
    process.platform === "darwin"
      ? { file: "/usr/bin/lockf", args: ["-s", "-t", "0", "3"] }
      : process.platform === "linux"
        ? { file: "/usr/bin/flock", args: ["-n", "-E", "75", "3"] }
        : undefined;
  if (!command) return "unsupported";
  const result = spawnSync(command.file, command.args, { stdio: ["ignore", "ignore", "pipe", fd], timeout: 3000 });
  if (result.status === 75) return "busy";
  if (result.error || result.signal || result.status !== 0) return "unavailable";
  return "locked";
}
