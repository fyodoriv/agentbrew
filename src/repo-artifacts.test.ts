import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const scriptPath = fileURLToPath(new URL("../scripts/lint-repo-artifacts.sh", import.meta.url));
const temporaryRoots: string[] = [];

function makeRepoRoot(): string {
  const repoRoot = mkdtempSync(join(tmpdir(), "agentbrew-artifacts-"));
  temporaryRoots.push(repoRoot);
  return repoRoot;
}

function runArtifactLint(repoRoot: string) {
  return spawnSync("bash", [scriptPath, repoRoot], { encoding: "utf8" });
}

afterEach(() => {
  for (const repoRoot of temporaryRoots.splice(0)) {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

describe("repo artifact lint", () => {
  it("passes when the repo root has no version-constraint artifacts", () => {
    const repoRoot = makeRepoRoot();
    writeFileSync(join(repoRoot, "README.md"), "# Example\n");

    const result = runArtifactLint(repoRoot);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("no root =... files");
  });

  it("fails when a shell redirection artifact is left at the repo root", () => {
    const repoRoot = makeRepoRoot();
    writeFileSync(join(repoRoot, "=5.5.0"), "Collecting package\n");

    const result = runArtifactLint(repoRoot);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("=5.5.0");
    expect(result.stderr).toContain("pip install 'package>=1.2.3'");
  });

  it("fails when a tracked file appears under docs/plans", () => {
    const repoRoot = makeRepoRoot();
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
    expect(spawnSync("git", ["init", "-q"], { cwd: repoRoot, env: gitEnv }).status).toBe(0);
    mkdirSync(join(repoRoot, "docs", "plans"), { recursive: true });
    writeFileSync(join(repoRoot, "docs", "plans", "live.md"), "# Plan\n");
    expect(spawnSync("git", ["add", "docs/plans/live.md"], { cwd: repoRoot, env: gitEnv }).status).toBe(0);

    const result = runArtifactLint(repoRoot);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("docs/plans/live.md");
    expect(result.stderr).toContain("--label plan");
  });

  it("fails when an untracked file appears under docs/plans", () => {
    const repoRoot = makeRepoRoot();
    mkdirSync(join(repoRoot, "docs", "plans"), { recursive: true });
    writeFileSync(join(repoRoot, "docs", "plans", "untracked.md"), "# Plan\n");

    const result = runArtifactLint(repoRoot);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("docs/plans/untracked.md");
  });

  it("passes when plan fixtures live outside docs/plans", () => {
    const repoRoot = makeRepoRoot();
    mkdirSync(join(repoRoot, "src", "skills", "fixtures"), { recursive: true });
    writeFileSync(join(repoRoot, "src", "skills", "fixtures", "frozen-plan.md"), "# Frozen fixture\n");

    const result = runArtifactLint(repoRoot);

    expect(result.status).toBe(0);
  });
});
