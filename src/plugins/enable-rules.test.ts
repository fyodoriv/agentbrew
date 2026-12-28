/**
 * `contributes.enableRules` (#826): a plugin turns on opt-in core rules in its
 * own repos, so an overlay does not copy their text.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalog } from "../catalog/types.js";
import { SHARED_RULES_PATH } from "../paths.js";
import { fixtureKey, pluginFixture } from "../test-utils/plugin-fixture.js";
import { expandHome } from "../utils.js";
import { testPlugin } from "./authoring.js";
import { checkCapabilities } from "./capabilities.js";
import { emitClaudeNative, marketplaceDir } from "./claude-native.js";
import { registerPluginCommands } from "./cli-plugin.js";
import { enabledRuleReport, pluginRulesFor } from "./contributions.js";
import { validateManifest } from "./manifest.js";
import { addPlugin, removePlugin } from "./store.js";
import { planUpdate } from "./update.js";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, spawnSync: vi.fn(real.spawnSync) };
});

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

const REPO = "git.acme.example/team/app";

function manifest(name: string, enableRules: string[], version = "1.0.0") {
  return {
    schema: 1,
    name,
    version,
    capabilities: { agents: ["claude"], repos: { include: ["git.acme.example/**"] } },
    contributes: { enableRules },
  };
}

function install(name: string, enableRules: string[]) {
  const key = fixtureKey();
  const plugin = pluginFixture(manifest(name, enableRules), key);
  plugin.release("v1.0.0", {});
  addPlugin(`${plugin.dir}@v1.0.0`, { yes: true, signer: key.pub });
  return plugin;
}

/** The first line of a catalog rule body: enough to see whether the rule was served. */
function firstLine(name: string): string {
  const rule = loadCatalog().rules.find((r) => r.name === name);
  if (!rule) throw new Error(`catalog rule ${name} is gone`);
  return rule.content.trim().split("\n")[0] as string;
}

const count = (text: string, part: string): number => text.split(part).length - 1;

/** The `git config` processes that one call of `plugin rules` output starts. */
function gitConfigCalls(only?: string): number {
  vi.mocked(spawnSync).mockClear();
  pluginRulesFor("claude-code", REPO, only);
  return vi.mocked(spawnSync).mock.calls.filter(([command, args]) => command === "git" && args?.[0] === "config")
    .length;
}

/** A checkout whose origin is REPO. */
function checkout(): string {
  const dir = mkdtempSync(join(tmpdir(), "enable-rules-repo-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", `https://${REPO}.git`], { cwd: dir });
  return dir;
}

let printed: string[] = [];
beforeEach(() => {
  printed = [];
  const keep = (...args: unknown[]) => void printed.push(args.join(" "));
  vi.spyOn(console, "log").mockImplementation(keep);
  vi.spyOn(console, "warn").mockImplementation(keep);
  for (const name of ["acme", "beta"]) {
    try {
      removePlugin(name);
    } catch {
      // Not installed by the previous test.
    }
  }
  const shared = expandHome(SHARED_RULES_PATH);
  mkdirSync(dirname(shared), { recursive: true });
  writeFileSync(shared, "# Rules\n");
});

