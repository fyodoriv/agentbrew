import { type ExecFileSyncOptions, execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import chalk from "chalk";
import { getGitTimeout, gitExec } from "../core/git-retry.js";
import { isOwnTestFixture } from "../core/repo-root.js";
import { checkoutRewrittenCache, realignDivergedCache } from "./cache-realign.js";
import { cacheOriginMatches } from "./source-cache-origin.js";
import {
  assertSourceCheckoutLease,
  isUnknownSourceGitTermination,
  noteSourceGitFailure,
  SourceCheckoutLeaseRefusal,
  sourceCheckoutKey,
  sourceCheckoutSkip,
  sourceCheckoutTerminationUnknown,
  withSourceCheckoutLeaseSync,
  withSourceCheckoutLeases,
} from "./source-checkout-lease.js";

function sourceGitExec(path: string, args: string[], options: Parameters<typeof gitExec>[1] = {}): Buffer {
  assertSourceCheckoutLease(path);
  return gitExec(args, {
    ...options,
    onAttemptError: (error) => {
      noteSourceGitFailure(path, error);
      if (isUnknownSourceGitTermination(error)) throw error;
    },
  });
}

function sourceGitSync(path: string, args: string[], options: ExecFileSyncOptions): string {
  assertSourceCheckoutLease(path);
  try {
    return execFileSync("git", args, options).toString();
  } catch (error) {
    noteSourceGitFailure(path, error);
    throw error;
  }
}

/** Detects GitHub Enterprise URLs — any github-like host that isn't github.com. */
function isGitHubEnterprise(url: string): boolean {
  try {
    const hostname = new URL(url.startsWith("http") ? url : `https://${url}`).hostname.toLowerCase();
    return hostname !== "github.com" && hostname.includes("github");
  } catch (e) {
    logSkipped("catalog/index-source/includes", e);
    return url.includes("github") && !url.includes("github.com/");
  }
}

import yaml from "js-yaml";
import { errorMessage } from "../core/errors.js";
import { logSkipped } from "../core/logger.js";
import { redactUrlCredentials } from "../core/redact-url.js";
import { resolveGitCloneUrl } from "../git-source-url.js";
import { assertCacheOrigin, assertOwnRepo, cacheGitEnv } from "../mcp/git-ref.js";
import type { Source, SourceItem } from "../types.js";
import { ICON_SUCCESS } from "../ui/output.js";
import { checkGitAvailable } from "../utils.js";

const CACHE_DIR = join(homedir(), ".cache", "agentbrew", "sources");
const SOURCE_MANIFEST_FILES = [
  "agentbrew-source.yaml",
  "agentbrew-source.yml",
  "source.yaml",
  "source.yml",
  join(".agentbrew", "source.yaml"),
  join(".agentbrew", "source.yml"),
] as const;

/** In-process cache: tracks source URLs already cloned/pulled in this session. */
const sessionFetched = new Set<string>();

/** In-process cache: tracks source URLs that failed clone in this session (skip retries). Value is the user-facing hint. */
const sessionFailed = new Map<string, string>();

/** Check whether a source URL failed clone/pull in this process (callers can suppress duplicate errors). */
export function isSourceFailed(url: string): boolean {
  return sessionFailed.has(url);
}

const AUTH_ERROR_PATTERNS = [
  /could not read Username/i,
  /Authentication failed/i,
  /Repository not found/i,
  /Permission denied \(publickey\)/i,
  /could not read from remote repository/i,
];

/**
 * Classify a git clone/pull error and return a user-facing hint.
 * Distinguishes auth failures (private repos, SSH issues) from network errors.
 */
export function classifyGitError(stderr: string, url?: string): string {
  if (url && isGitHubEnterprise(url)) {
    return "Check GHE authentication (VPN, SSH keys, or token).";
  }
  if (/Permission denied \(publickey\)/i.test(stderr)) {
    return "This looks like a private repo. SSH key not accepted — run `ssh-add` or check your SSH config.";
  }
  if (AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(stderr))) {
    return "This looks like a private repo. Run `gh auth login` or add a GitHub token.";
  }
  return "Check your internet connection and that the URL is correct.";
}

/** Reset the in-process clone cache (for testing). */
export function resetSessionCache(): void {
  sessionFetched.clear();
  sessionFailed.clear();
}

function collectMultilineValue(lines: string[], startIndex: number): { value: string; endIndex: number } {
  const parts: string[] = [];
  let index = startIndex;
  while (index + 1 < lines.length && /^\s+/.test(lines[index + 1])) {
    index++;
    parts.push(lines[index].trim());
  }
  return { value: parts.join(" "), endIndex: index };
}

