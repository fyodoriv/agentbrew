import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { staleRuntimeWarning } from "./stale-runtime.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A plain copy of agentbrew with no git history, like a runtime copy. */
function repoWithHooks(ids: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "stale-runtime-"));
  dirs.push(root);
  mkdirSync(join(root, "hooks"), { recursive: true });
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

/** A source checkout: the same files, committed to git at `date`. */
function sourceRepo(ids: string[], date = "2026-06-01T00:00:00Z"): string {
  const root = repoWithHooks(ids);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { env, stdio: "ignore" });
  git("init", "-q");
  git("add", "hooks/manifest.yaml");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "m");
  return root;
}

describe("staleRuntimeWarning", () => {
  it("names the hooks a stale runtime copy lacks and how to repair", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const source = sourceRepo(["a-hook", "goal-judges-before-stop"]);
    const warning = staleRuntimeWarning(runtime, [source]);
    expect(warning).toContain("goal-judges-before-stop");
    expect(warning).toContain(runtime);
    expect(warning).toContain(`cd ${source} && npm run build && node dist/cli.js sync`);
  });

  it("stays quiet when the runtime has every source hook", () => {
    const runtime = repoWithHooks(["a-hook", "b-hook"]);
    const source = sourceRepo(["a-hook"]);
    expect(staleRuntimeWarning(runtime, [source])).toBeNull();
  });

  it("stays quiet when the runtime is the source repo", () => {
    const source = sourceRepo(["a-hook"]);
    expect(staleRuntimeWarning(source, [source])).toBeNull();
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

  it("ignores a source copy without git history, even with a newer file time", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const current = sourceRepo(["a-hook"], "2020-01-01T00:00:00Z");
    const plainCopy = repoWithHooks(["a-hook", "only-in-plain-copy"]);
    expect(staleRuntimeWarning(runtime, [plainCopy, current])).toBeNull();
  });
});
