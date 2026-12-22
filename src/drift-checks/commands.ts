import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { filterReadsFromAgents } from "../core/agents.js";
import { logSkipped } from "../core/logger.js";
import { loadManifest } from "../manifest.js";
import { COMMANDS_DIR } from "../paths.js";
import { loadState } from "../state.js";
import { codexCommandSkillDrift } from "../sync/codex-command-skills.js";
import { getAllSourceCommands } from "../sync/command-sync.js";
import { AGENT_DEFINITIONS } from "../types.js";
import { expandHome } from "../utils.js";
import type { DriftItem } from "./types.js";

/** Check commands drift for a single agent target. */
function checkCommandsDriftForAgent(agent: (typeof AGENT_DEFINITIONS)[number], sourceFiles: string[]): DriftItem[] {
  const drift: DriftItem[] = [];
  const targetDir = expandHome(agent.commandsDir ?? "");
  if (!existsSync(targetDir)) {
    // Sync creates the folder when the agent's config folder exists, so then
    // `agentbrew sync` (or `status --fix`) repairs it. Otherwise name the
    // exact command that creates it.
    const fix = existsSync(dirname(targetDir))
      ? "run: agentbrew sync"
      : `run: mkdir -p ${agent.commandsDir} && agentbrew sync`;
    drift.push({
      agent: agent.name,
      type: "commands",
      detail: `commands directory missing (${agent.commandsDir}) — ${fix}`,
    });
    return drift;
  }

  const ext = agent.commandFileExt ?? ".md";
  try {
    const deployed = new Set(readdirSync(targetDir).filter((f) => f.endsWith(ext)));
    const missing: string[] = [];
    for (const src of sourceFiles) {
      const expectedName = ext === ".md" ? src : src.replace(/\.md$/, ext);
      if (!deployed.has(expectedName)) {
        missing.push(expectedName);
      }
    }
    if (missing.length > 0) {
      drift.push({
        agent: agent.name,
        type: "commands",
        detail: `missing command${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`,
        diff: { added: missing },
      });
    }
  } catch (e) {
    logSkipped("drift/join", e);
    drift.push({ agent: agent.name, type: "commands", detail: "commands directory unreadable" });
  }
  return drift;
}

export function checkCommandsDrift(): DriftItem[] {
  const state = loadState();
  if (!state) return [];

  const codex = state.agents.some((agent) => agent.name === "codex" && agent.detected)
    ? AGENT_DEFINITIONS.find((agent) => agent.name === "codex")
    : undefined;
  const leaves = codex ? codexCommandSkillDrift(getAllSourceCommands(), expandHome(codex.skillsDir)) : [];
  const nativeDrift: DriftItem[] = leaves.map((path) => ({
    agent: "codex",
    type: "commands",
    detail: `native command skill missing or out of date: ${path} — Run: agentbrew sync`,
  }));
  const commandsDir = expandHome(COMMANDS_DIR);
  if (!existsSync(commandsDir)) return nativeDrift;

  let sourceFiles: string[];
  try {
    sourceFiles = readdirSync(commandsDir).filter((f) => f.endsWith(".md"));
  } catch (e) {
    logSkipped("drift/readdirSync", e);
    return nativeDrift;
  }
  if (sourceFiles.length === 0) return nativeDrift;

  const detectedNames = new Set(state.agents.filter((a) => a.detected).map((a) => a.name));
  const allTargets = AGENT_DEFINITIONS.filter((a) => a.commandsDir !== undefined && detectedNames.has(a.name));
  const targets = filterReadsFromAgents(allTargets, detectedNames);

  return [...nativeDrift, ...targets.flatMap((agent) => checkCommandsDriftForAgent(agent, sourceFiles))];
}

/** Scan a single agent's command dir for untracked (user-created) commands. */
function findUserCommandsForAgent(
  agent: (typeof AGENT_DEFINITIONS)[number],
  trackedPaths: Set<string>,
  seen: Set<string>,
): DriftItem[] {
  const drift: DriftItem[] = [];
  const targetDir = expandHome(agent.commandsDir ?? "");
  try {
    const ext = agent.commandFileExt ?? ".md";
    for (const file of readdirSync(targetDir)) {
      if (!file.endsWith(ext)) continue;
      const filePath = join(targetDir, file);
      if (trackedPaths.has(filePath) || seen.has(file)) continue;
      seen.add(file);
      drift.push({ agent: agent.name, type: "commands-user-added", detail: `user-created command: ${file}` });
    }
  } catch (e) {
    logSkipped("drift/push", e);
    // dir not readable
  }
  return drift;
}

/** Detect command files in agent command dirs that are NOT tracked in the manifest.
 *  These are commands users created or edited directly. */
export function checkUserCreatedCommands(options: { dedupe?: boolean } = {}): DriftItem[] {
  const manifest = loadManifest();
  const trackedPaths = new Set(Object.keys(manifest.hashes));
  const seen = new Set<string>();
  const targets = AGENT_DEFINITIONS.filter((a) => a.commandsDir && existsSync(expandHome(a.commandsDir)));
  // `dedupe: false` reports a name once per agent (for `audit-skills`).
  return targets.flatMap((agent) =>
    findUserCommandsForAgent(agent, trackedPaths, options.dedupe === false ? new Set<string>() : seen),
  );
}
