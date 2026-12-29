/**
 * Lets sandboxed Claude Code and Codex commands write to the agent board
 * folder (docs/agent-board.md), and to nothing else new.
 *
 * The folder is added only while the board is on (its state.json), and only
 * what agentbrew added is removed when it goes off. No network change and no
 * wider permission. An entry the user removed stays removed until the board
 * is turned off and on again. A settings file that cannot be read or edited safely is left alone.
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import TOML from "@iarna/toml";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { withCodexConfigLock } from "../core/codex-config-lock.js";
import { existingText, jsonTextFor } from "../core/json-text-edit.js";
import { logSkipped } from "../core/logger.js";
import type { Manifest } from "../manifest.js";
import { expandHome } from "../utils.js";
import { getOrcaCodexHomes } from "./orca-codex-homes.js";

const MARK = "# agentbrew agent-board";

export type BoardSandboxAction = "added" | "removed" | "unchanged" | "kept-user" | "skipped" | "not-removed";

export const boardFolder = (): string => expandHome("~/.agent-board");

/** The board is on when its state file has a start and no stop. */
export function boardTrialActive(): boolean {
  const path = expandHome("~/.config/agentbrew/agent-board/state.json");
  try {
    if (!existsSync(path)) return false;
    const state = JSON.parse(readFileSync(path, "utf-8"));
    return typeof state?.startedAt === "string" && !state.stoppedAt;
  } catch (e) {
    logSkipped("sync/board-sandbox/state", e);
    return false;
  }
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function setOrDelete(object: Json, key: string, value: unknown, empty: boolean): void {
  if (empty) delete object[key];
  else object[key] = value;
}

/** The new settings.json text, or the action when nothing is to be written. */
function editClaude(text: string, path: string, folder: string, add: boolean): string | BoardSandboxAction {
  const settings: unknown = text.trim() ? JSON.parse(text) : {};
  if (!isRecord(settings)) return "skipped";
  const sandbox = settings.sandbox ?? {};
  if (!isRecord(sandbox)) return "skipped";
  const filesystem = sandbox.filesystem ?? {};
  if (!isRecord(filesystem)) return "skipped";
  const list = filesystem.allowWrite ?? [];
  if (!Array.isArray(list)) return "skipped";
  if (add === list.includes(folder)) return "unchanged";
  const next = add ? [...list, folder] : list.filter((entry) => entry !== folder);
  setOrDelete(filesystem, "allowWrite", next, next.length === 0);
  setOrDelete(sandbox, "filesystem", filesystem, Object.keys(filesystem).length === 0);
  setOrDelete(settings, "sandbox", sandbox, Object.keys(sandbox).length === 0);
  return jsonTextFor(existingText(path), settings);
}

function withoutRoots(config: Json): string {
  const copy = structuredClone(config);
  const table = copy.sandbox_workspace_write;
  if (isRecord(table)) delete table.writable_roots;
  if (isRecord(table) && Object.keys(table).length === 0) delete copy.sandbox_workspace_write;
  return JSON.stringify(copy);
}

function addRoot(text: string, folder: string, hasList: boolean): string {
  const entry = JSON.stringify(folder);
  if (hasList) return text.replace(/^([ \t]*writable_roots[ \t]*=[ \t]*\[)/m, (start) => `${start}${entry}, `);
  const line = `writable_roots = [${entry}] ${MARK}`;
  const header = /^[ \t]*\[sandbox_workspace_write\][^\n]*$/m;
  if (header.test(text)) return text.replace(header, (found) => `${found}\n${line}`);
  const gap = text === "" || text.endsWith("\n") ? "" : "\n";
  return `${text}${gap}[sandbox_workspace_write] ${MARK}\n${line}\n`;
}

/** Drop one entry of a writable_roots list, on one line or many, with its comma and space. */
function dropEntry(list: string, entry: string): string {
  const quoted = entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // An entry on its own line goes with the line.
  const ownLine = new RegExp(`\\r?\\n[ \\t]*${quoted}[ \\t]*,?[ \\t]*(?=\\r?\\n)`);
  if (ownLine.test(list)) return list.replace(ownLine, "");
  // Exactly what sync wrote goes first, so the rest of the list keeps its bytes.
  if (list.includes(`${entry}, `)) return list.replace(`${entry}, `, "");
  const withNext = new RegExp(`${quoted}[ \\t]*,\\s*`);
  if (withNext.test(list)) return list.replace(withNext, "");
  return list.replace(new RegExp(`(,\\s*)?${quoted}`), "");
}

function removeRoot(text: string, folder: string): string {
  const entry = JSON.stringify(folder);
  const own = `writable_roots = [${entry}] ${MARK}\n`;
  if (!text.includes(own)) {
    return text.replace(/^[ \t]*writable_roots[ \t]*=[ \t]*\[[^\]]*\]/m, (list) => dropEntry(list, entry));
  }
  // The table header agentbrew wrote goes too when nothing else is left under it.
  const emptyTable = new RegExp(`^\\[sandbox_workspace_write\\] ${MARK}\\n(?=\\s*(\\[|$(?![\\s\\S])))`, "m");
  return text.replace(own, "").replace(emptyTable, "");
}

/** The new config.toml text, or the action when nothing is to be written. */
function editCodex(text: string, folder: string, add: boolean): string | BoardSandboxAction {
  const config = TOML.parse(text) as Json;
  // Permission profiles do not compose with sandbox_workspace_write.
  if (add && config.default_permissions !== undefined && config.sandbox_mode === undefined) return "skipped";
  const table = config.sandbox_workspace_write;
  const roots = isRecord(table) ? table.writable_roots : undefined;
  if (roots !== undefined && !Array.isArray(roots)) return "skipped";
  const has = Array.isArray(roots) && (roots as unknown[]).includes(folder);
  if (add === has) return "unchanged";
  const next = add ? addRoot(text, folder, roots !== undefined) : removeRoot(text, folder);
  const parsed = TOML.parse(next) as Json;
  const written = parsed.sandbox_workspace_write;
  const after = isRecord(written) ? written.writable_roots : undefined;
  const present = Array.isArray(after) && (after as unknown[]).includes(folder);
  return present === add && withoutRoots(parsed) === withoutRoots(config) ? next : "skipped";
}

export interface BoardSandboxTarget {
  kind: "claude" | "codex";
  path: string;
}

/** Claude Code's settings file, and config.toml of every Codex home on this machine. */
export function boardSandboxTargets(
  claudeSettings: string | undefined,
  excluded: ReadonlySet<string>,
): BoardSandboxTarget[] {
  const targets: BoardSandboxTarget[] = claudeSettings ? [{ kind: "claude", path: claudeSettings }] : [];
  if (excluded.has("codex")) return targets;
  const homes = [expandHome("~/.codex"), ...getOrcaCodexHomes().map((home) => home.path)];
  const codex = homes
    .filter((home) => lstatSync(home, { throwIfNoEntry: false })?.isDirectory())
    .map((home) => ({ kind: "codex" as const, path: join(home, "config.toml") }));
  return [...targets, ...codex];
}

/** Bring one settings file in line with the board, and write it unless this is a dry run. */
function syncOne(
  target: BoardSandboxTarget,
  state: { active: boolean; folder: string; added: boolean; dryRun: boolean },
): BoardSandboxAction {
  const update = (): BoardSandboxAction => {
    const { active, folder, added, dryRun } = state;
    const text = existsSync(target.path) ? readFileSync(target.path, "utf-8") : "";
    const next =
      target.kind === "claude" ? editClaude(text, target.path, folder, active) : editCodex(text, folder, active);
    if (next === "unchanged" || next === "skipped") return next;
    // Added once and gone now: the user removed it.
    if (active && added) return "kept-user";
    if (!dryRun) writeFileAtomicSync(target.path, next, "utf-8");
    return active ? "added" : "removed";
  };
  try {
    return target.kind === "codex" && !state.dryRun ? withCodexConfigLock(target.path, update) : update();
  } catch (e) {
    logSkipped("sync/board-sandbox/edit", e);
    return "skipped";
  }
}

export function syncBoardSandbox(options: {
  targets: BoardSandboxTarget[];
  manifest: Manifest;
  dryRun: boolean;
  active?: boolean;
  folder?: string;
}): Array<BoardSandboxTarget & { action: BoardSandboxAction }> {
  const { targets, manifest, dryRun, active = boardTrialActive(), folder = boardFolder() } = options;
  const managed = new Set(manifest.managedBoardSandbox ?? []);
  // With the board off, only a file agentbrew changed is looked at again.
  const results = targets
    .filter((target) => active || managed.has(target.path))
    .map((target) => {
      let action = syncOne(target, { active, folder, added: managed.has(target.path), dryRun });
      if (!active && action === "skipped") action = "not-removed";
      if (action === "added") managed.add(target.path);
      if (!active && action !== "not-removed") managed.delete(target.path);
      return { ...target, action };
    });
  if (!dryRun) manifest.managedBoardSandbox = managed.size > 0 ? [...managed] : undefined;
  return results;
}
