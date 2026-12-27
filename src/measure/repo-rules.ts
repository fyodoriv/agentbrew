/**
 * Usage gap G26: the repos used in the last 14 days, and whether Codex reads all
 * of their rules. The rules of the limit live in `codex-instruction-bytes.ts`.
 *
 *   node --import tsx src/measure/repo-rules.ts            "<owned repos over the limit> <owned repos>"
 *   node --import tsx src/measure/repo-rules.ts --details  one line per repo, names included
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome } from "../utils.js";
import { collectCodexInstructionBytes } from "./codex-instruction-bytes.js";

interface Repo {
  root: string;
  /** The git folder that a repo's worktrees share. */
  gitDir: string;
}

function readIfPresent(file: string): string {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

/** The repo of a linked worktree or submodule, from its `.git` file. */
function linkedRepo(dir: string): Repo | undefined {
  const target = /^gitdir: (.+)$/m.exec(readFileSync(join(dir, ".git"), "utf8"))?.[1];
  if (!target) return undefined;
  const own = resolve(dir, target.trim());
  const shared = readIfPresent(join(own, "commondir")).trim();
  const gitDir = shared ? resolve(own, shared) : own;
  return { root: basename(gitDir) === ".git" ? dirname(gitDir) : dir, gitDir };
}

/** The repo that holds `folder`. A linked worktree belongs to its main checkout. */
function findRepo(folder: string): Repo | undefined {
  for (let dir = resolve(folder); ; dir = dirname(dir)) {
    const dot = join(dir, ".git");
    const stat = statSync(dot, { throwIfNoEntry: false });
    if (stat) return stat.isDirectory() ? { root: dir, gitDir: dot } : linkedRepo(dir);
    if (dirname(dir) === dir) return undefined;
  }
}

/** The owner in the origin URL (else the first remote's). A local path has none. */
function remoteOwner(gitDir: string): string | undefined {
  const remotes = new Map<string, string>();
  let remote: string | undefined;
  for (const line of readIfPresent(join(gitDir, "config")).split("\n")) {
    if (line.trimStart().startsWith("[")) remote = /^\s*\[remote "(.*)"\]/.exec(line)?.[1];
    const url = remote === undefined ? undefined : /^\s*url\s*=\s*(\S+)/.exec(line)?.[1];
    if (remote !== undefined && url) remotes.set(remote, url);
  }
  const url = remotes.get("origin") ?? remotes.values().next().value;
  if (!url || url.startsWith("file:") || !/^(\w+:\/\/|[^/]+:)/.test(url)) return undefined;
  return /[/:]([^/:]+)\/[^/]+\/?$/.exec(url)?.[1]?.toLowerCase();
}

/** The accounts whose repos count: the `gh` logins and the owner of this checkout. */
function ownAccounts(): Set<string> {
  const logins = readIfPresent(expandHome("~/.config/gh/hosts.yml")).matchAll(/^\s+user:\s*(\S+)/gm);
  const accounts = new Set([...logins].map((match) => match[1].toLowerCase()));
  const checkout = findRepo(dirname(fileURLToPath(import.meta.url)));
  const owner = checkout && remoteOwner(checkout.gitDir);
  if (owner) accounts.add(owner);
  return accounts;
}

/** The folders that chats of the last 14 days started in. Throws on a stale archive. */
function usedFolders(): string[] {
  const database = `file:${expandHome("~/.agentsview/sessions.db")}?mode=ro`;
  const query = (sql: string) =>
    execFileSync("sqlite3", ["-readonly", "-cmd", ".timeout 20000", database, sql], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  if (query("select julianday('now')-julianday(max(started_at))<=1 from sessions").trim() !== "1") {
    throw new Error("the session archive is stale");
  }
  return query(
    "select distinct coalesce(nullif(start_cwd,''),cwd) from sessions where started_at>=strftime('%Y-%m-%dT%H:%M:%SZ','now','-14 days')",
  )
    .split("\n")
    .filter((folder) => folder.startsWith(sep));
}

/** A copy under a temp folder is shown, not counted. */
function isScratch(root: string): boolean {
  const inside = (folder: string) => existsSync(folder) && realpathSync(root).startsWith(realpathSync(folder) + sep);
  return !inside(expandHome("~")) && [tmpdir(), "/tmp"].some(inside);
}

export function measureRepoRules() {
  const accounts = ownAccounts();
  const repos = new Map<string, Repo>();
  let notFound = 0;
  for (const folder of usedFolders()) {
    if (!existsSync(folder)) {
      notFound += 1;
      continue;
    }
    const repo = findRepo(folder);
    if (repo && existsSync(repo.root)) repos.set(repo.gitDir, repo);
  }

  const rows = [...repos.values()].map(({ root, gitDir }) => {
    const sizes = collectCodexInstructionBytes(root);
    if (!sizes) throw new Error("a repo's rules cannot be read");
    const remote = remoteOwner(gitDir);
    const owner = isScratch(root) ? "scratch" : remote === undefined || accounts.has(remote) ? "owned" : "other";
    return {
      name: basename(root),
      owner,
      over: sizes.project.overLimit || sizes.combined.status === "above-limit",
      projectBytes: sizes.project.bytes,
      combinedBytes: sizes.combined.bytes,
      limit: sizes.projectDocMaxBytes,
    };
  });
  return { rows, notFound };
}

function main(args: string[]): void {
  const { rows, notFound } = measureRepoRules();
  if (args.includes("--details")) {
    console.log("state\towner\tproject bytes\twith global\tlimit\trepo");
    for (const row of rows.sort((a, b) => b.combinedBytes - a.combinedBytes)) {
      const state = [row.over ? "over" : "fits", row.owner];
      console.log([...state, row.projectBytes, row.combinedBytes, row.limit, row.name].join("\t"));
    }
    console.log(`folders not found: ${notFound}`);
    return;
  }
  const owned = rows.filter((row) => row.owner === "owned");
  console.log(`${owned.filter((row) => row.over).length} ${owned.length}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    main(process.argv.slice(2));
  } catch {
    // An error may hold a path or config text.
    console.error("repo-rules: not readable");
    process.exit(1);
  }
}
