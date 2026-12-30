// Pattern: Declarative desired-state configuration (Burgess 1995, "A site configuration engine" (CFEngine)). See VISION.md "Pattern conformance index".

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import chalk from "chalk";
import yaml from "js-yaml";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { buildEntry, leaveOutSecretServers } from "./agentfile-mutate.js";
import { LOCAL_SKILL_DIRECTORY_ORIGIN } from "./agentfile-skill-directories.js";
import { loadCatalog } from "./catalog/types.js";
import { AGENTFILE_NAMES } from "./core/agentfile-names.js";
import { fixDeprecatedMemoryServerArgs } from "./mcp/mcpm-hygiene.js";
import { MEMORY_MANAGED_SERVER_NAME, MEMORY_MANAGED_SOURCE } from "./memory/constants.js";
import { SHARED_RULES_PATH } from "./paths.js";
import { parseSkillsOff, SkillsOffShapeError, serializeSkillsOff } from "./skills-off.js";
import { loadState, requireState } from "./state.js";
import type { AgentBrewState, McpServer, Source } from "./types.js";
import { expandHome } from "./utils.js";

// ── Types ─────────────────────────────────────────────────────────────────────

/** An MCP server entry in an Agentfile — either a catalog shorthand or full spec. */
type AgentfileMcpEntry =
  | string
  | {
      name: string;
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      url?: string;
      transport?: "sse";
      headers?: Record<string, string>;
    };

/** A hook entry in an Agentfile. */
export interface AgentfileHookEntry {
  event: string;
  command?: string;
  matcher?: string;
  type?: "command" | "prompt";
  prompt?: string;
  timeout?: number;
  /** Agent names that get this hook. Absent or empty means every hook target. */
  agents?: string[];
  async?: boolean;
  asyncRewake?: boolean;
  once?: boolean;
  if?: string;
  statusMessage?: string;
}

/** Warning about an Agentfile entry that may indicate misconfiguration. */
interface AgentfileWarning {
  type: "unknown-server";
  message: string;
}

/** Raw parsed Agentfile structure. */
export interface Agentfile {
  mcp?: AgentfileMcpEntry[];
  skills?: string[];
  /** Skills sync deploys nowhere: folder name to the reason it is off. See src/skills-off.ts. */
  skillsOff?: Record<string, string>;
  /** Local folders whose scanned skills, including future additions, all deploy. */
  skillDirectories?: string[];
  sources?: string[];
  commands?: string[];
  agents?: string[];
  rules?: string;
  hooks?: AgentfileHookEntry[];
  recommended?: boolean;
  /** Agent names to mark as `detected: false` even when their config dirs exist.
   *  Used to deliberately exclude agents the user / org no longer cares about,
   *  so every sync path that respects `detected` (rules, skills, commands, mcp,
   *  hooks, agents, instructions) skips them. Filesystem dirs are NOT deleted;
   *  the exclusion is purely a sync-time filter. */
  excludeAgents?: string[];
  /** Legacy `/work` steps: still parsed so old Agentfiles load, but ignored. /work moved to careerbrew (#610). */
  workSteps?: AgentfileWorkStep[];
  /** App checkouts `/work` fast-forwards before the first step, next to the plugin's own folder (paths; `~` allowed). */
  workCheckouts?: string[];
  /** Default model id to deploy to every detected agent that declares a
   *  `modelConfig` surface in agents.yaml (claude-code, codex today).
   *  Absent means model sync is off. */
  defaultModel?: string;
  /** Per-agent exceptions to `defaultModel`, keyed by agent name. A string
   *  replaces the model id for that agent; `null` skips the agent (e.g. the
   *  model is not available on that agent's provider/gateway yet). */
  modelOverrides?: Record<string, string | null>;
  /** Default reasoning effort written next to `defaultModel` for agents whose
   *  `modelConfig` declares an `effortPath` (claude-code, codex today). */
  defaultEffort?: string;
  /** Task backend declaration — "tasks-md" (default), "github-issues", or "jira".
   *  See docs/task-backend-contract.md for the full contract. */
  task_backend?: "tasks-md" | "github-issues" | "jira";
  /** GitHub owner/repo for the github-issues backend (optional; default is the current repo). */
  repo?: `${string}/${string}`;
  /** GitHub Project number for the github-issues backend (optional). */
  project?: number;
  /** Jira project key for the jira backend (optional). */
  jira_project?: string;
  /** Optional semantic memory runtime toggle from Agentfile. */
  memory?: { enabled?: boolean };
  /** Relative paths to memory pack directories (resolved at apply/team set). */
  memoryPacks?: string[];
  /** Workspace folders (paths or `tasks workspaces` names) whose per-repo Agentfiles `sync` folds in. See src/core/workspaces.ts. */
  workspaceRoots?: string[];
  /** Skill names sync adds to aider's `read:` list (`~/.agents/skills/<name>/SKILL.md`). See src/sync/aider-read.ts. */
  aiderReadSkills?: string[];
}

