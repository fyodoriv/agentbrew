import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEMORY_OLDER_PINNED_SPECS, MEMORY_PINNED_SPEC, MEMORY_UVX_ARGS } from "./constants.js";
import { clearMemoryUpgrade, recordMemoryUpgrade } from "./db-guard.js";
import { serveManagedMemory } from "./launchagent.js";
import { defaultMemoryDbPath } from "./paths.js";

// A made-up home folder (vitest.isolated-home.ts) and a fake uvx that only exits.
const uvx = join(homedir(), "fake-bin", "uvx");
mkdirSync(dirname(uvx), { recursive: true });
writeFileSync(uvx, "#!/bin/sh\nexit 0\n");
chmodSync(uvx, 0o755);

const SERVER_ARGS = ["server", "--streamable-http", "--sse-host", "127.0.0.1", "--sse-port", "18765"];
const [OLD_PIN = "", OTHER_PIN = ""] = MEMORY_OLDER_PINNED_SPECS;
const args = (pin: string) => [
  ...MEMORY_UVX_ARGS.map((arg) => (arg === MEMORY_PINNED_SPEC ? pin : arg)),
  ...SERVER_ARGS,
];
/** The argument list of the release that had no tokenizers pin. */
const olderArgs = (pin: string) => args(pin).filter((arg) => arg !== "--with" && !arg.startsWith("tokenizers=="));

function writeStore(): void {
  mkdirSync(dirname(defaultMemoryDbPath()), { recursive: true });
  writeFileSync(defaultMemoryDbPath(), "synthetic store");
}

/** The receipt an earlier release wrote after it upgraded this store to its own pin. */
function writeReceipt(pin: string): void {
  const db = statSync(defaultMemoryDbPath(), { bigint: true });
  writeFileSync(
    `${defaultMemoryDbPath()}.agentbrew-upgrade.json`,
    JSON.stringify({ store: `${db.dev}:${db.ino}:${db.birthtimeNs}`, pin }),
  );
}

afterEach(() => {
  rmSync(defaultMemoryDbPath(), { force: true });
  clearMemoryUpgrade();
  vi.restoreAllMocks();
});

describe("serve-managed with a job from an earlier release (#3062)", () => {
  it("starts an older argument list and pin, for example after a rollback", () => {
    writeStore();
    expect(serveManagedMemory(uvx, olderArgs(OLD_PIN))).toBe(0);
    expect(serveManagedMemory(uvx, args(OLD_PIN))).toBe(0);
  });

  it("starts the pin that the upgrade receipt names", () => {
    writeStore();
    writeReceipt(OLD_PIN);
    expect(serveManagedMemory(uvx, args(OLD_PIN))).toBe(0);
  });

  it("refuses an older pin on a store that another pin upgraded", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    writeStore();
    recordMemoryUpgrade(homedir());
    expect(serveManagedMemory(uvx, args(OLD_PIN))).toBe(1);
    writeReceipt(OTHER_PIN);
    expect(serveManagedMemory(uvx, args(OLD_PIN))).toBe(1);
  });

  it("still refuses a pin agentbrew never shipped and unknown arguments", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(serveManagedMemory(uvx, args("mcp-memory-service[sqlite]==0.0.1"))).toBe(1);
    expect(serveManagedMemory(uvx, [...args(OLD_PIN), "--unknown"])).toBe(1);
  });
});
