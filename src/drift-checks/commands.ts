import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { filterReadsFromAgents } from "../core/agents.js";
import { logSkipped } from "../core/logger.js";
import { isUserModified, loadManifest } from "../manifest.js";
import { COMMANDS_DIR } from "../paths.js";
import { loadState } from "../state.js";
import { codexCommandSkillDrift } from "../sync/codex-command-skills.js";
import { canonicalCommandSources, getAllSourceCommands } from "../sync/command-sync.js";
import { AGENT_DEFINITIONS } from "../types.js";
import { expandHome } from "../utils.js";
import type { DriftItem } from "./types.js";

/** Check commands drift for a single agent target. */
function checkCommandsDriftForAgent(
  agent: (typeof AGENT_DEFINITIONS)[number],
  sourceFiles: ReadonlySet<string>,
): DriftItem[] {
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

function keptCommandDrift(commandsDir: string, sources: ReturnType<typeof getAllSourceCommands>): DriftItem[] {
  const manifest = loadManifest();
  const kept: DriftItem[] = [];
  for (const { filename, content } of canonicalCommandSources(sources)) {
    const path = join(commandsDir, filename);
    if (!isUserModified(path, manifest)) continue;
    try {
      if (readFileSync(path, "utf-8") !== content) {
        kept.push({ agent: "agentbrew", type: "commands-merge", detail: `kept ${path} needs a merge` });
      }
    } catch (e) {
      logSkipped("drift/kept-command", e);
    }
  }
  return kept;
}

export function checkCommandsDrift(): DriftItem[] {
  const state = loadState();
  if (!state) return [];

  const codex = state.agents.some((agent) => agent.name === "codex" && agent.detected)
    ? AGENT_DEFINITIONS.find((agent) => agent.name === "codex")
    : undefined;
  const commandsDir = expandHome(COMMANDS_DIR);
  // Only a configured source can override a copy here. Plugins and built-ins never write mirrors.
  const checkMirrors = state.commandSourceDirs?.length && existsSync(commandsDir);
  const failedNames = new Set<string>();
  const drift: DriftItem[] = [];
  const sources = getAllSourceCommands((error, path) => {
    failedNames.add(basename(path));
    drift.push({ agent: "agentbrew", type: "commands", sourceRead: true, detail: error.message });
  });
  const leaves = codex ? codexCommandSkillDrift(sources, expandHome(codex.skillsDir)) : [];
  drift.push(
    ...leaves.map(
      (path): DriftItem => ({
        agent: "codex",
        type: "commands",
        detail: `native command skill missing or out of date: ${path} — Run: agentbrew sync`,
      }),
    ),
  );
  let sharedFiles: string[];
  try {
    sharedFiles = existsSync(commandsDir) ? readdirSync(commandsDir) : [];
  } catch (e) {
    logSkipped("drift/readdirSync", e);
    return drift;
  }
  const sourceFiles = new Set(sharedFiles.filter((name) => name.endsWith(".md") && !failedNames.has(name)));
  // Sync deploys built-ins directly, without a copy in the user's commands folder.
  for (const { filename, builtinName } of sources) {
    if (builtinName) sourceFiles.add(filename);
  }
  if (sourceFiles.size === 0) return drift;

  const kept = checkMirrors ? keptCommandDrift(commandsDir, sources) : [];
  const detectedNames = new Set(state.agents.filter((a) => a.detected).map((a) => a.name));
  const allTargets = AGENT_DEFINITIONS.filter((a) => a.commandsDir !== undefined && detectedNames.has(a.name));
  const targets = filterReadsFromAgents(allTargets, detectedNames);

  return [...drift, ...kept, ...targets.flatMap((agent) => checkCommandsDriftForAgent(agent, sourceFiles))];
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
