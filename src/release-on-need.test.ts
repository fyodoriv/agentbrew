import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  bump,
  commitLevel,
  formula,
  gateProblem,
  planRelease,
  releaseNotes,
  updateTap,
  // @ts-expect-error -- plain ESM script without type declarations
} from "../scripts/release-on-need.mjs";

const script = resolve(import.meta.dirname, "..", "scripts", "release-on-need.mjs");

describe("commitLevel", () => {
  it.each([
    ["feat: add a thing", "minor"],
    ["feat(sync): add a thing", "minor"],
    ["fix: repair a thing", "patch"],
    ["perf(hooks): faster", "patch"],
    ["feat!: drop a flag", "major"],
    ["refactor(cli)!: rename a command", "major"],
    ["docs: explain", null],
    ["chore: tidy", null],
    ["test: pin", null],
    ["Merge branch main", null],
  ])("%s → %s", (subject, level) => {
    expect(commitLevel({ subject })).toBe(level);
  });

  it("reads a BREAKING CHANGE footer on any type", () => {
    expect(commitLevel({ subject: "chore: move", body: "Details.\n\nBREAKING CHANGE: config moved" })).toBe("major");
    expect(commitLevel({ subject: "docs: note", body: "BREAKING-CHANGE: yes" })).toBe("major");
  });
});

describe("bump", () => {
  it("bumps minor for a breaking change while 0.x", () => {
    expect(bump("0.3.4", "major")).toBe("0.4.0");
  });
  it("bumps major for a breaking change from 1.x", () => {
    expect(bump("1.2.3", "major")).toBe("2.0.0");
  });
  it("bumps minor for feat and patch for fix or perf", () => {
    expect(bump("1.2.3", "minor")).toBe("1.3.0");
    expect(bump("1.2.3", "patch")).toBe("1.2.4");
  });
});

describe("planRelease", () => {
  const tagged = { lastTag: "v1.2.3", packageVersion: "1.0.0" };

  it("releases nothing for docs, chore and test commits", () => {
    const plan = planRelease({
      ...tagged,
      commits: [{ subject: "docs: a" }, { subject: "chore: b" }, { subject: "test: c" }],
    });
    expect(plan.release).toBe(false);
    expect(plan.reason).toContain("v1.2.3");
  });

  it("releases nothing when no commit landed", () => {
    expect(planRelease({ ...tagged, commits: [] }).release).toBe(false);
  });

  it.each([
    [[{ subject: "fix: a" }, { subject: "perf: b" }], "1.2.4"],
    [[{ subject: "fix: a" }, { subject: "feat: b" }], "1.3.0"],
    [[{ subject: "feat: a" }, { subject: "fix!: b" }], "2.0.0"],
  ])("picks the highest level among %j", (commits, version) => {
    expect(planRelease({ ...tagged, commits })).toMatchObject({ release: true, version });
  });

  it("releases an untagged package.json version as is", () => {
    const plan = planRelease({ lastTag: "v0.3.4", packageVersion: "1.0.0", commits: [{ subject: "fix: a" }] });
    expect(plan).toMatchObject({ release: true, version: "1.0.0" });
  });

  it("uses package.json when no tag exists", () => {
    expect(planRelease({ lastTag: null, packageVersion: "0.1.0", commits: [{ subject: "feat: a" }] })).toMatchObject({
      release: true,
      version: "0.1.0",
    });
  });
});

