/**
 * `agentbrew sync` installs the agent message board (docs/agent-board.md) and
 * turns it on for each agent that is set up, or off when the `agentBoard`
 * setting says so. The board is local to this machine. The work is in the
 * skill's trial.py; a failure there is one warning and never stops a sync.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { undetectedAgentNames } from "../agents.js";
import { findAgentbrewRepoRoot } from "../core/repo-root.js";
import type { AgentBrewState } from "../types.js";
import { expandHome } from "../utils.js";

export const BOARD_SCRIPT = "skill-plugins/workflow/agent-board/scripts/trial.py";

/** The folders of the `agentBoardPrivateDirs` setting; `none` and unset are no folders. */
export function privateFolders(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "" && entry !== "none");
}

/** The wrapper reads this file, so it never has to parse state.yaml. */
function writePrivateFolders(folders: string[]): void {
  const dir = expandHome("~/.config/agentbrew/agent-board");
  const path = join(dir, "private-dirs.json");
  const next = `${JSON.stringify(folders)}\n`;
  let current: string | undefined;
  try {
    current = readFileSync(path, "utf-8");
  } catch {
    current = undefined;
  }
  if (current === next || (current === undefined && folders.length === 0)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileAtomicSync(path, next, { mode: 0o600 });
}

function logBoardExclusions(state: AgentBrewState, log: (line: string) => void): void {
  for (const agent of state.agents ?? []) {
    if (agent.excludedByAgentfiles?.length && (agent.name === "codex" || agent.name === "claude-code")) {
      log(`  Skipped ${agent.name} (excluded).`);
    }
  }
}

export function syncAgentBoard(options: {
  state: AgentBrewState;
  dryRun: boolean;
  log: { log: (line: string) => void; warn: (line: string) => void };
}): void {
  const { state, dryRun, log } = options;
  // Test and CI runs must not download the board or touch agent settings.
  if (process.env.AGENTBREW_NO_AGENT_BOARD === "1") return;
  const root = findAgentbrewRepoRoot(BOARD_SCRIPT);
  if (!root) return;
  const action = state.agentBoard === "off" ? "off" : "on";
  if (dryRun) {
    log.log(`  agent board would be ${action}`);
    return;
  }
  logBoardExclusions(state, log.log);
  try {
    // `off` before the first install writes nothing.
    if (action === "on" || existsSync(expandHome("~/.config/agentbrew/agent-board"))) {
      writePrivateFolders(privateFolders(state.agentBoardPrivateDirs));
    }
    const run = spawnSync("python3", [join(root, BOARD_SCRIPT), action, "--no-sync"], {
      encoding: "utf-8",
      timeout: 90_000,
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: "1",
        AGENTBREW_BOARD_UNDETECTED: [...undetectedAgentNames(state)].join(","),
      },
    });
    (run.stdout ?? "")
      .split("\n")
      .filter(Boolean)
      .forEach((line) => {
        if (line.startsWith("Warning: ")) log.warn(`  ${line}`);
        else log.log(`  ${line}`);
      });
    if (run.status !== 0) {
      const reason = run.stderr?.trim().split("\n").at(-1) || run.error?.message || `exit ${run.status}`;
      log.warn(`  agent board was not turned ${action}: ${reason}`);
    }
  } catch (error) {
    log.warn(`  agent board was not turned ${action}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
