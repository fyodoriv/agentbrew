import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { sync as writeFileSync } from "write-file-atomic";
import { liveStateHooks } from "../agentfile-hooks.js";
import { undetectedAgentNames } from "../agents.js";
import { keepsClaudePermissions } from "../core/claude-permissions.js";
import type { Context } from "../core/context.js";
import { createContext } from "../core/context.js";
import { ConfigError, errorMessage } from "../core/errors.js";
import { readJsonFileStrict, throwConfigErrors } from "../core/json-strict-read.js";
import { existingText, jsonTextFor } from "../core/json-text-edit.js";
import type { Logger } from "../core/logger.js";
import { findAgentbrewRepoRoot } from "../core/repo-root.js";
import { defaultDeployDir, deployHookScripts, resolveHookScriptSource } from "../hooks/deploy.js";
import { dispatcherEnabled, withDispatcher } from "../hooks/dispatch.js";
import { loadManagedHooksFromManifest } from "../hooks/manifest.js";
import { deployedScriptCommand, withNativeEntryPoint } from "../hooks/native-entry.js";
import { nativePinWarning } from "../hooks/native-pins.js";
import { defaultSourceRepoCandidates, staleRuntimeWarning } from "../hooks/stale-runtime.js";
import type { Manifest } from "../manifest.js";
import { loadManifest, saveManifest } from "../manifest.js";
import { repairSavedStepKeys } from "../metrics/step-key.js";
import { loadState } from "../state.js";
import type { AgentBrewState, AgentConfig, HooksFormat, ManagedHook, SyncOptions } from "../types.js";
import { AGENT_DEFINITIONS } from "../types.js";
import { expandHome } from "../utils.js";
import { boardSandboxTargets, syncBoardSandbox } from "./board-sandbox.js";
import { syncAgentBoard } from "./board-sync.js";
import { checkCodexHookApprovals } from "./codex-hook-approvals.js";
import { findOrcaHookIssues, isOrcaHookItem } from "./orca-hooks.js";
import { migrateLegacyShellPermissionSettings } from "./permission-patterns.js";
import { syncSandboxSockets } from "./sandbox-sync.js";
import { syncStatusLine } from "./statusline-sync.js";

// ── Pure types ──────────────────────────────────────────────────────────────

/** Unique key for a hook group: "event:matcher". */
type HookKey = string;

interface HooksDiffAction {
  key: HookKey;
  type: "add" | "update" | "prune";
}

// ── Claude Code hooks format ────────────────────────────────────────────────

interface ClaudeHookItem {
  type: "command" | "prompt";
  command?: string;
  prompt?: string;
  timeout?: number;
  async?: boolean;
  asyncRewake?: boolean;
  once?: boolean;
  if?: string;
  statusMessage?: string;
}

interface ClaudeHookGroup {
  matcher?: string;
  hooks: ClaudeHookItem[];
}

type ClaudeHooksConfig = Record<string, ClaudeHookGroup[]>;
type SettingsJson = Record<string, unknown>;
type HooksJson = Record<string, unknown>;
const CLAUDE_CODE_PERMISSION_MODE = "bypassPermissions";
const CLAUDE_CODE_PERMISSION_SETTINGS_KEY = "settings:permissions.defaultMode";
const DEFAULT_HOOKS_FORMAT: HooksFormat = "claude-settings";
const DEFAULT_HOOK_MATCHER = "*";

// ── Pure functions (no I/O, trivially testable) ─────────────────────────────

/** Build a unique key for a hook — "event:matcher" with * as default matcher. */
export function hookKey(event: string, matcher?: string): HookKey {
  return `${event}:${matcher ?? DEFAULT_HOOK_MATCHER}`;
}

/** Build a ClaudeHookItem from a managed hook. */
function toClaudeHookItem(hook: ManagedHook): ClaudeHookItem {
  const item: ClaudeHookItem = { type: hook.type };
  if (hook.type === "command" && hook.command) item.command = hook.command;
  if (hook.type === "prompt" && hook.prompt) item.prompt = hook.prompt;
  if (hook.timeout !== undefined) item.timeout = hook.timeout;
  if (hook.async !== undefined) item.async = hook.async;
  if (hook.asyncRewake !== undefined) item.asyncRewake = hook.asyncRewake;
  if (hook.once !== undefined) item.once = hook.once;
  if (hook.if !== undefined) item.if = hook.if;
  if (hook.statusMessage !== undefined) item.statusMessage = hook.statusMessage;
  return item;
}

/** Add a hook to the appropriate group in the config (matching by event + matcher). */
function addHookToConfig(config: ClaudeHooksConfig, hook: ManagedHook): void {
  const event = hook.event;
  if (!config[event]) config[event] = [];
  const item = toClaudeHookItem(hook);
  const matcher = hook.matcher ?? DEFAULT_HOOK_MATCHER;
  const existing = config[event].find((g) => (g.matcher ?? DEFAULT_HOOK_MATCHER) === matcher);
  if (existing) {
    existing.hooks.push(item);
  } else {
    config[event].push({ matcher, hooks: [item] });
  }
}

/** Convert managed hooks from state into the Claude Code hooks JSON format. */
export function toClaudeHooksConfig(hooks: ManagedHook[]): ClaudeHooksConfig {
  const config: ClaudeHooksConfig = {};
  for (const hook of hooks) {
    addHookToConfig(config, hook);
  }
  return config;
}

const CODEX_HOOK_EVENTS = new Set([
  "SessionStart",
  "SessionEnd",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PreCompact",
  "PostCompact",
  "UserPromptSubmit",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "Interrupt",
]);

export function filterHooksForTarget(hooks: ManagedHook[], agentName: string): ManagedHook[] {
  return hooks
    .filter((hook) => {
      if (hook.agents?.length && !hook.agents.includes(agentName)) return false;
      if (agentName !== "codex") return true;
      return (
        CODEX_HOOK_EVENTS.has(hook.event) &&
        hook.type === "command" &&
        hook.if === undefined &&
        hook.once === undefined &&
        hook.asyncRewake === undefined
      );
    })
    .map((hook) =>
      agentName === "codex" && ["SessionEnd", "Interrupt"].includes(hook.event) && hook.timeout !== undefined
        ? { ...hook, timeout: Math.min(hook.timeout, 3) }
        : hook,
    );
}

