import { isDeepStrictEqual } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";

// In-memory files: hooks-sync and json-text-edit read and write through these mocks.
const files = new Map<string, string>();

vi.mock("node:fs", () => ({
  existsSync: vi.fn((path: string) => files.has(String(path))),
  mkdirSync: vi.fn(),
  readFileSync: vi.fn((path: string) => {
    const text = files.get(String(path));
    if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return text;
  }),
}));

vi.mock("write-file-atomic", () => ({
  sync: vi.fn((path: string, text: string) => files.set(String(path), text)),
}));

vi.mock("../manifest.js", () => ({ loadManifest: vi.fn(), saveManifest: vi.fn() }));
vi.mock("../state.js", () => ({ loadState: vi.fn() }));
vi.mock("../hooks/manifest.js", () => ({
  loadManagedHooksFromManifest: vi.fn(() => ({ managed: [], resolved: { hooks: [] } })),
}));
vi.mock("./statusline-sync.js", () => ({ syncStatusLine: vi.fn(() => "unchanged") }));
vi.mock("../hooks/deploy.js", () => ({
  defaultDeployDir: vi.fn(() => "/home/test/.claude/codeassist/hooks-scripts"),
  deployHookScripts: vi.fn(() => ({ deployed: 0, errors: [], orphans: [], orphansRemoved: false })),
}));
vi.mock("../utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../utils.js")>();
  return { ...original, expandHome: vi.fn((p: string) => p.replace(/^~/, "/home/test")) };
});

import { sync as writeFileSync } from "write-file-atomic";
import { loadManifest } from "../manifest.js";
import { loadState } from "../state.js";
import type { ManagedHook } from "../types.js";
import { computeHooksDiff, mergeHooksConfig, syncHooks } from "./hooks-sync.js";
import { isOrcaHookItem, orcaScriptPaths } from "./orca-hooks.js";

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
const fixture = (name: string): string =>
  actualFs.readFileSync(new URL(`./fixtures/orca/${name}`, import.meta.url), "utf-8");

const CLAUDE = "/home/test/.claude/settings.json";
const CODEX = "/home/test/.codex/hooks.json";
const CLAUDE_SCRIPT = "/home/test/.orca/agent-hooks/claude-hook.sh";
const CODEX_SCRIPT = "/home/test/.orca/agent-hooks/codex-hook.sh";
const DEPLOY = "/home/test/.claude/codeassist/hooks-scripts";

const hooks: ManagedHook[] = [
  {
    event: "PreToolUse",
    matcher: "Bash",
    type: "command",
    command: `bash ${DEPLOY}/no-git-add-all.sh`,
    source: "agentfile",
  },
  { event: "PreToolUse", matcher: "*", type: "command", command: `bash ${DEPLOY}/audit.sh`, source: "agentfile" },
  { event: "Stop", type: "command", command: `bash ${DEPLOY}/stop-check.sh`, source: "agentfile" },
  { event: "SessionStart", type: "command", command: `bash ${DEPLOY}/brief.sh`, source: "agentfile" },
];

type Group = { matcher?: string; hooks: Array<{ command?: string }> };
type HooksFile = { hooks: Record<string, Group[]> };

// Orca's own marker test, kept apart from the code under test.
const ORCA_COMMAND = /orca-agent-hook-form|\.orca\/agent-hooks\//;
const isOrcaGroup = (group: Group): boolean => group.hooks.some((item) => ORCA_COMMAND.test(item.command ?? ""));

/** Model of an Orca restart: Orca puts its own groups last in each event, as
 *  it does in the real files, and writes only when that changes something. */
function orcaRestart(path: string, template: string): boolean {
  const before = JSON.parse(files.get(path) ?? "{}") as HooksFile;
  const next = structuredClone(before);
  next.hooks ??= {};
  for (const [event, groups] of Object.entries((JSON.parse(template) as HooksFile).hooks)) {
    const orcaGroups = groups.filter(isOrcaGroup);
    if (orcaGroups.length === 0) continue;
    next.hooks[event] = [...(next.hooks[event] ?? []).filter((group) => !isOrcaGroup(group)), ...orcaGroups];
  }
  if (isDeepStrictEqual(before, next)) return false;
  files.set(path, `${JSON.stringify(next, null, 2)}\n`);
  return true;
}

