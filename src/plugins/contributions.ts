/**
 * One refresh path (issue #208, step 6).
 *
 * Rules, skills, and commands from v2 plugins are derived from the locked
 * plugin checkout on every sync. Nothing is copied into `shared-rules.md`
 * or `state.yaml`, nothing depends on the current directory, and a plugin
 * that drifted from its lock or breaks its capabilities contributes nothing.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { PluginLockEntry } from "../lock.js";
import { readLock } from "../lock.js";
import { frontMatter } from "./capabilities.js";
import { enabledRuleBodies, enabledRuleLines, type RuleBody } from "./enabled-rules.js";
import { type PluginManifest, readManifest } from "./manifest.js";
import { repoAllowed } from "./scope.js";
import { pluginDir, pluginDrift } from "./store.js";

export interface ActivePlugin {
  entry: PluginLockEntry;
  dir: string;
  manifest: PluginManifest;
}

/** Locked plugins whose checkout still matches the lock. */
export function activePlugins(entries: readonly PluginLockEntry[] = readLock().plugins ?? []): ActivePlugin[] {
  const active: ActivePlugin[] = [];
  for (const entry of entries) {
    if (pluginDrift(entry)) continue;
    const dir = pluginDir(entry.name);
    active.push({ entry, dir, manifest: readManifest(dir) });
  }
  return active;
}

function contributedDir(plugin: ActivePlugin, key: string): string | undefined {
  const rel = plugin.manifest.contributes?.[key];
  if (typeof rel !== "string") return undefined;
  const dir = join(plugin.dir, rel).replace(/\/+$/, "");
  return existsSync(dir) && statSync(dir).isDirectory() ? dir : undefined;
}

/** `claude` in capabilities matches agent `claude` and `claude-code`. */
function agentMatches(declared: string, agentName: string): boolean {
  return agentName === declared || agentName.startsWith(`${declared}-`);
}

function stripFrontMatter(text: string): string {
  return text.replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
}

/**
 * The rules block for one agent in one repo: each plugin's rules in a fenced
 * section. A plugin applies only when `repoId` matches its
 * `capabilities.repos` (public hosts excluded by default). A rule goes to the
 * agents in its front matter `agents:`, or to every agent in
 * `capabilities.agents` when it names none. The core rules it turns on
 * (`contributes.enableRules`) go to `capabilities.agents`. Empty when nothing
 * applies.
 */
export function pluginRulesFor(agentName: string, repoId: string | undefined, only?: string): string {
  const blocks = new Map<string, () => string>();
  const coreRulesOf = enabledRuleBodies();
  const plugins = activePlugins();
  for (const plugin of plugins) {
    if (!repoAllowed(repoId, plugin.manifest.capabilities?.repos)) continue;
    const rules: RuleBody[] = rulesForAgent(plugin, agentName).map((text) => () => text);
    const declared = plugin.manifest.capabilities?.agents ?? [];
    if (declared.some((a) => agentMatches(a, agentName))) rules.push(...coreRulesOf(plugin.manifest));
    if (rules.length === 0) continue;
    const name = plugin.entry.name;
    const text = () => rules.map((rule) => rule()).join("\n\n");
    blocks.set(name, () => `<!-- plugin: ${name} ${plugin.entry.version} -->\n${text()}\n<!-- /plugin: ${name} -->`);
  }
  // Claude Code runs the hook of each plugin, so each run prints its own block.
  if (only && plugins.some((p) => p.entry.name === only)) return blocks.get(only)?.() ?? "";
  return [...blocks.values()].map((block) => block()).join("\n\n");
}

function rulesForAgent(plugin: ActivePlugin, agentName: string): string[] {
  const rulesDir = contributedDir(plugin, "rules");
  if (!rulesDir) return [];
  const declared = plugin.manifest.capabilities?.agents ?? [];
  const rules: string[] = [];
  for (const file of readdirSync(rulesDir)
    .filter((f) => f.endsWith(".md"))
    .sort()) {
    const text = readFileSync(join(rulesDir, file), "utf-8");
    const own = frontMatter(text).agents;
    const targets = Array.isArray(own) ? own.map(String) : declared;
    if (targets.some((a) => declared.includes(a) && agentMatches(a, agentName))) rules.push(stripFrontMatter(text));
  }
  return rules;
}

/** `status --verbose` lines: which plugin turned on which core rule. */
export function enabledRuleReport(): string[] {
  return activePlugins().flatMap(({ entry, manifest }) => enabledRuleLines(entry.name, manifest));
}

/** Skill dirs of active plugins; every skill in them deploys. */
export function pluginSkillDirs(): Array<{ label: string; path: string }> {
  return activePlugins().flatMap((p) => {
    const dir = contributedDir(p, "skills");
    return dir ? [{ label: `plugin-${p.entry.name}`, path: dir }] : [];
  });
}

/** Command dirs of active plugins. */
export function pluginCommandDirs(): string[] {
  return activePlugins().flatMap((p) => {
    const dir = contributedDir(p, "commands");
    return dir ? [dir] : [];
  });
}
