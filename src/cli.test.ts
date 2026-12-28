import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Command, CommanderError } from "commander";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildProgram, HELP_COMMAND_GROUPS, isCliEntrypoint, recordCommandEventAtExit } from "./cli.js";
import { reportFinding } from "./core/events.js";

const run = promisify(execFile);
const CLI_SPAWN_TIMEOUT_MS = 60_000;

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Spawn the real CLI. Kept for one entry-point smoke test only: each spawn
 * transpiles the whole import graph with tsx, which takes 20s+ under load.
 */
async function spawnCli(...args: string[]): Promise<CliResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, AGENTBREW_NO_AUTO_INIT: "1", NO_COLOR: "1", FORCE_COLOR: "0" };
  delete env.BASH_ENV;
  delete env.ENV;
  try {
    const { stdout, stderr } = await run(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      cwd: join(import.meta.dirname, ".."),
      timeout: CLI_SPAWN_TIMEOUT_MS,
      env,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", exitCode: e.code ?? 1 };
  }
}

function captureCommanderOutput(cmd: Command, out: { stdout: string; stderr: string }): void {
  cmd.exitOverride();
  cmd.configureOutput({
    writeOut: (text) => {
      out.stdout += text;
    },
    writeErr: (text) => {
      out.stderr += text;
    },
  });
  for (const sub of cmd.commands) captureCommanderOutput(sub, out);
}

/** Run the CLI in this process through `buildProgram()`, capturing its output and exit code. */
async function cli(...args: string[]): Promise<CliResult> {
  const out = { stdout: "", stderr: "" };
  const program = buildProgram();
  captureCommanderOutput(program, out);
  const log = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    out.stdout += `${parts.join(" ")}\n`;
  });
  const error = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
    out.stderr += `${parts.join(" ")}\n`;
  });
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  let exitCode = 0;
  try {
    await program.parseAsync(["node", "agentbrew", ...args]);
    exitCode = Number(process.exitCode ?? 0);
  } catch (err: unknown) {
    if (!(err instanceof CommanderError)) throw err;
    exitCode = err.exitCode;
  } finally {
    log.mockRestore();
    error.mockRestore();
    process.exitCode = previousExitCode;
  }
  return { ...out, exitCode };
}

const { version } = JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf-8")) as {
  version: string;
};

