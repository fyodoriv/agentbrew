/**
 * Hook manifest reader + translator.
 *
 * Reads `agentbrew/hooks/manifest.yaml` (canonical, in-repo) and the
 * optional `~/.config/agentbrew/hooks-overlay/manifest.yaml` (per-machine
 * overlay). Merges them: overlay entries with matching `id` REPLACE the
 * canonical entry; canonical entries with `id` listed in overlay
 * `disabled:` are skipped. IDs in `deploy_only:` keep their scripts
 * without a registration. Entries with `defaultEnabled: false` are
 * opt-in. Their scripts deploy even when the hooks are off.
 *
 * Output: an array of `ManagedHook` records ready for the existing
 * `syncHooks()` pipeline at `src/sync/hooks-sync.ts`. The script files
 * themselves get deployed by `deployHookScripts()` (sibling module).
 *
 * **Why this layer**: the existing `syncHooks()` reads `state.hooks`
 * (user-added). This module produces additional ManagedHook entries
 * from the declarative manifest. Both lists merge into the final
 * settings.json["hooks"] write — the manifest is the canonical source-
 * of-truth, state.hooks is operator-added (e.g. via `agentbrew hooks add`).
 *
 * **Test**: `src/hooks/manifest.test.ts` — runs against the actual
 * `agentbrew/hooks/manifest.yaml` to verify the canonical entries parse.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import yaml from "js-yaml";
import { builtCliRoot, rebuildCommand } from "../cli-build-health.js";
import { logSkipped } from "../core/logger.js";
import type { ManagedHook } from "../types.js";
import { deployedScriptCommand } from "./native-entry.js";

/** Canonical Claude Code event names — kept narrow to catch typos at parse time. */
const VALID_EVENTS = new Set([
  "PreToolUse",
  "PermissionDenied",
  "PostToolUse",
  "PostToolUseFailure",
  "UserPromptSubmit",
  "Stop",
  "SubagentStop",
  "SessionStart",
  "SessionEnd",
  "PreCompact",
  "Notification",
]);

const VALID_TIERS = new Set(["deterministic", "local-judge"]);
/** `<deploy dir>/dispatch.sh` is the dispatcher (src/hooks/dispatch.ts); no hook may take that file name. */
const RESERVED_ID = "dispatch";
const VALID_VERDICTS = new Set(["allow", "block", "warn", "mutate"]);

/**
 * One hook entry in the manifest. The shape is more verbose than the
 * `ManagedHook` it produces — extra fields (sourceRule, tier, verdict)
 * are documentation that the operator + reviewer + future-self need;
 * `syncHooks()` doesn't use them.
 */
export interface ManifestHookEntry {
  id: string;
  description: string;
  event: string;
  matcher?: string;
  script: string;
  /** `local-judge` hooks run only on rare events, warn first, and fail open when the loopback model is unavailable. */
  tier: "deterministic" | "local-judge";
  verdict: "allow" | "block" | "warn" | "mutate";
  bypassEnvVar?: string;
  sourceRule?: string;
  agents?: string[];
  /** `false` makes the hook opt-in per machine via the overlay `enabled:` list. Omitted means on. */
  defaultEnabled?: boolean;
  /** With `defaultEnabled: false`: on anyway on a corporate machine. */
  enableOnCorporate?: boolean;
  /** `true` lets Claude Code run the hook in the background; the tool call does not wait for it. */
  async?: boolean;
  /** `true` keeps the hook out of the hook dispatcher: it runs as its own command, in its own process. */
  isolate?: boolean;
}

interface ManifestFile {
  version: number;
  hooks: ManifestHookEntry[];
  /** Overlay manifests can list canonical hook IDs to disable on this machine. */
  disabled?: string[];
  /** Overlay manifests can list `defaultEnabled: false` hook IDs to turn on for this machine. */
  enabled?: string[];
  /** Keep the script available to an external gate without registering the hook. */
  deploy_only?: string[];
}

/** Resolved manifest after merging canonical + overlay. */
export interface ResolvedManifest {
  /** All hook entries whose scripts deploy (canonical minus disabled, plus overlay additions). */
  hooks: ManifestHookEntry[];
  /** Hook IDs that were explicitly disabled by overlay. */
  disabledByOverlay: string[];
  /** Hook IDs that the overlay `enabled:` list turned on. */
  enabledByOverlay: string[];
  deployOnly: string[];
  overlayWarnings?: string[];
  /** Hook IDs in `hooks` with `defaultEnabled: false` and no overlay `enabled:` entry: deployed, not wired. */
  offByDefault: string[];
  /** Hook IDs in overlay that REPLACED a canonical entry. */
  overrides: string[];
}