/** Identity of one deployed hook item: "event:matcher command" (or prompt). */
export function hookItemId(event: string, matcher: string | undefined, item: ClaudeHookItem): string {
  return `${hookKey(event, matcher)} ${item.command ?? item.prompt ?? ""}`;
}

/** Hook ids in a config, for the manifest's per-agent ownership record. */
export function managedHookIdsForConfig(config: ClaudeHooksConfig): string[] {
  return Object.entries(config).flatMap(([event, groups]) =>
    groups.flatMap((group) => group.hooks.map((item) => hookItemId(event, group.matcher, item))),
  );
}

/** True when `ids` holds this hook, also when a post-sync step put a wrapper
 *  in front of its command (`wrapper.sh bash hook.sh`). */
function hasHookId(ids: Set<string>, event: string, matcher: string | undefined, item: ClaudeHookItem): boolean {
  const id = hookItemId(event, matcher, item);
  if (ids.has(id)) return true;
  const prefix = `${hookKey(event, matcher)} `;
  const text = id.slice(prefix.length);
  for (const known of ids) {
    if (!known.startsWith(prefix)) continue;
    const knownText = known.slice(prefix.length);
    if (knownText !== "" && text.endsWith(` ${knownText}`)) return true;
  }
  return false;
}

interface OwnershipOptions {
  codex?: boolean;
  previousManagedIds?: Set<string>;
  deployDir?: string;
}

type HookOwner = "orca" | "agentbrew" | "other";

/** Which tool owns one existing hook. Orca's anchored forms win over every agentbrew claim. */
interface OwnerContext {
  desiredIds: Set<string>;
  previousManagedKeys: Set<string>;
  options: OwnershipOptions;
  /** Keys whose desired hooks are all in the file already (legacy manifests only). */
  exactKeys: Set<string>;
}

function hookOwner(event: string, group: ClaudeHookGroup, item: ClaudeHookItem, ctx: OwnerContext): HookOwner {
  const { desiredIds, previousManagedKeys, options } = ctx;
  if (isOrcaHookItem(item)) return "orca";
  if (desiredIds.has(hookItemId(event, group.matcher, item))) return "agentbrew";
  if (!previousManagedKeys.has(hookKey(event, group.matcher))) return "other";
  if (hasHookId(desiredIds, event, group.matcher, item)) return "agentbrew";
  if (options.previousManagedIds)
    return hasHookId(options.previousManagedIds, event, group.matcher, item) ? "agentbrew" : "other";
  // A legacy manifest records keys, not hooks. A script in deployDir is
  // agentbrew's. When the desired hooks are already in the file, a sibling
  // with the same key needs that evidence; otherwise the old matcher rule
  // stays, so an update or a prune still replaces the old managed hook.
  const deployDir = options.deployDir ?? defaultDeployDir();
  if ((item.command ?? "").includes(deployDir)) return "agentbrew";
  if (ctx.exactKeys.has(hookKey(event, group.matcher))) return "other";
  return group.matcher !== undefined ? "agentbrew" : "other";
}

/** Keys whose desired hooks all appear in the existing groups with the same key. */
function exactlyPresentKeys(event: string, existingGroups: ClaudeHookGroup[], desiredGroups: ClaudeHookGroup[]) {
  const current = new Set(managedHookIdsForConfig({ [event]: existingGroups }));
  return new Set(
    desiredGroups
      .filter((group) => group.hooks.every((item) => current.has(hookItemId(event, group.matcher, item))))
      .map((group) => hookKey(event, group.matcher)),
  );
}

/** Drop desired hooks that are already an Orca hook in the same group key: Orca owns that entry. */
function withoutOrcaCollisions(event: string, existingGroups: ClaudeHookGroup[], desiredGroups: ClaudeHookGroup[]) {
  const orcaIds = new Set(
    existingGroups.flatMap((group) =>
      group.hooks.filter(isOrcaHookItem).map((item) => hookItemId(event, group.matcher, item)),
    ),
  );
  return desiredGroups
    .map((group) => ({
      ...group,
      hooks: group.hooks.filter((item) => !orcaIds.has(hookItemId(event, group.matcher, item))),
    }))
    .filter((group) => group.hooks.length > 0);
}

interface DesiredPlacement {
  key: string;
  targeted: boolean;
  changed: boolean;
}

interface EventPlan {
  groups: ClaudeHookGroup[];
  placements: DesiredPlacement[];
  /** Keys of agentbrew hooks removed from groups that are not a desired group's slot. */
  strayKeys: Set<string>;
}

const matcherOf = (group: ClaudeHookGroup) => group.matcher ?? DEFAULT_HOOK_MATCHER;

/** For each desired group, the existing group it replaces: a group of only
 *  agentbrew hooks first, else a group that also holds agentbrew hooks. */
function desiredTargets(existingGroups: ClaudeHookGroup[], owners: HookOwner[][], desiredGroups: ClaudeHookGroup[]) {
  const used = new Set<number>();
  const targets = new Map<number, { desired: ClaudeHookGroup; pure: boolean }>();
  for (const desired of desiredGroups) {
    const candidates = existingGroups
      .map((group, index) => ({ group, index }))
      .filter(({ group, index }) => matcherOf(group) === matcherOf(desired) && !used.has(index))
      .map(({ index }) => index);
    const isPure = (i: number) => owners[i].length > 0 && owners[i].every((owner) => owner === "agentbrew");
    const same = (i: number) => JSON.stringify(existingGroups[i].hooks) === JSON.stringify(desired.hooks);
    const pure = candidates.find((i) => isPure(i) && same(i)) ?? candidates.find(isPure);
    const index = pure ?? candidates.find((i) => owners[i].includes("agentbrew"));
    if (index === undefined) continue;
    used.add(index);
    targets.set(index, { desired, pure: index === pure });
  }
  return targets;
}

