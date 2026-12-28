import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getSourceCacheDir } from "../catalog/index-source.js";
import { isAbsoluteGitRemote, isGithubShorthand, resolveGitCloneUrl } from "../git-source-url.js";
import { cacheGitEnv } from "../mcp/git-ref.js";
import type { Source } from "../types.js";
import { expandHome } from "../utils.js";
import { skillDigest } from "./refresh-publication.js";

export const fullRevision = /^[a-f0-9]{40}$/;

export function canonicalSkill(name: string): string {
  return name.normalize("NFKC").toUpperCase().toLowerCase();
}

function sourceLocation(source: Source): string {
  if (source.type === "local") return expandHome(source.url);
  if (source.type === "github" && isGithubShorthand(source.url)) return resolveGitCloneUrl(source.url, source.type);
  if (source.type === "url" && isAbsoluteGitRemote(source.url)) return source.url;
  throw new Error();
}

// Read only committed trees from an independent clone. Never pull into a
// checkout shared with another skill, or run install and prune callbacks.
export function withRefreshSource<T>(
  source: Source,
  name: string,
  previous: string,
  consume: (tree: string, revision: string, baseline: string) => T,
): T {
  const env = cacheGitEnv({ unattended: true });
  const root = mkdtempSync(join(tmpdir(), "ab-refresh-"));
  const repo = join(root, "repo");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
      cwd,
      env: { ...env, GIT_OPTIONAL_LOCKS: "0" },
      encoding: "utf8",
      stdio: "pipe",
      timeout: 30000,
      maxBuffer: 16 * 1024 * 1024,
    }).trimEnd();
  try {
    const local = source.type === "local";
    const url = sourceLocation(source);
    const cache = local ? url : getSourceCacheDir(source);
    if (local || lstatSync(cache, { throwIfNoEntry: false })) {
      if (
        realpathSync(cache) !== cache ||
        git(cache, "rev-parse", "--show-toplevel") !== cache ||
        git(cache, "status", "--porcelain", "--untracked-files=all") ||
        (!local && git(cache, "remote", "get-url", "origin") !== url)
      )
        throw new Error();
    }
    git(root, "clone", "--quiet", "--no-local", "--no-checkout", "--single-branch", "--", url, repo);
    const revision = git(repo, "rev-parse", "HEAD");
    if (!fullRevision.test(revision) || !fullRevision.test(previous)) throw new Error();
    git(repo, "merge-base", "--is-ancestor", previous, revision);
    function checkout(sha: string): string {
      const paths = git(repo, "ls-tree", "-rz", "--name-only", sha).split("\0");
      const matches = paths.filter((path) => {
        const parts = path.split("/");
        return parts.pop() === "SKILL.md" && canonicalSkill(parts.pop() ?? "") === canonicalSkill(name);
      });
      if (matches.length !== 1 || !matches[0].endsWith(`${name}/SKILL.md`)) throw new Error();
      const folder = dirname(matches[0]);
      if (folder.split("/").pop() !== name) throw new Error();
      const entries = git(repo, "ls-tree", "-rz", sha, "--", `:(literal)${folder}`).split("\0").filter(Boolean);
      if (!entries.length || entries.some((entry) => !/^100(644|755) blob /.test(entry))) throw new Error();
      git(repo, "checkout", "--quiet", "--detach", sha);
      return join(repo, folder);
    }
    const baseline = skillDigest(checkout(previous));
    return consume(checkout(revision), revision, baseline);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
