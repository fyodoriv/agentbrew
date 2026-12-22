import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");

it.each([
  {
    scenario: "tracked match",
    withPattern: true,
    status: 1,
    diagnostic: "Files mention configured private identifiers:",
  },
  { scenario: "outside contributor", status: 0, diagnostic: "skipped: no pattern file" },
  {
    scenario: "dotfiles gate with no file and a stale inherited pattern",
    dotfiles: true,
    status: 1,
    diagnostic: "requires a private-reference scan",
  },
  {
    scenario: "unreadable tracked file",
    withPattern: true,
    missingTracked: true,
    status: 1,
    diagnostic: "Could not read tracked file",
  },
  {
    scenario: "unreadable index",
    withPattern: true,
    invalidIndex: true,
    status: 1,
    diagnostic: "Could not list tracked files",
  },
])("runs the npm hook command for $scenario", ({
  withPattern,
  dotfiles,
  missingTracked,
  invalidIndex,
  status,
  diagnostic,
}) => {
  const scratch = mkdtempSync(join(tmpdir(), "check-oss-command-"));
  try {
    const repo = join(scratch, "repo");
    const home = join(scratch, "home");
    const config = join(home, ".config", "oss-readiness");
    mkdirSync(config, { recursive: true });
    if (withPattern) {
      writeFileSync(
        join(config, "oss-readiness.env"),
        "  export OSS_READINESS_INTERNAL_PATTERN='synthetic-oss-marker'  \r\n",
      );
    }
    for (const file of [
      "package.json",
      "scripts/check-oss.mjs",
      "vitest.config.ts",
      "vitest.isolated-home.ts",
      "vitest.tasks-guard.ts",
      "src/oss/no-internal-refs.test.ts",
      "src/oss/oss-readiness-env.ts",
      "src/oss/tracked-files.ts",
    ]) {
      const destination = join(repo, file);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(join(root, file), destination);
    }
    symlinkSync(join(root, "node_modules"), join(repo, "node_modules"), "dir");
    writeFileSync(join(repo, "tracked.txt"), "synthetic-oss-marker\n");

    // Use no config or startup settings from the host.
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      npm_config_cache: join(scratch, "npm-cache"),
      ...(dotfiles ? { OSS_READINESS_INTERNAL_PATTERN: "synthetic-stale-marker" } : {}),
    };
    execFileSync("git", ["init", "-q", "--template="], { cwd: repo, env });
    execFileSync("git", ["add", "tracked.txt"], { cwd: repo, env });
    if (dotfiles) {
      const hooks = join(scratch, "dotfiles", "git-hooks");
      const lib = join(scratch, "dotfiles", "lib");
      mkdirSync(hooks, { recursive: true });
      mkdirSync(lib, { recursive: true });
      writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(join(lib, "oss-readiness.sh"), "# synthetic dotfiles gate\n");
      execFileSync("git", ["config", "core.hooksPath", hooks], { cwd: repo, env });
    }
    if (missingTracked) rmSync(join(repo, "tracked.txt"));
    if (invalidIndex) writeFileSync(join(repo, ".git", "index"), "invalid synthetic index\n");
    const result = spawnSync("npm", ["run", "check:oss"], { cwd: repo, env, encoding: "utf8" });
    const output = result.stdout + result.stderr;

    expect(output).toContain(diagnostic);
    if (withPattern && !invalidIndex) expect(output).toContain("tracked.txt");
    expect(result.status).toBe(status);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