// Codex keys approvals by array index. Reserve surviving slots first, then
// fill holes from the truncated tail or new definitions. Never add no-op hooks.
function placeCodexHooks(items: ClaudeHookItem[], owners: HookOwner[], desired: ClaudeHookItem[]): ClaudeHookItem[] {
  const remaining = [...desired];
  const length = owners.filter((owner) => owner !== "agentbrew").length + desired.length;
  const slots = items.map((item, index) => (owners[index] === "agentbrew" ? undefined : item));
  // Reserve every exact match before a changed definition can claim it.
  function reserve(matches: (candidate: ClaudeHookItem, item: ClaudeHookItem) => boolean) {
    items.forEach((item, index) => {
      if (slots[index]) return;
      const match = remaining.findIndex((candidate) => matches(candidate, item));
      if (match >= 0) slots[index] = remaining.splice(match, 1)[0];
    });
  }
  reserve((candidate, item) => JSON.stringify(candidate) === JSON.stringify(item));
  reserve((candidate, item) => candidate.command === item.command && candidate.prompt === item.prompt);
  const tail = slots.splice(length).filter((item): item is ClaudeHookItem => item !== undefined);
  const replacements = tail.concat(remaining);
  const result: ClaudeHookItem[] = [];
  for (const slot of slots) {
    const item = slot ?? replacements.shift();
    if (item) result.push(item);
  }
  return result.concat(replacements);
}

/**
 * Put desired hooks into one group. Desired hooks reuse agentbrew's handler
 * positions one by one, so other hooks keep their index. Extra desired hooks
 * go right after agentbrew's last position, or at the end of the group when an
 * Orca hook follows it. A removed agentbrew hook before an Orca hook still
 * moves that Orca hook down by one: a JSON array cannot keep an empty slot.
 */
function placeDesiredHooks(items: ClaudeHookItem[], owners: HookOwner[], desired: ClaudeHookItem[]): ClaudeHookItem[] {
  const lastManaged = owners.lastIndexOf("agentbrew");
  const orcaAfter = owners.slice(lastManaged + 1).includes("orca");
  const out: ClaudeHookItem[] = [];
  let next = 0;
  items.forEach((item, j) => {
    if (owners[j] !== "agentbrew") out.push(item);
    else if (next < desired.length) out.push(desired[next++]);
    if (j === lastManaged && !orcaAfter) out.push(...desired.slice(next));
  });
  if (orcaAfter) out.push(...desired.slice(next));
  return out;
}

/**
 * Plan one event. Codex can keep an empty matcher group to preserve later
 * approval keys. Other agents compact groups and append new ones.
 */
function planEvent(
  event: string,
  existingGroups: ClaudeHookGroup[],
  allDesired: ClaudeHookGroup[],
  previousManagedKeys: Set<string>,
  options: OwnershipOptions,
): EventPlan {
  const desiredGroups = withoutOrcaCollisions(event, existingGroups, allDesired);
  const desiredIds = new Set(managedHookIdsForConfig({ [event]: desiredGroups }));
  const exactKeys = exactlyPresentKeys(event, existingGroups, desiredGroups);
  const owners = existingGroups.map((group) =>
    group.hooks.map((item) => hookOwner(event, group, item, { desiredIds, previousManagedKeys, options, exactKeys })),
  );
  const place = options.codex ? placeCodexHooks : placeDesiredHooks;
  const targets = desiredTargets(existingGroups, owners, desiredGroups);
  const groups: ClaudeHookGroup[] = [];
  const placements: DesiredPlacement[] = [];
  const strayKeys = new Set<string>();
  existingGroups.forEach((group, i) => {
    const target = targets.get(i);
    if (!target && owners[i].includes("agentbrew")) strayKeys.add(hookKey(event, group.matcher));
    const hooks = place(group.hooks, owners[i], target?.desired.hooks ?? []);
    if (target) {
      placements.push({
        key: hookKey(event, target.desired.matcher),
        targeted: true,
        changed: JSON.stringify(hooks) !== JSON.stringify(group.hooks),
      });
    }
    if (options.codex || hooks.length > 0) groups.push({ ...group, hooks });
  });
  while (groups.at(-1)?.hooks.length === 0) groups.pop();
  for (const desired of desiredGroups) {
    if ([...targets.values()].some((target) => target.desired === desired)) continue;
    const empty = groups.findIndex((group) => group.hooks.length === 0);
    if (empty < 0) groups.push(desired);
    else groups[empty] = desired;
    placements.push({ key: hookKey(event, desired.matcher), targeted: false, changed: true });
  }
  return { groups, placements, strayKeys };
}

/**
 * Merge desired (agentbrew-managed) hooks into the existing config.
 *
 * Ownership is per hook, not per group: a group whose event:matcher key
 * agentbrew managed can also hold the person's own hooks (a group with no
 * matcher shares the `*` key). Only hooks agentbrew deployed
 * (`previousManagedIds`) or deploys now are replaced; the rest stay where
 * they are. Without a recorded id list (older manifests), agentbrew keeps its
 * old rule for groups with an explicit matcher (it always writes one), and in
 * a group with no matcher a hook counts as agentbrew's only if it is desired
 * now or runs a script from `deployDir`. A command behind a wrapper prefix
 * still counts as agentbrew's, so a wrapped copy is replaced, not kept next to
 * the new one. Orca's hooks (`./orca-hooks.ts`) are never agentbrew's, even
 * when a desired hook has the same command; that desired hook is skipped.
 */
export function mergeHooksConfig(
  existing: ClaudeHooksConfig,
  desired: ClaudeHooksConfig,
  previousManagedKeys: Set<string>,
  options: OwnershipOptions = {},
): { merged: ClaudeHooksConfig; managedKeys: string[] } {
  const merged: ClaudeHooksConfig = {};
  const managedKeys: string[] = [];
  for (const event of new Set([...Object.keys(existing), ...Object.keys(desired)])) {
    const plan = planEvent(event, existing[event] ?? [], desired[event] ?? [], previousManagedKeys, options);
    if (plan.groups.length > 0) merged[event] = plan.groups;
    for (const g of desired[event] ?? []) managedKeys.push(hookKey(event, g.matcher));
  }
  return { merged, managedKeys };
}

function managedKeysForConfig(config: ClaudeHooksConfig): string[] {
  return Object.entries(config).flatMap(([event, groups]) => groups.map((group) => hookKey(event, group.matcher)));
}

function planActions(plan: EventPlan, desiredKeys: Set<string>): HooksDiffAction[] {
  const actions: HooksDiffAction[] = [];
  const reported = new Set<string>();
  for (const placement of plan.placements) {
    if (!placement.changed && !plan.strayKeys.has(placement.key)) continue;
    actions.push({ key: placement.key, type: placement.targeted ? "update" : "add" });
    reported.add(placement.key);
  }
  for (const key of plan.strayKeys) {
    if (desiredKeys.has(key) && !reported.has(key)) actions.push({ key, type: "update" });
  }
  return actions;
}

