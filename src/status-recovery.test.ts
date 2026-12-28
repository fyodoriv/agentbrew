import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { beforeAll, expect, it, vi } from "vitest";
import { checkBrokenSymlinks } from "./drift-checks/skills.js";
import { pluginsRoot } from "./plugins/store.js";
import { saveState } from "./state.js";
import { status } from "./status.js";

beforeAll(() => {
  saveState({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
});

async function output() {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await status();
    return stripVTControlCharacters(log.mock.calls.flat().join("\n"));
  } finally {
    log.mockRestore();
  }
}

it("#3123 names the kept plugin folder and prints its exact removal command without deleting it", async () => {
  const kept = join(pluginsRoot(), ".replaced-demo-tool-123-1700000000000");
  mkdirSync(kept, { recursive: true });
  mkdirSync(join(pluginsRoot(), ".replaced-unrelated"));
  symlinkSync(kept, join(pluginsRoot(), ".replaced-link-123-1700000000000"));
  const text = await output();
  expect(text).toContain(`rm -r -- '${kept}'`);
  expect(text).not.toContain(".replaced-unrelated");
  expect(text).not.toContain(".replaced-link");
  expect(existsSync(kept)).toBe(true);
});

it("#3123 names the damaged lock and still reports managed broken links", async () => {
  const home = homedir();
  const skills = join(home, ".claude", "skills");
  mkdirSync(skills, { recursive: true });
  symlinkSync(join(home, ".agents", "skills", "gone"), join(skills, "gone"));
  symlinkSync(join(home, "offline"), join(skills, "personal"));
  const lock = join(home, ".config", "agentbrew", "agentbrew.lock");
  writeFileSync(lock, "plugins: [");
  const details = checkBrokenSymlinks().map((item) => item.detail);
  expect.soft(details).toContain("broken symlink: gone");
  expect(details).not.toContain("broken symlink: personal");
  const text = await output();
  expect(text).toContain(lock);
  expect(text).toContain("broken symlink: gone");
});
