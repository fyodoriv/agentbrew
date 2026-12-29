/**
 * A hook that a project Agentfile declares stays installed after a sync in
 * another folder (#2782). Real files in the scratch HOME: apply the global and
 * the folder's Agentfile as `agentbrew sync` does, then sync the hooks.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import yaml from "js-yaml";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAgentfile } from "./agentfile.js";
import { missingDeclaredHooks } from "./drift-checks/declared-hooks.js";
import { loadState, saveState } from "./state.js";
import { syncHooks } from "./sync/hooks-sync.js";
import { linkedWorktreeToSkip } from "./sync/linked-worktree.js";
import { expandHome } from "./utils.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "agentfile-hooks-")));
const repo = join(root, "repo");
const folderA = join(root, "a");
const folderB = join(root, "b");
const globalDir = expandHome("~/.config/agentbrew");
const settingsPath = expandHome("~/.claude/settings.json");

mkdirSync(join(repo, "hooks"), { recursive: true });
writeFileSync(join(repo, "hooks", "manifest.yaml"), "version: 1\nhooks: []\n");

const handHook = { matcher: "Bash", hooks: [{ type: "command", command: "bash ~/mine.sh" }] };
const bashHook = (command: string) => ({ event: "PreToolUse", matcher: "Bash", command });

function declare(folder: string, hooks: object[]): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "Agentfile.yaml"), yaml.dump(hooks.length > 0 ? { hooks } : { rules: "" }));
}

/** The hook steps of `agentbrew sync` run in `folder`. */
async function syncIn(folder: string): Promise<void> {
  applyAgentfile(globalDir, { quiet: true, authoritative: true });
  applyAgentfile(folder, { quiet: true, pruneOwnedDirs: true });
  await syncHooks({ quiet: true });
}

function installed(): string[] {
  const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as {
    hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };
  return (settings.hooks?.PreToolUse ?? []).flatMap((group) => group.hooks.map((hook) => hook.command));
}

beforeEach(() => {
  vi.stubEnv("AGENTBREW_REPO_ROOT", repo);
  for (const path of [folderA, folderB, globalDir, expandHome("~/.claude")]) {
    rmSync(path, { recursive: true, force: true });
  }
  mkdirSync(folderB, { recursive: true });
  mkdirSync(globalDir, { recursive: true });
  mkdirSync(expandHome("~/.claude"), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify({ hooks: { PreToolUse: [handHook] } }));
  saveState({
    agents: [{ name: "claude-code", detected: true }],
    catalogVersion: "0.1.0",
  } as unknown as Parameters<typeof saveState>[0]);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("Agentfile exclusions", () => {
  it("releases the old standard name when a renamed Agentfile drops an exclusion", () => {
    const file = join(folderB, "Agentfile.yaml");
    writeFileSync(file, "excludeAgents: [claude-code]\n");
    applyAgentfile(folderB);
    expect(loadState()?.agents[0].detected).toBe(false);
    renameSync(file, join(folderB, "Agentfile.yml"));
    writeFileSync(join(folderB, "Agentfile.yml"), 'rules: ""\n');
    applyAgentfile(folderB);
    expect(loadState()?.agents[0].detected).toBe(true);
    expect(loadState()?.agents[0]).not.toHaveProperty("excludedByAgentfiles");
  });

  it("releases a deleted project folder during a sync elsewhere", () => {
    writeFileSync(join(folderB, "Agentfile.yaml"), "excludeAgents: [claude-code]\n");
    applyAgentfile(folderB);
    expect(loadState()?.agents[0].detected).toBe(false);
    rmSync(folderB, { recursive: true });
    declare(folderA, []);
    applyAgentfile(folderA);
    expect(loadState()?.agents[0].detected).toBe(true);
    expect(loadState()?.agents[0]).not.toHaveProperty("excludedByAgentfiles");
  });

  it("keeps the remaining owner until its Agentfile is deleted, even during MCP-only sync", () => {
    for (const folder of [folderA, folderB]) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "Agentfile.yaml"), "excludeAgents: [claude-code]\n");
      applyAgentfile(folder);
    }
    declare(folderA, []);
    applyAgentfile(folderA);
    expect(loadState()?.agents[0]).toMatchObject({
      detected: false,
      excludedByAgentfiles: [join(folderB, "Agentfile.yaml")],
    });

    rmSync(join(folderB, "Agentfile.yaml"));
    applyAgentfile(folderB, { syncModules: ["mcp"], scopeAgentfileContent: true });
    expect(loadState()?.agents[0].detected).toBe(true);
    expect(loadState()?.agents[0]).not.toHaveProperty("excludedByAgentfiles");
  });

  it("records explicit exclusions even if the default Codex directory was absent", () => {
    saveState({ agents: [{ name: "codex", detected: false, skillsDir: "missing/skills" }], catalogVersion: "test" });
    const path = join(folderB, "Agentfile.yaml");
    writeFileSync(path, "excludeAgents: [codex]\n");
    applyAgentfile(folderB);
    expect(loadState()?.agents[0].excludedByAgentfiles).toEqual([path]);
    declare(folderB, []);
    applyAgentfile(folderB);
    expect(loadState()?.agents[0].detected).toBe(false);
    expect(loadState()?.agents[0]).not.toHaveProperty("excludedByAgentfiles");
  });
});

