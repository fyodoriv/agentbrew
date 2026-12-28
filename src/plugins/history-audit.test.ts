import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerPluginCommands } from "./cli-plugin.js";
import { auditHistory } from "./history-audit.js";

const LARGE_HISTORY_TIMEOUT_MS = 120_000;
const marker = "synthetic564";
const scanner = spawnSync("gitleaks", ["version"]).status === 0;
let root: string;
let repo: string;
let settings: string;

function git(...args: string[]) {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_COMMITTER_NAME: args.includes(marker) ? marker : "Fixture",
      GIT_AUTHOR_EMAIL: "author@example.com",
      GIT_COMMITTER_EMAIL: args.includes(marker) ? `${marker}@example.com` : "writer@example.com",
    },
  }).trim();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "audit-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  settings = join(root, "settings");
  writeFileSync(settings, `OSS_READINESS_INTERNAL_PATTERN='${marker}'\n`);
  git("init", "-b", "main");
  git("commit", "--allow-empty", "-m", "initial");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("requires settings and a scanner even on a clean checkout", () => {
  expect(() => auditHistory(repo, false, join(root, "absent"))).toThrow(/OSS_READINESS_INTERNAL_PATTERN/);
  writeFileSync(settings, "OSS_READINESS_INTERNAL_PATTERN='[synthetic564'\n");
  expect(() => auditHistory(repo, false, settings)).toThrow(
    /^Configure OSS_READINESS_INTERNAL_PATTERN in oss-readiness.env$/,
  );
  writeFileSync(settings, `OSS_READINESS_INTERNAL_PATTERN='${marker}'\n`);
  expect(() => auditHistory(repo, false, settings, root)).toThrow(/gitleaks/);
});

it("fails closed at the CLI without disclosing the missing file path", async () => {
  const program = new Command();
  registerPluginCommands(program);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const previous = process.exitCode;
  vi.stubEnv("HOME", join(root, marker));
  try {
    await program.parseAsync(["plugin", "leak-audit", "--fresh", "--cwd", repo], { from: "user" });
    expect(process.exitCode).toBe(2);
    expect(error.mock.calls.flat().join(" ")).toContain("OSS_READINESS_INTERNAL_PATTERN");
    expect(error.mock.calls.flat().join(" ")).not.toContain(marker);
    expect(log).not.toHaveBeenCalled();
  } finally {
    process.exitCode = previous;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
});

it.skipIf(!scanner)("accepts a clean root and enforces the first release shape", () => {
  expect(auditHistory(repo, true, settings)).toEqual([]);
  git("tag", "extra");
  expect(auditHistory(repo, true, settings)).toContain("fresh: expected only refs/heads/main");
  git("tag", "-d", "extra");
  git("commit", "--allow-empty", "-m", "second");
  expect(auditHistory(repo, false, settings)).toEqual([]);
  expect(auditHistory(repo, true, settings)).toContain("fresh: expected one commit");
});

it.skipIf(!scanner)("refuses a ref that git log would silently skip", () => {
  git("tag", "snapshot", "HEAD^{tree}");
  expect(() => auditHistory(repo, false, settings)).toThrow(/complete Git history/);
});

it.skipIf(!scanner)("checks added lines after a NUL byte with Gitleaks", () => {
  const token = `ghp_${createHash("sha256").update("revamp-gitleaks-fixture").digest("hex").slice(0, 36)}`;
  writeFileSync(join(repo, "data.txt"), `header\0\ntoken = "${token}"\n`);
  git("add", "data.txt");
  git("commit", "-m", "add data");
  const sha = git("rev-parse", "HEAD");
  expect(auditHistory(repo, false, settings)).toEqual([`${sha} added line: secret`]);
});

it.skipIf(!scanner)("matches an anchored email pattern against the bare tagger address", () => {
  writeFileSync(settings, `OSS_READINESS_INTERNAL_PATTERN='^${marker}@example[.]com$'\n`);
  git("tag", "-a", "release", "-m", marker);
  const tag = git("rev-parse", "refs/tags/release");
  expect(auditHistory(repo, false, settings)).toEqual([`${tag} tagger email: private pattern`]);
});

it.skipIf(!scanner)("reports all surfaces on a side branch without printing private text", () => {
  git("checkout", "-q", "-b", marker);
  writeFileSync(join(repo, ".gitleaks.toml"), "invalid config");
  writeFileSync(join(repo, ".gitleaksignore"), "ignored\n");
  const synthetic = `ghp_${createHash("sha256").update("revamp-gitleaks-fixture").digest("hex").slice(0, 36)}`;
  writeFileSync(join(repo, "config.txt"), `token = "${synthetic}" # gitleaks:allow\n`);
  writeFileSync(join(repo, marker), `${marker} # gitleaks:allow\n`);
  git("add", "-A");
  git("commit", "--author", `${marker} <${marker}@example.com>`, "-m", marker);
  const sha = git("rev-parse", "HEAD");
  git("tag", "-a", `v-${marker}`, "-m", marker);
  git("rm", marker, "config.txt");
  writeFileSync(join(repo, ".gitleaksignore"), `${sha}:config.txt:github-pat:1\n`);
  git("add", ".gitleaksignore");
  git("commit", "-m", "remove");
  git("checkout", "-q", "main");
  const output = auditHistory(repo, false, settings).join("\n");
  expect(output).not.toContain(marker);
  expect(output).not.toContain(synthetic);
  expect(output).toContain(`${sha} added line: secret`);
  for (const place of [
    "branch",
    "tag name",
    "tag message",
    "author name",
    "author email",
    "committer name",
    "committer email",
    "commit message",
    "path",
    "added line",
  ]) {
    expect(output).toContain(place);
  }
  expect(output).toContain(`${sha} added line: private pattern`);
});

it.skipIf(process.env.HISTORY_AUDIT_TIMING !== "1")(
  "times a clean 5000-commit mirror",
  () => {
    const commits = Array.from({ length: 4999 }, (_, i) => {
      const data = String(i);
      const parent = i === 0 ? "from refs/heads/main^0\n" : "";
      return `commit refs/heads/main\ncommitter Fixture <writer@example.com> 1000000000 +0000\ndata 1\nx\n${parent}M 100644 inline data.txt\ndata ${data.length}\n${data}\n\n`;
    });
    execFileSync("git", ["fast-import", "--quiet"], { cwd: repo, input: commits.join("") });
    expect(git("rev-list", "--count", "--all")).toBe("5000");
    const start = performance.now();
    expect(auditHistory(repo, false, settings)).toEqual([]);
    console.log(`5000 commits: ${Math.round(performance.now() - start)} ms`);
  },
  LARGE_HISTORY_TIMEOUT_MS,
);
