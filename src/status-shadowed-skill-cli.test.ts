import { execFile, execFileSync } from "node:child_process";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const repo = join(import.meta.dirname, "..");
const loader = pathToFileURL(join(repo, "node_modules/tsx/dist/loader.mjs")).href;
const { version } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
// A real spawn transpiles the whole import graph with tsx, which is slow under load.
const CLI_SPAWN_TIMEOUT_MS = 60_000;
const CLI_TEST_TIMEOUT_MS = CLI_SPAWN_TIMEOUT_MS + 5_000;
/** The advice test runs the CLI seven times, and two of those sync after an install. */
const ADVICE_TEST_TIMEOUT_MS = 5 * CLI_SPAWN_TIMEOUT_MS;
let home: string;

/** Plant a real skill folder, which no source owns, where sync would put a link. */
function plantCopy(skillsDir: string, name: string): string {
  const dir = join(home, skillsDir, name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  writeFileSync(file, `---\nname: ${name}\ndescription: an old copy\n---\nkept by hand\n`);
  return file;
}

/** Run the real CLI in the scratch home. A sync with an unreachable source exits 1, so the exit code is not checked. */
async function cli(...args: string[]): Promise<string> {
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: `${join(home, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`,
    AGENTBREW_NO_AUTO_INIT: "1",
    AGENTBREW_EVENTS: "0",
    NO_COLOR: "1",
    // No network: every GitHub clone goes to a folder that is not there, and
    // agentbrew's own repo goes to the local fixture (the longer rule wins).
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(join(home, "nowhere")).href}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
    GIT_CONFIG_KEY_1: `url.${pathToFileURL(join(home, "remote")).href}.insteadOf`,
    GIT_CONFIG_VALUE_1: "https://github.com/fyodoriv/agentbrew.git",
  };
  const command = ["--import", loader, join(repo, "src/cli.ts"), ...args];
  try {
    const { stdout } = await run(process.execPath, command, { cwd: home, env, timeout: CLI_SPAWN_TIMEOUT_MS });
    return stdout;
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: string };
    if (typeof failed.code !== "number") throw error;
    return failed.stdout ?? "";
  }
}

