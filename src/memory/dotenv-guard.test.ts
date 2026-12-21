import { describe, expect, it } from "vitest";
import { type DotenvGuardInput, dotenvGuardReason } from "./launchagent.js";

// Plain describe: the decision takes plain values, so Linux CI runs it too (#2369).
const home = "/fixture/home";
const base: DotenvGuardInput = {
  home,
  present: [`${home}/.mcp-memory/.env`],
  loadedState: "loaded",
  shape: "current",
  pinMatches: true,
};

describe("dotenv guard for the memory job (#2369)", () => {
  it("does not block a loaded job with the current shape and pin", () => {
    expect(dotenvGuardReason(base)).toBeUndefined();
  });

  it("does not block when no dotenv file exists", () => {
    expect(dotenvGuardReason({ ...base, present: [], loadedState: "absent", shape: undefined })).toBeUndefined();
  });

  it("blocks a loaded job with an older plist shape", () => {
    expect(dotenvGuardReason({ ...base, shape: "older" })).toContain("~/.mcp-memory/.env");
  });

  it("blocks a loaded job whose package pin differs", () => {
    expect(dotenvGuardReason({ ...base, pinMatches: false })).toContain("~/.mcp-memory/.env");
  });

  it("blocks a job that is not loaded", () => {
    expect(dotenvGuardReason({ ...base, loadedState: "absent" })).toBeDefined();
  });

  it("blocks a foreign or unreadable plist", () => {
    expect(dotenvGuardReason({ ...base, shape: { foreign: "the label differs" } })).toBeDefined();
    expect(dotenvGuardReason({ ...base, shape: undefined })).toBeDefined();
  });

  it("blocks a ~/.env file with an older shape and names it", () => {
    const reason = dotenvGuardReason({ ...base, present: [`${home}/.env`], shape: "older" });
    expect(reason).toContain("~/.env");
  });

  it("tells the user to check with doctor and to copy, not move, the file", () => {
    const reason = dotenvGuardReason({ ...base, loadedState: "absent" }) ?? "";
    expect(reason).toContain("agentbrew memory doctor");
    expect(reason).toContain("copy that file");
    expect(reason).not.toMatch(/\bmove\b/);
  });
});
