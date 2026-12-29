import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
  statSync: (path: string) => (mockExistsSync(path) ? { isFile: () => true } : undefined),
  lstatSync: (path: string) => (mockExistsSync(path) ? { isFile: () => true } : undefined),
  mkdirSync: vi.fn(),
  readdirSync: vi.fn(),
  readFileSync: vi.fn(),
  unlinkSync: vi.fn(),
}));

// Every file read is faked here, so the plugin lock is faked too.
vi.mock("../lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lock.js")>()),
  readLock: () => ({ locked: [] }),
}));

vi.mock("../core/codex-config-lock.js", () => ({
  withConfigLock: vi.fn((_path: string, update: () => unknown) => update()),
}));

vi.mock("write-file-atomic", () => ({
  sync: vi.fn(),
}));

vi.mock("../state.js", () => ({
  loadState: vi.fn(() => ({})),
  saveState: vi.fn(),
}));

vi.mock("../manifest.js", async () => {
  const fs = await import("node:fs");
  const contentHash = vi.fn((_content: string) => "mock-hash");
  return {
    loadManifest: vi.fn(() => ({ hashes: {} })),
    saveManifest: vi.fn(),
    writeIfChanged: vi.fn(() => true),
    removeFromManifest: vi.fn(),
    contentHash,
    // Same rule as src/manifest.ts, but on the mocked fs and contentHash.
    isUserModified: (filePath: string, manifest: { hashes: Record<string, string> }) => {
      if (!fs.existsSync(filePath)) return false;
      const lastDeployedHash = manifest.hashes[filePath];
      if (!lastDeployedHash) return true;
      try {
        return contentHash(String(fs.readFileSync(filePath, "utf-8"))) !== lastDeployedHash;
      } catch {
        return false;
      }
    },
  };
});

// Built-in commands (/agentbrew) have their own test (builtin-commands.test.ts); here only user and Agentfile sources.
vi.mock("./builtin-commands.js", () => ({
  builtinCommandsDir: () => undefined,
  builtinCommandNames: vi.fn(() => []),
  isAgentbrewCopy: () => true,
  SHIPPED_BUILTIN_COPY_HASHES: new Set(),
}));

// No renderer subprocess against the partially mocked node:fs.

import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sync as writeFileSync } from "write-file-atomic";
import { withConfigLock } from "../core/codex-config-lock.js";
import { resolveTransform } from "../core/transforms.js";
import { loadManifest, saveManifest, writeIfChanged } from "../manifest.js";
import { loadState, saveState } from "../state.js";
import { builtinCommandNames } from "./builtin-commands.js";
import {
  addCommand,
  computeCommandsDiff,
  getCommandTargets,
  initCommands,
  listCommands,
  remapFilename,
  syncCommands,
} from "./command-sync.js";

const mockExistsSync = vi.mocked(existsSync);
const mockMkdirSync = vi.mocked(mkdirSync);
const mockReaddirSync = vi.mocked(readdirSync);
const mockReadFileSync = vi.mocked(readFileSync);
const mockWriteFileSync = vi.mocked(writeFileSync);
const mockUnlinkSync = vi.mocked(unlinkSync);
const mockWriteIfChanged = vi.mocked(writeIfChanged);
const mockLoadState = vi.mocked(loadState);

afterEach(() => {
  process.exitCode = undefined;
});

