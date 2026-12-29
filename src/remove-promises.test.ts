/**
 * `agentbrew remove` against real files in the scratch HOME, with the real sync.
 * Only the question to the person is faked. Issues #3110 and #3106.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirm } from "@inquirer/prompts";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@inquirer/prompts", () => ({ confirm: vi.fn(async () => false) }));

import { globalAgentfileDir } from "./agentfile.js";
import { registerCoreCommands } from "./commands/cli-core.js";
import { defaultState, loadState, saveState } from "./state.js";
import { expandHome } from "./utils.js";

let root: string;
let project: string;
let output: string[];

async function run(...args: string[]): Promise<void> {
  const program = new Command().exitOverride();
  registerCoreCommands(program);
  await program.parseAsync(["node", "agentbrew", "remove", ...args]);
}

function write(path: string, content: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  return path;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agentbrew-remove-"));
  project = join(root, "project");
  mkdirSync(project);
  // Instructions sync writes under AGENTBREW_DIR, so it gets a scratch copy.
  const source = join(root, "agentbrew-src");
  const repo = join(import.meta.dirname, "..");
  cpSync(join(repo, "templates"), join(source, "templates"), { recursive: true });
  symlinkSync(join(repo, "skill-plugins"), join(source, "skill-plugins"));
  vi.stubEnv("AGENTBREW_DIR", source);
  vi.spyOn(process, "cwd").mockReturnValue(project);
  output = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => {
      output.push(args.join(" "));
    });
  }
  rmSync(globalAgentfileDir(), { recursive: true, force: true });
  mkdirSync(globalAgentfileDir(), { recursive: true });
  saveState(defaultState());
  vi.mocked(confirm).mockClear();
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe("remove refuses a name that is not one folder name", () => {
  it.each([".", "..", "./", "nested/skill", "../skills"])("asks nothing and deletes nothing for %s", async (name) => {
    const mine = write(expandHome("~/.claude/skills/mine/SKILL.md"), "mine\n");
    const nested = write(expandHome("~/.claude/skills/nested/skill/SKILL.md"), "nested\n");

    await run(name);
    await run(name, "--yes");

    expect(confirm).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(existsSync(mine)).toBe(true);
    expect(existsSync(nested)).toBe(true);
  });
});

describe("remove --project", () => {
  const manifest = "# kept comment\nmcp:\n  - context7\n";

  it("writes nothing with --dry-run", async () => {
    const file = write(join(project, "Agentfile.yaml"), manifest);

    await run("context7", "--project", "--dry-run");

    expect(readFileSync(file, "utf-8")).toBe(manifest);
    expect(output.join("\n")).toContain("Would remove context7");
    expect(process.exitCode).toBeUndefined();
  });

  it.each([[[]], [["--dry-run"]]])("says not found and fails for an unknown name %j", async (flags) => {
    const file = write(join(project, "Agentfile.yaml"), manifest);

    await run("wrong-name", "--project", ...flags);

    expect(output.join("\n")).toContain("'wrong-name' not found");
    expect(process.exitCode).toBe(1);
    expect(readFileSync(file, "utf-8")).toBe(manifest);
  });
});

describe("remove <source>", () => {
  it.each(["", "/"])("removes ./tools/ from the Agentfile folder with saved suffix '%s'", async (suffix) => {
    const directory = globalAgentfileDir();
    vi.mocked(process.cwd).mockReturnValue(directory);
    const folder = join(directory, "tools");
    mkdirSync(folder);
    const file = write(join(directory, "Agentfile.yaml"), "sources:\n  - ./tools/\n");
    saveState({
      ...defaultState(),
      sources: [{ url: folder + suffix, type: "local", skillsInstalled: [], availableItems: [], addedAt: "" }],
    });

    await run("./tools/", "--yes");

    expect(readFileSync(file, "utf8")).not.toContain("./tools/");
    expect(loadState()?.sources ?? []).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it("resolves the typed folder and the declared folder from their own directories", async () => {
    const kept = join(globalAgentfileDir(), "tools");
    const removed = join(project, "tools");
    for (const folder of [kept, removed]) mkdirSync(folder);
    const file = write(join(globalAgentfileDir(), "Agentfile.yaml"), `sources:\n  - ./tools\n  - ${removed}\n`);
    saveState({
      ...defaultState(),
      sources: [kept, removed].map((url) => ({
        url,
        type: "local" as const,
        skillsInstalled: [],
        availableItems: [],
        addedAt: "",
      })),
    });

    await run("./tools", "--yes");

    expect(readFileSync(file, "utf8")).toBe("sources:\n  - ./tools\n");
    expect(loadState()?.sources?.map((source) => source.url)).toEqual([kept]);
  });

  it.each(["absolute", "relative"])("stays removed after the sync (%s entry)", async (form) => {
    const folder = join(globalAgentfileDir(), "team-source");
    write(join(folder, "demo", "SKILL.md"), "---\nname: demo\ndescription: demo\n---\n");
    const entry = form === "relative" ? "./team-source" : folder;
    const agentfile = write(join(globalAgentfileDir(), "Agentfile.yaml"), `sources:\n  - ${JSON.stringify(entry)}\n`);
    saveState({
      ...defaultState(),
      sources: [{ url: folder, type: "local", skillsInstalled: [], availableItems: [], addedAt: "" }],
    });

    await run(folder, "--yes");

    expect(output.join("\n")).toContain("Synced");
    expect(loadState()?.sources ?? []).toEqual([]);
    expect(readFileSync(agentfile, "utf-8")).not.toContain("team-source");
  });
});

describe("remove -P <skill>", () => {
  it.each(["skills", "skills/src"])("keeps project code when %s points into the project", async (link) => {
    const code = write(join(project, "src/main.ts"), "export {}\n");
    const file = write(join(project, "Agentfile.yaml"), "skills: [src, other]\n");
    const path = join(project, ".agentbrew", link);
    mkdirSync(join(path, ".."), { recursive: true });
    symlinkSync(link === "skills" ? ".." : "../../src", path);

    await run("src", "--project", "--yes");

    expect(existsSync(code)).toBe(true);
    expect(existsSync(path)).toBe(true);
    expect(output.join("\n")).toContain("Kept .agentbrew/skills/src");
    expect(readFileSync(file, "utf8")).not.toContain("src");
  });

  function projectSkill(): { file: string; folder: string } {
    write(join(project, ".agentbrew/skills/demo/SKILL.md"), "demo\n");
    return {
      file: write(join(project, "Agentfile.yaml"), "skills:\n  - demo\n  - other\n"),
      folder: join(project, ".agentbrew/skills/demo"),
    };
  }

  it("takes the skill out of the Agentfile and removes its project copy", async () => {
    const { file, folder } = projectSkill();

    await run("demo", "-P", "--yes");

    expect(readFileSync(file, "utf-8")).toBe("skills:\n  - other\n");
    expect(existsSync(folder)).toBe(false);
    expect(process.exitCode).toBeUndefined();
  });

  it.each([[["--dry-run"]], [[]]])("changes nothing with %j when the answer is no", async (flags) => {
    const { file, folder } = projectSkill();

    await run("demo", "-P", ...flags);

    expect(readFileSync(file, "utf-8")).toBe("skills:\n  - demo\n  - other\n");
    expect(existsSync(folder)).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(flags.length === 0 ? 1 : 0);
  });

  it.each([".agentbrew", ".agentbrew/skills"])("keeps a skill that %s links to outside the project", async (link) => {
    const shared = join(root, "shared");
    const skill = write(join(shared, link === ".agentbrew" ? "skills/demo" : "demo", "SKILL.md"), "shared\n");
    mkdirSync(join(project, link, ".."), { recursive: true });
    symlinkSync(shared, join(project, link));
    const file = write(join(project, "Agentfile.yaml"), "skills:\n  - demo\n  - other\n");

    await run("demo", "-P");

    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(skill)).toBe(true);
    expect(readFileSync(file, "utf-8")).toBe("skills:\n  - other\n");
    expect(output.join("\n")).toContain("Kept .agentbrew/skills/demo");
  });

  it("removes the server first and keeps the skill with the same name", async () => {
    const { folder } = projectSkill();
    const file = write(join(project, "Agentfile.yaml"), "mcp:\n  - demo\nskills:\n  - demo\n");

    await run("demo", "-P");

    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(folder)).toBe(true);
    expect(readFileSync(file, "utf-8")).toContain("skills:\n  - demo");
    expect(readFileSync(file, "utf-8")).not.toContain("mcp:\n  - demo");
    expect(output.join("\n")).toContain("skill demo is still listed");
  });

  it("deletes no folder for a listed name that is not one folder name", async () => {
    const outside = write(join(project, ".agentbrew/keep.txt"), "keep\n");
    write(join(project, "Agentfile.yaml"), "skills:\n  - ..\n");

    await run("..", "-P", "--yes");

    expect(existsSync(outside)).toBe(true);
  });
});
