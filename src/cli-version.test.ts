import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const source = resolve(import.meta.dirname, "..");

describe.runIf(process.platform === "linux")("built CLI version", () => {
  it.each([
    { scenario: "tagged source checkout", gitRepo: true, tagged: true, releaseBuild: false, packageVersion: "1.0.0" },
    {
      scenario: "untagged source checkout",
      gitRepo: true,
      tagged: false,
      releaseBuild: false,
      packageVersion: "1.0.0",
    },
    {
      scenario: "release package without Git",
      gitRepo: false,
      tagged: false,
      releaseBuild: false,
      packageVersion: "1.23.0",
    },
    {
      scenario: "release build in a checkout",
      gitRepo: true,
      tagged: true,
      releaseBuild: true,
      packageVersion: "1.23.0",
    },
  ])("prints the expected version for a $scenario", ({ gitRepo, tagged, releaseBuild, packageVersion }) => {
    const scratch = mkdtempSync(join(tmpdir(), "agentbrew-cli-version-"));
    try {
      const repo = join(scratch, "repo");
      const home = join(scratch, "home");
      const bin = join(scratch, "bin");
      for (const directory of [repo, home, bin]) mkdirSync(directory);
      for (const item of [
        "commands",
        "hooks",
        "scripts",
        "src",
        "templates",
        "package.json",
        "tsconfig.json",
        "tsup.config.ts",
      ]) {
        cpSync(join(source, item), join(repo, item), { recursive: true });
      }
      const manifest = join(repo, "package.json");
      const pkg = JSON.parse(readFileSync(manifest, "utf8"));
      writeFileSync(manifest, JSON.stringify({ ...pkg, version: packageVersion }));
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
        AGENTBREW_BUILD_RELEASE: releaseBuild ? "1" : "0",
      };
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
      if (gitRepo) {
        git("init", "-q", "--template=");
        git("commit", "--allow-empty", "-qm", "release");
      }
      let expectedVersion = packageVersion;
      if (tagged) {
        git("tag", "v1.22.0");
        for (const change of ["one", "two", "three"]) git("commit", "--allow-empty", "-qm", change);
        git("tag", "v1.23.0-rc.1");
        if (!releaseBuild) expectedVersion = `1.22.0+3.${git("rev-parse", "--short=7", "HEAD")}`;
      }

      const build = spawnSync("npm", ["run", "build"], { cwd: repo, env, encoding: "utf8" });
      expect(build.status, build.stdout + build.stderr).toBe(0);
      if (!gitRepo) {
        const [pack] = JSON.parse(
          execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
            cwd: repo,
            env,
            encoding: "utf8",
          }),
        );
        expect(pack.files.map(({ path }: { path: string }) => path)).toEqual(
          expect.arrayContaining(["dist/cli.js", "hooks/lib/hook-decision-log.mjs"]),
        );
      }

      const marker = join(scratch, "runtime-git");
      writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf x > "${marker}"\nexit 1\n`, { mode: 0o755 });
      const cli = (...args: string[]) =>
        spawnSync(process.execPath, ["dist/cli.js", ...args], {
          cwd: repo,
          env: { ...env, PATH: `${bin}${delimiter}${env.PATH}` },
          encoding: "utf8",
        });
      const result = cli("--version");
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(expectedVersion);
      expect(existsSync(marker)).toBe(false);
      if (tagged && !releaseBuild) {
        const consent = cli("telemetry", "on");
        expect(consent.status, consent.stderr).toBe(0);
        expect(consent.stdout).toContain('"app_version": "1.22.0"');
        expect(consent.stdout).not.toContain(expectedVersion);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
