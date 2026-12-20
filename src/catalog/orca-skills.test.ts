import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncSkills } from "../sync/skills-sync.js";
import { installSkill, isAlreadyInstalled } from "./install-skill.js";
import { installOrcaSkill, refreshOrcaSkills } from "./orca-skills.js";
import { loadBaseCatalog } from "./types.js";

const home = homedir();
const bin = join(home, "fixture-bin");
const cwd = join(home, "fixture-project");
const globalSkill = join(home, ".agents", "skills", "orca-cli", "SKILL.md");
const localSkill = join(cwd, ".agents", "skills", "orca-cli", "SKILL.md");

beforeEach(() => {
  for (const path of [globalSkill, localSkill]) rmSync(dirname(path), { recursive: true, force: true });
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
assert.equal(family, "skills");
assert.ok(action === "install" || action === "update");
assert.equal(selector, action === "install" ? "--skill" : "--all");
assert.ok(args.includes("--json"));
assert.equal(process.env.ORCA_PAIRING_CODE, undefined);
assert.equal(process.env.ORCA_ENVIRONMENT, undefined);
const root = args.includes("--local") ? process.cwd() : process.env.HOME;
const skill = path.join(root, ".agents", "skills", "orca-cli", "SKILL.md");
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
      { changedCount: 1, leftAloneCount: 0 },
      { changedCount: 1, leftAloneCount: 0 },
    ]);
    expect(readFileSync(globalSkill, "utf-8")).toBe("release-2");
    expect(readFileSync(localSkill, "utf-8")).toBe("release-2");
    expect(await refreshOrcaSkills(cwd)).toEqual([
      { changedCount: 0, leftAloneCount: 0 },
      { changedCount: 0, leftAloneCount: 0 },
    ]);

    writeFileSync(localSkill, "custom");
    expect(await refreshOrcaSkills(cwd)).toContainEqual({ changedCount: 0, leftAloneCount: 1 });
    expect(readFileSync(localSkill, "utf-8")).toBe("custom");
  });

  it("leaves an empty workspace alone", async () => {
    bundle("release-1");
    const empty = join(home, "unconfigured-project");
    mkdirSync(empty, { recursive: true });
    expect(await refreshOrcaSkills(empty)).toEqual([]);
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
