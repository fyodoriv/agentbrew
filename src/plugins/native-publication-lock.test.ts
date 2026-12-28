import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { registerPluginCommands } from "./cli-plugin.js";
import { releaseStaleNativePublication, withNativePublicationLock } from "./native-publication-lock.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync), writeFileSync: vi.fn(fs.writeFileSync) };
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
            "Verify with `ps -p 12345 -o pid=,etime=,comm=`. " +
            "To archive the record, run `agentbrew plugin release-stale-publication --confirm-output-unverified`. " +
            "Then run a full `agentbrew sync` to republish native output.",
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
      expect(() => releaseStaleNativePublication()).toThrow(/private owner record/u);
      expect(readFileSync(target, "utf8")).toBe(JSON.stringify({ pid: 12345 }));
      expect(probe).not.toHaveBeenCalled();
    } finally {
      probe.mockRestore();
    }
  });
});

function missingProcess(): never {
  throw Object.assign(new Error("No such process"), { code: "ESRCH" });
}

function runRelease(...args: string[]): void {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  registerPluginCommands(program);
  program.parse(["plugin", "release-stale-publication", ...args], { from: "user" });
}

it.skipIf(process.platform === "win32")(
  "requires confirmation then archives a dead owner's record and admits publication",
  () => {
    inScratchHome((owner) => {
      const record = JSON.stringify({ pid: 12345, token: "synthetic-owner", intent: [{ path: "synthetic-output" }] });
      writeFileSync(owner, record, { mode: 0o600 });
      const probe = vi.spyOn(process, "kill").mockImplementation(missingProcess);
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        expect(() => runRelease()).toThrow(/--confirm-output-unverified/u);
        expect(readFileSync(owner, "utf8")).toBe(record);
        expect(probe).not.toHaveBeenCalled();

        runRelease("--confirm-output-unverified");
        expect(existsSync(owner)).toBe(false);
        const archives = readdirSync(dirname(owner));
        expect(archives).toEqual([expect.stringMatching(/\.released-\d{4}-\d{2}-\d{2}T/u)]);
        const archive = join(dirname(owner), archives[0]);
        expect(statSync(archive).mode & 0o777).toBe(0o600);
        expect(readFileSync(archive, "utf8")).toBe(record);
        expect(log).toHaveBeenCalledWith(expect.stringContaining("agentbrew sync"));
        expect(
          withNativePublicationLock((beginMutation) => {
            beginMutation();
            return "published";
          }),
        ).toBe("published");
        expect(readFileSync(archive, "utf8")).toBe(record);
      } finally {
        probe.mockRestore();
        log.mockRestore();
      }
    });
  },
);

it.skipIf(process.platform === "win32").each([
  ["live", JSON.stringify({ pid: process.pid }), /could not verify.*PID.*stopped/u],
  ["unreadable", '{"pid":', /PID unavailable/u],
])("refuses a %s owner record", (_shape, record, message) => {
  inScratchHome((owner) => {
    writeFileSync(owner, record, { mode: 0o600 });
    expect(() => releaseStaleNativePublication()).toThrow(message);
    expect(readFileSync(owner, "utf8")).toBe(record);
    expect(readdirSync(dirname(owner))).toHaveLength(1);
  });
});

it.skipIf(process.platform === "win32").each(["inode", "bytes"])(
  "refuses when the owner record changes its %s during release",
  (change) => {
    inScratchHome((owner) => {
      const record = JSON.stringify({ pid: 12345, token: "original" });
      const updated = record.replace("original", "modified");
      writeFileSync(owner, record, { mode: 0o600 });
      const probe = vi
        .spyOn(process, "kill")
        .mockImplementationOnce(missingProcess)
        .mockImplementationOnce(() => {
          if (change === "inode") {
            const replacement = join(dirname(owner), "replacement");
            writeFileSync(replacement, record, { mode: 0o600 });
            renameSync(replacement, owner);
          } else {
            writeFileSync(owner, updated);
          }
          missingProcess();
        });
      try {
        expect(() => releaseStaleNativePublication()).toThrow(/ownership changed/u);
        expect(readFileSync(owner, "utf8")).toBe(change === "inode" ? record : updated);
        expect(readdirSync(dirname(owner))).toHaveLength(1);
      } finally {
        probe.mockRestore();
      }
    });
  },
);

it.skipIf(process.platform === "win32")("allows only one recovery to hold a record", () => {
  inScratchHome((owner) => {
    writeFileSync(owner, JSON.stringify({ pid: 12345 }), { mode: 0o600 });
    const probe = vi
      .spyOn(process, "kill")
      .mockImplementationOnce(() => {
        expect(() => releaseStaleNativePublication()).toThrow(/recovery is already running/u);
        missingProcess();
      })
      .mockImplementation(missingProcess);
    try {
      const archive = releaseStaleNativePublication();
      expect(existsSync(archive)).toBe(true);
      expect(existsSync(owner)).toBe(false);
    } finally {
      probe.mockRestore();
    }
  });
});

it.skipIf(process.platform === "win32")("removes its own record when the first write finds the disk full", () => {
  inScratchHome((owner) => {
    const publish = vi.fn();
    vi.mocked(writeFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("fixture: no space left"), { code: "ENOSPC" });
    });
    expect(() => withNativePublicationLock(publish)).toThrow("no space left");
    expect(publish).not.toHaveBeenCalled();
    expect(existsSync(owner)).toBe(false);
  });
});

it.skipIf(process.platform === "win32")("archives an empty record that a stopped writer left", () => {
  inScratchHome((owner) => {
    writeFileSync(owner, "", { mode: 0o600 });
    utimesSync(owner, 1, 1);
    expect(() => withNativePublicationLock(vi.fn())).toThrow("release-stale-publication");
    const archive = releaseStaleNativePublication();
    expect(statSync(archive).size).toBe(0);
    expect(existsSync(owner)).toBe(false);
  });
});

it.skipIf(process.platform === "win32")("keeps a new empty record, which a living writer may still fill", () => {
  inScratchHome((owner) => {
    writeFileSync(owner, "", { mode: 0o600 });
    expect(() => withNativePublicationLock(vi.fn())).toThrow("Wait one minute. To archive the record");
    expect(() => releaseStaleNativePublication()).toThrow("after one minute");
    expect(existsSync(owner)).toBe(true);
    expect(readdirSync(dirname(owner))).toHaveLength(1);
  });
});
