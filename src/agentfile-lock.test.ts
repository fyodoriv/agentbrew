/** Two commands that change the Agentfile at once lose no line (#3108). Runs on real files. */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { addSkillToAgentfile } from "./agentfile-mutate.js";
import { withConfigLock } from "./core/codex-config-lock.js";
import { expandHome } from "./utils.js";

const LOCK = expandHome("~/.config/agentbrew/agentfile");
const BEFORE = "skills:\n  - a\n";

let dir: string;
const read = (): string => readFileSync(join(dir, "Agentfile.yaml"), "utf-8");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agentfile-lock-"));
  writeFileSync(join(dir, "Agentfile.yaml"), BEFORE);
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

    expect(read()).toBe(`${BEFORE}  - b\n`);
  });
});
