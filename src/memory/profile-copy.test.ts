import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { expandHome } from "../utils.js";
import { disableMemory } from "./enable.js";

vi.mock("./launchagent.js", () => ({
  installMemoryLaunchAgents: vi.fn(),
  memoryLaunchAgentSupported: vi.fn(() => false),
  uninstallMemoryLaunchAgents: vi.fn(),
}));

describe("memory disable and the saved start profile", () => {
  it("removes the last good copy that the start hook kept", () => {
    const dir = expandHome("~/.local/state/agentbrew/memory-profile");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "last"), "=== BEHAVIORAL PROFILE (v1) ===\n");

    disableMemory({ agents: [], memory: { enabled: true } } as never);

    expect(existsSync(dir)).toBe(false);
  });
});
