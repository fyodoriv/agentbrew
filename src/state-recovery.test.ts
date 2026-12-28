import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getStatePath, stateModuleDiskIO } from "./state.js";

const lock = vi.hoisted(() => ({ status: "locked" as "locked" | "busy" | "unavailable" | "unsupported" }));
vi.mock("./plugins/file-descriptor-lock.js", () => ({ tryLockPluginDescriptor: () => lock.status }));

const path = getStatePath();
const state = () => ({ schemaVersion: 1, agents: [], catalogVersion: "0.1.0" });

beforeEach(() => {
  mkdirSync(dirname(path), { recursive: true });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  lock.status = "locked";
  process.exitCode = undefined;
  rmSync(dirname(path), { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe.skipIf(process.platform === "win32")("state.yaml without a working lock tool", () => {
  it.each(["unavailable", "unsupported"] as const)("saves when the lock tool is %s", (status) => {
    lock.status = status;

    expect(stateModuleDiskIO.write(state())).toBeUndefined();

    expect(readFileSync(path, "utf8")).toContain("catalogVersion");
  });

  it("still refuses while a living owner holds the lock", () => {
    writeFileSync(path, "schemaVersion: 1\n");
    lock.status = "busy";

    expect(stateModuleDiskIO.write(state())).toBe(false);

    expect(readFileSync(path, "utf8")).toBe("schemaVersion: 1\n");
  });
});