function orcaGroups(path: string): Array<[string, Group]> {
  const config = JSON.parse(files.get(path) ?? "{}") as HooksFile;
  return Object.entries(config.hooks).flatMap(([event, groups]) =>
    groups.filter(isOrcaGroup).map((group): [string, Group] => [event, group]),
  );
}

const logged = (spy: "log" | "error"): string => vi.mocked(console[spy]).mock.calls.flat().join("\n");

async function dryRunChanges(): Promise<number> {
  vi.mocked(console.log).mockClear();
  await syncHooks({ dryRun: true });
  return Number(/Would apply: (\d+)/.exec(logged("log"))?.[1] ?? 0);
}

let manifest: Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("AGENTBREW_REPO_ROOT", "/repo");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  files.clear();
  files.set(CLAUDE, fixture("claude-settings.json"));
  files.set(CODEX, fixture("codex-hooks.json"));
  files.set(CLAUDE_SCRIPT, "#!/bin/sh\n");
  files.set(CODEX_SCRIPT, "#!/bin/sh\n");
  manifest = { hashes: {} };
  vi.mocked(loadManifest).mockReturnValue(manifest as never);
  vi.mocked(loadState).mockReturnValue({
    agents: [
      { name: "claude-code", detected: true },
      { name: "codex", detected: true },
    ],
    hooks,
  } as never);
});

