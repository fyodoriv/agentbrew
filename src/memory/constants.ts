/** Pinned upstream memory service spec for managed installations. */
export const MEMORY_PINNED_SPEC = "mcp-memory-service[sqlite]==14.1.0" as const;
/** Stdio installs do not have the managed daemon's backup gate. */
export const MEMORY_STDIO_SPEC = "mcp-memory-service[sqlite]==12.9.0" as const;

/**
 * Older pins that agentbrew itself shipped. An installed job with one of them
 * is an older agentbrew job that sync may upgrade, not a foreign one (#2494).
 * Add the previous pin here each time `MEMORY_PINNED_SPEC` changes.
 */
export const MEMORY_OLDER_PINNED_SPECS: readonly string[] = [
  "mcp-memory-service[sqlite]==11.7.0",
  MEMORY_STDIO_SPEC,
];

export const MEMORY_LEGACY_TOOL_NAMES = {
  memory_bootstrap_profile: "get_bootstrap_profile",
  memory_commit_session: "commit_session_legacy",
  memory_onboarding_guide: "get_onboarding_guide",
  memory_quarantine_list: "get_quarantined_memories",
  memory_quarantine_release: "unquarantine_memory",
} as const;

/**
 * Python version uvx uses for the memory service. Without a pin, uvx picks the
 * newest Python it has. onnxruntime ships wheels only up to 3.14, so on 3.15
 * the install fails and the daemon never listens.
 */
export const MEMORY_PYTHON_VERSION = "3.13" as const;

/** uvx arguments that run the pinned upstream `memory` CLI. */
export const MEMORY_UVX_ARGS = [
  "--python",
  MEMORY_PYTHON_VERSION,
  "--system-certs",
  "--from",
  MEMORY_PINNED_SPEC,
  // Upstream ONNX calls Tokenizer.encode_batch, which tokenizers 1.0 removed.
  "--with",
  "tokenizers==0.23.3",
  "memory",
] as const;

export const MEMORY_MCP_HOST = "127.0.0.1";
export const MEMORY_MCP_PORT = 18765;

export const MEMORY_MCP_URL = `http://${MEMORY_MCP_HOST}:${MEMORY_MCP_PORT}/mcp`;

/**
 * Canonical runtime configuration for the shared memory daemon.
 * Keep this here so every install/reconcile path produces the same LaunchAgent.
 */
export const MEMORY_DAEMON_ENVIRONMENT = {
  MCP_MEMORY_STORAGE_BACKEND: "sqlite_vec",
  MCP_HYBRID_FUSION_METHOD: "rrf",
  MCP_EMBEDDING_MODEL: "all-MiniLM-L6-v2",
  // Upstream picks CoreML first on a Mac. It keeps GBs of heap as input shapes vary (#2671).
  MCP_MEMORY_ONNX_PROVIDERS: "CPUExecutionProvider",
  // The v14 core list omits the five renamed tool names.
  MCP_MEMORY_TOOL_PROFILE: "full",
  MCP_BOOTSTRAP_ENABLED: "true",
  MCP_BOOTSTRAP_MAX_TOKENS: "1536",
  MCP_CONSOLIDATION_ENABLED: "true",
  MCP_SCHEDULE_DAILY: "02:00",
  MCP_SCHEDULE_WEEKLY: "SUN 03:00",
  MCP_SCHEDULE_MONTHLY: "01 04:00",
  MCP_BACKUP_ENABLED: "true",
  MCP_BACKUP_INTERVAL: "daily",
  MCP_BACKUP_RETENTION: "14",
  MCP_QUALITY_BOOST_ENABLED: "false",
  MCP_FORGETTING_ENABLED: "false",
} as const;

/**
 * `MEMORY_DAEMON_ENVIRONMENT` keys that agentbrew added after its first plist.
 * A plist may lack only these and still count as an older agentbrew job.
 */
export const MEMORY_DAEMON_ENVIRONMENT_ADDED_LATER: readonly string[] = [
  "MCP_BOOTSTRAP_ENABLED",
  "MCP_BOOTSTRAP_MAX_TOKENS",
  "MCP_MEMORY_ONNX_PROVIDERS",
  "MCP_MEMORY_TOOL_PROFILE",
  "UV_CACHE_DIR",
];

/**
 * The memory service's own uv cache. A running `uvx` holds its cache lock, so
 * in the shared `~/.cache/uv` the daemon would block every `uv cache clean`
 * and `prune` for as long as it runs.
 */
export function memoryUvCacheDir(home: string): string {
  return `${home}/.local/share/agentbrew/uv-cache`;
}

/** The variables the daemon job sets besides HOME, PATH and LANG. */
export function memoryDaemonEnvironment(home: string): Record<string, string> {
  return { ...MEMORY_DAEMON_ENVIRONMENT, UV_CACHE_DIR: memoryUvCacheDir(home) };
}

/** Default max backup age before doctor reports stale (26 hours). */
export const MEMORY_BACKUP_MAX_AGE_SEC = 93_600;
/** Daily backups kept by `agentbrew memory maintain` (two weeks). */
export const MEMORY_BACKUP_KEEP = 14;

export const MEMORY_MAINTENANCE_TRACE_ENV = "AGENTBREW_MEMORY_MAINTENANCE_TRACE";

/** launchd labels of the managed memory service and its nightly maintenance. */
export const MEMORY_AGENT_LABEL = "com.agentbrew.mcp-memory";
export const MEMORY_MAINTAIN_LABEL = "com.agentbrew.mcp-memory-maintain";

/** Managed MCP server name wired by `agentbrew memory enable`. */
export const MEMORY_MANAGED_SERVER_NAME = "memory";

export const MEMORY_MANAGED_SOURCE = "agentbrew-memory";

/** Reserved tag prefixes — pack reconciliation must not collide with user tags. */
export const PACK_TAG_PREFIX = "pack:";
export const AGENTBREW_TAG_PREFIX = "agentbrew:";
export const SUPERSEDED_TAG_PREFIX = "superseded:";

export const PACK_SCHEMA_VERSION = 1;
