export type CommandTransform = (content: string) => string;
export type HooksFormat = "claude-settings" | "claude-direct" | "codex";
export type HooksScope = "user" | "project";

/**
 * Skill-manifest features that may not be supported by every agent. Derived
 * from the compatibility matrix in the vercel-labs/skills README — see
 * `supportedSkillFeatures` on AgentConfig and the values in agents.yaml.
 *
 * - `allowed-tools`: agent honors the `allowed-tools` array in skill frontmatter
 *   (tool-access restrictions). Supported by most agents today.
 * - `context-fork`: agent runs the skill in a forked/isolated context
 *   (`context: fork` in frontmatter). Claude Code only.
 * - `hooks`: agent executes skill lifecycle hooks declared in frontmatter.
 *   Claude Code, Cline, and Kiro CLI today.
 *
 * Skills that declare a feature their target agent doesn't support are
 * skipped during sync so the user sees the skip (and can pick another agent)
 * rather than a silent runtime failure.
 */
export type SkillFeature = "allowed-tools" | "context-fork" | "hooks";

/** Default when `supportedSkillFeatures` is unset. `allowed-tools` is the
 *  baseline the vercel-labs/skills matrix uses for most agents, and agentbrew
 *  treats an unconfigured agent as "supports the baseline." Agents that lack
 *  even that support (e.g. Zencoder) must set `supportedSkillFeatures: []`
 *  explicitly in agents.yaml. */
export const DEFAULT_SUPPORTED_SKILL_FEATURES: readonly SkillFeature[] = ["allowed-tools"];

/** Where an agent's default-model setting lives. Declared per agent in
 *  agents.yaml; written by `src/sync/model-sync.ts` when the Agentfile
 *  sets `defaultModel`. */
export interface ModelConfig {
  /** Path to the agent's config file holding the default model (~-prefixed). */
  file: string;
  /** Dot-separated key path inside the file (e.g. "model", "agent.model"). */
  path: string;
  /** Config file format. Defaults to "json". */
  format?: "json" | "toml";
  /** Dot-separated key path for the default reasoning effort, when the agent
   *  stores it apart from the model id (e.g. Claude Code `effortLevel`). */
  effortPath?: string;
}

export interface McpPermissionsConfig {
  file: string;
}

export interface AgentConfig {
  name: string;
  detected: boolean;
  /** State-file scope. Release both fields when the last Agentfile stops excluding this agent. */
  excludedByAgentfiles?: string[];
  detectedBeforeExclusion?: boolean;
  skillsDir: string;
  mcpConfig?: string;
  mcpKey?: string; // JSON key for servers object, defaults to "mcpServers"
  // config file format, defaults to "json". Core formats are statically
  // dispatched in adapters.ts; any other string is resolved at runtime from a
  // team-overlay adapter dir (see TeamConfig.adapterDirs) — e.g. "overlay-desktop"
  // ships in the agentbrew-acme overlay. The `(string & {})` keeps the core
  // literals for autocomplete while allowing overlay-provided formats.
  mcpFormat?: "json" | "yaml" | "toml" | "opencode" | (string & {});
  mcpPermissionsConfig?: McpPermissionsConfig;
  rulesFile?: string;
  commandsDir?: string;
  agentsDir?: string;
  /** How agents are stored in agentsDir — "flat" writes name.md, "subdir" writes name/AGENT.md, "codex" writes name.toml. */
  agentsDirFormat?: "flat" | "subdir" | "codex";
  commandTransform?: CommandTransform;
  commandFileExt?: string;
  /** Agent names whose skills/commands/agents dirs this agent already reads. Skip deploying to this agent's dirs to avoid duplicates. */
  readsFrom?: string[];
  /** Path to the agent's hooks config file (e.g., ~/.claude/settings.json). */
  hooksFile?: string;
  /** JSON key containing hooks object in hooksFile. Defaults to "hooks". */
  hooksKey?: string;
  hooksFormat?: HooksFormat;
  hooksScope?: HooksScope;
  /** Where the agent's default-model setting lives (see {@link ModelConfig}).
   *  Unset means the agent has no file-managed model surface (the model
   *  lives in app-managed/UI state). */
  modelConfig?: ModelConfig;
  /** Skills-only agents with minimal real-world validation. */
  experimental?: boolean;
  /** Which skill-manifest features the agent supports (see {@link SkillFeature}).
   *  When undefined, treated as {@link DEFAULT_SUPPORTED_SKILL_FEATURES}. Empty
   *  array means the agent supports only "basic" skills (no allowed-tools,
   *  hooks, or context-fork). */
  supportedSkillFeatures?: SkillFeature[];
}

