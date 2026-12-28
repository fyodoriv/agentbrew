import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import yaml from "js-yaml";
import { AGENTFILE_NAMES } from "./agentfile-names.js";

// ── Types ─────────────────────────────────────────────────────────────────────

/** Valid task backend types. */
export type TaskBackend = "tasks-md" | "github-issues" | "jira";

/** Task backend descriptor. */
export interface TaskBackendDescriptor {
  /** The backend type. */
  backend: TaskBackend;
  /** GitHub owner/repo (only for github-issues). Absent means the current repo. */
  repo?: `${string}/${string}`;
  /** GitHub Project number (only for github-issues). Optional. */
  project?: number;
  /** Jira project key (only for jira). Optional. */
  jira_project?: string;
}

/** Agentfile task backend config. */
interface AgentfileTaskBackendConfig {
  task_backend?: TaskBackend;
  repo?: `${string}/${string}`;
  project?: number;
  jira_project?: string;
}

// ── Constants ───────────────────────────────────────────────────────────────────

/** Default backend when no config is present. */
const DEFAULT_BACKEND: TaskBackend = "tasks-md";

// ── Validation ─────────────────────────────────────────────────────────────────

/**
 * Validate a backend value.
 * @throws Error if the value is not a valid backend.
 */
function validateBackend(value: unknown): TaskBackend {
  if (value === "tasks-md" || value === "github-issues" || value === "jira") {
    return value;
  }
  throw new Error(`Invalid task_backend: ${JSON.stringify(value)}. Must be "tasks-md", "github-issues", or "jira".`);
}

/**
 * Validate a GitHub repo string.
 * @throws Error if the value is not a valid repo.
 */
function validateRepo(value: unknown): `${string}/${string}` {
  if (typeof value !== "string") {
    throw new Error(`repo must be a string (owner/repo), got ${typeof value}`);
  }
  const parts = value.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`repo must be in "owner/repo" format, got "${value}"`);
  }
  return value as `${string}/${string}`;
}

/**
 * Validate a GitHub Project number.
 * @throws Error if the value is not a valid project number.
 */
function validateProject(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`project must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * Validate a Jira project key (for example "PROJ").
 * @throws Error if the value is not a valid key.
 */
function validateJiraProject(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Z][A-Z0-9_]+$/.test(value)) {
    throw new Error(`jira_project must be an uppercase Jira project key such as "PROJ", got ${JSON.stringify(value)}`);
  }
  return value;
}

// ── Resolver ───────────────────────────────────────────────────────────────────

/**
 * Process a task backend config object and return a descriptor.
 * Returns undefined when the config declares no backend.
 * @param config - The config object from Agentfile or tasks.config.yaml.
 * @returns Task backend descriptor, or undefined when nothing is declared.
 */
function processConfig(config: AgentfileTaskBackendConfig): TaskBackendDescriptor | undefined {
  if (config.task_backend === undefined) {
    return undefined;
  }

  const backend = validateBackend(config.task_backend);

  if (backend === "tasks-md") {
    return { backend };
  }

  if (backend === "jira") {
    const jiraProject = config.jira_project === undefined ? undefined : validateJiraProject(config.jira_project);
    return jiraProject ? { backend, jira_project: jiraProject } : { backend };
  }

  // github-issues: repo and project are optional. No repo means the current repo.
  const repo = config.repo === undefined ? undefined : validateRepo(config.repo);
  const project = config.project === undefined ? undefined : validateProject(config.project);
  return { backend, ...(repo ? { repo } : {}), ...(project ? { project } : {}) };
}

function readTaskConfig(path: string): unknown {
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(file).isFile()) throw new Error("The task config must be a regular file.");
    return yaml.load(readFileSync(file, "utf-8"));
  } finally {
    closeSync(file);
  }
}

/** Read the first Agentfile RAW. Returns undefined when absent or unreadable. */
function readAgentfileConfig(repoPath: string): AgentfileTaskBackendConfig | undefined {
  // Read the Agentfile RAW rather than via loadAgentfile: parseAgentfile sanitizes
  // task_backend/repo/project (dropping malformed values to undefined), which would
  // hide bad config as "missing". The resolver needs the raw values so processConfig
  // can throw an actionable validation error instead.
  for (const name of AGENTFILE_NAMES) {
    const agentfilePath = join(repoPath, name);
    if (!existsSync(agentfilePath)) continue;
    try {
      const raw = readTaskConfig(agentfilePath);
      return raw && typeof raw === "object" ? (raw as AgentfileTaskBackendConfig) : undefined;
    } catch (error) {
      console.error(chalk.yellow(`⚠ Failed to parse ${name}: ${errorMessage(error)}`));
      return undefined;
    }
  }
  return undefined;
}

/** Read .agents/tasks.config.yaml. Returns undefined when absent or unreadable. */
function readTasksConfig(repoPath: string): AgentfileTaskBackendConfig | undefined {
  const tasksConfigPath = join(repoPath, ".agents", "tasks.config.yaml");
  if (!existsSync(tasksConfigPath)) return undefined;
  try {
    const raw = readTaskConfig(tasksConfigPath);
    return raw && typeof raw === "object" ? (raw as AgentfileTaskBackendConfig) : undefined;
  } catch (error) {
    console.error(chalk.yellow(`⚠ Failed to parse .agents/tasks.config.yaml: ${errorMessage(error)}`));
    return undefined;
  }
}

/**
 * Read the backend that a repo declares. Returns undefined when it declares none.
 * Throws on an invalid value, or when the two files declare different backends.
 */
export function declaredTaskBackend(repoPath: string): TaskBackendDescriptor | undefined {
  const agentfileConfig = readAgentfileConfig(repoPath);
  const fromAgentfile = agentfileConfig ? processConfig(agentfileConfig) : undefined;
  const tasksConfig = readTasksConfig(repoPath);
  const fromTasksConfig = tasksConfig ? processConfig(tasksConfig) : undefined;

  if (fromAgentfile && fromTasksConfig && fromAgentfile.backend !== fromTasksConfig.backend) {
    throw new Error(
      `Agentfile declares task_backend "${fromAgentfile.backend}" but .agents/tasks.config.yaml declares "${fromTasksConfig.backend}". A repo has one task source: remove or fix one declaration.`,
    );
  }

  return fromAgentfile ?? fromTasksConfig;
}

/**
 * Resolve the task backend for a given repo path.
 * Reads from Agentfile.yaml (or .agents/tasks.config.yaml as fallback).
 * Returns the backend descriptor with default fallback to "tasks-md".
 * Throws when both files declare different backends: a repo has one task source.
 *
 * @param repoPath - Path to the repository root.
 * @returns Task backend descriptor.
 */
export function resolveTaskBackend(repoPath: string): TaskBackendDescriptor {
  return declaredTaskBackend(repoPath) ?? { backend: DEFAULT_BACKEND };
}

// ── Error handling ───────────────────────────────────────────────────────────

/**
 * Get a user-friendly error message from an error.
 */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
