// #366: a real directory that holds a copy of a managed skill must not hide
// the managed symlink. Sync backs the copy up and links the source; status
// reports the copy as skills drift until sync fixes it.
// Real `expandHome` and agent definitions: every path is under the scratch
// HOME from vitest.isolated-home.ts.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../state.js", () => ({
  loadState: vi.fn(),
  saveState: vi.fn(),
}));

import { getSourceCacheDir } from "../catalog/index-source.js";
import { checkSkillsDrift, checkUserCreatedSkills } from "../drift-checks/skills.js";
import type { Manifest } from "../manifest.js";
import { loadState } from "../state.js";
import type { AgentBrewState } from "../types.js";
import { syncSkills, syncSkillsOrThrow } from "./skills-sync.js";

const mockLoadState = vi.mocked(loadState);

let sourceDir: string;

function writeSkill(dir: string, text: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), text);
}

function vendorNeutralDir(): string {
  return join(homedir(), ".agents", "skills");
}

function claudeSkillsDir(): string {
  return join(homedir(), ".claude", "skills");
}

/** Every backup folder that holds `<label>/<name>`. */
function backupsOf(label: string, name: string): string[] {
  const root = join(homedir(), ".config", "agentbrew", "backups", "skill-copies");
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .map((stamp) => join(root, stamp, label, name))
    .filter((path) => existsSync(path));
}

function useState(skillSourceDirs: AgentBrewState["skillSourceDirs"]): void {
  mockLoadState.mockReturnValue({
    agents: [{ name: "claude-code", detected: true, skillsDir: "~/.claude/skills" }],
    sources: [],
    mcpServers: [],
    catalogVersion: "0.1.0",
    skillSourceDirs,
  } as unknown as AgentBrewState);
}

beforeEach(() => {
  // One scratch HOME serves the whole file: start each test from empty folders.
  for (const dir of [".agents", ".claude", ".config"]) rmSync(join(homedir(), dir), { recursive: true, force: true });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  // No built-in skills: point AGENTBREW_DIR at an empty folder.
  process.env.AGENTBREW_DIR = mkdtempSync(join(tmpdir(), "agentbrew-copy-test-repo-"));
  sourceDir = mkdtempSync(join(tmpdir(), "agentbrew-copy-test-source-"));
  useState([{ label: "overlay", path: sourceDir }]);
});

describe("stale skill copies (#366)", () => {
  it("sync backs up a stale copy and links the source in its place", async () => {
    writeSkill(join(sourceDir, "x"), "new text");
    writeSkill(join(vendorNeutralDir(), "x"), "old text");

    await syncSkills({ quiet: true });

    const dest = join(vendorNeutralDir(), "x");
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    expect(realpathSync(readlinkSync(dest))).toBe(realpathSync(join(sourceDir, "x")));
    expect(readFileSync(join(dest, "SKILL.md"), "utf-8")).toBe("new text");
    const backups = backupsOf(".agents", "x");
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(backups[0], "SKILL.md"), "utf-8")).toBe("old text");
  });

  it("compact sync output still names the moved copy and its backup", async () => {
    writeSkill(join(sourceDir, "x"), "new text");
    writeSkill(join(vendorNeutralDir(), "x"), "old text");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await syncSkills({ compact: true });

    expect(result.replacedCopies).toHaveLength(1);
    const lines = errors.mock.calls.map((call) => String(call[0]));
    expect(
      lines.some((line) => line.includes("x was a copy") && line.includes(result.replacedCopies[0].backupPath)),
    ).toBe(true);
  });

  it("sync fixes a stale copy in an agent skills folder too", async () => {
    writeSkill(join(sourceDir, "x"), "new text");
    writeSkill(join(claudeSkillsDir(), "x"), "old text");

    await syncSkills({ quiet: true });

    expect(lstatSync(join(claudeSkillsDir(), "x")).isSymbolicLink()).toBe(true);
    expect(backupsOf("claude-code", "x")).toHaveLength(1);
  });

  it("sync keeps a directory that holds no SKILL.md (the user's own data)", async () => {
    writeSkill(join(sourceDir, "x"), "new text");
    const userDir = join(vendorNeutralDir(), "x");
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(userDir, "notes.txt"), "mine");

    await syncSkills({ quiet: true });

    expect(lstatSync(userDir).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(userDir, "notes.txt"), "utf-8")).toBe("mine");
    expect(backupsOf(".agents", "x")).toHaveLength(0);
  });

  it("sync never moves a source folder that lives in a skills folder", async () => {
    // The user registered their own skills folder as a source.
    writeSkill(join(claudeSkillsDir(), "x"), "source text");
    useState([{ label: "own", path: claudeSkillsDir() }]);

    await syncSkills({ quiet: true });

    expect(lstatSync(join(claudeSkillsDir(), "x")).isDirectory()).toBe(true);
    expect(readFileSync(join(claudeSkillsDir(), "x", "SKILL.md"), "utf-8")).toBe("source text");
    expect(backupsOf("claude-code", "x")).toHaveLength(0);
  });

  it("dry-run sync leaves the copy in place", async () => {
    writeSkill(join(sourceDir, "x"), "new text");
    writeSkill(join(vendorNeutralDir(), "x"), "old text");

    await syncSkills({ quiet: true, dryRun: true });

    expect(lstatSync(join(vendorNeutralDir(), "x")).isSymbolicLink()).toBe(false);
    expect(backupsOf(".agents", "x")).toHaveLength(0);
  });

  it("status reports the stale copy as skills drift until sync fixes it", async () => {
    writeSkill(join(sourceDir, "x"), "new text");
    writeSkill(join(vendorNeutralDir(), "x"), "old text");

    const before = checkSkillsDrift();
    expect(before).toEqual([
      expect.objectContaining({ agent: ".agents", type: "skills", detail: expect.stringContaining("x") }),
    ]);
    expect(before[0].detail).toContain("copy");

    await syncSkills({ quiet: true });

    expect(checkSkillsDrift()).toEqual([]);
  });

  it("status lists a copy in an agent folder as drift, not as a user addition", () => {
    writeSkill(join(sourceDir, "x"), "new text");
    writeSkill(join(claudeSkillsDir(), "x"), "old text");
    writeSkill(join(claudeSkillsDir(), "mine"), "my own skill");

    expect(checkSkillsDrift()).toEqual([expect.objectContaining({ agent: "claude-code", type: "skills" })]);
    expect(checkUserCreatedSkills().map((item) => item.detail)).toEqual(["user-created skill: mine"]);
  });
});

