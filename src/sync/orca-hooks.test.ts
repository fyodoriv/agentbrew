import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Real files in a scratch HOME. Only the write is wrapped, to count agentbrew writes.
vi.mock("write-file-atomic", async () => {
  const actual = await vi.importActual<typeof import("write-file-atomic")>("write-file-atomic");
  return { sync: vi.fn((...args: Parameters<typeof actual.sync>) => actual.sync(...args)) };
});
vi.mock("../manifest.js", () => ({ loadManifest: vi.fn(), saveManifest: vi.fn() }));
vi.mock("../state.js", () => ({ loadState: vi.fn() }));
vi.mock("../hooks/manifest.js", () => ({
  loadManagedHooksFromManifest: vi.fn(() => ({ managed: [], resolved: { hooks: [] } })),
  manifestEntryToManagedHook: vi.fn(),
}));
vi.mock("./statusline-sync.js", () => ({ syncStatusLine: vi.fn(() => "unchanged") }));
// Transcript retention has its own tests; it would add one settings write here.
vi.mock("./transcript-retention-sync.js", () => ({ syncTranscriptRetention: vi.fn(() => null) }));
vi.mock("../hooks/deploy.js", () => ({
  defaultDeployDir: vi.fn(() => "/deploy"),
  deployHookScripts: vi.fn(() => ({ deployed: 0, errors: [], orphans: [], orphansRemoved: false })),
  readDeployedHookIds: vi.fn(() => []),
  readRegularHookFile: vi.fn(),
  resolveHookScriptSource: vi.fn(),
}));

import { sync as atomicWrite } from "write-file-atomic";
import { checkHooksDrift } from "../drift-checks/hooks.js";
import { loadManifest } from "../manifest.js";
import { loadState } from "../state.js";
import type { ManagedHook } from "../types.js";
import { computeHooksDiff, mergeHooksConfig, syncHooks } from "./hooks-sync.js";
import { findOrcaHookIssues, isOrcaHookItem, orcaHookIdentity, orcaScriptPaths } from "./orca-hooks.js";

const FIXTURES = join(dirname(new URL(import.meta.url).pathname), "fixtures", "orca");
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), "utf-8");

type Item = { type?: string; command?: string; timeout?: number };
type Group = { matcher?: string; hooks: Item[] };
type HooksFile = { hooks: Record<string, Group[]> };

const hooks: ManagedHook[] = [
  {
    event: "PreToolUse",
    matcher: "Bash",
    type: "command",
    command: "bash /deploy/no-git-add-all.sh",
    source: "agentfile",
  },
  { event: "PreToolUse", matcher: "*", type: "command", command: "bash /deploy/audit.sh", source: "agentfile" },
  { event: "Stop", type: "command", command: "bash /deploy/stop-check.sh", source: "agentfile" },
  { event: "SessionStart", type: "command", command: "bash /deploy/brief.sh", source: "agentfile" },
];

// Orca's markers as the test sees them, apart from the code under test.
const isOrcaCommand = (command = "") =>
  command.startsWith(": orca-agent-hook-form=") ||
  command.includes('/bin/sh "${HOME-}/.orca/agent-hooks/claude-hook.sh"');

let home: string;
let claude: string;
let codex: string;
let manifest: Record<string, unknown>;

const read = (path: string) => JSON.parse(readFileSync(path, "utf-8")) as HooksFile;
const write = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
};

/** Replay the fixture layouts: refresh a standalone group or append a missing one. */
function orcaRestart(path: string, template: HooksFile): boolean {
  const before = read(path);
  const next = structuredClone(before);
  for (const [event, groups] of Object.entries(template.hooks)) {
    const canonical = groups.find((group) => group.hooks.some((item) => isOrcaCommand(item.command)));
    if (!canonical) continue;
    const current = next.hooks[event] ?? [];
    const index = current.findIndex((group) => group.hooks.length === 1 && isOrcaCommand(group.hooks[0].command));
    if (index === -1) current.push(structuredClone(canonical));
    else current[index] = structuredClone(canonical);
    next.hooks[event] = current;
  }
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
  return !isDeepStrictEqual(before, next);
}

