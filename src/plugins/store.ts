import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { redactUrlCredentials } from "../core/redact-url.js";
import { type LockFile, type PluginLockEntry, readLock, withLockFile, writeLock } from "../lock.js";
import { cacheGitEnv } from "../mcp/git-ref.js";
import { assertCapabilities, checkCapabilities } from "./capabilities.js";
import { enabledRuleNames, unknownRuleWarnings } from "./enabled-rules.js";
import { capabilitiesHash, MANIFEST_FILE, type PluginManifest, parseManifest, readManifest } from "./manifest.js";
import { assertMcpServers } from "./mcp-launcher.js";
import { assertTagName, normalizeKey, signersFor, tagObject, trustSigner, verifySignedTag } from "./signers.js";

/** Root of installed plugin checkouts: `~/.local/share/agentbrew/plugins/<name>`. */
export function pluginsRoot(): string {
  return join(homedir(), ".local", "share", "agentbrew", "plugins");
}

export function pluginDir(name: string): string {
  return join(pluginsRoot(), name);
}

/**
 * Split `<url>@<ref>`. The ref is the text after the last `@` that comes
 * after the last `/` or `:`, so `git@host:org/repo` alone has no ref.
 */
export function parsePluginSpec(spec: string): { url: string; ref: string } {
  const at = spec.lastIndexOf("@");
  const pathEnd = Math.max(spec.lastIndexOf("/"), spec.lastIndexOf(":"));
  if (at <= 0 || at < pathEnd || at === spec.length - 1) {
    throw new Error(`Plugin spec needs a pinned ref: <url>@<ref> (got "${redactUrlCredentials(spec)}")`);
  }
  return { url: spec.slice(0, at), ref: spec.slice(at + 1) };
}

// Plugin checkouts run git with repo-pointing variables (GIT_DIR,
// GIT_WORK_TREE, ...) dropped, so a command started from a git hook acts on
// the checkout, never on the hook's repository.
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: cacheGitEnv(),
    encoding: "utf-8",
    stdio: "pipe",
    timeout: 120_000,
  }).trim();
}

export interface PinnedPluginFile {
  path: string;
  mode: number;
  body: Buffer;
}

function readPinnedBlob(cwd: string, oid: string): Buffer {
  const body = execFileSync("git", ["--no-replace-objects", "cat-file", "blob", oid], {
    cwd,
    env: cacheGitEnv(),
    stdio: "pipe",
    timeout: 10_000,
  });
  const digest = createHash(oid.length === 40 ? "sha1" : "sha256")
    .update(`blob ${body.length}\0`)
    .update(body)
    .digest("hex");
  if (digest !== oid) throw new Error("The signed plugin blob identity changed.");
  return body;
}

/** Read regular files from the pinned tree, without consulting the working copy. */
export function readPinnedPluginFiles(entry: PluginLockEntry, path: string): PinnedPluginFile[] {
  const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
  const cwd = pluginDir(entry.name);
  if (
    !objectId.test(entry.commit) ||
    !objectId.test(entry.tree) ||
    git(cwd, "--no-replace-objects", "rev-parse", "--verify", `${entry.commit}^{tree}`) !== entry.tree
  ) {
    throw new Error("The signed plugin tree identity changed.");
  }
  const rows = git(
    cwd,
    "--no-replace-objects",
    "--literal-pathspecs",
    "ls-tree",
    "-r",
    "-z",
    "--full-tree",
    entry.commit,
    "--",
    path,
  )
    .split("\0")
    .filter(Boolean);
  return rows.map((row) => {
    const match = /^(100644|100755) blob ([0-9a-f]+)\t(.+)$/u.exec(row);
    const [, mode, oid, file] = match ?? [];
    if (
      !mode ||
      !oid ||
      !objectId.test(oid) ||
      !file ||
      Array.from(file).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
      file.includes("\ufffd") ||
      (file !== path && !file.startsWith(`${path}/`))
    ) {
      throw new Error("The signed plugin output contains an unsupported tree entry.");
    }
    return { path: file, mode: mode === "100755" ? 0o755 : 0o644, body: readPinnedBlob(cwd, oid) };
  });
}

export interface AddPluginOptions {
  /** The user approved the capabilities (and new signer) shown. Without it, add refuses. */
  yes: boolean;
  /** SSH public key to trust for this plugin name, approved with the capabilities. */
  signer?: string;
}