function parseFrontmatter(content: string): { name?: string; description?: string; recommended?: true } {
  const match = content.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!match) return {};

  const lines = match[1].split("\n");
  const result: { name?: string; description?: string; recommended?: true } = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (/^recommended:\s*true\s*$/.test(line)) {
      result.recommended = true;
      continue;
    }

    const nameMatch = line.match(/^name:\s*(.+)$/);
    if (nameMatch) {
      result.name = nameMatch[1].trim().replace(/^["']|["']$/g, "");
      continue;
    }

    const descMatch = line.match(/^description:\s*(.*)$/);
    if (descMatch) {
      const value = descMatch[1].trim();
      if (/^[>|][+-]?$/.test(value)) {
        const multiline = collectMultilineValue(lines, i);
        result.description = multiline.value;
        i = multiline.endIndex;
      } else {
        result.description = value.replace(/^["']|["']$/g, "");
      }
    }
  }

  return result;
}

/** Resolve the skill definition file for a directory — SKILL.md preferred, skill.md and DESIGN.md as fallbacks. */
function resolveDefinitionFile(dirPath: string, entryName: string): string | undefined {
  const candidates = [
    join(dirPath, entryName, "SKILL.md"),
    join(dirPath, entryName, "skill.md"),
    join(dirPath, entryName, "DESIGN.md"),
  ];
  return candidates.find((c) => existsSync(c));
}

/**
 * Scans one directory level for skill folders containing SKILL.md or DESIGN.md.
 * SKILL.md takes priority; DESIGN.md is used as fallback (e.g. awesome-design-md repos).
 * Skips hidden directories (dot-prefixed) such as .system/.
 */
function scanSkillsInDir(dirPath: string): SourceItem[] {
  const items: SourceItem[] = [];

  if (!existsSync(dirPath)) return items;

  const entries = readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".")) continue;

    const definitionFile = resolveDefinitionFile(dirPath, entry.name);
    if (!definitionFile) continue;

    try {
      const content = readFileSync(definitionFile, "utf-8");
      const { name, description, recommended } = parseFrontmatter(content);
      items.push({
        name: name ?? entry.name,
        description: description ?? "",
        type: "skill",
        ...(recommended ? { recommended } : {}),
      });
    } catch (e) {
      logSkipped("catalog/index-source/push", e);
      items.push({
        name: entry.name,
        description: "",
        type: "skill",
      });
    }
  }

  return items;
}

/** If dir/entry contains a SKILL.md or DESIGN.md, parse and add to items (deduped by name). */
function collectSkillIfPresent(parentDir: string, entryName: string, seen: Set<string>, items: SourceItem[]): void {
  const defFile = resolveDefinitionFile(parentDir, entryName);
  if (!defFile) return;
  const item = parseSkillFromFile(defFile, entryName);
  if (seen.has(item.name)) return;
  seen.add(item.name);
  items.push(item);
}

/** Read the same definition that catalog discovery would select. */
export function skillDescriptionAt(path: string): string {
  const file = resolveDefinitionFile(path, ".");
  return file ? (parseSkillFromFile(file, "").description ?? "") : "";
}

/** Parse a SKILL.md/DESIGN.md file into a SourceItem. */
function parseSkillFromFile(filePath: string, fallbackName: string): SourceItem {
  try {
    const content = readFileSync(filePath, "utf-8");
    const { name, description, recommended } = parseFrontmatter(content);
    return {
      name: name ?? fallbackName,
      description: description ?? "",
      type: "skill",
      ...(recommended ? { recommended } : {}),
    };
  } catch (e) {
    logSkipped("catalog/index-source/parseFrontmatter", e);
    return { name: fallbackName, description: "", type: "skill" };
  }
}

/**
 * Recursively find all directories containing SKILL.md or DESIGN.md anywhere in the tree.
 * Skips node_modules, .git, and hidden directories. Used as a fallback when standard
 * skill locations (root, skills/) find nothing — handles repos like obs-as-code where
 * skills live at non-standard paths (e.g. src/scaffold/client/skills/).
 */
function deepScanForSkills(dirPath: string, maxDepth = 6): SourceItem[] {
  const seen = new Set<string>();
  const items: SourceItem[] = [];
  const queue: { dir: string; depth: number }[] = [{ dir: dirPath, depth: 0 }];

  for (let current = queue.shift(); current; current = queue.shift()) {
    if (current.depth > maxDepth) continue;
    for (const entry of readDirEntries(current.dir)) {
      const child = join(current.dir, entry.name);
      if (!isSearchableSkillDirectory(entry) || isOwnTestFixture(child)) continue;
      collectSkillIfPresent(current.dir, entry.name, seen, items);
      queue.push({ dir: child, depth: current.depth + 1 });
    }
  }
  return items;
}

function hasSkillDefinition(dir: string): boolean {
  return existsSync(join(dir, "SKILL.md")) || existsSync(join(dir, "skill.md")) || existsSync(join(dir, "DESIGN.md"));
}

function resolveSkillDefinitionFile(dir: string): string | undefined {
  const candidates = [join(dir, "SKILL.md"), join(dir, "skill.md"), join(dir, "DESIGN.md")];
  return candidates.find((candidate) => existsSync(candidate));
}

function skillDirMatchesName(dir: string, entryName: string, skillName: string): boolean {
  if (entryName === skillName) return true;
  const definitionFile = resolveSkillDefinitionFile(dir);
  if (!definitionFile) return false;
  try {
    const content = readFileSync(definitionFile, "utf-8");
    const { name } = parseFrontmatter(content);
    return name === skillName;
  } catch (e) {
    logSkipped("catalog/index-source/skillDirMatchesName", e);
    return false;
  }
}

/**
 * Locate a skill directory inside a cached source repo.
 * Checks flat layouts first, then recursively searches nested plugin trees
 * (e.g. anthropics/claude-plugins-official plugin skill directories).
 */
function findDirectSkillDir(cachePath: string, skillName: string): string | undefined {
  for (const candidate of [join(cachePath, skillName), join(cachePath, "skills", skillName)]) {
    if (hasSkillDefinition(candidate)) return candidate;
  }

  if (hasSkillDefinition(cachePath) && skillDirMatchesName(cachePath, basename(cachePath), skillName)) {
    return cachePath;
  }

  return undefined;
}

function isSearchableSkillDirectory(entry: { isDirectory(): boolean; name: string }): boolean {
  return (
    entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules" && entry.name !== "__pycache__"
  );
}

