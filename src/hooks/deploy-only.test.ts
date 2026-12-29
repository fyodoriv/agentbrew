import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { registerOpsCommands } from "../commands/cli-ops.js";
import { buildTestProgram } from "../commands/test-program.js";
import { createLogger } from "../core/logger.js";
import { checkHooksDrift } from "../drift-checks/hooks.js";
import { saveState } from "../state.js";
import { status } from "../status.js";
import { syncHooks } from "../sync/hooks-sync.js";
import { defaultDeployDir } from "./deploy.js";
import { overlayManifestPath, resolveManifest } from "./manifest.js";

vi.mock("../measure/codex-skills.js", () => ({
  doctorCodexSkills: () => ({ ok: true, message: "skills ready" }),
}));

const root = mkdtempSync(join(tmpdir(), "deploy-only-"));
const overlay = overlayManifestPath();
mkdirSync(dirname(overlay), { recursive: true });
mkdirSync(join(root, "hooks", "checks"), { recursive: true });
function writeChecks(...ids: string[]): void {
  const hooks = ids.map((id) => ({
    id,
    description: "Sample check",
    event: "PreToolUse",
    matcher: "Bash",
    script: "checks/sample.sh",
    tier: "deterministic",
    verdict: "block",
  }));
  writeFileSync(join(root, "hooks", "manifest.yaml"), JSON.stringify({ version: 1, hooks }));
}

const script = "#!/bin/bash\nexit 0\n";
beforeEach(() => {
  writeChecks("sample");
  writeFileSync(join(root, "hooks", "checks", "sample.sh"), script);
  vi.stubEnv("AGENTBREW_REPO_ROOT", root);
  saveState({
    agents: ["claude-code", "codex"].map((name) => ({ name, detected: true, skillsDir: join(root, name, "skills") })),
    catalogVersion: "0.1.0",
  });
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("refuses a missing overlay script and keeps a working installed hook", async () => {
  const settings = join(homedir(), ".claude", "settings.json");
  mkdirSync(dirname(settings), { recursive: true });
  writeFileSync(settings, "{}");
  writeFileSync(
    overlay,
    `version: 1
enabled: [team-note]
hooks:
  - id: team-note
    description: Show a note
    event: SessionStart
    script: checks/team-note.sh
    tier: deterministic
    verdict: warn
`,
  );
  const source = join(dirname(overlay), "checks", "team-note.sh");
  mkdirSync(dirname(source), { recursive: true });
  const run = () => syncHooks({ quiet: true });
  await expect.soft(run()).rejects.toThrow(/team-note\.sh.*missing/i);
  expect.soft(readFileSync(settings, "utf8")).not.toContain("team-note");
  writeFileSync(source, script);
  await run();
  rmSync(source);
  await run();
  expect(readFileSync(settings, "utf8")).toContain("team-note");
  expect(readFileSync(join(defaultDeployDir(), "team-note.sh"), "utf8")).toBe(script);
});

it("keeps a protective hook linked to a working script when the copy fails", async () => {
  writeFileSync(overlay, "version: 1\n");
  const target = join(defaultDeployDir(), "sample.sh");
  const working = join(root, "working.sh");
  await syncHooks({ quiet: true });
  writeFileSync(working, script);
  rmSync(target);
  symlinkSync(working, target);
  const logger = { ...createLogger(true), warn: vi.fn() };
  try {
    await syncHooks({}, { logger });
    expect(logger.warn.mock.calls.flat().join("\n")).toContain("Keeping the installed sample.sh");
    expect(readFileSync(join(homedir(), ".claude", "settings.json"), "utf8")).toContain("sample");
    expect(readlinkSync(target)).toBe(working);
    expect(readFileSync(working, "utf8")).toBe(script);
  } finally {
    rmSync(target, { force: true });
  }
});

it("warns about a self-linked hook and still registers the next hook", async () => {
  writeChecks("sample", "second");
  writeFileSync(overlay, "version: 1\n");
  const target = join(defaultDeployDir(), "sample.sh");
  mkdirSync(dirname(target), { recursive: true });
  rmSync(target, { force: true });
  symlinkSync("sample.sh", target);
  const logger = { ...createLogger(true), warn: vi.fn() };
  try {
    await syncHooks({}, { logger });
    expect(logger.warn.mock.calls.flat().join("\n")).toMatch(/sample\.sh.*link loop.*agentbrew sync --only hooks/);
    const settings = readFileSync(join(homedir(), ".claude", "settings.json"), "utf8");
    expect(settings).not.toContain("sample");
    expect(settings).toContain("second");
    expect(readlinkSync(target)).toBe("sample.sh");
  } finally {
    rmSync(target, { force: true });
  }
});

it("removes the registration and keeps the script through repeated pruning", async () => {
  const settings = [join(homedir(), ".claude", "settings.json"), join(homedir(), ".codex", "hooks.json")];
  for (const path of settings) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{}");
  }
  writeFileSync(overlay, "version: 1\n");
  await syncHooks({ quiet: true });
  for (const path of settings) expect(readFileSync(path, "utf8")).toContain("sample");
  writeFileSync(overlay, "version: 1\ndeploy_only: [sample]\n");
  const updated = script.replace("exit 0", "exit 1");
  writeFileSync(join(root, "hooks", "checks", "sample.sh"), updated);
  for (const prune of [false, true, true]) {
    await syncHooks({ quiet: true, prune });
    for (const path of settings) expect(readFileSync(path, "utf8")).not.toContain("sample");
    expect(readFileSync(join(defaultDeployDir(), "sample.sh"), "utf8")).toBe(updated);
  }
  const stale = () => checkHooksDrift().filter((item) => item.detail.includes("stale deployed hook script: sample"));
  expect(stale()).toHaveLength(0);
  writeFileSync(join(defaultDeployDir(), "sample.sh"), script);
  expect(stale()).toHaveLength(1);
});

it.each(["deploy_only", "disabled"])("warns about blocking hooks in %s during sync and doctor", async (list) => {
  writeChecks("sample", "second");
  writeFileSync(overlay, `version: 1\n${list}: [sample, second]\n`);
  const checkWarnings = (messages: string[]) => {
    const warnings = messages.filter((line) => /blocking hook/i.test(line));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(new RegExp(`^.*${list}.*sample, second.*$`));
  };
  const logger = { ...createLogger(true), warn: vi.fn() };
  await syncHooks({ dryRun: true }, { logger });
  checkWarnings(logger.warn.mock.calls.flat());
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await buildTestProgram(registerOpsCommands).parseAsync(["node", "test", "doctor"]);
    checkWarnings(warn.mock.calls.flat());
  } finally {
    warn.mockRestore();
  }
});