describe("contributes.enableRules", () => {
  it("is a valid manifest key", () => {
    expect(validateManifest(manifest("acme", ["functional-judge"])).ok).toBe(true);
  });

  it("shows the rules it turns on at install", () => {
    install("acme", ["functional-judge", "judged-drafts"]);
    expect(printed.join("\n")).toContain("turns on these rules: functional-judge, judged-drafts");
  });

  it("serves the core rule only in the plugin's repos, to its agents", () => {
    install("acme", ["functional-judge"]);
    expect(pluginRulesFor("claude-code", REPO)).toContain(firstLine("functional-judge"));
    expect(pluginRulesFor("claude-code", "git.other.example/team/app")).toBe("");
    expect(pluginRulesFor("codex", REPO)).toBe("");
  });

  it("stops serving the rule when the plugin is removed", () => {
    install("acme", ["functional-judge"]);
    removePlugin("acme");
    expect(pluginRulesFor("claude-code", REPO)).toBe("");
  });

  it("adds no second copy when two plugins turn on one rule", () => {
    install("acme", ["functional-judge"]);
    install("beta", ["functional-judge"]);
    expect(count(pluginRulesFor("claude-code", REPO), firstLine("functional-judge"))).toBe(1);
  });

  it("adds no second copy when the rule is on already", () => {
    install("acme", ["functional-judge", "judged-drafts"]);
    writeFileSync(expandHome(SHARED_RULES_PATH), "# Rules\n\n<!-- rule: functional-judge -->\ntext\n");
    const served = pluginRulesFor("claude-code", REPO);
    expect(served).not.toContain(firstLine("functional-judge"));
    expect(served).toContain(firstLine("judged-drafts"));
  });

  it("warns about an unknown rule name and keeps the known ones", () => {
    const plugin = install("acme", ["no-such-rule", "functional-judge"]);
    const warning = 'unknown core rule "no-such-rule"';
    expect(printed.join("\n")).toContain(warning);
    expect(pluginRulesFor("claude-code", REPO)).toContain(firstLine("functional-judge"));
    const warnings: string[] = [];
    expect(testPlugin(plugin.dir, (message) => warnings.push(message))).toEqual([]);
    expect(warnings.join("\n")).toContain(warning);
  });

  it("lists a changed rule list in the update diff", () => {
    const plugin = install("acme", ["functional-judge"]);
    const next = manifest("acme", ["judged-drafts"], "1.1.0");
    plugin.release("v1.1.0", { "agentbrew-plugin.yaml": JSON.stringify(next) });
    const plan = planUpdate("acme", "v1.1.0");
    plan.discard();
    expect(plan.diff).toContain("turns on rules: + judged-drafts");
    expect(plan.diff).toContain("turns on rules: - functional-judge");
  });

  it("names the plugin that turned a rule on in status --verbose", () => {
    install("acme", ["functional-judge", "no-such-rule"]);
    const report = enabledRuleReport().join("\n");
    expect(report).toContain("functional-judge — turned on by plugin acme");
    expect(report).toContain('plugin acme names unknown core rule "no-such-rule"');
  });

  it("starts no git process for rules that need no variable", () => {
    install("acme", ["functional-judge"]);
    install("beta", ["judged-drafts"]);
    expect(gitConfigCalls()).toBe(0);
  });

  it("reads the git name once for all plugins when a served rule needs it", () => {
    install("acme", ["agent-attribution-footer"]);
    install("beta", ["judged-drafts"]);
    expect(gitConfigCalls()).toBe(1);
  });

  it("renders a rule body only for the block that the hook of a plugin prints", () => {
    install("acme", ["judged-drafts"]);
    install("beta", ["agent-attribution-footer"]);
    expect(gitConfigCalls("acme")).toBe(0);
    expect(gitConfigCalls("beta")).toBe(1);
  });

  it("delivers each rule once when Claude Code runs the hook of each plugin", async () => {
    install("acme", ["functional-judge"]);
    install("beta", ["functional-judge", "judged-drafts"]);
    emitClaudeNative();
    const cwd = checkout();
    printed = [];
    // Claude Code runs the same command once per plugin, each with its own CLAUDE_PLUGIN_ROOT.
    for (const name of ["acme", "beta"]) {
      vi.stubEnv("CLAUDE_PLUGIN_ROOT", join(marketplaceDir(), "plugins", name));
      const program = new Command().exitOverride();
      registerPluginCommands(program);
      await program.parseAsync(["node", "t", "plugin", "rules", "--cwd", cwd]);
    }
    vi.unstubAllEnvs();
    const session = printed.join("\n");
    expect(count(session, "<!-- plugin: acme ")).toBe(1);
    expect(count(session, "<!-- plugin: beta ")).toBe(1);
    expect(count(session, firstLine("functional-judge"))).toBe(1);
  });

  it("needs the agents in capabilities", () => {
    const bare = {
      schema: 1 as const,
      name: "acme",
      version: "1.0.0",
      contributes: { enableRules: ["functional-judge"] },
    };
    const plugin = pluginFixture(bare);
    expect(checkCapabilities(plugin.dir, bare)).toEqual(["capability not declared: agents * (plugin acme)"]);
  });
});