beforeEach(() => {
  vi.clearAllMocks();
  mockLoadState.mockReturnValue({ agents: [], catalogVersion: "test" });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

// `stripFrontmatter` has its tests in `src/core/transforms.test.ts`.

describe("syncCommands", () => {
  it("#3202 continues after a shipped command copy cannot be removed", async () => {
    vi.mocked(builtinCommandNames).mockReturnValueOnce(["old"]);
    mockExistsSync.mockImplementation((path) => !String(path).endsWith("healthy.md"));
    mockReaddirSync.mockReturnValue(["healthy.md"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockReturnValue("Healthy");
    mockUnlinkSync.mockImplementationOnce(() => {
      throw new Error("EACCES");
    });
    await syncCommands();
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/old.md.*write access/));
    expect(mockWriteIfChanged.mock.calls.some(([path]) => path.endsWith("healthy.md"))).toBe(true);
  });

  it("warns when commands directory does not exist", async () => {
    mockExistsSync.mockReturnValue(false);
    await syncCommands();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("No commands directory"));
  });

  it("syncs Agentfile command dirs even when the global commands dir is missing", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      catalogVersion: "test",
      commandSourceDirs: [{ label: "project", path: "/tmp/project/commands", origin: "agentfile" }],
    });
    mockExistsSync.mockImplementation((path) => {
      const stringPath = String(path);
      if (stringPath.endsWith(".md")) return false;
      return stringPath === "/tmp/project/commands" || !stringPath.includes("agentbrew/commands");
    });
    mockReaddirSync.mockReturnValue(["project.md"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockImplementation((path) => {
      const stringPath = String(path);
      if (stringPath === "/tmp/project/commands/project.md") {
        return "# Project command";
      }
      return "old content";
    });

    await syncCommands();

    expect(mockWriteIfChanged).toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining("No commands directory"));
  });

  it("lets later command sources override earlier duplicates and warns about the collision", async () => {
    const manifestHashes: Record<string, string> = {};
    vi.mocked(loadManifest).mockImplementation(() => ({ hashes: manifestHashes }));
    mockLoadState.mockReturnValue({
      agents: [],
      catalogVersion: "test",
      commandSourceDirs: [{ label: "project", path: "/tmp/project/commands", origin: "agentfile" }],
    });
    mockExistsSync.mockImplementation((path) => {
      const stringPath = String(path);
      if (stringPath.endsWith("shared.md") && !stringPath.includes("agentbrew/commands")) {
        manifestHashes[stringPath] = "mock-hash";
      }
      return true;
    });
    mockReaddirSync.mockImplementation((path) => {
      const stringPath = String(path);
      if (stringPath === `${homedir()}/.config/agentbrew/commands`) {
        return ["shared.md"] as unknown as ReturnType<typeof readdirSync>;
      }
      if (stringPath === "/tmp/project/commands") {
        return ["shared.md"] as unknown as ReturnType<typeof readdirSync>;
      }
      return ["shared.md"] as unknown as ReturnType<typeof readdirSync>;
    });
    mockReadFileSync.mockImplementation((path) => {
      const stringPath = String(path);
      if (stringPath === `${homedir()}/.config/agentbrew/commands/shared.md`) {
        return "# Global command";
      }
      if (stringPath === "/tmp/project/commands/shared.md") {
        return "# Project command";
      }
      return "old content";
    });

    await syncCommands({ verbose: true });

    expect(mockWriteIfChanged).toHaveBeenCalledWith(
      expect.stringContaining("shared.md"),
      expect.stringContaining("# Project command"),
      expect.anything(),
    );
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Duplicate command source for shared.md"));
  });

  it("writes merged overrides into the canonical ~/.config/agentbrew/commands dir", async () => {
    // The canonical copy is one agentbrew wrote (tracked, unmodified), so the merge may update it.
    const manifestHashes: Record<string, string> = {
      [join(homedir(), ".config", "agentbrew", "commands", "shared.md")]: "mock-hash",
    };
    vi.mocked(loadManifest).mockImplementation(() => ({ hashes: manifestHashes }));
    mockLoadState.mockReturnValue({
      agents: [],
      catalogVersion: "test",
      commandSourceDirs: [{ label: "project", path: "/tmp/project/commands", origin: "agentfile" }],
    });
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockImplementation((path) => {
      const stringPath = String(path);
      if (stringPath.includes("commands")) {
        return ["shared.md"] as unknown as ReturnType<typeof readdirSync>;
      }
      return [] as unknown as ReturnType<typeof readdirSync>;
    });
    mockReadFileSync.mockImplementation((path) => {
      const stringPath = String(path);
      if (stringPath.endsWith(".config/agentbrew/commands/shared.md")) {
        return "# Global command";
      }
      if (stringPath === "/tmp/project/commands/shared.md") {
        return "# Project command";
      }
      return "old content";
    });

    await syncCommands();

    expect(mockWriteIfChanged).toHaveBeenCalledWith(
      expect.stringContaining(".config/agentbrew/commands/shared.md"),
      "# Project command",
      expect.anything(),
    );
  });

  it("never overwrites a command the user created in ~/.config/agentbrew/commands", async () => {
    vi.mocked(loadManifest).mockImplementation(() => ({ hashes: {} }));
    mockLoadState.mockReturnValue({
      agents: [],
      catalogVersion: "test",
      commandSourceDirs: [{ label: "project", path: "/tmp/project/commands", origin: "agentfile" }],
    });
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockImplementation(
      (path) => (String(path).includes("commands") ? ["shared.md"] : []) as unknown as ReturnType<typeof readdirSync>,
    );
    mockReadFileSync.mockImplementation((path) =>
      String(path) === "/tmp/project/commands/shared.md" ? "# Project command" : "# Global command",
    );

    await syncCommands();

    expect(mockWriteIfChanged).not.toHaveBeenCalledWith(
      expect.stringContaining(".config/agentbrew/commands/shared.md"),
      expect.anything(),
      expect.anything(),
    );
  });

  it("a clash between two command source dirs: the later one wins, and sync names it", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      catalogVersion: "test",
      commandSourceDirs: [
        { label: "team-a", path: "/tmp/a/commands", origin: "agentfile" },
        { label: "team-b", path: "/tmp/b/commands", origin: "agentfile" },
      ],
    });
    mockExistsSync.mockImplementation((path) => !String(path).includes(".config/agentbrew/commands"));
    mockReaddirSync.mockImplementation(
      (path) => (String(path).startsWith("/tmp/") ? ["review.md"] : []) as unknown as ReturnType<typeof readdirSync>,
    );
    mockReadFileSync.mockImplementation((path) => (String(path).startsWith("/tmp/b/") ? "# From B" : "# From A"));

    await syncCommands();

    expect(mockWriteIfChanged).toHaveBeenCalledWith(
      expect.stringContaining("review.md"),
      "# From B",
      expect.anything(),
    );
    expect(mockWriteIfChanged).not.toHaveBeenCalledWith(expect.anything(), "# From A", expect.anything());
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Name clash: command review from /tmp/b/commands; skipped from /tmp/a/commands"),
    );
  });

  it("warns when an Agentfile dir replaces a command the user wrote in the global folder", async () => {
    vi.mocked(loadManifest).mockImplementation(() => ({ hashes: {} }));
    mockLoadState.mockReturnValue({
      agents: [],
      catalogVersion: "test",
      commandSourceDirs: [{ label: "project", path: "/tmp/project/commands", origin: "agentfile" }],
    });
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockImplementation(
      (path) => (String(path).includes("commands") ? ["mine.md"] : []) as unknown as ReturnType<typeof readdirSync>,
    );
    mockReadFileSync.mockImplementation((path) =>
      String(path).startsWith("/tmp/project/") ? "# Project command" : "# My command",
    );

    await syncCommands();

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        "Name clash: command mine from /tmp/project/commands; skipped from ~/.config/agentbrew/commands",
      ),
    );
  });

  it("does not warn about duplicate command sources on default sync", async () => {
    mockExistsSync.mockReturnValue(true);
    mockLoadState.mockReturnValue({
      commandSourceDirs: [{ label: "project", path: "/tmp/project/commands" }],
    } as never);
    mockReaddirSync.mockImplementation((path) => {
      const stringPath = String(path);
      if (stringPath.includes("commands")) {
        return ["shared.md"] as unknown as ReturnType<typeof readdirSync>;
      }
      return [] as unknown as ReturnType<typeof readdirSync>;
    });
    mockReadFileSync.mockImplementation((path) => {
      const stringPath = String(path);
      if (stringPath.includes("/tmp/project/")) return "# Project command";
      return "# Global command";
    });

    await syncCommands();

    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("Duplicate command source"));
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining("Duplicate command source"));
  });

  it("warns when no .md files found", async () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue([] as unknown as ReturnType<typeof readdirSync>);
    await syncCommands();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("No commands found"));
  });

  it("summarises missing agent dirs instead of one 'skipped (dir not found)' line per agent", async () => {
    // Commands dir exists, but every target dir and its config folder is
    // missing. Non-verbose mode collapses to one line that names the exact
    // mkdir command. Verbose mode still shows per-agent detail.
    mockExistsSync.mockImplementation((p) => {
      return String(p).includes("agentbrew/commands");
    });
    mockReaddirSync.mockReturnValue(["hello.md"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockReturnValue("# Hello");

    await syncCommands();
    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");

    // Non-verbose: no per-agent "skipped (dir not found)" lines
    expect(calls).not.toMatch(/- \w.*— skipped \(dir not found\)/);
    // Non-verbose: one summary line that names the exact fix command
    expect(calls).toMatch(/agents? ha(s|ve) no config folder/);
    expect(calls).toMatch(/run: mkdir -p .*~\/\.[\w./-]+\/commands.* && agentbrew sync/);
  });

  it("skips excluded Gemini before creating its commands directory", async () => {
    const root = `${homedir()}/.gemini`;
    mockLoadState.mockReturnValue({
      agents: [{ name: "gemini-cli", detected: false, skillsDir: `${root}/skills` }],
      catalogVersion: "test",
    });
    mockExistsSync.mockImplementation((p) => String(p).includes("agentbrew/commands") || String(p) === root);
    mockReaddirSync.mockReturnValue(["hello.md"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockReturnValue("# Hello");

    await syncCommands();

    expect(mockMkdirSync).not.toHaveBeenCalledWith(`${root}/commands`, { recursive: true });
    expect(mockWriteIfChanged.mock.calls.some(([path]) => String(path).startsWith(root))).toBe(false);
  });

  it("creates a missing commands dir when the agent's config folder exists, then deploys", async () => {
    const opencodeRoot = `${homedir()}/.config/opencode`;
    const opencodeCommands = `${opencodeRoot}/commands`;
    const created = new Set<string>();
    mockExistsSync.mockImplementation((p) => {
      const path = String(p);
      return path.includes("agentbrew/commands") || path === opencodeRoot || created.has(path);
    });
    mockMkdirSync.mockImplementation(((p: string) => {
      created.add(String(p));
      return undefined;
    }) as unknown as typeof mkdirSync);
    mockReaddirSync.mockImplementation(((p: string) =>
      String(p).includes("agentbrew/commands") ? ["hello.md"] : []) as unknown as typeof readdirSync);
    mockReadFileSync.mockReturnValue("# Hello");

    await syncCommands();

    expect(mockMkdirSync).toHaveBeenCalledWith(opencodeCommands, { recursive: true });
    const written = mockWriteIfChanged.mock.calls.map((c) => String(c[0]));
    expect(written.some((path) => path.startsWith(`${opencodeCommands}/`))).toBe(true);
  });

  it("does not create a commands dir on a dry run", async () => {
    const opencodeRoot = `${homedir()}/.config/opencode`;
    mockExistsSync.mockImplementation((p) => {
      const path = String(p);
      return path.includes("agentbrew/commands") || path === opencodeRoot;
    });
    mockReaddirSync.mockImplementation(((p: string) =>
      String(p).includes("agentbrew/commands") ? ["hello.md"] : []) as unknown as typeof readdirSync);
    mockReadFileSync.mockReturnValue("# Hello");

    await syncCommands({ dryRun: true });

    expect(mockMkdirSync).not.toHaveBeenCalledWith(`${opencodeRoot}/commands`, expect.anything());
  });

  it("shows per-agent skip detail in verbose mode", async () => {
    mockExistsSync.mockImplementation((p) => {
      return String(p).includes("agentbrew/commands");
    });
    mockReaddirSync.mockReturnValue(["hello.md"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockReturnValue("# Hello");

    await syncCommands({ verbose: true });
    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
    expect(calls).toMatch(/skipped \(dir not found\)/);
  });

  it("writes transformed commands to target dirs", async () => {
    // Pre-populate manifest so isUserModified recognizes target files as agentbrew-deployed
    const manifestHashes: Record<string, string> = {};
    vi.mocked(loadManifest).mockImplementation(() => ({ hashes: manifestHashes }));
    mockExistsSync.mockImplementation((p) => {
      const path = String(p);
      // Target files "exist" and are tracked in manifest (agentbrew-deployed)
      if (path.endsWith("test.md") && !path.includes("agentbrew/commands")) {
        manifestHashes[path] = "mock-hash";
      }
      return true;
    });
    mockReaddirSync.mockReturnValue(["test.md"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockImplementation((p) => {
      const path = String(p);
      if (path.includes("agentbrew/commands")) {
        return "---\ndescription: Test\n---\n\n# Test\n<!-- turbo -->\n";
      }
      // Existing file at target — return different content to trigger write
      return "old content";
    });

    await syncCommands();
    expect(mockWriteIfChanged).toHaveBeenCalled();
  });

  it("delegates skip logic to writeIfChanged", async () => {
    const content = "# No frontmatter command\n";
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue(["test.md"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockReturnValue(content);
    mockWriteIfChanged.mockReturnValue(false);

    await syncCommands({ verbose: true });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("up to date"));
  });

  describe("stale command source", () => {
    it("drops a command source whose folder is gone and removes the commands it deployed", async () => {
      const trackedPath = `${homedir()}/.config/opencode/commands/gone.md`;
      vi.mocked(loadManifest).mockReturnValue({ hashes: { [trackedPath]: "mock-hash" } });
      const live = { label: "live", path: "/tmp/live/commands", origin: "agentfile" as const };
      mockLoadState.mockReturnValue({
        agents: [{ name: "opencode", detected: true, skillsDir: "x" } as never],
        catalogVersion: "test",
        commandSourceDirs: [{ label: "gone", path: "/tmp/gone/commands", origin: "agentfile" }, live],
      });
      mockExistsSync.mockImplementation((p) => !String(p).startsWith("/tmp/gone"));
      mockReaddirSync.mockImplementation((p) => {
        const path = String(p);
        if (path.includes("agentbrew/commands") || path === "/tmp/live/commands") {
          return ["live.md"] as unknown as ReturnType<typeof readdirSync>;
        }
        return ["live.md", "gone.md", "user-a.md"] as unknown as ReturnType<typeof readdirSync>;
      });
      mockReadFileSync.mockReturnValue("# live");

      await syncCommands({ prune: true });

      expect(vi.mocked(saveState)).toHaveBeenCalledWith(expect.objectContaining({ commandSourceDirs: [live] }));
      const unlinkPaths = mockUnlinkSync.mock.calls.map((c) => String(c[0]));
      expect(unlinkPaths).toContain(trackedPath);
      expect(unlinkPaths.every((p) => !p.endsWith("user-a.md"))).toBe(true);
      const warned = (console.error as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
      expect(warned).toContain("/tmp/gone/commands");
    });

    it("keeps every source and prunes nothing when all source folders exist", async () => {
      mockLoadState.mockReturnValue({
        agents: [],
        catalogVersion: "test",
        commandSourceDirs: [{ label: "live", path: "/tmp/live/commands", origin: "agentfile" }],
      });
      mockExistsSync.mockReturnValue(true);
      mockReaddirSync.mockReturnValue(["live.md"] as unknown as ReturnType<typeof readdirSync>);
      mockReadFileSync.mockReturnValue("# live");
      await syncCommands();
      expect(vi.mocked(saveState)).not.toHaveBeenCalled();
    });

    it("a dry run neither drops the source nor prunes", async () => {
      mockLoadState.mockReturnValue({
        agents: [],
        catalogVersion: "test",
        commandSourceDirs: [{ label: "gone", path: "/tmp/gone/commands", origin: "agentfile" }],
      });
      mockExistsSync.mockImplementation((p) => !String(p).startsWith("/tmp/gone"));
      mockReaddirSync.mockReturnValue(["live.md"] as unknown as ReturnType<typeof readdirSync>);
      mockReadFileSync.mockReturnValue("# live");
      await syncCommands({ dryRun: true });
      expect(vi.mocked(saveState)).not.toHaveBeenCalled();
      expect(mockUnlinkSync).not.toHaveBeenCalled();
    });
  });

  // command-sync-prune-count-honest (TASKS.md scout, P2): the per-agent
  // and total summary `N pruned` counts must reflect ACTUAL deletions,
  // not the diff's "would-prune" count which includes user-created
  // files agentbrew never tracked. Before this fix, a real laptop with many
  // user-created commands in ~/.claude/commands/ printed inflated `N pruned`
  // every sync while deleting nothing.
  describe("prune count reflects actual deletions only (command-sync-prune-count-honest)", () => {
    it("reports 0 pruned when only user-created files (not in manifest) are unmatched in target", async () => {
      // Manifest is empty — every existing target file is "user-created".
      vi.mocked(loadManifest).mockReturnValue({ hashes: {} });
      mockLoadState.mockReturnValue({
        agents: [{ name: "claude-code", detected: true, skillsDir: "x", commandsDir: "/u/.claude/commands" } as never],
        catalogVersion: "test",
      });
      mockExistsSync.mockReturnValue(true);
      mockReaddirSync.mockImplementation((p) => {
        const path = String(p);
        if (path.includes("agentbrew/commands")) {
          // Source dir has just one command.
          return ["live.md"] as unknown as ReturnType<typeof readdirSync>;
        }
        // Target has the source command plus several unmatched user-created files.
        return [
          "live.md",
          "user-1.md",
          "user-2.md",
          "user-3.md",
          "user-4.md",
          "user-5.md",
          "user-6.md",
          "user-7.md",
        ] as unknown as ReturnType<typeof readdirSync>;
      });
      mockReadFileSync.mockReturnValue("# live");

      await syncCommands({ prune: true });

      // Critical: NO unlink call because every "would-prune" target is
      // user-created (not in manifest).
      expect(mockUnlinkSync).not.toHaveBeenCalled();
      // Per-agent line must NOT report a phantom `7 pruned`.
      const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
      expect(calls).not.toMatch(/\b\d+ pruned\b/);
    });

    it("reports the actual count when manifest-tracked files are pruned", async () => {
      // opencode's commandsDir from agents.yaml is `~/.config/opencode/commands`.
      const trackedPath = `${homedir()}/.config/opencode/commands/old.md`;
      vi.mocked(loadManifest).mockReturnValue({ hashes: { [trackedPath]: "mock-hash" } });
      mockLoadState.mockReturnValue({
        agents: [{ name: "opencode", detected: true, skillsDir: "x" } as never],
        catalogVersion: "test",
      });
      mockExistsSync.mockReturnValue(true);
      mockReaddirSync.mockImplementation((p) => {
        const path = String(p);
        if (path.includes("agentbrew/commands")) {
          // Source has one current command — old.md is stale and not present in source.
          return ["live.md"] as unknown as ReturnType<typeof readdirSync>;
        }
        return ["live.md", "old.md", "user-a.md"] as unknown as ReturnType<typeof readdirSync>;
      });
      mockReadFileSync.mockReturnValue("# live");

      await syncCommands({ prune: true });

      // Tracked file is actually removed — at least one unlink for old.md.
      // (Other agents' targets won't match the manifest, so total unlinks
      // is exactly 1 regardless of how many agent targets are detected.)
      const unlinkPaths = mockUnlinkSync.mock.calls.map((c) => String(c[0]));
      expect(unlinkPaths).toContain(trackedPath);
      // user-a.md was NOT in the manifest — must NOT be unlinked.
      expect(unlinkPaths.every((p) => !p.endsWith("user-a.md"))).toBe(true);
      // Summary reports the truthful count.
      const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
      expect(calls).toMatch(/\b1 pruned\b/);
    });

    it("dry-run reports the would-prune count from the diff (no actual deletions)", async () => {
      vi.mocked(loadManifest).mockReturnValue({ hashes: {} });
      mockLoadState.mockReturnValue({
        agents: [{ name: "claude-code", detected: true, skillsDir: "x", commandsDir: "/u/.claude/commands" } as never],
        catalogVersion: "test",
      });
      mockExistsSync.mockReturnValue(true);
      mockReaddirSync.mockImplementation((p) => {
        const path = String(p);
        if (path.includes("agentbrew/commands")) {
          return ["live.md"] as unknown as ReturnType<typeof readdirSync>;
        }
        return ["live.md", "old.md", "another.md"] as unknown as ReturnType<typeof readdirSync>;
      });
      mockReadFileSync.mockReturnValue("# live");

      await syncCommands({ dryRun: true, prune: true });

      // Dry-run never deletes.
      expect(mockUnlinkSync).not.toHaveBeenCalled();
      // Dry-run summary reports the WOULD-prune count so the user
      // can preview what real sync would do (even if those files are
      // user-created — the diff doesn't know that yet).
      const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
      expect(calls).toMatch(/\b2 pruned\b/);
    });
  });
});

describe("initCommands", () => {
  it("warns when directory already has commands", async () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue(["hello.md", "other.txt"] as unknown as ReturnType<typeof readdirSync>);
    await initCommands();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("already exists"));
  });

  it("creates commands directory and starter file", async () => {
    mockExistsSync.mockReturnValue(false);
    await initCommands();
    expect(mockMkdirSync).toHaveBeenCalled();
    expect(mockWriteFileSync).toHaveBeenCalledWith(
      expect.stringContaining("hello.md"),
      expect.stringContaining("Example command"),
      "utf-8",
    );
  });

  it("creates starter when dir exists but is empty", async () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue([] as unknown as ReturnType<typeof readdirSync>);
    await initCommands();
    expect(mockWriteFileSync).toHaveBeenCalled();
  });
});

describe("listCommands", () => {
  it("warns when commands directory does not exist", async () => {
    mockExistsSync.mockReturnValue(false);
    await listCommands();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("No commands directory"));
  });

  it("lists commands with descriptions", async () => {
    // First call: commands dir exists. Subsequent: target dirs may/may not exist.
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue(["hello.md", "deploy.md"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockImplementation((p) => {
      if (String(p).includes("hello")) {
        return "---\ndescription: Say hello\n---\n# Hello\n";
      }
      return "# Deploy\nNo frontmatter here.\n";
    });

    await listCommands();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Commands (2)"));
  });

  it("lists Agentfile command source dirs alongside global commands", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      catalogVersion: "test",
      commandSourceDirs: [{ label: "dotfiles", path: "/tmp/dotfiles/commands", origin: "agentfile" }],
    });
    mockExistsSync.mockImplementation((p) => {
      const path = String(p);
      return path === `${homedir()}/.config/agentbrew/commands` || path === "/tmp/dotfiles/commands";
    });
    mockReaddirSync.mockImplementation((p) => {
      const path = String(p);
      if (path === `${homedir()}/.config/agentbrew/commands`) {
        return ["ship-it.md"] as unknown as ReturnType<typeof readdirSync>;
      }
      if (path === "/tmp/dotfiles/commands") {
        return ["research-url.md"] as unknown as ReturnType<typeof readdirSync>;
      }
      return [] as unknown as ReturnType<typeof readdirSync>;
    });
    mockReadFileSync.mockImplementation((p) => {
      const path = String(p);
      if (path.endsWith("research-url.md")) {
        return "---\ndescription: Research URL\n---\n# Research URL\n";
      }
      return "---\ndescription: Ship current work\n---\n# Ship It\n";
    });

    await listCommands();

    const output = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    expect(output).toContain("Commands (2)");
    expect(output).toContain("ship-it");
    expect(output).toContain("research-url");
    expect(output).toContain("Research URL");
  });

  it("skips unreadable command files and warns", async () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue(["hello.md", "broken.md"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockImplementation((p) => {
      if (String(p).includes("broken")) throw new Error("EACCES");
      return "---\ndescription: Say hello\n---\n# Hello\n";
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await listCommands();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("broken.md"));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("hello"));
  });

  it("omits excluded agents from deployment status even with existing directories", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "gemini-cli", detected: false, skillsDir: "gemini/skills" }],
      catalogVersion: "test",
    });
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue([] as unknown as ReturnType<typeof readdirSync>);
    await listCommands();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("claude-code"));
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("gemini-cli"));
  });

  it("shows deployment status for targets", async () => {
    mockExistsSync.mockImplementation((p) => {
      const path = String(p);
      // Commands dir and claude dir exist, others don't
      return path.includes("agentbrew/commands") || path.includes(".claude/commands");
    });
    mockReaddirSync.mockReturnValue([] as unknown as ReturnType<typeof readdirSync>);

    await listCommands();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Deployed to:"));
  });
});