// ── Agentfile names (checked in priority order) ───────────────────────────────

/** Agentfile names checked in priority order — .yaml first for tooling compatibility. */
export { AGENTFILE_NAMES } from "./core/agentfile-names.js";

// ── Parsing ───────────────────────────────────────────────────────────────────

/** Parse a single raw YAML entry into an AgentfileHookEntry, or undefined if invalid. */
function parseSingleHookEntry(entry: unknown): AgentfileHookEntry | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const obj = entry as Record<string, unknown>;
  if (typeof obj.event !== "string") return undefined;
  const hook: AgentfileHookEntry = { event: obj.event };
  if (typeof obj.command === "string") hook.command = obj.command;
  if (typeof obj.matcher === "string") hook.matcher = obj.matcher;
  if (obj.type === "command" || obj.type === "prompt") hook.type = obj.type;
  if (typeof obj.prompt === "string") hook.prompt = obj.prompt;
  if (typeof obj.timeout === "number") hook.timeout = obj.timeout;
  if (Array.isArray(obj.agents)) hook.agents = obj.agents.filter((a): a is string => typeof a === "string");
  if (typeof obj.async === "boolean") hook.async = obj.async;
  if (typeof obj.asyncRewake === "boolean") hook.asyncRewake = obj.asyncRewake;
  if (typeof obj.once === "boolean") hook.once = obj.once;
  if (typeof obj.if === "string") hook.if = obj.if;
  if (typeof obj.statusMessage === "string") hook.statusMessage = obj.statusMessage;
  return hook;
}

/** Validate and parse raw YAML hook entries into typed AgentfileHookEntry[]. */
function parseAgentfileHooks(raw: unknown[]): AgentfileHookEntry[] {
  const hooks: AgentfileHookEntry[] = [];
  for (const entry of raw) {
    const parsed = parseSingleHookEntry(entry);
    if (parsed) hooks.push(parsed);
  }
  return hooks;
}

/** YAML parser messages can quote file content, so only our own are printed. */
function printParseFailure(path: string, error: unknown): void {
  console.error(chalk.red("\n✗ Failed to parse Agentfile: invalid or unreadable policy"));
  console.error(chalk.dim(`  File: ${path}`));
  const hint = error instanceof SkillsOffShapeError ? error.message : "Fix the YAML syntax and try again.";
  console.error(chalk.dim(`  ${hint}\n`));
}

/** Find and load an Agentfile from a directory. Returns undefined if none found or malformed. */
export function loadAgentfile(directory: string): Agentfile | undefined {
  for (const name of AGENTFILE_NAMES) {
    const path = join(directory, name);
    if (existsSync(path)) {
      try {
        const content = readFileSync(path, "utf-8");
        return parseAgentfile(content);
      } catch (error) {
        printParseFailure(path, error);
        return undefined;
      }
    }
  }
  return undefined;
}

function parseAgentfileMemoryFields(raw: Record<string, unknown>): Pick<Agentfile, "memory" | "memoryPacks"> {
  const memory =
    raw.memory && typeof raw.memory === "object" && raw.memory !== null
      ? { enabled: (raw.memory as Record<string, unknown>).enabled === true ? true : undefined }
      : undefined;
  const memoryPacks = Array.isArray(raw.memoryPacks)
    ? raw.memoryPacks.filter((x): x is string => typeof x === "string")
    : undefined;
  return { memory, memoryPacks };
}

/** One `workSteps:` entry: a slash command, or an object with `step` and run-order fields (#509). */
export type AgentfileWorkStep =
  | string
  | { step: string; scope?: string[]; after?: string[]; longRunning?: boolean; refresh?: boolean };

/** A string or a list of strings, trimmed, empties dropped. */
function stringList(value: unknown): string[] | undefined {
  const items = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  const out = items.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim());
  return out.length > 0 ? out : undefined;
}

