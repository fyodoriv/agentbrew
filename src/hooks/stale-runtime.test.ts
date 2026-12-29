import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as repoRoot from "../core/repo-root.js";
import { syncHooks } from "../sync/hooks-sync.js";
import * as deploy from "./deploy.js";
import { defaultSourceRepoCandidates, staleRuntimeWarning } from "./stale-runtime.js";

vi.mock("../state.js", () => ({ loadState: () => ({ agents: [] }) }));

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A plain copy of agentbrew with no git history, like a runtime copy. */
function repoWithHooks(ids: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "stale-runtime-"));
  dirs.push(root);
  mkdirSync(join(root, "hooks", "checks"), { recursive: true });
  for (const id of ids) writeFileSync(join(root, "hooks", "checks", `${id}.sh`), "#!/bin/bash\nexit 0\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "agentbrew" }));
  const hooks = ids
    .map(
      (id) =>
        `  - id: ${id}\n    description: d\n    event: Stop\n    script: checks/${id}.sh\n    tier: deterministic\n    verdict: block\n`,
    )
    .join("");
  writeFileSync(join(root, "hooks", "manifest.yaml"), `version: 1\nhooks:\n${hooks}`);
  return root;
}

/** The test env without inherited git repo pointers, so git only touches the fixture. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

/** A source checkout: the same files, committed to git at `date`. */
function sourceRepo(ids: string[], date = "2026-06-01T00:00:00Z"): string {
  const root = repoWithHooks(ids);
  const env = { ...gitEnv(), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { env, stdio: "ignore" });
  git("init", "-q");
  git("add", "hooks");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "m");
  return root;
}

