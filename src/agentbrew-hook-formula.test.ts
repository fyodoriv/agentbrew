import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error -- plain ESM script without type declarations
import { archiveName, hookFormula, PLATFORMS, parseSha256Sums } from "../scripts/agentbrew-hook-formula.mjs";

const scripts = resolve(import.meta.dirname, "..", "scripts");
const mac = "a".repeat(64);
const linux = "b".repeat(64);
const sumsText = [
  `${mac}  agentbrew-hook-1.2.3-aarch64-apple-darwin.tar.gz`,
  `${linux} */tmp/out/agentbrew-hook-1.2.3-x86_64-unknown-linux-musl.tar.gz`,
  "",
].join("\n");

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("parseSha256Sums", () => {
  it("reads text-mode and binary-mode lines and drops the folder", () => {
    expect(parseSha256Sums(sumsText)).toEqual({
      "agentbrew-hook-1.2.3-aarch64-apple-darwin.tar.gz": mac,
      "agentbrew-hook-1.2.3-x86_64-unknown-linux-musl.tar.gz": linux,
    });
  });

  it("skips lines that are not a digest", () => {
    expect(parseSha256Sums("sha256sum: no such file\nabc  short.tar.gz\n")).toEqual({});
  });
});

describe("hookFormula", () => {
  const sums = parseSha256Sums(sumsText);

  it("gives each platform the release archive that the build script wrote", () => {
    const text = hookFormula({ version: "1.2.3", sums });
    expect(text).toContain("class AgentbrewHook < Formula");
    expect(text).toContain('version "1.2.3"');
    expect(text).toContain(`  on_macos do
    on_arm do
      url "https://github.com/fyodoriv/agentbrew/releases/download/v1.2.3/agentbrew-hook-1.2.3-aarch64-apple-darwin.tar.gz"
      sha256 "${mac}"
    end
  end`);
    expect(text).toContain(`  on_linux do
    on_intel do
      url "https://github.com/fyodoriv/agentbrew/releases/download/v1.2.3/agentbrew-hook-1.2.3-x86_64-unknown-linux-musl.tar.gz"
      sha256 "${linux}"
    end
  end`);
    expect(text).toContain('bin.install "agentbrew-hook"');
    // `brew test` checks the installed binary reports the released version.
    expect(text).toContain('shell_output("#{bin}/agentbrew-hook --version").strip');
    expect(text.endsWith("end\n")).toBe(true);
  });

  it("names each platform's archive as the build script does", () => {
    for (const { target } of PLATFORMS) {
      expect(archiveName("1.2.3", target)).toBe(`agentbrew-hook-1.2.3-${target}.tar.gz`);
    }
  });

  it("refuses a formula with a platform missing", () => {
    const onlyMac = { [archiveName("1.2.3", "aarch64-apple-darwin")]: mac };
    expect(() => hookFormula({ version: "1.2.3", sums: onlyMac })).toThrow(/no sha256 for .*linux-musl/);
    // Digests of another version do not count.
    expect(() => hookFormula({ version: "1.2.4", sums })).toThrow(/no sha256/);
  });

  it("refuses text that could change the formula's code", () => {
    expect(() => hookFormula({ version: '1.2.3"; system "x', sums })).toThrow(/not a release version/);
    expect(() => hookFormula({ version: "v1.2.3", sums })).toThrow(/not a release version/);
    expect(() => hookFormula({ version: "1.2.3", sums, repo: 'a/b"\nsystem "x' })).toThrow(/not a GitHub repository/);
  });

  it("uses the repository it is given", () => {
    const text = hookFormula({ version: "1.2.3", sums, repo: "someone/fork" });
    expect(text).toContain('homepage "https://github.com/someone/fork"');
    expect(text).toContain("https://github.com/someone/fork/releases/download/v1.2.3/");
  });
});

describe("agentbrew-hook-formula.mjs", () => {
  function run(args: string[], env: Record<string, string> = {}) {
    return spawnSync(process.execPath, [join(scripts, "agentbrew-hook-formula.mjs"), ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", ...env },
    });
  }

  it("prints the formula from a sha256sum file", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentbrew-hook-formula-"));
    scratch.push(dir);
    const file = join(dir, "sums.txt");
    writeFileSync(file, sumsText);
    const result = run(["1.2.3", file], { GITHUB_REPOSITORY: "fyodoriv/agentbrew" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(hookFormula({ version: "1.2.3", sums: parseSha256Sums(sumsText) }));
  });

  it("fails with a usage line when an argument is missing", () => {
    const result = run(["1.2.3"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("usage:");
  });
});

describe("build-agentbrew-hook.sh", () => {
  function run(args: string[]) {
    // No cargo on PATH: every case here must fail before the build starts.
    return spawnSync("/bin/bash", [join(scripts, "build-agentbrew-hook.sh"), ...args], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin" },
    });
  }

  it.each([
    [["1.2.3", "aarch64-apple-darwin"], "usage:"],
    [["v1.2.3", "aarch64-apple-darwin", "/tmp/out"], "not a release version"],
    [["1.2.3", "../x", "/tmp/out"], "not a Rust target"],
  ])("rejects %j before it builds", (args, message) => {
    const result = run(args);
    expect(result.status).toBe(64);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
  });
});
