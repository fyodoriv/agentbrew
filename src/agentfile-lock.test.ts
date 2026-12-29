/** Two commands that change the Agentfile at once lose no line (#3108). Runs on real files. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Command } from "commander";
import yaml from "js-yaml";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { addSkillToAgentfile, installToProject } from "./agentfile-mutate.js";
import { registerCoreCommands } from "./commands/cli-core.js";
import { withConfigLock } from "./core/codex-config-lock.js";
import { defaultState, saveState } from "./state.js";
import { expandHome } from "./utils.js";

/** A command waits up to 5 seconds for the lock, some tests twice. */
const LOCK_TEST_TIMEOUT_MS = 20_000;

/** What the kernel lock answered, and a way to take the kernel lock away. */
const kernel = vi.hoisted(() => ({ missing: false, answers: [] as string[] }));
/** Runs once, just before the next file write: another command in that moment. */
const race = vi.hoisted(() => ({ beforeWrite: undefined as (() => void) | undefined }));

vi.mock("./plugins/file-descriptor-lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./plugins/file-descriptor-lock.js")>();
  return {
    tryLockPluginDescriptor: (fd: number) => {
      const answer = kernel.missing ? "unsupported" : actual.tryLockPluginDescriptor(fd);
      kernel.answers.push(answer);
      return answer;
    },
  };
});

vi.mock("write-file-atomic", async (importOriginal) => {
  const actual = await importOriginal<typeof import("write-file-atomic")>();
  return {
    ...actual,
    sync: (...args: Parameters<typeof actual.sync>) => {
      const other = race.beforeWrite;
      race.beforeWrite = undefined;
      other?.();
      return actual.sync(...args);
    },
  };
});

const server = (name: string) => ({ name, command: "node", args: [], env: {}, source: "user" as const });

const LOCK = expandHome("~/.config/agentbrew/agentfile");
const BEFORE = "skills:\n  - a\n";

let dir: string;
const read = (): string => readFileSync(join(dir, "Agentfile.yaml"), "utf-8");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agentfile-lock-"));
  writeFileSync(join(dir, "Agentfile.yaml"), BEFORE);
  kernel.missing = false;
  kernel.answers.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("the Agentfile lock", () => {
  it(
    "stops a command while another one changes an Agentfile",
    () => {
      const other = () => expect(() => addSkillToAgentfile(dir, "b")).toThrow("Cannot lock the Agentfile");

      withConfigLock(LOCK, other, "test", 1000);

      expect(read()).toBe(BEFORE);
    },
    LOCK_TEST_TIMEOUT_MS,
  );

  it("is free when the file of a dead command is left", () => {
    mkdirSync(dirname(LOCK), { recursive: true });
    writeFileSync(`${LOCK}.agentbrew.lock`, "");

    addSkillToAgentfile(dir, "b");

    expect(kernel.answers).toEqual(["locked"]);
    expect(read()).toBe(`${BEFORE}  - b\n`);
  });

  it("changes the file without a lock where the system has no kernel lock", () => {
    kernel.missing = true;

    addSkillToAgentfile(dir, "b");

    expect(kernel.answers).toEqual(["unsupported"]);
    expect(read()).toBe(`${BEFORE}  - b\n`);
  });

  it(
    "lets the second of two first installs work after a retry",
    () => {
      rmSync(join(dir, "Agentfile.yaml"));
      let waits = false;
      race.beforeWrite = () => {
        try {
          installToProject(dir, server("second"));
        } catch (e) {
          expect((e as Error).message).toContain("Cannot lock the Agentfile");
          waits = true;
        }
      };

      installToProject(dir, server("first"));
      // A command that the lock stopped runs again after the other one.
      if (waits) installToProject(dir, server("second"));

      const { mcp } = yaml.load(read()) as { mcp: { name: string }[] };
      expect(mcp.map((entry) => entry.name).sort()).toEqual(["first", "second"]);
    },
    LOCK_TEST_TIMEOUT_MS,
  );

  it("init --from-state keeps an Agentfile that is already there (#3212)", async () => {
    // A literal secret makes the generation change this server and save the state.
    const secret = { ...server("exported"), env: { API_TOKEN: "not-a-real-value" } };
    saveState({ ...defaultState(), mcpServers: [secret] });
    const state = (): string => readFileSync(expandHome("~/.config/agentbrew/state.yaml"), "utf-8");
    const stateBefore = state();
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const program = new Command();
    registerCoreCommands(program);

    await program.parseAsync(["node", "test", "init", "--from-state"]);
    const code = process.exitCode;
    process.exitCode = undefined;

    expect(read()).toBe(BEFORE);
    expect(state()).toBe(stateBefore);
    expect(code).toBe(1);
    expect(error.mock.calls.flat().join(" ")).toContain("already exists. Nothing was changed.");
  });

  it(
    "keeps an install that runs while init --from-state writes",
    async () => {
      rmSync(join(dir, "Agentfile.yaml"));
      saveState({ ...defaultState(), mcpServers: [server("exported")] });
      vi.spyOn(process, "cwd").mockReturnValue(dir);
      const program = new Command();
      registerCoreCommands(program);
      let waits = false;
      race.beforeWrite = () => {
        try {
          installToProject(dir, server("late"));
        } catch (e) {
          expect((e as Error).message).toContain("Cannot lock the Agentfile");
          waits = true;
        }
      };

      await program.parseAsync(["node", "test", "init", "--from-state"]);
      if (waits) installToProject(dir, server("late"));

      expect(read()).toContain("exported");
      expect(read()).toContain("late");
    },
    LOCK_TEST_TIMEOUT_MS,
  );
});
