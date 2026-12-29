/**
 * Which MCP config entries agentbrew wrote, per app (#3084).
 *
 * agentbrew changes or removes an entry only when it can show that it wrote it
 * there: the saved content hash of `<app>/<name>` equals the entry. An entry
 * that holds nothing beyond what agentbrew would write now is taken over.
 *
 * Post-sync sweeps can rewrite owned entries. `commit()` hashes their final
 * versions but keeps the old hash for any write refused during this run.
 */
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { logSkipped } from "../core/logger.js";
import { contentHash, loadManifest, type Manifest } from "../manifest.js";
import { getAdapter } from "../mcp/adapters.js";
import type { SweepGate } from "../mcp/catalog-pin-sweep.js";
import { toCanonical } from "../mcp/env-vars.js";
import { MCPM_PREFIX } from "../mcp/mcpm-hygiene.js";
import type { AgentBrewState, AgentConfig, McpServer } from "../types.js";
import { expandHome } from "../utils.js";

type Target = Pick<AgentConfig, "name" | "mcpConfig" | "mcpKey" | "mcpFormat">;
type Entry = Record<string, unknown>;

/** Sync-run scope: one instance per `syncMcpServers` call. */
export interface McpOwnership {
  mayUpdate(target: string, name: string, entry: Entry, desired: Entry): boolean;
  /** A hash of an earlier write is saved. Older receipts then prove nothing. */
  recorded(target: string, name: string): boolean;
  /** agentbrew added this entry, or it holds nothing of a person's. */
  claim(target: string, name: string): void;
  refuse(target: string, name: string): void;
  /** Notes an update left out, with the entry agentbrew would have written. */
  keep(target: string, name: string, wanted?: Entry): void;
  /** True when agentbrew may remove the entry. A refusal of a managed name is reported. */
  mayRemove(target: string, name: string, entry: unknown, expected?: Entry): boolean;
  /** Prune each owned wrapper. Return whether any client had a wrapper. */
  pruneWrappers(name: string): boolean;
  /** Saves the hashes of the files as this run leaves them. */
  commit(): void;
  keptLines(): string[];
}

/** The exact shape `mcpm client edit --add-server` writes. */
export function wrapperEntry(agent: string, name: string, env: McpServer["env"] = {}): Entry {
  const args = ["run", name];
  if (agent !== "goose") return { command: "mcpm", args };
  const label = `${MCPM_PREFIX}${name}`;
  return {
    type: "stdio",
    cmd: "mcpm",
    args,
    name: label,
    enabled: true,
    description: label,
    ...(Object.keys(env).length ? { envs: env } : {}),
  };
}

/** What an entry runs, whatever the placeholder spelling. */
export function launchOf(entry: Entry): string {
  return spelled([entry.command ?? null, entry.args ?? [], entry.url ?? null]);
}

