import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addSource } from "../add-source.js";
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
  manifest.installedCommands = { [target()]: contentHash(recorded) };
  saveManifest(manifest);
}

beforeEach(() => {
  process.exitCode = undefined;
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  rmSync(target(), { force: true });
  rmSync(join(homedir(), ".config", "agentbrew", "manifest.json"), { force: true });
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
    expect(loadManifest().installedCommands?.[target()]).toBe(contentHash(shipped));
    expect(loadManifest().hashes[target()]).toBeUndefined();
    expect(process.exitCode).toBeUndefined();
  });

  it("keeps a copy that the person edited", async () => {
    place("# an older version, edited\n", "# an older version\n");

    await install();

    expect(readFileSync(target(), "utf-8")).toBe("# an older version, edited\n");
    expect(process.exitCode).toBe(1);
  });

  it("gives a person's equal file no record", async () => {
    place(shipped);
    const before = loadManifest().installedCommands?.[target()];

    await install();

    expect(loadManifest().installedCommands?.[target()]).toBe(before);
    expect(process.exitCode).toBeUndefined();
  });

  it("keeps its record when a sync that started earlier saves later", async () => {
    const earlier = loadManifest();

    await install();
    earlier.hashes[join(homedir(), "other.md")] = contentHash("other");
    saveManifest(earlier);

    expect(loadManifest().installedCommands?.[target()]).toBe(contentHash(shipped));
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

describe("addSource with a command", () => {
  it("installs it, keeps it through a sync with prune, and updates it", async () => {
    mkdirSync(join(homedir(), ".config", "opencode"), { recursive: true });
    saveState(defaultState());
    invalidateState();
    const source = mkdtempSync(join(homedir(), "source-"));
    const offered = join(source, "commands", "mine.md");
    mkdirSync(dirname(offered));
    writeFileSync(offered, "# mine v1\n");
    const installed = join(expandHome(COMMANDS_DIR), "mine.md");

    await addSource(source, { command: "mine" });
    await syncCommands({ quiet: true, prune: true });

    expect(readFileSync(installed, "utf-8")).toBe("# mine v1\n");
    const deployed = join(homedir(), ".config", "opencode", "commands", "mine.md");
    expect(readFileSync(deployed, "utf-8")).toBe("# mine v1\n");

    writeFileSync(offered, "# mine v2\n");
    await addSource(source, { command: "mine" });

    expect(readFileSync(installed, "utf-8")).toBe("# mine v2\n");
  });
});