function parseWorkStep(entry: unknown): AgentfileWorkStep | undefined {
  if (typeof entry === "string") return entry.trim() || undefined;
  if (!entry || typeof entry !== "object") return undefined;
  const raw = entry as Record<string, unknown>;
  const step = typeof raw.step === "string" ? raw.step.trim() : "";
  if (!step) return undefined;
  const scope = stringList(raw.scope);
  const after = stringList(raw.after)?.map((name) => (name.startsWith("/") ? name : `/${name}`));
  return {
    step,
    ...(scope ? { scope } : {}),
    ...(after ? { after } : {}),
    ...(raw.longRunning === true ? { longRunning: true } : {}),
    ...(raw.refresh === true ? { refresh: true } : {}),
  };
}

/** `workSteps:` entries: non-empty strings or `{ step, scope?, after?, longRunning?, refresh? }` objects. */
function parseWorkSteps(value: unknown): AgentfileWorkStep[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map(parseWorkStep).filter((x): x is AgentfileWorkStep => x !== undefined);
}

/** Merge `workSteps:` across Agentfiles: a repeated step keeps its place and takes the later entry. */
function mergeWorkStepEntries(
  current: AgentfileWorkStep[] | undefined,
  incoming: AgentfileWorkStep[] | undefined,
): AgentfileWorkStep[] | undefined {
  if (!incoming?.length) return current;
  const result = current ? [...current] : [];
  const name = (x: AgentfileWorkStep) => (typeof x === "string" ? x : x.step);
  for (const item of incoming) {
    const at = result.findIndex((x) => name(x) === name(item));
    if (at === -1) result.push(item);
    else result[at] = item;
  }
  return result;
}

/** Parse an Agentfile YAML string into a typed structure. */
/** A skill folder name: no path separators, so it cannot point outside `~/.agents/skills`. */
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// Check the original YAML before the tolerant parser drops a scalar or coerces list entries.
function validateSkillPolicy(raw: unknown, scope?: "workspace" | "update"): void {
  // An empty workspace file may be a truncated declaration during an edit.
  if (!scope || (scope === "update" && raw == null)) return;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid policy structure");
  const skills = (raw as Record<string, unknown>).skills;
  if (skills !== undefined && (!Array.isArray(skills) || skills.some((skill) => typeof skill !== "string"))) {
    throw new Error("Invalid skill selection");
  }
}

export function parseAgentfile(content: string, skillPolicy?: "workspace" | "update"): Agentfile {
  const raw = yaml.load(content) as Record<string, unknown> | undefined;
  validateSkillPolicy(raw, skillPolicy);
  if (!raw || typeof raw !== "object") return {};

  return {
    mcp: Array.isArray(raw.mcp)
      ? (raw.mcp.filter(
          (entry: unknown) => typeof entry === "string" || (typeof entry === "object" && entry !== null),
        ) as AgentfileMcpEntry[])
      : undefined,
    skills: Array.isArray(raw.skills) ? raw.skills.map(String) : undefined,
    skillsOff: parseSkillsOff(raw),
    skillDirectories: parseStringList(raw.skillDirectories),
    sources: Array.isArray(raw.sources) ? raw.sources.map(String) : undefined,
    commands: Array.isArray(raw.commands) ? raw.commands.map(String) : undefined,
    agents: Array.isArray(raw.agents) ? raw.agents.map(String) : undefined,
    rules: typeof raw.rules === "string" ? raw.rules : undefined,
    hooks: Array.isArray(raw.hooks) ? parseAgentfileHooks(raw.hooks) : undefined,
    recommended: raw.recommended === true ? true : undefined,
    excludeAgents: Array.isArray(raw.excludeAgents)
      ? raw.excludeAgents.filter((x): x is string => typeof x === "string")
      : undefined,
    workSteps: parseWorkSteps(raw.workSteps),
    workCheckouts: parseStringList(raw.workCheckouts),
    defaultModel: typeof raw.defaultModel === "string" && raw.defaultModel.trim() ? raw.defaultModel.trim() : undefined,
    modelOverrides: parseModelOverrides(raw.modelOverrides),
    defaultEffort:
      typeof raw.defaultEffort === "string" && raw.defaultEffort.trim() ? raw.defaultEffort.trim() : undefined,
    task_backend: parseTaskBackend(raw.task_backend),
    repo: parseRepo(raw.repo),
    project: parseProject(raw.project),
    jira_project: parseJiraProject(raw.jira_project),
    ...parseAgentfileMemoryFields(raw),
    workspaceRoots: parseStringList(raw.workspaceRoots),
    aiderReadSkills: parseStringList(raw.aiderReadSkills)?.filter((name) => SKILL_NAME.test(name)),
  };
}

function parseStringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : undefined;
}

/** Keep string values (trimmed) and explicit nulls; drop everything else. */
function parseModelOverrides(value: unknown): Record<string, string | null> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const overrides: Record<string, string | null> = {};
  for (const [agent, model] of Object.entries(value)) {
    if (model === null) overrides[agent] = null;
    else if (typeof model === "string" && model.trim()) overrides[agent] = model.trim();
  }
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

function parseTaskBackend(value: unknown): "tasks-md" | "github-issues" | "jira" | undefined {
  if (value === "tasks-md" || value === "github-issues" || value === "jira") {
    return value;
  }
  return undefined;
}

function parseJiraProject(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]+$/.test(value) ? value : undefined;
}

function parseRepo(value: unknown): `${string}/${string}` | undefined {
  if (typeof value === "string" && /^[^/]+\/[^/]+$/.test(value)) {
    return value as `${string}/${string}`;
  }
  return undefined;
}

function parseProject(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  return undefined;
}

/** Load an Agentfile from an explicit file path. Returns undefined if missing or malformed. */
export function loadAgentfileFromPath(filePath: string): Agentfile | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const content = readFileSync(filePath, "utf-8");
    return parseAgentfile(content);
  } catch (error) {
    printParseFailure(filePath, error);
    return undefined;
  }
}

function mcpEntryName(entry: AgentfileMcpEntry): string {
  return typeof entry === "string" ? entry : entry.name;
}

function mergeMcpEntries(current: AgentfileMcpEntry[] | undefined, incoming: AgentfileMcpEntry[] | undefined) {
  if (!incoming?.length) return current;
  const result = current ? [...current] : [];
  const indexByName = new Map(result.map((entry, index) => [mcpEntryName(entry), index]));

  for (const entry of incoming) {
    const name = mcpEntryName(entry);
    const existingIndex = indexByName.get(name);
    if (existingIndex === undefined) {
      indexByName.set(name, result.length);
      result.push(entry);
    } else {
      result[existingIndex] = entry;
    }
  }

  return result;
}

function mergeStringEntries(
  current: string[] | undefined,
  incoming: string[] | undefined,
  normalize: (value: string) => string = (value) => value,
) {
  if (!incoming?.length) return current;
  const result = current ? [...current] : [];
  const seen = new Set(result);

  for (const item of incoming) {
    const normalized = normalize(item);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }

  return result;
}

function normalizeSourceEntry(value: string, baseDir: string): string {
  if (value.startsWith("./") || value.startsWith("../")) return join(baseDir, value);
  return value;
}

function normalizeSourceDirEntry(value: string, baseDir: string): string {
  const expanded = expandHome(value);
  if (isAbsolute(expanded)) return expanded;
  return join(baseDir, value);
}

/** Hook identity for layered merges: event, matcher, and target agents (absent or empty means every agent). */
function hookEntryKey(entry: AgentfileHookEntry): string {
  const agents = [...(entry.agents ?? [])].sort();
  return JSON.stringify([entry.event, entry.matcher ?? "*", agents]);
}

/** Group one file's hooks by {@link hookEntryKey}, in first-seen order. Two
 *  hooks with one key but different commands both stay (agents run every hook
 *  that matches); an exact copy is dropped. */
function groupHooksByKey(entries: AgentfileHookEntry[]): Map<string, AgentfileHookEntry[]> {
  const groups = new Map<string, AgentfileHookEntry[]>();
  for (const entry of entries) {
    const key = hookEntryKey(entry);
    const group = groups.get(key) ?? [];
    const serialized = JSON.stringify(entry);
    if (!group.some((existing) => JSON.stringify(existing) === serialized)) group.push(entry);
    groups.set(key, group);
  }
  return groups;
}

/** A later file's hooks replace every earlier hook with the same key, at the
 *  position of the first one. Hooks inside one file never replace each other. */
