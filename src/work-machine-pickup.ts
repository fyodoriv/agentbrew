/**
 * The home-machine half of the from-work-machine label (issue 2682): when
 * `workMachinePickup` is on, the scheduled repair runs the quota-sprint skill's
 * pickup.py, which starts one Orca worker per new issue. The script owns the
 * safety rules (role, author, assignee, blocked, limit, usage).
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findAgentbrewRepoRoot } from "./core/repo-root.js";
import type { AgentBrewState } from "./types.js";

const SCRIPT = "quota-sprint/scripts/pickup.py";

function pickupScript(home: string): string | undefined {
  const root = findAgentbrewRepoRoot(`skill-plugins/workflow/${SCRIPT}`);
  return [
    ...(root ? [join(root, "skill-plugins/workflow", SCRIPT)] : []),
    join(home, ".config/agentbrew/installed-skills", SCRIPT),
  ].find((path) => existsSync(path));
}

export function maybeWorkMachinePickup(
  state: AgentBrewState,
  options: { home?: string; log?: (line: string) => void } = {},
): "off" | "no-script" | "ran" | "failed" {
  if (state.workMachinePickup !== "on") return "off";
  const home = options.home ?? homedir();
  const log = options.log ?? ((line: string) => console.log(line));
  const script = pickupScript(home);
  if (!script) {
    log("Work-machine pickup skipped: install the skill with `agentbrew install quota-sprint`.");
    return "no-script";
  }
  // A launchd or cron PATH misses the folders that hold gh, orca and agent CLIs.
  const path = [process.env.PATH, join(home, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"]
    .filter(Boolean)
    .join(":");
  const run = spawnSync("python3", ["-E", "-s", "-B", script, "--limit", state.workMachinePickupWorkers ?? "2"], {
    encoding: "utf-8",
    timeout: 300_000,
    env: { ...process.env, PATH: path },
  });
  for (const line of `${run.stdout ?? ""}${run.stderr ?? ""}`.split("\n")) if (line.trim()) log(line);
  if (run.status === 0) return "ran";
  log("Work-machine pickup failed; the next scheduled repair tries again.");
  return "failed";
}
