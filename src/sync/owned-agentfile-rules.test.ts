import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAgentfile } from "../agentfile.js";
import { loadState, saveState } from "../state.js";
import { runSyncParallel } from "../sync-runner.js";
import type { AgentBrewState } from "../types.js";
import { syncRules } from "./rules-sync.js";

const HOME = process.env.HOME as string;
const CONFIG = join(HOME, ".config", "agentbrew");
const SHARED = join(CONFIG, "shared-rules.md");
const STATE = join(CONFIG, "state.yaml");
const ELSEWHERE = join(HOME, "elsewhere");
const OVERLAY = join(HOME, "sample-overlay");
const OLD = "- Put sample orders in the blue queue before noon.";
const NEW = "- Put sample orders in the green queue before noon.";

let output: string[];

function writeAgentfile(dir: string, content: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "Agentfile.yaml"), content);
}

const rulesYaml = (rule: string) => `rules: |\n  ${rule}\n`;

function firstApply(dir: string, content = rulesYaml(OLD)): void {
  writeAgentfile(dir, content);
  applyAgentfile(dir, { quiet: true });
}

async function sync(dryRun = false): Promise<string> {
  output = [];
  await runSyncParallel([{ name: "rules", fn: (shared) => syncRules({ quiet: true, dryRun }, shared) }], {
    dryRun,
    syncModules: ["rules"],
    installAgentfileItems: false,
  });
  return output.join("\n");
}

const shared = () => readFileSync(SHARED, "utf-8");

beforeEach(() => {
  rmSync(CONFIG, { recursive: true, force: true });
  mkdirSync(CONFIG, { recursive: true });
  mkdirSync(ELSEWHERE, { recursive: true });
  saveState({ agents: [], mcpServers: [], sources: [] } as unknown as AgentBrewState);
  vi.spyOn(process, "cwd").mockReturnValue(ELSEWHERE);
  output = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void output.push(args.join(" ")));
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  if (existsSync(join(OVERLAY, "Agentfile.yaml"))) chmodSync(join(OVERLAY, "Agentfile.yaml"), 0o600);
  rmSync(OVERLAY, { recursive: true, force: true });
});

describe("sync refreshes the rules of an owned Agentfile in another folder", () => {
  it("applies the changed rules once, then changes nothing", async () => {
    firstApply(OVERLAY);
    writeAgentfile(OVERLAY, rulesYaml(NEW));

    const first = await sync();

    expect(shared()).toContain(NEW);
    expect(shared()).not.toContain(OLD);
    expect(first).toContain("Refreshed Agentfile rules from ~/sample-overlay/Agentfile.yaml");
    const bytes = [shared(), readFileSync(STATE, "utf-8")];
    const second = await sync();
    expect([shared(), readFileSync(STATE, "utf-8")]).toEqual(bytes);
    expect(second).not.toContain("Agentfile rules");
  });

  it("names the change on a dry run and writes nothing", async () => {
    firstApply(OVERLAY);
    writeAgentfile(OVERLAY, rulesYaml(NEW));
    const bytes = [shared(), readFileSync(STATE, "utf-8")];

    const printed = await sync(true);

    expect(printed).toContain("Would refresh Agentfile rules from ~/sample-overlay/Agentfile.yaml");
    expect([shared(), readFileSync(STATE, "utf-8")]).toEqual(bytes);
  });

  it("applies rules only", async () => {
    firstApply(OVERLAY);
    writeAgentfile(
      OVERLAY,
      `${rulesYaml(NEW)}skills: [sample-skill]\nmcp:\n  - name: sample-server\n    command: sample-command\nhooks:\n  - event: Stop\n    command: sample-hook\n`,
    );

    await sync();

    expect(shared()).toContain(NEW);
    const state = loadState();
    expect(state?.mcpServers ?? []).toEqual([]);
    expect(state?.hooks ?? []).toEqual([]);
    expect(state?.agentfileSkills).toBeUndefined();
  });

  it.each([
    ["is gone", () => rmSync(join(OVERLAY, "Agentfile.yaml"))],
    ["is not readable", () => chmodSync(join(OVERLAY, "Agentfile.yaml"), 0o000)],
    ["does not parse", () => writeAgentfile(OVERLAY, "rules: [unclosed\n")],
    ["names a missing rules file", () => writeAgentfile(OVERLAY, "rules: ./missing.md\n")],
    ["has no rules any more", () => writeAgentfile(OVERLAY, "skills: []\n")],
  ])("keeps the old block and warns once when the Agentfile %s", async (_name, breakIt) => {
    firstApply(OVERLAY);
    breakIt();
    const before = shared();

    const printed = await sync();

    expect(shared()).toBe(before);
    const warnings = printed.split("\n").filter((line) => line.includes("Kept the old rules block"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("~/sample-overlay");
    expect(warnings[0]).not.toContain(HOME);
  });

  it("keeps a block that was edited by hand", async () => {
    firstApply(OVERLAY);
    writeFileSync(SHARED, shared().replace("blue queue", "red queue"));
    writeAgentfile(OVERLAY, rulesYaml(NEW));

    const printed = await sync();

    expect(shared()).toContain("red queue");
    expect(shared()).not.toContain(NEW);
    expect(printed).toContain("edited by hand");
  });

  it("stays quiet on a second sync when two owners share a rule", async () => {
    const other = join(HOME, "sample-team");
    const common = "- Label every sample parcel with its queue color.";
    firstApply(OVERLAY);
    firstApply(other, rulesYaml(common));
    writeAgentfile(OVERLAY, `rules: |\n  ${NEW}\n  ${common}\n`);

    await sync();
    const second = await sync();
    const bytes = shared();
    const third = await sync();

    expect(shared()).toBe(bytes);
    expect(shared()).toContain(NEW);
    expect(shared().split(common)).toHaveLength(2);
    expect(`${second}\n${third}`).not.toContain("Agentfile rules");
    rmSync(other, { recursive: true, force: true });
  });
});
