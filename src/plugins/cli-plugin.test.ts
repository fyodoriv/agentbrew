/**
 * Interactive `agentbrew plugin add` installs the exact checkout it showed
 * for approval: it fetches once, so a tag moved while the user reads the
 * prompt cannot change what gets installed.
 *
 * Repos, keys, and HOME are scratch. Git reads an empty global config file.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import yaml from "js-yaml";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { home, previousEnv } = vi.hoisted(() => {
  const { mkdtempSync: mk, writeFileSync: wf } = require("node:fs") as typeof import("node:fs");
  const { tmpdir: td } = require("node:os") as typeof import("node:os");
  const { join: j } = require("node:path") as typeof import("node:path");
  const previous = {
    HOME: process.env.HOME,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  };
  const dir = mk(j(td(), "plugin-cli-home-"));
  const gitconfig = j(dir, "scratch.gitconfig");
  wf(gitconfig, "");
  process.env.HOME = dir;
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  return { home: dir, previousEnv: previous };
});

vi.mock("@inquirer/prompts", () => ({ confirm: vi.fn() }));

import { confirm } from "@inquirer/prompts";
import { Command } from "commander";
import { readLock } from "../lock.js";
import { defaultState, saveState } from "../state.js";
import { fixtureGit, fixtureKey, type PluginFixture, pluginFixture } from "../test-utils/plugin-fixture.js";
import { marketplaceDir } from "./claude-native.js";
import { registerPluginCommands } from "./cli-plugin.js";
import { pluginUpdateWarnings, rememberTag } from "./known-tags.js";
import { revokeSigner, trustSigner } from "./signers.js";
import { addPlugin, applyAdd, planAdd, pluginDir, pluginsRoot } from "./store.js";

const KEY = fixtureKey();
const ID = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
const MANIFEST = { schema: 1, name: "acme", version: "1.0.0", capabilities: { agents: ["claude"] }, contributes: {} };
const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");

let f: PluginFixture;
/** The commit of the signed tag v1.0.0 when the prompt is shown. */
let shown: string;

/** The signer moves v1.0.0 to a new signed commit. */
function moveTag(): void {
  writeFileSync(join(f.dir, "README.md"), "moved\n");
  fixtureGit(f.dir, "add", "-A");
  fixtureGit(f.dir, ...ID, "commit", "-qm", "moved");
  fixtureGit(
    f.dir,
    ...ID,
    "-c",
    "gpg.format=ssh",
    "-c",
    `user.signingkey=${KEY.file}`,
    "tag",
    "-f",
    "-s",
    "v1.0.0",
    "-m",
    "v1.0.0",
  );
}

async function add(...extra: string[]): Promise<void> {
  const program = new Command().exitOverride();
  registerPluginCommands(program);
  await program.parseAsync(["node", "agentbrew", "plugin", "add", `${f.dir}@v1.0.0`, "--signer", KEY.pub, ...extra]);
}

function staging(): string[] {
  return existsSync(pluginsRoot()) ? readdirSync(pluginsRoot()).filter((n) => n.startsWith(".staging-")) : [];
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const d of [".config", ".local", ".claude", "personal"]) rmSync(join(home, d), { recursive: true, force: true });
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  f = pluginFixture(MANIFEST, KEY);
  f.release("v1.0.0", { "README.md": "shown\n" });
  shown = fixtureGit(f.dir, "rev-parse", "v1.0.0^{commit}");
});

afterEach(() => {
  if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
  process.exitCode = undefined;
  vi.mocked(confirm).mockReset();
});

