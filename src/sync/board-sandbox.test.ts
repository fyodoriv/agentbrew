import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import TOML from "@iarna/toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Manifest } from "../manifest.js";
import { expandHome } from "../utils.js";
import { type BoardSandboxTarget, boardTrialActive, syncBoardSandbox } from "./board-sandbox.js";

const FOLDER = "/h/.agent-board";
let dir: string;
let claude: BoardSandboxTarget;
let codex: BoardSandboxTarget;
let manifest: Manifest;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "board-sandbox-"));
  claude = { kind: "claude", path: join(dir, "settings.json") };
  codex = { kind: "codex", path: join(dir, "config.toml") };
  manifest = { hashes: {} };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const read = (target: BoardSandboxTarget) => readFileSync(target.path, "utf-8");
const sync = (active: boolean, targets = [claude, codex], dryRun = false) =>
  syncBoardSandbox({ targets, manifest, dryRun, active, folder: FOLDER }).map((result) => result.action);

describe("syncBoardSandbox", () => {
  it("does nothing for a user who never turned the trial on", () => {
    writeFileSync(codex.path, "model = 'x'\n");
    expect(sync(false)).toEqual([]);
    expect(read(codex)).toBe("model = 'x'\n");
    expect(existsSync(claude.path)).toBe(false);
  });

  it("adds one writable folder, and nothing else, then removes exactly that", () => {
    const settings = `${JSON.stringify({ sandbox: { enabled: true, network: { allowUnixSockets: ["/s"] } } }, null, 2)}\n`;
    const config =
      '# mine\nsandbox_mode = "workspace-write"\n\n[sandbox_workspace_write]\nnetwork_access = true\n\n[tui]\na = 1\n';
    writeFileSync(claude.path, settings);
    writeFileSync(codex.path, config);

    expect(sync(true)).toEqual(["added", "added"]);
    expect(JSON.parse(read(claude)).sandbox).toEqual({
      enabled: true,
      network: { allowUnixSockets: ["/s"] },
      filesystem: { allowWrite: [FOLDER] },
    });
    expect((TOML.parse(read(codex)) as any).sandbox_workspace_write).toEqual({
      writable_roots: [FOLDER],
      network_access: true,
    });
    expect(sync(true)).toEqual(["unchanged", "unchanged"]);

    expect(sync(false)).toEqual(["removed", "removed"]);
    expect(read(claude)).toBe(settings);
    expect(read(codex)).toBe(config);
    expect(manifest.managedBoardSandbox).toBeUndefined();
  });

  it.each([
    ["no config file", null],
    ["no sandbox table", 'model = "x"\n'],
  ])("writes its own table with %s and takes it away again", (_name, config) => {
    if (config !== null) writeFileSync(codex.path, config);
    expect(sync(true, [codex])).toEqual(["added"]);
    expect((TOML.parse(read(codex)) as any).sandbox_workspace_write.writable_roots).toEqual([FOLDER]);
    expect(sync(false, [codex])).toEqual(["removed"]);
    expect(read(codex)).toBe(config ?? "");
  });

  it("keeps the user's own writable folders", () => {
    const config = '[sandbox_workspace_write]\nwritable_roots = [\n  "/mine",\n]\n';
    writeFileSync(codex.path, config);
    sync(true, [codex]);
    expect((TOML.parse(read(codex)) as any).sandbox_workspace_write.writable_roots).toEqual([FOLDER, "/mine"]);
    sync(false, [codex]);
    expect(read(codex)).toBe(config);
  });

  it.each([
    ["first", [FOLDER, "/a", "/b"]],
    ["in the middle", ["/a", FOLDER, "/b"]],
    ["last", ["/a", "/b", FOLDER]],
  ])("removes its folder from a list on many lines when it is %s", (_name, roots) => {
    sync(true, [codex]);
    const lines = roots.map((root) => `  "${root}",`).join("\n");
    writeFileSync(codex.path, `[sandbox_workspace_write]\nwritable_roots = [\n${lines}\n]\n`);
    expect(sync(false, [codex])).toEqual(["removed"]);
    expect(read(codex)).toBe('[sandbox_workspace_write]\nwritable_roots = [\n  "/a",\n  "/b",\n]\n');
  });

  it("removes its folder after an editor trimmed the space behind its comma", () => {
    const folder = "/Users/x/.agent-board";
    writeFileSync(codex.path, `[sandbox_workspace_write]\nwritable_roots = [\n  "${folder}",\n  "/mine",\n]\n`);
    manifest.managedBoardSandbox = [codex.path];
    const [result] = syncBoardSandbox({ targets: [codex], manifest, dryRun: false, active: false, folder });
    expect(result?.action).toBe("removed");
    expect(read(codex)).toBe('[sandbox_workspace_write]\nwritable_roots = [\n  "/mine",\n]\n');
  });

  it.each([
    [`["/mine", "${FOLDER}"]`, '["/mine"]'],
    [`["${FOLDER}"]`, "[]"],
  ])("removes its folder from the one-line list %s", (before, after) => {
    writeFileSync(codex.path, `[sandbox_workspace_write]\nwritable_roots = ${before}\n`);
    manifest.managedBoardSandbox = [codex.path];
    expect(sync(false, [codex])).toEqual(["removed"]);
    expect(read(codex)).toBe(`[sandbox_workspace_write]\nwritable_roots = ${after}\n`);
  });

  it("says when it cannot remove its folder, and tries again next time", () => {
    sync(true, [codex]);
    writeFileSync(codex.path, "broken = [");
    expect(sync(false, [codex])).toEqual(["not-removed"]);
    expect(manifest.managedBoardSandbox).toEqual([codex.path]);
  });

  it("leaves a folder the user added, and does not add back one the user removed", () => {
    writeFileSync(claude.path, JSON.stringify({ sandbox: { filesystem: { allowWrite: [FOLDER] } } }));
    expect(sync(true, [claude])).toEqual(["unchanged"]);
    expect(sync(false, [claude])).toEqual([]);

    writeFileSync(claude.path, "{}");
    sync(true, [claude]);
    writeFileSync(claude.path, "{}");
    expect(sync(true, [claude])).toEqual(["kept-user"]);
    expect(read(claude)).toBe("{}");
  });

  it("skips permission profiles, broken files and a dry run without writing", () => {
    writeFileSync(codex.path, 'default_permissions = "mine"\n');
    writeFileSync(claude.path, "{ broken");
    expect(sync(true)).toEqual(["skipped", "skipped"]);
    expect(read(codex)).toBe('default_permissions = "mine"\n');
    writeFileSync(codex.path, "");
    expect(sync(true, [codex], true)).toEqual(["added"]);
    expect(read(codex)).toBe("");
  });
});

describe("boardTrialActive", () => {
  it("is true only with a start and no stop", () => {
    const state = expandHome("~/.config/agentbrew/agent-board/state.json");
    expect(boardTrialActive()).toBe(false);
    mkdirSync(join(state, ".."), { recursive: true });
    writeFileSync(state, '{"startedAt":"2026-12-24T00:00:00Z"}');
    expect(boardTrialActive()).toBe(true);
    writeFileSync(state, '{"startedAt":"2026-12-24T00:00:00Z","stoppedAt":"2026-12-25T00:00:00Z"}');
    expect(boardTrialActive()).toBe(false);
    rmSync(state);
  });
});
