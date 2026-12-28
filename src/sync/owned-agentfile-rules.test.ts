import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAgentfile } from "../agentfile.js";
import { loadState, saveState } from "../state.js";
import { runSyncParallel } from "../sync-runner.js";
import type { AgentBrewState } from "../types.js";

const HOME = process.env.HOME as string;
const CONFIG = join(HOME, ".config", "agentbrew");
const [ONE, TWO] = [join(HOME, "sample-one"), join(HOME, "sample-two")];
let output: string[] = [];

const write = (dir: string, rule: string, name = "Agentfile.yaml") => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `rules: |\n  ${rule}\n`);
};
const apply = (path: string) => applyAgentfile(path, { quiet: true });
const bytes = () => ["shared-rules.md", "state.yaml"].map((name) => readFileSync(join(CONFIG, name), "utf-8"));

/** Syncs from a folder without an Agentfile and returns the rule warnings. */
async function sync(dryRun = false): Promise<string[]> {
  output = [];
  await runSyncParallel([], { dryRun, installAgentfileItems: false });
  return output.filter((line) => line.includes("The rules of"));
}

beforeEach(() => {
  saveState({ agents: [], mcpServers: [], sources: [] } as unknown as AgentBrewState);
  vi.spyOn(process, "cwd").mockReturnValue(HOME);
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void output.push(args.join(" ")));
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of [CONFIG, ONE, TWO]) rmSync(dir, { recursive: true, force: true });
});

describe("sync warns about changed rules of an Agentfile in another folder", () => {
  it.each([false, true])("prints one line and writes nothing (dry run: %s)", async (dryRun) => {
    write(ONE, "- Use the blue queue.");
    apply(ONE);
    expect(await sync(dryRun)).toEqual([]);
    write(ONE, "- Use the green queue.");
    const before = bytes();

    const lines = await sync(dryRun);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("~/sample-one/Agentfile.yaml changed. Run `agentbrew sync` in ~/sample-one.");
    expect(bytes()).toEqual(before);
  });

  it("compares the file that was applied, not the standard one beside it", async () => {
    write(ONE, "- Use the blue queue.", "custom.yaml");
    write(ONE, "- Use the green queue.");
    apply(join(ONE, "custom.yaml"));

    expect(await sync()).toEqual([]);
  });

  it("says nothing for state from before the record", async () => {
    write(ONE, "- Use the blue queue.");
    apply(ONE);
    saveState({ ...(loadState() as AgentBrewState), agentfileRuleSources: undefined });
    write(ONE, "- Use the green queue.");

    expect(await sync()).toEqual([]);
  });

  it("is not stopped by a broken owner, and quotes nothing from it", async () => {
    write(ONE, "- Use the blue queue.");
    write(TWO, "- Label each parcel.");
    apply(ONE);
    apply(TWO);
    writeFileSync(join(ONE, "Agentfile.yaml"), "rules: [sample-secret\n");
    write(TWO, "- Label each box.");

    const lines = await sync();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("~/sample-two");
    expect(output.join("\n")).not.toContain("sample-secret");
  });
});
