import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bootstrapFailureDetail, describeBootstrapFailure, lastBootstrapServerError } from "./bootstrap-failure.js";

const dirs: string[] = [];
function logWith(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), "bootstrap-failure-"));
  dirs.push(dir);
  const path = join(dir, "mcp-memory.err.log");
  writeFileSync(path, text);
  return path;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("lastBootstrapServerError", () => {
  it("returns the newest bootstrap error in the log", () => {
    const path = logWith(
      [
        "2026-12-20 10:00:00 - server_impl - ERROR - Error in get_bootstrap_profile: older failure",
        "2026-12-20 10:01:00 - server_impl - INFO - unrelated line",
        "2026-12-20 10:02:00 - server_impl - ERROR - Error in memory_bootstrap_profile: Unknown format code 'f' for object of type 'str'",
        "2026-12-20 10:03:00 - server_impl - INFO - another unrelated line",
      ].join("\n"),
    );
    expect(lastBootstrapServerError(path)).toBe("Unknown format code 'f' for object of type 'str'");
  });

  it("returns undefined when the log has no bootstrap error or does not exist", () => {
    expect(lastBootstrapServerError(logWith("INFO only\n"))).toBeUndefined();
    expect(lastBootstrapServerError(join(tmpdir(), "bootstrap-failure-missing", "none.log"))).toBeUndefined();
  });

  it("strips control characters and bounds the length", () => {
    const path = logWith(`ERROR - Error in get_bootstrap_profile: \u001b[31m${"x".repeat(400)}\n`);
    const error = lastBootstrapServerError(path) ?? "";
    expect(error).not.toContain("\u001b");
    expect(error.length).toBeLessThanOrEqual(160);
  });
});

describe("bootstrapFailureDetail", () => {
  it("adds the text-confidence hint only for the format-code error", () => {
    const failed = { ok: false, reason: "profile-failed" } as const;
    expect(bootstrapFailureDetail(failed, "Unknown format code 'f' for object of type 'str'")).toContain(
      "text confidence value",
    );
    expect(bootstrapFailureDetail(failed, "'>' not supported between instances of 'str' and 'float'")).toContain(
      "agentbrew memory repair-confidence",
    );
    expect(bootstrapFailureDetail(failed, "database is locked")).toBe(
      "the memory server failed to build the profile: database is locked",
    );
  });

  it("keeps the generic text for an unavailable tool and a plain boolean", () => {
    expect(bootstrapFailureDetail({ ok: false, reason: "unavailable" }, undefined)).toBe("disabled or unavailable");
    expect(describeBootstrapFailure(false)).toBe("disabled or unavailable");
  });

  it("tells the owner to sync when bootstrap is off", () => {
    expect(describeBootstrapFailure({ ok: false, reason: "disabled" })).toContain("agentbrew sync");
  });
});
