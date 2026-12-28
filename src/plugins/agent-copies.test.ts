/**
 * `plugin update` and `plugin rollback` also refresh the copy of the plugin
 * that Claude Code installed, or name it as stale (#1545).
 *
 * Repos, keys, HOME and the `claude` program are scratch.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { home, previousEnv } = vi.hoisted(() => {
  const { mkdtempSync: mk, writeFileSync: wf } = require("node:fs") as typeof import("node:fs");
  const { tmpdir: td } = require("node:os") as typeof import("node:os");
  const { join: j } = require("node:path") as typeof import("node:path");
  const previous = {
    HOME: process.env.HOME,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    AGENTBREW_CLAUDE_BIN: process.env.AGENTBREW_CLAUDE_BIN,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  };
  const dir = mk(j(td(), "plugin-copies-home-"));
  const gitconfig = j(dir, "scratch.gitconfig");
  wf(gitconfig, "");
  process.env.HOME = dir;
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  return { home: dir, previousEnv: previous };
});

vi.mock("@inquirer/prompts", () => ({ confirm: vi.fn() }));

import { Command } from "commander";
import { readLock } from "../lock.js";
import { fixtureKey, type PluginFixture, pluginFixture } from "../test-utils/plugin-fixture.js";
import { refreshClaudeCopy } from "./agent-copies.js";
import { marketplaceDir } from "./claude-native.js";
import { registerPluginCommands } from "./cli-plugin.js";
import { addPlugin } from "./store.js";

const KEY = fixtureKey();
const MANIFEST = { schema: 1, name: "acme", version: "1.0.0", capabilities: { agents: ["claude"] }, contributes: {} };
const CLI_SPAWN_TIMEOUT_MS = 120_000;
const PLUGIN = "acme@agentbrew-plugins";
const COMMAND = `claude plugin update ${PLUGIN} --scope user`;
const SECRET = "ghp_fixtureSecret https://user:pw@git.example.com/private.git";

const registry = join(home, ".claude", "plugins", "installed_plugins.json");
const otherConfig = join(home, "other-claude");
const otherRegistry = join(otherConfig, "plugins", "installed_plugins.json");
const calls = join(home, "claude-calls.log");
const fakeClaude = join(home, "bin", "claude");

let f: PluginFixture;
let printed: string[];

/** A `claude` that logs its arguments, then does `body` (Node, CommonJS). */
function writeClaude(body: string): void {
  mkdirSync(dirname(fakeClaude), { recursive: true });
  writeFileSync(
    fakeClaude,
    `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
${body}
`,
  );
  chmodSync(fakeClaude, 0o755);
  process.env.AGENTBREW_CLAUDE_BIN = fakeClaude;
}

/** Copies the published marketplace version into the registry, as Claude Code does. */
const updates = (file: string) => `
const registry = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf-8"));
const market = JSON.parse(fs.readFileSync(${JSON.stringify(join(marketplaceDir(), ".claude-plugin", "marketplace.json"))}, "utf-8"));
registry.plugins[${JSON.stringify(PLUGIN)}][0].version = market.plugins[0].version;
fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify(registry));
`;

function install(version: string, file = registry): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 2, plugins: { [PLUGIN]: [{ scope: "user", version }] } }));
}

const installed = (file = registry): string => JSON.parse(readFileSync(file, "utf-8")).plugins[PLUGIN][0].version;
const published = (): string =>
  JSON.parse(readFileSync(join(marketplaceDir(), ".claude-plugin", "marketplace.json"), "utf-8")).plugins[0].version;
const claudeCalls = (): string[] => (existsSync(calls) ? readFileSync(calls, "utf-8").trim().split("\n") : []);

/** Writes a registry with these entries for the plugin. */
function installAll(...entries: { scope: string; version: string; projectPath?: string }[]): void {
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify({ version: 2, plugins: { [PLUGIN]: entries } }));
}

const projectCopy = (folder: string, version = "1.0.0+00000000") => ({
  scope: "project",
  version,
  projectPath: join(home, folder),
});

async function plugin(...args: string[]): Promise<void> {
  const program = new Command().exitOverride();
  registerPluginCommands(program);
  await program.parseAsync(["node", "agentbrew", "plugin", ...args]);
}

