// Pattern: Scoped Locking — invocation leases retain uncertain Git work.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fillFreshLock } from "../core/fresh-lock.js";
import { redactUrlCredentials } from "../core/redact-url.js";

export class SourceCheckoutLeaseRefusal extends Error {}

export interface SourceCheckoutTarget {
  path: string;
  source?: string;
}
interface PreparedTarget {
  actual: string;
  key: string;
  label: string;
  lockPath: string;
}
interface HeldCheckout extends PreparedTarget {
  token: string;
  inode: number;
  active: boolean;
  poisoned: boolean;
}
interface CheckoutScope {
  active: boolean;
  allowedPaths: Set<string>;
  held: Map<string, HeldCheckout>;
  busy: Set<string>;
}

export const SOURCE_LEASE_RECOVERY_URL =
  "https://github.com/fyodoriv/agentbrew/blob/main/docs/source-lease-recovery.md";

const LEASE_WAIT_MS = 5_000;
const LEASE_POLL_MS = 20;
// An owner writes its record at once. Only an older lease without one was abandoned.
const UNWRITTEN_LEASE_GRACE_MS = 60_000;
const LEASE_ROOT = join(homedir(), ".cache", "agentbrew", "source-checkout-leases");
/** Invocation-owned permission follows async calls. Expired inherited contexts cannot acquire again. */
const checkoutScopes = new AsyncLocalStorage<CheckoutScope>();

function refusal(reason: string): never {
  throw new SourceCheckoutLeaseRefusal(`Source checkout unavailable: ${reason}. No unlocked fallback is allowed.`);
}

function leaseDetails(target: PreparedTarget): string {
  let pid: number | undefined;
  try {
    pid = readLeaseOwner(target.lockPath).pid;
  } catch {
    // The other invocation can finish, or it may not have published its owner yet.
  }
  const status = pid === undefined ? "owner PID unknown" : `owner PID ${pid} (${ownerLiveness(pid)})`;
  return `checkout ID ${basename(target.lockPath)}; lease ${JSON.stringify(target.lockPath)}; ${status}; checkout ${JSON.stringify(target.actual)}`;
}

const BUSY_CHECKOUT_REASON = "checkout is busy or its previous owner needs verification";

function busyRefusal(target: PreparedTarget): never {
  refusal(`${BUSY_CHECKOUT_REASON}; ${leaseDetails(target)}; see ${SOURCE_LEASE_RECOVERY_URL}`);
}

/** Resolve aliases and conservatively fold lease-key case so fresh names cannot race on case-insensitive volumes. */
function canonicalCheckoutPath(path: string): string {
  let parent = resolve(path);
  const suffix: string[] = [];
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    suffix.unshift(basename(parent));
    const next = dirname(parent);
    if (next === parent) refusal("checkout identity is unknown");
    parent = next;
  }
  return join(realpathSync.native(parent), ...suffix);
}

export function sourceCheckoutKey(path: string): string {
  return canonicalCheckoutPath(path).toLowerCase();
}

function assertPrivateDirectory(path: string): Stats {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    refusal("lease directory ownership or permissions are unknown");
  return stat;
}