/** The one corporate-role check, shared with the from-work-machine label (issue 2682). */
function isCorporateMachine(repoRoot: string): boolean {
  const script = join(repoRoot, "hooks", "lib", "work-machine-label.sh");
  return existsSync(script) && spawnSync("bash", [script, "corporate"], { timeout: 10_000 }).status === 0;
}

/** IDs of `defaultEnabled: false` hooks that nothing turns on for this machine. */
function hooksOffByDefault(repoRoot: string, hooks: ManifestHookEntry[], enabled: Set<string>): string[] {
  const corporate = hooks.some((entry) => entry.enableOnCorporate) && isCorporateMachine(repoRoot);
  return hooks
    .filter((entry) => entry.defaultEnabled === false && !enabled.has(entry.id))
    .filter((entry) => !(corporate && entry.enableOnCorporate))
    .map((entry) => entry.id);
}

/** Default location of the canonical manifest, relative to the agentbrew repo root. */
export function canonicalManifestPath(repoRoot: string): string {
  return join(repoRoot, "hooks", "manifest.yaml");
}

/** Default location of the per-machine overlay manifest. */
export function overlayManifestPath(): string {
  return join(homedir(), ".config", "agentbrew", "hooks-overlay", "manifest.yaml");
}

/**
 * What to do when a manifest holds a value this CLI does not know: a later
 * release may have added it, so name this CLI and the command that updates it.
 */
export function olderCliHint(manifestPath: string, cliRoot: string | null = builtCliRoot()): string {
  const lead = "Fix a typo, or this CLI is older than this manifest:";
  if (!cliRoot) return `${lead} update your Agentbrew source checkout, then retry.`;
  const at = `${lead} the CLI at ${cliRoot} needs an update:`;
  if (!existsSync(join(cliRoot, ".git"))) return `${at} reinstall Agentbrew from your normal installation source.`;
  // A manifest inside the CLI's own checkout is already new; only dist/ is behind.
  const command = resolve(manifestPath).startsWith(resolve(cliRoot) + sep)
    ? rebuildCommand(cliRoot)
    : `(cd ${cliRoot} && git pull --ff-only && npm run build)`;
  return `${at} run \`${command}\`, then retry.`;
}

/**
 * Load and parse a single manifest file. Returns the parsed contents or
 * null if the file doesn't exist (overlay is optional). Throws on
 * malformed YAML or schema-invalid entries — the operator wants to
 * know IMMEDIATELY if their manifest is broken, not at first hook fire.
 */
export function loadManifestFile(path: string): ManifestFile | null {
  if (!existsSync(path)) return null;
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    logSkipped(`hook manifest: cannot read ${path}`, err);
    return null;
  }
  const parsed = yaml.load(raw) as unknown;
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`hook manifest: ${path} is not a YAML object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) {
    throw new Error(
      `hook manifest: ${path} has unsupported version ${obj.version} (only 1 supported). ${olderCliHint(path)}`,
    );
  }
  const hooks = (obj.hooks ?? []) as unknown[];
  if (!Array.isArray(hooks)) {
    throw new Error(`hook manifest: ${path} hooks field is not an array`);
  }
  for (const field of ["disabled", "enabled", "deploy_only"]) {
    const ids = obj[field] ?? [];
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id)) {
      throw new Error(`hook manifest: ${path} ${field} field must be an array of non-empty strings`);
    }
  }
  for (const [i, entry] of hooks.entries()) {
    validateEntry(entry as Record<string, unknown>, path, i);
  }
  return obj as unknown as ManifestFile;
}

function validateRequiredString(where: string, id: string, field: string, value: unknown): void {
  if (typeof value !== "string" || !value) {
    throw new Error(`${where} (${id}): ${field} must be a non-empty string`);
  }
}

interface ValidationContext {
  path: string;
  where: string;
  id: string;
  field: string;
}

function validateEnum(ctx: ValidationContext, value: unknown, validSet: Set<string>, validDesc: string): void {
  if (typeof value !== "string" || !validSet.has(value)) {
    const problem = `${ctx.where} (${ctx.id}): ${ctx.field} '${value}' must be ${validDesc}`;
    throw new Error(`${problem}. ${olderCliHint(ctx.path)}`);
  }
}

function validateOptionalString(ctx: ValidationContext, value: unknown): void {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`${ctx.where} (${ctx.id}): ${ctx.field} must be a string or omitted`);
  }
}

function validateOptionalStringArray(ctx: ValidationContext, value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item)) {
    throw new Error(`${ctx.where} (${ctx.id}): ${ctx.field} must be an array of non-empty strings or omitted`);
  }
}

/** Validate a single manifest entry. Throws with a precise error message
 *  identifying the file + index + missing/invalid field. */
function validateEntry(entry: Record<string, unknown>, path: string, index: number): void {
  const where = `${path} hooks[${index}]`;
  const id = entry.id as string;
  validateRequiredString(where, id, "id", entry.id);
  validateRequiredString(where, id, "description", entry.description);
  validateEnum(
    { path, where, id, field: "event" },
    entry.event,
    VALID_EVENTS,
    `one of ${[...VALID_EVENTS].join(", ")}`,
  );
  validateRequiredString(where, id, "script", entry.script);
  validateEnum({ path, where, id, field: "tier" }, entry.tier, VALID_TIERS, "deterministic or local-judge");
  validateEnum({ path, where, id, field: "verdict" }, entry.verdict, VALID_VERDICTS, "allow, block, warn, or mutate");
  validateOptionalString({ path, where, id, field: "matcher" }, entry.matcher);
  validateOptionalString({ path, where, id, field: "bypassEnvVar" }, entry.bypassEnvVar);
  validateOptionalStringArray({ path, where, id, field: "agents" }, entry.agents);
  if (entry.id === RESERVED_ID) {
    throw new Error(`${where} (${id}): id '${RESERVED_ID}' is the hook dispatcher's own script name`);
  }
  for (const field of ["defaultEnabled", "enableOnCorporate", "async", "isolate"] as const) {
    if (entry[field] !== undefined && typeof entry[field] !== "boolean") {
      throw new Error(`${where} (${id}): ${field} must be a boolean or omitted`);
    }
  }
}

