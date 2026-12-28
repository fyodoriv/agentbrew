import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_BUILD_DIR, publicationLease } from "./git-candidate.js";

// A run that stopped before its first write can find that another run now owns the folder.
const successor = vi.hoisted(() => ({ arrives: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const mkdirSync = (...args: Parameters<typeof fs.mkdirSync>) => {
    const made = fs.mkdirSync(...args);
    if (successor.arrives && String(args[0]).endsWith("mcp-git-publication.lock")) {
      successor.arrives = false;
      fs.writeFileSync(`${String(args[0])}/owner`, "successor", { mode: 0o600 });
    }
    return made;
  };
  return { ...fs, mkdirSync, writeFileSync: vi.fn(fs.writeFileSync) };
});
vi.mock("../plugins/file-descriptor-lock.js", () => ({ tryLockPluginDescriptor: () => "locked" }));

const root = dirname(MCP_BUILD_DIR);
const lease = join(root, "mcp-git-publication.lock");
const owner = join(lease, "owner");
// The refusal comes only after the whole wait for the lease.
const WAITS_FOR_LEASE_MS = 20_000;
const aside = () => readdirSync(root).filter((name) => name.startsWith("mcp-git-publication.lock.stopped-"));

function leftLease(record: string): void {
  mkdirSync(lease, { recursive: true, mode: 0o700 });
  writeFileSync(owner, record, { mode: 0o600 });
}

beforeEach(() => {
  mkdirSync(join(homedir(), ".config"), { recursive: true });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe.skipIf(process.platform === "win32")("MCP publication lease", () => {
  it("replaces the lease of a stopped run and keeps the old record", async () => {
    leftLease("999999 fixture-token");
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    });

    const release = await publicationLease();

    expect(readFileSync(owner, "utf8")).toMatch(new RegExp(`^${process.pid} `, "u"));
    expect(readFileSync(join(root, aside()[0], "owner"), "utf8")).toBe("999999 fixture-token");
    release();
    expect(existsSync(lease)).toBe(false);
  });

  it.each([
    ["a living owner", `${process.pid} fixture-token`],
    ["an owner from an older release", "fixture-token"],
  ])(
    "keeps the lease of %s and prints the repair",
    async (_owner, record) => {
      leftLease(record);

      await expect(publicationLease()).rejects.toThrow(`mv '${lease}' '${lease}.moved'`);

      expect(readFileSync(owner, "utf8")).toBe(record);
      expect(aside()).toEqual([]);
    },
    WAITS_FOR_LEASE_MS,
  );

  it("keeps the owner record that another run wrote first", async () => {
    successor.arrives = true;

    await expect(publicationLease()).rejects.toThrow("EEXIST");

    expect(readFileSync(owner, "utf8")).toBe("successor");
  });

  it("removes its own lease when the owner write finds the disk full", async () => {
    vi.mocked(writeFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("fixture: no space left"), { code: "ENOSPC" });
    });

    await expect(publicationLease()).rejects.toThrow("no space left");

    expect(existsSync(lease)).toBe(false);
  });
});