function prepareTargets(targets: readonly SourceCheckoutTarget[]): PreparedTarget[] {
  const prepared = new Map<string, PreparedTarget>();
  for (const target of targets) {
    const actual = canonicalCheckoutPath(target.path);
    const key = actual.toLowerCase();
    const digest = createHash("sha256").update(key).digest("hex");
    prepared.set(actual, {
      actual,
      key,
      label: target.source ? redactUrlCredentials(target.source) : `checkout ${digest.slice(0, 12)}`,
      lockPath: join(LEASE_ROOT, digest),
    });
  }
  return [...prepared.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function ensureLeaseRoot(): void {
  mkdirSync(LEASE_ROOT, { recursive: true, mode: 0o700 });
  assertPrivateDirectory(LEASE_ROOT);
}

function tryAcquire(target: PreparedTarget): HeldCheckout | undefined {
  try {
    mkdirSync(target.lockPath, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    try {
      assertPrivateDirectory(target.lockPath);
    } catch (inspectionError) {
      // The owner can release the lease between mkdir and this inspection.
      if ((inspectionError as NodeJS.ErrnoException).code !== "ENOENT") throw inspectionError;
    }
    return undefined;
  }
  const inode = assertPrivateDirectory(target.lockPath).ino;
  const token = randomUUID();
  const owner = join(target.lockPath, "owner");
  fillFreshLock(
    () => writeFileSync(owner, JSON.stringify({ token, pid: process.pid }), { flag: "wx", mode: 0o600 }),
    () => {
      rmSync(owner, { force: true });
      rmdirSync(target.lockPath);
    },
  );
  return { ...target, inode, token, active: true, poisoned: false };
}

function readLeaseOwner(lockPath: string): { token: string; pid: number } {
  const ownerPath = join(lockPath, "owner");
  const owner = lstatSync(ownerPath);
  if (!owner.isFile() || owner.uid !== process.getuid?.() || (owner.mode & 0o077) !== 0)
    refusal("lease identity changed");
  let record: { token?: unknown; pid?: unknown };
  try {
    record = JSON.parse(readFileSync(ownerPath, "utf8"));
  } catch {
    refusal("lease owner record is unreadable");
  }
  if (!record || typeof record !== "object" || typeof record.token !== "string" || record.token.length === 0)
    refusal("lease owner record is invalid");
  const { token, pid } = record;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647)
    refusal("lease owner PID is unknown");
  return { token, pid };
}

function ownerLiveness(pid: number): "alive" | "dead" | "unknown" {
  try {
    return process.kill(pid, 0) ? "alive" : "unknown";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "dead";
    if (code === "EPERM") return "alive";
    return "unknown";
  }
}

function assertLeaseIdentity(held: HeldCheckout): void {
  const directory = assertPrivateDirectory(held.lockPath);
  if (directory.ino !== held.inode) refusal("lease identity changed");
  const record = readLeaseOwner(held.lockPath);
  if (record.token !== held.token || record.pid !== process.pid) refusal("lease owner token changed");
}

function assertUnambiguousCheckoutPath(path: string): void {
  // Lease keys fold case. A legacy owner record cannot distinguish case aliases.
  for (let part = path; dirname(part) !== part; part = dirname(part)) {
    const parent = dirname(part);
    if (!lstatSync(parent, { throwIfNoEntry: false })) continue;
    const name = basename(part);
    if (readdirSync(parent).some((entry) => entry !== name && entry.toLowerCase() === name.toLowerCase()))
      refusal("checkout path has a case alias");
  }
}

function assertNoGitLocks(checkout: string): void {
  if (!lstatSync(checkout, { throwIfNoEntry: false })) return;

  const gitDir = join(checkout, ".git");
  if (
    !lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory() ||
    lstatSync(join(gitDir, "commondir"), { throwIfNoEntry: false })
  )
    refusal("checkout does not have its own Git directory");

  const pending = [gitDir];
  for (const directory of pending) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.name.toLowerCase().endsWith(".lock")) refusal(`Git lock exists at ${JSON.stringify(path)}`);
      if (entry.isDirectory()) pending.push(path);
      else if (!entry.isFile()) refusal(`cannot verify Git metadata at ${JSON.stringify(path)}`);
    }
  }
}

/** No owner record was ever written, so no Git work started under this lease. */
function isUnwrittenLease(lockPath: string): boolean {
  if (Date.now() - assertPrivateDirectory(lockPath).mtimeMs < UNWRITTEN_LEASE_GRACE_MS) return false;
  const files = readdirSync(lockPath);
  if (files.length === 0) return true;
  if (files.length !== 1 || files[0] !== "owner") return false;
  const owner = lstatSync(join(lockPath, "owner"));
  return owner.isFile() && owner.size === 0;
}

function assertDeadOwnerLease(lockPath: string, actual: string, original: Stats): void {
  const { pid, token } = readLeaseOwner(lockPath);
  const status = ownerLiveness(pid);
  if (status !== "dead") refusal(`lease owner PID ${pid} is ${status}`);
  assertUnambiguousCheckoutPath(actual);
  assertNoGitLocks(actual);
  if (ownerLiveness(pid) !== "dead") refusal(`cannot verify that lease owner PID ${pid} is dead`);
  const current = assertPrivateDirectory(lockPath);
  const owner = readLeaseOwner(lockPath);
  if (current.ino !== original.ino || current.dev !== original.dev || owner.token !== token || owner.pid !== pid)
    refusal("lease identity changed");
  const files = readdirSync(lockPath);
  if (files.length !== 1 || files[0] !== "owner") refusal("lease contains unexpected files");
}