afterAll(() => {
  for (const [k, v] of Object.entries(previousEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

describe("agentbrew plugin add (interactive)", () => {
  it("installs the commit it showed, even when the tag moves before the answer", async () => {
    vi.mocked(confirm).mockImplementation(async () => {
      moveTag();
      return true;
    });

    await add();

    expect(process.exitCode).toBeUndefined();
    expect(fixtureGit(f.dir, "rev-parse", "v1.0.0^{commit}")).not.toBe(shown);
    expect(readLock().plugins?.[0]?.commit).toBe(shown);
    expect(fixtureGit(pluginDir("acme"), "rev-parse", "HEAD")).toBe(shown);
    expect(staging()).toEqual([]);
  });

  it("asks once and installs nothing when the answer is no", async () => {
    vi.mocked(confirm).mockResolvedValue(false);

    await add();

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
    expect(existsSync(pluginDir("acme"))).toBe(false);
    expect(readLock().plugins ?? []).toEqual([]);
    expect(staging()).toEqual([]);
  });

  it("leaves no staged checkout when the prompt is cancelled", async () => {
    vi.mocked(confirm).mockRejectedValue(new Error("User force closed the prompt"));

    await add();

    expect(process.exitCode).toBe(1);
    expect(existsSync(pluginDir("acme"))).toBe(false);
    expect(staging()).toEqual([]);
  });

  it("--yes installs without a prompt", async () => {
    await add("--yes");

    expect(confirm).not.toHaveBeenCalled();
    expect(readLock().plugins?.[0]?.commit).toBe(shown);
  });
});

describe("planAdd and applyAdd", () => {
  const spec = () => `${f.dir}@v1.0.0`;

  it("refuses at install when the same name was installed while the user answered", () => {
    const plan = planAdd(spec(), { signer: KEY.pub });
    addPlugin(spec(), { yes: true, signer: KEY.pub });

    expect(() => applyAdd(plan, { yes: true })).toThrow(/already installed/);
    expect(staging()).toEqual([]);
  });

  it("refuses at install when the signer was revoked while the user answered", () => {
    trustSigner("acme", KEY.pub);
    const plan = planAdd(spec(), {});
    revokeSigner("acme", KEY.pub);

    expect(() => applyAdd(plan, { yes: true })).toThrow(/no longer trusted/);
    expect(existsSync(pluginDir("acme"))).toBe(false);
    expect(readLock().plugins ?? []).toEqual([]);
    expect(staging()).toEqual([]);
  });

  it("deletes staging dirs of runs that died, and keeps this run's own", () => {
    const dead = spawnSync("true").pid;
    mkdirSync(join(pluginsRoot(), `.staging-${dead}-1`), { recursive: true });
    mkdirSync(join(pluginsRoot(), `.staging-${process.pid}-1`), { recursive: true });

    addPlugin(spec(), { yes: true, signer: KEY.pub });

    expect(staging()).toEqual([`.staging-${process.pid}-1`]);
    rmSync(join(pluginsRoot(), `.staging-${process.pid}-1`), { recursive: true });
  });
});

describe("plugin commands re-emit the Claude Code plugin copy (#447)", () => {
  const run = async (...args: string[]) => {
    const program = new Command().exitOverride();
    registerPluginCommands(program);
    await program.parseAsync(["node", "agentbrew", "plugin", ...args]);
  };
  const copy = () => join(marketplaceDir(), "plugins", "acme");
  const hook = JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo acme-v2-hook" }] }] },
  });

  it.each([
    "add",
    "update",
    "rollback",
    "remove",
  ])("refuses %s before a pin change while a publisher owns the output", async (operation) => {
    f.release("v2.0.0", { "README.md": "changed\n" });
    if (operation !== "add") await add("--yes");
    if (operation === "rollback") await run("update", "acme", "v2.0.0", "--yes");
    const prior = readLock();
    const owner = join(home, ".agentbrew-native-publication.lock");
    writeFileSync(owner, "held", { mode: 0o600 });
    try {
      if (operation === "add") await add("--yes");
      else if (operation === "update") await run(operation, "acme", "v2.0.0", "--yes");
      else await run(operation, "acme");
      expect(process.exitCode).toBe(1);
      expect(readLock()).toEqual(prior);
      expect(readFileSync(owner, "utf8")).toBe("held");
      expect(staging()).toEqual([]);
    } finally {
      rmSync(owner, { force: true });
    }
  });

  const settings = join(home, ".claude", "settings.json");
  const personal = join(home, "personal", "settings.json");
  const published = join(marketplaceDir(), "plugins", "demo", "hooks", "hooks.json");

  async function installDemo() {
    const demo = pluginFixture(
      {
        ...MANIFEST,
        name: "demo",
        capabilities: { ...MANIFEST.capabilities, hooks: ["SessionStart"] },
        contributes: { hooks: "hooks/hooks.json" },
      },
      KEY,
    );
    demo.release("v1.0.0", { "hooks/hooks.json": hook });
    await run("add", `${demo.dir}@v1.0.0`, "--signer", KEY.pub, "--yes");
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(published, "utf8")).toContain("acme-v2-hook");
    expect(JSON.parse(readFileSync(settings, "utf8")).enabledPlugins["demo@agentbrew-plugins"]).toBe(true);
  }

  async function removeDemo() {
    await run("remove", "demo");
    expect(process.exitCode).toBeUndefined();
    expect(existsSync(pluginDir("demo"))).toBe(false);
    expect(readLock().plugins ?? []).toEqual([]);
    expect(existsSync(published)).toBe(false);
    expect(readFileSync(settings, "utf8")).not.toContain("demo@agentbrew-plugins");
  }

  it.each(["symbolic", "hard"])("keeps demo retryable when settings use a %s link", async (kind) => {
    await installDemo();
    mkdirSync(join(home, "personal"));
    renameSync(settings, personal);
    if (kind === "symbolic") symlinkSync(personal, settings);
    else linkSync(personal, settings);
    const checkout = join(pluginDir("demo"), "hooks", "hooks.json");
    const before = readLock().plugins;
    const copyBefore = readFileSync(published, "utf8");
    const original = readFileSync(personal, "utf8");
    const inode = lstatSync(settings).ino;

    await run("remove", "demo");

    expect(process.exitCode).toBe(1);
    expect
      .soft(console.error)
      .toHaveBeenCalledWith(expect.stringContaining("Removal stopped before changing demo. Check the settings file."));
    expect.soft(readLock().plugins).toEqual(before);
    expect.soft(existsSync(checkout) && readFileSync(checkout, "utf8")).toBe(hook);
    expect(readFileSync(published, "utf8")).toBe(copyBefore);
    expect(lstatSync(settings).ino).toBe(inode);
    expect(readFileSync(settings, "utf8")).toBe(original);
    rmSync(settings);
    renameSync(personal, settings);
    process.exitCode = undefined;
    await removeDemo();
  });

  it("removes demo with regular settings", async () => {
    await installDemo();
    await removeDemo();
  });

  it("removes a plugin without contributed hooks without writing through a settings link", async () => {
    await add("--yes");
    mkdirSync(join(home, "personal"));
    renameSync(settings, personal);
    const original = readFileSync(personal, "utf8");
    symlinkSync(personal, settings);
    await run("remove", "acme");
    expect(process.exitCode).toBeUndefined();
    expect(existsSync(pluginDir("acme"))).toBe(false);
    expect(readLock().plugins ?? []).toEqual([]);
    expect(existsSync(copy())).toBe(false);
    expect(lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(readFileSync(personal, "utf8")).toBe(original);
  });

  it("add, update, rollback, and remove keep the marketplace copy current", async () => {
    await run("add", `${f.dir}@v1.0.0`, "--signer", KEY.pub, "--yes");
    const hooks = () => {
      const path = join(copy(), "hooks", "hooks.json");
      return existsSync(path) ? readFileSync(path, "utf-8") : "";
    };
    expect(existsSync(copy())).toBe(true);
    expect(hooks()).not.toContain("acme-v2-hook");

    const manifest = {
      ...MANIFEST,
      capabilities: { ...MANIFEST.capabilities, hooks: ["SessionStart"] },
      contributes: { hooks: "hooks/hooks.json" },
    };
    f.release("v2.0.0", { "agentbrew-plugin.yaml": yaml.dump(manifest), "hooks/hooks.json": hook });
    vi.mocked(confirm).mockResolvedValue(true);
    await run("update", "acme", "v2.0.0");
    expect(process.exitCode).toBeUndefined();
    expect(hooks()).toContain("acme-v2-hook");

    await run("rollback", "acme");
    expect(hooks()).not.toContain("acme-v2-hook");

    await run("remove", "acme");
    expect(existsSync(copy())).toBe(false);
  });
});

describe("plugin update guidance", () => {
  it("keeps the highest stable release visible when a named update fails its hook check", async () => {
    addPlugin(`${f.dir}@v1.0.0`, { yes: true, signer: KEY.pub });
    const manifest = { ...MANIFEST, version: "1.1.0", contributes: { hooks: "hooks.json" } };
    f.release("v1.1.0", {
      "agentbrew-plugin.yaml": yaml.dump(manifest),
      "hooks.json": JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Bash", hooks: [] }] } }),
    });
    for (const tag of ["v2.0.0", "v2.0.0-rc1", "v3.0.0-beta", "vendor-snapshot"]) f.release(tag, {});
    const program = new Command().exitOverride();
    registerPluginCommands(program);
    await program.parseAsync(["node", "agentbrew", "plugin", "update", "acme", "v1.1.0", "--yes"]);
    expect(process.exitCode).toBe(3);
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain(
      "capability not declared: hook PostToolUse:Bash",
    );
    expect(readLock().plugins?.[0]?.ref).toBe("v1.0.0");
    rmSync(f.dir, { recursive: true, force: true });
    saveState(defaultState());
    const { status } = await import("../status.js");
    await status();
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain("highest known tag v2.0.0 (unverified)");
  });

  it("lists installed names and the newest remote tag when arguments are missing", async () => {
    const relativeSource = relative(pluginsRoot(), f.dir);
    addPlugin(`${relativeSource}@v1.0.0`, { yes: true, signer: KEY.pub });
    saveState(defaultState());
    const { status } = await import("../status.js");
    vi.mocked(console.log).mockClear();
    vi.mocked(console.error).mockClear();
    await status();
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).not.toContain("highest known tag");
    vi.mocked(console.log).mockClear();
    f.release("v2.0.0", { "README.md": "new version\n" });
    const program = new Command().exitOverride();
    registerPluginCommands(program);
    await program.parseAsync(["node", "agentbrew", "plugin", "update"]);
    expect(process.exitCode).toBe(1);
    const output = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(output).toContain("acme");
    expect(output).toContain("v2.0.0");
    expect(output).toContain("unverified");
    expect(output).toContain("agentbrew plugin update <name> <ref>");
    rmSync(f.dir, { recursive: true, force: true });
    await status();
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toMatch(/acme.*v1.0.0.*highest known tag.*v2.0.0/);
  });

  it("ignores current pins, older tags, unknown refs and hints for another source", () => {
    const entry = addPlugin(`${f.dir}@v1.0.0`, { yes: true, signer: KEY.pub });
    rememberTag(entry, "v1.10.0");
    expect(pluginUpdateWarnings([{ ...entry, ref: "v1.9.0" }])).toHaveLength(1);
    for (const ref of ["v1.10.0", "v2.0.0", "preview"]) {
      expect(pluginUpdateWarnings([{ ...entry, ref }])).toEqual([]);
    }
    expect(pluginUpdateWarnings([{ ...entry, source: "another-source" }])).toEqual([]);
    rememberTag(entry, undefined);
    expect(pluginUpdateWarnings([entry])).toEqual([]);
  });

  it("suggests the registered name for an unknown plugin", async () => {
    addPlugin(`${f.dir}@v1.0.0`, { yes: true, signer: KEY.pub });
    const program = new Command().exitOverride();
    registerPluginCommands(program);
    await program.parseAsync(["node", "agentbrew", "plugin", "update", "acmee", "v2.0.0", "--yes"]);
    expect(process.exitCode).toBe(1);
    const output = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(output).toContain("Did you mean acme");
    expect(readLock().plugins?.[0]?.ref).toBe("v1.0.0");
  });
});

describe("plugin update duplicate skill source", () => {
  it("does not warn when the actual winning skill copy is identical", async () => {
    f = pluginFixture({ ...MANIFEST, contributes: { skills: "skills/" } }, KEY);
    const text = "---\nname: greet\ndescription: greet\n---\nupdated body\n";
    f.release("v1.0.0", { "skills/greet/SKILL.md": text.replace("updated", "prior") });
    addPlugin(`${f.dir}@v1.0.0`, { yes: true, signer: KEY.pub });
    const first = join(home, "first-skills");
    const second = join(home, "second-skills");
    for (const path of [first, second]) mkdirSync(join(path, "greet"), { recursive: true });
    writeFileSync(join(first, "greet/SKILL.md"), text);
    writeFileSync(join(second, "greet/SKILL.md"), text.replace("updated", "different"));
    saveState({
      ...defaultState(),
      sources: [first, second].map((url) => ({
        availableItems: [],
        addedAt: "2026-11-01T00:00:00Z",
        type: "local",
        url,
        skillsInstalled: ["greet"],
      })),
    });
    f.release("v2.0.0", { "skills/greet/SKILL.md": text });
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const program = new Command().exitOverride();
      registerPluginCommands(program);
      await program.parseAsync(["node", "agentbrew", "plugin", "update", "acme", "v2.0.0", "--yes"]);

      expect(readLock().plugins?.[0]?.ref).toBe("v2.0.0");
      expect(warnings.mock.calls.flat().join("\n")).not.toContain("higher-priority source");
    } finally {
      warnings.mockRestore();
    }
  });

  it("summarizes two differing winning skill trees without changing their files", async () => {
    f = pluginFixture({ ...MANIFEST, contributes: { skills: "skills/" } }, KEY);
    const greet = "---\nname: greet\ndescription: greet\n---\nupdated body\n";
    const review = "---\nname: review\ndescription: review\n---\nunchanged body\n";
    f.release("v1.0.0", { "skills/greet/SKILL.md": greet.replace("updated", "prior") });
    addPlugin(`${f.dir}@v1.0.0`, { yes: true, signer: KEY.pub });
    const legacy = join(home, "summary-skills");
    mkdirSync(join(legacy, "greet"), { recursive: true });
    mkdirSync(join(legacy, "review"), { recursive: true });
    const original = greet.replace("updated", "legacy");
    writeFileSync(join(legacy, "greet/SKILL.md"), original);
    writeFileSync(join(legacy, "review/SKILL.md"), review);
    writeFileSync(join(legacy, "review/reference.md"), "legacy reference\n");
    saveState({
      ...defaultState(),
      sources: [
        {
          availableItems: [],
          addedAt: "2026-11-01T00:00:00Z",
          type: "local",
          url: legacy,
          skillsInstalled: ["greet", "review"],
        },
      ],
    });
    f.release("v2.0.0", {
      "skills/greet/SKILL.md": greet,
      "skills/review/SKILL.md": review,
      "skills/review/reference.md": "plugin reference\n",
    });
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const program = new Command().exitOverride();
      registerPluginCommands(program);
      await program.parseAsync(["node", "agentbrew", "plugin", "update", "acme", "v2.0.0", "--yes"]);

      expect(readLock().plugins?.[0]?.ref).toBe("v2.0.0");
      expect(readFileSync(join(legacy, "greet/SKILL.md"), "utf-8")).toBe(original);
      expect(readFileSync(join(legacy, "review/reference.md"), "utf-8")).toBe("legacy reference\n");
      const summaries = warnings.mock.calls.flat().filter((message) => message.includes("higher-priority source"));
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toContain("2 skills");
      expect(summaries[0]).toContain("agentbrew status --verbose");
    } finally {
      warnings.mockRestore();
    }
  });

  it("updates the locked skills but warns instead of modifying an independent source", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    f = pluginFixture({ ...MANIFEST, contributes: { skills: "skills/" } }, KEY);
    f.release("v1.0.0", { "skills/greet/SKILL.md": "---\nname: greet\ndescription: greet\n---\nold\n" });
    addPlugin(`${f.dir}@v1.0.0`, { yes: true, signer: KEY.pub });
    const legacy = join(home, "legacy-skills");
    mkdirSync(join(legacy, "greet"), { recursive: true });
    const oldText = "---\nname: greet\ndescription: greet\n---\nlegacy old\n";
    writeFileSync(join(legacy, "greet/SKILL.md"), oldText);
    saveState({
      ...defaultState(),
      sources: [
        { availableItems: [], addedAt: "2026-11-01T00:00:00Z", type: "local", url: legacy, skillsInstalled: ["greet"] },
      ],
    });
    f.release("v2.0.0", { "skills/greet/SKILL.md": "---\nname: greet\ndescription: greet\n---\nnew\n" });
    const program = new Command().exitOverride();
    registerPluginCommands(program);
    await program.parseAsync(["node", "agentbrew", "plugin", "update", "acme", "v2.0.0", "--yes"]);
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(pluginDir("acme"), "skills/greet/SKILL.md"), "utf-8")).toContain("new");
    expect(readFileSync(join(legacy, "greet/SKILL.md"), "utf-8")).toBe(oldText);
    const warning = warnings.mock.calls.flat().join("\n");
    expect(warning).toContain("1 skill");
    expect(warning).toContain("agentbrew status --verbose");
    warnings.mockRestore();
  });
});

describe("plugin update optional diagnostics", () => {
  it("keeps a successful update successful when source scanning throws", async () => {
    addPlugin(`${f.dir}@v1.0.0`, { yes: true, signer: KEY.pub });
    f.release("v2.0.0", { "README.md": "updated\n" });
    const sources = await import("../sync/skills-sync.js");
    const scan = vi.spyOn(sources, "getSkillSources").mockImplementation(() => {
      throw new Error("PRIVATE_FIXTURE_PAYLOAD");
    });
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const program = new Command().exitOverride();
      registerPluginCommands(program);
      await program.parseAsync(["node", "agentbrew", "plugin", "update", "acme", "v2.0.0", "--yes"]);
      expect(process.exitCode).toBeUndefined();
      expect(readLock().plugins?.[0]?.ref).toBe("v2.0.0");
      const output = warnings.mock.calls.flat().join("\n");
      expect(output).toContain("optional skill-source inspection failed");
      expect(output).not.toContain("PRIVATE_FIXTURE_PAYLOAD");
    } finally {
      scan.mockRestore();
      warnings.mockRestore();
    }
  });
});
