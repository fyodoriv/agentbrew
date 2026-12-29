/** `plugin update` with a semantic diff: step 11 of #208. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { home, previousHome } = vi.hoisted(() => {
  const { mkdtempSync: mk } = require("node:fs") as typeof import("node:fs");
  const { tmpdir: td } = require("node:os") as typeof import("node:os");
  const { join: j } = require("node:path") as typeof import("node:path");
  const previous = process.env.HOME;
  const dir = mk(j(td(), "plugin-update-home-"));
  process.env.HOME = dir;
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  return { home: dir, previousHome: previous };
});

// Stands in for a second command that runs while this one fetches a plugin.
const meanwhile = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }));
vi.mock("./manifest.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./manifest.js")>();
  return {
    ...actual,
    readManifest: (dir: string) => {
      const run = meanwhile.run;
      meanwhile.run = undefined;
      run?.();
      return actual.readManifest(dir);
    },
  };
});

import { lockSource, readLock } from "../lock.js";
import { fixtureKey, type PluginFixture, pluginFixture } from "../test-utils/plugin-fixture.js";
import { addPlugin, listPlugins, pluginDir, pluginDrift, pluginsRoot, removePlugin, rollbackPlugin } from "./store.js";
import { applyUpdate, planUpdate, updatePlugin } from "./update.js";

const KEY = fixtureKey();
const MANIFEST = {
  schema: 1,
  name: "acme",
  version: "1.0.0",
  capabilities: { agents: ["claude"], hooks: ["Stop"], mcp_servers: ["acme-jira"] },
  contributes: { rules: "rules/", skills: "skills/", hooks: "hooks/hooks.json", mcp_servers: "mcp/servers.yaml" },
};
const HOOKS = (events: string[]) =>
  JSON.stringify({
    hooks: Object.fromEntries(events.map((e) => [e, [{ hooks: [{ type: "command", command: "true" }] }]])),
  });

let f: PluginFixture;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  for (const d of [".config", ".local", ".claude"]) rmSync(join(home, d), { recursive: true, force: true });
  f = pluginFixture(MANIFEST, KEY);
  f.release("v1", {
    "rules/style.md": "Use short sentences.\n",
    "skills/greet/SKILL.md": "---\nname: greet\ndescription: greet\n---\nhi",
    "hooks/hooks.json": HOOKS(["Stop"]),
    "mcp/servers.yaml": yaml.dump([{ name: "acme-jira", command: "node", args: ["a.js"] }]),
  });
  addPlugin(`${f.dir}@v1`, { yes: true, signer: KEY.pub });
});

afterAll(() => {
  process.env.HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe("planUpdate", () => {
  it("prints a semantic diff of rules, skills, MCP servers, hooks, and capabilities", () => {
    f.release("v2", {
      "rules/style.md": "Use active voice.\n",
      "rules/new.md": "New rule.\n",
      "skills/bye/SKILL.md": "---\nname: bye\ndescription: bye\n---\nbye",
      "mcp/servers.yaml": yaml.dump([{ name: "acme-jira", command: "node", args: ["b.js"] }]),
    });

    const plan = planUpdate("acme", "v2");
    try {
      expect(plan.capabilitiesChanged).toBe(false);
      expect(plan.diff).toContain("rules: + new.md");
      expect(plan.diff).toContain("rules: ~ style.md");
      expect(plan.diff).toContain("-Use short sentences.");
      expect(plan.diff).toContain("+Use active voice.");
      expect(plan.diff).toContain("skills: + bye");
      expect(plan.diff).toContain("mcp_servers: ~ acme-jira");
      expect(plan.diff).toContain("hooks: (no change)");
      expect(plan.diff).toContain("capabilities: (no change)");
    } finally {
      plan.discard();
    }
  });

  it("flags a capability change", () => {
    const manifest = { ...MANIFEST, capabilities: { ...MANIFEST.capabilities, hooks: ["Stop", "PreToolUse:Bash"] } };
    f.release("v2", {
      "agentbrew-plugin.yaml": yaml.dump(manifest),
      "hooks/hooks.json": JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "true" }] }],
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }],
        },
      }),
    });
    const plan = planUpdate("acme", "v2");
    try {
      expect(plan.capabilitiesChanged).toBe(true);
      expect(plan.diff).toContain("hooks: + PreToolUse:Bash");
      expect(plan.diff).toMatch(/capabilities: ~ hooks/);
    } finally {
      plan.discard();
    }
  });
});

describe("updatePlugin", () => {
  it("applies nothing without confirmation", () => {
    f.release("v2", { "rules/style.md": "Changed.\n" });
    const before = readLock().plugins?.[0]?.commit;
    expect(() => updatePlugin("acme", "v2", { yes: false, capabilityApproved: false })).toThrow(/confirm/i);
    expect(readLock().plugins?.[0]?.commit).toBe(before);
  });

  it("applies with --yes, keeps the old entry as previous, and rollback returns to it", () => {
    f.release("v2", { "rules/style.md": "Changed.\n" });
    const old = readLock().plugins?.[0];
    const entry = updatePlugin("acme", "v2", { yes: true, capabilityApproved: false });
    expect(entry.ref).toBe("v2");
    expect(entry.previous?.commit).toBe(old?.commit);

    expect(rollbackPlugin("acme").commit).toBe(old?.commit);
  });

  it("a capability change needs explicit approval even with --yes", () => {
    const manifest = { ...MANIFEST, capabilities: { ...MANIFEST.capabilities, agents: ["claude", "codex"] } };
    f.release("v2", { "agentbrew-plugin.yaml": yaml.dump(manifest) });
    expect(() => updatePlugin("acme", "v2", { yes: true, capabilityApproved: false })).toThrow(/capabilit/i);
    expect(updatePlugin("acme", "v2", { yes: true, capabilityApproved: true }).ref).toBe("v2");
  });
});

describe("another command runs while rollback fetches", () => {
  beforeEach(() => {
    f.release("v2", { "rules/style.md": "Changed.\n" });
    updatePlugin("acme", "v2", { yes: true, capabilityApproved: false });
  });

  it("keeps a pin that the other command saved", () => {
    meanwhile.run = () => {
      lockSource({ url: "other/repo", type: "github", commitSha: "a".repeat(40), skillsInstalled: [] } as never);
    };

    expect(rollbackPlugin("acme").ref).toBe("v1");

    expect(readLock().locked.map((entry) => entry.source)).toContain("other/repo");
  });

  it("does not bring back a plugin that the other command removed", () => {
    meanwhile.run = () => removePlugin("acme");

    expect(() => rollbackPlugin("acme")).toThrow(/changed/);

    expect(readLock().plugins ?? []).toEqual([]);
    expect(existsSync(pluginDir("acme"))).toBe(false);
  });
});

describe("a plugin folder that is missing", () => {
  it("is installed again by `plugin update`", () => {
    f.release("v2", { "rules/style.md": "Changed.\n" });
    rmSync(pluginDir("acme"), { recursive: true, force: true });

    expect(updatePlugin("acme", "v2", { yes: true, capabilityApproved: false }).ref).toBe("v2");

    expect(readFileSync(join(pluginDir("acme"), "rules", "style.md"), "utf-8")).toBe("Changed.\n");
  });

  it("is not left behind when the new folder cannot move in", () => {
    f.release("v2", { "rules/style.md": "Changed.\n" });
    const plan = planUpdate("acme", "v2");
    rmSync(plan.staged.dir, { recursive: true, force: true });

    expect(() => applyUpdate(plan, { yes: true, capabilityApproved: false })).toThrow(/ENOENT/);

    expect(readFileSync(join(pluginDir("acme"), "rules", "style.md"), "utf-8")).toBe("Use short sentences.\n");
    expect(readLock().plugins?.[0]?.ref).toBe("v1");
  });
});

describe("two updates of one plugin overlap", () => {
  it("keeps the pin that was applied first", () => {
    f.release("v2", { "rules/style.md": "Second.\n" });
    f.release("v3", { "rules/style.md": "Third.\n" });
    const slow = planUpdate("acme", "v2");
    updatePlugin("acme", "v3", { yes: true, capabilityApproved: false });

    expect(() => applyUpdate(slow, { yes: true, capabilityApproved: false })).toThrow(/changed/);

    expect(readLock().plugins?.[0]?.ref).toBe("v3");
    expect(readFileSync(join(pluginDir("acme"), "rules", "style.md"), "utf-8")).toBe("Third.\n");
  });
});

describe("a folder that an interrupted swap set aside", () => {
  it("keeps text and JSON status available when neither folder matches the pin", async () => {
    const { saveState } = await import("../state.js");
    const { status } = await import("../status.js");
    saveState({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
    mkdirSync(join(pluginsRoot(), ".replaced-acme-123-456"));
    rmSync(join(pluginDir("acme"), ".git"), { recursive: true });
    const log = vi.mocked(console.log);
    log.mockClear();
    await status({ json: false });
    const text = log.mock.calls.flat().join("\n");
    expect(text).toContain("Agents:");
    expect(text).toContain("agentbrew plugin list");
    expect(text).not.toContain("rm -r --");
    log.mockClear();
    await status({ json: true });
    const data = JSON.parse(log.mock.calls.flat().join("\n"));
    expect(data.agents).toBeDefined();
    expect(data.pluginUpdateWarnings).toEqual([expect.stringContaining("agentbrew plugin list")]);
  });

  it("keeps a matching live checkout usable with multiple old backups", () => {
    for (const id of [123, 456]) mkdirSync(join(pluginsRoot(), `.replaced-acme-${id}-789`));
    expect(listPlugins().map(pluginDrift)).toEqual([undefined]);
    expect(readFileSync(join(pluginDir("acme"), "rules", "style.md"), "utf8")).toBe("Use short sentences.\n");
  });

  it("reports recovery during sync --dry-run without moving any folders", async () => {
    const { saveState } = await import("../state.js");
    const { buildProgram } = await import("../cli.js");
    saveState({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
    renameSync(pluginDir("acme"), join(pluginsRoot(), ".replaced-acme-123-456"));
    const before = readdirSync(pluginsRoot());
    const previous = process.exitCode;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("AGENTBREW_NO_AUTO_INIT", "1");
    try {
      await buildProgram().parseAsync(["node", "agentbrew", "sync", "--dry-run", "--only", "mcp"]);
      expect(error.mock.calls.flat().join("\n")).toContain("agentbrew plugin list");
      expect(readdirSync(pluginsRoot())).toEqual(before);
    } finally {
      process.exitCode = previous;
      error.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("finishes restoring the locked copy even if recovery itself was interrupted", () => {
    const saved = join(pluginsRoot(), ".replaced-acme-123-456");
    const kept = join(pluginsRoot(), ".recovered-acme-123-456");
    renameSync(pluginDir("acme"), saved);
    mkdirSync(kept);
    writeFileSync(join(kept, "only-copy"), "kept");
    expect(listPlugins().map(pluginDrift)).toEqual([undefined]);
    expect(readFileSync(join(kept, "only-copy"), "utf8")).toBe("kept");
  });

  it("lets an interrupted first install retry without adopting the unrecorded checkout", () => {
    removePlugin("acme");
    mkdirSync(join(pluginsRoot(), ".installing-acme-123-456"));
    mkdirSync(pluginDir("acme"));
    writeFileSync(join(pluginDir("acme"), "only-copy"), "kept");
    expect(addPlugin(`${f.dir}@v1`, { yes: true, signer: KEY.pub }).ref).toBe("v1");
    expect(readFileSync(join(pluginsRoot(), ".recovered-acme-123-456", "only-copy"), "utf8")).toBe("kept");
    expect(listPlugins().map(pluginDrift)).toEqual([undefined]);
  });

  it("restores a missing checkout before calculating the next diff", () => {
    const saved = join(pluginsRoot(), ".replaced-acme-123-456");
    renameSync(pluginDir("acme"), saved);
    f.release("v2", { "rules/style.md": "Second.\n" });
    const plan = planUpdate("acme", "v2");
    try {
      expect(plan.diff).toContain("-Use short sentences.");
      expect(existsSync(saved)).toBe(false);
    } finally {
      plan.discard();
    }
  });

  it("keeps both folders and gives recovery steps when neither matches the lock", () => {
    const saved = join(pluginsRoot(), ".replaced-acme-123-456");
    const live = pluginDir("acme");
    mkdirSync(saved);
    writeFileSync(join(saved, "only-copy"), "kept");
    rmSync(join(live, ".git"), { recursive: true });
    expect(() => listPlugins()).toThrow(/restore.*acme/i);
    expect(readFileSync(join(saved, "only-copy"), "utf8")).toBe("kept");
    expect(readFileSync(join(live, "rules", "style.md"), "utf8")).toBe("Use short sentences.\n");
  });

  it.each(["before", "after"])("recovers when the process dies %s saving the lock", (when) => {
    f.release("v2", { "rules/style.md": "Second.\n" });
    const plan = planUpdate("acme", "v2");
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { swapPluginDir } from "./src/plugins/store.ts";
         import { readLock, withLockFile, writeLock } from "./src/lock.ts";
         const [, dir, when, json] = process.argv;
         withLockFile(() => swapPluginDir("acme", dir, () => {
           const lock = readLock();
           if (when === "after") {
             lock.plugins = [{ ...JSON.parse(json), previous: lock.plugins[0] }];
             writeLock(lock);
           }
           process.kill(process.pid, "SIGKILL");
         }));`,
        plan.staged.dir,
        when,
        JSON.stringify(plan.entry),
      ],
      { encoding: "utf8", timeout: 15_000, env: { ...process.env, HOME: home } },
    );
    expect(child.signal, child.stderr).toBe("SIGKILL");
    const rule = join(pluginDir("acme"), "rules", "style.md");
    expect(readFileSync(rule, "utf8")).toBe("Second.\n");
    const locked = readLock().plugins?.[0];
    expect(locked?.ref).toBe(when === "before" ? "v1" : "v2");
    expect(listPlugins()).toEqual([locked]);
    expect(readFileSync(rule, "utf8")).toBe(when === "before" ? "Use short sentences.\n" : "Second.\n");
    expect(readdirSync(pluginsRoot()).filter((name) => name.startsWith(".replaced-"))).toEqual([]);
    expect(listPlugins().map(pluginDrift)).toEqual([undefined]);
  });

  it("is kept by the next update", () => {
    const left = join(pluginsRoot(), ".replaced-acme");
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, "only-copy"), "kept");
    f.release("v2", { "rules/style.md": "Changed.\n" });

    updatePlugin("acme", "v2", { yes: true, capabilityApproved: false });

    expect(readFileSync(join(left, "only-copy"), "utf-8")).toBe("kept");
  });
});