function mergeHookEntries(
  current: AgentfileHookEntry[] | undefined,
  incoming: AgentfileHookEntry[] | undefined,
): AgentfileHookEntry[] | undefined {
  if (!incoming?.length) return current;
  const incomingByKey = groupHooksByKey(incoming);
  const result: AgentfileHookEntry[] = [];
  const placed = new Set<string>();

  for (const entry of current ?? []) {
    const key = hookEntryKey(entry);
    const replacement = incomingByKey.get(key);
    if (!replacement) {
      result.push(entry);
    } else if (!placed.has(key)) {
      result.push(...replacement);
      placed.add(key);
    }
  }
  for (const [key, group] of incomingByKey) {
    if (!placed.has(key)) result.push(...group);
  }

  return result;
}

function resolveRulesForMerge(rules: string, baseDir: string): string {
  const rulesContent = rules.trim();
  const expanded = expandHome(rulesContent);
  const looksLikePath =
    rulesContent.startsWith("./") ||
    rulesContent.startsWith("../") ||
    rulesContent.startsWith("~/") ||
    (isAbsolute(expanded) && !rulesContent.includes("\n"));

  if (!looksLikePath) return rulesContent;

  const rulesFilePath = isAbsolute(expanded) ? expanded : join(baseDir, rulesContent);
  if (!existsSync(rulesFilePath)) return rulesContent;
  return readFileSync(rulesFilePath, "utf-8").trim();
}

function mergeRules(current: string | undefined, incoming: string | undefined, baseDir: string): string | undefined {
  if (!incoming) return current;
  const rulesContent = resolveRulesForMerge(incoming, baseDir);
  if (!rulesContent) return current;
  const existing = current?.trim();
  if (!existing) return rulesContent;
  if (existing.includes(rulesContent)) return existing;
  return `${existing}\n\n${rulesContent}`;
}

type MergeInput = string | { agentfilePath: string; agentfile: Agentfile };

function readAgentfileForMerge(input: MergeInput): { agentfile: Agentfile; baseDir: string } {
  if (typeof input !== "string") return { agentfile: input.agentfile, baseDir: dirname(input.agentfilePath) };
  const absolutePath = resolve(expandHome(input));
  if (!existsSync(absolutePath)) throw new Error(`Agentfile not found: ${input}`);
  return {
    agentfile: parseAgentfile(readFileSync(absolutePath, "utf-8")),
    baseDir: dirname(absolutePath),
  };
}

/**
 * Every Agentfile key, and whether `mergeAgentfiles` keeps it. The type makes a
 * new key a compile error until it is listed here.
 */
export const AGENTFILE_MERGE_KEEPS: Record<keyof Agentfile, boolean> = {
  excludeAgents: true,
  mcp: true,
  skills: true,
  skillsOff: true,
  skillDirectories: true,
  sources: true,
  commands: true,
  agents: true,
  hooks: true,
  rules: true,
  recommended: true,
  defaultModel: true,
  defaultEffort: true,
  modelOverrides: true,
  aiderReadSkills: true,
  task_backend: true,
  repo: true,
  project: true,
  jira_project: true,
  memory: true,
  memoryPacks: true,
  workSteps: true,
  workCheckouts: false,
  workspaceRoots: false,
};

/** The keys a merged Agentfile can hold, so other tools can check their copy. */
export function agentfileMergeKeys(): string[] {
  return Object.entries(AGENTFILE_MERGE_KEEPS).flatMap(([key, keeps]) => (keeps ? [key] : []));
}

function serializeAgentfileMemoryFields(agentfile: Agentfile, output: Record<string, unknown>): void {
  if (agentfile.memory?.enabled) output.memory = { enabled: true };
  if (agentfile.memoryPacks?.length) output.memoryPacks = agentfile.memoryPacks;
}

function serializeAgentfileWorkSteps(agentfile: Agentfile, output: Record<string, unknown>): void {
  if (agentfile.workSteps?.length) output.workSteps = agentfile.workSteps;
}

function serializeSkillDirectories(agentfile: Agentfile, output: Record<string, unknown>): void {
  if (agentfile.skillDirectories?.length) output.skillDirectories = agentfile.skillDirectories;
}

function serializeTaskBackendFields(agentfile: Agentfile, output: Record<string, unknown>): void {
  if (agentfile.task_backend) output.task_backend = agentfile.task_backend;
  if (agentfile.repo) output.repo = agentfile.repo;
  if (agentfile.project) output.project = agentfile.project;
  if (agentfile.jira_project) output.jira_project = agentfile.jira_project;
}

