import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSilentLogger } from "../core/logger.js";
import { syncSkills, syncSkillsOrThrow } from "../sync/skills-sync.js";
import { installSkill, isAlreadyInstalled } from "./install-skill.js";
import { installOrcaSkill, refreshOrcaSkills } from "./orca-skills.js";
import { loadBaseCatalog } from "./types.js";

const home = homedir();
const bin = join(home, "fixture-bin");
const cwd = join(home, "fixture-project");
const globalSkill = join(home, ".agents", "skills", "orca-cli", "SKILL.md");
const localSkill = join(cwd, ".agents", "skills", "orca-cli", "SKILL.md");
const claudeSkill = join(home, ".claude", "skills", "orca-cli", "SKILL.md");
const localClaudeSkill = join(cwd, ".claude", "skills", "orca-cli", "SKILL.md");

beforeEach(() => {
  for (const path of [globalSkill, localSkill, claudeSkill, localClaudeSkill])
    rmSync(dirname(path), { recursive: true, force: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  vi.stubEnv("PATH", bin);
  vi.stubEnv("ORCA_CLI_COMMAND", join(bin, "orca"));
  vi.stubEnv("ORCA_CLI_BIN_DIR", undefined);
  vi.stubEnv("ORCA_PAIRING_CODE", undefined);
  vi.stubEnv("ORCA_ENVIRONMENT", undefined);
});

afterEach(() => vi.unstubAllEnvs());

function bundle(version: string): void {
  const cli = join(bin, "orca");
  writeFileSync(
    cli,
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const [, , family, action, selector, ...args] = process.argv;
if (process.env.FIXTURE_ORCA_NO_JSON && args.includes("--json")) {
  console.error("unknown option --json");
  process.exit(1);
}
assert.equal(family, "skills");
assert.ok(action === "install" || action === "update");
assert.equal(selector, action === "install" ? "--skill" : "--all");
assert.ok(!args.includes("--force"), "Bundled skill operations must preserve edits");
if (action === "install") assert.equal(args[0], "orca-cli");
assert.ok(args.includes("--json"));
assert.equal(process.env.ORCA_PAIRING_CODE, undefined);
assert.equal(process.env.ORCA_ENVIRONMENT, undefined);
const root = args.includes("--local") ? process.cwd() : process.env.HOME;
if (action === "update" && !args.includes("--local") && process.env.FIXTURE_ORCA_FAIL_GLOBAL) process.exit(1);
const shared = path.join(root, ".agents", "skills", "orca-cli", "SKILL.md");
const claude = path.join(root, ".claude", "skills", "orca-cli", "SKILL.md");
const skill = action === "update" && !fs.existsSync(shared) ? claude : shared;
let changedCount = 0;
let leftAloneCount = 0;
if (action === "install" || fs.existsSync(skill)) {
  const previous = fs.existsSync(skill) ? fs.readFileSync(skill, "utf8") : "";
  if (previous === "custom") {
    leftAloneCount++;
  } else if (previous !== "${version}") {
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, "${version}");
    changedCount++;
  }
}
console.log(JSON.stringify({ summary: { changedCount, leftAloneCount }, notInstalled: [] }));
`,
  );
  chmodSync(cli, 0o755);
}

describe("Orca skills catalog source", () => {
  it("offers Orca guides as opt-in catalog skills", () => {
    const skills = loadBaseCatalog().skills.filter((skill) => skill.source === "orca-bundled");
    expect(skills).toEqual(expect.arrayContaining([expect.objectContaining({ name: "orca-cli", recommended: false })]));
    expect(skills.every((skill) => !skill.recommended)).toBe(true);
  });

  it.each(
    [
      ["--skill", "wrong-skill", "--json"],
      ["--skill", "orca-cli", "--json", "--force"],
    ].map((args) => ({ args })),
  )("rejects invalid fixture install arguments $args", ({ args }) => {
    bundle("release-1");
    const result = spawnSync(join(bin, "orca"), ["skills", "install", ...args], { encoding: "utf-8" });
    expect(result.status).toBe(1);
  });

  it("installs the selected guide and refreshes both scopes from the replacement CLI", async () => {
    vi.stubEnv("ORCA_ENVIRONMENT", "paired-fixture");
    vi.stubEnv("ORCA_PAIRING_CODE", "synthetic-pairing-code");
    bundle("release-1");
    await installOrcaSkill("orca-cli");
    await installOrcaSkill("orca-cli", cwd);
    expect(readFileSync(globalSkill, "utf-8")).toBe("release-1");
    expect(readFileSync(localSkill, "utf-8")).toBe("release-1");

    bundle("release-2");
    expect(await refreshOrcaSkills(cwd)).toEqual([
      { scope: "global", summary: { changedCount: 1, leftAloneCount: 0 } },
      { scope: "project", summary: { changedCount: 1, leftAloneCount: 0 } },
    ]);
    expect(readFileSync(globalSkill, "utf-8")).toBe("release-2");
    expect(readFileSync(localSkill, "utf-8")).toBe("release-2");
    expect(await refreshOrcaSkills(cwd)).toEqual([
      { scope: "global", summary: { changedCount: 0, leftAloneCount: 0 } },
      { scope: "project", summary: { changedCount: 0, leftAloneCount: 0 } },
    ]);

    writeFileSync(localSkill, "custom");
    expect(await refreshOrcaSkills(cwd)).toContainEqual({
      scope: "project",
      summary: { changedCount: 0, leftAloneCount: 1 },
    });
    expect(readFileSync(localSkill, "utf-8")).toBe("custom");
  });

  it("leaves an empty workspace alone", async () => {
    bundle("release-1");
    const empty = join(home, "unconfigured-project");
    mkdirSync(empty, { recursive: true });
    expect(await refreshOrcaSkills(empty)).toEqual([]);
  });

  it("refreshes a guide installed only for Claude", async () => {
    for (const path of [claudeSkill, localClaudeSkill]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "release-1");
    }
    bundle("release-2");

    expect(await refreshOrcaSkills(cwd)).toHaveLength(2);
    expect(readFileSync(claudeSkill, "utf-8")).toBe("release-2");
    expect(readFileSync(localClaudeSkill, "utf-8")).toBe("release-2");
  });

  it("leaves Claude's own skills and linked guides to their owners", async () => {
    bundle("release-1");
    const project = join(home, "claude-project");
    const skills = join(project, ".claude", "skills");
    mkdirSync(join(skills, "my-own-skill"), { recursive: true });
    symlinkSync(join(home, "missing-guide"), join(skills, "orca-cli"));
    rmSync(join(home, ".agents"), { recursive: true, force: true });

    expect(await refreshOrcaSkills(project)).toEqual([]);
  });

  it("finds no guides when .claude/skills is not a directory", async () => {
    bundle("release-1");
    const project = join(home, "file-project");
    mkdirSync(join(project, ".claude"), { recursive: true });
    writeFileSync(join(project, ".claude", "skills"), "not a directory");
    rmSync(join(home, ".agents"), { recursive: true, force: true });

    expect(await refreshOrcaSkills(project)).toEqual([]);
  });

  it.skipIf(process.platform !== "linux")("uses orca-ide outside an Orca session on Linux", async () => {
    vi.stubEnv("ORCA_CLI_COMMAND", undefined);
    vi.stubEnv("ORCA_DEV_REPO_ROOT", undefined);
    vi.stubEnv("ORCA_APP_VERSION", undefined);
    vi.stubEnv("ORCA_USER_DATA_PATH", undefined);
    bundle("release-1");
    renameSync(join(bin, "orca"), join(bin, "orca-ide"));
    bundle("screen-reader-decoy");

    await installOrcaSkill("orca-cli");
    expect(readFileSync(globalSkill, "utf-8")).toBe("release-1");
  });

  it("skips a failed global refresh and still refreshes the project", async () => {
    bundle("release-1");
    await installOrcaSkill("orca-cli");
    await installOrcaSkill("orca-cli", cwd);

    bundle("release-2");
    vi.stubEnv("FIXTURE_ORCA_FAIL_GLOBAL", "1");
    const changedDir = vi.spyOn(process, "cwd").mockReturnValue(cwd);
    try {
      await expect(syncSkills({ quiet: true })).resolves.toMatchObject({ failed: 0 });
    } finally {
      changedDir.mockRestore();
    }
    expect(readFileSync(globalSkill, "utf-8")).toBe("release-1");
    expect(readFileSync(localSkill, "utf-8")).toBe("release-2");
  });

  it("warns once and lets sync continue when Orca rejects JSON output", async () => {
    bundle("release-1");
    await installOrcaSkill("orca-cli");
    await installOrcaSkill("orca-cli", cwd);

    vi.stubEnv("FIXTURE_ORCA_NO_JSON", "1");
    const changedDir = vi.spyOn(process, "cwd").mockReturnValue(cwd);
    const logger = createSilentLogger();
    const warn = vi.spyOn(logger, "warn");
    try {
      await expect(syncSkillsOrThrow({ quiet: true }, { logger })).resolves.toBeUndefined();
    } finally {
      changedDir.mockRestore();
    }
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/update Orca/i));
  });

  it("uses native installation and refresh through catalog and skills sync", async () => {
    const skill = loadBaseCatalog().skills.find(({ name }) => name === "orca-cli");
    expect(skill).toBeDefined();
    if (!skill) throw new Error("Orca catalog entry is missing");
    const summary = { alreadyInstalled: [], failedSourceSkips: new Map() };
    bundle("release-1");
    await installSkill(skill, summary);
    expect(isAlreadyInstalled(skill)).toBe(true);

    bundle("release-2");
    await syncSkills({ quiet: true, dryRun: true });
    expect(readFileSync(globalSkill, "utf-8")).toBe("release-1");
    await syncSkills({ quiet: true });
    expect(readFileSync(globalSkill, "utf-8")).toBe("release-2");
  });
});