/** Explicit recovery only. The caller has checked for Git workers that can run without lock files. */
export function releaseStaleSourceCheckout(leaseId: string, checkout: string): { lockPath: string; archived: string } {
  const [target] = prepareTargets([{ path: checkout }]);
  if (!target || leaseId !== basename(target.lockPath)) refusal("lease ID does not match the checkout");
  assertPrivateDirectory(LEASE_ROOT);

  const { lockPath, actual } = target;
  // This directory belongs to one recovery invocation. A second recovery cannot
  // rename a lease that a writer acquires after the first recovery moves it.
  const guard = `${lockPath}.recovery`;
  try {
    mkdirSync(guard, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      refusal(`lease recovery is already running or was interrupted at ${JSON.stringify(guard)}`);
    throw error;
  }

  const archived = `${lockPath}.released-${randomUUID()}`;
  try {
    const original = assertPrivateDirectory(lockPath);
    if (isUnwrittenLease(lockPath)) {
      assertUnambiguousCheckoutPath(actual);
      assertNoGitLocks(actual);
      const current = assertPrivateDirectory(lockPath);
      if (current.ino !== original.ino || current.dev !== original.dev || !isUnwrittenLease(lockPath))
        refusal("lease identity changed");
    } else {
      assertDeadOwnerLease(lockPath, actual, original);
    }

    // Move the directory as a unit. Its original name is now free for a new writer.
    renameSync(lockPath, archived);
  } finally {
    rmdirSync(guard);
  }
  return { lockPath, archived };
}

function inheritedScope(targets: readonly PreparedTarget[], skipUnavailable = false): CheckoutScope | undefined {
  const scope = checkoutScopes.getStore();
  if (!scope) return undefined;
  if (!scope.active) refusal("the owning invocation has ended");
  for (const target of targets) {
    const held = scope.held.get(target.key);
    if (!scope.allowedPaths.has(target.actual)) refusal("a nested operation requested an unreserved canonical path");
    if (skipUnavailable && (scope.busy.has(target.key) || held?.poisoned)) continue;
    if (!held?.active) refusal("a nested operation requested an unreserved checkout");
    if (held.poisoned) refusal("Git child termination is unknown; its lease is retained for verification");
    assertLeaseIdentity(held);
  }
  return scope;
}

function endScope(scope: CheckoutScope): void {
  const held = [...scope.held.values()].reverse();
  scope.active = false;
  scope.allowedPaths.clear();
  scope.held.clear();
  scope.busy.clear();
  for (const checkout of held) checkout.active = false;
  const failures: unknown[] = [];
  for (const checkout of held) {
    if (checkout.poisoned) continue;
    try {
      assertLeaseIdentity(checkout);
      unlinkSync(join(checkout.lockPath, "owner"));
      rmdirSync(checkout.lockPath);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length)
    throw new SourceCheckoutLeaseRefusal("Source lease cleanup refused; retained leases need verification", {
      cause: new AggregateError(failures),
    });
}

async function acquireWaiting(target: PreparedTarget, deadline: number): Promise<HeldCheckout | undefined> {
  let reported = false;
  for (;;) {
    const held = tryAcquire(target);
    if (held) return held;
    if (!reported) {
      console.log(`Waiting for another refresh of ${target.label}.`);
      reported = true;
    }
    if (Date.now() >= deadline) return;
    await new Promise((done) => setTimeout(done, LEASE_POLL_MS));
  }
}

function retainUncertainTargets(scope: CheckoutScope, targets: readonly PreparedTarget[]): void {
  for (const target of targets) {
    const held = scope.held.get(target.key);
    if (held) held.poisoned = true;
  }
}

async function runScopedAsync<T>(
  scope: CheckoutScope,
  targets: readonly PreparedTarget[],
  work: () => Promise<T>,
  skipUnavailable: boolean,
): Promise<T> {
  try {
    const result = await work();
    inheritedScope(targets, skipUnavailable);
    return result;
  } catch (error) {
    if (isUnknownSourceGitTermination(error)) retainUncertainTargets(scope, targets);
    throw error;
  }
}

function runScopedSync<T>(scope: CheckoutScope, targets: readonly PreparedTarget[], work: () => T): T {
  try {
    const result = work();
    if (result && typeof (result as { then?: unknown }).then === "function") {
      retainUncertainTargets(scope, targets);
      refusal("an asynchronous operation used the synchronous writer boundary");
    }
    inheritedScope(targets);
    return result;
  } catch (error) {
    if (isUnknownSourceGitTermination(error)) retainUncertainTargets(scope, targets);
    throw error;
  }
}

/** Reserve the full sorted set before work. Normal release occurs only after all receipt-bound reads finish. */
export async function withSourceCheckoutLeases<T>(
  targets: readonly SourceCheckoutTarget[],
  work: () => Promise<T>,
  { skipUnavailable = false } = {},
): Promise<T> {
  const prepared = prepareTargets(targets);
  const inherited = inheritedScope(prepared, skipUnavailable);
  if (inherited) return runScopedAsync(inherited, prepared, work, skipUnavailable);
  if (prepared.length === 0) return work();
  ensureLeaseRoot();
  const scope: CheckoutScope = {
    active: true,
    held: new Map(),
    busy: new Set(),
    allowedPaths: new Set(prepared.map((target) => target.actual)),
  };
  const deadline = Date.now() + LEASE_WAIT_MS;
  try {
    for (const target of prepared) {
      if (scope.held.has(target.key) || scope.busy.has(target.key)) continue;
      const checkout = await acquireWaiting(target, deadline);
      if (checkout) scope.held.set(target.key, checkout);
      else if (skipUnavailable) scope.busy.add(target.key);
      else busyRefusal(target);
    }
    return await checkoutScopes.run(scope, () => runScopedAsync(scope, prepared, work, skipUnavailable));
  } finally {
    endScope(scope);
  }
}

/** Synchronous legacy writers refuse contention instead of blocking another invocation's event loop. */
export function withSourceCheckoutLeaseSync<T>(target: SourceCheckoutTarget, work: () => T): T {
  const prepared = prepareTargets([target]);
  const inherited = inheritedScope(prepared);
  if (inherited) return runScopedSync(inherited, prepared, work);
  ensureLeaseRoot();
  const scope: CheckoutScope = {
    active: true,
    held: new Map(),
    busy: new Set(),
    allowedPaths: new Set(prepared.map((target) => target.actual)),
  };
  try {
    const checkout = tryAcquire(prepared[0] as PreparedTarget);
    if (!checkout) busyRefusal(prepared[0] as PreparedTarget);
    scope.held.set(checkout.key, checkout);
    return checkoutScopes.run(scope, () => runScopedSync(scope, prepared, work));
  } finally {
    endScope(scope);
  }
}

export function assertSourceCheckoutLease(path: string): void {
  if (!inheritedScope(prepareTargets([{ path }]))) refusal("the source writer has no invocation lease");
}

export function isUnknownSourceGitTermination(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const failure = error as { code?: unknown; killed?: unknown; signal?: unknown; cause?: unknown };
  return (
    failure.code === "ETIMEDOUT" ||
    failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
    failure.killed === true ||
    typeof failure.signal === "string" ||
    (failure.cause !== error && isUnknownSourceGitTermination(failure.cause))
  );
}

/** Retain the filesystem lease when a timeout/signal does not prove Git descendants stopped. */
export function noteSourceGitFailure(path: string, error: unknown): void {
  if (!isUnknownSourceGitTermination(error)) return;
  const scope = checkoutScopes.getStore();
  const held = scope?.held.get(sourceCheckoutKey(path));
  if (!scope?.active || !held?.active) refusal("unknown Git child termination has no active owner");
  held.poisoned = true;
}

export function sourceCheckoutTerminationUnknown(path: string): boolean {
  return checkoutScopes.getStore()?.held.get(sourceCheckoutKey(path))?.poisoned === true;
}

/** Outcome metadata for explicit pull. A skipped checkout never grants read or write access. */
export function sourceCheckoutSkip(path: string): { checkoutId: string; reason: string } | undefined {
  const scope = checkoutScopes.getStore();
  if (!scope?.active) return;
  const [target] = prepareTargets([{ path }]);
  if (!target) return;
  const reason = scope.held.get(target.key)?.poisoned
    ? "Git child termination is unknown; the checkout lease is retained for verification"
    : scope.busy.has(target.key)
      ? BUSY_CHECKOUT_REASON
      : undefined;
  if (reason) return { checkoutId: basename(target.lockPath), reason: `${reason}; ${leaseDetails(target)}` };
}

/** Git-ref helpers also serve private MCP candidates; observe only an already reserved source target. */
export function observeLeasedSourceGit<T>(path: string, work: () => T): T {
  const scope = checkoutScopes.getStore();
  const owned = scope?.active && scope.allowedPaths.has(canonicalCheckoutPath(path));
  if (!owned) return work();
  assertSourceCheckoutLease(path);
  try {
    return work();
  } catch (error) {
    noteSourceGitFailure(path, error);
    throw error;
  }
}
