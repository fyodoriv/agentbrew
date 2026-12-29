import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contentHash, loadManifest, saveManifest } from "../manifest.js";
import { COMMANDS_DIR } from "../paths.js";
import { defaultState, invalidateState, saveState } from "../state.js";
import { syncCommands } from "../sync/command-sync.js";
import { expandHome } from "../utils.js";
import { installCliTool } from "./install-other.js";
import { loadCatalog } from "./types.js";

// Real files in the scratch HOME, and a command set that the catalog ships.
const TOOL = "jenkins-cli";
const shipped = readFileSync(join(import.meta.dirname, "..", "cli-commands", TOOL, "jenkins-log.md"), "utf-8");
const target = () => join(expandHome(COMMANDS_DIR), "jenkins-log.md");

async function install(): Promise<void> {
  const tool = loadCatalog().cli_tools?.find((entry) => entry.name === TOOL);
  if (!tool) throw new Error(`${TOOL} is not in the catalog`);
  await installCliTool(tool);
}

/** The file as it is now, and the content that agentbrew has a record of writing. */
function place(content: string, recorded?: string): void {
  mkdirSync(dirname(target()), { recursive: true });
  writeFileSync(target(), content);
  if (recorded === undefined) return;
  const manifest = loadManifest();
  manifest.hashes[target()] = contentHash(recorded);
  saveManifest(manifest);
}

beforeEach(() => {
  process.exitCode = undefined;
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  rmSync(target(), { force: true });
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe("installCliTool and a command with the same name", () => {
  it("keeps a file that a person wrote, names it and exits with 1", async () => {
    place("# written by hand\n");

    await install();

    expect(readFileSync(target(), "utf-8")).toBe("# written by hand\n");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`Kept your command: ${target()}`));
    expect(process.exitCode).toBe(1);
  });

  it("updates an older copy that nobody changed, and records the new one", async () => {
    place("# an older version\n", "# an older version\n");

    await install();

    expect(readFileSync(target(), "utf-8")).toBe(shipped);
    expect(loadManifest().hashes[target()]).toBe(contentHash(shipped));
    expect(process.exitCode).toBeUndefined();
  });

  it("keeps a copy that the person edited", async () => {
    place("# an older version, edited\n", "# an older version\n");

    await install();

    expect(readFileSync(target(), "utf-8")).toBe("# an older version, edited\n");
    expect(process.exitCode).toBe(1);
  });

  it("stays after a sync with prune, and reaches an agent", async () => {
    mkdirSync(join(homedir(), ".config", "opencode"), { recursive: true });
    saveState(defaultState());
    invalidateState();

    await install();
    await syncCommands({ quiet: true, prune: true });

    expect(readFileSync(target(), "utf-8")).toBe(shipped);
    const deployed = join(homedir(), ".config", "opencode", "commands", "jenkins-log.md");
    expect(readFileSync(deployed, "utf-8")).toBe(shipped);
  });
});