function serializableAgentfile(agentfile: Agentfile): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  if (agentfile.excludeAgents?.length) output.excludeAgents = agentfile.excludeAgents;
  if (agentfile.mcp?.length) output.mcp = agentfile.mcp;
  if (agentfile.skills?.length) output.skills = agentfile.skills;
  serializeSkillsOff(agentfile.skillsOff, output);
  serializeSkillDirectories(agentfile, output);
  if (agentfile.sources?.length) output.sources = agentfile.sources;
  if (agentfile.commands?.length) output.commands = agentfile.commands;
  if (agentfile.agents?.length) output.agents = agentfile.agents;
  if (agentfile.hooks?.length) output.hooks = agentfile.hooks;
  if (agentfile.rules) output.rules = agentfile.rules;
  if (agentfile.recommended) output.recommended = true;
  if (agentfile.defaultModel) output.defaultModel = agentfile.defaultModel;
  if (agentfile.defaultEffort) output.defaultEffort = agentfile.defaultEffort;
  if (agentfile.modelOverrides) output.modelOverrides = agentfile.modelOverrides;
  if (agentfile.aiderReadSkills?.length) output.aiderReadSkills = agentfile.aiderReadSkills;
  serializeTaskBackendFields(agentfile, output);
  serializeAgentfileMemoryFields(agentfile, output);
  serializeAgentfileWorkSteps(agentfile, output);
  return output;
}

/** Later file wins for model scalars; `modelOverrides` merges per agent. */
function mergeModelFields(merged: Agentfile, agentfile: Agentfile): void {
  if (agentfile.defaultModel) merged.defaultModel = agentfile.defaultModel;
  if (agentfile.defaultEffort) merged.defaultEffort = agentfile.defaultEffort;
  if (agentfile.modelOverrides) {
    merged.modelOverrides = { ...merged.modelOverrides, ...agentfile.modelOverrides };
  }
}

export function mergeAgentfiles(inputs: MergeInput[]): string {
  const merged: Agentfile = {};

  for (const input of inputs) {
    const { agentfile, baseDir } = readAgentfileForMerge(input);
    merged.mcp = mergeMcpEntries(merged.mcp, agentfile.mcp);
    merged.skills = mergeStringEntries(merged.skills, agentfile.skills);
    if (agentfile.skillsOff) merged.skillsOff = { ...merged.skillsOff, ...agentfile.skillsOff };
    merged.skillDirectories = mergeStringEntries(merged.skillDirectories, agentfile.skillDirectories, (value) =>
      normalizeSourceDirEntry(value, baseDir),
    );
    merged.sources = mergeStringEntries(merged.sources, agentfile.sources, (value) =>
      normalizeSourceEntry(value, baseDir),
    );
    merged.commands = mergeStringEntries(merged.commands, agentfile.commands, (value) =>
      normalizeSourceDirEntry(value, baseDir),
    );
    merged.agents = mergeStringEntries(merged.agents, agentfile.agents, (value) =>
      normalizeSourceDirEntry(value, baseDir),
    );
    merged.excludeAgents = mergeStringEntries(merged.excludeAgents, agentfile.excludeAgents);
    merged.aiderReadSkills = mergeStringEntries(merged.aiderReadSkills, agentfile.aiderReadSkills);
    merged.workSteps = mergeWorkStepEntries(merged.workSteps, agentfile.workSteps);
    merged.hooks = mergeHookEntries(merged.hooks, agentfile.hooks);
    merged.rules = mergeRules(merged.rules, agentfile.rules, baseDir);
    if (agentfile.recommended) merged.recommended = true;
    mergeModelFields(merged, agentfile);
    if (agentfile.task_backend) merged.task_backend = agentfile.task_backend;
    if (agentfile.repo) merged.repo = agentfile.repo;
    if (agentfile.project) merged.project = agentfile.project;
    if (agentfile.jira_project) merged.jira_project = agentfile.jira_project;
    if (agentfile.memory?.enabled) merged.memory = { enabled: true };
    merged.memoryPacks = mergeStringEntries(merged.memoryPacks, agentfile.memoryPacks, (value) =>
      normalizeSourceDirEntry(value, baseDir),
    );
  }

  return yaml.dump(serializableAgentfile(merged), {
    lineWidth: 120,
    quotingType: '"',
    forceQuotes: false,
    noRefs: true,
    sortKeys: false,
  });
}

export function writeMergedAgentfile(filePaths: string[], outputPath: string): string {
  const expandedOutputPath = expandHome(outputPath);
  mkdirSync(dirname(expandedOutputPath), { recursive: true });
  writeFileAtomicSync(expandedOutputPath, mergeAgentfiles(filePaths), "utf-8");
  return expandedOutputPath;
}