describe("gateProblem", () => {
  const green = [
    { name: "Linux verification", status: "completed", conclusion: "success" },
    { name: "Linux hook fixtures", status: "completed", conclusion: "success" },
    { name: "No private identity / content leaks", status: "completed", conclusion: "success" },
    { name: "verify timeout probe (macos-latest)", status: "completed", conclusion: "skipped" },
    { name: "Release on need", status: "in_progress", conclusion: null },
  ];

  it("passes when every other check passed", () => {
    expect(gateProblem({ checkRuns: green, ownCheck: "Release on need" })).toBeNull();
  });

  it("blocks a failed check", () => {
    const runs = [...green, { name: "Revamp negative controls", status: "completed", conclusion: "failure" }];
    expect(gateProblem({ checkRuns: runs, ownCheck: "Release on need" })).toContain(
      "Revamp negative controls (failure)",
    );
  });

  it("blocks a cancelled check", () => {
    const runs = [...green, { name: "verify (macos-latest)", status: "completed", conclusion: "cancelled" }];
    expect(gateProblem({ checkRuns: runs, ownCheck: "Release on need" })).toContain("cancelled");
  });

  it("waits for a running check", () => {
    const runs = [...green, { name: "verify (macos-latest)", status: "queued", conclusion: null }];
    expect(gateProblem({ checkRuns: runs, ownCheck: "Release on need" })).toContain("still running");
  });

  it.each(["Linux verification", "Linux hook fixtures"])("requires a successful %s job", (name) => {
    const runs = green.filter((run) => run.name !== name);
    runs.push({ name: "verify (ubuntu-latest)", status: "completed", conclusion: "success" });
    expect(gateProblem({ checkRuns: runs, ownCheck: "Release on need" })).toContain(name);
    runs.push({ name, status: "completed", conclusion: "skipped" });
    expect(gateProblem({ checkRuns: runs, ownCheck: "Release on need" })).toContain(name);
  });

  it("blocks when the leak check never ran", () => {
    const runs = green.filter((run) => run.name !== "No private identity / content leaks");
    expect(gateProblem({ checkRuns: runs, ownCheck: "Release on need" })).toContain("required checks missing");
  });

  it("blocks a failed commit status", () => {
    expect(
      gateProblem({ checkRuns: green, statuses: [{ context: "ext", state: "failure" }], ownCheck: "Release on need" }),
    ).toContain("ext (failure)");
  });
});

describe("releaseNotes", () => {
  it("groups user-facing commits and links the full list", () => {
    const notes = releaseNotes({
      version: "1.3.0",
      lastTag: "v1.2.3",
      commits: [{ subject: "feat: add x" }, { subject: "fix: y" }, { subject: "docs: z" }],
    });
    expect(notes).toContain("## Features\n\n- feat: add x");
    expect(notes).toContain("## Fixes\n\n- fix: y");
    expect(notes).not.toContain("docs: z");
    expect(notes).toContain("compare/v1.2.3...v1.3.0");
  });

  it("caps a long section", () => {
    const commits = Array.from({ length: 5 }, (_, i) => ({ subject: `fix: ${i}` }));
    expect(releaseNotes({ version: "1.0.1", lastTag: null, commits, limit: 2 })).toContain("…and 3 more");
  });
});

describe("formula", () => {
  const sha = "a".repeat(64);
  const url = "https://github.com/fyodoriv/agentbrew/releases/download/v1.0.0/agentbrew-1.0.0.tgz";

  it("writes a node formula for the release tarball", () => {
    const text = formula({ version: "1.0.0", url, sha256: sha });
    expect(text).toContain("class Agentbrew < Formula");
    expect(text).toContain(`url "${url}"`);
    expect(text).toContain(`sha256 "${sha}"`);
    expect(text).toContain('depends_on "node"');
  });

  it("refuses a bad checksum or a non-GitHub url", () => {
    expect(() => formula({ version: "1.0.0", url, sha256: "nope" })).toThrow();
    expect(() => formula({ version: "1.0.0", url: "https://example.com/x.tgz", sha256: sha })).toThrow();
  });
});

