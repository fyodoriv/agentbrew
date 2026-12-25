import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateAgentfile, mergeAgentfiles, parseAgentfile } from "../agentfile.js";
import { applyAgentfile } from "../agentfile-apply.js";
import { loadManifest } from "../manifest.js";
import { loadState, saveState } from "../state.js";
import { cleanBrokenSymlinksGlobally, syncSkills } from "./skills-sync.js";

const hosts = [".claude", ".codex"];
function skill(root: string, name: string): string {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "SKILL.md"), `---\nname: ${name}\ndescription: Safe fixture\n---\nFixture.\n`);
  return path;
}
function declare(owner: string, dirs: string[], dryRun = false): void {
  mkdirSync(owner, { recursive: true });
  writeFileSync(join(owner, "Agentfile.yaml"), `skillDirectories: ${JSON.stringify(dirs)}\n`);
  applyAgentfile(owner, { quiet: true, authoritative: false, pruneOwnedDirs: true, dryRun });
}
function linked(host: string, name: string): string {
  return join(homedir(), host, "skills", name);
}
function fixture() {
  const owner = mkdtempSync(join(homedir(), "skill-owner-"));
  const root = join(owner, "skills");
  const first = skill(root, "first-local-fixture");
  return { owner, root, first };
}
beforeEach(() => {
  for (const host of [...hosts, ".agents"]) rmSync(join(homedir(), host, "skills"), { recursive: true, force: true });
  rmSync(join(homedir(), ".config/agentbrew/manifest.json"), { force: true });
  process.env.AGENTBREW_DIR = mkdtempSync(join(homedir(), "empty-agentbrew-"));
  saveState({
    catalogVersion: "fixture",
    agents: hosts.map((host) => ({
      name: host === ".claude" ? "claude-code" : "codex",
      detected: true,
      skillsDir: `~/${host}/skills`,
    })),
  });
});