export interface SkillInfo {
  name: string;
  source: string;
  path: string;
}

export interface McpServerSettings {
  command: string;
  args: string[];
  env: Record<string, string>;
  url?: string;
  /** The older SSE form of a URL server. Absent means HTTP, as in every older record. */
  transport?: "sse";
  headers?: Record<string, string>;
}

export interface McpServer extends McpServerSettings {
  name: string;
  /** Source of this MCP server. Can be a specific source type or "team:<label>" for team overlay sources. */
  source: string;
  /** Local Agentfile paths, lowest priority first. Older state has no owners. */
  declaredBy?: string[];
  /** Settings of inactive declarations, removed as their owners leave local state. */
  fallbackSettings?: Record<string, McpServerSettings>;
  /** Original local definition while a project overrides a personal server. */
  personalSettings?: McpServerSettings & { source: "discovered" | "user" };
  /** Git URL this server was installed from (for git-installed servers). */
  gitUrl?: string;
  /** Git ref (branch, tag, or commit) pinned at install time. */
  gitRef?: string;
  /** ISO timestamp when this server was first registered. */
  addedAt?: string;
  /** Set when the endpoint is durably unusable for reasons agentbrew cannot fix. */
  quarantine?: McpQuarantine;
}

/**
 * Marks an MCP server that must not be deployed to any agent.
 *
 * Some endpoints fail for reasons no local repair can address — a service that
 * authenticates the user but denies authorization, a decommissioned host, a
 * revoked entitlement. Left in place, one such endpoint reports a failed
 * connection in every agent on every launch, which buries the failures that
 * are actionable. Quarantine keeps the definition and its evidence in state
 * while removing it from the agent configs.
 */
export interface McpQuarantine {
  /** Why the endpoint is unusable, in one line. Shown by `agentbrew status`. */
  reason: string;
  /** ISO timestamp when the quarantine was recorded. */
  since: string;
  /** Team or contact who can lift the block. */
  owner?: string;
  /** Command or trace ID that reproduces the failure, for the owner to act on. */
  evidence?: string;
}

export interface McpServerEntry {
  httpUrl?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  type?: string;
  url?: string;
  headers?: Record<string, string>;
}

export type CodexHeaderReceipts = Record<string, Record<string, string>>;

/** Pluggable adapter for reading/writing MCP server configs in different file formats.
 *  Each format (JSON map, YAML extensions, TOML, desktop array) gets its own adapter. */
export interface McpFormatAdapter {
  /** Read deployed server entries keyed by name. */
  readEntries(configPath: string, mcpKey: string, strict?: boolean): Record<string, Record<string, unknown>>;

  /** JSON writes merge just the requested entries and check their earlier values under the lock. */
  writeEntries(
    configPath: string,
    entries: Record<string, Record<string, unknown>>,
    mcpKey: string,
    before?: ReadonlyMap<string, Record<string, unknown> | undefined>,
  ): void;
  writeChanges?(
    configPath: string,
    mcpKey: string,
    changes: Map<string, Record<string, unknown> | undefined>,
    headerReceipts?: CodexHeaderReceipts,
    before?: ReadonlyMap<string, Record<string, unknown> | undefined>,
  ): void;
  readHeaderReceipts?(configPath: string): CodexHeaderReceipts | undefined;

  /** Convert an McpServer to the format-specific entry object. */
  toEntry(server: McpServer, agentName: string): Record<string, unknown>;

  /** Compare existing and desired entries — true if they match (no update needed). */
  entriesMatch(existing: Record<string, unknown>, desired: Record<string, unknown>): boolean;

  /** Apply a single update to entries: add replaces, update may merge. */
  applyUpdate(
    entries: Record<string, Record<string, unknown>>,
    serverName: string,
    entry: Record<string, unknown>,
  ): void;

  /** Whether an existing entry is eligible for pruning. */
  isPrunable(name: string, entry: Record<string, unknown>): boolean;

  /** Extract deployed servers as McpServer[] for discovery. */
  discoverServers(configPath: string, mcpKey: string): McpServer[];

