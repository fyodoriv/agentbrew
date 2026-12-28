import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { logSkipped } from "../core/logger.js";
import { defaultDeployDir } from "../hooks/deploy.js";
import { AGENT_DEFINITIONS, type AgentConfig, VENDOR_NEUTRAL_SKILLS_DIR } from "../types.js";
import { expandHome } from "../utils.js";
import { appendChange, deliveryDir } from "./delivery.js";

type Kind = "rules" | "hooks" | "skills";
type Target = Pick<AgentConfig, "name" | "rulesFile" | "skillsDir" | "hooksFile" | "hooksKey" | "hooksFormat">;
type Snapshot = Map<string, { name: string; hash: string }>;

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function addSkills(targets: readonly Target[], add: (path: string, name: string) => void) {
  const dirs = new Set(targets.map((t) => t.skillsDir).map(expandHome));
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const skill of readdirSync(dir)) add(join(dir, skill, "SKILL.md"), skill);
  }
}
function addScripts(scripts: string, add: (path: string, name: string) => void) {
  if (existsSync(scripts)) {
    for (const entry of readdirSync(scripts, { withFileTypes: true, recursive: true })) {
      if (entry.isFile()) add(join(entry.parentPath, entry.name), entry.name);
    }
  }
}
function snapshot(kind: Kind, targets: readonly Target[], scripts: string): Snapshot {
  const result: Snapshot = new Map();
  function add(path: string, name: string, hooks?: Target) {
    if (result.has(path) || !existsSync(path)) return;
    let text = readFileSync(path, "utf8");
    // Ignore other settings in the same file.
    if (hooks && hooks.hooksFormat !== "claude-direct") {
      const value = JSON.parse(text)[hooks.hooksKey ?? "hooks"];
      if (value === undefined) return;
      text = JSON.stringify(value);
    }
    result.set(path, { name: `${kind}:${name}`, hash: digest(text) });
  }
  if (kind === "skills") addSkills(targets, add);
  if (kind === "hooks") addScripts(scripts, add);
  for (const target of targets) {
    if (kind === "rules" && target.rulesFile) add(expandHome(target.rulesFile), target.name);
    if (kind === "hooks" && target.hooksFile) add(expandHome(target.hooksFile), target.name, target);
  }
  return result;
}

export async function trackDeployment<T>(
  kind: Kind,
  options: { dryRun?: boolean; discover?: boolean },
  deploy: () => Promise<T>,
  targets?: readonly Target[],
  scripts?: string,
): Promise<T> {
  if (options.dryRun || options.discover || !existsSync(deliveryDir())) return deploy();
  let before: Snapshot;
  try {
    targets ??= [...AGENT_DEFINITIONS, { name: "shared", skillsDir: VENDOR_NEUTRAL_SKILLS_DIR }];
    scripts ??= defaultDeployDir();
    before = snapshot(kind, targets, scripts);
  } catch {
    logSkipped("delivery/before", "Cannot read deployment");
    return deploy();
  }
  try {
    return await deploy();
  } finally {
    recordChanges(kind, targets, scripts, before);
  }
}

function recordChanges(kind: Kind, targets: readonly Target[], scripts: string, before: Snapshot): void {
  try {
    const after = snapshot(kind, targets, scripts);
    const changed: string[] = [];
    const names = new Set<string>();
    for (const path of new Set([...before.keys(), ...after.keys()])) {
      const old = before.get(path);
      const current = after.get(path);
      if (old?.hash === current?.hash) continue;
      const name = current?.name ?? old?.name;
      if (!name) continue;
      names.add(name);
      changed.push(`${name}:${current?.hash ?? "removed"}`);
    }
    if (changed.length) appendChange({ names: [...names].sort(), hash: digest(JSON.stringify(changed.sort())) });
  } catch {
    logSkipped("delivery/after", "Cannot record deployment");
  }
}