// ── Resolve catalog shorthands ────────────────────────────────────────────────

/** Resolve an MCP entry to a full McpServer definition. Catalog names are looked up. */
export function resolveMcpEntry(entry: AgentfileMcpEntry): McpServer | undefined {
  if (typeof entry === "string") {
    // Catalog shorthand — look up in catalog
    const catalog = loadCatalog();
    const match = catalog.mcp_servers.find((s) => s.name === entry);
    if (!match) return undefined;
    return {
      name: match.name,
      // Catalog entries are either stdio (command/args) OR http (url) —
      // never both. Default to empty strings/arrays when the catalog
      // entry only declares the http url, so the McpServer type stays
      // structurally sound; the `url` field below carries the transport.
      command: match.command ?? "",
      args: match.args ?? [],
      env: match.env ?? {},
      source: "agentfile",
      // Carry through `url` for HTTP-transport catalog entries (e.g. remote
      // proxied MCPs accessed over HTTP). Without this, the shorthand-style
      // Agentfile entry (`mcp: [<some HTTP MCP>]`) would lose the transport,
      // and state.yaml would record a server with empty command + no url —
      // unable to deploy to any agent.
      ...(match.url ? { url: match.url } : {}),
      ...(match.transport && { transport: match.transport }),
      ...(match.headers ? { headers: match.headers } : {}),
    };
  }

  // Full spec
  const args = entry.args ?? [];
  fixDeprecatedMemoryServerArgs(args);
  const server: McpServer = {
    name: entry.name,
    command: entry.command ?? "",
    args,
    env: entry.env ?? {},
    source: "agentfile",
    url: entry.url,
    headers: entry.headers,
    ...(entry.transport === "sse" && { transport: "sse" }),
  };
  return server;
}

/** Resolve all MCP entries from an Agentfile into server definitions. */
export function resolveAgentfileMcp(agentfile: Agentfile): McpServer[] {
  if (!agentfile.mcp) return [];
  const servers: McpServer[] = [];
  for (const entry of agentfile.mcp) {
    const resolved = resolveMcpEntry(entry);
    if (resolved) servers.push(resolved);
  }
  return servers;
}

/** Validate an Agentfile's MCP entries against the catalog. Returns warnings for misconfigurations. */
export function validateAgentfileMcp(agentfile: Agentfile): AgentfileWarning[] {
  if (!agentfile.mcp) return [];

  const catalog = loadCatalog();
  const catalogNames = new Set(catalog.mcp_servers.map((s) => s.name));
  const warnings: AgentfileWarning[] = [];

  for (const entry of agentfile.mcp) {
    if (typeof entry === "string" && !catalogNames.has(entry)) {
      warnings.push({
        type: "unknown-server",
        message: `unknown server '${entry}' — not in catalog`,
      });
    }
  }

  return warnings;
}

// ── Config getters (abstraction over state for eventual Agentfile migration) ──

/**
 * Get the current list of configured MCP servers.
 * Today reads from state.mcpServers. Will migrate to Agentfile as source of truth.
 */
export function getConfigServers(): McpServer[] {
  const state = loadState();
  return state?.mcpServers ?? [];
}

/**
 * Get the servers array from a loaded state object, initializing it if absent.
 * Returns a shallow copy. Callers that add or prune must assign the final list back to state.mcpServers once.
 */
export function getStateServers(state: AgentBrewState): McpServer[] {
  if (!state.mcpServers) state.mcpServers = [];
  return [...state.mcpServers];
}

/**
 * Get the sources array from a loaded state object, initializing it if absent.
 * Returns a shallow copy. Callers that add or prune must assign the final list back to state.sources once.
 */
export function getStateSources(state: AgentBrewState): Source[] {
  if (!state.sources) state.sources = [];
  return [...state.sources];
}

// ── Generate Agentfile from state ─────────────────────────────────────────────

/** Generate an Agentfile YAML string from the current agentbrew state. */
/** Model written into newly generated Agentfiles when state has none yet. */
export const RECOMMENDED_DEFAULT_MODEL = "claude-opus-5-5";
/** Reasoning effort paired with `RECOMMENDED_DEFAULT_MODEL`. */
export const RECOMMENDED_DEFAULT_EFFORT = "xhigh";
/** Agents whose provider cannot serve the recommended Claude model id. */
export const RECOMMENDED_MODEL_OVERRIDES: Record<string, string | null> = { codex: null };