function findNestedSkillDir(cachePath: string, skillName: string, maxDepth: number): string | undefined {
  const queue: { dir: string; depth: number }[] = [{ dir: cachePath, depth: 0 }];
  for (let current = queue.shift(); current; current = queue.shift()) {
    if (current.depth > maxDepth) continue;
    for (const entry of readDirEntries(current.dir)) {
      if (!isSearchableSkillDirectory(entry)) continue;
      const child = join(current.dir, entry.name);
      if (isOwnTestFixture(child)) continue;
      if (hasSkillDefinition(child) && skillDirMatchesName(child, entry.name, skillName)) {
        return child;
      }
      queue.push({ dir: child, depth: current.depth + 1 });
    }
  }

  return undefined;
}

function rootAgentSkillsDirectory(repoPath: string): string | undefined {
  if (!readDirEntries(repoPath).some((entry) => entry.name === ".agents" && entry.isDirectory())) return undefined;
  const agentsDir = join(repoPath, ".agents");
  return readDirEntries(agentsDir).some((entry) => entry.name === "skills" && entry.isDirectory())
    ? join(agentsDir, "skills")
    : undefined;
}

function findSkillDirInCache(cachePath: string, skillName: string, maxDepth = 8): string | undefined {
  if (!existsSync(cachePath)) return undefined;
  const existing = findDirectSkillDir(cachePath, skillName) ?? findNestedSkillDir(cachePath, skillName, maxDepth);
  if (existing) return existing;
  const agentSkills = rootAgentSkillsDirectory(cachePath);
  if (!agentSkills) return undefined;
  for (const entry of readDirEntries(agentSkills)) {
    if (!isSearchableSkillDirectory(entry)) continue;
    const definition = resolveDefinitionFile(agentSkills, entry.name);
    if (definition && parseSkillFromFile(definition, entry.name).name === skillName) {
      return join(agentSkills, entry.name);
    }
  }
  return undefined;
}

/** Read directory entries safely — returns [] on any error (missing dir, permission denied, etc.). */
function readDirEntries(dir: string): { isDirectory(): boolean; name: string }[] {
  try {
    return readdirSync(dir, { withFileTypes: true }) ?? [];
  } catch (e) {
    logSkipped("catalog/index-source/readdirSync", e);
    return [];
  }
}

function appendRootAgentSkills(repoPath: string, items: SourceItem[]): SourceItem[] {
  const agentSkills = rootAgentSkillsDirectory(repoPath);
  if (!agentSkills) return items;
  const seen = new Set(items.map((item) => item.name));
  for (const entry of readDirEntries(agentSkills)) {
    if (isSearchableSkillDirectory(entry)) collectSkillIfPresent(agentSkills, entry.name, seen, items);
  }
  return items;
}

/**
 * Scans a repo root for skills. Most repos store skills under a skills/ subdirectory
 * (e.g. vercel-labs/agent-skills, obra/superpowers) — we check both the root and
 * the skills/ subdirectory so both layouts are supported without separate source entries.
 * Also handles single-skill repos where SKILL.md lives at the repo root itself
 * (e.g. currents-dev/playwright-best-practices-skill), falling back to this only when
 * no named subdirectory skills are found.
 */
function scanDirectoryForSkills(dirPath: string): SourceItem[] {
  const rootItems = scanSkillsInDir(dirPath);
  const skillsSubdirItems = scanSkillsInDir(join(dirPath, "skills"));

  // Deduplicate by name: prefer the root-level entry if both exist
  const seen = new Set<string>(rootItems.map((item) => item.name));
  const deduped = skillsSubdirItems.filter((item) => !seen.has(item.name));
  const combined = [...rootItems, ...deduped];

  // Single-skill repo fallback: SKILL.md or DESIGN.md at the repo root with no subdirectory skills
  if (combined.length === 0) {
    const rootFile = existsSync(join(dirPath, "SKILL.md"))
      ? join(dirPath, "SKILL.md")
      : existsSync(join(dirPath, "DESIGN.md"))
        ? join(dirPath, "DESIGN.md")
        : undefined;
    if (rootFile) return appendRootAgentSkills(dirPath, [parseSkillFromFile(rootFile, basename(dirPath))]);
  }

  // Deep scan fallback: recursively search the entire tree for SKILL.md files
  // (e.g. obs-as-code with skills at src/scaffold/client/skills/)
  if (combined.length === 0) {
    const deepItems = deepScanForSkills(dirPath);
    if (deepItems.length > 0) return appendRootAgentSkills(dirPath, deepItems);
  }

  return appendRootAgentSkills(dirPath, combined);
}

function scanDirectoryForMcpServers(dirPath: string): SourceItem[] {
  const mcpFile = join(dirPath, "mcp-servers.yaml");
  if (!existsSync(mcpFile)) return [];

  try {
    const content = readFileSync(mcpFile, "utf-8");
    const data = yaml.load(content) as Record<string, unknown> | undefined;
    if (!data || typeof data !== "object") return [];

    return Object.keys(data).map((name) => {
      const entry = data[name] as Record<string, unknown> | undefined;
      return {
        name,
        description: (entry?.description as string) ?? "",
        type: "mcp" as const,
      };
    });
  } catch (e) {
    logSkipped("catalog/index-source/keys", e);
    return [];
  }
}

