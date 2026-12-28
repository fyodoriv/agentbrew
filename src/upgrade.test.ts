import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { upgrade } from "./upgrade.js";

let dir: string;

/** A fake curl: GitHub answers with this release tag, or cannot be reached. */
function github(tag: string | undefined): void {
  const curl = join(dir, "bin", "curl");
  writeFileSync(curl, tag ? `#!/bin/sh\necho '{"tag_name":"${tag}"}'\n` : "#!/bin/sh\nexit 28\n");
  chmodSync(curl, 0o755);
}

/** An installed package at this path, with this package.json version. */
function install(path: string, version: string): string {
  const root = join(dir, path);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ version }));
  return root;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agentbrew-upgrade-"));
  mkdirSync(join(dir, "bin"));
  vi.stubEnv("PATH", `${join(dir, "bin")}${delimiter}${process.env.PATH}`);
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const printed = () => vi.mocked(console.log).mock.calls.flat().join("\n");

describe("upgrade", () => {
  it("names brew for a Homebrew install that is behind the newest release", async () => {
    github("v3.1.5");
    const root = install("Cellar/agentbrew/3.0.0/libexec", "3.0.0");
    expect(await upgrade({ root })).toMatchObject({ latestVersion: "3.1.5", updateAvailable: true });
    expect(printed()).toContain("brew upgrade fyodoriv/tap/agentbrew");
  });

  it("takes a clone's version from its release tag and names git pull and a build", async () => {
    github("v3.1.5");
    const root = install("clone", "1.0.0");
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
    git("init", "-q");
    git("add", "package.json");
    git("commit", "-qm", "one");
    git("tag", "v3.1.5");
    expect(await upgrade({ root })).toMatchObject({ currentVersion: "3.1.5", updateAvailable: false });
    git("tag", "-d", "v3.1.5");
    git("tag", "v3.0.0");
    expect(await upgrade({ root })).toMatchObject({ currentVersion: "3.0.0", updateAvailable: true });
    expect(printed()).toMatch(/git pull --ff-only && npm ci && npm run build/);
  });

  it("names the release file for an npm install, never the frozen registry package", async () => {
    github("v3.1.5");
    await upgrade({ root: install("lib/node_modules/agentbrew", "0.3.4") });
    expect(printed()).toContain(
      "npm install -g https://github.com/fyodoriv/agentbrew/releases/download/v3.1.5/agentbrew-3.1.5.tgz",
    );
  });

  it("does not say up to date when GitHub cannot be reached", async () => {
    github(undefined);
    const result = await upgrade({ root: install("Cellar/agentbrew/3.0.0/libexec", "3.0.0") });
    expect(result.latestVersion).toBeUndefined();
    expect(printed()).not.toContain("up to date");
    expect(printed()).toContain("npm gets no releases");
    expect(printed()).toContain("brew upgrade fyodoriv/tap/agentbrew");
  });

  it("names the release page for an npm install when GitHub cannot be reached", async () => {
    github(undefined);
    await upgrade({ root: install("node_modules/agentbrew", "3.0.0") });
    expect(printed()).toContain("https://github.com/fyodoriv/agentbrew/releases/latest");
    expect(printed()).not.toContain("<");
    expect(printed()).not.toContain("npm install");
  });
});