/** Model keys for a generated Agentfile: the machine's choice, else the recommended default. */
function generatedModelKeys(state: AgentBrewState): Record<string, unknown> {
  if (!state.defaultModel) {
    return {
      defaultModel: RECOMMENDED_DEFAULT_MODEL,
      defaultEffort: RECOMMENDED_DEFAULT_EFFORT,
      modelOverrides: { ...RECOMMENDED_MODEL_OVERRIDES },
    };
  }
  const keys: Record<string, unknown> = { defaultModel: state.defaultModel };
  if (state.defaultEffort) keys.defaultEffort = state.defaultEffort;
  if (state.modelOverrides) keys.modelOverrides = state.modelOverrides;
  return keys;
}

export function generateAgentfile(options: { readOnly?: boolean } = {}): string | undefined {
  const state = requireState();
  if (!state) return undefined;

  const catalog = loadCatalog();
  const agentfile: Record<string, unknown> = {};
  const skillDirectories = [
    ...new Set(
      (state.skillSourceDirs ?? []).filter((dir) => dir.origin === LOCAL_SKILL_DIRECTORY_ORIGIN).map((dir) => dir.path),
    ),
  ];
  serializeSkillDirectories({ skillDirectories }, agentfile);
  serializeSkillsOff(state.skillsOff, agentfile);

  // Check if all recommended items are installed — emit shorthand if so
  const recommendedSkills = catalog.skills.filter((s) => s.recommended).map((s) => s.name);
  const recommendedMcp = catalog.mcp_servers.filter((s) => s.recommended).map((s) => s.name);
  const installedSkillNames = new Set(getStateSources(state).flatMap((s) => s.skillsInstalled));
  const servers = getStateServers(state);
  const installedMcpNames = new Set(servers.map((s) => s.name));
  const allRecommendedInstalled =
    recommendedSkills.every((s) => installedSkillNames.has(s)) && recommendedMcp.every((s) => installedMcpNames.has(s));

  if (allRecommendedInstalled) {
    agentfile.recommended = true;
  }

  // MCP servers
  // A catalog name alone means "the catalog's settings" to the next sync, so a
  // server the person changed is written in full.
  const { listed, notes } = leaveOutSecretServers(
    state,
    servers.filter(
      (server) => !(server.name === MEMORY_MANAGED_SERVER_NAME && server.source === MEMORY_MANAGED_SOURCE),
    ),
    options,
  );
  if (listed.length > 0) agentfile.mcp = listed.map(buildEntry);

  if (state.memory?.enabled) {
    agentfile.memory = { enabled: true };
  }
  if (state.memory?.packPaths?.length) {
    agentfile.memoryPacks = [...state.memory.packPaths];
  }

  // Skills — include catalog skills that are installed
  const catalogSkillNames = new Set(catalog.skills.map((s) => s.name));
  const installedCatalogSkills = [...installedSkillNames].filter((s) => catalogSkillNames.has(s)).sort();
  if (installedCatalogSkills.length > 0) {
    agentfile.skills = installedCatalogSkills;
  }

  // Sources
  const stateSources = getStateSources(state);
  if (stateSources.length > 0) {
    agentfile.sources = stateSources.map((s) => s.url);
  }

  Object.assign(agentfile, generatedModelKeys(state));

  // Rules (only if shared rules file exists)
  const rulesPath = expandHome(SHARED_RULES_PATH);
  if (existsSync(rulesPath)) {
    const rulesContent = readFileSync(rulesPath, "utf-8").trim();
    if (rulesContent) agentfile.rules = rulesContent;
  }

  const header = `# Agentfile — declarative agent configuration manifest\n# Commit this to git. Run \`agentbrew sync\` to deploy.\n${notes.map((note) => `# ${note}\n`).join("")}\n`;
  return header + yaml.dump(agentfile, { lineWidth: 120, quotingType: '"', forceQuotes: false });
}

// ── Re-exports from sub-modules (barrel) ──────────────────────────────────────

export type { ApplyAgentfileResult } from "./agentfile-apply.js";
export { applyAgentfile } from "./agentfile-apply.js";
export {
  addSkillToAgentfile,
  addSourceToAgentfile,
  addToAgentfile,
  ensureAgentfile,
  findAgentfilePath,
  globalAgentfileDir,
  installSkillToProject,
  installToProject,
  removeFromAgentfile,
  removeFromProject,
  writeAgentfile,
} from "./agentfile-mutate.js";