describe("Orca hook entries", () => {
  it("sync, Orca restart, sync --dry-run: 0 changes across 3 cycles", async () => {
    const orcaBefore = { claude: orcaGroups(CLAUDE), codex: orcaGroups(CODEX) };
    const perCycle: Array<{ syncWrites: number; orcaWrites: number; dryRun: number }> = [];
    for (let cycle = 1; cycle <= 3; cycle++) {
      vi.mocked(writeFileSync).mockClear();
      await syncHooks({ quiet: true });
      const syncWrites = vi.mocked(writeFileSync).mock.calls.length;
      const orcaWrites =
        Number(orcaRestart(CLAUDE, fixture("claude-settings.json"))) +
        Number(orcaRestart(CODEX, fixture("codex-hooks.json")));
      perCycle.push({ syncWrites, orcaWrites, dryRun: await dryRunChanges() });
    }
    // Cycle 1 adds agentbrew's hooks to both files; nothing changes after that.
    expect(perCycle).toEqual([
      { syncWrites: 2, orcaWrites: 0, dryRun: 0 },
      { syncWrites: 0, orcaWrites: 0, dryRun: 0 },
      { syncWrites: 0, orcaWrites: 0, dryRun: 0 },
    ]);
    expect({ claude: orcaGroups(CLAUDE), codex: orcaGroups(CODEX) }).toEqual(orcaBefore);
    const stop = (JSON.parse(files.get(CLAUDE) ?? "{}") as HooksFile).hooks.Stop;
    expect(stop.map((group) => group.hooks[0].command)).toEqual([
      "bash ~/my/stop-note.sh",
      `bash ${DEPLOY}/stop-check.sh`,
      expect.stringContaining(".orca/agent-hooks/claude-hook.sh"),
    ]);
  });

  it("keeps an Orca group that shares a managed matcher when the manifest has no id list", () => {
    const orca = { type: "command" as const, command: '/bin/sh "${HOME-}/.orca/agent-hooks/claude-hook.sh"' };
    const existing = {
      PreToolUse: [
        { matcher: "*", hooks: [{ type: "command" as const, command: `bash ${DEPLOY}/old.sh` }] },
        { matcher: "*", hooks: [orca] },
      ],
    };
    const desired = {
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command" as const, command: `bash ${DEPLOY}/new.sh` }] }],
    };
    const { merged } = mergeHooksConfig(existing, desired, new Set(["PreToolUse:*"]), { deployDir: DEPLOY });
    expect(merged.PreToolUse).toEqual([...desired.PreToolUse, { matcher: "*", hooks: [orca] }]);
  });

  it("does not count an Orca item inside an agentbrew group as drift", () => {
    const managed = { type: "command" as const, command: `bash ${DEPLOY}/audit.sh` };
    const orca = { type: "command" as const, command: ": orca-agent-hook-form=2; /bin/sh x" };
    const desired = { PreToolUse: [{ matcher: "*", hooks: [managed] }] };
    const existing = { PreToolUse: [{ matcher: "*", hooks: [managed, orca] }] };
    expect(computeHooksDiff(existing, desired, new Set(["PreToolUse:*"]))).toEqual([]);
  });

  it("keeps a stale Orca entry whose script is missing and warns once per run", async () => {
    files.delete(CLAUDE_SCRIPT);
    files.delete(CODEX_SCRIPT);
    const orcaBefore = orcaGroups(CLAUDE);
    await syncHooks();
    const warnings = logged("error")
      .split("\n")
      .filter((line) => line.includes("missing script"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(CLAUDE_SCRIPT);
    expect(warnings[0]).toContain(CODEX_SCRIPT);
    expect(warnings[0]).not.toContain(".cmd");
    expect(orcaGroups(CLAUDE)).toEqual(orcaBefore);
  });

  it("keeps a duplicated Orca entry, reports no change for it, and warns once", async () => {
    const config = JSON.parse(fixture("claude-settings.json")) as HooksFile;
    config.hooks.Stop.push(config.hooks.Stop[1]);
    files.set(CLAUDE, `${JSON.stringify(config, null, 2)}\n`);
    await syncHooks({ quiet: true });
    expect(orcaGroups(CLAUDE).filter(([event]) => event === "Stop")).toHaveLength(2);
    expect(await dryRunChanges()).toBe(0);
    const warnings = logged("error")
      .split("\n")
      .filter((line) => line.includes("repeats"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Stop");
  });
});

describe("isOrcaHookItem / orcaScriptPaths", () => {
  it("knows Orca's Claude, Codex, and plugin commands and leaves other commands alone", () => {
    for (const name of ["claude-settings.json", "codex-hooks.json"]) {
      const config = JSON.parse(fixture(name)) as HooksFile;
      const items = Object.values(config.hooks).flatMap((groups) => groups.flatMap((group) => group.hooks));
      expect(items.filter((item) => isOrcaHookItem(item)).length).toBeGreaterThan(0);
      expect(items.filter((item) => !isOrcaHookItem(item)).map((item) => item.command)).toEqual(
        expect.arrayContaining(["bash ~/my/pre-bash.sh"]),
      );
    }
    expect(isOrcaHookItem({ command: "node '/Applications/Orca.app/Contents/Resources/hooks/status.js'" })).toBe(true);
    expect(isOrcaHookItem({ command: `bash ${DEPLOY}/orca-notes.sh` })).toBe(false);
    expect(isOrcaHookItem({ prompt: "orca" })).toBe(false);
  });

  it("lists the script paths that run on this OS, not Windows .cmd or env-rooted ones", () => {
    const claude = (JSON.parse(fixture("claude-settings.json")) as HooksFile).hooks.Stop[1].hooks[0].command ?? "";
    const codex = (JSON.parse(fixture("codex-hooks.json")) as HooksFile).hooks.Stop[0].hooks[0].command ?? "";
    expect(orcaScriptPaths(claude, "/home/test")).toEqual([CLAUDE_SCRIPT]);
    expect(orcaScriptPaths(codex, "/home/test")).toEqual([CODEX_SCRIPT]);
    expect(orcaScriptPaths("node '/Applications/Orca.app/Contents/Resources/hooks/status.js'", "/h")).toEqual([
      "/Applications/Orca.app/Contents/Resources/hooks/status.js",
    ]);
  });
});
