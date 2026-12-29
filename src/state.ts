import { randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import chalk from "chalk";
import yaml from "js-yaml";
import { sync as writeFileSync } from "write-file-atomic";
import { mergeExclusionOwners } from "./agentfile-exclusions.js";
import { keepNewMcpOwners, mergeMcpOwners } from "./agentfile-mcp-owners.js";
import { withConfigLock } from "./core/codex-config-lock.js";
import { errorMessage } from "./core/errors.js";
import { logSkipped } from "./core/logger.js";
import type { StateIO, StateManager } from "./core/state-manager.js";
import {
  createInMemoryStateManager,
  getStateManager,
  initStateManager,
  migrateState,
  replaceStateManager,
} from "./core/state-manager.js";
import type { AgentBrewState } from "./types.js";

const STATE_DIR = join(homedir(), ".config", "agentbrew");
const STATE_FILE = join(STATE_DIR, "state.yaml");

export function getStatePath(): string {
  return STATE_FILE;
}

export function defaultState(): AgentBrewState {
  return {
    schemaVersion: 1,
    agents: [],
    catalogVersion: "0.1.0",
  };
}

export type StateReadOutcome = { kind: "missing" } | { kind: "loaded"; value: unknown } | { kind: "unavailable" };

function readStateContents(reportErrors: boolean): StateReadOutcome {
  try {
    const content = readFileSync(STATE_FILE, "utf-8");
    return { kind: "loaded", value: yaml.load(content) };
  } catch (error) {
    if (reportErrors) {
      const reason = errorMessage(error);
      console.error(chalk.red(`\n✗ state.yaml is corrupted: ${reason}`));
      console.error(chalk.dim(`  File: ${STATE_FILE}`));
      console.error(chalk.dim(`  Run ${chalk.white("agentbrew init --force")} to reset.\n`));
      process.exitCode = 1;
    }
    return { kind: "unavailable" };
  }
}

/** Read persisted per-user scheduler policy without leaking raw parse/read diagnostics. */
export function readStateForScheduler(): StateReadOutcome {
  try {
    if (!lstatSync(STATE_FILE).isFile()) return { kind: "unavailable" };
  } catch (error) {
    return { kind: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable" };
  }
  return readStateContents(false);
}

// Apply remote field changes in place so a pull retains its live source references.
function refreshFields(target: object, before: object, local: object, latest: object): void {
  for (const key of new Set([...Object.keys(before), ...Object.keys(latest)])) {
    const original = Reflect.get(before, key);
    if (!isDeepStrictEqual(original, Reflect.get(local, key))) continue;
    const persisted = Object.getOwnPropertyDescriptor(latest, key);
    if (!persisted) {
      Reflect.deleteProperty(target, key);
    } else if (!isDeepStrictEqual(original, persisted.value)) {
      Object.defineProperty(target, key, persisted);
    }
  }
}

/** Merge into `live`. When this run removed the whole list, return the entries
 *  that another command added meanwhile, for the caller to put back (#3085). */
function mergeEntries<T extends object>(
  live: T[] | undefined,
  before: T[] = [],
  local: T[] = [],
  latest: T[] = [],
  strategy:
    | ((entry: T) => string)
    | {
        identity: (entry: T) => string;
        keepAfterDelete?: (item: T, base: T) => boolean;
        afterRefresh: (item: T, base: T | undefined, local: T, latest: T) => boolean;
      },
): T[] | undefined {
  const identity = typeof strategy === "function" ? strategy : strategy.identity;
  if ((live && isDeepStrictEqual(before, local)) || isDeepStrictEqual(before, latest)) return;
  const original = new Map(before.map((item) => [identity(item), item]));
  const remote = new Map(latest.map((item) => [identity(item), item]));
  const keep = (item: T, base?: T) =>
    !base || (typeof strategy !== "function" && strategy.keepAfterDelete?.(item, base));
  const merged = (live ?? []).filter((item, index) => {
    const id = identity(item);
    const base = original.get(id);
    const next = remote.get(id);
    remote.delete(id);
    if (!next) return keep(item, base);
    if (base) refreshFields(item, base, local[index], next);
    if (typeof strategy === "function") return true;
    return strategy.afterRefresh(item, base, local[index], next);
  });
  // A deleted entry can still have an owner added by the other writer.
  for (const [id, item] of remote) if (keep(item, original.get(id))) merged.push(item);
  if (!live) return merged.length > 0 ? merged : undefined;
  live.splice(0, live.length, ...merged);
}

function mergeConcurrentEdits(state: AgentBrewState, baseline: string | null): void {
  // No file means nothing to merge, also when it was removed after the load.
  if (!existsSync(STATE_FILE)) return;
  const outcome = readStateContents(true);
  if (
    outcome.kind !== "loaded" ||
    !outcome.value ||
    typeof outcome.value !== "object" ||
    Array.isArray(outcome.value)
  ) {
    throw new Error("Cannot merge changes without a readable state.yaml.");
  }
  const latest = migrateState(outcome.value as AgentBrewState);
  const before: AgentBrewState = baseline === null ? defaultState() : JSON.parse(baseline);
  const local: AgentBrewState = JSON.parse(JSON.stringify(state));
  const sources = mergeEntries(state.sources, before.sources, local.sources, latest.sources, (entry) => entry.url);
  if (sources) state.sources = sources;
  mergeEntries(state.agents, before.agents, local.agents, latest.agents, {
    identity: (entry) => entry.name,
    afterRefresh(item, base, local, latest) {
      if (base) mergeExclusionOwners(item, base, local, latest);
      return true;
    },
  });
  const servers = mergeEntries(state.mcpServers, before.mcpServers, local.mcpServers, latest.mcpServers, {
    identity: (entry) => entry.name,
    afterRefresh: mergeMcpOwners,
    keepAfterDelete: keepNewMcpOwners,
  });
  if (servers) state.mcpServers = servers;
  for (const key of ["skillSourceDirs", "agentSourceDirs", "commandSourceDirs"] as const) {
    const added = mergeEntries(state[key], before[key], local[key], latest[key], (entry) =>
      JSON.stringify([entry.path, entry.origin, entry.agentfile]),
    );
    if (added) state[key] = added;
  }
  refreshFields(state, before, local, latest);
}

/**
 * Run one change of state.yaml under its lock. A system with no working lock
 * tool (BusyBox `flock`, an older `lockf`) still saves. A busy lock refuses.
 */
function withStateLock(update: () => void): void {
  // Windows supports atomic replacement but lacks the Unix descriptor lock.
  if (process.platform === "win32") {
    update();
    return;
  }
  try {
    withConfigLock(STATE_FILE, update, "state.yaml", 2000);
  } catch (error) {
    const status = error instanceof Error ? error.cause : undefined;
    if (status !== "unavailable" && status !== "unsupported") throw error;
    logSkipped("state/lock", error);
    update();
  }
}

function isStateDocument(content: string): boolean {
  try {
    const value = yaml.load(content);
    return !!value && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** True when state.yaml exists, opens, and is not a state document. */
export function isStateDamaged(): boolean {
  try {
    return !isStateDocument(readFileSync(STATE_FILE, "utf-8"));
  } catch {
    // A missing file is not damaged, and one that cannot be opened is not known to be.
    return false;
  }
}

/**
 * For `init` only: move a state.yaml that holds no state out of the way, so a
 * new one can be written. The backup gets a second copy, because the next save
 * writes over `state.yaml.bak`.
 */
export function moveDamagedStateAside(): void {
  if (!isStateDamaged()) return;
  withStateLock(() => {
    // Another run may have written a new file while this one waited for the lock.
    if (!isStateDamaged()) return;
    const stamp = `${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}`;
    const aside = `${STATE_FILE}.damaged-${stamp}`;
    renameSync(STATE_FILE, aside);
    console.log(chalk.yellow(`state.yaml was damaged. Moved it to ${aside}`));
    if (existsSync(`${STATE_FILE}.bak`)) {
      const backup = `${STATE_FILE}.bak.${stamp}`;
      copyFileSync(`${STATE_FILE}.bak`, backup, constants.COPYFILE_EXCL);
      console.log(chalk.yellow(`The last backup is kept at ${backup}`));
    }
  });
}

const diskIO: StateIO = {
  read(): AgentBrewState | undefined {
    if (!existsSync(STATE_FILE)) return undefined;
    const outcome = readStateContents(true);
    return outcome.kind === "loaded" ? (outcome.value as AgentBrewState) : undefined;
  },

  write(state: AgentBrewState, baseline?: string | null): false | undefined {
    try {
      mkdirSync(dirname(STATE_FILE), { recursive: true });
      const persist = () => {
        if (baseline !== undefined) mergeConcurrentEdits(state, baseline);
        if (existsSync(STATE_FILE)) {
          copyFileSync(STATE_FILE, `${STATE_FILE}.bak`);
        }
        // Strip non-serializable values (functions, symbols, undefined) before YAML
        // serialization. AgentConfig.commandTransform is a Function at runtime and
        // js-yaml throws "unacceptable kind of an object to dump [object Function]"
        // if it reaches yaml.dump(). JSON.stringify safely drops these.
        const sanitized = JSON.parse(JSON.stringify(state));
        const content = yaml.dump(sanitized, {
          lineWidth: 120,
          noRefs: true,
          sortKeys: false,
        });
        writeFileSync(STATE_FILE, content, { encoding: "utf-8", mode: 0o600 });
      };
      withStateLock(persist);
    } catch (error) {
      const reason = errorMessage(error);
      console.error(chalk.red(`\n✗ Failed to write state.yaml: ${reason}`));
      console.error(chalk.dim(`  File: ${STATE_FILE}`));
      console.error(chalk.dim(`  Check disk space and file permissions.\n`));
      process.exitCode = 1;
      return false;
    }
  },
};

/** Test-only export — diskIO tests need direct access without going through the singleton. */
export const stateModuleDiskIO: StateIO = diskIO;

function ensureSingleton(): StateManager {
  try {
    return getStateManager();
  } catch (e) {
    logSkipped("state/getStateManager", e);
    return initStateManager(diskIO);
  }
}

export function loadState(): AgentBrewState | undefined {
  return ensureSingleton().load();
}

export function requireState(options?: { quiet?: boolean; stderr?: boolean }): AgentBrewState | undefined {
  return ensureSingleton().require(options);
}

export function saveState(state: AgentBrewState): false | undefined {
  return ensureSingleton().save(state);
}

export function invalidateState(): void {
  ensureSingleton().invalidate();
}

export async function withStateOverride<T>(state: AgentBrewState | undefined, fn: () => Promise<T>): Promise<T> {
  if (!state) return fn();

  const previous = replaceStateManager(createInMemoryStateManager(state));
  try {
    return await fn();
  } finally {
    replaceStateManager(previous);
  }
}
