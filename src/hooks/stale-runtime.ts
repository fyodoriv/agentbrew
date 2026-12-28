import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { logSkipped } from "../core/logger.js";
import { expandHome } from "../utils.js";
import { readRegularHookFile } from "./deploy.js";
import { canonicalManifestPath, loadManifestFile, resolveScriptSource } from "./manifest.js";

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

function hookScripts(root: string): Map<string, string> | null {
  try {
    const file = loadManifestFile(canonicalManifestPath(root));
    return file ? new Map(file.hooks.map(({ id, script }) => [id, script])) : null;
  } catch (err) {
    logSkipped(`stale runtime: cannot read the hook manifest in ${root}`, err);
    return null;
  }
}

function readCheck(root: string, script: string): Buffer | undefined {
  if (!/^checks\/[\w.-]+\.sh$/.test(script)) return;
  try {
    return readRegularHookFile(resolveScriptSource(root, script));
  } catch (err) {
    logSkipped("stale runtime: cannot read hook script", err);
    return;
  }
}

/** Only compare scripts the repair command can deploy from a clean checkout. */
function differingScripts(
  runtime: string,
  runtimeScripts: Map<string, string>,
  source: string,
  sourceScripts: Map<string, string>,
): string[] {
  const different: string[] = [];
  for (const [id, script] of sourceScripts) {
    const installed = runtimeScripts.get(id);
    if (!installed) continue;
    const expected = readCheck(source, script);
    if (expected && !readCheck(runtime, installed)?.equals(expected)) different.push(id);
  }
  if (!different.length) return [];
  try {
    const edited = new Set(
      gitOutput(source, ["diff", "--no-ext-diff", "--name-only", "HEAD", "--", "hooks/checks"]).split("\n"),
    );
    return different.filter((id) => !edited.has(`hooks/${sourceScripts.get(id)}`)).sort();
  } catch (err) {
    logSkipped("stale runtime: cannot check source edits", err);
    return [];
  }
}

/**
 * Warn when a runtime copy lacks hook IDs or ships different scripts.
 * A git checkout (a clone or worktree) is a working copy, not a runtime copy:
 * its branch may remove hooks on purpose, so it never warns.
 * Returns the warning text, or null when the runtime is current.
 */
export function staleRuntimeWarning(runtimeRoot: string, sourceRoots: string[]): string | null {
  if (existsSync(join(runtimeRoot, ".git"))) return null;
  const runtimeScripts = hookScripts(runtimeRoot);
  if (!runtimeScripts) return null;
  // Compare with the one source copy whose manifest was committed last, so an
  // old clone that still lists a removed hook cannot cause a false warning.
  // The runtime has no .git, so it can never be that source.
  const source = newestSource(sourceRoots);
  if (!source) return null;
  const sourceScripts = hookScripts(source);
  if (!sourceScripts) return null;
  const missing = [...sourceScripts.keys()].filter((id) => !runtimeScripts.has(id)).sort();
  const different = differingScripts(runtimeRoot, runtimeScripts, source, sourceScripts);
  if (!missing.length && !different.length) return null;
  const warnings = [];
  if (missing.length) {
    warnings.push(
      `This agentbrew runtime is older than the source repo, so sync skipped ${missing.length} hook(s): ${missing.join(", ")}.`,
    );
  }
  if (different.length)
    warnings.push(`Possibly stale runtime. Missing or different hook scripts: ${different.join(", ")}.`);
  const quotedSource = `'${source.replace(/'/g, "'\\''")}'`;
  return [
    "[stale-runtime]",
    ...warnings,
    `  Runtime: ${runtimeRoot}`,
    `  Source:  ${source}`,
    `  Repair:  cd ${quotedSource} && npm run build && node dist/cli.js sync`,
  ].join("\n");
}

/**
 * When the manifest was last committed, or null for a copy with no git
 * history. Only git checkouts count as sources: a plain copy's file time
 * says when it was written, not how current its hooks are. Uncommitted
 * manifest edits do not count. An inherited GIT_DIR, GIT_WORK_TREE or
 * GIT_INDEX_FILE (git exports them to its hooks) is removed, so git reads
 * `root` and not another repo.
 */
function manifestCommittedAt(root: string): number | null | "unreadable" {
  try {
    const out = gitOutput(root, ["log", "-1", "--format=%ct", "--", "hooks/manifest.yaml"]);
    return out ? Number(out) * 1000 : null;
  } catch (err) {
    logSkipped(`stale runtime: cannot read git history in ${root}`, err);
    return "unreadable";
  }
}

function gitOutput(root: string, args: string[]): string {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf-8",
    env,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 2000,
  }).trim();
}

function newestSource(sourceRoots: string[]): string | null {
  let newest: { root: string; changedAt: number } | null = null;
  for (const root of sourceRoots) {
    // Only the top of a git checkout counts: a plain copy nested inside some
    // other repo would borrow that repo's history.
    if (!existsSync(canonicalManifestPath(root)) || !existsSync(join(root, ".git"))) continue;
    const changedAt = manifestCommittedAt(root);
    // An unreadable checkout may be the newest one; an older fallback could
    // still list hooks it removed, so stay quiet rather than warn wrongly.
    if (changedAt === "unreadable") return null;
    if (changedAt === null) continue;
    // Ties keep the earlier candidate, the order the dotfiles shim looks.
    if (!newest || changedAt > newest.changedAt) newest = { root, changedAt };
  }
  return newest?.root ?? null;
}
