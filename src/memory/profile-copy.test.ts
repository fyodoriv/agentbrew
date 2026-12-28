import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { expandHome } from "../utils.js";
import { removeMemoryProfileCopy } from "./enable.js";

describe("memory disable and the saved start profile", () => {
  it("removes the last good copy that the start hook kept", () => {
    const dir = expandHome("~/.local/state/agentbrew/memory-profile");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "last"), "=== BEHAVIORAL PROFILE (v1) ===\n");

    removeMemoryProfileCopy();

    expect(existsSync(dir)).toBe(false);
  });
});
