import { existsSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import TOML from "@iarna/toml";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyAgentfile } from "../agentfile-apply.js";
import { saveState } from "../state.js";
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
});