describe("Agentfile skillDirectories", () => {
  it("retains excluded-host receipts when the owned source disappears without an owner edit", async () => {
    const f = fixture();
    declare(f.owner, [f.root]);
    await syncSkills({ quiet: true });
    saveState({
      ...loadState()!,
      agents: loadState()!.agents.map((agent) => ({ ...agent, detected: agent.name !== "codex" })),
    });
    rmSync(f.root, { recursive: true });
    const junk = linked(".codex", "excluded-unmanaged-broken");
    symlinkSync(join(f.owner, "unrelated-missing"), junk);
    await syncSkills({ quiet: true });
    const codex = linked(".codex", "first-local-fixture");
    expect(lstatSync(linked(".claude", "first-local-fixture"), { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(junk, { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(codex, { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
    cleanBrokenSymlinksGlobally();
    expect(readlinkSync(codex)).toBe(f.first);
    expect(loadManifest().localSkillLinks?.[codex]).toBe(f.first);
  });
  it("preserves a broken owner retarget on an excluded host during sync's explicit sweep", async () => {
    const f = fixture();
    declare(f.owner, [f.root]);
    await syncSkills({ quiet: true });
    const dest = linked(".codex", "first-local-fixture");
    const ownerTarget = join(f.owner, "excluded-owner-missing");
    unlinkSync(dest);
    symlinkSync(ownerTarget, dest);
    saveState({
      ...loadState()!,
      agents: loadState()!.agents.map((agent) => ({ ...agent, detected: agent.name !== "codex" })),
    });
    const junk = linked(".codex", "excluded-unrelated-broken");
    symlinkSync(join(f.owner, "unrelated-missing"), junk);
    await syncSkills({ quiet: true });
    expect(lstatSync(junk, { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
    expect(readlinkSync(dest)).toBe(ownerTarget);
  });
  it("preserves broken owner retargets in the standalone repair sweep but cleans unrelated broken links", async () => {
    const f = fixture();
    declare(f.owner, [f.root]);
    await syncSkills({ quiet: true });
    const dest = linked(".codex", "first-local-fixture");
    const ownerTarget = join(f.owner, "owner-missing-target");
    unlinkSync(dest);
    symlinkSync(ownerTarget, dest);
    await syncSkills({ quiet: true });
    expect(loadManifest().localSkillConflicts).toContain(dest);
    expect(readlinkSync(dest)).toBe(ownerTarget);
    const junk = linked(".codex", "unrelated-broken-fixture");
    symlinkSync(join(f.owner, "unrelated-missing"), junk);
    cleanBrokenSymlinksGlobally();
    expect(lstatSync(junk, { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
    expect(readlinkSync(dest)).toBe(ownerTarget);
  });
  it("uses the skill scanner despite a legacy task-source entry at the same path", async () => {
    const f = fixture();
    saveState({ ...loadState()!, skillSourceDirs: [{ label: "manual", path: f.root, format: "tasks-md" }] });
    declare(f.owner, [f.root]);
    await syncSkills({ quiet: true });
    for (const host of hosts) {
      expect(existsSync(linked(host, "first-local-fixture"))).toBe(true);
      expect(readlinkSync(linked(host, "first-local-fixture"))).toBe(f.first);
    }
    expect(loadState()?.skillSourceDirs?.find((dir) => dir.label === "manual")?.format).toBe("tasks-md");
  });
  it("does not prune a valid deployed link from an excluded host", async () => {
    const f = fixture();
    declare(f.owner, [f.root]);
    await syncSkills({ quiet: true });
    saveState({
      ...loadState()!,
      agents: loadState()!.agents.map((agent) => ({ ...agent, detected: agent.name !== "codex" })),
    });
    declare(f.owner, []);
    await syncSkills({ quiet: true });
    expect(readlinkSync(linked(".codex", "first-local-fixture"))).toBe(f.first);
    expect(existsSync(linked(".claude", "first-local-fixture"))).toBe(false);
  });
  it("uses a caller-owned manifest and leaves it unchanged during dry run", async () => {
    const f = fixture();
    declare(f.owner, [f.root]);
    const manifest = { hashes: {} };
    await syncSkills({ quiet: true, dryRun: true }, { manifest });
    expect(manifest).toEqual({ hashes: {} });
    expect(existsSync(linked(".claude", "first-local-fixture"))).toBe(false);
    await syncSkills({ quiet: true }, { manifest });
    expect(manifest).toMatchObject({
      localSkillLinks: {
        [linked(".claude", "first-local-fixture")]: f.first,
        [linked(".codex", "first-local-fixture")]: f.first,
      },
    });
    expect(existsSync(join(homedir(), ".config/agentbrew/manifest.json"))).toBe(false);
  });
  it("defers link removal with no-prune and prunes on the next ordinary sync", async () => {
    const f = fixture();
    declare(f.owner, [f.root]);
    await syncSkills({ quiet: true });
    declare(f.owner, []);
    await syncSkills({ quiet: true, prune: false });
    for (const host of hosts) expect(readlinkSync(linked(host, "first-local-fixture"))).toBe(f.first);
    await syncSkills({ quiet: true });
    for (const host of hosts) expect(existsSync(linked(host, "first-local-fixture"))).toBe(false);
  });
  it("drops a conflict when a link into the declared folder loses its target", async () => {
    const f = fixture();
    const dest = linked(".codex", "first-local-fixture");
    mkdirSync(join(homedir(), ".codex", "skills"), { recursive: true });
    symlinkSync(f.first, dest);
    declare(f.owner, [f.root]);

    await syncSkills({ quiet: true });
    expect(loadManifest().localSkillConflicts).toContain(dest);
    rmSync(f.first, { recursive: true });

    await syncSkills({ quiet: true });
    await syncSkills({ quiet: true });
    expect(lstatSync(dest, { throwIfNoEntry: false })).toBeUndefined();
    expect(loadManifest().localSkillConflicts).toEqual([]);
  });

  it("retains an owner alias into a declared folder while its target is missing", async () => {
    const f = fixture();
    skill(f.root, "review");
    const dest = linked(".codex", "review");
    mkdirSync(join(homedir(), ".codex", "skills"), { recursive: true });
    symlinkSync(f.first, dest);
    declare(f.owner, [f.root]);
    await syncSkills({ quiet: true });
    expect(loadManifest().localSkillConflicts).toContain(dest);

    rmSync(f.first, { recursive: true });
    await syncSkills({ quiet: true });
    expect(readlinkSync(dest)).toBe(f.first);
    expect(loadManifest().localSkillConflicts).toContain(dest);
  });

  it("replaces a retired dangling conflict in an Orca Codex account before deployment", async () => {
    const f = fixture();
    const fallback = join(f.owner, "fallback");
    const replacement = skill(fallback, "first-local-fixture");
    const account = join(homedir(), "Library/Application Support/orca/codex-accounts/synthetic/home/skills");
    const dest = join(account, "first-local-fixture");
    mkdirSync(account, { recursive: true });
    symlinkSync(f.first, dest);
    declare(f.owner, [f.root, fallback]);

    await syncSkills({ quiet: true });
    expect(loadManifest().localSkillConflicts).toContain(dest);
    rmSync(f.first, { recursive: true });

    const result = await syncSkills({ quiet: true });
    expect(result.failed).toBe(0);
    expect(readlinkSync(dest)).toBe(replacement);
    expect(loadManifest().localSkillConflicts).not.toContain(dest);
  });

  it("clears owner conflict protection only after observing the destination absent", async () => {
    const f = fixture();
    declare(f.owner, [f.root]);
    await syncSkills({ quiet: true });
    const dest = linked(".codex", "first-local-fixture");
    unlinkSync(dest);
    mkdirSync(dest);
    writeFileSync(join(dest, "SKILL.md"), "Owner fixture.\n");
    await syncSkills({ quiet: true });
    expect(loadManifest().localSkillConflicts).toContain(dest);
    rmSync(dest, { recursive: true });
    await syncSkills({ quiet: true });
    expect(readlinkSync(dest)).toBe(f.first);
    expect(loadManifest().localSkillConflicts).not.toContain(dest);
    expect(loadManifest().localSkillLinks?.[dest]).toBe(f.first);
  });
  it("retains folder declarations when generating an Agentfile from state", () => {
    const f = fixture();
    declare(f.owner, [f.root]);
    expect(parseAgentfile(generateAgentfile()!)).toMatchObject({ skillDirectories: [f.root] });
  });
  it("keeps initially unowned destinations after restoring a manual selection", async () => {
    const f = fixture();
    const other = skill(f.root, "other-local-fixture");
    saveState({
      ...loadState()!,
      sources: [
        {
          url: f.root,
          type: "local",
          skillsInstalled: ["first-local-fixture"],
          availableItems: [],
          addedAt: "fixture",
        },
      ],
    });
    for (const host of hosts) mkdirSync(join(homedir(), host, "skills"), { recursive: true });
    const claude = linked(".claude", "first-local-fixture");
    const codex = linked(".codex", "first-local-fixture");
    symlinkSync(other, claude);
    mkdirSync(codex);
    writeFileSync(join(codex, "SKILL.md"), "Original owner notes.\n");
    declare(f.owner, [f.root]);
    await syncSkills({ quiet: true });
    declare(f.owner, []);
    await syncSkills({ quiet: true });
    await syncSkills({ quiet: true });
    expect(readlinkSync(claude)).toBe(other);
    expect(readFileSync(join(codex, "SKILL.md"), "utf-8")).toBe("Original owner notes.\n");
  });
  it("parses and rebases merged declarations", () => {
    const f = fixture();
    declare(f.owner, ["./skills"]);
    expect(parseAgentfile(mergeAgentfiles([join(f.owner, "Agentfile.yaml")]))).toMatchObject({
      skillDirectories: [f.root],
    });
  });
  it("deploys all folder skills and future additions despite an empty manual selection", async () => {
    const f = fixture();
    const source = { url: f.root, type: "local" as const, skillsInstalled: [], availableItems: [], addedAt: "fixture" };
    saveState({ ...loadState()!, sources: [source] });
    declare(f.owner, ["./skills"]);
    await syncSkills({ quiet: true });
    for (const host of hosts) expect(readlinkSync(linked(host, "first-local-fixture"))).toBe(f.first);
    const next = skill(f.root, "future-local-fixture");
    await syncSkills({ quiet: true });
    for (const host of hosts) expect(readlinkSync(linked(host, "future-local-fixture"))).toBe(next);
    expect(loadState()?.sources?.[0].skillsInstalled).toEqual([]);
  });
  it("prunes declaration links while source files remain and keeps dry runs read-only", async () => {
    const f = fixture();
    declare(f.owner, [f.root]);
    await syncSkills({ quiet: true });
    const before = readFileSync(join(homedir(), ".config/agentbrew/state.yaml"), "utf-8");
    declare(f.owner, [], true);
    await syncSkills({ quiet: true, dryRun: true });
    expect(readFileSync(join(homedir(), ".config/agentbrew/state.yaml"), "utf-8")).toBe(before);
    for (const host of hosts) expect(lstatSync(linked(host, "first-local-fixture")).isSymbolicLink()).toBe(true);
    declare(f.owner, []);
    await syncSkills({ quiet: true });
    expect(existsSync(f.first)).toBe(true);
    for (const host of hosts) expect(existsSync(linked(host, "first-local-fixture"))).toBe(false);
  });
  it("preserves another owner and restores manual selection after the last declaration", async () => {
    const f = fixture();
    const second = skill(f.root, "second-local-fixture");
    saveState({
      ...loadState()!,
      sources: [
        {
          url: f.root,
          type: "local",
          skillsInstalled: ["first-local-fixture"],
          availableItems: [],
          addedAt: "fixture",
        },
      ],
    });
    const other = mkdtempSync(join(homedir(), "another-skill-owner-"));
    declare(f.owner, [f.root]);
    declare(other, [f.root]);
    await syncSkills({ quiet: true });
    declare(f.owner, []);
    await syncSkills({ quiet: true });
    for (const host of hosts) expect(readlinkSync(linked(host, "second-local-fixture"))).toBe(second);
    expect(loadState()?.skillSourceDirs?.filter((d) => d.path === f.root)).toHaveLength(1);
    declare(other, []);
    await syncSkills({ quiet: true });
    for (const host of hosts) {
      expect(readlinkSync(linked(host, "first-local-fixture"))).toBe(f.first);
      expect(existsSync(linked(host, "second-local-fixture"))).toBe(false);
    }
    expect(loadState()?.sources?.[0].skillsInstalled).toEqual(["first-local-fixture"]);
  });
  it("preserves retargeted links and owner folders through repeated sync and removal", async () => {
    const f = fixture();
    const other = skill(f.root, "other-local-fixture");
    declare(f.owner, [f.root]);
    await syncSkills({ quiet: true });
    const claude = linked(".claude", "first-local-fixture");
    const codex = linked(".codex", "first-local-fixture");
    unlinkSync(claude);
    symlinkSync(other, claude);
    unlinkSync(codex);
    mkdirSync(codex);
    writeFileSync(join(codex, "SKILL.md"), "Owner notes.\n");
    await syncSkills({ quiet: true });
    declare(f.owner, []);
    await syncSkills({ quiet: true });
    await syncSkills({ quiet: true });
    expect(readlinkSync(claude)).toBe(other);
    expect(readFileSync(join(codex, "SKILL.md"), "utf-8")).toBe("Owner notes.\n");
    expect(loadManifest().hashes).toEqual({});
  });
  it("retains absent declarations and resumes after source recreation", async () => {
    const f = fixture();
    declare(f.owner, [f.root]);
    await syncSkills({ quiet: true });
    rmSync(f.root, { recursive: true });
    await syncSkills({ quiet: true });
    expect(loadState()?.skillSourceDirs?.some((d) => d.path === f.root)).toBe(true);
    for (const host of hosts) expect(existsSync(linked(host, "first-local-fixture"))).toBe(false);
    skill(f.root, "first-local-fixture");
    await syncSkills({ quiet: true });
    for (const host of hosts) expect(readlinkSync(linked(host, "first-local-fixture"))).toBe(f.first);
  });
});

describe("Agentfile skillsOff", () => {
  function apply(owner: string, root: string, off: string, authoritative = true): void {
    writeFileSync(join(owner, "Agentfile.yaml"), `skillDirectories: ${JSON.stringify([root])}\n${off}`);
    applyAgentfile(owner, { quiet: true, authoritative });
  }
  const offLine = "skillsOff:\n  first-local-fixture: no use in 28 days\n";
  const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

  it("removes the deployed links and restores them when the line is deleted", async () => {
    const f = fixture();
    skill(f.root, "second-local-fixture");
    apply(f.owner, f.root, "");
    await syncSkills({ quiet: true });
    // A link another installer made through ~/.agents/skills.
    const chained = linked(".claude", "first-local-fixture");
    unlinkSync(chained);
    symlinkSync("../../.agents/skills/first-local-fixture", chained);
    // That installer wrote no agentbrew receipt.
    rmSync(join(homedir(), ".config/agentbrew/manifest.json"));

    apply(f.owner, f.root, offLine);
    await syncSkills({ quiet: true });
    for (const host of [".claude", ".codex", ".agents"]) {
      expect(present(linked(host, "first-local-fixture"))).toBe(false);
      expect(present(linked(host, "second-local-fixture"))).toBe(true);
    }

    apply(f.owner, f.root, "skillsOff:\n");
    await syncSkills({ quiet: true });
    expect(readlinkSync(linked(".claude", "first-local-fixture"))).toBe(f.first);
    expect(loadState()?.skillsOff).toBeUndefined();
  });

  it("removes a link that has no receipt and keeps a folder it did not make", async () => {
    const f = fixture();
    apply(f.owner, f.root, "");
    await syncSkills({ quiet: true });
    rmSync(join(homedir(), ".config/agentbrew/manifest.json"), { force: true });
    const own = linked(".codex", "first-local-fixture");
    unlinkSync(own);
    skill(join(homedir(), ".codex", "skills"), "first-local-fixture");

    apply(f.owner, f.root, offLine);
    const output = await syncOutput();
    expect(output).toContain(`skillsOff: first-local-fixture is still at ${own}`);
    expect(present(linked(".claude", "first-local-fixture"))).toBe(false);
    expect(lstatSync(own).isDirectory()).toBe(true);
  });

  it("names the skills an Agentfile turns on again", () => {
    const f = fixture();
    apply(f.owner, f.root, offLine);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Entries that are not indented leave `skillsOff:` empty.
      apply(f.owner, f.root, "skillsOff:\nfirst-local-fixture: no use in 28 days\n");
      expect(warn.mock.calls.join("\n")).toContain("skillsOff: turning on again: first-local-fixture");
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the list when an additive project Agentfile has none", () => {
    const f = fixture();
    apply(f.owner, f.root, offLine);
    apply(f.owner, f.root, "", false);
    expect(loadState()?.skillsOff).toEqual({ "first-local-fixture": "no use in 28 days" });
  });

  /** Everything one sync prints, on any console stream. */
  async function syncOutput(options: { dryRun?: boolean } = {}): Promise<string> {
    const lines: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((stream) =>
      vi.spyOn(console, stream).mockImplementation((...args: unknown[]) => {
        lines.push(args.join(" "));
      }),
    );
    try {
      await syncSkills(options);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    return stripVTControlCharacters(lines.join("\n"));
  }

  it("accepts a list of names", async () => {
    const f = fixture();
    apply(f.owner, f.root, "skillsOff:\n  - first-local-fixture\n");
    await syncSkills({ quiet: true });
    expect(loadState()?.skillsOff).toEqual({ "first-local-fixture": "no reason given" });
    expect(present(linked(".claude", "first-local-fixture"))).toBe(false);
  });

  it.each([
    "skillsOff: first-local-fixture\n",
    "skillsOff:\n  - first-local-fixture: why\n",
    "skillsOff: 3\n",
  ])("keeps the previous list and reports another shape: %j", (bad) => {
    const f = fixture();
    apply(f.owner, f.root, offLine);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      apply(f.owner, f.root, bad);
      expect(errors.mock.calls.join("\n")).toContain("skillsOff");
    } finally {
      errors.mockRestore();
    }
    expect(loadState()?.skillsOff).toEqual({ "first-local-fixture": "no use in 28 days" });
    expect(() => mergeAgentfiles([join(f.owner, "Agentfile.yaml")])).toThrow("skillsOff");
  });

  it("warns about an off name that matches no skill", async () => {
    const f = fixture();
    apply(f.owner, f.root, "skillsOff:\n  First-Local-Fixture: why\n  frist-typo: why\n");
    const output = await syncOutput();
    expect(output).toContain("skillsOff: frist-typo matches no skill");
    expect(output).not.toContain("First-Local-Fixture matches no skill");
  });

  it("names the skills a dry run would turn off", async () => {
    const f = fixture();
    apply(f.owner, f.root, offLine);
    expect(await syncOutput({ dryRun: true })).toContain("skillsOff: would turn off first-local-fixture");
  });

  it("survives an Agentfile merge and generate", () => {
    const f = fixture();
    const base = join(f.owner, "base.yaml");
    const overlay = join(f.owner, "overlay.yaml");
    writeFileSync(base, "skillsOff:\n  one: old\n  two: kept\n");
    writeFileSync(overlay, "skillsOff:\n  one: new\n");
    expect(parseAgentfile(mergeAgentfiles([base, overlay])).skillsOff).toEqual({ one: "new", two: "kept" });
    apply(f.owner, f.root, offLine);
    expect(parseAgentfile(generateAgentfile() ?? "").skillsOff).toEqual({
      "first-local-fixture": "no use in 28 days",
    });
  });
});