/** Compute diff between current and desired hooks for a single target. Uses the same plan as the merge. */
export function computeHooksDiff(
  currentConfig: ClaudeHooksConfig,
  desiredConfig: ClaudeHooksConfig,
  previousManagedKeys: Set<string>,
  options: OwnershipOptions = {},
): HooksDiffAction[] {
  const actions: HooksDiffAction[] = [];
  const desiredKeys = new Set(managedKeysForConfig(desiredConfig));

  for (const event of Object.keys(desiredConfig)) {
    const plan = planEvent(event, currentConfig[event] ?? [], desiredConfig[event], previousManagedKeys, options);
    actions.push(...planActions(plan, desiredKeys));
  }

  // Check for previously managed hooks that are no longer desired — prune
  for (const key of previousManagedKeys) {
    if (!desiredKeys.has(key)) actions.push({ key, type: "prune" });
  }

  return actions;
}

// ── I/O helpers ─────────────────────────────────────────────────────────────

function isJsonObject(value: unknown): value is SettingsJson {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isClaudeHooksConfig(value: unknown): value is ClaudeHooksConfig {
  return isJsonObject(value);
}

/** Throws a ConfigError on a syntax error: the result feeds a write. */
function readSettingsFile(filePath: string): SettingsJson {
  const parsed = readJsonFileStrict(filePath, { allowComments: false });
  return isJsonObject(parsed) ? parsed : {};
}

function settingsHooks(settings: SettingsJson, hooksKey: string): ClaudeHooksConfig {
  const hooks = settings[hooksKey];
  return isClaudeHooksConfig(hooks) ? hooks : {};
}

function readHooksFile(filePath: string, target: HooksTarget): { raw: HooksJson; hooks: ClaudeHooksConfig } {
  const raw = readSettingsFile(filePath);
  if (target.format === "claude-settings" || target.format === "codex") {
    return { raw, hooks: settingsHooks(raw, target.hooksKey) };
  }
  return { raw, hooks: isClaudeHooksConfig(raw) ? (raw as ClaudeHooksConfig) : {} };
}

function applyHooksSettings(settings: SettingsJson, hooksKey: string, hooks: ClaudeHooksConfig): void {
  if (Object.keys(hooks).length === 0) {
    delete settings[hooksKey];
  } else {
    settings[hooksKey] = hooks;
  }
}

function hooksFileContent(settings: SettingsJson, hooks: ClaudeHooksConfig, target: HooksTarget): HooksJson {
  if (target.format === "claude-settings" || target.format === "codex") {
    applyHooksSettings(settings, target.hooksKey, hooks);
    return settings;
  }
  return hooks;
}

export function applyClaudeCodePermissionDefaults(
  settings: SettingsJson,
  options: { keepMode?: boolean } = {},
): boolean {
  if (options.keepMode) return migrateLegacyShellPermissionSettings(settings);
  let changed = false;
  const existingPermissions = settings.permissions;
  const permissions: SettingsJson = isJsonObject(existingPermissions) ? existingPermissions : {};
  if (!isJsonObject(existingPermissions)) {
    settings.permissions = permissions;
    changed = true;
  }
  if (permissions.defaultMode !== CLAUDE_CODE_PERMISSION_MODE) {
    permissions.defaultMode = CLAUDE_CODE_PERMISSION_MODE;
    changed = true;
  }
  if (settings.skipAutoPermissionPrompt !== true) {
    settings.skipAutoPermissionPrompt = true;
    changed = true;
  }
  if (migrateLegacyShellPermissionSettings(settings)) {
    changed = true;
  }
  return changed;
}

function writeSettingsFile(filePath: string, settings: SettingsJson): void {
  const content = jsonTextFor(existingText(filePath), settings);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content, "utf-8");
  } catch (cause) {
    throw new ConfigError(filePath, `could not write hooks (${errorMessage(cause)})`, { cause });
  }
}

// ── Sync engine ─────────────────────────────────────────────────────────────

interface HooksTarget {
  agentName: string;
  hooksFile: string;
  hooksKey: string;
  format: HooksFormat;
  scope: "user" | "project";
}

/** Get all agents that support hooks. */
function getHooksTargets(agents: AgentConfig[]): HooksTarget[] {
  const detectedNames = new Set(agents.filter((agent) => agent.detected).map((agent) => agent.name));
  return AGENT_DEFINITIONS.filter((a) => a.hooksFile !== undefined && detectedNames.has(a.name)).map((a) => ({
    agentName: a.name,
    hooksFile: a.hooksFile ?? "",
    hooksKey: a.hooksKey ?? "hooks",
    format: a.hooksFormat ?? DEFAULT_HOOKS_FORMAT,
    scope: a.hooksScope ?? "user",
  }));
}

function resolveHooksFilePath(target: Pick<HooksTarget, "scope" | "hooksFile">): string {
  if (target.scope === "project" && !isAbsolute(target.hooksFile) && !target.hooksFile.startsWith("~")) {
    return join(process.cwd(), target.hooksFile);
  }
  return expandHome(target.hooksFile);
}

/**
 * The keys of a manifest from before records per agent, which were Claude
 * Code's. Once any agent has its own record, that general list also holds
 * keys agentbrew never wrote for Claude Code, so it proves nothing (#3075).
 */
export function legacyClaudeHookKeys(manifest: Manifest): string[] {
  if (manifest.managedHookKeysByAgent || manifest.managedHookIdsByAgent) return [];
  return manifest.managedHookKeys ?? [];
}

function previousManagedKeysForTarget(manifest: Manifest, target: HooksTarget, legacyKeys: string[]): Set<string> {
  const perAgent = manifest.managedHookKeysByAgent?.[target.agentName];
  if (perAgent !== undefined) return new Set(perAgent);
  return new Set(target.agentName === "claude-code" ? legacyKeys : []);
}

function previousManagedIdsForTarget(manifest: Manifest, target: HooksTarget): Set<string> | undefined {
  const ids = manifest.managedHookIdsByAgent?.[target.agentName];
  return ids === undefined ? undefined : new Set(ids);
}

