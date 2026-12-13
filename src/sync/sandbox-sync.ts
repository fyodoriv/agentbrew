/**
 * Lets the `orca` CLI reach the Orca runtime from inside the Claude Code
 * sandbox. Orca listens on a Unix socket in its app-support folder, and the
 * socket name changes on each Orca launch (`o-<pid>-<id>.sock`). On macOS,
 * Claude Code turns each `sandbox.network.allowUnixSockets` entry into a
 * Seatbelt `subpath` rule, so the folder covers every socket name.
 *
 * Ownership rule: sync only adds the folder. It never removes or reorders
 * the user's entries. When agentbrew added the folder once
 * (`manifest.managedSandboxSockets`) and it is gone now, the user removed it,
 * and sync does not add it again. Pure planning plus one synchronous write;
 * no module-scope state.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { existingText, jsonTextFor } from "../core/json-text-edit.js";
import { logSkipped } from "../core/logger.js";
import type { Manifest } from "../manifest.js";
import { expandHome } from "../utils.js";

const ORCA_SOCKET_DIR = "~/Library/Application Support/orca";

export type SandboxSocketAction = "added" | "unchanged" | "kept-user" | "skipped";

/** The Orca socket folder, or null when Orca is not installed on macOS. */
export function orcaSocketDir(platform: NodeJS.Platform = process.platform): string | null {
  // The Linux sandbox cannot allow a socket by path, and Orca keeps no folder there.
  if (platform !== "darwin") return null;
  const dir = expandHome(ORCA_SOCKET_DIR);
  return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ? dir : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Decide what to do with `settings.sandbox`. Never plans a change to a value it cannot read. */
export function planSandboxSockets(sandbox: unknown, managed: readonly string[], dir: string): SandboxSocketAction {
  if (sandbox !== undefined && !isRecord(sandbox)) return "skipped";
  const network = isRecord(sandbox) ? sandbox.network : undefined;
  if (network !== undefined && !isRecord(network)) return "skipped";
  if (isRecord(network) && network.allowAllUnixSockets === true) return "unchanged";
  const sockets = isRecord(network) ? network.allowUnixSockets : undefined;
  if (sockets !== undefined && !Array.isArray(sockets)) return "skipped";
  if (sockets?.includes(dir)) return "unchanged";
  return managed.includes(dir) ? "kept-user" : "added";
}

function readSettings(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
    return isRecord(parsed) ? parsed : null;
  } catch (e) {
    // An unreadable settings file is never rewritten from scratch.
    logSkipped("sync/sandbox-sync/readSettings", e);
    return null;
  }
}

/**
 * Add the Orca socket folder to one Claude Code settings file. Returns the
 * action, or null when Orca is absent or the file cannot be parsed.
 */
export function syncSandboxSockets(options: {
  settingsPath: string;
  manifest: Manifest;
  dryRun: boolean;
  dir?: string | null;
}): SandboxSocketAction | null {
  const dir = options.dir === undefined ? orcaSocketDir() : options.dir;
  if (!dir) return null;
  const settings = readSettings(options.settingsPath);
  if (settings === null) return null;
  const managed = options.manifest.managedSandboxSockets ?? [];
  const action = planSandboxSockets(settings.sandbox, managed, dir);
  if (options.dryRun || action !== "added") return action;
  const sandbox = isRecord(settings.sandbox) ? settings.sandbox : {};
  const network = isRecord(sandbox.network) ? sandbox.network : {};
  const sockets = Array.isArray(network.allowUnixSockets) ? network.allowUnixSockets : [];
  network.allowUnixSockets = [...sockets, dir];
  sandbox.network = network;
  settings.sandbox = sandbox;
  mkdirSync(dirname(options.settingsPath), { recursive: true });
  writeFileAtomicSync(options.settingsPath, jsonTextFor(existingText(options.settingsPath), settings), "utf-8");
  options.manifest.managedSandboxSockets = [...managed.filter((entry) => entry !== dir), dir];
  return action;
}