describe("addCommand", () => {
  it("warns when source file not found", async () => {
    mockExistsSync.mockReturnValue(false);
    await addCommand("/path/to/missing.md");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("File not found"));
    expect(process.exitCode).toBe(1);
  });

  it("keeps an existing command with other content (#3212)", async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((path) => (String(path).startsWith("/path/to/") ? "new\n" : "handwritten\n"));
    mockWriteFileSync.mockClear();
    vi.mocked(console.log).mockClear();

    await addCommand("/path/to/review.md");

    expect(mockWriteFileSync).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("Command added"));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("review.md already exists. Kept your command"));
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
  });

  it("keeps the command that a second add wrote first", async () => {
    let otherAddRan = false;
    mockExistsSync.mockImplementation((path) => String(path).startsWith("/path/to/") || otherAddRan);
    mockReadFileSync.mockImplementation((path) => (String(path).startsWith("/path/to/") ? "mine\n" : "theirs\n"));
    mockWriteFileSync.mockClear();
    // The other add finishes while this one waits for the lock.
    vi.mocked(withConfigLock).mockImplementationOnce((_path, update) => {
      otherAddRan = true;
      return update();
    });

    await addCommand("/path/to/review.md");

    expect(mockWriteFileSync).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("review.md already exists. Kept your command"));
    process.exitCode = undefined;
  });

  it("copies file to commands directory", async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("---\ndescription: My command\n---\n# Test\n");

    await addCommand("/path/to/my-command.md");
    expect(mockMkdirSync).toHaveBeenCalled();
    expect(mockWriteFileSync).toHaveBeenCalledWith(
      expect.stringContaining("my-command.md"),
      expect.stringContaining("My command"),
      "utf-8",
    );
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Command added"));
  });
});