describe("staleRuntimeWarning", () => {
  it.each(["missing IDs", "matching IDs"])("warns in compact sync and repairs scripts with %s", async (scenario) => {
    const ids = ["changed-hook", "missing-hook", "same-hook"];
    const source = sourceRepo(ids);
    const runtime = repoWithHooks(scenario === "missing IDs" ? ["same-hook"] : ids);
    if (scenario === "matching IDs") {
      writeFileSync(join(runtime, "hooks/checks/changed-hook.sh"), "exit 1\n");
      rmSync(join(runtime, "hooks/checks/missing-hook.sh"));
    }
    const deployed = join(runtime, "deployed");
    vi.spyOn(deploy, "defaultDeployDir").mockReturnValue(deployed);
    vi.stubEnv("AGENTBREW_SOURCE_REPO", source);
    const root = vi.spyOn(repoRoot, "findAgentbrewRepoRoot").mockReturnValue(runtime);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

    const firstSync = syncHooks({ compact: true });
    if (scenario === "matching IDs") {
      await expect(firstSync).rejects.toThrow(/missing-hook\.sh.*script missing/);
    } else {
      await expect(firstSync).resolves.toBeUndefined();
    }
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("changed-hook, missing-hook"));
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(`cd '${source}' && npm run build && node dist/cli.js sync`),
    );

    expect(stderr.mock.calls.filter(([line]) => String(line).includes("[stale-runtime]"))).toHaveLength(1);
    expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining("same-hook"));
    root.mockReturnValue(source);
    await syncHooks();
    for (const id of ids) {
      expect(readFileSync(join(deployed, `${id}.sh`))).toEqual(readFileSync(join(source, "hooks/checks", `${id}.sh`)));
    }
  });

  it("ignores uncommitted script edits in the source checkout", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const source = sourceRepo(["a-hook"]);
    writeFileSync(join(source, "hooks/checks/a-hook.sh"), "exit 1\n");
    expect(staleRuntimeWarning(runtime, [source])).toBeNull();
  });

  it("names the hooks a stale runtime copy lacks and how to repair", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const source = sourceRepo(["a-hook", "goal-judges-before-stop"]);
    const warning = staleRuntimeWarning(runtime, [source]);
    expect(warning).toContain("goal-judges-before-stop");
    expect(warning).toContain(runtime);
    expect(warning).toContain(`cd '${source}' && npm run build && node dist/cli.js sync`);
  });

  it("stays quiet when the runtime has every source hook", () => {
    const runtime = repoWithHooks(["a-hook", "b-hook"]);
    const source = sourceRepo(["a-hook"]);
    expect(staleRuntimeWarning(runtime, [source])).toBeNull();
  });

  it("stays quiet when the runtime is itself a source checkout behind a newer one", () => {
    const runtime = sourceRepo(["a-hook"], "2020-01-01T00:00:00Z");
    const newer = sourceRepo(["a-hook", "only-in-newer"], "2026-06-01T00:00:00Z");
    expect(staleRuntimeWarning(runtime, [runtime, newer])).toBeNull();
  });

  it("skips missing or non-agentbrew source candidates", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const other = mkdtempSync(join(tmpdir(), "stale-runtime-other-"));
    dirs.push(other);
    expect(staleRuntimeWarning(runtime, [join(other, "nope"), other])).toBeNull();
  });

  it("never warns for a git checkout, whose branch may drop hooks on purpose", () => {
    const runtime = sourceRepo(["a-hook"]);
    const source = sourceRepo(["a-hook", "removed-on-branch"]);
    expect(staleRuntimeWarning(runtime, [source])).toBeNull();
  });

  it("picks the newest source by git commit time, not file time", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const current = sourceRepo(["a-hook", "new-hook"], "2026-06-01T00:00:00Z");
    // Written later, so its file time is newer, but its commit is older.
    const oldClone = sourceRepo(["a-hook", "removed-later"], "2020-01-01T00:00:00Z");
    const warning = staleRuntimeWarning(runtime, [oldClone, current]);
    expect(warning).toContain("new-hook");
    expect(warning).not.toContain("removed-later");
    expect(warning).toContain(current);
  });

  it("continues past missing and plain copies to the git source", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const plain = repoWithHooks(["a-hook"]);
    const source = sourceRepo(["a-hook", "new-hook"]);
    expect(staleRuntimeWarning(runtime, [join(plain, "missing"), plain, source])).toContain("new-hook");
  });

  it("prints a repair command that enters a path with spaces and a quote", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const source = join(runtime, "fixture's checkout");
    renameSync(sourceRepo(["a-hook", "new-hook"]), source);
    const warning = staleRuntimeWarning(runtime, [source]);
    const cd = warning?.match(/Repair: +(cd .+) && npm run build/)?.[1];
    expect(cd).toBeDefined();
    const cwd = execFileSync("sh", ["-c", `${cd} && pwd`], { encoding: "utf8" });
    expect(cwd.trim()).toBe(source);
  });

  it("ignores a source copy without git history, even with a newer file time", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const current = sourceRepo(["a-hook", "new-hook"], "2020-01-01T00:00:00Z");
    const plainCopy = repoWithHooks(["a-hook", "only-in-plain-copy"]);
    const warning = staleRuntimeWarning(runtime, [plainCopy, current]);
    expect(warning).toContain("new-hook");
    expect(warning).not.toContain("only-in-plain-copy");
  });

  it("prints the exact warning, with missing hooks sorted and counted", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const source = sourceRepo(["z-hook", "a-hook", "m-hook"]);
    expect(staleRuntimeWarning(runtime, [source])).toBe(
      [
        "[stale-runtime]",
        "This agentbrew runtime is older than the source repo, so sync skipped 2 hook(s): m-hook, z-hook.",
        `  Runtime: ${runtime}`,
        `  Source:  ${source}`,
        `  Repair:  cd '${source}' && npm run build && node dist/cli.js sync`,
      ].join("\n"),
    );
  });

  it("picks the newest source in either candidate order", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const current = sourceRepo(["a-hook", "new-hook"], "2026-06-01T00:00:00Z");
    const oldClone = sourceRepo(["a-hook", "removed-later"], "2020-01-01T00:00:00Z");
    const warning = staleRuntimeWarning(runtime, [current, oldClone]);
    expect(warning).toContain("new-hook");
    expect(warning).not.toContain("removed-later");
  });

  it("never warns for a git worktree, whose .git is a file", () => {
    const main = sourceRepo(["a-hook", "removed-on-branch"]);
    const worktree = join(mkdtempSync(join(tmpdir(), "stale-runtime-wt-")), "wt");
    dirs.push(worktree, join(worktree, ".."));
    execFileSync("git", ["-C", main, "worktree", "add", "-q", "--detach", worktree], {
      env: gitEnv(),
      stdio: "ignore",
    });
    writeFileSync(join(worktree, "hooks", "manifest.yaml"), "version: 1\nhooks: []\n");
    expect(staleRuntimeWarning(worktree, [main])).toBeNull();
  });

  it("ignores a git source whose manifest is not committed", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const untracked = repoWithHooks(["a-hook", "only-untracked"]);
    const env = gitEnv();
    const git = (...args: string[]) => execFileSync("git", ["-C", untracked, ...args], { env, stdio: "ignore" });
    git("init", "-q");
    git("add", "package.json");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "other file");
    expect(staleRuntimeWarning(runtime, [untracked])).toBeNull();
  });

  it("ignores a source whose git history cannot be read", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const broken = repoWithHooks(["a-hook", "from-broken"]);
    writeFileSync(join(broken, ".git"), "gitdir: /nonexistent\n");
    expect(staleRuntimeWarning(runtime, [broken])).toBeNull();
  });

  it("stays quiet when the runtime manifest is missing or unreadable", () => {
    const source = sourceRepo(["a-hook"]);
    const noManifest = mkdtempSync(join(tmpdir(), "stale-runtime-empty-"));
    dirs.push(noManifest);
    expect(staleRuntimeWarning(noManifest, [source])).toBeNull();
    const broken = repoWithHooks([]);
    writeFileSync(join(broken, "hooks", "manifest.yaml"), "hooks: [unclosed\n");
    expect(staleRuntimeWarning(broken, [source])).toBeNull();
  });

  it("reads the fixture, not an inherited GIT_DIR", () => {
    // A decoy repo with no commits: if git read it, the real source would look uncommitted.
    const decoy = mkdtempSync(join(tmpdir(), "stale-runtime-decoy-"));
    dirs.push(decoy);
    execFileSync("git", ["-C", decoy, "init", "-q"], { env: gitEnv(), stdio: "ignore" });
    const runtime = repoWithHooks(["a-hook"]);
    const source = sourceRepo(["a-hook", "new-hook"]);
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(decoy, ".git");
    try {
      expect(staleRuntimeWarning(runtime, [source])).toContain("new-hook");
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });

  it("ranks sources by the manifest's commit, not by newer commits to other files", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const current = sourceRepo(["a-hook", "new-hook"], "2026-06-01T00:00:00Z");
    const oldClone = sourceRepo(["a-hook", "removed-later"], "2020-01-01T00:00:00Z");
    const env = { ...gitEnv(), GIT_AUTHOR_DATE: "2027-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2027-01-01T00:00:00Z" };
    const git = (...args: string[]) => execFileSync("git", ["-C", oldClone, ...args], { env, stdio: "ignore" });
    git("add", "package.json");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "later, unrelated");
    const warning = staleRuntimeWarning(runtime, [oldClone, current]);
    expect(warning).toContain("new-hook");
    expect(warning).not.toContain("removed-later");
  });

  it("stays quiet when the committed source's manifest is now unreadable", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const source = sourceRepo(["a-hook", "new-hook"]);
    writeFileSync(join(source, "hooks", "manifest.yaml"), "hooks: [unclosed\n");
    expect(staleRuntimeWarning(runtime, [source])).toBeNull();
  });

  it("stays quiet instead of falling back when the newest source's history is unreadable", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const older = sourceRepo(["a-hook", "removed-later"], "2020-01-01T00:00:00Z");
    const broken = repoWithHooks(["a-hook", "new-hook"]);
    writeFileSync(join(broken, ".git"), "gitdir: /nonexistent\n");
    expect(staleRuntimeWarning(runtime, [broken, older])).toBeNull();
    expect(staleRuntimeWarning(runtime, [older, broken])).toBeNull();
  });

  it("ignores a plain copy nested inside another git repo", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const parent = sourceRepo(["a-hook"]);
    const nested = join(parent, "copy");
    mkdirSync(join(nested, "hooks"), { recursive: true });
    writeFileSync(
      join(nested, "hooks", "manifest.yaml"),
      "version: 1\nhooks:\n  - id: only-nested\n    description: d\n    event: Stop\n    script: checks/x.sh\n    tier: deterministic\n    verdict: block\n",
    );
    const env = gitEnv();
    execFileSync("git", ["-C", parent, "add", "copy"], { env, stdio: "ignore" });
    execFileSync(
      "git",
      ["-C", parent, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "nested"],
      { env, stdio: "ignore" },
    );
    expect(staleRuntimeWarning(runtime, [nested])).toBeNull();
  });

  it("keeps the earlier candidate when two sources share a commit time", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const first = sourceRepo(["a-hook", "from-first"], "2026-06-01T00:00:00Z");
    const second = sourceRepo(["a-hook", "from-second"], "2026-06-01T00:00:00Z");
    expect(staleRuntimeWarning(runtime, [first, second])).toContain("from-first");
    expect(staleRuntimeWarning(runtime, [second, first])).toContain("from-second");
  });
});

describe("defaultSourceRepoCandidates", () => {
  const keys = ["AGENTBREW_SOURCE_REPO", "DOTFILES_REPOS_DIR"] as const;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of keys) saved[key] = process.env[key];
  });
  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("puts the env sources first, in the shim's order", () => {
    process.env.AGENTBREW_SOURCE_REPO = "/env/src";
    process.env.DOTFILES_REPOS_DIR = "/repos";
    const list = defaultSourceRepoCandidates();
    expect(list.slice(0, 2)).toEqual(["/env/src", join("/repos", "agentbrew")]);
    expect(list).toHaveLength(4);
  });

  it("skips an empty source override", () => {
    process.env.AGENTBREW_SOURCE_REPO = "";
    delete process.env.DOTFILES_REPOS_DIR;
    const list = defaultSourceRepoCandidates();
    expect(list).not.toContain("");
    expect(list).toHaveLength(2);
  });

  it("lists only the two home checkouts without the env vars", () => {
    for (const key of keys) delete process.env[key];
    const list = defaultSourceRepoCandidates();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatch(/apps[/\\]agentbrew$/);
    expect(list[1]).toMatch(/apps[/\\]tooling[/\\]agentbrew$/);
  });
});
