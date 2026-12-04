import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import TOML from "@iarna/toml";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyAgentfile } from "../agentfile-apply.js";
import { loadState, saveState } from "../state.js";
import { syncMcpServers } from "./mcp-sync.js";
import { syncRules } from "./rules-sync.js";
import { syncSkills } from "./skills-sync.js";

vi.mock("./mcp-delegate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp-delegate.js")>()),
  isMcpmAvailable: () => false,
}));

vi.mock("./rules-delegate.js", () => ({
  delegateRulesGenerate: () => new Map([["codex", "Generated rules."]]),
}));

const config = readFileSync(new URL("./fixtures/orca-codex.toml", import.meta.url), "utf-8");
const rules = "# Orca owner rules\n\n";
const homes = () => {
  const orca = join(homedir(), "Library", "Application Support", "orca");
  return {
    runtime: join(orca, "codex-runtime-home", "home"),
    account: join(orca, "codex-accounts", "example", "home"),
    missing: join(orca, "codex-accounts", "missing", "home"),
  };
};

beforeEach(() => {
  rmSync(join(homedir(), "Library", "Application Support", "orca"), { recursive: true, force: true });
  const project = join(homedir(), "example-project");
  const source = join(project, "skills", "example-skill");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "SKILL.md"), "---\nname: example-skill\ndescription: Fixture\n---\nExample.\n");
  mkdirSync(join(homedir(), ".config", "agentbrew"), { recursive: true });
  writeFileSync(join(homedir(), ".config", "agentbrew", "shared-rules.md"), "# Shared rules\n");
  saveState({
    catalogVersion: "fixture",
    agents: [{ name: "codex", detected: true, skillsDir: "~/.codex/skills" }],
    mcpServers: [{ name: "example-server", command: "example-tool", args: [], env: {}, source: "user" }],
  });
  writeFileSync(join(project, "Agentfile.yaml"), "skillDirectories: [skills]\n");
  applyAgentfile(project, { quiet: true, authoritative: false });
});

describe("sync for Codex in Orca", () => {
  it("previews changes and adds only managed entries to both existing home layouts", async () => {
    const { runtime, account, missing } = homes();
    mkdirSync(join(missing, ".."), { recursive: true });
    for (const home of [runtime, account]) {
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "config.toml"), config);
    }
    writeFileSync(join(runtime, "AGENTS.md"), rules);

    const sync = async (dryRun: boolean) => {
      const options = { quiet: true, dryRun };
      await syncMcpServers(options);
      await syncRules(options);
      await syncSkills(options);
    };
    await sync(true);
    expect(readFileSync(join(runtime, "config.toml"), "utf-8")).toBe(config);
    expect(readFileSync(join(runtime, "AGENTS.md"), "utf-8")).toBe(rules);
    expect(existsSync(join(runtime, "skills"))).toBe(false);

    await sync(false);
    for (const home of [runtime, account]) {
      const updated = readFileSync(join(home, "config.toml"), "utf-8");
      expect(updated).toContain(config);
      expect(TOML.parse(updated).mcp_servers).toMatchObject({
        owner: { command: "owner-tool" },
        "example-server": { command: "example-tool" },
      });
      expect(readFileSync(join(home, "AGENTS.md"), "utf-8")).toContain("Generated rules.");
      expect(readlinkSync(join(home, "skills", "example-skill"))).toBe(
        join(homedir(), "example-project", "skills", "example-skill"),
      );
    }
    expect(readFileSync(join(runtime, "AGENTS.md"), "utf-8")).toMatch(/^# Orca owner rules\n\n/);
    expect(existsSync(missing)).toBe(false);
  });

  it("leaves the Orca directory absent when Orca has no home", async () => {
    await syncMcpServers({ quiet: true });
    await syncRules({ quiet: true });
    await syncSkills({ quiet: true });
    expect(existsSync(homes().runtime)).toBe(false);
    expect(existsSync(homes().account)).toBe(false);
  });

  it("updates and prunes managed MCP entries while keeping foreign settings and native links", async () => {
    const { runtime } = homes();
    const file = join(runtime, "config.toml");
    const skills = join(runtime, "skills");
    mkdirSync(skills, { recursive: true });
    symlinkSync("/example/native-skill", join(skills, "example-skill"));
    writeFileSync(file, config);
    await syncMcpServers({ quiet: true });
    const state = loadState()!;
    state.mcpServers![0].command = "updated-tool";
    saveState(state);
    await syncMcpServers({ quiet: true });
    const updated = readFileSync(file, "utf-8");
    expect(updated).toContain(config);
    expect(TOML.parse(updated).mcp_servers).toMatchObject({ "example-server": { command: "updated-tool" } });

    saveState({ ...state, mcpServers: [] });
    await syncMcpServers({ quiet: true, prune: true });
    const pruned = readFileSync(file, "utf-8");
    expect(pruned).toContain(config);
    expect(TOML.parse(pruned).mcp_servers).toEqual({ owner: { command: "owner-tool" } });

    await syncSkills({ quiet: true });
    expect(readlinkSync(join(skills, "example-skill"))).toBe("/example/native-skill");
  });
});