describe("skill link upgrades (#1919)", () => {
  it("relinks a legacy built-in and excludes an unrelated link from the deployment total", async () => {
    const current = join(process.env.AGENTBREW_DIR!, "skill-plugins", "dev");
    const old = join(sourceDir, "previous-install", "skill-plugins", "dev", "alpha");
    const personal = join(sourceDir, "personal", "beta");
    useState([]);
    for (const path of [join(current, "alpha"), join(current, "beta"), join(current, "gamma"), old, personal])
      writeSkill(path, "skill");
    for (const dir of [claudeSkillsDir(), vendorNeutralDir()]) {
      mkdirSync(dir, { recursive: true });
      symlinkSync(old, join(dir, "alpha"));
      symlinkSync(personal, join(dir, "beta"));
      symlinkSync(personal, join(dir, "gamma"));
    }

    await syncSkills({ dryRun: true });
    expect(readlinkSync(join(claudeSkillsDir(), "alpha"))).toBe(old);
    expect(vi.mocked(console.log).mock.calls.flat().join(" ")).toContain("Would deploy 2 skill links");
    await syncSkills();

    expect(readlinkSync(join(claudeSkillsDir(), "alpha"))).toBe(join(current, "alpha"));
    expect(readlinkSync(join(claudeSkillsDir(), "beta"))).toBe(personal);
    expect(vi.mocked(console.log).mock.calls.flat().join(" ")).toContain("Deployed 2 skill links");
  });

  it("follows a moved source after a successful sync recorded the original link", async () => {
    const old = join(sourceDir, "alpha");
    writeSkill(old, "old");
    await syncSkills({ quiet: true });
    const moved = join(sourceDir, "moved");
    writeSkill(join(moved, "alpha"), "new");
    useState([{ label: "overlay", path: moved }]);

    await syncSkills({ quiet: true });

    expect(readlinkSync(join(claudeSkillsDir(), "alpha"))).toBe(join(moved, "alpha"));
  });
});