function scanDirectoryForRules(dirPath: string): SourceItem[] {
  const rulesDir = join(dirPath, "rules");
  if (!existsSync(rulesDir)) return [];

  try {
    return readdirSync(rulesDir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => {
        const name = basename(f, ".md");
        const content = readFileSync(join(rulesDir, f), "utf-8");
        const firstLine = content.split("\n").find((line) => line.trim().length > 0) ?? "";
        const description = firstLine.replace(/^#+\s*/, "").slice(0, 80);
        return { name, description, type: "rule" as const };
      });
  } catch (e) {
    logSkipped("catalog/index-source/replace", e);
    return [];
  }
}

function scanDirectoryForCommands(dirPath: string): SourceItem[] {
  const commandsDir = join(dirPath, "commands");
  if (!existsSync(commandsDir)) return [];

  try {
    return readdirSync(commandsDir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => {
        const name = basename(f, ".md");
        const content = readFileSync(join(commandsDir, f), "utf-8");
        const firstLine = content.split("\n").find((line) => line.trim().length > 0) ?? "";
        const description = firstLine
          .replace(/^#+\s*/, "")
          .replace(/^---\s*$/, "")
          .slice(0, 80);
        return { name, description, type: "command" as const };
      });
  } catch (e) {
    logSkipped("catalog/index-source/slice", e);
    return [];
  }
}

function scanDirectoryForAllTypes(dirPath: string): SourceItem[] {
  return [
    ...scanDirectoryForSkills(dirPath),
    ...scanDirectoryForMcpServers(dirPath),
    ...scanDirectoryForRules(dirPath),
    ...scanDirectoryForCommands(dirPath),
  ];
}

function parseBootstrapScript(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (typeof raw !== "object" || raw === null) return undefined;
  if (!("script" in raw)) return undefined;
  return typeof raw.script === "string" ? raw.script : undefined;
}

export function readSourceManifest(dirPath: string): { bootstrapScript?: string } {
  for (const name of SOURCE_MANIFEST_FILES) {
    const manifestPath = join(dirPath, name);
    if (!existsSync(manifestPath)) continue;
    try {
      const content = readFileSync(manifestPath, "utf-8");
      const data = yaml.load(content);
      const bootstrap = typeof data === "object" && data !== null && "bootstrap" in data ? data.bootstrap : undefined;
      const bootstrapScript = parseBootstrapScript(bootstrap);
      return bootstrapScript ? { bootstrapScript } : {};
    } catch (e) {
      logSkipped("catalog/index-source/readSourceManifest", e);
      return {};
    }
  }
  return {};
}

function applySourceManifest(source: Source, dirPath: string): void {
  const manifest = readSourceManifest(dirPath);
  if (manifest.bootstrapScript) {
    source.bootstrapScript = manifest.bootstrapScript;
    return;
  }
  delete source.bootstrapScript;
}

function resolveLocalPath(url: string): string {
  return url.replace(/^~/, homedir());
}

function toGitUrl(source: Source): string {
  return resolveGitCloneUrl(source.url, source.type);
}

/** Root dir that holds every cloned source cache. */
export function sourceCacheRoot(): string {
  return CACHE_DIR;
}

/** Return the local cache directory for a source (without cloning). */
export function getSourceCacheDir(source: Source): string {
  const safeName = source.url.replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(CACHE_DIR, safeName);
}

/** Checks out a specific SHA in the given repo directory, ignoring failures. */
function checkoutSha(cachePath: string, sha: string): void {
  try {
    sourceGitSync(cachePath, ["checkout", sha, "--quiet"], {
      env: cacheGitEnv(),
      cwd: cachePath,
      stdio: "pipe",
      timeout: 10_000,
    });
  } catch (e) {
    logSkipped("catalog/index-source/execFileSync", e);
    // Already on the right commit or SHA unavailable
  }
}

/** Fetches from origin and checks out a target SHA. Returns true on success. */
function fetchAndCheckoutSha(cachePath: string, sha: string): boolean {
  try {
    sourceGitExec(cachePath, ["fetch", "origin", "--quiet"], {
      env: cacheGitEnv(),
      cwd: cachePath,
      timeout: 30_000,
      network: true,
    });
    sourceGitSync(cachePath, ["checkout", sha, "--quiet"], {
      env: cacheGitEnv(),
      cwd: cachePath,
      stdio: "pipe",
      timeout: 10_000,
    });
    return true;
  } catch (e) {
    logSkipped("catalog/index-source/execFileSync", e);
    return false;
  }
}

/** Pulls latest changes with fast-forward only. Warns and continues on failure. */
function pullLatest(cachePath: string, sourceUrl: string, cacheKey: string): void {
  try {
    sourceGitExec(cachePath, ["pull", "--ff-only", "--quiet"], {
      env: cacheGitEnv(),
      cwd: cachePath,
      timeout: 30_000,
      network: true,
    });
    sessionFetched.add(cacheKey);
  } catch (err) {
    assertSourceCheckoutLease(cachePath);
    // A failed fast-forward usually means upstream rewrote history. The cache
    // is disposable: realign it instead of deploying stale skills.
    const realigned = realignDivergedCache(cachePath);
    if (realigned.status === "realigned") {
      const kept = realigned.salvageBranch
        ? ` Kept ${realigned.kept} local commit(s) on ${realigned.salvageBranch}.`
        : "";
      console.warn(`  ⚠ Realigned diverged cache for ${sourceUrl} to ${realigned.upstream}.${kept}`);
    } else if (realigned.status === "dirty") {
      console.warn(
        `  ⚠ Could not refresh ${sourceUrl} — using cached data. ${cachePath} has uncommitted changes (${realigned.files.join(", ")}); commit or remove them to refresh.`,
      );
    } else {
      const message = err instanceof Error ? err.message.split("\n")[0] : String(err);
      console.warn(`  ⚠ Could not refresh ${sourceUrl} — using cached data. (${message})`);
    }
    sessionFetched.add(cacheKey);
  }
}

/** Clones a new repository and optionally checks out a specific SHA. */
function cloneNew(source: Source, cachePath: string, targetSha: string | undefined, cacheKey: string): string {
  const gitUrl = toGitUrl(source);
  sourceGitExec(cachePath, ["clone", "--depth", "1", "--quiet", "--end-of-options", gitUrl, cachePath], {
    env: cacheGitEnv(),
    timeout: 60_000,
    network: true,
  });

  // If a specific SHA is requested, unshallow and checkout
  if (targetSha) {
    try {
      sourceGitSync(cachePath, ["fetch", "--unshallow", "--quiet"], {
        env: cacheGitEnv(),
        cwd: cachePath,
        stdio: "pipe",
        timeout: 60_000,
      });
      sourceGitSync(cachePath, ["checkout", targetSha, "--quiet"], {
        env: cacheGitEnv(),
        cwd: cachePath,
        stdio: "pipe",
        timeout: 10_000,
      });
    } catch (e) {
      logSkipped("catalog/index-source/execFileSync", e);
      // Use HEAD if SHA checkout fails
    }
  }

  sessionFetched.add(cacheKey);
  return cachePath;
}

/**
 * Refuse a cache that another source cloned. Two URLs can share one folder
 * name (`acme/skills.v2` and `acme/skills_v2`), and a pull there would serve
 * the other repo's skills. The failure is kept for this process.
 */
function assertSourceCacheOrigin(source: Source, cachePath: string): void {
  if (cacheOriginMatches(cachePath, toGitUrl(source))) return;
  const url = redactUrlCredentials(source.url);
  const hint = `${cachePath} is not a checkout of ${url}. Another source may share this cache folder: remove one of the two sources, or delete ${cachePath} to clone ${url} again.`;
  sessionFailed.set(source.url, hint);
  throw new Error(`refusing cached checkout for ${url}: ${hint}`);
}

function cloneOrPull(source: Source, options?: { sha?: string }): string | undefined {
  return withSourceCheckoutLeaseSync({ path: getSourceCacheDir(source), source: source.url }, () =>
    cloneOrPullLeased(source, options),
  );
}

function cloneOrPullLeased(source: Source, options?: { sha?: string }): string | undefined {
  const cachePath = getSourceCacheDir(source);
  // Only a hex commit id may reach `git checkout`; anything else falls back to HEAD.
  const targetSha = options?.sha && /^[0-9a-f]{4,40}$/i.test(options.sha) ? options.sha : undefined;
  const cacheKey = `${source.url}:${targetSha ?? "HEAD"}`;

  if (existsSync(join(cachePath, ".git"))) {
    // Already fetched in this process — skip network round-trip and log
    if (sessionFetched.has(cacheKey)) {
      if (targetSha) {
        checkoutSha(cachePath, targetSha);
      }
      return cachePath;
    }

    assertSourceCacheOrigin(source, cachePath);

    // Actual fetch — log once, before the network round-trip
    console.log(chalk.dim(`  Fetching ${redactUrlCredentials(source.url)}...`));

    // If a specific SHA is requested, fetch and checkout that commit
    if (targetSha && fetchAndCheckoutSha(cachePath, targetSha)) {
      return cachePath;
    }

    pullLatest(cachePath, source.url, cacheKey);
    return cachePath;
  }

  // Fresh clone — log once, before the network round-trip
  console.log(chalk.dim(`  Fetching ${redactUrlCredentials(source.url)}...`));
  mkdirSync(CACHE_DIR, { recursive: true });

  try {
    return cloneNew(source, cachePath, targetSha, cacheKey);
  } catch (error) {
    const stderr = errorMessage(error);
    const hint = classifyGitError(stderr, source.url);
    sessionFailed.set(source.url, hint);
    throw new Error(`git clone failed for ${redactUrlCredentials(source.url)}: ${stderr.split("\n")[0]}. ${hint}`);
  }
}

/** Clone/pull the source repo and return the local cache path, or undefined on failure. */
export function getSourceCachePath(source: Source, options?: { sha?: string }): string | undefined {
  if (source.type === "local") {
    const localPath = resolveLocalPath(source.url);
    return existsSync(localPath) ? localPath : undefined;
  }
  if (!checkGitAvailable()) return undefined;
  if (sessionFailed.has(source.url)) {
    return undefined;
  }
  try {
    return cloneOrPull(source, options);
  } catch (e) {
    if (e instanceof SourceCheckoutLeaseRefusal) throw e;
    logSkipped("catalog/index-source/cloneOrPull", e);
    return undefined;
  }
}

/**
 * Index every item in a source. Throws when the source cannot be read (a
 * missing local folder, or a git probe that fails or times out), so a caller
 * never saves an empty index over the last good one.
 */
export function indexSource(source: Source, options?: { sha?: string }): SourceItem[] {
  if (source.type === "local") {
    const localPath = resolveLocalPath(source.url);
    if (!existsSync(localPath)) throw new Error(`local source folder not found: ${localPath}`);
    applySourceManifest(source, localPath);
    return scanDirectoryForAllTypes(localPath);
  }

  if (!checkGitAvailable()) throw new Error("git is not available (`git --version` failed or timed out)");
  const cachePath = cloneOrPull(source, options);
  if (cachePath) {
    applySourceManifest(source, cachePath);
  }
  return cachePath ? scanDirectoryForAllTypes(cachePath) : [];
}

/** Index a source from a cache dir that is already cloned or pulled (no second fetch). */
export function indexCachedSource(source: Source, cachePath: string): SourceItem[] {
  applySourceManifest(source, cachePath);
  return scanDirectoryForAllTypes(cachePath);
}

export function formatItemCounts(items: SourceItem[]): string {
  const counts: Record<string, number> = {};
  for (const item of items) {
    counts[item.type] = (counts[item.type] ?? 0) + 1;
  }
  const parts: string[] = [];
  if (counts.skill) parts.push(`${counts.skill} skill${counts.skill > 1 ? "s" : ""}`);
  if (counts.mcp) parts.push(`${counts.mcp} MCP server${counts.mcp > 1 ? "s" : ""}`);
  if (counts.rule) parts.push(`${counts.rule} rule${counts.rule > 1 ? "s" : ""}`);
  if (counts.command) parts.push(`${counts.command} command${counts.command > 1 ? "s" : ""}`);
  return parts.join(", ");
}

/** Most cached sources `prefetchCachedSources` pulls at once. */
const PREFETCH_CONCURRENCY = 8;

function sourceGitNetworkAsync(
  cachePath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  source?: string,
): Promise<boolean> {
  return withSourceCheckoutLeases(
    [{ path: cachePath, source }],
    () =>
      new Promise((resolvePull, rejectPull) => {
        assertSourceCheckoutLease(cachePath);
        execFile("git", args, { cwd: cachePath, env, timeout: getGitTimeout(30_000) }, (error) => {
          try {
            if (error) noteSourceGitFailure(cachePath, error);
            resolvePull(!error);
          } catch (failure) {
            rejectPull(failure);
          }
        });
      }),
  );
}

function pullAsync(cachePath: string, env: NodeJS.ProcessEnv, source?: string): Promise<boolean> {
  return sourceGitNetworkAsync(cachePath, ["pull", "--ff-only", "--quiet"], env, source);
}

async function settleSourceWorkers(workers: Promise<void>[]): Promise<void> {
  const settled = await Promise.allSettled(workers);
  const failed = settled.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}

/**
 * Pull every already-cloned remote source in parallel, up to
 * PREFETCH_CONCURRENCY at once, so `indexAllSources` does not wait on one
 * network round trip per source in turn. A source that pulls cleanly is
 * marked fetched for this process. A failed pull is left for the normal
 * synchronous path, which retries and realigns or warns as before. Fresh
 * clones stay on that path too.
 */
async function prefetchCachedSources(sources: Source[]): Promise<void> {
  if (!checkGitAvailable()) return;
  const seenDirs = new Set<string>();
  const pending = sources.filter((source) => {
    if (source.type === "local" || sessionFailed.has(source.url)) return false;
    if (sessionFetched.has(`${source.url}:HEAD`)) return false;
    const dir = getSourceCacheDir(source);
    if (seenDirs.has(dir) || !existsSync(join(dir, ".git"))) return false;
    // A cache another source cloned is left for the one-at-a-time path, which refuses it.
    if (!cacheOriginMatches(dir, toGitUrl(source))) return false;
    seenDirs.add(dir);
    return true;
  });
  if (pending.length === 0) return;
  console.log(chalk.dim(`  Fetching ${pending.length} cached source(s)...`));
  // Never prompt: parallel prompts would interleave on the terminal. A source
  // that needs a password fails here and prompts on the one-at-a-time path.
  const env = cacheGitEnv({ unattended: true });
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < pending.length) {
      const source = pending[next++] as Source;
      if (await pullAsync(getSourceCacheDir(source), env, source.url)) sessionFetched.add(`${source.url}:HEAD`);
    }
  };
  await settleSourceWorkers(Array.from({ length: Math.min(PREFETCH_CONCURRENCY, pending.length) }, worker));
}

