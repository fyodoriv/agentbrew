import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expect, it } from "vitest";

const source = resolve(import.meta.dirname, "..");

it.runIf(process.platform === "linux")("prints the last release and commit distance in a built source checkout", () => {
  const scratch = mkdtempSync(join(tmpdir(), "agentbrew-cli-version-"));
  try {
    const repo = join(scratch, "repo");
    const home = join(scratch, "home");
    const bin = join(scratch, "bin");
    for (const directory of [repo, home, bin]) mkdirSync(directory);
    for (const item of ["commands", "scripts", "src", "templates", "package.json", "tsconfig.json", "tsup.config.ts"]) {
      cpSync(join(source, item), join(repo, item), { recursive: true });
    }
    // The fixture uses CI's installed dependencies and does not reinstall them.
    symlinkSync(join(source, "node_modules"), join(repo, "node_modules"), "dir");

    const env = {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.com",
      GIT_COMMITTER_EMAIL: "fixture@example.com",
      AGENTBREW_EVENTS: "0",
      DO_NOT_TRACK: "1",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
    git("init", "-q", "--template=");
    git("commit", "--allow-empty", "-qm", "release");
    git("tag", "v1.22.0");
    for (const change of ["one", "two", "three"]) git("commit", "--allow-empty", "-qm", change);
    const shortSha = git("rev-parse", "--short", "HEAD");

    const build = spawnSync("npm", ["run", "build"], { cwd: repo, env, encoding: "utf8" });
    expect(build.status, build.stdout + build.stderr).toBe(0);

    const marker = join(scratch, "runtime-git");
    writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf x > "${marker}"\nexit 1\n`, { mode: 0o755 });
    const result = spawnSync(process.execPath, ["dist/cli.js", "--version"], {
      cwd: repo,
      env: { ...env, PATH: `${bin}${delimiter}${env.PATH}` },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(`1.22.0+3.${shortSha}`);
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
