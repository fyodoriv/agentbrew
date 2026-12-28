import { execFileSync } from "node:child_process";
import { basename, isAbsolute, relative } from "node:path";
import semver from "semver";
import type { PluginLockEntry } from "../lock.js";
import { cacheGitEnv } from "../mcp/git-ref.js";
import { sameSkillTree } from "../skills/same-skill-tree.js";
import { findClosestMatches } from "../suggest.js";
import { collectSkills, type getSkillSources } from "../sync/skills-sync.js";
import { rememberTag } from "./known-tags.js";
import { pluginDir, pluginsRoot } from "./store.js";

type SkillSource = ReturnType<typeof getSkillSources>[number];

/** A failed lookup must not block an update or erase an earlier hint. */
export function refreshReleaseTag(entry: PluginLockEntry | undefined, remaining = 2000): string {
  const unavailable = "unavailable (use the publisher's signed tag)";
  if (!entry || remaining <= 0) return unavailable;
  try {
    const refs = execFileSync("git", ["ls-remote", "--tags", "--refs", "--end-of-options", entry.source], {
      cwd: pluginsRoot(),
      encoding: "utf-8",
      stdio: "pipe",
      timeout: Math.min(2000, remaining),
      maxBuffer: 1024 * 1024,
      env: cacheGitEnv({ unattended: true }),
    });
    const tags = refs.split("\n").map((line) => line.split("\t")[1]?.replace(/^refs\/tags\//, "") ?? "");
    // The wildcard range excludes prereleases and non-version tags.
    const tag = semver.maxSatisfying(tags, "*");
    rememberTag(entry, tag ?? undefined);
    return tag ?? "no stable release tags";
  } catch {
    return unavailable;
  }
}

/** The command's invocation-scoped deadline bounds all optional remote help probes. */
export function pluginUpdateChoices(plugins: PluginLockEntry[]): string {
  const deadline = Date.now() + 5000;
  const lines = ["Usage: agentbrew plugin update <name> <ref>", "Installed plugins (remote tags are unverified):"];
  for (const entry of plugins) {
    const latest = refreshReleaseTag(entry, deadline - Date.now());
    lines.push(`  ${entry.name}: installed ${entry.ref}; highest remote tag: ${latest}`);
  }
  if (plugins.length === 0) lines.push("  None. Run agentbrew plugin list.");
  return lines.join("\n");
}

export function unknownPluginMessage(name: string, plugins: PluginLockEntry[]): string {
  const aliases = plugins
    .filter((entry) => basename(entry.source.replace(/\.git\/?$/, "")) === name)
    .map((entry) => entry.name);
  const matches = [
    ...new Set([
      ...aliases,
      ...findClosestMatches(
        name,
        plugins.map((entry) => entry.name),
      ),
    ]),
  ];
  return `Plugin "${name}" is not installed.${matches.length ? ` Did you mean ${matches.join(" or ")}?` : ""} Run agentbrew plugin list for registered names.`;
}

function hasSameContent(a: string, b: string): boolean {
  try {
    return sameSkillTree(a, b, { compareSymlinkTargets: false });
  } catch {
    return false;
  }
}

/** Count differences against the selected winning copies. */
export function pluginSkillShadows(name: string, sources: SkillSource[]): string[] {
  const ownIndex = sources.findIndex((source) => {
    const rel = relative(pluginDir(name), source.path);
    return source.label === `plugin-${name}` && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
  });
  if (ownIndex < 0) return [];
  const own = sources[ownIndex];
  const { skills: pluginSkills } = collectSkills([{ label: own.label, skillPaths: own.scanner(own.path) }]);
  const { skills: winners } = collectSkills(
    sources.slice(0, ownIndex).map((source) => ({
      label: source.label,
      skillPaths: source
        .scanner(source.path)
        .filter((path) => !source.installedSkillNames || source.installedSkillNames.has(basename(path))),
    })),
  );
  let different = 0;
  for (const [skill, plugin] of pluginSkills) {
    const winner = winners.get(skill);
    if (winner && !hasSameContent(winner.sourcePath, plugin.sourcePath)) different++;
  }
  if (different === 0) return [];
  const summary = different === 1 ? "1 skill has a different copy" : `${different} skills have different copies`;
  return [
    `${summary} in higher-priority sources than in plugin ${name}. Review skill sources with agentbrew status --verbose.`,
  ];
}