export interface SourcePullOutcome {
  source: string;
  path?: string;
  status: "refreshed" | "unchanged" | "skipped" | "failed";
  reason: string;
  sha?: string;
  checkoutId?: string;
}

type PullGit = (path: string, ...args: string[]) => string;

interface RewriteCandidate {
  path: string;
  branch: string;
  upstream: string;
  previousUpstream: string;
  before: string;
}

async function findRewrittenTip(
  candidate: RewriteCandidate,
  source: Source,
  env: NodeJS.ProcessEnv,
  git: PullGit,
): Promise<string | undefined> {
  const { path, branch, upstream, previousUpstream, before } = candidate;
  const tip = git(path, "rev-parse", upstream);
  if (tip === before) return;
  if (before !== previousUpstream) {
    const history = git(path, "reflog", "show", "--format=%H", upstream);
    if (!history) return;
    const tips = history.split("\n");
    // A fresh clone can create the tracking ref before its first reflog entry.
    if (!tips.includes(before) && git(path, "rev-parse", `${upstream}@{${tips.length}}`) !== before) return;
  }
  try {
    git(path, "merge-base", before, tip);
    return;
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error;
  }
  // The tracking ref may have moved during an earlier attempt. Confirm its
  // exact configured branch before using the cached ref to move the checkout.
  const name = branch.slice("refs/heads/".length);
  const remote = git(path, "config", "--get-all", `branch.${name}.remote`);
  const mergeRef = git(path, "config", "--get-all", `branch.${name}.merge`);
  if (remote !== "origin" || !mergeRef.startsWith("refs/heads/") || mergeRef.includes("\n")) return;
  const fetched = await sourceGitNetworkAsync(
    path,
    ["fetch", "--no-tags", "--quiet", "origin", mergeRef],
    env,
    source.url,
  );
  return fetched && git(path, "rev-parse", "FETCH_HEAD") === tip ? tip : undefined;
}