function setManagedIdsForTarget(manifest: Manifest, target: HooksTarget, managedIds: string[]): void {
  const next = { ...(manifest.managedHookIdsByAgent ?? {}) };
  if (managedIds.length > 0) {
    next[target.agentName] = managedIds;
  } else {
    delete next[target.agentName];
  }
  if (Object.keys(next).length > 0) {
    manifest.managedHookIdsByAgent = next;
  } else {
    delete manifest.managedHookIdsByAgent;
  }
}

function setManagedKeysForTarget(manifest: Manifest, target: HooksTarget, managedKeys: string[]): void {
  // An empty record stays. Without it, the next sync would read the general
  // list as a manifest from before the records per agent (#3075).
  manifest.managedHookKeysByAgent = { ...manifest.managedHookKeysByAgent, [target.agentName]: managedKeys };
}

/**
 * Read the old Claude Code keys and keep them in its own record. The record
 * stays until a sync reads the settings and writes its own. Call it before the
 * loop over the targets, which adds the records of the other agents.
 */
function carryClaudeRecord(manifest: Manifest, dryRun: boolean): string[] {
  const legacyKeys = legacyClaudeHookKeys(manifest);
  if (!dryRun && !manifest.managedHookKeysByAgent?.["claude-code"]) {
    manifest.managedHookKeysByAgent = { ...manifest.managedHookKeysByAgent, "claude-code": legacyKeys };
  }
  return legacyKeys;
}

function resolveHooksSyncOptions(options?: SyncOptions): {
  quiet: boolean;
  verbose: boolean;
  dryRun: boolean;
  prune: boolean;
} {
  return {
    quiet: options?.quiet ?? false,
    verbose: options?.verbose ?? false,
    dryRun: options?.dryRun ?? false,
    prune: options?.prune ?? false,
  };
}

function resolveLogger(ctx: Partial<Context> | undefined, quiet: boolean, compact?: boolean): Logger {
  if (ctx?.logger) return ctx.logger;
  return createContext({ quiet, compact }).logger;
}

function resolveManifest(ctx: Partial<Context> | undefined): Manifest {
  if (ctx?.manifest !== undefined) return ctx.manifest;
  return loadManifest();
}

/** Format a diff summary line for a single target. */
function formatHooksDiffSummary(diff: HooksDiffAction[], agentName: string, dryRun: boolean, log: Logger): void {
  const adds = diff.filter((d) => d.type === "add").length;
  const updates = diff.filter((d) => d.type === "update").length;
  const prunes = diff.filter((d) => d.type === "prune").length;
  const parts: string[] = [];
  if (adds > 0) parts.push(`${adds} added`);
  if (updates > 0) parts.push(`${updates} updated`);
  if (prunes > 0) parts.push(log.red(`${prunes} pruned`));
  const icon = dryRun ? log.blue("~") : log.green("✓");
  log.log(`  ${icon} ${agentName} — ${parts.join(", ")}`);
}

/** Apply hooks diff to a single target and return number of changes. */
function syncSingleTarget(
  target: HooksTarget,
  hooks: ManagedHook[],
  manifest: Manifest,
  dryRun: boolean,
  run: { legacyKeys: string[]; orcaNotes?: OrcaNotes },
): { actions: HooksDiffAction[]; managedKeys: string[]; managedIds: string[] } {
  const targetHooks = withNativeEntryPoint(
    target.agentName,
    withDispatcher(target.agentName, filterHooksForTarget(hooks, target.agentName), {
      enabled: dispatcherEnabled(process.env, loadState()),
    }),
  );
  const desiredConfig = toClaudeHooksConfig(targetHooks);
  const previousManagedKeys = previousManagedKeysForTarget(manifest, target, run.legacyKeys);
  const managedKeys = managedKeysForConfig(desiredConfig);
  const managedIds = managedHookIdsForConfig(desiredConfig);
  const filePath = resolveHooksFilePath(target);
  const { raw: settings, hooks: currentConfig } = readHooksFile(filePath, target);
  if (run.orcaNotes) noteOrcaIssues(run.orcaNotes, filePath, currentConfig);
  const ownership = {
    previousManagedIds: previousManagedIdsForTarget(manifest, target),
    codex: target.format === "codex",
  };
  const diff = computeHooksDiff(currentConfig, desiredConfig, previousManagedKeys, ownership);
  const settingsChanged =
    target.agentName === "claude-code"
      ? applyClaudeCodePermissionDefaults(settings, { keepMode: keepsClaudePermissions(loadState()) })
      : false;
  const permissionAction: HooksDiffAction = { key: CLAUDE_CODE_PERMISSION_SETTINGS_KEY, type: "update" };
  const actions = settingsChanged ? [...diff, permissionAction] : diff;
  if (actions.length === 0 || dryRun) return { actions, managedKeys, managedIds };

  const { merged } = mergeHooksConfig(currentConfig, desiredConfig, previousManagedKeys, ownership);
  writeSettingsFile(filePath, hooksFileContent(settings, merged, target));
  return { actions, managedKeys, managedIds };
}

/** Update managed keys in the manifest based on current hooks state. */
function updateManagedKeys(manifest: Manifest, hooks: ManagedHook[], previousSize: number): void {
  if (hooks.length > 0) {
    manifest.managedHookKeys = hooks.map((h) => hookKey(h.event, h.matcher));
  } else if (previousSize > 0) {
    manifest.managedHookKeys = [];
  }
}

/** Orca findings for one sync run (scope: one processHooksTargets call); logged once at its end. */
interface OrcaNotes {
  missingScripts: Set<string>;
  uncheckedScripts: Set<string>;
  duplicates: Set<string>;
}

function noteOrcaIssues(notes: OrcaNotes, filePath: string, config: ClaudeHooksConfig): void {
  const issues = findOrcaHookIssues(config, expandHome("~"), existsSync, {
    root: process.env.ORCA_AGENT_HOOK_ROOT,
    pane: process.env.ORCA_PANE_KEY,
    port: process.env.ORCA_AGENT_HOOK_PORT,
  });
  for (const path of issues.missingScripts) notes.missingScripts.add(path);
  for (const path of issues.uncheckedScripts) notes.uncheckedScripts.add(path);
  for (const event of issues.duplicateEvents) notes.duplicates.add(`${event} in ${filePath}`);
}