describe("cli entry point", () => {
  const previousNoAutoInit = process.env.AGENTBREW_NO_AUTO_INIT;
  beforeAll(() => {
    process.env.AGENTBREW_NO_AUTO_INIT = "1";
  });
  afterAll(() => {
    if (previousNoAutoInit === undefined) delete process.env.AGENTBREW_NO_AUTO_INIT;
    else process.env.AGENTBREW_NO_AUTO_INIT = previousNoAutoInit;
  });

  it("sync --dry-run prints its preview without --verbose (#3112)", async () => {
    const dir = join(homedir(), ".config", "agentbrew");
    mkdirSync(dir, { recursive: true });
    const statePath = join(dir, "state.yaml");
    writeFileSync(statePath, "agents: []\nsources: []\nmcpServers: []\ncatalogVersion: 0.1.0\n");
    try {
      const { stdout } = await cli("sync", "--dry-run", "--only", "mcp");
      expect(stdout).toContain("Would apply: 0 added, 0 updated");
    } finally {
      rmSync(statePath, { force: true });
    }
  });

  it("the spawned CLI prints the package version", { timeout: CLI_SPAWN_TIMEOUT_MS + 5_000 }, async () => {
    const { stdout, exitCode } = await spawnCli("--version");
    expect(stdout.trim()).toBe(version);
    expect(exitCode).toBe(0);
  });

  // ── Version ────────────────────────────────────────────────────────────

  it("--version prints the package version", async () => {
    const { stdout, exitCode } = await cli("--version");
    expect(stdout.trim()).toBe(version);
    expect(exitCode).toBe(0);
  });

  it("-V is an alias for --version", async () => {
    const { stdout, exitCode } = await cli("-V");
    expect(stdout.trim()).toBe(version);
    expect(exitCode).toBe(0);
  });

  it("recognizes an npm-style executable symlink as the CLI entrypoint", () => {
    const temporaryDirectory = mkdtempSync(join(tmpdir(), "agentbrew-cli-entrypoint-"));
    const sourcePath = join(import.meta.dirname, "cli.ts");
    const executablePath = join(temporaryDirectory, "agentbrew");
    try {
      symlinkSync(sourcePath, executablePath);
      expect(isCliEntrypoint(new URL("./cli.ts", import.meta.url).href, executablePath)).toBe(true);
    } finally {
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  // ── Help text ──────────────────────────────────────────────────────────

  it("--help shows usage with grouped command sections", async () => {
    const { stdout, exitCode } = await cli("--help");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("Usage: agentbrew");
    expect(stdout).toContain("Core:");
    // Groups consolidated for "one command, sensible defaults" UX: Install →
    // Catalog (clearer name), Config folded into Advanced (import/export are
    // narrower workflows), Ops still here for `upgrade`. All previously-visible
    // commands remain registered and discoverable under "Advanced:".
    expect(stdout).toContain("Catalog:");
    expect(stdout).toContain("Ops:");
    expect(stdout).toContain("Advanced:");
  });

  it("--help lists all core commands", async () => {
    const { stdout } = await cli("--help");
    expect(stdout).toContain("init");
    expect(stdout).toContain("status");
    expect(stdout).toContain("sync");
    expect(stdout).toContain("catalog");
    expect(stdout).toContain("install");
    expect(stdout).toContain("remove");
    expect(stdout).toContain("env");
  });

  it("--help includes examples section", async () => {
    const { stdout } = await cli("--help");
    expect(stdout).toContain("Examples:");
    expect(stdout).toContain("agentbrew install");
  });

  // ── Subcommand help ────────────────────────────────────────────────────

  it("sync --help lists all sync options", async () => {
    const { stdout, exitCode } = await cli("sync", "--help");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("--dry-run");
    expect(stdout).toContain("--pull");
    expect(stdout).toContain("--rollback");
    expect(stdout).toContain("--only");
    expect(stdout).toContain("--discover");
    expect(stdout).toContain("--verbose");
    expect(stdout).toContain("--agentfile");
    expect(stdout).toContain("--sequential");
    // New: sync auto-installs recommended catalog items; --no-recommended opts out.
    expect(stdout).toContain("--no-recommended");
  });

  it("exits 1 when sync --rollback has no snapshot", async () => {
    const { stderr, exitCode } = await cli("sync", "--rollback");

    expect(stderr).toContain("No config snapshots");
    expect(exitCode).toBe(1);
  });

  it("does not echo an invalid sync argument", async () => {
    const input = "synthetic-invalid-input-canary";
    const { stderr, exitCode } = await cli("sync", "--only", input);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Valid modules:");
    expect(stderr).not.toContain(input);
  });

  it("install --help lists all install options", async () => {
    const { stdout, exitCode } = await cli("install", "--help");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("--recommended");
    expect(stdout).toContain("--local");
    expect(stdout).toContain("--global");
    expect(stdout).toContain("--url");
    expect(stdout).toContain("--git");
    expect(stdout).toContain("--dry-run");
    expect(stdout).toContain("--command");
    expect(stdout).toContain("--env");
    expect(stdout).toContain("--headers");
  });

  it("install --help includes examples", async () => {
    const { stdout } = await cli("install", "--help");
    expect(stdout).toContain("Examples:");
    expect(stdout).toContain("agentbrew install debug");
    expect(stdout).toContain("--recommended");
  });

  it("sync --help includes examples", async () => {
    const { stdout } = await cli("sync", "--help");
    expect(stdout).toContain("Examples:");
    expect(stdout).toContain("agentbrew sync --dry-run");
  });

  // ── Unknown command handling ───────────────────────────────────────────

  it("unknown command prints error and suggests alternatives", async () => {
    const { stdout, stderr, exitCode } = await cli("badcommand");
    const output = stdout + stderr;
    expect(exitCode).toBe(1);
    expect(output).toContain("Unknown command: badcommand");
    expect(output).toContain("agentbrew --help");
  });

  it("unknown command similar to real command shows suggestion", async () => {
    const { stdout, stderr } = await cli("symc");
    const output = stdout + stderr;
    expect(output).toContain("Did you mean");
  });

  // ── Error handling ─────────────────────────────────────────────────────

  it("missing required arg for install --command shows error", async () => {
    const { stdout, stderr, exitCode } = await cli("install", "--command", "npx");
    const output = stdout + stderr;
    expect(exitCode).not.toBe(0);
    expect(output.length).toBeGreaterThan(0);
  });

  // ── Default action (no command) ────────────────────────────────────────

  it("no command on a fresh machine prints the exact next command and writes nothing", async () => {
    const { stdout, exitCode } = await cli();
    expect(exitCode).toBe(0);
    expect(stdout).toContain("not initialized");
    expect(stdout).toMatch(/Next:.*agentbrew init/);
    expect(existsSync(join(homedir(), ".config", "agentbrew", "state.yaml"))).toBe(false);
  });

  it("config set round-trips one setting through config --json", async () => {
    try {
      const set = await cli("config", "set", "skillInstallMode", "native");
      expect(set.exitCode).toBe(0);
      const { stdout } = await cli("config", "--json");
      // In process, the motd hook cannot see --json in process.argv and prints first.
      const { settings } = JSON.parse(stdout.slice(stdout.indexOf("{"))) as {
        settings: Array<{ key: string; value: string; source: string }>;
      };
      expect(settings.find((s) => s.key === "skillInstallMode")).toMatchObject({
        value: "native",
        source: "state.yaml",
      });
    } finally {
      rmSync(join(homedir(), ".config", "agentbrew"), { recursive: true, force: true });
    }
  });
});

describe("HELP_COMMAND_GROUPS", () => {
  // Guardrail added with PR that shipped help-output-group-orphans. Prevents
  // regressions like #747 (stale "team" entry survived deletion because
  // formatGroupedCommandSections silently skips unknown names).
  it("every name resolves to a registered non-hidden command", () => {
    const program = buildProgram();
    const registered = new Map(program.commands.map((c) => [c.name(), c]));

    const unresolved: string[] = [];
    const hidden: string[] = [];
    for (const group of HELP_COMMAND_GROUPS) {
      for (const name of group.names) {
        const cmd = registered.get(name);
        if (!cmd) {
          unresolved.push(`${group.title}:${name}`);
          continue;
        }
        if ((cmd as unknown as { _hidden?: boolean })._hidden) {
          hidden.push(`${group.title}:${name}`);
        }
      }
    }

    expect(unresolved, `help-group names with no matching command: ${unresolved.join(", ")}`).toEqual([]);
    expect(hidden, `help-group names that point at hidden commands: ${hidden.join(", ")}`).toEqual([]);
  });

  it("every name is unique across all groups", () => {
    const seen = new Map<string, string>();
    const duplicates: Array<{ name: string; firstGroup: string; secondGroup: string }> = [];
    for (const group of HELP_COMMAND_GROUPS) {
      for (const name of group.names) {
        const prior = seen.get(name);
        if (prior) {
          duplicates.push({ name, firstGroup: prior, secondGroup: group.title });
          continue;
        }
        seen.set(name, group.title);
      }
    }
    expect(duplicates).toEqual([]);
  });

  it("every group has a non-empty title and at least one name", () => {
    for (const group of HELP_COMMAND_GROUPS) {
      expect(group.title.length).toBeGreaterThan(0);
      expect(group.names.length).toBeGreaterThan(0);
    }
  });
});

describe("command events", () => {
  it("does not count a reported finding as a failed command, but counts a crash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ab-finding-event-"));
    const file = join(dir, "events.jsonl");
    vi.stubEnv("AGENTBREW_EVENTS", "1");
    vi.stubEnv("AGENTBREW_EVENTS_FILE", file);
    const runStatus = async (action: () => void): Promise<void> => {
      process.exitCode = undefined;
      const program = buildProgram();
      program.commands.find((command) => command.name() === "status")?.action(action);
      await program.parseAsync(["node", "agentbrew", "status"]).catch(() => recordCommandEventAtExit(1));
    };
    try {
      await runStatus(() => reportFinding());
      expect(process.exitCode).toBe(1);
      await runStatus(() => {
        reportFinding();
        throw new Error("crashed after the report");
      });
      await runStatus(() => {
        process.exitCode = 1;
      });
      const rows = readFileSync(file, "utf-8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { ok: boolean; finding?: boolean });
      expect(rows.map((row) => [row.ok, row.finding ?? false])).toEqual([
        [true, true],
        [false, false],
        [false, false],
      ]);
    } finally {
      process.exitCode = undefined;
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records a command event when the command throws or exits early", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ab-command-event-"));
    const file = join(dir, "events.jsonl");
    vi.stubEnv("AGENTBREW_EVENTS", "1");
    vi.stubEnv("AGENTBREW_EVENTS_FILE", file);
    const commandEvents = (): { command?: string; ok?: boolean }[] =>
      existsSync(file)
        ? readFileSync(file, "utf-8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { event: string; command?: string; ok?: boolean })
            .filter((row) => row.event === "command")
        : [];
    // The real program, with the action of `status` replaced. The entry point ends the
    // process on a throw (exit code 1); the exit listener is what the test calls then.
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      recordCommandEventAtExit(code ?? 0);
      throw new Error("PROCESS_EXIT");
    }) as never);
    const runStatus = async (action: () => void): Promise<void> => {
      const program = buildProgram();
      program.commands.find((command) => command.name() === "status")?.action(action);
      await program.parseAsync(["node", "agentbrew", "status"]).catch(() => recordCommandEventAtExit(1));
    };
    try {
      await runStatus(() => {
        throw new Error("the command failed");
      });
      // The real wiring: the program put the listener on the process `exit` event.
      expect(process.listeners("exit")).toContain(recordCommandEventAtExit);
      expect(commandEvents()).toEqual([expect.objectContaining({ command: "status", ok: false })]);

      await runStatus(() => process.exit(3));
      expect(commandEvents()).toHaveLength(2);
      expect(commandEvents()[1]).toMatchObject({ command: "status", ok: false });

      // The auto-sync watcher runs for hours and ends itself: no event. Its other subcommands get one.
      const runAutoSync = async (leaf: string): Promise<void> => {
        const program = buildProgram();
        const group = program.commands.find((command) => command.name() === "auto-sync");
        group?.commands.find((command) => command.name() === leaf)?.action(() => process.exit(0));
        await program.parseAsync(["node", "agentbrew", "auto-sync", leaf]).catch(() => {});
      };
      await runAutoSync("watch");
      expect(commandEvents()).toHaveLength(2);
      await runAutoSync("status");
      expect(commandEvents()).toHaveLength(3);
      expect(commandEvents()[2]).toMatchObject({ command: "auto-sync", ok: true });

      await runStatus(() => {});
      recordCommandEventAtExit(0);
      expect(commandEvents()).toHaveLength(4);
      expect(commandEvents()[3]).toMatchObject({ command: "status", ok: true });
    } finally {
      exit.mockRestore();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