  /** Delete only when the caller approves the entry read under the writer lock. */
  removeServer(
    configPath: string,
    serverName: string,
    mcpKey: string,
    mayRemove: (entry: Record<string, unknown>) => boolean,
  ): boolean;
}

export interface McpJsonConfig {
  mcpServers?: Record<string, McpServerEntry>;
  permissions?: { allow?: string[]; deny?: string[]; [key: string]: unknown };
  [key: string]: unknown;
}

export interface SyncOptions {
  /** Per-invocation policy requests that must retain owner protection before installation succeeds. */
  requestedSkills?: readonly string[];
  /** Report skill-name clashes even during quiet post-mutation sync. */
  warnOnSkillNameClashes?: boolean;
  quiet?: boolean;
  /** Print the servers an app cannot hold, also in a quiet sync. For routes that add servers without `addMcpServer`. */
  reportHeldBack?: boolean;
  verbose?: boolean;
  dryRun?: boolean;
  prune?: boolean;
  discover?: boolean;
  /**
   * Compact mode silences per-module headers, per-target detail, and per-module
   * summaries — info/log/success calls become noops while warn/error continue
   * to surface. The sync runner emits a single consolidated summary line
   * instead. Used by `agentbrew sync` (default) to keep no-op output ≤5 lines
   * (compact-mode acceptance). `--verbose` disables compact
   * so users see today's full per-agent / per-skill detail. `quiet` takes
   * precedence when both are set.
   */
  compact?: boolean;
}

type SourceItemType = "skill" | "mcp" | "rule" | "command";

export interface SourceItem {
  name: string;
  description: string;
  type: SourceItemType;
  /** Skill frontmatter `recommended: true`. Team overlay sources deploy these on sync. */
  recommended?: true;
}

export interface Source {
  url: string;
  type: "github" | "local" | "url";
  skillsInstalled: string[];
  availableItems: SourceItem[];
  addedAt: string;
  indexedAt?: string;
  commitSha?: string;
  /** Last checkout skipped by explicit pull. Cleared after a verified refresh. */
  skippedCheckoutId?: string;
  bootstrapScript?: string;
  /**
   * Where this source was added from. `undefined` is treated as `"user"` by
   * all consumers for backwards compatibility — state.yaml files created
   * before this field existed have no `origin` and must continue to work.
   *
   * - `"user"` — added manually via `agentbrew install <source>`
   * - `"agentfile"` — declared in an Agentfile.yaml and applied via `agentbrew apply`
   * - `"catalog"` — auto-registered by the catalog (e.g. team overlay
   *   `repo_sources` on `agentbrew team set <overlay-url>`). Removed symmetrically on
   *   `agentbrew team unset` — user-added sources (`origin !== "catalog"`)
   *   survive the toggle.
   * - `"global"` — declared in the global Agentfile.yaml
   * - `"team:<label>"` — declared in a team overlay's Agentfile.yaml
   * - `"project"` — declared in a project's Agentfile.yaml
   */
  origin?: string;
}

export interface SkillSourceDir {
  label: string;
  path: string;
  format?: "standard" | "tasks-md";
  /** Where this source dir was added from — e.g. "agentfile", "user", or "team:<label>". */
  origin?: string;
  /** Declaring Agentfile directory; each owner retains its own source registration. */
  agentfile?: string;
}

/** A managed hook entry stored in state and synced to agent config files. */
export interface ManagedHook {
  event: string;
  matcher?: string;
  type: "command" | "prompt";
  command?: string;
  prompt?: string;
  timeout?: number;
  agents?: string[];
  /** Claude Code hook control fields, written as is to the Claude Code hook item. */
  async?: boolean;
  /** Run in the background, but exit code 2 wakes the model and blocks. */
  asyncRewake?: boolean;
  /** Fire once, then Claude Code removes the hook. */
  once?: boolean;
  if?: string;
  statusMessage?: string;
  /** Manifest hooks only: run in its own process, never inside the hook dispatcher (src/hooks/dispatch.ts). */
  isolate?: boolean;
  /** Source of this hook. Can be "agentfile", "user", "catalog", or "team:<label>". */
  source: string;
  /** Paths of the Agentfiles that declare this hook. Sync keeps it while one of them does (#2782). */
  declaredBy?: string[];
}