/** Load the canonical manifest; with `required`, a missing file throws. */
function loadCanonicalManifest(repoRoot: string, required: boolean): ManifestFile | null {
  const path = canonicalManifestPath(repoRoot);
  const canonical = loadManifestFile(path);
  if (!canonical && required) {
    throw new Error(`hook manifest: ${path} not found (agentbrew repo root resolved to ${repoRoot})`);
  }
  return canonical;
}

function resolveDeployOnly(
  overlay: ManifestFile | null,
  hooks: ManifestHookEntry[],
  disabled: Set<string>,
  enabled: Set<string>,
): { deployOnly: string[]; unknown: string[] } {
  const deployOnly: string[] = [];
  const unknown: string[] = [];
  for (const id of new Set(overlay?.deploy_only)) {
    const conflict = disabled.has(id) ? "disabled" : enabled.has(id) ? "enabled" : undefined;
    if (conflict) {
      throw new Error(`hook manifest: ${id} appears in deploy_only and ${conflict}. Remove it from one list.`);
    }
    if (hooks.some((hook) => hook.id === id)) deployOnly.push(id);
    else unknown.push(id);
  }
  return { deployOnly, unknown };
}

function overlayWarnings(
  list: "deploy_only" | "disabled",
  hooks: ManifestHookEntry[],
  ids: string[],
  unknown: string[] = [],
): string[] {
  const blocking = hooks.filter((hook) => hook.verdict === "block" && ids.includes(hook.id)).map((hook) => hook.id);
  const messages: string[] = [];
  if (unknown.length) messages.push(`Skipped unknown hook IDs: ${unknown.join(", ")}.`);
  if (blocking.length) messages.push(`Agents will not automatically run these blocking hooks: ${blocking.join(", ")}.`);
  return messages.length ? [`Warning: ${list}: ${messages.join(" ")}`] : [];
}

/**
 * Resolve the canonical manifest layered with optional overlay.
 *
 * Merge rules:
 *   - overlay entries with matching `id` REPLACE canonical entries
 *   - overlay `disabled:` list of IDs removes those entries
 *   - overlay `deploy_only:` keeps scripts in the list but skips registration
 *   - new IDs in overlay get ADDED to the final list
 *   - `defaultEnabled: false` entries (after overrides) stay in the list
 *     but are reported in `offByDefault` unless overlay `enabled:` names them
 *
 * Returns a `ResolvedManifest` with the final hook list + diagnostics
 * about what overlay actions fired (operator-visible drift surface).
 */
