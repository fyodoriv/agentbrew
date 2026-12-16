import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { realignDivergedCache } from "./cache-realign.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd, stdio: "pipe", encoding: "utf-8" },
  ).trim();
}

function commit(dir: string, file: string, text: string): string {
  writeFileSync(join(dir, file), text);
  git(dir, "add", file);
  git(dir, "commit", "-q", "-m", `chore: edit ${file}`);
  return git(dir, "rev-parse", "HEAD");
}

/** origin with history A; a cache clone with one local-only commit; origin rewritten to B. */
function divergedCache(): { cache: string; originHead: string; localSha: string } {
  const root = mkdtempSync(join(tmpdir(), "cache-realign-"));
  const origin = join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const work = join(root, "work");
  git(root, "clone", "-q", origin, work);
  commit(work, "a.txt", "a");
  git(work, "push", "-q", "origin", "HEAD:main");

  const cache = join(root, "cache");
  git(root, "clone", "-q", origin, cache);
  const localSha = commit(cache, "local.txt", "local only");

  // Rewrite upstream history (orphan root), like a public-history rewrite.
  git(work, "checkout", "-q", "--orphan", "fresh");
  git(work, "rm", "-q", "-rf", ".");
  commit(work, "b.txt", "b");
  git(work, "push", "-q", "-f", "origin", "fresh:main");
  const originHead = git(work, "rev-parse", "HEAD");
  return { cache, originHead, localSha };
}

describe("realignDivergedCache", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("realigns the cache, not the repo a git hook points GIT_DIR at", () => {
    const { cache, originHead } = divergedCache();
    const victim = mkdtempSync(join(tmpdir(), "cache-realign-victim-"));
    git(victim, "init", "-q", "-b", "main");
    const victimHead = commit(victim, "keep.txt", "keep");
    vi.stubEnv("GIT_DIR", join(victim, ".git"));

    const result = realignDivergedCache(cache);

    vi.unstubAllEnvs();
    expect(result.status).toBe("realigned");
    expect(git(cache, "rev-parse", "HEAD")).toBe(originHead);
    expect(git(victim, "rev-parse", "HEAD")).toBe(victimHead);
    expect(git(victim, "branch", "--list", "salvage/*")).toBe("");
  });

  it("resets a diverged cache to upstream and keeps local commits on a salvage branch", () => {
    const { cache, originHead, localSha } = divergedCache();
    expect(() => git(cache, "pull", "--ff-only", "-q")).toThrow();

    const result = realignDivergedCache(cache, new Date("2026-10-10T00:00:00Z"));

    expect(result.status).toBe("realigned");
    expect(git(cache, "rev-parse", "HEAD")).toBe(originHead);
    if (result.status !== "realigned") return;
    expect(result.salvageBranch).toMatch(/^salvage\/2026-10-10-/);
    expect(git(cache, "rev-parse", result.salvageBranch ?? "")).toBe(localSha);
  });

  it("refuses to reset a checkout with uncommitted edits and names the dirty files", () => {
    const root = mkdtempSync(join(tmpdir(), "cache-realign-dirty-"));
    const origin = join(root, "origin.git");
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    const work = join(root, "work");
    git(root, "clone", "-q", origin, work);
    commit(work, "SKILL.md", "v1\n");
    git(work, "push", "-q", "origin", "HEAD:main");
    const cache = join(root, "cache");
    git(root, "clone", "-q", origin, cache);
    const cachedHead = git(cache, "rev-parse", "HEAD");
    writeFileSync(join(cache, "SKILL.md"), "v1\nUSER LOCAL EDIT\n");
    commit(work, "SKILL.md", "v2\n");
    git(work, "push", "-q", "origin", "HEAD:main");
    expect(() => git(cache, "pull", "--ff-only", "-q")).toThrow();

    const result = realignDivergedCache(cache);

    expect(result).toEqual({ status: "dirty", files: ["SKILL.md"] });
    expect(readFileSync(join(cache, "SKILL.md"), "utf-8")).toBe("v1\nUSER LOCAL EDIT\n");
    expect(git(cache, "rev-parse", "HEAD")).toBe(cachedHead);
  });

  it("reports failure when the remote cannot be reached, so callers keep warning", () => {
    const { cache } = divergedCache();
    git(cache, "remote", "set-url", "origin", join(tmpdir(), "does-not-exist.git"));

    expect(realignDivergedCache(cache).status).toBe("failed");
  });
});
