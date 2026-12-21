import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../cli.js";
import { sourceCheckoutKey, withSourceCheckoutLeaseSync, withSourceCheckoutLeases } from "./source-checkout-lease.js";

const DEAD_PID = 2_147_483_647;

vi.mock("../motd.js", () => ({ printMotd: vi.fn() }));

function fixture(pid = DEAD_PID) {
  const home = homedir();
  expect(home).toBe(process.env.HOME);
  expect(home).not.toBe(userInfo().homedir);
  expect(resolve(home).startsWith(resolve(tmpdir()) + sep)).toBe(true);
  expect(basename(home)).toMatch(/^agentbrew-test-home-/);
  const path = mkdtempSync(join(home, "checkout-"));
  const digest = createHash("sha256").update(sourceCheckoutKey(path)).digest("hex");
  const lock = join(home, ".cache", "agentbrew", "source-checkout-leases", digest);
  mkdirSync(lock, { recursive: true, mode: 0o700 });
  const token = "private-synthetic-token-not-for-output";
  const owner = join(lock, "owner");
  const bytes = JSON.stringify({ token, pid });
  writeFileSync(owner, bytes, { mode: 0o600 });
  return { path, digest, lock, token, owner, bytes };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("source lease refusal guidance", () => {
  it("sync busy checkout guidance", () => {
    const f = fixture();
    const work = vi.fn();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let error: unknown;
    try {
      withSourceCheckoutLeaseSync({ path: f.path }, work);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("checkout is busy");
    expect(readFileSync(f.owner, "utf8")).toBe(f.bytes);
    expect(work).not.toHaveBeenCalled();
    const output = (error as Error).message + log.mock.calls.flat().map(String).join("\n");
    expect(output).not.toContain(f.token);
    expect(output).not.toContain(f.bytes);
    expect(output).toContain(`owner PID ${DEAD_PID} (dead)`);
    expect(output).toContain(f.lock);
    expect((error as Error).message, "missing sync checkout digest").toContain(f.digest.slice(0, 12));
  });

  it("async busy checkout guidance", async () => {
    const f = fixture();
    const work = vi.fn(async () => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.useFakeTimers();
    const pending = withSourceCheckoutLeases([{ path: f.path }], work).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    const error = await pending;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("checkout is busy");
    expect(readFileSync(f.owner, "utf8")).toBe(f.bytes);
    expect(work).not.toHaveBeenCalled();
    const output = (error as Error).message + log.mock.calls.flat().map(String).join("\n");
    expect(output).not.toContain(f.token);
    expect(output).not.toContain(f.bytes);
    expect(output).toContain(`owner PID ${DEAD_PID} (dead)`);
    expect(output).toContain(f.lock);
    expect((error as Error).message, "missing async checkout digest").toContain(f.digest.slice(0, 12));
  });
});

function release(f: ReturnType<typeof fixture>, confirm = true) {
  const args = ["sources", "release-stale", f.digest, f.path];
  if (confirm) args.push("--confirm-git-stopped");
  return buildProgram().exitOverride().parseAsync(args, { from: "user" });
}

describe("source lease recovery", () => {
  it("releases a verified stale legacy lease and lets the next writer acquire", async () => {
    const f = fixture();
    execFileSync("git", ["init", "--quiet", f.path]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await release(f);

    expect(existsSync(f.lock)).toBe(false);
    const parent = dirname(f.lock);
    const archives = readdirSync(parent).filter((entry) => entry.startsWith(`${f.digest}.released-`));
    expect(archives).toHaveLength(1);
    const archived = join(parent, archives[0]);
    expect(readFileSync(join(archived, "owner"), "utf8")).toBe(f.bytes);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(archived));
    expect(log.mock.calls.flat().join(" ")).not.toContain(f.token);
    const refresh = vi.fn();
    withSourceCheckoutLeaseSync(f, refresh);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("keeps the lease until the caller confirms Git stopped", async () => {
    const f = fixture();

    await expect(release(f, false)).rejects.toThrow(/confirm-git-stopped/);
    expect(readFileSync(f.owner, "utf8")).toBe(f.bytes);
  });

  it("keeps a live owner's lease", async () => {
    const f = fixture(process.pid);

    expect(() => withSourceCheckoutLeaseSync(f, () => {})).toThrow(`owner PID ${process.pid} (alive)`);
    await expect(release(f)).rejects.toThrow(/alive/);
    expect(readFileSync(f.owner, "utf8")).toBe(f.bytes);
  });

  it("keeps a dead owner's lease while a nested Git lock exists", async () => {
    const f = fixture();
    const refs = join(f.path, ".git", "refs", "heads");
    mkdirSync(refs, { recursive: true });
    writeFileSync(join(refs, "main.lock"), "");

    await expect(release(f)).rejects.toThrow(/Git lock/);
    expect(readFileSync(f.owner, "utf8")).toBe(f.bytes);
  });

  it("keeps a lease when Git metadata points outside the checkout", async () => {
    const f = fixture();
    const gitDir = mkdtempSync(join(homedir(), "external-git-"));
    symlinkSync(gitDir, join(f.path, ".git"));

    await expect(release(f)).rejects.toThrow(/own Git directory/);
    expect(readFileSync(f.owner, "utf8")).toBe(f.bytes);
  });

  it("keeps a lease when the owner record is a symlink", async () => {
    const f = fixture();
    const ownerPath = join(f.lock, "..", "external-owner");
    writeFileSync(ownerPath, f.bytes, { mode: 0o600 });
    unlinkSync(f.owner);
    symlinkSync(ownerPath, f.owner);

    await expect(release(f)).rejects.toThrow(/lease identity changed/);
    expect(readFileSync(f.owner, "utf8")).toBe(f.bytes);
  });

  it("keeps a lease with an invalid owner PID", async () => {
    const f = fixture(0);

    await expect(release(f)).rejects.toThrow(/owner PID.*unknown/);
    expect(readFileSync(f.owner, "utf8")).toBe(f.bytes);
  });

  it("refuses a checkout that does not match the lease ID", async () => {
    const f = fixture();
    const other = fixture();

    await expect(release({ ...f, path: other.path })).rejects.toThrow(/does not match/);
    expect(readFileSync(f.owner, "utf8")).toBe(f.bytes);
    expect(readFileSync(other.owner, "utf8")).toBe(other.bytes);
  });

  it("leaves the lease alone while another recovery holds its guard", async () => {
    const f = fixture();
    mkdirSync(`${f.lock}.recovery`, { mode: 0o700 });

    await expect(release(f)).rejects.toThrow(/recovery is already/);
    expect(readFileSync(f.owner, "utf8")).toBe(f.bytes);
  });
});
