import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, totalmem } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { cliError } from "../core/cli-error.js";
import { probeLaunchctl, runLaunchctl } from "../core/launchctl.js";
import { logSkipped } from "../core/logger.js";
import { readOpencodeMajor } from "../core/opencode-version.js";
import { BACKUPS_DIR } from "../paths.js";
import { buildLaunchAgentPath, LAUNCHAGENT_LANG } from "../sync/scheduler-paths.js";
import { expandHome } from "../utils.js";
import { readMcpJsonStrict, writeMcpJson } from "./mcp.js";
import { AGENTBREW_OLLAMA_LABEL, deferToOllamaApp, ollamaAppOwnsStartup } from "./ollama-app-owner.js";

const OPENCODE_CONFIG = "~/.config/opencode/opencode.json";
const OPENCODE_SKILLS_DIR = "~/.config/opencode/skills";
const OPENCODE_COMMANDS_DIR = "~/.config/opencode/commands";
const OLLAMA_HOST = "http://localhost:11434";
const OLLAMA_URL = `${OLLAMA_HOST}/v1`;

// ── Hardware detection ──────────────────────────────────────────────────────

/** Detected machine hardware profile. */
interface MachineProfile {
  os: "darwin" | "linux" | "win32" | string;
  arch: "arm64" | "x64" | string;
  chip: string;
  cpuCores: number;
  /** Total unified memory in GB (Apple Silicon shares GPU/CPU RAM). */
  totalMemoryGB: number;
  /** GPU cores (Apple Silicon only; 0 for others). */
  gpuCores: number;
  /** Whether this is Apple Silicon (M1/M2/M3/M4 family). */
  isAppleSilicon: boolean;
  /** Specific Apple chip variant (e.g. "M3 Max", "M2 Pro"). */
  appleChipVariant: string;
}

/** Read a sysctl value (macOS). Returns empty string on failure. */
function sysctl(key: string): string {
  try {
    return execFileSync("sysctl", ["-n", key], { stdio: "pipe", timeout: 3_000 }).toString().trim();
  } catch {
    return "";
  }
}

function detectAppleSiliconGpuCores(appleChipVariant: string): number {
  const gpuStr = sysctl("machdep.cpu.gpu_core_count");
  if (gpuStr) {
    const parsed = Number.parseInt(gpuStr, 10) || 0;
    if (parsed > 0) return parsed;
  }

  // Fallback: read from system_profiler
  try {
    const spOutput = execFileSync("system_profiler", ["SPDisplaysDataType", "-json"], {
      stdio: "pipe",
      timeout: 10_000,
    }).toString();
    const spData = JSON.parse(spOutput) as Record<string, unknown[]>;
    const displays = spData.SPDisplaysDataType as Array<Record<string, unknown>> | undefined;
    const gpuInfo = displays?.[0];
    const cores = gpuInfo?.sppci_cores as string | undefined;
    if (cores) return Number.parseInt(cores, 10) || 0;
  } catch {
    // Estimate from chip variant
  }

  return estimateGpuCores(appleChipVariant);
}

/** Detect the full machine hardware profile. */
export function detectMachine(): MachineProfile {
  const os = platform();
  const cpuArch = arch();
  const cpuCores = cpus().length;
  const totalMemoryGB = Math.round(totalmem() / 1024 ** 3);

  let chip = cpus()[0]?.model ?? "unknown";
  let gpuCores = 0;
  let isAppleSilicon = false;
  let appleChipVariant = "";

  if (os === "darwin" && cpuArch === "arm64") {
    isAppleSilicon = true;
    // Get the exact chip name from macOS
    const chipBrand = sysctl("machdep.cpu.brand_string");
    if (chipBrand) chip = chipBrand;

    // Parse Apple chip variant (M1, M2 Pro, M3 Max, M4 Ultra, etc.)
    const match = /Apple (M\d+(?:\s+(?:Pro|Max|Ultra))?)/.exec(chip);
    appleChipVariant = match?.[1] ?? "";

    gpuCores = detectAppleSiliconGpuCores(appleChipVariant);
  }

  return { os, arch: cpuArch, chip, cpuCores, totalMemoryGB, gpuCores, isAppleSilicon, appleChipVariant };
}

/** Estimate GPU cores from Apple chip variant name when sysctl fails. */
function estimateGpuCores(variant: string): number {
  if (variant.includes("Ultra")) return 76;
  if (variant.includes("Max")) return 40;
  if (variant.includes("Pro")) return 18;
  return 10; // base M-series
}

// ── Model selection ─────────────────────────────────────────────────────────