function recordCleanCheckoutReceipt(outcome: SourcePullOutcome, path: string, git: PullGit): boolean {
  delete outcome.sha;
  if (git(path, "status", "--porcelain", "--untracked-files=normal")) {
    outcome.status = "skipped";
    outcome.reason =
      "Checkout has local changes after Git completed; preserve or commit them before retrying sync --pull. Revision is unverified.";
    return false;
  }
  outcome.sha = git(path, "rev-parse", "HEAD");
  return true;
}

async function refreshExistingSource(
  source: Source,
  outcome: SourcePullOutcome,
  env: NodeJS.ProcessEnv,
  git: PullGit,
): Promise<void> {
  const path = getSourceCacheDir(source);
  assertOwnRepo(path, env);
  assertCacheOrigin(path, toGitUrl(source), env);
  outcome.path = path;
  if (git(path, "status", "--porcelain", "--untracked-files=normal")) {
    outcome.status = "skipped";
    outcome.reason =
      "Checkout has local changes; preserve or commit them before retrying sync --pull. Revision is unverified.";
    return;
  }
  outcome.sha = git(path, "rev-parse", "HEAD");
  let branch: string;
  try {
    branch = git(path, "symbolic-ref", "--quiet", "HEAD");
  } catch {
    outcome.status = "skipped";
    outcome.reason = "Checkout is pinned or detached; choose its intended branch explicitly before refreshing.";
    return;
  }
  const upstream = git(path, "rev-parse", "--symbolic-full-name", "@{upstream}");
  if (!branch.startsWith("refs/heads/") || !upstream.startsWith("refs/remotes/origin/")) return;
  const before = outcome.sha;
  const previousUpstream = git(path, "rev-parse", upstream);
  if (!(await pullAsync(path, env, source.url)))
    return refreshRewrittenCache(source, outcome, { path, branch, upstream, previousUpstream, before }, env, git);
  if (!recordCleanCheckoutReceipt(outcome, path, git)) return;
  outcome.status = before === outcome.sha ? "unchanged" : "refreshed";
  outcome.reason = "Verified source checkout HEAD after fast-forward refresh.";
}