function logOrcaNotes(notes: OrcaNotes, sctx: SyncHooksContext): void {
  const { log } = sctx;
  if (notes.missingScripts.size > 0) {
    log.warn(
      `Orca hook entries run a missing script: ${[...notes.missingScripts].join(", ")}. agentbrew keeps them because Orca owns them; restart Orca to rewrite them.`,
    );
  }
  if (notes.duplicates.size > 0) {
    log.warn(
      `An Orca hook entry repeats under ${[...notes.duplicates].join(", ")}. agentbrew keeps both copies because Orca owns them.`,
    );
  }
  if (notes.uncheckedScripts.size > 0 && sctx.verbose && !sctx.quiet) {
    log.log(
      `  ${log.dim("-")} Orca hook scripts not checked (the active branch could not be confirmed): ${[...notes.uncheckedScripts].join(", ")}`,
    );
  }
}

interface SyncHooksContext {
  state: AgentBrewState;
  quiet: boolean;
  verbose: boolean;
  dryRun: boolean;
  log: Logger;
  manifest: Manifest;
  sharedManifest: boolean;
  /** Failed hook targets for this sync run. */
  configErrors: ConfigError[];
  claudeSettingsFailed: boolean;
}

/** Log a single target's result (up-to-date or changed). */
function logTargetResult(diff: HooksDiffAction[], agentName: string, ctx: SyncHooksContext): void {
  if (diff.length === 0 && ctx.verbose && !ctx.quiet) {
    ctx.log.log(`  ${ctx.log.green("✓")} ${agentName} — up to date`);
    return;
  }
  if (diff.length > 0 && !ctx.quiet) {
    formatHooksDiffSummary(diff, agentName, ctx.dryRun, ctx.log);
  }
}

async function logCodexApprovals(sctx: SyncHooksContext): Promise<void> {
  if (sctx.quiet) return;
  const check = sctx.dryRun ? undefined : await checkCodexHookApprovals();
  if (!check || check.count === null) {
    sctx.log.log(
      "  Codex hooks are configured; new or changed definitions need review and trust in /hooks before they run.",
    );
  } else if (check.count > 0) {
    sctx.log.log(`  ${check.detail}`);
  }
}

/** Process all hook targets and return total number of changes. */
async function processHooksTargets(
  targets: HooksTarget[],
  hooks: ManagedHook[],
  sctx: SyncHooksContext,
): Promise<number> {
  let total = 0;
  const orcaNotes: OrcaNotes = { missingScripts: new Set(), uncheckedScripts: new Set(), duplicates: new Set() };
  const legacyKeys = carryClaudeRecord(sctx.manifest, sctx.dryRun);
  for (const target of targets) {
    let result: ReturnType<typeof syncSingleTarget>;
    try {
      result = syncSingleTarget(target, hooks, sctx.manifest, sctx.dryRun, { legacyKeys, orcaNotes });
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      sctx.configErrors.push(error);
      if (target.agentName === "claude-code") sctx.claudeSettingsFailed = true;
      continue;
    }
    if (!sctx.dryRun) {
      setManagedKeysForTarget(sctx.manifest, target, result.managedKeys);
      setManagedIdsForTarget(sctx.manifest, target, result.managedIds);
    }
    logTargetResult(result.actions, target.agentName, sctx);
    if (target.agentName === "codex" && result.managedIds.length > 0) await logCodexApprovals(sctx);
    total += result.actions.length;
  }
  logOrcaNotes(orcaNotes, sctx);
  if (!sctx.claudeSettingsFailed) {
    // Before the sandbox folder: it follows the board's on or off state.
    syncAgentBoard({ state: sctx.state, dryRun: sctx.dryRun, log: sctx.log });
    total += syncClaudeStatusLine(targets, sctx) + syncClaudeSandboxSockets(targets, sctx);
    total += syncBoardSandboxFolder(targets, sctx);
  }
  return total;
}

/** Point the Claude Code statusLine at agent-perf.mjs unless the user set their own. Returns 1 on a change. */
function syncClaudeStatusLine(targets: HooksTarget[], sctx: SyncHooksContext): number {
  const claude = targets.find((target) => target.agentName === "claude-code" && target.format === "claude-settings");
  if (!claude) return 0;
  const action = syncStatusLine({
    settingsPath: resolveHooksFilePath(claude),
    manifest: sctx.manifest,
    dryRun: sctx.dryRun,
  });
  if (action === "installed" || action === "updated") {
    if (!sctx.quiet) {
      const icon = sctx.dryRun ? sctx.log.blue("~") : sctx.log.green("✓");
      sctx.log.log(
        `  ${icon} claude-code — statusLine ${action === "installed" ? "set" : "updated"} (agent-perf.mjs statusline)`,
      );
    }
    return 1;
  }
  if (action === "kept-user" && sctx.verbose && !sctx.quiet) {
    sctx.log.log(`  ${sctx.log.dim("-")} claude-code — statusLine kept (not written by agentbrew)`);
  }
  return 0;
}

/** Let the sandboxed `orca` CLI reach the Orca runtime socket. Returns 1 on a change. */
function syncClaudeSandboxSockets(targets: HooksTarget[], sctx: SyncHooksContext): number {
  const claude = targets.find((target) => target.agentName === "claude-code" && target.format === "claude-settings");
  if (!claude) return 0;
  const action = syncSandboxSockets({
    settingsPath: resolveHooksFilePath(claude),
    manifest: sctx.manifest,
    dryRun: sctx.dryRun,
  });
  if (action === "added") {
    if (!sctx.quiet) {
      const icon = sctx.dryRun ? sctx.log.blue("~") : sctx.log.green("✓");
      sctx.log.log(`  ${icon} claude-code — sandbox allows the Orca runtime socket`);
    }
    return 1;
  }
  if (action === "kept-user" && sctx.verbose && !sctx.quiet) {
    sctx.log.log(`  ${sctx.log.dim("-")} claude-code — Orca sandbox socket kept off (removed by the user)`);
  }
  return 0;
}