function isRecord(value: unknown): value is Entry {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Placeholder spellings (`${VAR}` and `${VAR:-}`) are the same value. */
function spelled(value: unknown): string {
  const sorted = JSON.stringify(value, (_key, item) =>
    isRecord(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item,
  );
  return toCanonical(sorted ?? "").replaceAll(":-}", "}");
}

/** True when every value of `entry` is also in `wanted`: nothing in it is a person's. */
export function holdsOnly(entry: unknown, wanted: unknown): boolean {
  if (isRecord(entry) && isRecord(wanted)) {
    return Object.entries(entry).every(([key, value]) => holdsOnly(value, wanted[key]));
  }
  return isDeepStrictEqual(entry, wanted) || spelled(entry) === spelled(wanted);
}

/** The entries of one app; undefined when the file cannot be read, so it gets no claim. */
function readEntriesOf(target: Target): Record<string, Entry> | undefined {
  if (!target.mcpConfig) return undefined;
  const path = expandHome(target.mcpConfig);
  if (!existsSync(path)) return {};
  try {
    return getAdapter(target).readEntries(path, target.mcpKey ?? "mcpServers", true);
  } catch (error) {
    logSkipped(`sync/mcp-ownership/read(${target.name})`, error);
    return undefined;
  }
}

/** The record that shows agentbrew wrote this exact entry. */
export function entryRecord(entry: Entry): string {
  return contentHash(spelled(entry));
}

/** Use only the version supplied by the writer. Without a hash, require the complete current shape. */
export function mayRemoveMcpEntry(
  manifest: Manifest,
  target: string,
  name: string,
  entry: unknown,
  expected?: Entry | (() => Entry),
): boolean {
  if (!isRecord(entry)) return false;
  const record = manifest.mcpEntryOwners?.[`${target}/${name}`];
  if (record !== undefined) return record === entryRecord(entry);
  const wrapped = name.startsWith(MCPM_PREFIX) ? name.slice(MCPM_PREFIX.length) : undefined;
  const desired = typeof expected === "function" ? expected() : expected;
  if (target === "goose" && wrapped) {
    if (isDeepStrictEqual(entry, { type: "stdio", cmd: "mcpm", args: ["run", wrapped] })) return true;
    if (isDeepStrictEqual(entry, wrapperEntry(target, wrapped))) return true;
  }
  return isDeepStrictEqual(entry, desired ?? (wrapped && wrapperEntry(target, wrapped)));
}

/** A legacy receipt covers the old launch only. Check the other fields against the desired entry. */
export function mayUpdateMcpEntry(manifest: Manifest, key: string, entry: Entry, desired: Entry): boolean {
  const record = manifest.mcpEntryOwners?.[key];
  if (record !== undefined) return record === entryRecord(entry);
  if (isDeepStrictEqual(entry, desired)) return true;
  const receipt = manifest.directMcpLaunches?.[key];
  if (!receipt || receipt !== contentHash(launchOf(entry))) return false;
  const { command, args, url } = entry;
  return spelled(entry) === spelled({ ...desired, command, args, url });
}

/** An app with no record is not read: nothing in it can be proven. */
function hasRecords(records: Record<string, string> | undefined, target: Target): boolean {
  return Object.keys(records ?? {}).some((key) => key.startsWith(`${target.name}/`));
}

function provenNames(target: Target, manifest: Manifest): Set<string> {
  if (!hasRecords(manifest.mcpEntryOwners, target)) return new Set();
  const entries = Object.entries(readEntriesOf(target) ?? {});
  const proven = entries.filter(([name, entry]) => {
    const key = `${target.name}/${name}`;
    return manifest.mcpEntryOwners?.[key] !== undefined && mayRemoveMcpEntry(manifest, target.name, name, entry);
  });
  return new Set(proven.map(([name]) => name));
}

/** Records of one app follow its file: a rehash for our entries, none for a missing one. */
function saveApp(
  records: Record<string, string>,
  target: Target,
  ours: ReadonlySet<string>,
  refused: ReadonlySet<string>,
): void {
  if (ours.size === 0 && !hasRecords(records, target)) return;
  const entries = readEntriesOf(target);
  if (!entries) return;
  const prefix = `${target.name}/`;
  for (const key of Object.keys(records)) {
    if (key.startsWith(prefix) && !refused.has(key) && !entries[key.slice(prefix.length)]) delete records[key];
  }
  for (const name of ours) {
    const entry = entries[name];
    if (entry) records[`${prefix}${name}`] = entryRecord(entry);
  }
}

/** `persist` is false on a dry run, which must leave the manifest as it is. */
export function createMcpOwnership(
  manifest: Manifest,
  targets: readonly Target[],
  {
    managed,
    persist,
    servers = [],
  }: { managed: ReadonlySet<string>; persist: boolean; servers?: readonly McpServer[] },
): McpOwnership {
  const ours = new Map(targets.map((target) => [target.name, provenNames(target, manifest)]));
  // Later sweeps in this sync must not adopt a version the writer refused to delete.
  const refused = new Set<string>();
  const refuse = (target: string, name: string): void => {
    refused.add(`${target}/${name}`);
    ours.get(target)?.delete(name);
  };
  /** Server name to app to the entry agentbrew wanted there. */
  const kept = new Map<string, Map<string, Entry | undefined>>();
  const claim = (target: string, name: string): void => {
    if (refused.has(`${target}/${name}`)) return;
    ours.set(target, (ours.get(target) ?? new Set()).add(name));
  };
  const keep = (target: string, name: string, wanted?: Entry): void => {
    ours.get(target)?.delete(name);
    const apps = kept.get(name) ?? new Map<string, Entry | undefined>();
    kept.set(name, apps.set(target, wanted ?? apps.get(target)));
  };

  /** A later sweep can bring a kept entry to what agentbrew wants. Then it is no clash. */
  const settle = (target: Target): void => {
    if (![...kept.values()].some((apps) => apps.has(target.name))) return;
    const entries = readEntriesOf(target) ?? {};
    for (const [name, apps] of kept) {
      const wanted = apps.get(target.name);
      if (refused.has(`${target.name}/${name}`)) continue;
      if (!wanted || !entries[name] || !holdsOnly(entries[name], wanted)) continue;
      claim(target.name, name);
      apps.delete(target.name);
    }
  };

  const mayRemove = (target: string, name: string, entry: unknown, expected?: Entry): boolean => {
    const wrapped = name.startsWith(MCPM_PREFIX) ? name.slice(MCPM_PREFIX.length) : undefined;
    const wanted =
      expected ??
      (wrapped
        ? () => wrapperEntry(target, wrapped, servers.find((server) => server.name === wrapped)?.env)
        : undefined);
    const allowed = mayRemoveMcpEntry(manifest, target, name, entry, wanted);
    if (!allowed) {
      refuse(target, name);
      if (managed.has(wrapped ?? name)) keep(target, name);
    }
    return allowed;
  };

  return {
    mayUpdate: (target, name, entry, desired) => mayUpdateMcpEntry(manifest, `${target}/${name}`, entry, desired),
    recorded: (target, name) => manifest.mcpEntryOwners?.[`${target}/${name}`] !== undefined,
    claim,
    refuse,
    keep,
    mayRemove,
    pruneWrappers(name) {
      const wrapper = `${MCPM_PREFIX}${name}`;
      const prune = (target: Target): boolean => {
        if (!target.mcpConfig) return false;
        const path = expandHome(target.mcpConfig);
        const key = target.mcpKey ?? "mcpServers";
        const approve = (current: Entry) => mayRemove(target.name, wrapper, current);
        try {
          const adapter = getAdapter(target);
          const entries = adapter.readEntries(path, key, true);
          if (!Object.hasOwn(entries, wrapper)) return false;
          if (persist) adapter.removeServer(path, wrapper, key, approve);
          else approve(entries[wrapper]);
          return true;
        } catch (error) {
          logSkipped(`sync/mcp-ownership/prune(${target.name})`, error);
          keep(`${target.name} (${path})`, wrapper);
          return false;
        }
      };
      // Visit every app before checking whether any wrapper was found.
      return targets.map(prune).some(Boolean);
    },
    commit() {
      const records = { ...manifest.mcpEntryOwners };
      for (const target of targets) {
        settle(target);
        saveApp(records, target, ours.get(target.name) ?? new Set(), refused);
      }
      // No empty map in a manifest that had none: that alone would cause a save.
      if (persist && (manifest.mcpEntryOwners || Object.keys(records).length > 0)) manifest.mcpEntryOwners = records;
    },
    keptLines: () =>
      [...kept]
        .filter(([, apps]) => apps.size > 0)
        .map(([name, apps]) => {
          const next = [...apps.values()].some(Boolean)
            ? `To give the name to agentbrew, rename or delete "${name}" there, then run agentbrew sync.`
            : `To remove it yourself, delete "${name}" in that app's MCP settings.`;
          return `  MCP "${name}": kept your own entry in ${[...apps.keys()].join(", ")}. ${next}`;
        }),
  };
}

/**
 * A sweep changes an entry that agentbrew wrote, or one that runs what state
 * asks for: then the pin or the flag changes only agentbrew's own launch.
 * agentbrew writes no project entry, so no record covers one.
 */
export function sweepGate(ownership: McpOwnership, managed: ReadonlySet<string>, state: AgentBrewState): SweepGate {
  const servers = Array.isArray(state.mcpServers) ? state.mcpServers : [];
  return (agent, name, entry, nested) => {
    const server = servers.find((candidate) => candidate?.name === name);
    const wanted = server && { command: server.command, args: server.args, url: server.url || undefined };
    if (wanted && launchOf(entry as Record<string, unknown>) === launchOf(wanted)) return true;
    if (!nested) return ownership.mayRemove(agent, name, entry);
    if (managed.has(name)) ownership.keep(agent, name);
    return false;
  };
}

/** Reports check the entry supplied by each sweep, without rereading clients or saving records. */
export function reportSweepOptions(state: AgentBrewState) {
  const manifest = loadManifest();
  const managed = new Set(manifest.managedMcpServers);
  const ownership = createMcpOwnership(manifest, [], { managed, persist: false });
  return { dryRun: true, detected: state.agents, mayChange: sweepGate(ownership, managed, state) };
}