// ── Pure function tests (no mocking needed) ─────────────────────────────────

const identityTransform = (content: string) => content;
const uppercaseTransform = (content: string) => content.toUpperCase();

describe("computeCommandsDiff", () => {
  it("returns skipped for targets that do not exist", () => {
    const diffs = computeCommandsDiff(
      [{ filename: "hello.md", content: "# Hello" }],
      [{ agentName: "agent-a", exists: false, transform: identityTransform, fileExt: ".md", existingFiles: new Map() }],
    );
    expect(diffs).toHaveLength(1);
    expect(diffs[0].skipped).toBe(true);
    expect(diffs[0].actions).toHaveLength(0);
  });

  it("writes files that do not exist in the target", () => {
    const diffs = computeCommandsDiff(
      [{ filename: "hello.md", content: "# Hello" }],
      [{ agentName: "agent-a", exists: true, transform: identityTransform, fileExt: ".md", existingFiles: new Map() }],
    );
    expect(diffs[0].skipped).toBe(false);
    expect(diffs[0].synced).toBe(1);
    expect(diffs[0].actions[0]).toEqual({ filename: "hello.md", type: "write", content: "# Hello" });
  });

  it("skips files that are already up to date", () => {
    const diffs = computeCommandsDiff(
      [{ filename: "hello.md", content: "# Hello" }],
      [
        {
          agentName: "agent-a",
          exists: true,
          transform: identityTransform,
          fileExt: ".md",
          existingFiles: new Map([["hello.md", "# Hello"]]),
        },
      ],
    );
    expect(diffs[0].synced).toBe(0);
    expect(diffs[0].actions).toHaveLength(0);
  });

  it("writes files that differ from existing", () => {
    const diffs = computeCommandsDiff(
      [{ filename: "hello.md", content: "# Hello v2" }],
      [
        {
          agentName: "agent-a",
          exists: true,
          transform: identityTransform,
          fileExt: ".md",
          existingFiles: new Map([["hello.md", "# Hello v1"]]),
        },
      ],
    );
    expect(diffs[0].synced).toBe(1);
    expect(diffs[0].actions[0].content).toBe("# Hello v2");
  });

  it("applies transform before comparison", () => {
    const diffs = computeCommandsDiff(
      [{ filename: "hello.md", content: "lower" }],
      [
        {
          agentName: "agent-a",
          exists: true,
          transform: uppercaseTransform,
          fileExt: ".md",
          existingFiles: new Map([["hello.md", "LOWER"]]),
        },
      ],
    );
    // "lower" transformed to "LOWER" matches existing → up to date
    expect(diffs[0].synced).toBe(0);
  });

  it("prunes extra files in target when prune enabled", () => {
    const diffs = computeCommandsDiff(
      [{ filename: "keep.md", content: "keep" }],
      [
        {
          agentName: "agent-a",
          exists: true,
          transform: identityTransform,
          fileExt: ".md",
          existingFiles: new Map([
            ["keep.md", "keep"],
            ["stale.md", "old"],
          ]),
        },
      ],
      { prune: true },
    );
    expect(diffs[0].pruned).toBe(1);
    const pruneAction = diffs[0].actions.find((a) => a.type === "prune");
    expect(pruneAction?.filename).toBe("stale.md");
  });

  it("does not prune when prune disabled", () => {
    const diffs = computeCommandsDiff(
      [{ filename: "keep.md", content: "keep" }],
      [
        {
          agentName: "agent-a",
          exists: true,
          transform: identityTransform,
          fileExt: ".md",
          existingFiles: new Map([
            ["keep.md", "keep"],
            ["stale.md", "old"],
          ]),
        },
      ],
    );
    expect(diffs[0].pruned).toBe(0);
  });

  it("handles multiple targets independently", () => {
    const diffs = computeCommandsDiff(
      [{ filename: "cmd.md", content: "content" }],
      [
        { agentName: "a", exists: true, transform: identityTransform, fileExt: ".md", existingFiles: new Map() },
        { agentName: "b", exists: false, transform: identityTransform, fileExt: ".md", existingFiles: new Map() },
        {
          agentName: "c",
          exists: true,
          transform: identityTransform,
          fileExt: ".md",
          existingFiles: new Map([["cmd.md", "content"]]),
        },
      ],
    );
    expect(diffs[0].synced).toBe(1); // new file
    expect(diffs[1].skipped).toBe(true); // dir not found
    expect(diffs[2].synced).toBe(0); // up to date
  });

  it("remaps .md to target file extension", () => {
    const tomlTransform = (content: string) => `prompt = """${content}"""`;
    const diffs = computeCommandsDiff(
      [{ filename: "hello.md", content: "# Hello" }],
      [
        {
          agentName: "gemini",
          exists: true,
          transform: tomlTransform,
          fileExt: ".toml",
          existingFiles: new Map(),
        },
      ],
    );
    expect(diffs[0].synced).toBe(1);
    expect(diffs[0].actions[0].filename).toBe("hello.toml");
    expect(diffs[0].actions[0].content).toContain("prompt");
  });

  it("compares against existing .toml files when fileExt is .toml", () => {
    const tomlTransform = (content: string) => `converted: ${content}`;
    const diffs = computeCommandsDiff(
      [{ filename: "cmd.md", content: "text" }],
      [
        {
          agentName: "gemini",
          exists: true,
          transform: tomlTransform,
          fileExt: ".toml",
          existingFiles: new Map([["cmd.toml", "converted: text"]]),
        },
      ],
    );
    // Transformed content matches existing .toml → up to date
    expect(diffs[0].synced).toBe(0);
  });

  it("prunes stale .toml files when target uses .toml extension", () => {
    const diffs = computeCommandsDiff(
      [{ filename: "keep.md", content: "keep" }],
      [
        {
          agentName: "gemini",
          exists: true,
          transform: identityTransform,
          fileExt: ".toml",
          existingFiles: new Map([
            ["keep.toml", "keep"],
            ["stale.toml", "old"],
          ]),
        },
      ],
      { prune: true },
    );
    expect(diffs[0].pruned).toBe(1);
    const pruneAction = diffs[0].actions.find((a) => a.type === "prune");
    expect(pruneAction?.filename).toBe("stale.toml");
  });
});