beforeEach(() => {
  printed = [];
  const keep = (...args: unknown[]) => {
    printed.push(args.join(" "));
  };
  vi.spyOn(console, "log").mockImplementation(keep);
  vi.spyOn(console, "warn").mockImplementation(keep);
  vi.spyOn(console, "error").mockImplementation(keep);
  delete process.env.CLAUDE_CONFIG_DIR;
  for (const d of ["other-claude", ".claude", ".config", ".local", "bin", "claude-calls.log"])
    rmSync(join(home, d), { recursive: true, force: true });
  f = pluginFixture(MANIFEST, KEY);
  f.release("v1.0.0", { "README.md": "one\n" });
  f.release("v1.1.0", { "README.md": "two\n" });
  addPlugin(`${f.dir}@v1.0.0`, { yes: true, signer: KEY.pub });
  install("1.0.0+00000000");
  writeClaude(updates(registry));
});

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const [k, v] of Object.entries(previousEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

describe("Claude Code's installed plugin copy", () => {
  it("plugin update refreshes it to the published version", async () => {
    await plugin("update", "acme", "v1.1.0", "--yes");

    expect(claudeCalls()).toEqual([`plugin update ${PLUGIN} --scope user`]);
    expect(installed()).toBe(published());
    expect(process.exitCode).toBeUndefined();
  });

  it("plugin rollback refreshes it too", async () => {
    await plugin("update", "acme", "v1.1.0", "--yes");
    await plugin("rollback", "acme");

    expect(claudeCalls()).toHaveLength(2);
    expect(installed()).toBe(published());
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    [
      "the command fails",
      `console.error(${JSON.stringify(SECRET)}); console.log(${JSON.stringify(SECRET)}); process.exit(1);`,
    ],
    ["the command changes nothing", ""],
  ])("names the stale copy and exits 1 when %s; agentbrew stays updated", async (_case, body) => {
    writeClaude(body);

    await plugin("update", "acme", "v1.1.0", "--yes");

    const output = printed.join("\n");
    expect(process.exitCode).toBe(1);
    expect(output).toContain("stale in claude-code");
    expect(output).toContain(COMMAND);
    expect(output).not.toContain("ghp_fixtureSecret");
    expect(output).not.toContain("git.example.com/private");
    expect(readLock().plugins?.[0]?.ref).toBe("v1.1.0");
  });

  it("names the stale copy and exits 1 when the claude program is missing", async () => {
    process.env.AGENTBREW_CLAUDE_BIN = join(home, "no-such-claude");

    await plugin("update", "acme", "v1.1.0", "--yes");

    expect(process.exitCode).toBe(1);
    expect(printed.join("\n")).toContain(COMMAND);
    expect(readLock().plugins?.[0]?.ref).toBe("v1.1.0");
  });

  it("does not report success when the installed entry disappears", async () => {
    writeClaude(`fs.rmSync(${JSON.stringify(registry)}); process.exit(1);`);

    await plugin("update", "acme", "v1.1.0", "--yes");

    const output = printed.join("\n");
    expect(process.exitCode).toBe(1);
    expect(output).toContain("could not check the installed user copy");
    expect(output).toContain(COMMAND);
    expect(output).not.toContain("is now");
  });

  it("reads the installed list from CLAUDE_CONFIG_DIR, as the claude program does", async () => {
    process.env.CLAUDE_CONFIG_DIR = otherConfig;
    rmSync(registry);
    install("1.0.0+00000000", otherRegistry);
    writeClaude(updates(otherRegistry));

    await plugin("update", "acme", "v1.1.0", "--yes");

    expect(claudeCalls()).toEqual([`plugin update ${PLUGIN} --scope user`]);
    expect(installed(otherRegistry)).toBe(published());
    expect(process.exitCode).toBeUndefined();
  });

  it("matches copies by project folder: a vanished one is not covered by a current one", async () => {
    installAll({ scope: "user", version: "1.0.0+00000000" }, projectCopy("gone"), projectCopy("kept"));
    writeClaude(`${updates(registry)}
const list = registry.plugins[${JSON.stringify(PLUGIN)}];
list[2].version = list[0].version;
list.splice(1, 1);
fs.writeFileSync(${JSON.stringify(registry)}, JSON.stringify(registry));`);

    await plugin("update", "acme", "v1.1.0", "--yes");

    const output = printed.join("\n");
    expect(output).toContain("could not check the installed project copy");
    expect(output).not.toContain(join(home, "gone"));
    expect(process.exitCode).toBeUndefined();
  });

  it("only names a stale project copy when the user copy is current, every time", async () => {
    await plugin("update", "acme", "v1.1.0", "--yes");
    installAll({ scope: "user", version: published() }, projectCopy("other-project"));
    const line = `Run in that project's folder: claude plugin update ${PLUGIN} --scope project`;

    for (let run = 0; run < 2; run++) {
      printed = [];
      refreshClaudeCopy("acme");

      const output = printed.join("\n");
      expect(output).toContain(line);
      expect(output).not.toContain(join(home, "other-project"));
      expect(process.exitCode).toBeUndefined();
    }
    expect(claudeCalls()).toHaveLength(1);
  });

  it("says it cannot compare when the marketplace names no version", () => {
    refreshClaudeCopy("acme");

    const output = printed.join("\n");
    expect(output).toContain("could not compare the user copy");
    expect(output).toContain(COMMAND);
    expect(process.exitCode).toBe(1);
  });

  it(
    "shows nothing that the claude program printed, on the real CLI's stdout and stderr",
    () => {
      writeClaude(
        `process.stdout.write(${JSON.stringify(SECRET)}); process.stderr.write(${JSON.stringify(SECRET)}); process.exit(1);`,
      );
      const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));

      const child = spawnSync(
        process.execPath,
        ["--import", "tsx", cli, "plugin", "update", "acme", "v1.1.0", "--yes"],
        {
          encoding: "utf-8",
          env: process.env,
          timeout: 90_000,
        },
      );

      const output = `${child.stdout}${child.stderr}`;
      expect(claudeCalls()).toHaveLength(1);
      expect(child.status).toBe(1);
      expect(output).toContain("stale in claude-code");
      expect(output).not.toContain("ghp_fixtureSecret");
      expect(output).not.toContain("git.example.com/private");
    },
    CLI_SPAWN_TIMEOUT_MS,
  );

  it("does not run claude when Claude Code has no installed copy", async () => {
    rmSync(registry);

    await plugin("update", "acme", "v1.1.0", "--yes");

    expect(claudeCalls()).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });
});
