import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
writeFileSync(
  join(root, "hooks", "manifest.yaml"),
  `version: 1
hooks:
  - id: sample
    description: Sample check
    event: PreToolUse
    matcher: Bash
    script: checks/sample.sh
    tier: deterministic
    verdict: block
`,
);
const script = "#!/bin/bash\nexit 0\n";
writeFileSync(join(root, "hooks", "checks", "sample.sh"), script);
beforeEach(() => {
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
  writeFileSync(overlay, `version: 1\n${list}: [sample]\n`);
  const warning = expect.stringMatching(new RegExp(`blocking hook.*sample.*${list}`, "i"));
  const logger = { ...createLogger(true), warn: vi.fn() };
  await syncHooks({ dryRun: true }, { logger });
  expect(logger.warn).toHaveBeenCalledWith(warning);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await buildTestProgram(registerOpsCommands).parseAsync(["node", "test", "doctor"]);
    expect(warn).toHaveBeenCalledWith(warning);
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

it("identifies an unknown deploy_only id", () => {
  writeFileSync(overlay, "version: 1\ndeploy_only: [typo]\n");
  expect(() => resolveManifest(root)).toThrow(/deploy_only.*unknown.*typo/);
});

it.each(["disabled", "enabled"])("explains a conflict with %s in one line", (list) => {
  writeFileSync(overlay, `version: 1\ndeploy_only: [sample]\n${list}: [sample]\n`);
  expect(() => resolveManifest(root)).toThrow(new RegExp(`^.*sample.*deploy_only.*${list}.*remove.*$`, "i"));
});
