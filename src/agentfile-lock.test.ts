/** Two commands that change the Agentfile at once lose no line (#3108). Runs on real files. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import yaml from "js-yaml";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { addSkillToAgentfile, installToProject } from "./agentfile-mutate.js";
import { withConfigLock } from "./core/codex-config-lock.js";
import { expandHome } from "./utils.js";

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
  it("stops a command while another one changes an Agentfile", () => {
    const other = () => expect(() => addSkillToAgentfile(dir, "b")).toThrow("Cannot lock the Agentfile");

    withConfigLock(LOCK, other, "test", 1000);

    expect(read()).toBe(BEFORE);
  }, 20_000);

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

  it("keeps both entries of two first installs at once", () => {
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
  }, 20_000);
});
