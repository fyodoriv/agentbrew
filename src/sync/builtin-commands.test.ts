import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { checkCommandsDrift } from "../drift-checks/commands.js";
import { contentHash } from "../manifest.js";
import { setSetting } from "../settings.js";
import { defaultState, invalidateState, saveState } from "../state.js";
import { builtinCommandsDir, builtinCommandsDirFor, SHIPPED_BUILTIN_COPY_HASHES } from "./builtin-commands.js";
import { syncCommands } from "./command-sync.js";

const repoRoot = join(import.meta.dirname, "..", "..");

// Real files in the scratch HOME from vitest.isolated-home.ts.
describe("built-in commands", () => {
  beforeEach(() => {
    rmSync(join(homedir(), ".config", "agentbrew"), { recursive: true, force: true });
    rmSync(join(homedir(), ".config", "opencode"), { recursive: true, force: true });
    rmSync(join(homedir(), ".claude"), { recursive: true, force: true });
    invalidateState();
  });

  const userDir = (): string => join(homedir(), ".config", "agentbrew", "commands");
  const opencodeCopy = (): string => join(homedir(), ".config", "opencode", "commands", "agentbrew.md");

  describe("command drift", () => {
    const deployed = () => join(homedir(), ".claude", "commands", "agentbrew.md");

    beforeEach(() => {
      saveState({ ...defaultState(), agents: [{ name: "claude-code", detected: true, skillsDir: "skills" }] });
      invalidateState();
      mkdirSync(join(homedir(), ".claude", "commands"), { recursive: true });
    });

    it.each(["empty", "absent", "override"])("checks a deleted command once with an %s user folder", async (folder) => {
      mkdirSync(userDir(), { recursive: true });
      if (folder === "override") writeFileSync(join(userDir(), "agentbrew.md"), "# my command\n");
      await syncCommands({ quiet: true });
      if (folder === "absent") rmdirSync(userDir());
      if (folder === "override") expect(readFileSync(deployed(), "utf-8")).toBe("# my command\n");
      expect(checkCommandsDrift()).toEqual([]);

      rmSync(deployed());
      expect(checkCommandsDrift()).toEqual([
        {
          agent: "claude-code",
          type: "commands",
          detail: "missing command: agentbrew.md",
          diff: { added: ["agentbrew.md"] },
        },
      ]);
      if (folder === "absent") expect(existsSync(userDir())).toBe(false);
      if (folder === "empty") expect(readdirSync(userDir())).toEqual([]);
    });

    it("leaves a locally edited command alone", async () => {
      await syncCommands({ quiet: true });
      writeFileSync(deployed(), "# my edit\n");
      expect(checkCommandsDrift()).toEqual([]);
      expect(readFileSync(deployed(), "utf-8")).toBe("# my edit\n");
    });

    it("ignores disabled built-ins", () => {
      expect(setSetting("builtinCommands", "off").ok).toBe(true);
      invalidateState();
      expect(checkCommandsDrift()).toEqual([]);
    });
  });

  it("finds /agentbrew inside the agentbrew package", () => {
    expect(builtinCommandsDir()).toBe(join(repoRoot, "commands"));
  });

  describe("builtinCommandsDirFor", () => {
    // Writes commands/agentbrew.md and the build-time dist/commands copy under root.
    function layout(root: string, opts: { git: boolean }): void {
      for (const dir of [join(root, "commands"), join(root, "dist", "commands")]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "agentbrew.md"), "# agentbrew\n");
      }
      if (opts.git) writeFileSync(join(root, ".git"), "gitdir: elsewhere\n");
    }
    const scratch = (name: string): string => join(homedir(), "builtin-commands-layouts", name);

    it("prefers the live checkout's commands/ over the build-time dist/commands copy (#1835)", () => {
      const root = scratch("checkout");
      layout(root, { git: true });
      expect(builtinCommandsDirFor(join(root, "dist"))).toBe(join(root, "commands"));
    });

    it("uses dist/commands when dist/ is not inside a git checkout", () => {
      const root = scratch("runtime-copy");
      layout(root, { git: false });
      expect(builtinCommandsDirFor(join(root, "dist"))).toBe(join(root, "dist", "commands"));
    });

    it("uses the repo's commands/ in the dev layout (src/sync)", () => {
      const root = scratch("dev");
      layout(root, { git: true });
      mkdirSync(join(root, "src", "sync"), { recursive: true });
      expect(builtinCommandsDirFor(join(root, "src", "sync"))).toBe(join(root, "commands"));
    });
  });

  it("a plain sync deploys /agentbrew with no Agentfile commands line", async () => {
    mkdirSync(join(homedir(), ".config", "opencode", "commands"), { recursive: true });

    await syncCommands({ quiet: true });

    const deployed = join(homedir(), ".config", "opencode", "commands", "agentbrew.md");
    expect(existsSync(deployed)).toBe(true);
    expect(readFileSync(deployed, "utf-8")).toContain("Run `agentbrew` with no arguments");
  });

  it("never overwrites the user's own agentbrew.md in ~/.config/agentbrew/commands, and the user's copy wins", async () => {
    mkdirSync(userDir(), { recursive: true });
    writeFileSync(join(userDir(), "agentbrew.md"), "# my own agentbrew command\n");
    mkdirSync(join(homedir(), ".config", "opencode", "commands"), { recursive: true });

    await syncCommands({ quiet: true });

    expect(readFileSync(join(userDir(), "agentbrew.md"), "utf-8")).toBe("# my own agentbrew command\n");
    expect(readFileSync(opencodeCopy(), "utf-8")).toBe("# my own agentbrew command\n");
  });

  it("never copies a built-in command into the user's commands folder", async () => {
    mkdirSync(join(homedir(), ".config", "opencode", "commands"), { recursive: true });
    mkdirSync(userDir(), { recursive: true });

    await syncCommands({ quiet: true });

    expect(existsSync(join(userDir(), "agentbrew.md"))).toBe(false);
    expect(existsSync(opencodeCopy())).toBe(true);
  });

  it("removes only the exact copy an older agentbrew wrote into the user's folder, so the built-in wins", async () => {
    const stale = join(userDir(), "agentbrew.md");
    const shipped = readFileSync(join(import.meta.dirname, "fixtures", "agentbrew-command-0.x-copy.md"), "utf-8");
    expect(SHIPPED_BUILTIN_COPY_HASHES.has(contentHash(shipped))).toBe(true);
    mkdirSync(userDir(), { recursive: true });
    writeFileSync(stale, shipped);
    mkdirSync(join(homedir(), ".config", "opencode", "commands"), { recursive: true });

    await syncCommands({ quiet: true });

    expect(existsSync(stale)).toBe(false);
    expect(readFileSync(opencodeCopy(), "utf-8")).toBe(
      readFileSync(join(repoRoot, "commands", "agentbrew.md"), "utf-8"),
    );
  });

  it("deploys built-in and user commands to Claude Code", async () => {
    mkdirSync(join(homedir(), ".claude", "commands"), { recursive: true });
    mkdirSync(userDir(), { recursive: true });
    writeFileSync(join(userDir(), "mine.md"), "# mine\n");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      lines.push(parts.join(" "));
    });

    await syncCommands({ quiet: false, verbose: true });
    vi.restoreAllMocks();

    expect(existsSync(join(homedir(), ".claude", "commands", "agentbrew.md"))).toBe(true);
    expect(readFileSync(join(homedir(), ".claude", "commands", "mine.md"), "utf-8")).toBe("# mine\n");
    expect(lines.join("\n")).not.toContain("claude-code — skipped (dir not found)");
  });

  it("builtinCommands off: sync deploys no built-in command and prunes the copies it deployed", async () => {
    mkdirSync(join(homedir(), ".config", "opencode", "commands"), { recursive: true });
    mkdirSync(join(homedir(), ".claude", "commands"), { recursive: true });
    const claudeCopy = join(homedir(), ".claude", "commands", "agentbrew.md");
    await syncCommands({ quiet: true, prune: true });
    expect(existsSync(opencodeCopy())).toBe(true);
    expect(existsSync(claudeCopy)).toBe(true);

    expect(setSetting("builtinCommands", "off").ok).toBe(true);
    invalidateState();
    await syncCommands({ quiet: true, prune: true });

    expect(existsSync(opencodeCopy())).toBe(false);
    expect(existsSync(claudeCopy)).toBe(false);
  });

  it("an Agentfile commands dir never overwrites the user's own file, and the user's file wins", async () => {
    const agentfileDir = join(homedir(), "repo", "commands");
    mkdirSync(agentfileDir, { recursive: true });
    writeFileSync(join(agentfileDir, "agentbrew.md"), "# repo version\n");
    saveState({ ...defaultState(), commandSourceDirs: [{ label: "repo", path: agentfileDir }] });
    invalidateState();
    mkdirSync(userDir(), { recursive: true });
    writeFileSync(join(userDir(), "agentbrew.md"), "# my own agentbrew command\n");
    mkdirSync(join(homedir(), ".config", "opencode", "commands"), { recursive: true });

    await syncCommands({ quiet: true });

    expect(readFileSync(join(userDir(), "agentbrew.md"), "utf-8")).toBe("# my own agentbrew command\n");
    expect(readFileSync(opencodeCopy(), "utf-8")).toBe("# my own agentbrew command\n");
  });

  it("never copies an Agentfile dir's built-in-named command into the user's folder", async () => {
    const agentfileDir = join(homedir(), "repo", "commands");
    mkdirSync(agentfileDir, { recursive: true });
    writeFileSync(join(agentfileDir, "agentbrew.md"), "# repo version\n");
    saveState({ ...defaultState(), commandSourceDirs: [{ label: "repo", path: agentfileDir }] });
    invalidateState();
    mkdirSync(userDir(), { recursive: true });
    mkdirSync(join(homedir(), ".config", "opencode", "commands"), { recursive: true });

    await syncCommands({ quiet: true });

    expect(existsSync(join(userDir(), "agentbrew.md"))).toBe(false);
    expect(readFileSync(opencodeCopy(), "utf-8")).toBe("# repo version\n");
    rmSync(join(homedir(), "repo"), { recursive: true, force: true });
  });

  it("removes a copy in the user's folder that is identical to the current built-in", async () => {
    mkdirSync(userDir(), { recursive: true });
    writeFileSync(join(userDir(), "agentbrew.md"), readFileSync(join(repoRoot, "commands", "agentbrew.md"), "utf-8"));

    await syncCommands({ quiet: true });

    expect(existsSync(join(userDir(), "agentbrew.md"))).toBe(false);
  });

  it("a user override reaches Claude Code, replacing the built-in copy", async () => {
    const claudeCopy = join(homedir(), ".claude", "commands", "agentbrew.md");
    mkdirSync(join(homedir(), ".claude", "commands"), { recursive: true });
    await syncCommands({ quiet: true });
    expect(readFileSync(claudeCopy, "utf-8")).toContain("Run `agentbrew` with no arguments");

    mkdirSync(userDir(), { recursive: true });
    writeFileSync(join(userDir(), "agentbrew.md"), "# my own agentbrew command\n");
    await syncCommands({ quiet: true });

    expect(readFileSync(claudeCopy, "utf-8")).toBe("# my own agentbrew command\n");
  });

  it("amp and firebender get the source text without a renderer", async () => {
    const amp = join(homedir(), ".config", "amp", "commands");
    const firebender = join(homedir(), ".firebender", "commands");
    mkdirSync(amp, { recursive: true });
    mkdirSync(firebender, { recursive: true });

    await syncCommands({ quiet: true });

    expect(readdirSync(amp)).toContain("agentbrew.md");
    expect(readdirSync(firebender)).toContain("agentbrew.mdc");
    rmSync(join(homedir(), ".config", "amp"), { recursive: true, force: true });
    rmSync(join(homedir(), ".firebender"), { recursive: true, force: true });
  });

  it("deploys user Claude commands when built-ins are disabled", async () => {
    expect(setSetting("builtinCommands", "off").ok).toBe(true);
    invalidateState();
    mkdirSync(join(homedir(), ".claude", "commands"), { recursive: true });
    mkdirSync(userDir(), { recursive: true });
    writeFileSync(join(userDir(), "mine.md"), "# mine\n");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      lines.push(parts.join(" "));
    });

    await syncCommands({ quiet: false, verbose: true });
    vi.restoreAllMocks();

    const out = lines.join("\n");
    expect(readFileSync(join(homedir(), ".claude/commands/mine.md"), "utf-8")).toBe("# mine\n");
    expect(out).not.toContain("claude-code — skipped");
  });

  it("turning built-ins off cleans the deployed copies even on a sync that does not prune", async () => {
    mkdirSync(join(homedir(), ".config", "opencode", "commands"), { recursive: true });
    await syncCommands({ quiet: true });
    expect(existsSync(opencodeCopy())).toBe(true);

    expect(setSetting("builtinCommands", "off").ok).toBe(true);
    invalidateState();
    await syncCommands({ quiet: true });

    expect(existsSync(opencodeCopy())).toBe(false);
  });

  it("turning built-ins off keeps a copy the user edited, and --no-prune keeps every copy", async () => {
    const claudeCopy = join(homedir(), ".claude", "commands", "agentbrew.md");
    mkdirSync(join(homedir(), ".claude", "commands"), { recursive: true });
    mkdirSync(join(homedir(), ".config", "opencode", "commands"), { recursive: true });
    await syncCommands({ quiet: true });
    writeFileSync(claudeCopy, `${readFileSync(claudeCopy, "utf-8")}\nmy note\n`);
    expect(setSetting("builtinCommands", "off").ok).toBe(true);
    invalidateState();

    await syncCommands({ quiet: true, prune: false });
    expect(existsSync(opencodeCopy())).toBe(true);

    await syncCommands({ quiet: true });
    expect(readFileSync(claudeCopy, "utf-8")).toContain("my note");
    expect(existsSync(opencodeCopy())).toBe(false);
  });

  it("lists every committed agentbrew.md text, so a copy of any of them is recognized", () => {
    // 0dda32d's text: its refresh still copied an Agentfile's agentbrew.md into the user's folder.
    expect(SHIPPED_BUILTIN_COPY_HASHES.has("3e7513294fb559270fef357ff159b40acc59eb89549aeffeff85a3626a46bcee")).toBe(
      true,
    );
  });

  it("ships in the npm package: the build copies commands/ into dist/, which package.json publishes", () => {
    expect(readFileSync(join(repoRoot, "tsup.config.ts"), "utf-8")).toContain(
      'cpSync("commands", join(outDir, "commands"), { recursive: true })',
    );
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8")) as { files: string[] };
    expect(pkg.files).toContain("dist");
  });
});

describe("/work lives in careerbrew (#610)", () => {
  it("ships no /work command and no `agentbrew work` CLI, so careerbrew's /work is the only one", () => {
    expect(existsSync(join(repoRoot, "commands", "work.md"))).toBe(false);
    expect(existsSync(join(repoRoot, "src", "work.ts"))).toBe(false);
    expect(readFileSync(join(repoRoot, "src", "cli.ts"), "utf-8")).not.toContain('.command("work")');
  });
});