async function refreshRewrittenCache(
  source: Source,
  outcome: SourcePullOutcome,
  candidate: RewriteCandidate,
  env: NodeJS.ProcessEnv,
  git: PullGit,
): Promise<void> {
  const { path, branch, upstream, before } = candidate;
  const target = await findRewrittenTip(candidate, source, env, git);
  assertOwnRepo(path, env);
  assertCacheOrigin(path, toGitUrl(source), env);
  if (
    !target ||
    git(path, "symbolic-ref", "--quiet", "HEAD") !== branch ||
    git(path, "rev-parse", "--symbolic-full-name", "@{upstream}") !== upstream ||
    git(path, "rev-parse", upstream) !== target ||
    git(path, "rev-parse", "HEAD") !== before ||
    git(path, "status", "--porcelain", "--untracked-files=normal")
  ) {
    throw new Error("Explicit source pull failed.");
  }
  checkoutRewrittenCache(path, branch.slice("refs/heads/".length), before, target, env);
  if (!recordCleanCheckoutReceipt(outcome, path, git)) return;
  if (outcome.sha !== target) throw new Error("Cache rewrite produced an unexpected revision.");
  outcome.status = "refreshed";
  outcome.reason = "history rewritten upstream; cache realigned";
}

function recoverCheckoutReceipt(outcome: SourcePullOutcome, git: PullGit): void {
  delete outcome.sha;
  if (!outcome.path) return;
  try {
    if (!git(outcome.path, "status", "--porcelain", "--untracked-files=normal"))
      outcome.sha = git(outcome.path, "rev-parse", "HEAD");
  } catch {
    // A failed metadata read cannot supply a revision receipt.
  }
}

function cloneSourceForPull(source: Source, path: string, env: NodeJS.ProcessEnv): Promise<void> {
  assertSourceCheckoutLease(path);
  return new Promise((resolveClone, rejectClone) => {
    execFile(
      "git",
      ["clone", "--depth", "1", "--quiet", "--end-of-options", toGitUrl(source), path],
      { env, timeout: getGitTimeout(60_000) },
      (error) => {
        try {
          if (error) noteSourceGitFailure(path, error);
        } catch (failure) {
          rejectClone(failure);
          return;
        }
        if (error) rejectClone(error);
        else resolveClone();
      },
    );
  });
}

