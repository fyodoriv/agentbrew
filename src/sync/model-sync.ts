import { existsSync, readFileSync } from "node:fs";
import TOML from "@iarna/toml";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { withCodexConfigLock } from "../core/codex-config-lock.js";
import type { Context } from "../core/context.js";
import { createContext } from "../core/context.js";
import { existingText, jsonTextFor } from "../core/json-text-edit.js";
import type { Logger } from "../core/logger.js";
import { logSkipped } from "../core/logger.js";
import { setTopLevelTomlStrings } from "../core/toml-value-edit.js";
import { loadState } from "../state.js";
import type { AgentConfig, ModelConfig, SyncOptions } from "../types.js";
import { AGENT_DEFINITIONS } from "../types.js";
import { expandHome } from "../utils.js";

// ── Pure functions (no I/O, trivially testable) ─────────────────────────────

/**
 * Resolve the model id to deploy for one agent.
 *
 * Returns the override string when the Agentfile names the agent (providers
 * name the same model differently), `undefined` when the override is `null`
 * (the model is not available on that agent's provider/gateway — leave the
 * agent's own setting alone), and the machine default otherwise.
 */
export function resolveTargetModel(
  agentName: string,
  defaultModel: string,
  overrides: Record<string, string | null> | undefined,
): string | undefined {
  if (overrides && agentName in overrides) {
    return overrides[agentName] ?? undefined;
  }
  return defaultModel;
}