describe("hooks that project Agentfiles declare", () => {
  it("stay after a sync in a folder that declares none", async () => {
    declare(folderA, [bashHook("bash a.sh")]);
    await syncIn(folderA);
    await syncIn(folderB);

    expect(installed()).toEqual(expect.arrayContaining(["bash ~/mine.sh", "bash a.sh"]));
  });

  it("stay next to the global hooks after a sync anywhere", async () => {
    declare(globalDir, [bashHook("bash global.sh")]);
    declare(folderA, [bashHook("bash a.sh")]);
    await syncIn(folderA);
    expect(installed()).toEqual(expect.arrayContaining(["bash global.sh", "bash a.sh"]));
    await syncIn(folderB);
    expect(installed()).toEqual(expect.arrayContaining(["bash global.sh", "bash a.sh"]));
  });

  it("are all kept when two folders use one event and matcher", async () => {
    declare(folderA, [bashHook("bash a.sh")]);
    declare(folderB, [bashHook("bash b.sh")]);
    await syncIn(folderA);
    await syncIn(folderB);
    expect(installed()).toEqual(expect.arrayContaining(["bash a.sh", "bash b.sh"]));
    await syncIn(folderA);
    expect(
      installed()
        .filter((command) => command !== "bash ~/mine.sh")
        .sort(),
    ).toEqual(["bash a.sh", "bash b.sh"]);
  });

  /** The hook steps of `agentbrew sync --agentfile <file>` run in the folder of the file. */
  async function syncExplicit(file: string): Promise<void> {
    applyAgentfile(file, { quiet: true, authoritative: true });
    applyAgentfile(dirname(file), { quiet: true, pruneOwnedDirs: true });
    await syncHooks({ quiet: true });
  }

  function declareTeam(folder: string): string {
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "team.yaml");
    writeFileSync(file, yaml.dump({ hooks: [bashHook("bash team.sh")] }));
    return file;
  }

  it("of an explicitly applied Agentfile stay in the same run", async () => {
    await syncExplicit(declareTeam(folderA));

    expect(installed()).toContain("bash team.sh");
  });

  it("of an explicitly applied Agentfile stay next to the folder's own Agentfile", async () => {
    declare(folderA, [bashHook("bash a.sh")]);
    await syncExplicit(declareTeam(folderA));
    expect(installed()).toEqual(expect.arrayContaining(["bash a.sh", "bash team.sh"]));
  });

  it("do not break the sync when state holds a folder owner as text", async () => {
    const state = loadState();
    if (!state) throw new Error("no state");
    const declaredBy = join(folderA, "Agentfile.yaml") as unknown as string[];
    state.hooks = [{ ...bashHook("bash a.sh"), type: "command", source: "agentfile", declaredBy }];
    saveState(state);
    mkdirSync(folderA, { recursive: true });
    await syncIn(folderB);

    expect(installed()).toContain("bash a.sh");
  });

  const generatedDir = join(globalDir, "generated");

  function writeHooks(file: string, hooks: object[]): string {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, yaml.dump({ hooks }));
    return file;
  }

  /** A `sync --only` run in workspace mode: the merged file is temporary, the owner folder is not. */
  function applySelectedWorkspace(hooks: object[]): void {
    const file = writeHooks(join(root, "tmp", "workspace-Agentfile.yaml"), hooks);
    applyAgentfile(file, { quiet: true, authoritative: true, agentfileBaseDir: generatedDir });
  }

  it("of a workspace get one owner from a full sync and a selected sync", async () => {
    const generated = join(generatedDir, "workspace-Agentfile.yaml");
    applyAgentfile(writeHooks(generated, [bashHook("bash w.sh")]), { quiet: true, authoritative: true });
    applySelectedWorkspace([bashHook("bash w.sh")]);
    applyAgentfile(writeHooks(generated, []), { quiet: true, authoritative: true });
    await syncHooks({ quiet: true });

    expect(installed()).not.toContain("bash w.sh");
  });

  it("of a workspace stay after a selected sync that ran before any full sync", async () => {
    applySelectedWorkspace([bashHook("bash w.sh")]);
    await syncHooks({ quiet: true });

    expect(installed()).toContain("bash w.sh");
  });

  it("go when their Agentfile with its own name is deleted", async () => {
    const file = declareTeam(folderA);
    await syncExplicit(file);
    rmSync(file);
    await syncIn(folderA);

    expect(installed()).not.toContain("bash team.sh");
  });

  it("stay while the global Agentfile is a dangling link", async () => {
    const target = writeHooks(join(root, "dotfiles", "Agentfile.yaml"), [bashHook("bash global.sh")]);
    symlinkSync(target, join(globalDir, "Agentfile.yaml"));
    await syncIn(folderB);
    rmSync(target);
    await syncIn(folderB);

    expect(installed()).toContain("bash global.sh");
  });

  it("have one owner for a folder and a link to it", async () => {
    const link = join(root, "link-to-a");
    rmSync(link, { force: true });
    declare(folderA, [bashHook("bash a.sh")]);
    symlinkSync(folderA, link);
    await syncIn(link);
    declare(folderA, []);
    await syncIn(folderA);

    expect(installed()).not.toContain("bash a.sh");
  });

  it("go when their folder stops declaring them", async () => {
    declare(folderA, [bashHook("bash a.sh")]);
    declare(folderB, [bashHook("bash b.sh")]);
    await syncIn(folderA);
    await syncIn(folderB);
    declare(folderA, []);
    await syncIn(folderA);

    expect(installed()).toEqual(["bash ~/mine.sh", "bash b.sh"]);
  });

  it("go when their folder deletes its Agentfile", async () => {
    declare(folderA, [bashHook("bash a.sh")]);
    await syncIn(folderA);
    rmSync(join(folderA, "Agentfile.yaml"));
    await syncIn(folderA);

    expect(installed()).toEqual(["bash ~/mine.sh"]);
  });

  it("go at the next sync when their folder is gone", async () => {
    declare(folderA, [bashHook("bash a.sh")]);
    await syncIn(folderA);
    rmSync(folderA, { recursive: true });
    await syncIn(folderB);

    expect(installed()).toEqual(["bash ~/mine.sh"]);
  });

  it("stay while another folder still declares the same hook", async () => {
    declare(folderA, [bashHook("bash shared.sh")]);
    declare(folderB, [bashHook("bash shared.sh")]);
    await syncIn(folderA);
    await syncIn(folderB);
    declare(folderA, []);
    await syncIn(folderA);

    expect(installed()).toEqual(["bash ~/mine.sh", "bash shared.sh"]);
  });

  it("take an owner when state holds them from an older agentbrew", async () => {
    const state = loadState();
    if (!state) throw new Error("no state");
    state.hooks = [{ ...bashHook("bash a.sh"), type: "command", source: "agentfile" }];
    saveState(state);
    declare(folderA, [bashHook("bash a.sh")]);
    await syncIn(folderA);

    expect(loadState()?.hooks).toEqual([
      expect.objectContaining({ command: "bash a.sh", declaredBy: [join(folderA, "Agentfile.yaml")] }),
    ]);
  });

  it("are named with their folder while they are not installed", async () => {
    declare(folderA, [bashHook("bash a.sh")]);
    expect(missingDeclaredHooks(folderA)).toEqual([
      {
        event: "PreToolUse",
        matcher: "Bash",
        command: "bash a.sh",
        folder: folderA,
        synced: false,
        agents: ["claude-code"],
      },
    ]);
    await syncIn(folderA);
    expect(missingDeclaredHooks(folderB)).toEqual([]);

    writeFileSync(settingsPath, "{}");
    expect(missingDeclaredHooks(folderB)).toEqual([expect.objectContaining({ folder: folderA, synced: true })]);
  });

  it("make sync skip a linked worktree of their folder", async () => {
    declare(folderA, [bashHook("bash a.sh")]);
    await syncIn(folderA);
    const worktree = join(root, "worktree");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, ".git"), `gitdir: ${join(folderA, ".git", "worktrees", "w")}\n`);

    expect(existsSync(folderA)).toBe(true);
    expect(linkedWorktreeToSkip(worktree, loadState)).toBeDefined();
  });
});