/** Where each Orca handler sits: event, group index, handler index. */
function orcaSlots(path: string): string[] {
  return Object.entries(read(path).hooks).flatMap(([event, groups]) =>
    groups.flatMap((group, g) =>
      group.hooks.flatMap((item, h) => (isOrcaCommand(item.command) ? [`${event}[${g}][${h}]`] : [])),
    ),
  );
}

const errors = () => vi.mocked(console.error).mock.calls.flat().join("\n").split("\n");

async function dryRunChanges(): Promise<number> {
  vi.mocked(console.log).mockClear();
  await syncHooks({ dryRun: true });
  const text = vi.mocked(console.log).mock.calls.flat().join("\n");
  return Number(/Would apply: (\d+)/.exec(text)?.[1] ?? 0);
}

async function syncWrites(options = { quiet: true }): Promise<number> {
  vi.mocked(atomicWrite).mockClear();
  await syncHooks(options);
  return vi.mocked(atomicWrite).mock.calls.length;
}

beforeEach(() => {
  vi.clearAllMocks();
  home = mkdtempSync(join(tmpdir(), "orca-hooks-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("AGENTBREW_REPO_ROOT", "/repo");
  vi.stubEnv("ORCA_AGENT_HOOK_ROOT", "");
  vi.stubEnv("ORCA_PANE_KEY", "");
  vi.stubEnv("ORCA_AGENT_HOOK_PORT", "");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  claude = join(home, ".claude/settings.json");
  codex = join(home, ".codex/hooks.json");
  write(claude, JSON.parse(fixture("claude-settings.json")));
  write(codex, JSON.parse(fixture("codex-hooks.json")));
  write(join(home, ".orca/agent-hooks/claude-hook.sh"), "");
  write(join(home, ".orca/agent-hooks/codex-hook.sh"), "");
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

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("sync and an Orca restart", () => {
  it("sync, Orca restart, sync --dry-run: 0 changes across 3 cycles, Orca slots unchanged", async () => {
    const slots = { claude: orcaSlots(claude), codex: orcaSlots(codex) };
    const templates = { claude: read(claude), codex: read(codex) };
    const perCycle: Array<{ syncWrites: number; orcaChanges: number; dryRun: number }> = [];
    for (let cycle = 1; cycle <= 3; cycle++) {
      const writes = await syncWrites();
      const orcaChanges = Number(orcaRestart(claude, templates.claude)) + Number(orcaRestart(codex, templates.codex));
      perCycle.push({ syncWrites: writes, orcaChanges, dryRun: await dryRunChanges() });
    }
    // Cycle 1 adds agentbrew's hooks to both files. After that nobody changes anything.
    expect(perCycle).toEqual([
      { syncWrites: 2, orcaChanges: 0, dryRun: 0 },
      { syncWrites: 0, orcaChanges: 0, dryRun: 0 },
      { syncWrites: 0, orcaChanges: 0, dryRun: 0 },
    ]);
    expect({ claude: orcaSlots(claude), codex: orcaSlots(codex) }).toEqual(slots);
    // Codex keeps Orca's group first, as the live file has it; agentbrew's new groups go at the end.
    expect(read(codex).hooks.PreToolUse.map((group) => group.matcher ?? "-")).toEqual(["-", "Bash", "Bash", "*"]);
  });

  it("keeps an interleaved layout [agentbrew, Orca, user] stable: 0 agentbrew writes", async () => {
    await syncWrites();
    for (const path of [claude, codex]) {
      const config = read(path);
      const pre = config.hooks.PreToolUse;
      const managed = pre.filter((group) => group.hooks.every((item) => item.command?.startsWith("bash /deploy/")));
      config.hooks.PreToolUse = [...managed, ...pre.filter((group) => !managed.includes(group))];
      write(path, config);
    }
    const before = { claude: read(claude), codex: read(codex) };
    for (let cycle = 1; cycle <= 3; cycle++) {
      expect(await syncWrites()).toBe(0);
      expect(orcaRestart(claude, before.claude)).toBe(false);
      expect(orcaRestart(codex, before.codex)).toBe(false);
      expect(await dryRunChanges()).toBe(0);
    }
    expect(read(claude)).toEqual(before.claude);
    expect(read(codex)).toEqual(before.codex);
  });

  it("accepts a Claude group refreshed after a user group and a Codex group appended at restart", async () => {
    const templates = { claude: read(claude), codex: read(codex) };
    await syncWrites();

    const claudeBefore = read(claude);
    claudeBefore.hooks.Stop[1].hooks[0].timeout = 90;
    write(claude, claudeBefore);
    const codexBefore = read(codex);
    codexBefore.hooks.PreToolUse.shift();
    write(codex, codexBefore);

    expect(orcaRestart(claude, templates.claude)).toBe(true);
    expect(read(claude).hooks.Stop).toEqual([
      claudeBefore.hooks.Stop[0],
      templates.claude.hooks.Stop[1],
      ...claudeBefore.hooks.Stop.slice(2),
    ]);
    expect(orcaRestart(codex, templates.codex)).toBe(true);
    expect(read(codex).hooks.PreToolUse).toEqual([
      ...codexBefore.hooks.PreToolUse,
      templates.codex.hooks.PreToolUse[0],
    ]);
    expect(await syncWrites()).toBe(0);
    expect(await dryRunChanges()).toBe(0);
  });

  it("works as before when Orca is absent", async () => {
    const plain = (path: string) => {
      const config = read(path);
      for (const event of Object.keys(config.hooks)) {
        config.hooks[event] = config.hooks[event].filter((group) => !group.hooks.some((i) => isOrcaCommand(i.command)));
        if (config.hooks[event].length === 0) delete config.hooks[event];
      }
      write(path, config);
    };
    plain(claude);
    plain(codex);
    expect(await syncWrites({ quiet: false })).toBe(2);
    expect(errors().filter((line) => line.includes("Orca"))).toEqual([]);
    expect(read(claude).hooks.Stop.map((group) => group.hooks[0].command)).toEqual([
      "bash ~/my/stop-note.sh",
      "bash /deploy/stop-check.sh",
    ]);
    expect(await syncWrites()).toBe(0);
  });
});

describe("Orca warnings on a normal sync", () => {
  it("keeps entries whose script is missing and warns once for both formats", async () => {
    rmSync(join(home, ".orca"), { recursive: true });
    vi.stubEnv("ORCA_AGENT_HOOK_ROOT", join(home, "orca-root"));
    vi.stubEnv("ORCA_PANE_KEY", "test-pane");
    const slots = { claude: orcaSlots(claude), codex: orcaSlots(codex) };
    await syncWrites({ quiet: false });
    const warnings = errors().filter((line) => line.includes("missing script"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(join(home, ".orca/agent-hooks/claude-hook.sh"));
    expect(warnings[0]).toContain(join(home, "orca-root/agent-hooks/codex-hook.sh"));
    expect(warnings[0]).not.toContain(".cmd");
    expect({ claude: orcaSlots(claude), codex: orcaSlots(codex) }).toEqual(slots);
  });

  it("warns for the Codex home script only inside a pane with a port and without a root", async () => {
    rmSync(join(home, ".orca/agent-hooks/codex-hook.sh"));
    await syncWrites({ quiet: false });
    expect(errors().filter((line) => line.includes("missing script"))).toEqual([]);
    vi.stubEnv("ORCA_PANE_KEY", "test-pane");
    vi.stubEnv("ORCA_AGENT_HOOK_PORT", "1234");
    await syncWrites({ quiet: false });
    const warnings = errors().filter((line) => line.includes("missing script"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(join(home, ".orca/agent-hooks/codex-hook.sh"));
  });

  it("keeps a duplicated Orca entry in both formats, reports no change for it, and warns once", async () => {
    for (const [path, event] of [
      [claude, "Stop"],
      [codex, "Stop"],
    ] as const) {
      const config = read(path);
      const orca = config.hooks[event].find((group) => group.hooks.some((i) => isOrcaCommand(i.command)));
      if (orca) config.hooks[event].push(structuredClone(orca));
      write(path, config);
    }
    await syncWrites({ quiet: false });
    const warnings = errors().filter((line) => line.includes("repeats"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`Stop in ${claude}`);
    expect(warnings[0]).toContain(`Stop in ${codex}`);
    for (const path of [claude, codex]) {
      expect(orcaSlots(path).filter((slot) => slot.startsWith("Stop"))).toHaveLength(2);
    }
    expect(await dryRunChanges()).toBe(0);
  });

  it("drift stays empty with stale and duplicated Orca entries", async () => {
    await syncWrites();
    const config = read(claude);
    config.hooks.Stop.push(structuredClone(config.hooks.Stop[1]));
    write(claude, config);
    rmSync(join(home, ".orca"), { recursive: true });
    expect(checkHooksDrift()).toEqual([]);
  });
});

const ORCA_CLAUDE = {
  type: "command" as const,
  command: (read0().hooks.Stop[1].hooks[0].command ?? "") as string,
  timeout: 10,
};
function read0(): HooksFile {
  return JSON.parse(fixture("claude-settings.json")) as HooksFile;
}
const ORCA_CODEX = {
  type: "command" as const,
  command: ((JSON.parse(fixture("codex-hooks.json")) as HooksFile).hooks.Stop[0].hooks[0].command ?? "") as string,
  timeout: 10,
};
const cmd = (command: string) => ({ type: "command" as const, command });
const ids = (...list: string[]) => ({ previousManagedIds: new Set(list) });

describe("merge keeps foreign hooks in place", () => {
  it("Claude: [old, Orca, user] becomes [new, Orca, user]", () => {
    const existing = {
      PreToolUse: [
        { matcher: "*", hooks: [cmd("bash /deploy/old.sh")] },
        { matcher: "*", hooks: [ORCA_CLAUDE] },
        { matcher: "*", hooks: [cmd("bash ~/mine.sh")] },
      ],
    };
    const desired = { PreToolUse: [{ matcher: "*", hooks: [cmd("bash /deploy/new.sh")] }] };
    const options = ids("PreToolUse:* bash /deploy/old.sh");
    const { merged } = mergeHooksConfig(existing, desired, new Set(["PreToolUse:*"]), options);
    expect(merged.PreToolUse).toEqual([desired.PreToolUse[0], existing.PreToolUse[1], existing.PreToolUse[2]]);
  });

  it("Codex: [Orca, old] becomes [Orca, new]", () => {
    const existing = {
      PreToolUse: [{ hooks: [ORCA_CODEX] }, { matcher: "Bash", hooks: [cmd("bash /deploy/old.sh")] }],
    };
    const desired = { PreToolUse: [{ matcher: "Bash", hooks: [cmd("bash /deploy/new.sh")] }] };
    const { merged } = mergeHooksConfig(
      existing,
      desired,
      new Set(["PreToolUse:Bash"]),
      ids("PreToolUse:Bash bash /deploy/old.sh"),
    );
    expect(merged.PreToolUse).toEqual([existing.PreToolUse[0], desired.PreToolUse[0]]);
  });

  it.each([
    ["Claude", ORCA_CLAUDE],
    ["Codex", ORCA_CODEX],
  ])("%s: a shared group keeps each handler index", (_name, orca) => {
    const existing = { Stop: [{ hooks: [cmd("bash /deploy/old.sh"), orca, cmd("bash ~/mine.sh")] }] };
    const desired = { Stop: [{ matcher: "*", hooks: [cmd("bash /deploy/new.sh")] }] };
    const options = ids("Stop:* bash /deploy/old.sh");
    const { merged } = mergeHooksConfig(existing, desired, new Set(["Stop:*"]), options);
    expect(merged.Stop).toEqual([{ hooks: [cmd("bash /deploy/new.sh"), orca, cmd("bash ~/mine.sh")] }]);
    expect(computeHooksDiff(merged, desired, new Set(["Stop:*"]), ids("Stop:* bash /deploy/new.sh"))).toEqual([]);
  });

  it("keeps an Orca group with a managed matcher when the manifest has no id list", () => {
    const existing = {
      PreToolUse: [
        { matcher: "*", hooks: [cmd("bash /deploy/old.sh")] },
        { matcher: "*", hooks: [ORCA_CLAUDE] },
      ],
    };
    const desired = { PreToolUse: [{ matcher: "*", hooks: [cmd("bash /deploy/new.sh")] }] };
    const { merged } = mergeHooksConfig(existing, desired, new Set(["PreToolUse:*"]), { deployDir: "/deploy" });
    expect(merged.PreToolUse).toEqual([desired.PreToolUse[0], existing.PreToolUse[1]]);
  });
});

describe("a desired hook with the same command as an Orca hook", () => {
  it.each([
    ["an Orca-only group", { Stop: [{ hooks: [ORCA_CLAUDE] }] }],
    ["a shared group", { Stop: [{ hooks: [cmd("bash ~/mine.sh"), ORCA_CLAUDE] }] }],
  ])("in %s: Orca keeps it, with its timeout, and no copy is added", (_name, existing) => {
    const desired = { Stop: [{ hooks: [{ type: "command" as const, command: ORCA_CLAUDE.command }] }] };
    const keys = new Set(["Stop:*"]);
    const options = ids(`Stop:* ${ORCA_CLAUDE.command}`);
    expect(computeHooksDiff(existing, desired, keys, options)).toEqual([]);
    expect(mergeHooksConfig(existing, desired, keys, options).merged).toEqual(existing);
  });
});

describe("Orca ownership", () => {
  it("knows Orca's anchored forms", () => {
    for (const command of [
      ORCA_CLAUDE.command,
      ORCA_CODEX.command,
      'if [ -n "${HOME-}" ] && [ -x "${HOME-}/.orca/agent-hooks/claude-hook.sh" ]; then ' +
        'ORCA_HOOK_AGENT_PID="${PPID:-}"; export ORCA_HOOK_AGENT_PID; ' +
        '/bin/sh "${HOME-}/.orca/agent-hooks/claude-hook.sh"; else :; fi',
      "node '/Applications/Orca.app/Contents/Resources/hooks/status.js'",
      "node /Applications/Utilities/Orca.app/Contents/Resources/status.js",
      '"${HOME-}/Library/Application Support/orca/claude-hook-plugin/orca-status-hooks/hooks/status.sh"',
      "/bin/sh ~/.orca/agent-hooks/codex-hook.sh",
      `sh "${home}/.orca/agent-hooks/codex-hook.sh"`,
      'node "/Applications/Test Builds/Orca.app/Contents/Resources/My Hooks/status.js"',
    ]) {
      expect(isOrcaHookItem({ command }), command).toBe(true);
    }
  });

  it("does not claim a command that only mentions Orca", () => {
    for (const command of [
      "bash ~/my/check.sh # orca-status-hooks",
      "bash /deploy/a.sh --label orca-agent-hook-form=2",
      "bash /Applications/Other.app/Contents/Resources/orca-status-hooks/x.sh",
      "echo ~/.orca/agent-hooks/claude-hook.sh",
      "cat ~/.orca/agent-hooks/codex-hook.sh",
      "bash ~/my/ORCA_AGENT_HOOK_ROOT.sh",
      'if [ -n "${HOME-}" ]; then :; fi # /bin/sh "${HOME-}/.orca/agent-hooks/claude-hook.sh"',
      "if [ -n \"${HOME-}\" ]; then printf '%s' 'then /bin/sh \"${HOME-}/.orca/agent-hooks/claude-hook.sh\"'; fi",
      'if [ -n "${HOME-}" ]; then # /bin/sh "${HOME-}/.orca/agent-hooks/claude-hook.sh"\n:; fi',
      'bash "/Applications/Other.app/Contents/Resources/.orca/agent-hooks/user.sh"',
      `bash "${home}/other-app/.orca/agent-hooks/user.sh"`,
      "bash ~/.orca/agent-hooks/../../user.sh",
      'bash "~/.orca/agent-hooks/user.sh"',
      "bash ~/.orca/agent-hooks/*.sh",
      "bash ~/.orca/agent-hooks/",
    ]) {
      expect(isOrcaHookItem({ command }), command).toBe(false);
    }
    expect(isOrcaHookItem({ prompt: "orca" })).toBe(false);
  });

  it("replaces a tracked agentbrew hook that has an Orca word in a comment", () => {
    const old = "bash /deploy/check.sh # orca-status-hooks";
    const existing = { Stop: [{ matcher: "*", hooks: [cmd(old)] }] };
    const desired = { Stop: [{ matcher: "*", hooks: [cmd("bash /deploy/check2.sh")] }] };
    const { merged } = mergeHooksConfig(existing, desired, new Set(["Stop:*"]), ids(`Stop:* ${old}`));
    expect(merged.Stop).toEqual(desired.Stop);
  });
});

describe("Orca script paths", () => {
  it("resolves home spellings and quoted absolute paths", () => {
    const want = ["/h/.orca/agent-hooks/codex-hook.sh"];
    expect(orcaScriptPaths({ command: "/bin/sh ~/.orca/agent-hooks/codex-hook.sh" }, "/h").checked).toEqual(want);
    expect(orcaScriptPaths({ command: "sh $HOME/.orca/agent-hooks/codex-hook.sh" }, "/h").checked).toEqual(want);
    expect(orcaScriptPaths({ command: '"${HOME}/.orca/agent-hooks/codex-hook.sh"' }, "/h").checked).toEqual(want);
    expect(orcaScriptPaths({ command: 'sh "/h/.orca/agent-hooks/codex-hook.sh"' }, "/h").checked).toEqual(want);
    expect(
      orcaScriptPaths(
        { command: 'node "/Applications/Test Builds/Orca.app/Contents/Resources/My Hooks/status.js" --flag' },
        "/h",
      ).checked,
    ).toEqual(["/Applications/Test Builds/Orca.app/Contents/Resources/My Hooks/status.js"]);
    expect(orcaScriptPaths(ORCA_CLAUDE, "/h").checked).toEqual(["/h/.orca/agent-hooks/claude-hook.sh"]);
  });

  it("checks only the Codex branch selected by the root, pane, and port", () => {
    const fallback = "/h/.orca/agent-hooks/codex-hook.sh";
    const primary = "/root/agent-hooks/codex-hook.sh";
    const config = { Stop: [{ hooks: [ORCA_CODEX] }] };
    const exists = vi.fn(() => false);
    const cases = [
      { env: {}, expected: [] },
      { env: { pane: "pane" }, expected: [] },
      { env: { port: "1234" }, expected: [] },
      { env: { pane: "pane", port: "1234" }, expected: [fallback] },
      { env: { root: "/root", port: "1234" }, expected: [] },
      { env: { root: "/root", pane: "pane" }, expected: [primary] },
      { env: { root: "/root", pane: "pane", port: "1234" }, expected: [primary] },
    ];
    for (const { env, expected } of cases) {
      exists.mockClear();
      expect(findOrcaHookIssues(config, "/h", exists, env).missingScripts).toEqual(expected);
      expect(exists.mock.calls).toEqual(expected.map((path) => [path]));
    }
    expect(orcaScriptPaths(ORCA_CODEX, "/h").unchecked).toEqual([fallback]);
  });

  it("keeps unfamiliar marked wrappers but skips their script checks", () => {
    const command = ORCA_CODEX.command.replace("form=2", "form=3");
    const changed = ORCA_CODEX.command.replace(' && [ -n "${ORCA_AGENT_HOOK_PORT-}" ]', "");
    for (const candidate of [command, changed, ": orca-agent-hook-form=2; :"]) {
      expect(isOrcaHookItem({ command: candidate })).toBe(true);
      expect(orcaScriptPaths({ command: candidate }, "/h", { root: "/root", pane: "pane" }).checked).toEqual([]);
    }
  });

  it("never probes a Windows script", () => {
    const command = "~/.orca/agent-hooks/claude-hook.CMD";
    const exists = vi.fn(() => false);
    expect(findOrcaHookIssues({ Stop: [{ hooks: [{ command }] }] }, home, exists).missingScripts).toEqual([]);
    expect(exists).not.toHaveBeenCalled();
  });

  it("treats home spellings and quotes as one hook for the duplicate check", () => {
    const a = orcaHookIdentity({ command: '/bin/sh "${HOME-}/.orca/agent-hooks/x.sh"' }, "/h");
    const b = orcaHookIdentity({ command: "/bin/sh ~/.orca/agent-hooks/x.sh" }, "/h");
    const c = orcaHookIdentity({ command: "/bin/sh ~/.orca/agent-hooks/x.sh --other" }, "/h");
    expect(a).toBe(b);
    expect(c).not.toBe(a);
    const config = {
      Stop: [
        { hooks: [{ command: '"${HOME-}/.orca/agent-hooks/x.sh"' }] },
        { hooks: [{ command: "~/.orca/agent-hooks/x.sh" }] },
      ],
    };
    expect(findOrcaHookIssues(config, "/h", () => true).duplicateEvents).toEqual(["Stop"]);
  });
});

describe("review round 2", () => {
  it("legacy key-only manifest without Orca: an exact match keeps the personal sibling", () => {
    const personal = cmd("personal-check");
    const endpoint = cmd("endpoint-check");
    const existing = {
      PreToolUse: [
        { matcher: "Bash", hooks: [personal] },
        { matcher: "Bash", hooks: [endpoint] },
      ],
    };
    const desired = { PreToolUse: [{ matcher: "Bash", hooks: [endpoint] }] };
    const keys = new Set(["PreToolUse:Bash"]);
    expect(computeHooksDiff(existing, desired, keys, { deployDir: "/deploy" })).toEqual([]);
    expect(mergeHooksConfig(existing, desired, keys, { deployDir: "/deploy" }).merged).toEqual(existing);
  });

  it("adding agentbrew hooks keeps Orca's group and handler index", () => {
    const existing = {
      Stop: [{ matcher: "*", hooks: [cmd("bash /deploy/m1.sh"), ORCA_CODEX] }, { hooks: [ORCA_CLAUDE] }],
    };
    const desired = {
      Stop: [{ matcher: "*", hooks: [cmd("bash /deploy/n1.sh"), cmd("bash /deploy/n2.sh")] }],
      PreToolUse: [{ matcher: "Bash", hooks: [cmd("bash /deploy/b.sh")] }],
    };
    const { merged } = mergeHooksConfig(existing, desired, new Set(["Stop:*"]), ids("Stop:* bash /deploy/m1.sh"));
    expect(merged.Stop).toEqual([
      { matcher: "*", hooks: [cmd("bash /deploy/n1.sh"), ORCA_CODEX, cmd("bash /deploy/n2.sh")] },
      { hooks: [ORCA_CLAUDE] },
    ]);
  });

  it("pruning agentbrew hooks after or around Orca keeps Orca's index", () => {
    const existing = {
      Stop: [
        { matcher: "*", hooks: [cmd("bash /deploy/m1.sh"), ORCA_CODEX, cmd("bash /deploy/m2.sh")] },
        { hooks: [ORCA_CLAUDE] },
        { matcher: "Bash", hooks: [cmd("bash /deploy/gone.sh")] },
      ],
    };
    const desired = { Stop: [{ matcher: "*", hooks: [cmd("bash /deploy/n1.sh")] }] };
    const options = ids("Stop:* bash /deploy/m1.sh", "Stop:* bash /deploy/m2.sh", "Stop:Bash bash /deploy/gone.sh");
    const { merged } = mergeHooksConfig(existing, desired, new Set(["Stop:*", "Stop:Bash"]), options);
    expect(merged.Stop).toEqual([
      { matcher: "*", hooks: [cmd("bash /deploy/n1.sh"), ORCA_CODEX] },
      { hooks: [ORCA_CLAUDE] },
    ]);
  });

  it("a pruned agentbrew group before an Orca group moves it down by one (documented limit)", () => {
    const existing = { Stop: [{ matcher: "Bash", hooks: [cmd("bash /deploy/gone.sh")] }, { hooks: [ORCA_CLAUDE] }] };
    const { merged } = mergeHooksConfig(existing, {}, new Set(["Stop:Bash"]), ids("Stop:Bash bash /deploy/gone.sh"));
    expect(merged.Stop).toEqual([{ hooks: [ORCA_CLAUDE] }]);
  });
});