describe("computeCommandsDiff — a command one agent cannot convert (#1925)", () => {
  // Claude-style frontmatter that js-yaml rejects: `[a] [b]` is two flow sequences in one value.
  const badSource = { filename: "bad.md", content: "---\nargument-hint: [a] [b]\ndescription: Bad\n---\n# Bad\n" };
  const goodSource = { filename: "good.md", content: "---\ndescription: Good\n---\n# Good\n" };
  const codexTarget = (existingFiles = new Map<string, string>()) => ({
    agentName: "codex",
    exists: true,
    transform: resolveTransform("codex") as (content: string) => string,
    fileExt: ".md",
    existingFiles,
  });
  const claudeTarget = {
    agentName: "claude-code",
    exists: true,
    transform: identityTransform,
    fileExt: ".md",
    existingFiles: new Map<string, string>(),
  };

  it("still produces the diff for the other agent, and names the bad file in the codex error", () => {
    const [codex, claude] = computeCommandsDiff([badSource], [codexTarget(), claudeTarget]);
    expect(claude.actions).toEqual([{ filename: "bad.md", type: "write", content: badSource.content }]);
    expect(claude.errors).toBeUndefined();
    expect(codex.errors).toHaveLength(1);
    expect(codex.errors?.[0]).toContain("codex");
    expect(codex.errors?.[0]).toContain("bad.md");
    expect(codex.errors?.[0]).not.toContain("\n");
  });

  it("still writes the good commands for the same agent", () => {
    const [codex] = computeCommandsDiff([badSource, goodSource], [codexTarget()]);
    expect(codex.actions.map((a) => a.filename)).toEqual(["good.md"]);
    expect(codex.synced).toBe(1);
    expect(codex.errors).toHaveLength(1);
  });

  it("does not prune the older copy of the command that failed to convert", () => {
    const [codex] = computeCommandsDiff([badSource], [codexTarget(new Map([["bad.md", "old copy"]]))], {
      prune: true,
    });
    expect(codex.actions).toEqual([]);
    expect(codex.pruned).toBe(0);
  });
});

