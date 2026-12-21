import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { withNativePublicationLock } from "./native-publication-lock.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  return { ...os, homedir: vi.fn(os.homedir) };
});

function inScratchHome(check: (owner: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "native-owner-"));
  const owner = join(realpathSync.native(home), ".agentbrew-native-publication.lock");
  try {
    vi.mocked(homedir).withImplementation(
      () => home,
      () => check(owner),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

it.skipIf(process.platform === "win32")("checks the held owner without reopening its pathname", () => {
  inScratchHome((owner) => {
    const reads = vi.mocked(readFileSync);
    reads.mockClear();
    const result = withNativePublicationLock((beginMutation) => {
      beginMutation();
      return "published";
    });
    expect(result).toBe("published");
    expect(existsSync(owner)).toBe(false);
    const pathnameReads = reads.mock.calls.filter(([path]) => path === owner).length;
    expect(pathnameReads).toBe(0);
  });
});

it.skipIf(process.platform === "win32")("preserves the owner when its same-length bytes change", () => {
  inScratchHome((owner) => {
    let length = 0;
    expect(() => {
      withNativePublicationLock((beginMutation) => {
        length = readFileSync(owner).length;
        writeFileSync(owner, Buffer.alloc(length, 0x78));
        beginMutation();
      });
    }).toThrow(/native publication ownership changed/u);
    expect(length).toBeGreaterThan(0);
    expect(readFileSync(owner).equals(Buffer.alloc(length, 0x78))).toBe(true);
  });
});

it.skipIf(process.platform === "win32")("names a dead owner and gives the exact process check", () => {
  inScratchHome((owner) => {
    const record = JSON.stringify({
      pid: 12345,
      token: "private-fixture-token",
      intent: [{ path: "private-fixture-output" }],
    });
    writeFileSync(owner, record, { mode: 0o600 });
    const before = statSync(owner);
    const probe = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    });
    const publish = vi.fn();
    try {
      expect(() => withNativePublicationLock(publish)).toThrow(
        new Error(
          "Claude native publication is busy. Recorded owner PID 12345 is no longer running. " +
            "Verify with `ps -p 12345 -o pid=,etime=,comm=`.",
        ),
      );
      expect(probe).toHaveBeenCalledWith(12345, 0);
      expect(publish).not.toHaveBeenCalled();
      expect(readFileSync(owner, "utf8")).toBe(record);
      expect(statSync(owner)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
    } finally {
      probe.mockRestore();
    }
  });
});

it.skipIf(process.platform === "win32")("does not follow a symlink in place of the owner record", () => {
  inScratchHome((owner) => {
    const target = join(dirname(owner), "fixture-target");
    writeFileSync(target, JSON.stringify({ pid: 12345 }), { mode: 0o600 });
    symlinkSync(target, owner);
    const probe = vi.spyOn(process, "kill");
    try {
      expect(() => withNativePublicationLock(vi.fn())).toThrow("Verify with `agentbrew status --verbose`.");
      expect(probe).not.toHaveBeenCalled();
    } finally {
      probe.mockRestore();
    }
  });
});