/** Local semantic memory runtime configuration (never includes DB contents). */
export interface MemoryConfig {
  enabled?: boolean;
  /** Resolved absolute paths to discovered pack directories. */
  packPaths?: string[];
  /** Per-user state.yaml provenance: pack path to declaring checkout roots. Unknown legacy paths stay unowned. */
  packOwners?: Record<string, string[]>;
  /** A person's own `memory` server that the managed entry replaced. `memory disable` puts it back. */
  replacedServer?: McpServer;
}

export interface AgentBrewState {
  schemaVersion?: number;
  /** Per-user state.yaml provenance for the current agentfile-rules block, deleted when its checkout is absent. */
  agentfileRuleOwners?: Record<string, string>;
  /** Content hashes preserve rule bodies edited after their owning checkout disappears. */
  agentfileRuleHashes?: Record<string, string>;
  /** The Agentfile each rules block came from, and a hash of its rule text then. */
  agentfileRuleSources?: Record<string, { file: string; hash: string }>;
  agents: AgentConfig[];
  sources?: Source[];
  mcpServers?: McpServer[];
  /** MCP servers the user removed; the recommended installer must not add them back. */
  declinedMcpServers?: string[];
  /** Skills the last authoritative Agentfile listed; a skill that leaves this list is pruned from sources. */
  agentfileSkills?: string[];
  /** From the authoritative Agentfile's `skillsOff:`: skill name to reason. */
  skillsOff?: Record<string, string>;
  skillSourceDirs?: SkillSourceDir[];
  /** `agentfile` is the directory of the owning Agentfile for `origin: "agentfile"` entries; absent on pre-ownership entries, which are never pruned. */
  agentSourceDirs?: Array<{ label: string; path: string; origin?: string; agentfile?: string }>;
  /** Legacy: `/work` steps older syncs saved. /work moved to careerbrew (#610); the next sync deletes this key. */
  workSteps?: unknown[];
  /** `agentfile` is the directory of the owning Agentfile for `origin: "agentfile"` entries; absent on pre-ownership entries, which are never pruned. */
  /** Command source folders or selected Markdown files; ownership is the declaring Agentfile directory. */
  commandSourceDirs?: Array<{ label: string; path: string; origin?: string; agentfile?: string }>;
  hooks?: ManagedHook[];
  externalMcpServers?: string[];
  catalogVersion: string;
  /** Shared memory runtime — local DB paths and pack discovery only. */
  memory?: MemoryConfig;
  /**
   * @deprecated team overlay flag — superseded by `state.team`.
   * When true, the team overlay catalog was merged and organization-recommended
   * skills/MCP servers were promoted. This field is preserved for state
   * migration and future reversal, but new code should use `state.team` instead.
   * The team command (`agentbrew team set`) is now the explicit entry point
   * for team-level configuration including team overlays.
   */
  organization?: boolean;
  /**
   * Slice 5 of `delegate-skill-install-to-skills-cli` (TASKS.md):
   * controls whether `agentbrew install <remote-source>` delegates to skills
   * CLI (`npx skills add`) for all detected intersection agents when the
   * source contains skills-CLI-shaped content (SKILL.md files or
   * `.claude-plugin/marketplace.json`). Three modes:
   *   - `"auto"` (default when undefined) — delegate-first for skill-shaped
   *     sources, native-only for non-skill sources.
   *   - `"delegate"` — same as `"auto"` for slices 4–6; slice 7 may broaden
   *     to non-skill sources too once `cloneAndIndexRemoteSource` (renamed
   *     from `tryGitCloneFirst` in `audit-trygitclonefirst-post-slice-5`) is
   *     restructured or deleted.
   *   - `"native"` — keep the historical native-only path; no skills CLI
   *     delegation. Useful for offline / proxy-blocked environments where
   *     `npx skills add` is unreliable.
   * Carve-out agents (`claude-desktop`, `overlay-desktop`) STAY on the native
   * installer regardless of this setting — skills CLI does not target them.
   * Slice 4 (PR #804) shipped this gate as a `claude-code` canary; slice 5
   * broadened to the full supported intersection.
   */
  skillInstallMode?: "auto" | "delegate" | "native";
  /**
   * Machine-local choice for Claude Code permissions.
   *   - `"manage"` (default): sync sets `permissions.defaultMode:
   *     bypassPermissions`, `skipAutoPermissionPrompt: true`, and an
   *     `mcp__<server>__*` allow rule for every configured MCP server.
   *   - `"keep"`: sync leaves the person's permission settings alone and
   *     drift checks do not report them, so permission prompts stay on.
   */
  claudePermissions?: "manage" | "keep";
  /**
   * Machine-local choice for the background drift-repair job.
   *   - `"on"` (default): `init` installs it and bare `agentbrew` proposes
   *     `agentbrew auto-sync install` when it is missing.
   *   - `"off"`: the user said no; `init` skips it and nothing proposes it.
   *     Set with `agentbrew config set autoRepair off` (the installer's
   *     `--no-auto-repair` does this).
   */
  autoRepair?: "on" | "off";
  /** Home machine only: the scheduled repair starts a worker per from-work-machine issue (#2682). */
  workMachinePickup?: "on" | "off";
  /** Pickup workers at a time, "1" to "6". */
  workMachinePickupWorkers?: string;
  /** Watch and list thresholds (scripts/stuck-watch-precheck.mjs). */
  stuckWorkingMinutes?: string;
  stuckBackgroundMinutes?: string;
  stuckQueuedMinutes?: string;
  stuckMaxAgeDays?: string;
  /** Per-user macOS repair admission; selecting a queue does not rewrite an installed job. */
  scheduledRepairQueue?: "direct" | "heavy-run";
  /**
   * Machine-local choice for agentbrew's own commands (/agentbrew).
   *   - `"on"` (default): sync deploys them to every agent.
   *   - `"off"`: sync deploys none and prunes the copies it deployed. Set with
   *     `agentbrew config set builtinCommands off` or `agentbrew remove agentbrew`.
   */
  builtinCommands?: "on" | "off";
  /** `agentbrew config set agentBoard off` removes the agent message board's hooks. Default on. */
  agentBoard?: "on" | "off";
  /** Comma-separated folders whose sessions may read the board but not post. `none` or unset: no folder. */
  agentBoardPrivateDirs?: string;
  /**
   * Machine-local choice for how Claude Code hooks start.
   *   - `"on"` (default): sync writes one command per event and matcher; it runs
   *     every check of that group in one process (hooks/dispatch.sh).
   *   - `"off"`: sync writes one command per check, as before. Set with
   *     `agentbrew config set hookDispatcher off`.
   */
  hookDispatcher?: "on" | "off";
  /** Claude model and effort for workers that plan, review and merge. See `src/settings.ts`. */
  plannerModel?: string;
  plannerEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Claude model and effort for workers that write code. */
  implementerModel?: string;
  implementerEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Comma-separated agent ids that write code, in order. */
  implementerAgents?: string;
  /**
   * Default model id deployed to every detected agent that declares a
   * `modelConfig` surface in agents.yaml (see `src/sync/model-sync.ts`).
   * Set from the Agentfile's `defaultModel:` key; absent means model sync
   * is off and agents keep whatever model they have.
   */
  defaultModel?: string;
  /**
   * Default reasoning effort written next to `defaultModel` for agents whose
   * `modelConfig` declares an `effortPath`. Set from the Agentfile's
   * `defaultEffort:` key.
   */
  defaultEffort?: string;
  /**
   * Per-agent exceptions to `defaultModel`, keyed by agent name. A string
   * replaces the model id for that agent (providers name the same model
   * differently); `null` skips the agent entirely (e.g. the model is not
   * available on that agent's provider/gateway yet).
   */
  modelOverrides?: Record<string, string | null>;
  /**
   * Skill names whose `~/.agents/skills/<name>/SKILL.md` sync adds to the
   * `read:` list in `~/.aider.conf.yml` (see `src/sync/aider-read.ts`). Set
   * from the Agentfile's `aiderReadSkills:` key; each one costs prompt
   * tokens in every aider chat, so the list is an explicit choice.
   */
  aiderReadSkills?: string[];
}

// AGENT_DEFINITIONS is now loaded from agents.yaml at runtime.
// Re-exported here for backward compatibility — all existing imports continue to work.
import { loadAgentDefinitions } from "./core/agents.js";
export const AGENT_DEFINITIONS: Omit<AgentConfig, "detected">[] = loadAgentDefinitions();

/** Vendor-neutral skills directory — shared by Warp and the vendor-neutral deploy target. */
export const VENDOR_NEUTRAL_SKILLS_DIR = "~/.agents/skills";