describe("first remote copy", () => {
  const installed = (name: string) => join(homedir(), ".config", "agentbrew", "installed-skills", name);
  const output = () => vi.mocked(console.log).mock.calls.flat().join(" ");
  const errors = () => vi.mocked(console.error).mock.calls.flat().join(" ");

  function remote(...names: string[]) {
    const source = {
      url: "example/remote",
      type: "github" as const,
      skillsInstalled: names,
      availableItems: [],
      addedAt: "",
    };
    const root = getSourceCacheDir(source);
    for (const name of names) writeSkill(join(root, name), name);
    useState([{ label: "remote", path: root }]);
    mockLoadState.mockReturnValue({ ...loadState()!, sources: [source] });
    vi.mocked(console.log).mockClear();
    vi.mocked(console.error).mockClear();
    return root;
  }

  it("counts retained links on the second sync without treating them as personal", async () => {
    remote("repeat");
    const links = [claudeSkillsDir(), vendorNeutralDir()].map((dir) => join(dir, "repeat"));
    const manifest: Manifest = { hashes: {} };
    for (let pass = 0; pass < 2; pass++) {
      vi.mocked(console.log).mockClear();
      await syncSkills({ verbose: true }, { manifest });
      expect(output()).toContain("Deployed 2 skill links");
      expect(output()).not.toContain("user-owned");
      for (const link of links) {
        expect(readlinkSync(link)).toBe(installed("repeat"));
        expect(manifest.localSkillLinks?.[link]).toBe(installed("repeat"));
      }
    }
  });

  it("recognizes installed links after an interrupted manifest save", async () => {
    remote("resume");
    await syncSkills({ quiet: true }, { manifest: { hashes: {} } });
    const manifest: Manifest = { hashes: {} };
    await syncSkills({ verbose: true }, { manifest });
    expect(output()).toContain("Deployed 2 skill links");
    expect(manifest.localSkillLinks?.[join(claudeSkillsDir(), "resume")]).toBe(installed("resume"));
  });

  it("repairs a checkout receipt after relinking and removes the link when turned off", async () => {
    const name = "upgraded";
    const root = remote(name);
    const dest = join(claudeSkillsDir(), name);
    writeSkill(installed(name), name);
    mkdirSync(claudeSkillsDir(), { recursive: true });
    symlinkSync(installed(name), dest);
    const manifest: Manifest = { hashes: {}, localSkillLinks: { [dest]: join(root, name) } };

    await syncSkills({ verbose: true }, { manifest });

    expect(output()).toContain("Deployed 2 skill links");
    expect(manifest.localSkillConflicts ?? []).toEqual([]);
    expect(manifest.localSkillLinks?.[dest]).toBe(installed(name));
    mockLoadState.mockReturnValue({ ...loadState()!, skillsOff: { [name]: "disabled" } });
    await syncSkills({ quiet: true }, { manifest });
    expect(lstatSync(dest, { throwIfNoEntry: false })).toBeUndefined();
  });

  it("protects a personal link when the receipt names the old checkout", async () => {
    const name = "redirected";
    const root = remote(name);
    const dest = join(claudeSkillsDir(), name);
    const personal = join(homedir(), "personal", name);
    writeSkill(installed(name), name);
    writeSkill(personal, "personal");
    mkdirSync(claudeSkillsDir(), { recursive: true });
    symlinkSync(personal, dest);
    const manifest: Manifest = { hashes: {}, localSkillLinks: { [dest]: join(root, name) } };

    await syncSkills({ quiet: true }, { manifest });

    expect(readlinkSync(dest)).toBe(personal);
    expect(manifest.localSkillConflicts).toContain(dest);
    expect(manifest.localSkillLinks?.[dest]).toBeUndefined();
  });

  it("keeps a broken install's old link and deploys its neighbor", async () => {
    const root = remote("broken", "healthy");
    const old = join(root, "broken");
    mkdirSync(claudeSkillsDir(), { recursive: true });
    symlinkSync(old, join(claudeSkillsDir(), "broken"));
    mkdirSync(installed("broken"), { recursive: true });
    const manifest: Manifest = { hashes: {}, localSkillLinks: { [join(claudeSkillsDir(), "broken")]: old } };
    const result = await syncSkills({}, { manifest });
    expect(result.failed).toBe(1);
    expect(result.failedDestinations).toContain(installed("broken"));
    expect(errors()).toContain(installed("broken"));
    expect(errors()).toMatch(/retry/i);
    expect(readlinkSync(join(claudeSkillsDir(), "broken"))).toBe(old);
    expect(readlinkSync(join(claudeSkillsDir(), "healthy"))).toBe(installed("healthy"));
    await expect(syncSkillsOrThrow({ quiet: true }, { manifest })).rejects.toThrow("Failed operations (1)");
  });

  it("previews the same link count and backup as the first real sync", async () => {
    remote("preview");
    writeSkill(join(claudeSkillsDir(), "preview"), "personal copy");
    await syncSkills({ dryRun: true, verbose: true });
    expect(output()).toContain("Would deploy 2 skill links");
    expect(errors()).toContain("preview is a copy");
    expect(existsSync(installed("preview"))).toBe(false);
    const result = await syncSkills();
    expect(output()).toContain("Deployed 2 skill links");
    expect(errors()).toContain("preview was a copy");
    expect(result.replacedCopies.map((copy) => copy.name)).toEqual(["preview"]);
  });
});
