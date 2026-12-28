import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { detectAgents } from "./agents.js";
import { saveState } from "./state.js";
import { getAllSourceCommands, getCommandsDir } from "./sync/command-sync.js";
import { buildSyncModules } from "./sync-runner.js";

beforeAll(() => {
  const root = join(homedir(), "fixture");
  vi.stubEnv("AGENTBREW_DIR", root);
  cpSync(join(import.meta.dirname, "../templates"), join(root, "templates"), { recursive: true });
  mkdirSync(join(homedir(), ".claude"));
  const source = join(root, "preview.md");
  writeFileSync(source, "Preview this command.\n");
  const agents = detectAgents()
    .filter((agent) => agent.name === "claude-code")
    .map(({ commandTransform, ...agent }) => agent);
  saveState({ catalogVersion: "fixture", agents, commandSourceDirs: [{ label: "fixture", path: source }] });
  expect(existsSync(getCommandsDir())).toBe(false);
});

afterAll(() => vi.unstubAllEnvs());

function paths() {
  return readdirSync(homedir(), { recursive: true }).sort();
}

for (const module of buildSyncModules({ dryRun: true, quiet: true, prune: true })) {
  it(`previews ${module.name} without changing files or folders`, async () => {
    const before = paths();
    await module.fn();
    if (module.name === "commands") {
      expect(existsSync(getCommandsDir())).toBe(false);
      expect(getAllSourceCommands()).toContainEqual(expect.objectContaining({ filename: "preview.md" }));
    }
    expect(paths()).toEqual(before);
  });
}
