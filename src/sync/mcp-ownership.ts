/**
 * Which MCP config entries agentbrew wrote, per app (#3084).
 *
 * A same-name entry that agentbrew did not write stays. An update that loses
 * nothing from it is safe, so agentbrew takes that entry over silently.
 */
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { logSkipped } from "../core/logger.js";
import type { Manifest } from "../manifest.js";
import { getAdapter } from "../mcp/adapters.js";
import { matchesCatalogPinnedLaunch } from "../mcp/catalog-pin-sweep.js";
import { toCanonical } from "../mcp/env-vars.js";
import { isManagedMemoryServer } from "../memory/enable.js";
import type { AgentConfig, McpServer } from "../types.js";
import { expandHome } from "../utils.js";

type Target = Pick<AgentConfig, "name" | "mcpConfig" | "mcpKey" | "mcpFormat">;

/** Sync-run scope: one instance per `syncMcpServers` call. */
export interface McpOwnership {
  owns(target: string, name: string): boolean;
  /** Notes a kept entry, for one line per name at the end of the sync. */
  keep(target: string, name: string): void;
  /** Records what agentbrew owns in one app after a verified write. */
  record(target: string, written: readonly string[], present: readonly string[]): void;
  keptNames(): ReadonlySet<string>;
  keptLines(): string[];
}

/** A manifest from before the records knows only names. Its entries in the apps of today are agentbrew's. */
function seedOwners(targets: readonly Target[], managed: ReadonlySet<string>): Record<string, string[]> {
  const owners: Record<string, string[]> = {};
  for (const target of targets) {
    const path = expandHome(target.mcpConfig ?? "");
    if (!target.mcpConfig || !existsSync(path)) continue;
    try {
      const entries = getAdapter(target).readEntries(path, target.mcpKey ?? "mcpServers");
      owners[target.name] = Object.keys(entries).filter((name) => managed.has(name));
    } catch (error) {
      // An unreadable file gets no write either.
      logSkipped(`sync/mcp-ownership/seed(${target.name})`, error);
    }
  }
  return owners;
}

/** `persist` is false on a dry run, which must leave the manifest as it is. */
export function createMcpOwnership(manifest: Manifest, targets: readonly Target[], persist: boolean): McpOwnership {
  const owners = {
    ...(manifest.mcpEntryOwners ?? seedOwners(targets, new Set(manifest.managedMcpServers))),
  };
  if (persist) manifest.mcpEntryOwners = owners;
  const kept = new Map<string, Set<string>>();
  return {
    owns: (target, name) => owners[target]?.includes(name) ?? false,
    keep(target, name) {
      kept.set(name, (kept.get(name) ?? new Set()).add(target));
    },
    record(target, written, present) {
      const inFile = new Set(present);
      owners[target] = [...new Set([...(owners[target] ?? []), ...written])].filter((name) => inFile.has(name)).sort();
    },
    keptNames: () => new Set(kept.keys()),
    keptLines: () =>
      [...kept].map(
        ([name, apps]) =>
          `  MCP "${name}": kept your own entry in ${[...apps].join(", ")}. To give the name to agentbrew, rename or delete "${name}" there, then run agentbrew sync.`,
      ),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Placeholder spellings (`${VAR}` and `${VAR:-}`) are the same value. */
const spelled = (value: unknown): string => toCanonical(JSON.stringify(value) ?? "").replaceAll(":-}", "}");

/** True when every value of `before` is still in `after`. */
function survives(before: unknown, after: unknown): boolean {
  if (isRecord(before) && isRecord(after)) {
    return Object.entries(before).every(([key, value]) => survives(value, after[key]));
  }
  return isDeepStrictEqual(before, after) || spelled(before) === spelled(after);
}

/** True when writing `next` over an entry agentbrew did not record takes nothing from a person. */
export function losesNothing(
  existing: Record<string, unknown>,
  next: Record<string, unknown>,
  server: McpServer,
): boolean {
  // The loopback memory daemon is agentbrew's own, so its entry is too.
  if (isManagedMemoryServer(server) && existing.url === server.url) return true;
  // An older catalog pin of the same launch is agentbrew's shape.
  const olderPin =
    existing.command === server.command && matchesCatalogPinnedLaunch(server.command, existing.args, server.args);
  return survives(olderPin ? { ...existing, args: next.args } : existing, next);
}
