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
  const runtimeReal = realOrSelf(runtimeRoot);
  for (const source of sourceRoots) {
    if (!existsSync(canonicalManifestPath(source))) continue;
    if (realOrSelf(source) === runtimeReal) continue;
    const sourceIds = hookIds(source);
    if (!sourceIds) continue;
    const missing = [...sourceIds].filter((id) => !runtimeIds.has(id)).sort();
    if (missing.length === 0) continue;
    return [
      `This agentbrew runtime is older than the source repo, so sync skipped ${missing.length} hook(s): ${missing.join(", ")}.`,
      `  Runtime: ${runtimeRoot}`,
      `  Source:  ${source}`,
      `  Repair:  cd ${source} && npm run build && node dist/cli.js sync`,
    ].join("\n");
  }
  return null;
}
