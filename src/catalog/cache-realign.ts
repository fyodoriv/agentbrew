import { execFileSync } from "node:child_process";
import { errorMessage } from "../core/errors.js";
import { gitExec } from "../core/git-retry.js";
import { cacheGitEnv } from "../mcp/git-ref.js";
import {
  assertSourceCheckoutLease,
  isUnknownSourceGitTermination,
  noteSourceGitFailure,
  withSourceCheckoutLeaseSync,
} from "./source-checkout-lease.js";

export type RealignResult =
  | { status: "realigned"; upstream: string; salvageBranch?: string; kept: number }
  | { status: "dirty"; files: string[] }
  | { status: "failed"; reason: string };

// Every git call here runs with repo-pointing variables (GIT_DIR, GIT_WORK_TREE,
// ...) dropped, so a sync started from a git hook resets the cache, never the
// hook's repo.
function git(cachePath: string, args: string[], env: NodeJS.ProcessEnv): string {
  assertSourceCheckoutLease(cachePath);
  try {
    return execFileSync("git", args, { cwd: cachePath, env, stdio: "pipe", timeout: 30_000, encoding: "utf-8" }).trim();
  } catch (error) {
    noteSourceGitFailure(cachePath, error);
    throw error;
  }
}

function resolveUpstream(cachePath: string, env: NodeJS.ProcessEnv): string {
  try {
    return git(cachePath, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], env);
  } catch {
    return git(cachePath, ["rev-parse", "--abbrev-ref", "origin/HEAD"], env);
  }
}

/** Preserve the former tip before switching a verified, clean managed checkout. */
export function checkoutRewrittenCache(
  path: string,
  branch: string,
  before: string,
  target: string,
  env: NodeJS.ProcessEnv,
): void {
  const salvageRef = `refs/heads/salvage/upstream-rewrite-${before}`;
  const saved = git(path, ["for-each-ref", "--format=%(objectname)", salvageRef], env);
  if (saved !== before) {
    git(path, ["update-ref", salvageRef, before, ""], env);
  }
  // Checkout refuses to overwrite conflicting files, including ignored paths.
  git(path, ["checkout", "--quiet", "--no-overwrite-ignore", "-B", branch, target], env);
}

/**
 * Realign a source cache that cannot fast-forward, for example after the
 * upstream history was rewritten. The cache is disposable, so it is reset to
 * its upstream branch. Commits that exist only in the cache are kept on a
 * `salvage/<date>-<sha>` branch first. Returns `dirty` with the changed paths
 * when the checkout has uncommitted edits, because the hard reset would discard
 * them. Returns `failed` when the remote cannot be fetched (offline). In both
 * cases the checkout is untouched; the caller keeps the cached data and warns.
 */
export function realignDivergedCache(cachePath: string, now: Date = new Date()): RealignResult {
  return withSourceCheckoutLeaseSync({ path: cachePath }, () => realignLeasedCache(cachePath, now));
}

/** Paths with uncommitted changes, including untracked files a reset could overwrite. */
function dirtyPaths(cachePath: string, env: NodeJS.ProcessEnv): string[] {
  const changed = git(cachePath, ["diff", "--name-only", "HEAD"], env);
  const untracked = git(cachePath, ["ls-files", "--others", "--exclude-standard", "--directory"], env);
  return [changed, untracked].flatMap((out) => (out ? out.split("\n") : []));
}

function realignLeasedCache(cachePath: string, now: Date): RealignResult {
  const env = cacheGitEnv();
  try {
    assertSourceCheckoutLease(cachePath);
    const files = dirtyPaths(cachePath, env);
    if (files.length > 0) return { status: "dirty", files };
    gitExec(["fetch", "origin", "--quiet"], {
      cwd: cachePath,
      env,
      timeout: 30_000,
      network: true,
      onAttemptError: (error) => {
        noteSourceGitFailure(cachePath, error);
        if (isUnknownSourceGitTermination(error)) throw error;
      },
    });
    const upstream = resolveUpstream(cachePath, env);
    const kept = Number(git(cachePath, ["rev-list", "--count", `${upstream}..HEAD`], env));
    let salvageBranch: string | undefined;
    if (kept > 0) {
      const shortSha = git(cachePath, ["rev-parse", "--short", "HEAD"], env);
      salvageBranch = `salvage/${now.toISOString().slice(0, 10)}-${shortSha}`;
      git(cachePath, ["branch", "-f", salvageBranch, "HEAD"], env);
    }
    git(cachePath, ["reset", "--hard", "--quiet", upstream], env);
    return { status: "realigned", upstream, salvageBranch, kept };
  } catch (error) {
    return { status: "failed", reason: errorMessage(error).split("\n")[0] ?? "unknown" };
  }
}