/** Read the value at a dot-separated key path. Returns undefined when any segment is missing. */
export function getValueAtPath(obj: Record<string, unknown>, dotPath: string): unknown {
  let current: unknown = obj;
  for (const segment of dotPath.split(".")) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * Set the value at a dot-separated key path, creating intermediate objects.
 * Returns false (without writing) when an intermediate segment exists but is
 * not an object — overwriting it could destroy unrelated user config.
 */
export function setValueAtPath(obj: Record<string, unknown>, dotPath: string, value: unknown): boolean {
  const segments = dotPath.split(".");
  let current = obj;
  for (const segment of segments.slice(0, -1)) {
    const next = current[segment];
    if (next === undefined) {
      const created: Record<string, unknown> = {};
      current[segment] = created;
      current = created;
    } else if (typeof next === "object" && next !== null && !Array.isArray(next)) {
      current = next as Record<string, unknown>;
    } else {
      return false;
    }
  }
  current[segments.at(-1) ?? dotPath] = value;
  return true;
}

/** Human-readable "model (effort effort)" label for logs and status. */
export function formatModelLabel(model: string, effort: string | undefined): string {
  return effort ? `${model}, ${effort} effort` : model;
}

// ── Sync engine ──────────────────────────────────────────────────────────────

interface ModelTarget {
  agentName: string;
  modelConfig: ModelConfig;
}

/** Detected agents that declare a `modelConfig` surface in agents.yaml. */
function getModelTargets(agents: AgentConfig[]): ModelTarget[] {
  const detectedNames = new Set(agents.filter((agent) => agent.detected).map((agent) => agent.name));
  return AGENT_DEFINITIONS.filter((a) => a.modelConfig !== undefined && detectedNames.has(a.name)).map((a) => ({
    agentName: a.name,
    // biome-ignore lint/style/noNonNullAssertion: filtered to defined above
    modelConfig: a.modelConfig!,
  }));
}

class ConfigParseError extends Error {}

/** The 1-based line of a parse error, when the parser gives one. */
function parseErrorLine(error: unknown, raw: string): number | undefined {
  const { line, message = "" } = error as { line?: number; message?: string };
  if (typeof line === "number") return line + 1; // TOML counts from 0.
  const position = /in JSON at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(message)?.[1];
  return position === undefined ? undefined : raw.slice(0, Number(position)).split("\n").length;
}

/** `shownPath` is the "~" form: the error is saved, so it must not hold the home folder. */
function readConfigFile(
  filePath: string,
  format: ModelConfig["format"],
  shownPath = filePath,
): Record<string, unknown> | undefined {
  const raw = readFileSync(filePath, "utf-8");
  let parsed: unknown;
  try {
    parsed = format === "toml" ? TOML.parse(raw) : JSON.parse(raw);
  } catch (error) {
    // An empty file only warns: there is no text to repair.
    if (raw.trim() === "") throw error;
    // Not the parser's text: it can quote the file, and settings hold secrets.
    const line = parseErrorLine(error, raw);
    const where = line ? `${shownPath}, line ${line}` : shownPath;
    throw new ConfigParseError(`Invalid ${(format ?? "json").toUpperCase()} in ${where}.`, { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  return parsed as Record<string, unknown>;
}

type TargetOutcome =
  | { kind: "updated"; changes: string[] }
  | { kind: "up-to-date" }
  | { kind: "skipped"; reason: string };

interface DesiredSetting {
  label: string;
  path: string;
  value: string;
}

function describeChange(label: string, from: unknown, to: string): string {
  return typeof from === "string" ? `${label} ${from} → ${to}` : `${label} ${to}`;
}

/** Settings to write for one agent: the model, plus effort when the agent stores it separately. */
function desiredSettings(target: ModelTarget, model: string, effort: string | undefined): DesiredSetting[] {
  const settings: DesiredSetting[] = [{ label: "model", path: target.modelConfig.path, value: model }];
  if (effort && target.modelConfig.effortPath) {
    settings.push({ label: "effort", path: target.modelConfig.effortPath, value: effort });
  }
  return settings;
}

/**
 * Apply the resolved model (and effort) to one agent's config file.
 * Read–compare–write is fully synchronous so a parallel sync module can never
 * interleave between our read and write of a shared file (e.g. hooks-sync
 * also writes ~/.claude/settings.json).
 */
function syncSingleTarget(target: ModelTarget, run: ModelPlan): TargetOutcome {
  const model = resolveTargetModel(target.agentName, run.defaultModel, run.overrides);
  if (model === undefined) return { kind: "skipped", reason: "override: keep agent's own model" };

  const filePath = expandHome(target.modelConfig.file);
  if (!existsSync(filePath)) return { kind: "skipped", reason: "config file not found" };

  const update = () => editModelConfig(target, run, model, filePath);
  return target.modelConfig.format === "toml" && !run.dryRun ? withCodexConfigLock(filePath, update) : update();
}

function editModelConfig(target: ModelTarget, run: ModelPlan, model: string, filePath: string): TargetOutcome {
  const config = readConfigFile(filePath, target.modelConfig.format, target.modelConfig.file);
  if (!config) return { kind: "skipped", reason: "config file is not a key/value object" };

  const changes: string[] = [];
  const written: Array<[string, string]> = [];
  for (const setting of desiredSettings(target, model, run.defaultEffort)) {
    const current = getValueAtPath(config, setting.path);
    if (current === setting.value) continue;
    if (!setValueAtPath(config, setting.path, setting.value)) {
      return { kind: "skipped", reason: `key path '${setting.path}' blocked by a non-object value` };
    }
    changes.push(describeChange(setting.label, current, setting.value));
    written.push([setting.path, setting.value]);
  }
  if (changes.length === 0) return { kind: "up-to-date" };

  // TOML is edited in place: a rewrite of the parsed object drops every comment (#1909).
  const next =
    target.modelConfig.format === "toml"
      ? setTopLevelTomlStrings(readFileSync(filePath, "utf-8"), written)
      : jsonTextFor(existingText(filePath), config);
  if (next === undefined) return { kind: "skipped", reason: "cannot change the TOML file without losing its layout" };
  if (!run.dryRun) writeFileAtomicSync(filePath, next, "utf-8");
  return { kind: "updated", changes };
}

/** The Agentfile model settings one target is compared against. */
interface ModelPlan {
  defaultModel: string;
  defaultEffort: string | undefined;
  overrides: Record<string, string | null> | undefined;
  dryRun: boolean;
}

interface ModelSyncRun extends ModelPlan {
  quiet: boolean;
  verbose: boolean;
  log: Logger;
}

function logTargetOutcome(outcome: TargetOutcome, agentName: string, run: ModelSyncRun): void {
  if (run.quiet) return;
  if (outcome.kind === "updated") {
    const icon = run.dryRun ? run.log.blue("~") : run.log.green("✓");
    run.log.log(`  ${icon} ${agentName} — ${outcome.changes.join(", ")}`);
    return;
  }
  if (!run.verbose) return;
  if (outcome.kind === "up-to-date") {
    run.log.log(`  ${run.log.green("✓")} ${agentName} — up to date`);
    return;
  }
  run.log.log(`  ${run.log.dim("-")} ${agentName} — skipped (${outcome.reason})`);
}

/** Why the run must fail; undefined for an empty file, which only warns. Never quotes the settings. */
function failureReason(error: unknown): string | undefined {
  if (error instanceof ConfigParseError) return error.message;
  if (error instanceof SyntaxError) return undefined;
  const { code, cause } = error as NodeJS.ErrnoException;
  const failed = "could not update its settings";
  if (code) return `${failed} (${code}). Check access to the file, then run \`agentbrew sync\` again.`;
  if (cause === "busy") return `${failed}. Another program holds the lock, so retry.`;
  return `${failed}. Run \`agentbrew sync\` again.`;
}

/** Apply the run to every target and log outcomes. One failure does not stop the others. */
function processModelTargets(targets: ModelTarget[], run: ModelSyncRun): { updates: number; failures: string[] } {
  let updates = 0;
  const failures: string[] = [];
  for (const target of targets) {
    try {
      const outcome = syncSingleTarget(target, run);
      if (outcome.kind === "updated") updates += 1;
      logTargetOutcome(outcome, target.agentName, run);
    } catch (e) {
      logSkipped(`sync/model-sync/${target.agentName}`, e);
      run.log.warn(`  ⚠ ${target.agentName} — model sync failed (see debug log)`);
      const reason = failureReason(e);
      if (reason) failures.push(`${target.agentName}: ${reason}`);
    }
  }
  return { updates, failures };
}

/** One agent whose config file does not match the Agentfile's model settings. */
export interface ModelDrift {
  agentName: string;
  /** The model that sync would write. */
  expectedModel: string;
  /** Changes sync would make, for example `model a → b`. */
  changes: string[];
}

/**
 * Compare every detected model target with the Agentfile's `defaultModel`
 * (and `defaultEffort`) without writing. Returns one entry per agent that
 * `syncModels` would change. Used by `agentbrew status` drift detection.
 */
export function collectModelDrift(): ModelDrift[] {
  const state = loadState();
  if (!state?.defaultModel) return [];
  const plan: ModelPlan = {
    defaultModel: state.defaultModel,
    defaultEffort: state.defaultEffort,
    overrides: state.modelOverrides,
    dryRun: true,
  };
  const drift: ModelDrift[] = [];
  for (const target of getModelTargets(state.agents)) {
    try {
      const outcome = syncSingleTarget(target, plan);
      if (outcome.kind !== "updated") continue;
      const expectedModel = resolveTargetModel(target.agentName, plan.defaultModel, plan.overrides) ?? "";
      drift.push({ agentName: target.agentName, expectedModel, changes: outcome.changes });
    } catch (e) {
      logSkipped(`drift/models/${target.agentName}`, e);
    }
  }
  return drift;
}

/** Fail the module, so sync and its preview do not report success. */
function throwModelFailures(failures: readonly string[], dryRun: boolean): void {
  if (failures.length > 0) throw new Error(`Model ${dryRun ? "preview" : "sync"} failed. ${failures.join(" ")}`);
}

/**
 * Sync the Agentfile's `defaultModel` to every detected agent that declares a
 * `modelConfig` surface in agents.yaml (claude-code, codex today; agents
 * that keep the model in app-managed/UI state have no file surface). `defaultEffort` is written alongside for agents
 * that declare an `effortPath`. Per-agent `modelOverrides` rename or skip
 * individual agents (a skipped agent keeps its own effort too). No-op when
 * state has no `defaultModel`.
 */
export async function syncModels(options?: SyncOptions, ctx?: Partial<Context>): Promise<void> {
  const quiet = options?.quiet ?? false;
  const dryRun = options?.dryRun ?? false;
  const log = ctx?.logger ?? createContext({ quiet, compact: options?.compact }).logger;

  const state = loadState();
  if (!state?.defaultModel) return;

  const targets = getModelTargets(state.agents);
  if (targets.length === 0) return;

  if (!quiet) {
    const label = dryRun
      ? "Dry run — default model"
      : `Syncing default model (${formatModelLabel(state.defaultModel, state.defaultEffort)})...`;
    log.log(log.bold(`\n${label}\n`));
  }

  const run: ModelSyncRun = {
    defaultModel: state.defaultModel,
    defaultEffort: state.defaultEffort,
    overrides: state.modelOverrides,
    quiet,
    verbose: options?.verbose ?? false,
    dryRun,
    log,
  };
  const { updates, failures } = processModelTargets(targets, run);

  if (!quiet && updates > 0) {
    log.log(log.bold(`\n${dryRun ? "Would apply:" : "Done."} ${updates} model change(s).\n`));
  }
  throwModelFailures(failures, dryRun);
}