export function resolveManifest(
  repoRoot: string,
  opts?: { overlayPath?: string; requireCanonical?: boolean },
): ResolvedManifest {
  const canonical = loadCanonicalManifest(repoRoot, opts?.requireCanonical === true);
  const overlayPathResolved = opts?.overlayPath ?? overlayManifestPath();
  const overlay = loadManifestFile(overlayPathResolved);

  const disabled = new Set(overlay?.disabled ?? []);
  const overlayById = new Map<string, ManifestHookEntry>();
  for (const entry of overlay?.hooks ?? []) {
    overlayById.set(entry.id, entry);
  }

  const hooks: ManifestHookEntry[] = [];
  const overrides: string[] = [];
  const canonicalIds = new Set<string>();

  const canonicalHooks = canonical?.hooks ?? [];
  for (const entry of canonicalHooks) {
    canonicalIds.add(entry.id);
    if (disabled.has(entry.id)) continue;
    const override = overlayById.get(entry.id);
    if (override) {
      hooks.push(override);
      overrides.push(entry.id);
    } else {
      hooks.push(entry);
    }
  }
  // Overlay-only entries (additions, not overrides)
  for (const [id, entry] of overlayById.entries()) {
    if (!canonicalIds.has(id)) {
      hooks.push(entry);
    }
  }

  const enabled = new Set(overlay?.enabled ?? []);
  const { deployOnly, unknown } = resolveDeployOnly(overlay, hooks, disabled, enabled);
  const offByDefault = hooksOffByDefault(repoRoot, hooks, enabled);

  return {
    hooks,
    disabledByOverlay: [...disabled],
    enabledByOverlay: [...enabled],
    deployOnly,
    overlayWarnings: [
      ...overlayWarnings("deploy_only", hooks, deployOnly, unknown),
      ...overlayWarnings("disabled", canonicalHooks, [...disabled]),
    ],
    offByDefault,
    overrides,
  };
}

/**
 * Translate a manifest entry into a `ManagedHook` ready for the existing
 * `syncHooks()` pipeline.
 *
 * The translation is straightforward: the manifest's `script` path
 * (relative to agentbrew/hooks/) becomes the absolute path to the
 * deployed copy in `~/.claude/codeassist/hooks-scripts/<id>.sh`. The
 * deployed path is what Claude Code actually exec's at hook fire time.
 *
 * `deployScriptDir` is the absolute path of the deploy target — the
 * caller (sync engine) controls it so tests can deploy to a temp dir.
 */
export function manifestEntryToManagedHook(entry: ManifestHookEntry, deployScriptDir: string): ManagedHook {
  const hook: ManagedHook = {
    event: entry.event,
    matcher: entry.matcher,
    type: "command",
    command: deployedScriptCommand(deployScriptDir, entry.id),
    // Leave room for process startup on endpoint-managed hosts.
    timeout: 15,
    agents: entry.agents,
    source: "agentbrew-hooks-manifest",
  };
  if (entry.async) hook.async = true;
  if (entry.isolate) hook.isolate = true;
  return hook;
}

/**
 * Top-level helper: read both manifests, return the final ManagedHook[]
 * the sync engine should feed into `syncHooks()`. Hooks in `offByDefault` or `deployOnly`
 * are left out of `managed`; `resolved.hooks` still lists them so their
 * scripts deploy.
 *
 * Throws on schema-invalid manifest (operator wants immediate feedback).
 * With `requireCanonical`, also throws when the canonical manifest is
 * missing, so a caller that prunes never reads "no manifest" as "no hooks".
 */
export function loadManagedHooksFromManifest(
  repoRoot: string,
  deployScriptDir: string,
  opts?: { overlayPath?: string; requireCanonical?: boolean },
): { managed: ManagedHook[]; resolved: ResolvedManifest } {
  const resolved = resolveManifest(repoRoot, opts);
  const unwired = new Set([...resolved.offByDefault, ...resolved.deployOnly]);
  const managed = resolved.hooks
    .filter((entry) => !unwired.has(entry.id))
    .map((entry) => manifestEntryToManagedHook(entry, deployScriptDir));
  return { managed, resolved };
}

/** Resolve the absolute path of a hook script source file, given the
 *  manifest entry's `script` field (relative to agentbrew/hooks/) and
 *  the repo root. */
export function resolveScriptSource(repoRoot: string, scriptRelative: string): string {
  return resolve(join(repoRoot, "hooks", scriptRelative));
}

/** Same for overlay — resolves relative to ~/.config/agentbrew/hooks-overlay/. */
export function resolveOverlayScriptSource(scriptRelative: string): string {
  return resolve(join(dirname(overlayManifestPath()), scriptRelative));
}