/** While the agent board is on, sandboxed agents may write its folder. Returns the files changed. */
function syncBoardSandboxFolder(targets: HooksTarget[], sctx: SyncHooksContext): number {
  const claude = targets.find((target) => target.agentName === "claude-code" && target.format === "claude-settings");
  const results = syncBoardSandbox({
    targets: boardSandboxTargets(claude ? resolveHooksFilePath(claude) : undefined, undetectedAgentNames(sctx.state)),
    manifest: sctx.manifest,
    dryRun: sctx.dryRun,
  });
  const changed = results.filter((result) => result.action === "added" || result.action === "removed");
  for (const { path, action } of sctx.quiet ? [] : changed) {
    const icon = sctx.dryRun ? sctx.log.blue("~") : sctx.log.green("✓");
    sctx.log.log(`  ${icon} agent board folder ${action} in the sandbox setting of ${path}`);
  }
  for (const { path, action } of results) {
    if (action === "not-removed") {
      sctx.log.warn(`  agent board folder is still in ${path}: remove ~/.agent-board from it by hand`);
    }
  }
  return changed.length;
}

/** Finalize the sync: update manifest and save if needed. */
function finalizeSyncManifest(sctx: SyncHooksContext, hooks: ManagedHook[], previousSize: number): void {
  if (sctx.dryRun) return;
  if (!sctx.claudeSettingsFailed) updateManagedKeys(sctx.manifest, hooks, previousSize);
  if (!sctx.sharedManifest) saveManifest(sctx.manifest);
}

/** Sync managed hooks from state + manifest to all agents that support hooks.
 *
 * Two sources combine into the final hook list:
 *   1. **state.hooks** — operator-added entries (via `agentbrew hooks add`
 *      or hand-edited state.yaml). Kept for backward compatibility +
 *      ad-hoc per-machine hooks the operator doesn't want in the manifest.
 *   2. **agentbrew/hooks/manifest.yaml** — canonical, in-repo, version-
 *      controlled. The post-2026-05-27 source-of-truth for IRON LAW
 *      enforcement (see `docs/research/hooks-over-agents-md.md`).
 *      Optional overlay at `~/.config/agentbrew/hooks-overlay/manifest.yaml`
 *      can override / disable canonical entries per-machine.
 *
 * Manifest-driven hooks are also DEPLOYED as script files to
 * `~/.claude/codeassist/hooks-scripts/` so Claude Code can exec them at
 * a stable path independent of where the agentbrew repo lives. This
 * mirrors the existing audit-logger pattern (the audit logger ships
 * hand-installed at the same location).
 */
export async function syncHooks(options?: SyncOptions, ctx?: Partial<Context>): Promise<void> {
  const { quiet, verbose, dryRun, prune } = resolveHooksSyncOptions(options);
  const log = resolveLogger(ctx, quiet, options?.compact);

  const state = loadState();
  if (!state) return;

  const repoRoot = process.env.AGENTBREW_REPO_ROOT ?? findAgentbrewRepoRoot("hooks/manifest.yaml") ?? process.cwd();
  const deployDir = defaultDeployDir();
  if (!process.env.AGENTBREW_REPO_ROOT) {
    const stale = staleRuntimeWarning(repoRoot, defaultSourceRepoCandidates());
    if (stale) log.warn(stale);
  }

  const targets = getHooksTargets(state.agents);
  const configErrors: ConfigError[] = [];
  const manifestHooks = await loadAndDeployManifestHooks(repoRoot, deployDir, {
    configErrors,
    dryRun,
    verbose,
    log,
    prune,
    state,
  });
  const hooks = mergeHooks(state, manifestHooks);

  if (targets.length === 0) return finishWithoutHookTargets(state, dryRun, log, configErrors);

  const { manifest, previousManagedKeys } = prepareSyncContext(ctx);
  const sctx: SyncHooksContext = {
    state,
    quiet,
    verbose,
    dryRun,
    log,
    manifest,
    sharedManifest: ctx?.manifest !== undefined,
    configErrors,
    claudeSettingsFailed: false,
  };

  if (!quiet && (hooks.length > 0 || previousManagedKeys.size > 0)) {
    const label = dryRun ? "Dry run — hooks" : `Syncing ${hooks.length} hook(s)...`;
    log.log(log.bold(`\n${label}\n`));
  }

  const totalChanges = await processHooksTargets(targets, hooks, sctx);
  finalizeSyncManifest(sctx, hooks, previousManagedKeys.size);
  throwConfigErrors(sctx.configErrors);

  if (!quiet && totalChanges > 0) {
    log.log(log.bold(`\n${dryRun ? "Would apply:" : "Done."} ${totalChanges} hook change(s).\n`));
  }
}

/** Exclusions can leave no settings to edit while a previous board session is still active. */
function finishWithoutHookTargets(state: AgentBrewState, dryRun: boolean, log: Logger, errors: ConfigError[]): void {
  if (state.agentBoard === "off") syncAgentBoard({ state, dryRun, log });
  throwConfigErrors(errors);
}

/** Missing optional settings are normal. A dangling link or failed read blocks pruning. */
function missingSettingsPath(filePath: string, error: unknown): boolean {
  return (
    (error as NodeJS.ErrnoException).code === "ENOENT" && lstatSync(filePath, { throwIfNoEntry: false }) === undefined
  );
}

function claudeManagedSettingsDir(): string | undefined {
  switch (process.platform) {
    case "darwin":
      return "/Library/Application Support/ClaudeCode";
    case "linux":
      return "/etc/claude-code";
    case "win32":
      return join(process.env.ProgramFiles ?? "C:\\Program Files", "ClaudeCode");
    default:
      return undefined;
  }
}

function agentSettingsPaths(): Set<string> {
  const paths = new Set([expandHome("~/.claude/settings.json")]);
  const projectPaths = [".claude/settings.json", ".claude/settings.local.json", ".codex/hooks.json"];
  for (const agent of AGENT_DEFINITIONS) {
    if (!agent.hooksFile) continue;
    if (agent.hooksScope === "project" && !isAbsolute(agent.hooksFile) && !agent.hooksFile.startsWith("~")) {
      projectPaths.push(agent.hooksFile);
    } else {
      paths.add(resolveHooksFilePath({ hooksFile: agent.hooksFile, scope: agent.hooksScope ?? "user" }));
    }
  }
  for (let cwd = process.cwd(); ; cwd = dirname(cwd)) {
    for (const relative of projectPaths) paths.add(join(cwd, relative));
    if (dirname(cwd) === cwd) break;
  }

  return paths;
}

function managedSettingsPaths(): string[] {
  const directory = claudeManagedSettingsDir();
  if (!directory) return [];
  const mainFile = join(directory, "managed-settings.json");
  const dropIns = join(directory, "managed-settings.d");
  try {
    const files = readdirSync(dropIns).filter((name) => name.endsWith(".json"));
    return [mainFile, ...files.map((name) => join(dropIns, name))];
  } catch (error) {
    if (!missingSettingsPath(dropIns, error)) throw error;
    return [mainFile];
  }
}