/**
 * Model recommendation with rationale.
 * Ranked by coding benchmark performance (llm-stats.com/leaderboards/best-ai-for-coding).
 *
 * Quantization strategy for Apple Silicon:
 * - Q4_K_M: best speed/quality tradeoff, fits more model in unified memory
 * - Q8_0: higher quality but 2× the memory; only when headroom is large
 * - FP16: maximum quality, only for small models on large-memory machines
 *
 * The model must fit in ~80% of total RAM to leave room for OS + opencode + MCP servers.
 */
interface ModelRecommendation {
  /** Ollama model tag (e.g. "qwen3:32b-q4_K_M"). */
  model: string;
  /** Human-readable name. */
  name: string;
  /** Approximate memory needed in GB. */
  memoryGB: number;
  /** Why this model was chosen. */
  rationale: string;
}

/** Pick the best coding model that fits this machine's memory. */
export function selectModel(profile: MachineProfile): ModelRecommendation {
  const usableGB = Math.floor(profile.totalMemoryGB * 0.8);

  // Tier 1: 96GB+ (M3 Max 96GB, M2 Ultra, M4 Max 128GB)
  // Can run Qwen3 235B-A22B (MoE — only 22B active, but full weights ~130GB at Q4)
  // or Qwen3 32B at Q8 with massive headroom
  if (usableGB >= 100) {
    return {
      model: "qwen3:235b-a22b",
      name: "Qwen3 235B-A22B",
      memoryGB: 98,
      rationale: "#1 open-source coding model (MoE, 22B active params). Fits in your unified memory.",
    };
  }

  // Tier 2: 64GB+ (M3 Max 64GB, M2 Max, M4 Pro 48GB+)
  // Qwen3 32B at Q8_0 (~34GB) — higher quality quantization
  if (usableGB >= 45) {
    return {
      model: "qwen3:32b-q8_0",
      name: "Qwen3 32B (Q8)",
      memoryGB: 34,
      rationale: "Best coding model at high-quality Q8 quantization. Your memory allows it.",
    };
  }

  // Tier 3: 32GB+ (M3 Pro, M2 Pro, M3 Max 36GB)
  // Qwen3 32B at Q4_K_M (~20GB) — standard quality, fits well
  if (usableGB >= 24) {
    return {
      model: "qwen3:32b",
      name: "Qwen3 32B (Q4)",
      memoryGB: 20,
      rationale: "Best coding model that fits your memory at Q4 quantization.",
    };
  }

  // Tier 4: 16GB+ (M3, M2, M1 Pro 16GB)
  // Qwen3 14B — smaller but still strong on coding benchmarks
  if (usableGB >= 12) {
    return {
      model: "qwen3:14b",
      name: "Qwen3 14B",
      memoryGB: 9,
      rationale: "Strong coding model sized for 16GB machines.",
    };
  }

  // Tier 5: 8GB (M1, M2 base)
  // Qwen3 8B — smallest viable coding model
  return {
    model: "qwen3:8b",
    name: "Qwen3 8B",
    memoryGB: 5,
    rationale: "Smallest viable coding model for 8GB machines.",
  };
}

// ── Ollama tuning for Apple Silicon ─────────────────────────────────────────

/**
 * Compute optimal Ollama environment variables for Apple Silicon.
 *
 * Key tuning knobs:
 * - OLLAMA_NUM_PARALLEL: concurrent request slots (1 for coding = sequential)
 * - OLLAMA_MAX_LOADED_MODELS: keep model hot in memory (1 = no swapping)
 * - OLLAMA_KEEP_ALIVE: how long to keep model loaded after last request
 * - OLLAMA_FLASH_ATTENTION: enable Flash Attention for Metal (faster on M-series)
 * - OLLAMA_GPU_LAYERS: -1 = offload all layers to GPU (Apple Silicon unified memory)
 * - OLLAMA_RUNNERS_DIR: not needed — Ollama auto-detects Metal on macOS arm64
 */
export function computeOllamaEnv(profile: MachineProfile): Record<string, string> {
  const env: Record<string, string> = {};
  if (profile.os === "darwin") env.OLLAMA_HOST = OLLAMA_HOST;

  // Flash Attention: massive speedup on Apple Silicon Metal backend
  env.OLLAMA_FLASH_ATTENTION = "1";

  // Keep model loaded indefinitely — no cold-start penalty between prompts
  env.OLLAMA_KEEP_ALIVE = "-1";

  // Single model, single request — coding is sequential, not parallel
  env.OLLAMA_MAX_LOADED_MODELS = "1";
  env.OLLAMA_NUM_PARALLEL = "1";

  // Context window: Apple Silicon can handle large contexts
  // M3 Max with 32B Q4 has ~12GB headroom for KV cache → ~32K context
  // Smaller machines get proportionally less
  if (profile.totalMemoryGB >= 32) {
    env.OLLAMA_NUM_CTX = "40960";
  } else {
    env.OLLAMA_NUM_CTX = "8192";
  }

  return env;
}

