import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { logSkipped } from "../core/logger.js";
import { expandHome } from "../utils.js";
import { canonicalManifestPath, loadManifestFile } from "./manifest.js";

/** Source checkouts to compare with, in the order the dotfiles shim looks. */
export function defaultSourceRepoCandidates(): string[] {
  const fromEnv = process.env.AGENTBREW_SOURCE_REPO;
  const reposDir = process.env.DOTFILES_REPOS_DIR;
  return [
    ...(fromEnv ? [fromEnv] : []),
    ...(reposDir ? [join(reposDir, "agentbrew")] : []),
    expandHome("~/apps/agentbrew"),
    expandHome("~/apps/tooling/agentbrew"),
  ];
}

function hookIds(root: string): Set<string> | null {
  try {
    const file = loadManifestFile(canonicalManifestPath(root));
    return file ? new Set(file.hooks.map((hook) => hook.id)) : null;
  } catch (err) {
    logSkipped(`stale runtime: cannot read the hook manifest in ${root}`, err);
    return null;
  }
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Warn when sync runs from a copy of agentbrew (for example a runtime under
 * `~/.local/share/agentbrew-runtimes/`) whose hook manifest lacks hooks that
 * the source checkout has. Such a sync reports success but skips those hooks.
 * A git checkout (a clone or worktree) is a working copy, not a runtime copy:
 * its branch may remove hooks on purpose, so it never warns.
 * Returns the warning text, or null when the runtime is current.
 */
export function staleRuntimeWarning(runtimeRoot: string, sourceRoots: string[]): string | null {
  if (existsSync(join(runtimeRoot, ".git"))) return null;
  const runtimeIds = hookIds(runtimeRoot);
  if (!runtimeIds) return null;
  // Compare with the one source copy whose manifest was committed last, so an
  // old clone that still lists a removed hook cannot cause a false warning.
  const source = newestSource(sourceRoots);
  if (!source || realOrSelf(source) === realOrSelf(runtimeRoot)) return null;
  const sourceIds = hookIds(source);
  if (!sourceIds) return null;
  const missing = [...sourceIds].filter((id) => !runtimeIds.has(id)).sort();
  if (missing.length === 0) return null;
  return [
    `This agentbrew runtime is older than the source repo, so sync skipped ${missing.length} hook(s): ${missing.join(", ")}.`,
    `  Runtime: ${runtimeRoot}`,
    `  Source:  ${source}`,
    `  Repair:  cd ${source} && npm run build && node dist/cli.js sync`,
  ].join("\n");
}

/**
 * When the manifest was last committed, or null for a copy with no git
 * history. Only git checkouts count as sources: a plain copy's file time
 * says when it was written, not how current its hooks are.
 */
function manifestCommittedAt(root: string): number | null {
  try {
    const out = execFileSync("git", ["-C", root, "log", "-1", "--format=%ct", "--", "hooks/manifest.yaml"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    return out ? Number(out) * 1000 : null;
  } catch {
    return null;
  }
}

function newestSource(sourceRoots: string[]): string | null {
  let newest: { root: string; changedAt: number } | null = null;
  for (const root of sourceRoots) {
    if (!existsSync(canonicalManifestPath(root))) continue;
    const changedAt = manifestCommittedAt(root);
    if (changedAt === null) continue;
    if (!newest || changedAt > newest.changedAt) newest = { root, changedAt };
  }
  return newest?.root ?? null;
}