it("names the selected hook in status", async () => {
  writeFileSync(overlay, "version: 1\ndeploy_only: [sample]\n");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await status();
    expect(log.mock.calls.flat().join("\n")).toMatch(/deploy.only.*sample/i);
    log.mockClear();
    await status({ json: true });
    expect(JSON.parse(log.mock.calls[0][0]).deployOnlyHooks).toEqual(["sample"]);
  } finally {
    log.mockRestore();
  }
});

it("warns about retired IDs and still updates the selected script", async () => {
  writeFileSync(overlay, "version: 1\ndeploy_only: [retired, sample]\n");
  const logger = { ...createLogger(true), warn: vi.fn() };
  const updated = script.replace("exit 0", "exit 2");
  writeFileSync(join(root, "hooks", "checks", "sample.sh"), updated);
  await syncHooks({ prune: true }, { logger });
  expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/deploy_only.*unknown.*retired/i));
  expect(resolveManifest(root).deployOnly).toEqual(["sample"]);
  expect(readFileSync(join(defaultDeployDir(), "sample.sh"), "utf8")).toBe(updated);
});

it.each(["disabled", "enabled"])("explains a conflict with %s in one line", (list) => {
  writeFileSync(overlay, `version: 1\ndeploy_only: [sample]\n${list}: [sample]\n`);
  expect(() => resolveManifest(root)).toThrow(new RegExp(`^.*sample.*deploy_only.*${list}.*remove.*$`, "i"));
});
