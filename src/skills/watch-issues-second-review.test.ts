/** watch-issues: a second vendor reviews a change before each merge (#1549). */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "watch-issues");
const read = (...parts: string[]) => readFileSync(join(SKILL, ...parts), "utf-8");
const evals = JSON.parse(read("evals", "evals.json")).evals as Array<{ prompt: string; expectations: string[] }>;

describe("watch-issues second review (#1549)", () => {
  it("names the review step before a merge", () => {
    const skill = read("SKILL.md").replace(/\s+/g, " ");
    expect(skill).toMatch(/Before each merge, \[a second vendor reviews it\]\(references\/second-review\.md\)/);
    expect(skill).toMatch(/`cross-review-pending`: no merge/);
  });

  it("falls back to a fresh chat of the same vendor and says so", () => {
    const reference = read("references", "second-review.md");
    expect(reference).toMatch(/codex review --base "\$base"/);
    expect(reference).toMatch(/fresh chat of the writer's vendor/);
    expect(reference).toMatch(/same-vendor review: no second vendor signed in/);
  });

  it("stops on a missing base, a failed diff and an empty diff", () => {
    const block = /```sh\n(# review-input:[\s\S]*?)\n```/.exec(read("references", "second-review.md"))?.[1] ?? "";
    const dir = mkdtempSync(join(tmpdir(), "review-input-"));
    // A Git hook sets GIT_DIR: without this filter the commits below could go to the caller's repository.
    const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
    const env = { ...clean, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, env });
    const run = () => spawnSync("bash", ["-c", block], { cwd: dir, env, encoding: "utf-8" });
    const head = (ref: string) => git("symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${ref}`);
    try {
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "base");
      expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining("no base branch") });
      head("gone");
      expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining("git diff failed") });
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      head("main");
      expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining("empty diff") });
      writeFileSync(join(dir, "change.txt"), "change\n");
      git("add", "change.txt");
      git("commit", "-q", "-m", "change");
      expect(run().status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("has an eval for a machine with no second vendor", () => {
    const found = evals.find((e) => /codex login status` exits 1/.test(e.prompt));
    expect(found?.expectations).toHaveLength(3);
  });
});