/** A local stand-in for agentbrew's repo, with the two catalog skills the test installs. */
function makeRemote(names: string[]): void {
  const remote = join(home, "remote");
  for (const name of names) {
    cpSync(join(repo, "skill-plugins/workflow", name), join(remote, "skill-plugins/workflow", name), {
      recursive: true,
    });
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: remote,
      env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  git("init", "-q", "-b", "main");
  git("add", "--", "skill-plugins");
  git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture");
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agentbrew-shadowed-skill-"));
  const config = join(home, ".config/agentbrew");
  mkdirSync(config, { recursive: true });
  mkdirSync(join(home, "bin"));
  writeFileSync(
    join(config, "state.yaml"),
    "schemaVersion: 1\ncatalogVersion: '0.1.0'\nagents:\n  - name: claude-code\n    detected: true\n    skillsDir: ~/.claude/skills\n",
  );
  writeFileSync(
    join(config, "upgrade-check.json"),
    JSON.stringify({ checkedAt: new Date().toISOString(), latestVersion: version }),
  );
  writeFileSync(join(home, "bin/npm"), "#!/bin/sh\nprintf '/fixture-not-global\\n'\n", { mode: 0o700 });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("status with a skill copy that hides a built-in skill", () => {
  it.each(["codex-runtime-home", "codex-accounts/fixture"])("reports an Orca copy in %s and gives a working repair", {
    timeout: ADVICE_TEST_TIMEOUT_MS,
  }, async (location) => {
    const state = join(home, ".config/agentbrew/state.yaml");
    writeFileSync(
      state,
      `${readFileSync(state, "utf8")}  - name: codex\n    detected: true\n    skillsDir: ~/.codex/skills\n`,
    );
    mkdirSync(join(home, ".codex"));
    makeRemote(["review-pr"]);
    const directory = join("Library/Application Support/orca", location, "home/skills");
    const file = plantCopy(directory, "review-pr");

    const output = await cli("status");

    expect(output).toContain(`review-pr: your own copy in ~/${directory} hides the built-in skill`);
    expect(output).toContain(`move ~/${directory}/review-pr aside, then run \`agentbrew install review-pr\``);
    expect(readFileSync(file, "utf8")).toContain("kept by hand");
    expect(JSON.parse(await cli("status", "--json")).shadowingSkills).toEqual([
      { name: "review-pr", directory: `~/${directory}`, command: "agentbrew install review-pr" },
    ]);

    renameSync(dirname(file), join(home, "aside"));
    await cli("install", "review-pr");
    expect(lstatSync(dirname(file)).isSymbolicLink()).toBe(true);
    expect(readFileSync(file, "utf8")).toEqual(
      readFileSync(join(repo, "skill-plugins/workflow/review-pr/SKILL.md"), "utf8"),
    );
    expect(JSON.parse(await cli("status", "--json")).shadowingSkills).toEqual([]);
  });

  it("offers the adopt command and leaves the copy alone", { timeout: CLI_TEST_TIMEOUT_MS }, async () => {
    // review-pr is a catalog skill that agentbrew ships. No detected agent here
    // lists ~/.agents/skills, but the agent's skill folder links into it.
    const shipped = plantCopy(".agents/skills", "review-pr");
    mkdirSync(join(home, ".claude/skills"), { recursive: true });
    symlinkSync(dirname(shipped), join(home, ".claude/skills/review-pr"));
    // A skill from skill-plugins/dev, plus a folder that hides nothing.
    const builtIn = plantCopy(".claude/skills", "load-project-context");
    plantCopy(".claude/skills", "my-own-skill");
    const before = [shipped, builtIn].map((file) => readFileSync(file, "utf8"));

    const output = await cli("status");

    expect(output).toContain("review-pr: your own copy in ~/.agents/skills hides the built-in skill");
    expect(output).toContain("move ~/.agents/skills/review-pr aside, then run `agentbrew install review-pr`");
    expect(output).toContain("load-project-context: your own copy in ~/.claude/skills hides the built-in skill");
    // A rule set has this name too, so `install` would not replace the folder.
    expect(output).toContain("move ~/.claude/skills/load-project-context aside, then run `agentbrew sync`");
    expect(output).not.toContain("agentbrew install load-project-context");
    // The general line must not give other advice for the same folder.
    expect(output).toMatch(/claude-code has unmanaged skill folders: my-own-skill —/);
    expect(output).not.toContain("agentbrew install my-own-skill");
    // Sync can link another source's skill of this name, so the line must not promise the built-in one.
    expect(output).toContain("a skill source of yours with the same name can win over the built-in one");
    expect([shipped, builtIn].map((file) => readFileSync(file, "utf8"))).toEqual(before);
    expect(JSON.parse(await cli("status", "--json")).shadowingSkills).toContainEqual({
      name: "review-pr",
      directory: "~/.agents/skills",
      command: "agentbrew install review-pr",
    });
  });

  it("says nothing about a folder that is a registered skill source", { timeout: CLI_TEST_TIMEOUT_MS }, async () => {
    plantCopy(".agents/skills", "review-pr");
    const state = join(home, ".config/agentbrew/state.yaml");
    writeFileSync(
      state,
      `${readFileSync(state, "utf8")}skillSourceDirs:\n  - label: mine\n    path: ~/.agents/skills\n`,
    );

    const output = await cli("status");

    // A crash prints nothing, so show that status ran to its report.
    expect(output).toContain("Agents:");
    expect(output).not.toContain("hides the built-in skill");
  });

  it("gives advice that works after agentbrew has linked the skill once", {
    timeout: ADVICE_TEST_TIMEOUT_MS,
  }, async () => {
    // modern-web-guidance is `preserveExisting`: no command takes a folder over.
    const catalogSkills = ["review-pr", "modern-web-guidance"];
    makeRemote(catalogSkills);
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude/settings.json"), "{}");
    writeFileSync(join(home, ".claude.json"), "{}");
    for (const name of catalogSkills) await cli("install", name);
    const folder = (name: string) => join(home, ".claude/skills", name);
    const names = [...catalogSkills, "load-project-context"];
    // The person puts their own folder where each link is.
    for (const name of names) {
      expect(lstatSync(folder(name)).isSymbolicLink()).toBe(true);
      rmSync(folder(name));
      plantCopy(".claude/skills", name);
    }

    const advice = [...(await cli("status")).matchAll(/move ~\/(\S+) aside, then run `agentbrew ([^`]+)`/g)];

    expect(advice).toHaveLength(names.length);
    mkdirSync(join(home, "aside"));
    for (const [, path, command] of advice) {
      renameSync(join(home, path), join(home, "aside", path.split("/").at(-1) as string));
      await cli(...command.split(" "));
    }
    expect(await cli("status")).not.toContain("hides the built-in skill");
    for (const name of names) {
      expect(lstatSync(folder(name)).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(folder(name), "SKILL.md"), "utf8")).not.toContain("kept by hand");
    }
  });
});
