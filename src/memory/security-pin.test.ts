import { describe, expect, it } from "vitest";
import { MEMORY_PINNED_SPEC } from "./constants.js";

describe("upstream memory security baseline", () => {
  it("does not select a version affected by the recorded origin, status and dashboard advisories", () => {
    const version = /==(\d+)\.(\d+)\.(\d+)$/.exec(MEMORY_PINNED_SPEC);
    expect(version).not.toBeNull();
    const [major, minor] = version?.slice(1, 3).map(Number) ?? [];
    expect(major > 13 || (major === 13 && minor >= 6)).toBe(true);
  });
});
