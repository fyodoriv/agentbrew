import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

describe("shared rule source replay", () => {
  const shared = "Run tests first.";
  const left = "Check the diff.";
  const right = "Keep edits small.";
  const third = join(HOME, "sample-three");
  const rulesPath = join(CONFIG, "shared-rules.md");
  const rules = () => readFileSync(rulesPath, "utf8");
  function set(dir: string, ...lines: string[]) {
    write(dir, lines.join("\n  "));
    return apply(dir);
  }
  function pair() {
    set(ONE, left, shared);
    set(TWO, shared, right);
  }

  afterEach(() => rmSync(third, { recursive: true, force: true }));

  it("keeps a fully shared long paragraph when the first owner changes", () => {
    const list = [
      "Check each generated file against its source before publishing.",
      "Keep every manual edit when refreshing the generated rules.",
    ];
    set(ONE, ...list);
    set(TWO, ...list);
    expect(loadState()?.agentfileRuleSources?.["sample-two"]).toBeDefined();
    set(ONE, left);
    expect(rules()).toContain(list.join("\n"));
    expect(apply(TWO)?.rulesUpdated).toBe(false);
  });

  it.each([left, ""])("restores the second list when the first changes to %j", (next) => {
    pair();
    set(ONE, next);
    expect(rules()).toContain(`<!-- agentfile-rules: sample-two -->\n${shared}\n${right}\n`);
    expect(apply(TWO)?.rulesUpdated).toBe(false);
  });

  it("uses file order across three owners and keeps duplicate-only sources", () => {
    set(ONE, shared);
    set(third, shared);
    set(TWO, shared);
    set(ONE, "");
    expect(rules()).toContain(`<!-- agentfile-rules: sample-three -->\n${shared}\n`);
    expect(rules().split(shared)).toHaveLength(2);
    set(third, "");
    expect(rules()).toContain(`<!-- agentfile-rules: sample-two -->\n${shared}\n`);
    expect(loadState()?.agentfileRuleSources?.["sample-three"]).toBeUndefined();
  });

  it("leaves a hand-edited kept copy intact and recovers from the other file", () => {
    pair();
    const manual = "Run the extra checks.";
    writeFileSync(rulesPath, rules().replace(shared, manual));
    set(third, "Review changes carefully.");
    expect(rules()).toContain(manual);
    expect(rules()).toContain([shared, right].join("\n"));
  });

  it("skips a manually edited second block", () => {
    pair();
    writeFileSync(rulesPath, rules().replace(right, "Keep manual wording."));
    set(ONE, left);
    expect(rules()).toContain("Keep manual wording.");
    expect(rules()).not.toContain(shared);
  });

  it.each(["changed", "missing"])("skips a %s source until it is applied", (kind) => {
    pair();
    if (kind === "changed") write(TWO, "Apply this later.");
    else rmSync(join(TWO, "Agentfile.yaml"));
    set(ONE, left);
    expect(rules()).not.toContain(shared);
    expect(rules()).not.toContain("Apply this later.");
    expect(rules()).toContain(right);
    expect(loadState()?.agentfileRuleSources?.["sample-two"]).toBeDefined();
  });

  it("writes neither state nor rules on repeat", () => {
    pair();
    const snapshot = () =>
      ["shared-rules.md", "state.yaml"].map((name) => statSync(join(CONFIG, name), { bigint: true }).mtimeNs);
    const before = snapshot();
    const content = bytes();
    expect(apply(ONE)?.rulesUpdated).toBe(false);
    expect(apply(TWO)?.rulesUpdated).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(bytes()).toEqual(content);
  });
});