/**
 * Write a launchd plist that starts Ollama with optimized env vars and
 * high process priority (nice -10) on login. macOS only.
 *
 * This replaces the default `brew services start ollama` which runs at
 * normal priority with no tuning. The plist:
 * - Sets ProcessType to Interactive (highest macOS QoS tier)
 * - Sets Nice to -10 (elevated scheduling priority)
 * - Injects all OLLAMA_* env vars for Metal/Flash Attention/context tuning
 * - Runs KeepAlive so it restarts on crash
 * - Logs to ~/Library/Logs/ollama.log for debugging
 */
function renderOllamaLaunchdPlist(env: Record<string, string>): { plistPath: string; plist: string } {
  const plistPath = expandHome("~/Library/LaunchAgents/com.agentbrew.ollama.plist");
  const ollamaPath = findOllamaBinary();
  const logPath = expandHome("~/Library/Logs/ollama.log");
  const home = expandHome("~");
  const pathValue = buildLaunchAgentPath(home);

  const envEntries = Object.entries(env)
    .map(([k, v]) => `      <key>${k}</key>\n      <string>${v}</string>`)
    .join("\n");

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.agentbrew.ollama</string>
  <key>ProgramArguments</key>
  <array>
    <string>${ollamaPath}</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${pathValue}</string>
    <key>LANG</key>
    <string>${LAUNCHAGENT_LANG}</string>
    <key>HOME</key>
    <string>${home}</string>
${envEntries}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>Nice</key>
  <integer>-10</integer>
  <key>StandardOutPath</key>
  <string>${logPath}</string>
  <key>StandardErrorPath</key>
  <string>${logPath}</string>
</dict>
</plist>
`;

  return { plistPath, plist };
}

function writeOllamaLaunchdPlist(env: Record<string, string>): string {
  const { plistPath, plist } = renderOllamaLaunchdPlist(env);
  mkdirSync(expandHome("~/Library/LaunchAgents"), { recursive: true });
  writeFileSync(plistPath, plist, "utf-8");
  return plistPath;
}

function agentbrewLauncherPid(): string {
  const jobs = probeLaunchctl(["list"], 5_000)?.stdout ?? "";
  const job = jobs.split("\n").find((line) => line.trim().split(/\s+/).at(-1) === AGENTBREW_OLLAMA_LABEL);
  return job?.trim().split(/\s+/)[0] ?? "";
}

function agentbrewLauncherOwnsServer(): boolean {
  return probeLocalOllama()?.listening.has(agentbrewLauncherPid()) ?? false;
}

/** True when the installed launcher differs from the one these settings produce. */
function ollamaLauncherIsStale(env: Record<string, string>): boolean {
  const { plistPath, plist } = renderOllamaLaunchdPlist(env);
  return !existsSync(plistPath) || readFileSync(plistPath, "utf-8") !== plist;
}

/**
 * Write the launcher, reload it and wait for the server. False when launchd
 * refuses it or the server never answers. A refused launcher is replaced by the
 * one that was there before.
 */
function installOllamaLauncher(env: Record<string, string>): boolean {
  const { plistPath } = renderOllamaLaunchdPlist(env);
  const previous = existsSync(plistPath) ? readFileSync(plistPath, "utf-8") : undefined;
  writeOllamaLaunchdPlist(env);
  console.log(chalk.green(`  ✓ Launchd agent written: ${chalk.dim(plistPath)}`));
  if (!loadLaunchdAgent(plistPath)) {
    let outcome = "";
    if (previous !== undefined) {
      writeFileSync(plistPath, previous, "utf-8");
      outcome = loadLaunchdAgent(plistPath)
        ? " The previous launcher is loaded again."
        : " The previous launcher file is back, but launchd did not load it.";
    }
    console.log(
      chalk.yellow(`  ⚠ Could not load the Ollama launchd agent.${outcome} Check ~/Library/Logs/ollama.log.`),
    );
    process.exitCode = 1;
    return false;
  }
  for (let i = 0; i < 15; i++) {
    if (isOllamaRunning()) {
      console.log(chalk.green("  ✓ Ollama running (Interactive QoS, nice -10, Flash Attention)"));
      return true;
    }
    execFileSync("sleep", ["1"], { stdio: "pipe" });
  }
  console.log(chalk.yellow("  ⚠ Launchd loaded but Ollama not responding — check ~/Library/Logs/ollama.log"));
  process.exitCode = 1;
  return false;
}

/** Find the ollama binary path. */
function findOllamaBinary(): string {
  try {
    return execFileSync("which", ["ollama"], { stdio: "pipe", timeout: 3_000 }).toString().trim();
  } catch {
    return "/usr/local/bin/ollama";
  }
}

/**
 * Load and start the launchd agent. Unloads any existing one first to
 * pick up config changes.
 */
function loadLaunchdAgent(plistPath: string): boolean {
  try {
    // Unload existing (ignore errors if not loaded)
    try {
      runLaunchctl(["unload", plistPath], { stdio: "pipe", timeout: 5_000 });
    } catch {
      // Not loaded — fine
    }
    // Load our optimized agent
    runLaunchctl(["load", plistPath], { stdio: "pipe", timeout: 5_000 });
    return true;
  } catch (e) {
    logSkipped("opencode-bootstrap/loadLaunchdAgent", e);
    return false;
  }
}

// ── Shared helpers ──────────────────────────────────────────────────────────

/** Check if a CLI binary is available on PATH. */
function isInstalled(bin: string): boolean {
  try {
    execFileSync("which", [bin], { stdio: "pipe", timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

/** Check if Ollama service is running. */
function isOllamaRunning(): boolean {
  try {
    const result = execFileSync("curl", ["--noproxy", "*", "-sf", `${OLLAMA_HOST}/api/tags`], {
      stdio: "pipe",
      encoding: "utf-8",
      timeout: 5_000,
    });
    const response = JSON.parse(result) as { models?: unknown } | null;
    return Array.isArray(response?.models);
  } catch {
    return false;
  }
}

/** Probe a local process table without printing its arguments. */
function readProcessTable(command: string, args: string[]): string | undefined {
  const result = spawnSync(command, args, { encoding: "utf-8", timeout: 3_000, maxBuffer: 65_536 });
  if (result.error) return undefined;
  if (result.status === 0) return result.stdout;
  return result.status === 1 && !result.stderr.trim() && !result.stdout.trim() ? "" : undefined;
}

export function localOllamaProcesses(
  listeners: string,
  commands: string,
): { listening: Set<string>; serving: Set<string> } {
  const listening = new Set([...listeners.matchAll(/^p(\d+)$/gm)].map((match) => match[1]));
  const serving = new Set<string>();
  for (const line of commands.split("\n")) {
    const server = /^\s*(\d+)\s+(?:[^\n]*\/)?ollama[ \t]+(?:serve|start)(?:\s|$)/.exec(line);
    if (server) serving.add(server[1]);
  }
  return { listening, serving };
}

function probeLocalOllama(): ReturnType<typeof localOllamaProcesses> | undefined {
  const listeners = readProcessTable("/usr/sbin/lsof", ["-nP", "-iTCP:11434", "-sTCP:LISTEN", "-Fp"]);
  const ollama = readProcessTable("/usr/bin/pgrep", ["-x", "ollama"]);
  if (listeners === undefined || ollama === undefined) return undefined;
  const candidates = ollama
    .trim()
    .split(/\s+/)
    .filter((pid) => /^\d+$/.test(pid));
  const commands =
    candidates.length === 0 ? "" : readProcessTable("/bin/ps", ["-ww", "-p", candidates.join(","), "-o", "pid=,args="]);
  return commands === undefined ? undefined : localOllamaProcesses(listeners, commands);
}

function checkLocalOllamaReadiness(): "available" | "reuse" | "invalid" {
  const processes = probeLocalOllama();
  const pids = processes ? new Set([...processes.listening, ...processes.serving]) : new Set();
  if (!processes || pids.size > 1) {
    const reason = processes ? `found ${pids.size} competing processes` : "process ownership could not be checked";
    const pid = processes ? agentbrewLauncherPid() : "";
    const owner = pids.has(pid)
      ? ` ${AGENTBREW_OLLAMA_LABEL} manages PID ${pid}.`
      : ` No process was verified as managed by ${AGENTBREW_OLLAMA_LABEL}.`;
    console.error(
      `  Ollama readiness failed at ${OLLAMA_URL}: ${reason}.${owner} Existing services were left running.`,
    );
    process.exitCode = 1;
    return "invalid";
  }
  const responding = isOllamaRunning();
  if (processes.listening.size === 1 && processes.serving.size === 1 && responding) return "reuse";
  if (pids.size === 0 && !responding) return "available";
  console.error(
    `  Ollama readiness failed at ${OLLAMA_URL}: the listener could not be verified as an active Ollama server.`,
  );
  process.exitCode = 1;
  return "invalid";
}

function ollamaCommandEnv(): NodeJS.ProcessEnv {
  return platform() === "darwin" ? { ...process.env, OLLAMA_HOST } : process.env;
}

/** Check if a model is already pulled in Ollama. */
function isModelPulled(model: string): boolean {
  try {
    const output = execFileSync("ollama", ["list"], {
      stdio: "pipe",
      timeout: 10_000,
      env: ollamaCommandEnv(),
    }).toString();
    // Match the base model name (before any quantization suffix)
    const baseName = model.split(":")[0];
    const tag = model.split(":")[1] ?? "";
    return output.includes(baseName) && (tag === "" || output.includes(tag));
  } catch {
    return false;
  }
}

/** Install Ollama via Homebrew. */
function installOllama(): boolean {
  if (!isInstalled("brew")) {
    cliError("  ✗ Homebrew not found — install Ollama manually: https://ollama.ai");
    return false;
  }
  try {
    console.log(chalk.dim("  Installing Ollama via Homebrew..."));
    execFileSync("brew", ["install", "ollama"], { stdio: "inherit", timeout: 120_000 });
    return true;
  } catch (e) {
    logSkipped("opencode-bootstrap/installOllama", e);
    cliError("  ✗ Failed to install Ollama — install manually: https://ollama.ai");
    return false;
  }
}

/** Start Ollama service (fallback when launchd is not available). */
function startOllamaFallback(environment: Record<string, string>): boolean {
  console.log(chalk.dim("  Starting Ollama service..."));
  const child = spawn("ollama", ["serve"], {
    stdio: "ignore",
    detached: true,
    env: { ...process.env, ...environment },
  });
  child.unref();
  for (let i = 0; i < 10; i++) {
    if (isOllamaRunning()) return true;
    execFileSync("sleep", ["1"], { stdio: "pipe" });
  }
  return isOllamaRunning();
}

/** Pull a model via Ollama. */
function pullModel(model: string): boolean {
  try {
    console.log(chalk.dim(`  Pulling ${model} (this may take a while on first run)...`));
    execFileSync("ollama", ["pull", model], { stdio: "inherit", timeout: 1_200_000, env: ollamaCommandEnv() });
    return true;
  } catch (e) {
    logSkipped("opencode-bootstrap/pullModel", e);
    cliError(`  ✗ Failed to pull ${model}. Check the model name and retry setup.`);
    return false;
  }
}

type LegacyOllamaModel = { name?: string; tools?: boolean };
type V2OllamaModel = {
  name?: string;
  capabilities?: { tools?: boolean };
  body?: Record<string, unknown>;
  limit?: { context?: number; output?: number };
};
type LegacyOllamaProvider = {
  npm?: string;
  name?: string;
  options?: Record<string, unknown>;
  models?: Record<string, LegacyOllamaModel>;
};
type V2OllamaProvider = {
  [key: string]: unknown;
  name?: string;
  settings?: Record<string, unknown>;
  body?: Record<string, unknown>;
  models?: Record<string, V2OllamaModel>;
};

export { opencodeMajorFromVersion } from "../core/opencode-version.js";

function detectOpencodeMajor(): 1 | 2 {
  if (!isInstalled("opencode")) return 2;
  return readOpencodeMajor(10_000);
}

/** Write provider + model config to opencode.json, preserving existing keys.
 *
 *  This stays separate from the Agentfile `defaultModel` / `modelOverrides`
 *  model sync (src/sync/model-sync.ts), and opencode declares no
 *  `modelConfig` in agents.yaml, on purpose:
 *  - `defaultModel` is one hosted model id for every agent (for example
 *    `claude-opus-5-5`). opencode needs a `provider/model` id, so a shared
 *    default would write an id opencode cannot resolve.
 *  - This bootstrap picks a local Ollama model from the machine's memory and
 *    also writes the provider block. Model sync writes one key and owns no
 *    provider setup.
 *  - If opencode declared `modelConfig`, model sync would overwrite this
 *    local model with the hosted default on every drift-repair tick.
 *  Revisit when model sync can write a provider block per agent.
 *  Exported for the source-driven config-write harness. */
export function writeOpencodeProviderConfig(model: string, contextTokens = 40960): void {
  const configPath = expandHome(OPENCODE_CONFIG);
  const config = readMcpJsonStrict(configPath);
  writeMcpJson(configPath, buildOpencodeProviderConfig(config, model, detectOpencodeMajor(), contextTokens));
}

function buildV2OllamaModel(
  model: string,
  contextTokens: number,
  existingModel?: V2OllamaModel,
  legacyModel?: LegacyOllamaModel,
): V2OllamaModel {
  const base: V2OllamaModel = existingModel ?? {
    name: legacyModel?.name ?? model,
    capabilities: { tools: legacyModel?.tools ?? true },
  };
  const configured = { ...base, body: { ...base.body, reasoning_effort: "none" } };
  if (!model.startsWith("qwen3:")) return configured;
  return {
    ...configured,
    limit: { output: 4096, ...existingModel?.limit, context: contextTokens },
  };
}

/** Return `existing` with the bootstrap's provider and model settings.
 *
 *  Shape follows https://opencode.ai/config.json (pinned by a trimmed copy in
 *  src/mcp/fixtures/ and opencode-bootstrap.test.ts):
 *  - `model` is a `provider/model` string.
 *  - V1 keeps `provider.ollama`. V2 replaces it with `providers.ollama` and
 *    removes `small_model`, so only the selected model handles primary and
 *    small tasks with an OpenAI-compatible `reasoning_effort` body.
 *  - V2 uses Qwen3's real limits and disables automatic compaction so fixed
 *    instructions do not force a summary before the first answer.
 *  - V1 drops only an old object-shaped `small_model`. Unrelated keys and
 *    unrelated provider fields are preserved. Exported for the schema test. */
export function buildOpencodeProviderConfig(
  existing: Record<string, unknown>,
  model: string,
  runtimeMajor: 1 | 2 = 1,
  contextTokens = 40960,
): Record<string, unknown> {
  const provider = { ...(existing.provider as { ollama?: LegacyOllamaProvider } | undefined) };
  const legacy = provider.ollama ?? {};
  const config: Record<string, unknown> = { ...existing, provider, model: `ollama/${model}` };
  if (runtimeMajor === 1) {
    provider.ollama = {
      ...legacy,
      npm: "@ai-sdk/openai-compatible",
      name: legacy.name ?? "Ollama (local)",
      options: { ...legacy.options, baseURL: OLLAMA_URL },
      models: { ...legacy.models, [model]: { name: model, ...legacy.models?.[model] } },
    };
  } else {
    const existingV2 = (existing.providers as { ollama?: V2OllamaProvider } | undefined)?.ollama ?? {};
    const existingModel = existingV2.models?.[model];
    const legacyModel = legacy.models?.[model];
    const models: Record<string, V2OllamaModel> = {
      ...existingV2.models,
      [model]: buildV2OllamaModel(model, contextTokens, existingModel, legacyModel),
    };
    if (model.startsWith("qwen3:")) {
      config.compaction = {
        ...(existing.compaction as Record<string, unknown> | undefined),
        auto: false,
      };
    }
    delete config.small_model;
    config.providers = {
      ...(existing.providers as Record<string, unknown> | undefined),
      ollama: {
        ...existingV2,
        name: existingV2.name ?? legacy.name ?? "Ollama (local)",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { ...existingV2.settings, baseURL: OLLAMA_URL },
        models,
      },
    };
    delete provider.ollama;
    if (Object.keys(provider).length === 0) delete config.provider;
  }
  if (typeof config.small_model !== "string") delete config.small_model;
  return config;
}

/** Ensure skills and commands directories exist. */
function ensureDirectories(): void {
  mkdirSync(expandHome(OPENCODE_SKILLS_DIR), { recursive: true });
  mkdirSync(expandHome(OPENCODE_COMMANDS_DIR), { recursive: true });
}

// ── Main bootstrap ──────────────────────────────────────────────────────────

/**
 * Bootstrap OpenCode with the best local model for this machine.
 *
 * Auto-detects hardware (Apple Silicon variant, unified memory, GPU cores),
 * selects the optimal Qwen3 model + quantization, configures Ollama with
 * Metal Flash Attention + high process priority + tuned context window,
 * and writes the OpenCode config.
 *
 * On Apple Silicon Macs:
 * - Defers to the Ollama app when its login item (com.ollama.ollama) owns
 *   startup, and retires an old agentbrew launcher after a verified backup
 * - Otherwise installs a launchd agent that runs Ollama at Interactive QoS (nice -10)
 * - Enables OLLAMA_FLASH_ATTENTION for Metal-accelerated inference
 * - Sets OLLAMA_KEEP_ALIVE=-1 so the model stays hot in unified memory
 * - Tunes OLLAMA_NUM_CTX based on available memory headroom
 *
 * The MCP servers in opencode.json are managed by agentbrew's MCP sync —
 * this bootstrap only writes provider and model settings.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Bootstrap function is intentionally complex
export async function bootstrapOpencode(options?: { model?: string; dryRun?: boolean }): Promise<void> {
  const dryRun = options?.dryRun ?? false;

  // ── 1. Detect hardware ──────────────────────────────────────────────────
  const profile = detectMachine();
  const recommendation = options?.model
    ? { model: options.model, name: options.model, memoryGB: 0, rationale: "User override." }
    : selectModel(profile);

  console.log(chalk.bold("\n── Machine Profile ─────────────────────────\n"));
  console.log(`  Chip:     ${chalk.cyan(profile.chip)}`);
  if (profile.appleChipVariant) {
    console.log(`  Variant:  ${chalk.cyan(profile.appleChipVariant)}`);
  }
  console.log(
    `  Cores:    ${chalk.cyan(`${profile.cpuCores} CPU`)}${profile.gpuCores ? ` / ${chalk.cyan(`${profile.gpuCores} GPU`)}` : ""}`,
  );
  console.log(`  Memory:   ${chalk.cyan(`${profile.totalMemoryGB}GB`)} unified`);
  console.log(`  Arch:     ${chalk.cyan(`${profile.os}/${profile.arch}`)}`);

  console.log(chalk.bold("\n── Model Selection ─────────────────────────\n"));
  console.log(`  Model:    ${chalk.cyan(recommendation.name)} (${recommendation.model})`);
  if (recommendation.memoryGB > 0) {
    console.log(`  Memory:   ~${recommendation.memoryGB}GB of ${profile.totalMemoryGB}GB`);
  }
  console.log(`  Reason:   ${chalk.dim(recommendation.rationale)}`);

  console.log(chalk.bold("\n── Setup ───────────────────────────────────\n"));

  const appOwnsStartup =
    profile.isAppleSilicon &&
    profile.os === "darwin" &&
    ollamaAppOwnsStartup(probeLaunchctl(["list"], 5_000)?.stdout ?? "");
  // Retire our old launcher before the readiness check: it competes with the app.
  if (appOwnsStartup) {
    // The app's login item serves port 11434; a second launcher only fails.
    deferToOllamaApp({
      dryRun,
      plistPath: expandHome(`~/Library/LaunchAgents/${AGENTBREW_OLLAMA_LABEL}.plist`),
      backupDir: join(expandHome(BACKUPS_DIR), "launchagents"),
      unload: (plist) => {
        try {
          runLaunchctl(["unload", plist], { stdio: "pipe", timeout: 5_000 });
        } catch (e) {
          logSkipped("opencode-bootstrap/unloadRetiredLauncher", e);
        }
      },
      load: (plist) => {
        try {
          runLaunchctl(["load", plist], { stdio: "pipe", timeout: 5_000 });
        } catch (e) {
          logSkipped("opencode-bootstrap/restoreLauncher", e);
        }
      },
      isRunning: isOllamaRunning,
      sleep: () => execFileSync("sleep", ["1"], { stdio: "pipe" }),
    });
  }

  let ollamaReadiness = profile.os === "darwin" ? checkLocalOllamaReadiness() : "available";
  if (ollamaReadiness === "invalid") return;

  // ── 2. Install Ollama ───────────────────────────────────────────────────
  if (isInstalled("ollama")) {
    console.log(chalk.green("  ✓ Ollama installed"));
  } else if (dryRun) {
    console.log(chalk.blue("  ~ Would install Ollama via Homebrew"));
  } else {
    if (!installOllama()) return;
    console.log(chalk.green("  ✓ Ollama installed"));
    if (profile.os === "darwin") ollamaReadiness = checkLocalOllamaReadiness();
    if (ollamaReadiness === "invalid") return;
  }

  // ── 3. Configure + start Ollama with optimal settings ───────────────────
  const tunedLauncher = !appOwnsStartup && profile.isAppleSilicon && profile.os === "darwin";
  if (ollamaReadiness === "reuse" && !(tunedLauncher && agentbrewLauncherOwnsServer())) {
    console.log(chalk.green(`  ✓ Reusing the existing Ollama endpoint at ${OLLAMA_URL}`));
  } else if (tunedLauncher) {
    const ollamaEnv = computeOllamaEnv(profile);

    if (ollamaReadiness === "reuse" && !ollamaLauncherIsStale(ollamaEnv)) {
      console.log(chalk.green(`  ✓ Ollama launcher is current; reusing ${OLLAMA_URL}`));
    } else if (dryRun) {
      console.log(chalk.blue("  ~ Would install optimized launchd agent:"));
      for (const [k, v] of Object.entries(ollamaEnv)) {
        console.log(chalk.blue(`      ${k}=${v}`));
      }
      console.log(chalk.blue("      ProcessType=Interactive, Nice=-10"));
    } else {
      if (!installOllamaLauncher(ollamaEnv)) return;

      // Print tuning summary
      console.log(chalk.dim(`      Flash Attention: ON (Metal)`));
      console.log(chalk.dim(`      Keep Alive: indefinite (model stays hot)`));
      console.log(chalk.dim(`      Context: ${ollamaEnv.OLLAMA_NUM_CTX} tokens`));
      console.log(chalk.dim(`      Priority: Interactive QoS, nice -10`));
    }
  } else if (!appOwnsStartup) {
    // Non-Apple-Silicon: just start Ollama normally
    if (isOllamaRunning()) {
      console.log(chalk.green("  ✓ Ollama service running"));
    } else if (dryRun) {
      console.log(chalk.blue("  ~ Would start Ollama service"));
    } else {
      if (startOllamaFallback(computeOllamaEnv(profile))) {
        console.log(chalk.green("  ✓ Ollama service started"));
      } else {
        console.log(chalk.yellow("  ⚠ Could not start Ollama — run `ollama serve` manually"));
      }
    }
  }

  // ── 4. Pull model ──────────────────────────────────────────────────────
  if (isModelPulled(recommendation.model)) {
    console.log(chalk.green(`  ✓ ${recommendation.model} model ready`));
  } else if (dryRun) {
    console.log(chalk.blue(`  ~ Would pull ${recommendation.model} (~${recommendation.memoryGB}GB)`));
  } else {
    if (!pullModel(recommendation.model)) return;
    console.log(chalk.green(`  ✓ ${recommendation.model} model ready`));
  }

  // ── 5. Write OpenCode config ───────────────────────────────────────────
  if (dryRun) {
    console.log(chalk.blue(`  ~ Would write provider + model config to ${OPENCODE_CONFIG}`));
  } else {
    writeOpencodeProviderConfig(recommendation.model, Number(computeOllamaEnv(profile).OLLAMA_NUM_CTX));
    console.log(chalk.green(`  ✓ OpenCode config written (${OPENCODE_CONFIG})`));
  }

  // ── 6. Create directories ──────────────────────────────────────────────
  if (dryRun) {
    console.log(chalk.blue("  ~ Would create skills/ and commands/ directories"));
  } else {
    ensureDirectories();
    console.log(chalk.green("  ✓ Skills and commands directories ready"));
  }

  // ── 7. Install opencode CLI ────────────────────────────────────────────
  if (isInstalled("opencode")) {
    console.log(chalk.green("  ✓ opencode CLI installed"));
  } else if (dryRun) {
    console.log(chalk.blue("  ~ Would install opencode via npm"));
  } else {
    try {
      console.log(chalk.dim("  Installing opencode CLI..."));
      execFileSync("npm", ["install", "-g", "opencode@latest"], { stdio: "inherit", timeout: 60_000 });
      console.log(chalk.green("  ✓ opencode CLI installed"));
    } catch (e) {
      logSkipped("opencode-bootstrap/installOpencode", e);
      console.log(chalk.yellow("  ⚠ Could not install opencode — run `npm install -g opencode@latest` manually"));
    }
  }

  // ── Summary ────────────────────────────────────────────────────────────
  console.log(chalk.bold("\n── Summary ─────────────────────────────────\n"));
  console.log(`  Machine:  ${chalk.cyan(profile.appleChipVariant || profile.chip)} / ${profile.totalMemoryGB}GB`);
  console.log(`  Model:    ${chalk.cyan(recommendation.name)} (${recommendation.model})`);
  console.log(`  Provider: ${chalk.cyan("Ollama")} (local, free, no API key)`);
  if (profile.isAppleSilicon) {
    console.log(`  Backend:  ${chalk.cyan("Metal")} (Flash Attention, GPU-offloaded, nice -10)`);
  }
  console.log(`  Config:   ${chalk.cyan(OPENCODE_CONFIG)}`);
  console.log(`  MCP:      ${chalk.dim("managed by agentbrew sync")}`);
  console.log();
  if (!dryRun) {
    console.log(chalk.bold("  Run `agentbrew sync` to deploy MCP servers, then `opencode` to start.\n"));
  }
}