/** Explicit pull owns this result; ordinary source reads keep their process memo. */
async function refreshSourceForPull(source: Source): Promise<SourcePullOutcome> {
  const outcome: SourcePullOutcome = {
    source: source.url,
    status: "failed",
    reason: "Git refresh unavailable; check source access and branch tracking.",
  };
  const env = cacheGitEnv({ unattended: true });
  const git = (path: string, ...args: string[]) =>
    sourceGitSync(path, args, { cwd: path, env, stdio: "pipe", encoding: "utf-8", timeout: 30_000 }).trim();
  if (source.type === "local") {
    const path = resolveLocalPath(source.url);
    outcome.path = existsSync(path) ? path : undefined;
    outcome.status = "skipped";
    outcome.reason = "Local checkout is owner-managed; fast-forward its branch explicitly, then run sync --pull.";
    return outcome;
  }
  const path = getSourceCacheDir(source);
  sessionFailed.delete(source.url);
  try {
    if (!existsSync(join(path, ".git"))) {
      mkdirSync(CACHE_DIR, { recursive: true });
      await cloneSourceForPull(source, path, env);
      assertOwnRepo(path, env);
      assertCacheOrigin(path, toGitUrl(source), env);
      outcome.path = path;
      if (!recordCleanCheckoutReceipt(outcome, path, git)) return outcome;
      outcome.status = "refreshed";
      outcome.reason = "Cloned source checkout.";
      return outcome;
    }
    await refreshExistingSource(source, outcome, env, git);
  } catch {
    if (!sourceCheckoutTerminationUnknown(path)) recoverCheckoutReceipt(outcome, git);
    outcome.reason = "Source refresh failed. Check the checkout and origin before retrying sync --pull.";
  } finally {
    // Later skill copies must read this decision's bytes, never retry with realignment.
    sessionFetched.add(`${source.url}:HEAD`);
    if (!outcome.path) sessionFailed.set(source.url, "Source checkout identity or refresh unavailable.");
  }
  return outcome;
}

function explicitCheckoutKey(source: Source): string {
  const path = source.type === "local" ? resolveLocalPath(source.url) : getSourceCacheDir(source);
  return sourceCheckoutKey(path);
}

function refreshCheckoutGroup(sources: Source[], group: number[], outcomes: SourcePullOutcome[]): Promise<void> {
  const members = group.map((index) => sources[index] as Source);
  const targets = members
    .filter((source) => source.type !== "local")
    .map((source) => ({ path: getSourceCacheDir(source), source: source.url }));
  return withSourceCheckoutLeases(
    targets,
    async () => {
      const identities = new Map<string, SourcePullOutcome>();
      const checkout = targets[0]?.path;
      for (const source of members) {
        if (checkout && sourceCheckoutSkip(checkout)) break;
        const identity = `${source.type}:${source.url}`;
        if (!identities.has(identity)) identities.set(identity, await refreshSourceForPull(source));
      }
      // Aliases share the lease. A timeout invalidates all receipts for the checkout.
      const skipped = checkout && sourceCheckoutSkip(checkout);
      const refreshed = [...identities.values()].some(({ status }) => status === "refreshed" || status === "unchanged");
      group.forEach((index) => {
        const source = sources[index] as Source;
        const outcome = skipped
          ? {
              source: source.url,
              status: "skipped" as const,
              reason: `${skipped.reason}.`,
              checkoutId: skipped.checkoutId,
            }
          : identities.get(`${source.type}:${source.url}`);
        if (!outcome) throw new Error("Source checkout group did not report an outcome.");
        outcomes[index] = { ...outcome };
        applyPullOutcome(source, outcome);
        if (source.type === "local" && refreshed && !skipped) delete source.skippedCheckoutId;
      });
    },
    { skipUnavailable: true },
  );
}

function applyPullOutcome(source: Source, outcome: SourcePullOutcome): void {
  if (outcome.path) {
    source.availableItems = indexCachedSource(source, outcome.path);
    if (outcome.status === "refreshed" || outcome.status === "unchanged") {
      source.indexedAt = new Date().toISOString();
      delete source.skippedCheckoutId;
    }
  }
  if (outcome.checkoutId) {
    source.skippedCheckoutId = outcome.checkoutId;
    sessionFailed.set(source.url, "Source checkout lease needs verification.");
  } else if (outcome.sha) source.commitSha = outcome.sha;
  else delete source.commitSha;
  console.log(`  ${redactUrlCredentials(source.url)} — ${outcome.status}: ${outcome.reason}`);
}

async function indexSourcesForPull(sources: Source[]): Promise<SourcePullOutcome[]> {
  const groups = new Map<string, number[]>();
  for (const [index, source] of sources.entries()) {
    const key = explicitCheckoutKey(source);
    const group = groups.get(key) ?? [];
    group.push(index);
    groups.set(key, group);
  }
  const pending = [...groups.values()];
  const outcomes: SourcePullOutcome[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < pending.length) {
      const group = pending[next++] as number[];
      await refreshCheckoutGroup(sources, group, outcomes);
    }
  };
  await settleSourceWorkers(Array.from({ length: Math.min(PREFETCH_CONCURRENCY, pending.length) }, worker));
  return outcomes;
}

export function indexAllSources(sources: Source[], options: { explicitPull: true }): Promise<SourcePullOutcome[]>;
export function indexAllSources(sources: Source[]): Promise<void>;
export async function indexAllSources(sources: Source[], options?: { explicitPull?: boolean }): Promise<unknown> {
  if (options?.explicitPull) return indexSourcesForPull(sources);
  await prefetchCachedSources(sources);
  for (const source of sources) {
    console.log(chalk.dim(`  Indexing ${redactUrlCredentials(source.url)}...`));
    const items = indexSource(source);
    source.availableItems = items;
    source.indexedAt = new Date().toISOString();

    if (items.length > 0) {
      console.log(`  ${ICON_SUCCESS} ${redactUrlCredentials(source.url)} — ${formatItemCounts(items)}`);
    } else {
      console.log(`  ${chalk.dim("○")} ${redactUrlCredentials(source.url)} — no items found`);
    }
  }
  return;
}

export { findSkillDirInCache, parseFrontmatter, scanDirectoryForSkills };