describe("syncCommands — a command one agent cannot convert (#1925)", () => {
  it("writes the rest, saves the manifest, then fails naming the file", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      catalogVersion: "test",
      commandSourceDirs: [{ label: "project", path: "/tmp/project/commands", origin: "agentfile" }],
    });
    mockExistsSync.mockImplementation((path) => !String(path).endsWith(".md"));
    mockReaddirSync.mockImplementation(
      (path) =>
        (String(path) === "/tmp/project/commands" ? ["bad.md", "good.md"] : []) as unknown as ReturnType<
          typeof readdirSync
        >,
    );
    mockReadFileSync.mockImplementation((path) => {
      const stringPath = String(path);
      if (stringPath === "/tmp/project/commands/bad.md") return "---\nargument-hint: [a] [b]\n---\n# Bad\n";
      if (stringPath === "/tmp/project/commands/good.md") return "---\ndescription: Good\n---\n# Good\n";
      return "old content";
    });

    await expect(syncCommands()).rejects.toThrow(/bad\.md/);

    expect(mockWriteIfChanged).toHaveBeenCalledWith(
      expect.stringContaining("good.md"),
      expect.any(String),
      expect.anything(),
    );
    expect(saveManifest).toHaveBeenCalled();
  });
});

describe("remapFilename", () => {
  it("returns unchanged for .md extension", () => {
    expect(remapFilename("hello.md", ".md")).toBe("hello.md");
  });

  it("remaps .md to .toml", () => {
    expect(remapFilename("hello.md", ".toml")).toBe("hello.toml");
  });

  it("remaps .md to .yaml", () => {
    expect(remapFilename("next-task.md", ".yaml")).toBe("next-task.yaml");
  });

  it("handles filenames with dots", () => {
    expect(remapFilename("my.command.md", ".toml")).toBe("my.command.toml");
  });
});

// Regression guard for getCommandTargets() filter: agents without a
// `commandsDir` (e.g. `augment`, `copilot`) must be dropped. A flipped filter
// would write commands to every agent (noise) or none (silent breakage).
// See TASKS.md `sync-unsupported-agent-coverage-extended`.
describe("getCommandTargets — unsupported-agent skip coverage", () => {
  it("excludes agents without a commandsDir, keeps the ones that have one", () => {
    const names = getCommandTargets().map((t) => t.agentName);
    expect(names).toContain("claude-code");
    expect(names).not.toContain("augment");
    expect(names).not.toContain("copilot");
  });

  it("every returned target has a non-empty dir, transform, and fileExt", () => {
    for (const target of getCommandTargets()) {
      expect(target.dir).toMatch(/\S/u);
      expect(typeof target.transform).toBe("function");
      expect(target.fileExt).toMatch(/^\./u);
    }
  });
});
