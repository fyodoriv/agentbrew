import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { staleRuntimeWarning } from "./stale-runtime.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

describe("staleRuntimeWarning", () => {
  it("names the hooks a stale runtime copy lacks and how to repair", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const source = repoWithHooks(["a-hook", "goal-judges-before-stop"]);
    const warning = staleRuntimeWarning(runtime, [source]);
    expect(warning).toContain("goal-judges-before-stop");
    expect(warning).toContain(runtime);
    expect(warning).toContain(`cd ${source} && npm run build && node dist/cli.js sync`);
  });

  it("stays quiet when the runtime has every source hook", () => {
    const runtime = repoWithHooks(["a-hook", "b-hook"]);
    const source = repoWithHooks(["a-hook"]);
    expect(staleRuntimeWarning(runtime, [source])).toBeNull();
  });

  it("stays quiet when the runtime is the source repo", () => {
    const source = repoWithHooks(["a-hook"]);
    expect(staleRuntimeWarning(source, [source])).toBeNull();
  });

  it("skips missing or non-agentbrew source candidates", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const other = mkdtempSync(join(tmpdir(), "stale-runtime-other-"));
    dirs.push(other);
    expect(staleRuntimeWarning(runtime, [join(other, "nope"), other])).toBeNull();
  });

  it("never warns for a git checkout, whose branch may drop hooks on purpose", () => {
    const runtime = repoWithHooks(["a-hook"]);
    mkdirSync(join(runtime, ".git"));
    const source = repoWithHooks(["a-hook", "removed-on-branch"]);
    expect(staleRuntimeWarning(runtime, [source])).toBeNull();
  });

  it("compares with the newest source copy only", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const oldClone = repoWithHooks(["a-hook", "removed-later"]);
    const current = repoWithHooks(["a-hook", "new-hook"]);
    const old = new Date("2026-01-01T00:00:00Z");
    utimesSync(join(oldClone, "hooks", "manifest.yaml"), old, old);
    const warning = staleRuntimeWarning(runtime, [oldClone, current]);
    expect(warning).toContain("new-hook");
    expect(warning).not.toContain("removed-later");
    expect(warning).toContain(current);
  });

  it("picks the newest source by git commit time, not file time", () => {
    const commit = (root: string, date: string) => {
      const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
      const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { env, stdio: "ignore" });
      git("init", "-q");
      git("add", "hooks/manifest.yaml");
      git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "m");
    };
    const runtime = repoWithHooks(["a-hook"]);
    const current = repoWithHooks(["a-hook", "new-hook"]);
    commit(current, "2026-06-01T00:00:00Z");
    const oldClone = repoWithHooks(["a-hook", "removed-later"]);
    commit(oldClone, "2020-01-01T00:00:00Z");
    const warning = staleRuntimeWarning(runtime, [current, oldClone]);
    expect(warning).toContain("new-hook");
    expect(warning).not.toContain("removed-later");
  });

  it("stays quiet when the runtime is the newest source copy", () => {
    const runtime = repoWithHooks(["a-hook"]);
    const oldClone = repoWithHooks(["a-hook", "removed-later"]);
    const old = new Date("2026-01-01T00:00:00Z");
    utimesSync(join(oldClone, "hooks", "manifest.yaml"), old, old);
    expect(staleRuntimeWarning(runtime, [oldClone, runtime])).toBeNull();
  });
});