describe("updateTap", () => {
  const formulaText = "class Agentbrew < Formula\nend\n";
  type Call = { method: string; body?: { sha?: string; content: string } };

  /** A fake contents API: `existing` is the tap file, or a status code for the read. */
  function fakeApi(existing: string | number, putStatus = 201) {
    const calls: Call[] = [];
    const fetchImpl = async (_url: string, init: { method?: string; body?: string } = {}) => {
      const method = init.method ?? "GET";
      calls.push({ method, body: init.body ? JSON.parse(init.body) : undefined });
      if (method === "PUT") return { ok: putStatus < 300, status: putStatus, json: async () => ({}) };
      if (typeof existing === "number") return { ok: false, status: existing, json: async () => ({}) };
      const content = Buffer.from(existing).toString("base64").replace(/.{60}/g, "$&\n");
      return { ok: true, status: 200, json: async () => ({ sha: "b".repeat(40), content }) };
    };
    return { calls, fetchImpl };
  }

  it("creates the formula when the tap has none", async () => {
    const api = fakeApi(404);
    expect(await updateTap({ formulaText, version: "1.0.0", token: "t", fetchImpl: api.fetchImpl })).toBe("created");
    expect(api.calls[1]?.body?.sha).toBeUndefined();
    expect(Buffer.from(api.calls[1]?.body?.content ?? "", "base64").toString()).toBe(formulaText);
  });

  it("updates a stale formula with its current blob sha", async () => {
    const api = fakeApi("class Agentbrew < Formula\n  # old\nend\n");
    expect(await updateTap({ formulaText, version: "1.0.1", token: "t", fetchImpl: api.fetchImpl })).toBe("updated");
    expect(api.calls[1]?.body?.sha).toBe("b".repeat(40));
  });

  it("leaves an identical formula alone, so a rerun after a full release writes nothing", async () => {
    const api = fakeApi(formulaText);
    expect(await updateTap({ formulaText, version: "1.0.0", token: "t", fetchImpl: api.fetchImpl })).toBe("unchanged");
    expect(api.calls.map((call) => call.method)).toEqual(["GET"]);
  });

  it("retries a formula push that failed: the first run throws, the rerun writes it", async () => {
    const failed = fakeApi(404, 503);
    await expect(updateTap({ formulaText, version: "1.0.0", token: "t", fetchImpl: failed.fetchImpl })).rejects.toThrow(
      "HTTP 503",
    );
    const rerun = fakeApi(404);
    expect(await updateTap({ formulaText, version: "1.0.0", token: "t", fetchImpl: rerun.fetchImpl })).toBe("created");
  });

  it("fails loudly when the tap cannot be read or no token is given", async () => {
    await expect(
      updateTap({ formulaText, version: "1.0.0", token: "t", fetchImpl: fakeApi(401).fetchImpl }),
    ).rejects.toThrow("HTTP 401");
    await expect(updateTap({ formulaText, version: "1.0.0", token: "" })).rejects.toThrow("no tap token");
  });
});

describe("plan command on a real git history", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function repo(): (args: string[]) => string {
    const dir = mkdtempSync(join(tmpdir(), "release-on-need-"));
    dirs.push(dir);
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    };
    const run = (args: string[]): string => {
      const [cmd, ...rest] = args;
      const out = spawnSync(cmd as string, rest, { cwd: dir, env, encoding: "utf8" });
      if (out.status !== 0) throw new Error(`${args.join(" ")}: ${out.stderr}`);
      return out.stdout;
    };
    run(["git", "init", "-q", "-b", "main"]);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "0.1.0" }));
    run(["git", "add", "package.json"]);
    run(["git", "commit", "-qm", "chore: start"]);
    run(["git", "tag", "-a", "v0.1.0", "-m", "v0.1.0"]);
    return run;
  }

  it("plans nothing after docs-only commits, then a minor after a feat, and re-plans the same tag on a re-run", () => {
    const run = repo();
    run(["git", "commit", "-q", "--allow-empty", "-m", "docs: words"]);
    expect(run(["node", script, "plan"])).toContain("release=false");

    run(["git", "commit", "-q", "--allow-empty", "-m", "feat: thing"]);
    const notes = join(dirs[0] as string, "notes.md");
    const first = run(["node", script, "plan", "--notes", notes]);
    expect(first).toContain("release=true");
    expect(first).toContain("tag=v0.2.0");
    expect(first).toContain("last_tag=v0.1.0");
    expect(readFileSync(notes, "utf8")).toContain("- feat: thing");

    // A tag already on HEAD (a re-run after a partial release) plans the same version.
    run(["git", "tag", "-a", "v0.2.0", "-m", "v0.2.0"]);
    expect(run(["node", script, "plan"])).toContain("tag=v0.2.0");
  });
});