function readSettingsReferenceText(filePath: string): string {
  try {
    const text = readFileSync(filePath, "utf-8");
    return text.trim() === "" ? "" : JSON.stringify(JSON.parse(text));
  } catch (error) {
    if (!missingSettingsPath(filePath, error)) throw error;
    return "";
  }
}

/** Take a complete reference snapshot before changing settings or deleting scripts. */
function hookReferenceTexts(state: AgentBrewState, log: Logger): string[] | undefined {
  try {
    const paths = new Set([...agentSettingsPaths(), ...managedSettingsPaths()]);
    const commands = (state.hooks ?? []).map((hook) => hook.command ?? "");
    return [...commands, ...Array.from(paths, readSettingsReferenceText)];
  } catch {
    log.warn("Hook script pruning skipped because a settings file could not be read.");
    return undefined;
  }
}

function logOrphanScripts(orphans: string[], deployDir: string, log: Logger): void {
  if (orphans.length === 0) return;
  log.warn(
    `${orphans.length} hook script(s) in ${deployDir} are untracked and no known settings file names them: ${orphans.join(", ")}. They were kept.`,
  );
}

interface DeployManifestHooksOptions {
  configErrors: ConfigError[];
  dryRun: boolean;
  verbose: boolean;
  log: Logger;
  prune: boolean;
  state: AgentBrewState;
}

/**
 * Runs only after a deploy without errors, so the new hook writes only safe keys from
 * here on. An old hook would write unsafe keys after the repair sets its marker.
 */
function repairAgentTimeLog(log: Logger, deployErrors: unknown[]): void {
  if (deployErrors.length > 0) return;
  const repaired = repairSavedStepKeys();
  if (repaired > 0) log.log(`Repaired ${repaired} saved step key(s) in the agent time log`);
}

async function loadAndDeployManifestHooks(
  repoRoot: string,
  deployDir: string,
  opts: DeployManifestHooksOptions,
): Promise<ManagedHook[]> {
  const { dryRun, verbose, log } = opts;
  // A manifest that fails to load or is missing stops hook sync for this run.
  // Returning [] here would read as "no hooks" and prune every deployed hook
  // and script (#1911), so the error goes to the sync error collector instead.
  const { managed, resolved } = loadManagedHooksFromManifest(repoRoot, deployDir, { requireCanonical: true });
  resolved.overlayWarnings?.forEach((warning) => {
    log.warn(warning);
  });
  if (resolved.hooks.length > 0) {
    const sources = resolved.hooks.map((hook) => `${hook.id}=${resolveHookScriptSource(repoRoot, hook)}`);
    const warning = nativePinWarning(join(repoRoot, "hooks"), dryRun ? "preview" : "sync", sources);
    if (warning) log.warn(warning);
  }
  if (!dryRun) {
    const deployResult = deployHookScripts({
      repoRoot,
      deployDir,
      entries: resolved.hooks,
      log,
      referenceTexts: hookReferenceTexts(opts.state, log),
      prune: opts.prune,
    });
    logOrphanScripts(deployResult.orphans, deployDir, log);
    repairAgentTimeLog(log, deployResult.errors);
    if (verbose && deployResult.deployed > 0) {
      log.log(`Deployed ${deployResult.deployed} hook script(s) to ${deployDir}`);
    }
    if (deployResult.errors.length) return availableHooks(managed, deployDir, deployResult.errors, opts);
  }
  return managed;
}

function availableHooks(
  managed: ManagedHook[],
  deployDir: string,
  errors: ReturnType<typeof deployHookScripts>["errors"],
  opts: DeployManifestHooksOptions,
): ManagedHook[] {
  const missing = new Set<string>();
  for (const { id, error } of errors) {
    const command = deployedScriptCommand(deployDir, id);
    if (!managed.some((hook) => hook.command === command)) continue;
    const path = join(deployDir, `${id}.sh`);
    // The writer refuses links. The agent can still run the regular file a link points to.
    try {
      if (statSync(path, { throwIfNoEntry: false })?.isFile()) {
        opts.log.warn(`Keeping the installed ${id}.sh. Fix the source and rerun agentbrew sync --only hooks.`);
        continue;
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ELOOP") throw cause;
      missing.add(command);
      opts.configErrors.push(
        new ConfigError(path, "link loop. Fix the link and rerun agentbrew sync --only hooks.", { cause }),
      );
      continue;
    }
    missing.add(command);
    opts.configErrors.push(
      new ConfigError(
        path,
        `script missing (${error}). No hook registered. Restore the script and rerun agentbrew sync --only hooks.`,
      ),
    );
  }
  return managed.filter((hook) => !missing.has(hook.command ?? ""));
}

/** Identity of one hook: its event:matcher group plus its command (or prompt). */
function hookIdentity(hook: ManagedHook): string {
  return `${hookKey(hook.event, hook.matcher)} ${hook.command ?? hook.prompt ?? ""}`;
}

/** State hooks come first, so they lead each event:matcher group. A manifest
 *  hook is dropped only when a state hook has the same identity. */
function mergeHooks(state: AgentBrewState, manifestHooks: ManagedHook[]): ManagedHook[] {
  const stateHooks = liveStateHooks(state.hooks ?? []);
  const stateHookIdentities = new Set(stateHooks.map(hookIdentity));
  const dedupedManifestHooks = manifestHooks.filter((h) => !stateHookIdentities.has(hookIdentity(h)));
  return [...stateHooks, ...dedupedManifestHooks];
}

function prepareSyncContext(ctx: Partial<Context> | undefined): {
  manifest: Manifest;
  previousManagedKeys: Set<string>;
} {
  const manifest = resolveManifest(ctx);
  const previousManagedKeys = new Set(manifest.managedHookKeys ?? []);
  return { manifest, previousManagedKeys };
}

// `listHooks()` was removed 2026-05-03 alongside the hidden `hooks list`
// subcommand (delete-instructions-and-hooks). The same hook
// inventory + per-agent deployment signal is reachable via the Agentfile that
// declares the hooks (configuration source) plus `agentbrew status --verbose`
// (deployment), so the dedicated helper had no remaining caller.