/** Describe the capabilities the user is asked to approve. */
export function describeCapabilities(manifest: PluginManifest): string {
  const caps = manifest.capabilities ?? {};
  const lines = Object.entries(caps).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`);
  return lines.length ? lines.join("\n") : "  (none declared)";
}

export interface Staged {
  dir: string;
  manifest: PluginManifest;
  entry: PluginLockEntry;
}

/**
 * Delete staging dirs left by an agentbrew run that died, for example one
 * killed at the approval prompt. A dir is stale only when no process has the
 * pid in its name; live runs, this one included, keep theirs.
 */
function removeStaleStaging(): void {
  for (const name of readdirSync(pluginsRoot())) {
    const pid = Number(name.match(/^\.staging-(\d+)-\d+$/)?.[1]);
    if (!pid || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") continue;
      // Best effort: a dir this user cannot delete must not block installs.
      try {
        rmSync(join(pluginsRoot(), name), { recursive: true, force: true });
      } catch {}
    }
  }
}

/**
 * Fetch exactly `refs/tags/<ref>` from `url` to a staging dir, verify that
 * tag object's signature, then check out its commit by ID and validate the
 * manifest. A branch with the tag's name never wins, and a name that git
 * could read as an object ID is refused. Nothing is checked out before the
 * signature passes. Runs no plugin code.
 */
export function stage(url: string, ref: string, extraSigner?: string): Staged {
  assertTagName(ref);
  mkdirSync(pluginsRoot(), { recursive: true });
  removeStaleStaging();
  const dir = join(pluginsRoot(), `.staging-${process.pid}-${Date.now()}`);
  try {
    const tagRef = `refs/tags/${ref}`;
    // ls-remote matches name tails, so keep only the exact ref. Its object ID
    // length tells the staging repo's format (SHA-1 or SHA-256).
    const listed = git(pluginsRoot(), "ls-remote", "--end-of-options", url, tagRef)
      .split("\n")
      .map((line) => line.split("\t"))
      .find(([, name]) => name === tagRef)?.[0];
    if (!listed) throw new Error(`"${ref}" is not a tag in ${redactUrlCredentials(url)}.`);
    // GIT_DEFAULT_HASH, not --object-format, so git before 2.29 still inits SHA-1.
    execFileSync("git", ["init", "--quiet", dir], {
      cwd: pluginsRoot(),
      stdio: "pipe",
      timeout: 120_000,
      env: { ...cacheGitEnv(), GIT_DEFAULT_HASH: listed.length === 64 ? "sha256" : "sha1" },
    });
    // Run from pluginsRoot, like ls-remote, so a relative source resolves the same way.
    const gitDir = join(dir, ".git");
    git(
      pluginsRoot(),
      "--git-dir",
      gitDir,
      "fetch",
      "--quiet",
      "--no-tags",
      "--depth",
      "1",
      "--end-of-options",
      url,
      `${tagRef}:${tagRef}`,
    );
    const tag = tagObject(dir, ref);
    if (tag !== listed)
      throw new Error(`Tag "${ref}" changed on ${redactUrlCredentials(url)} while it was fetched. Try again.`);
    const commit = git(dir, "rev-parse", "--verify", `${tag}^{commit}`);
    let text: string;
    try {
      text = git(dir, "cat-file", "blob", `${commit}:${MANIFEST_FILE}`);
    } catch {
      throw new Error(`Cannot read plugin manifest ${MANIFEST_FILE} at "${ref}".`);
    }
    const manifest = parseManifest(text);
    const keys = [...signersFor(manifest.name)];
    if (extraSigner && !keys.includes(extraSigner)) keys.push(extraSigner);
    const signer = verifySignedTag(dir, ref, tag, manifest.name, keys);
    git(dir, "-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", commit);
    if (git(dir, "rev-parse", "HEAD") !== commit) {
      throw new Error(`The checkout of "${ref}" is not the commit of its signed tag.`);
    }
    if (JSON.stringify(readManifest(dir)) !== JSON.stringify(manifest)) {
      throw new Error(`The checkout of "${ref}" does not match its signed manifest.`);
    }
    assertCapabilities(dir, manifest);
    assertMcpServers(dir, manifest);
    const entry: PluginLockEntry = {
      name: manifest.name,
      version: manifest.version,
      source: url,
      ref,
      commit,
      tree: git(dir, "rev-parse", `${commit}^{tree}`),
      capabilitiesHash: capabilitiesHash(manifest.capabilities),
      signer,
      artifacts: [],
      lockedAt: new Date().toISOString(),
    };
    return { dir, manifest, entry };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

function assertNotInstalled(name: string, plugins: PluginLockEntry[]): void {
  if (existsSync(pluginDir(name)) || plugins.some((p) => p.name === name)) {
    throw new Error(`Plugin "${name}" is already installed. Remove it first.`);
  }
}

/** A staged and verified plugin that waits for approval. */
export interface AddPlan {
  staged: Staged;
  /** The `--signer` key, normalized; trusted on install when it signed the tag. */
  newSigner?: string;
  /** Delete the staged checkout without installing. */
  discard(): void;
}

/**
 * Stage and verify `<url>@<signed-tag>` once, then show the capabilities and
 * the signer for approval. Nothing is installed: {@link applyAdd} installs
 * this exact staged checkout, so a tag that moves while the user reads the
 * prompt cannot change what gets installed.
 */
export function planAdd(spec: string, options: { signer?: string }): AddPlan {
  const { url, ref } = parsePluginSpec(spec);
  const newSigner = options.signer ? normalizeKey(options.signer) : undefined;
  const staged = stage(url, ref, newSigner);
  const discard = () => rmSync(staged.dir, { recursive: true, force: true });
  try {
    const { manifest, entry } = staged;
    assertNotInstalled(manifest.name, listPlugins());
    console.log(
      chalk.bold(`Plugin ${manifest.name} ${manifest.version} (${redactUrlCredentials(url)}@${ref}) asks for:`),
    );
    console.log(describeCapabilities(manifest));
    const turnedOn = enabledRuleNames(manifest);
    if (turnedOn.length > 0) console.log(`  turns on these rules: ${turnedOn.join(", ")}`);
    for (const warning of unknownRuleWarnings(manifest)) console.warn(chalk.yellow(`  ⚠ ${warning}`));
    console.log(
      `  signed by: ${entry.signer}${signersFor(manifest.name).includes(entry.signer) ? "" : " (new signer)"}`,
    );
    return { staged, newSigner, discard };
  } catch (e) {
    discard();
    throw e;
  }
}

/**
 * Install a plan the user approved: move its staged checkout into place and
 * lock commit, tree hash, capabilities hash, and signer. Without approval it
 * installs nothing. The staged checkout is deleted either way.
 */
export function applyAdd(plan: AddPlan, options: { yes: boolean }): PluginLockEntry {
  try {
    if (!options.yes) throw new Error("Plugin capabilities need approval: re-run with --yes to approve them.");
    return withPluginLock((lock) => {
      const { manifest, entry } = plan.staged;
      assertNotInstalled(manifest.name, lock.plugins ?? []);
      // Read the signers again: one may have been revoked while the user answered.
      const approvedNew = plan.newSigner !== undefined && entry.signer === plan.newSigner;
      if (!approvedNew && !signersFor(manifest.name).includes(entry.signer)) {
        throw new Error(`The signer of "${manifest.name}" is no longer trusted. Nothing was installed.`);
      }
      if (approvedNew) trustSigner(manifest.name, entry.signer);
      lock.plugins = [...(lock.plugins ?? []), entry];
      swapPluginDir(manifest.name, plan.staged.dir, () => writeLock(lock));
      return entry;
    });
  } finally {
    plan.discard();
  }
}

/** Install `<url>@<signed-tag>` in one step: {@link planAdd}, then {@link applyAdd}. */
export function addPlugin(spec: string, options: AddPluginOptions): PluginLockEntry {
  return applyAdd(planAdd(spec, options), options);
}

interface PendingSwap {
  name: string;
  folder: string;
  installing: boolean;
}

function pendingSwaps(): PendingSwap[] {
  const root = pluginsRoot();
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((dir) => {
    const match = /^\.(replaced|installing)-([a-z0-9][a-z0-9-]{0,63})-\d+-\d+$/.exec(dir.name);
    if (!dir.isDirectory() || !match?.[2]) return [];
    return [{ name: match[2], folder: dir.name, installing: match[1] === "installing" }];
  });
}

function matchesPin(dir: string, pin: PluginLockEntry): boolean {
  // Never follow a link or let git fall back to a parent repository.
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
  if (!lstatSync(join(dir, ".git"), { throwIfNoEntry: false })?.isDirectory()) return false;
  try {
    return git(dir, "--no-replace-objects", "rev-parse", "HEAD", "HEAD^{tree}") === `${pin.commit}\n${pin.tree}`;
  } catch {
    return false;
  }
}

/** Inspect only. Status and drift checks must leave both checkouts in place. */
function recoveryAdvice(pin: PluginLockEntry, swaps: PendingSwap[]): string {
  const [swap] = swaps;
  if (swaps.length === 1 && swap && !swap.installing && matchesPin(join(pluginsRoot(), swap.folder), pin)) {
    return "Run agentbrew plugin list to restore the locked checkout.";
  }
  return "Run agentbrew plugin list for recovery steps. Keep all copies until you identify the locked checkout.";
}

export function pluginRecoveryWarnings(plugins: PluginLockEntry[]): string[] {
  const swaps = pendingSwaps();
  const warnings: string[] = [];
  for (const name of new Set(swaps.map((swap) => swap.name))) {
    const pin = plugins.find((entry) => entry.name === name);
    const pending = swaps.filter((swap) => swap.name === name);
    if (!pin && !pending.some((swap) => swap.installing)) continue;
    if (pin && !matchesPin(pluginDir(name), pin)) {
      warnings.push(`Plugin ${name}: ${recoveryAdvice(pin, pending)}`);
    } else if (pending.length > 1) {
      warnings.push(
        `Plugin ${name}: agentbrew plugin list leaves the old backups in place. Inspect them before cleanup.`,
      );
    } else {
      warnings.push(
        `Plugin ${name}: run agentbrew plugin list to finish the interrupted swap and preserve displaced files.`,
      );
    }
  }
  return warnings;
}

class PluginRecoveryError extends Error {}

function recoverSwap({ name, folder, installing }: PendingSwap, pin: PluginLockEntry | undefined): void {
  const live = pluginDir(name);
  const aside = join(pluginsRoot(), folder);
  const kept = join(pluginsRoot(), folder.replace(/^\.\w+-/, ".recovered-"));
  const uncertain = new PluginRecoveryError(
    `Check ${live} and ${aside}. Restore the checkout recorded in agentbrew.lock for "${name}" and move the other folders aside before retrying.`,
  );
  function keep(dir: string) {
    if (lstatSync(kept, { throwIfNoEntry: false })) throw uncertain;
    renameSync(dir, kept);
  }

  // The empty marker means there was no checkout to put back.
  if (installing) {
    if (readdirSync(aside).length) throw uncertain;
    if (existsSync(live) && !(pin && matchesPin(live, pin))) keep(live);
    rmdirSync(aside);
    return;
  }

  // An orphaned backup without a pin is for the user to inspect.
  if (!pin) return;
  if (matchesPin(live, pin)) {
    keep(aside);
    return;
  }
  if (!matchesPin(aside, pin)) throw uncertain;
  // If killed after moving live, the backup still identifies the pending swap.
  if (existsSync(live)) keep(live);
  renameSync(aside, live);
}

/** Recheck the folders and pin under the writer lock, even after a long fetch or approval. */
export function withPluginLock<T>(run: (lock: LockFile) => T): T {
  return withLockFile(() => {
    const lock = readLock();
    const swaps = pendingSwaps();
    for (const swap of swaps) {
      const pin = lock.plugins?.find((entry) => entry.name === swap.name);
      if (swaps.some((other) => other.name === swap.name && other.folder !== swap.folder)) {
        if (pin && matchesPin(pluginDir(swap.name), pin)) continue;
        throw new PluginRecoveryError(
          `Multiple backups for "${swap.name}". Restore the locked checkout and move the backups aside in ${pluginsRoot()}.`,
        );
      }
      recoverSwap(swap, pin);
    }
    return run(lock);
  });
}

/**
 * Put a staged checkout where the installed one is, then run `save`. The old
 * folder is only moved aside until both worked, so a failure puts it back.
 */
export function swapPluginDir(name: string, stagedDir: string, save: () => void): void {
  const live = pluginDir(name);
  // A new name each time: a folder left by a killed run may be the only copy.
  const installed = existsSync(live);
  const aside = join(pluginsRoot(), `.${installed ? "replaced" : "installing"}-${name}-${process.pid}-${Date.now()}`);
  if (installed) renameSync(live, aside);
  else mkdirSync(aside);
  try {
    renameSync(stagedDir, live);
    save();
  } catch (e) {
    rmSync(live, { recursive: true, force: true });
    if (installed) renameSync(aside, live);
    else rmdirSync(aside);
    throw e;
  }
  rmSync(aside, { recursive: true, force: true });
}

/** Re-pin the previous lock entry after verifying it again. The current entry becomes the previous one. */
export function rollbackPlugin(name: string): PluginLockEntry {
  const current = listPlugins().find((p) => p.name === name);
  if (!current) throw new Error(`Plugin "${name}" is not installed.`);
  const target = current.previous;
  if (!target) throw new Error(`Plugin "${name}" has no previous lock entry to roll back to.`);
  const staged = stage(target.source, target.ref);
  try {
    if (staged.entry.commit !== target.commit || staged.entry.tree !== target.tree) {
      throw new Error(`Tag ${target.ref} of "${name}" moved since it was locked. Refusing to roll back.`);
    }
    return withPluginLock((lock) => {
      // Read again: another command may have changed the lock during the fetch.
      const now = lock.plugins?.find((p) => p.name === name);
      if (!now || now.commit !== current.commit || now.previous?.commit !== target.commit) {
        throw new Error(`Plugin "${name}" changed while it was fetched. Nothing was changed; run it again.`);
      }
      const entry: PluginLockEntry = { ...staged.entry, previous: { ...now, previous: undefined } };
      lock.plugins = (lock.plugins ?? []).map((p) => (p.name === name ? entry : p));
      swapPluginDir(name, staged.dir, () => writeLock(lock));
      return entry;
    });
  } finally {
    rmSync(staged.dir, { recursive: true, force: true });
  }
}

export function listPlugins(): PluginLockEntry[] {
  if (!pendingSwaps().length) return readLock().plugins ?? [];
  return withPluginLock((lock) => lock.plugins ?? []);
}

/** Live sync reports ambiguous swaps alongside the other lock violations. */
export function recoverPluginsForSync(): void {
  if (!pendingSwaps().length) return;
  try {
    withPluginLock(() => {});
  } catch (error) {
    if (!(error instanceof PluginRecoveryError)) throw error;
  }
}

/** Delete the checkout and every artifact listed in the lock entry. */
export function removePlugin(name: string): void {
  withPluginLock((lock) => {
    const entry = lock.plugins?.find((p) => p.name === name);
    if (!entry) throw new Error(`Plugin "${name}" is not installed.`);
    for (const artifact of entry.artifacts) rmSync(artifact, { recursive: true, force: true });
    rmSync(pluginDir(name), { recursive: true, force: true });
    lock.plugins = (lock.plugins ?? []).filter((p) => p.name !== name);
    if (lock.plugins.length === 0) delete lock.plugins;
    writeLock(lock);
  });
}

/**
 * Why a plugin checkout no longer matches its lock entry, or undefined when
 * it matches. Checks HEAD commit, HEAD tree, and uncommitted changes.
 */
export function pluginDrift(entry: PluginLockEntry): string | undefined {
  const dir = pluginDir(entry.name);
  try {
    const swaps = pendingSwaps().filter((swap) => swap.name === entry.name);
    if (swaps.length && !matchesPin(dir, entry)) return recoveryAdvice(entry, swaps);
    if (!existsSync(dir)) return "missing";
    if (!signersFor(entry.name).includes(entry.signer)) return "signer revoked";
    if (git(dir, "rev-parse", "HEAD") !== entry.commit) return git(dir, "rev-parse", "HEAD");
    if (git(dir, "rev-parse", "HEAD^{tree}") !== entry.tree) return "tree changed";
    if (git(dir, "status", "--porcelain", "--untracked-files=all") !== "") return "modified";
    if (checkCapabilities(dir, readManifest(dir)).length > 0) return "capability not declared";
  } catch {
    return "unreadable";
  }
  return undefined;
}
