import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../core/launchctl.js", () => ({ launchdTargetsThisHome: () => true, runLaunchctl: vi.fn() }));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  readFileSync: vi.fn(),
}));
vi.mock("write-file-atomic", () => ({ sync: vi.fn() }));
vi.mock("../utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils.js")>()),
  expandHome: vi.fn((p: string) => p.replace("~", "/home/user")),
}));
const plists = vi.hoisted(() => ["mcp-memory", "competitor-watch"]);
vi.mock("../drift-checks/launchagent-path.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../drift-checks/launchagent-path.js")>()),
  listAgentbrewLaunchAgentPlists: () => plists.map((n) => `/home/user/Library/LaunchAgents/com.agentbrew.${n}.plist`),
}));
vi.mock("./scheduler-paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./scheduler-paths.js")>()),
  buildLaunchAgentPath: () => "/node/bin:/dotfiles/bin:/usr/bin:/bin",
  launchAgentPathHasRequiredPrefixes: () => false,
}));

import { readFileSync } from "node:fs";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { runLaunchctl } from "../core/launchctl.js";
import { repairAgentbrewLaunchAgentPaths } from "./launchagent.js";

const plist = `<plist><dict>
<key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string>
<key>LANG</key><string>C.UTF-8</string>
</dict></plist>`;

// Hosted CI is Linux, and the repair returns early off macOS.
const realPlatform = process.platform;
afterAll(() => Object.defineProperty(process, "platform", { value: realPlatform }));

beforeEach(() => {
  vi.clearAllMocks();
  plists.splice(0, plists.length, "mcp-memory", "competitor-watch");
  Object.defineProperty(process, "platform", { value: "darwin" });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.mocked(runLaunchctl).mockReturnValue("");
  vi.mocked(readFileSync).mockReturnValue(plist);
});

describe("repairAgentbrewLaunchAgentPaths", () => {
  it("rewrites stale PATHs but never the memory daemon plist", async () => {
    const repaired = await repairAgentbrewLaunchAgentPaths();

    expect(repaired).toEqual({ repaired: 1, failed: [] });
    const written = vi.mocked(writeFileAtomicSync).mock.calls.map(([path]) => String(path));
    expect(written).toEqual(["/home/user/Library/LaunchAgents/com.agentbrew.competitor-watch.plist"]);
  });

  // `launchctl load` can exit 0 when launchd refuses the job, so `print` decides (#3076).
  it.each(["load", "print"])("returns the job as failed, with no success line, when %s fails", async (failing) => {
    vi.mocked(runLaunchctl).mockImplementation((args) => {
      if (args[0] === failing) throw new Error("refused");
      return "";
    });

    const repaired = await repairAgentbrewLaunchAgentPaths();

    const lines = vi.mocked(console.log).mock.calls.join("\n");
    expect(repaired).toEqual({
      repaired: 0,
      failed: [
        {
          plist: "/home/user/Library/LaunchAgents/com.agentbrew.competitor-watch.plist",
          reason: expect.stringContaining(
            'launchctl load "/home/user/Library/LaunchAgents/com.agentbrew.competitor-watch.plist"',
          ),
        },
      ],
    });
    expect(lines).not.toContain("Repaired environment");
  });

  it("does not fail a job that the user disabled (#3081)", async () => {
    vi.mocked(runLaunchctl).mockImplementation((args) => {
      if (args[0] === "print") throw new Error("Could not find service");
      return args[0] === "print-disabled" ? '"com.agentbrew.competitor-watch" => disabled' : "";
    });

    expect(await repairAgentbrewLaunchAgentPaths()).toEqual({ repaired: 1, failed: [] });
  });

  it("keeps an earlier load failure when a later plist cannot be written", async () => {
    plists.splice(0, plists.length, "first", "second");
    vi.mocked(runLaunchctl).mockImplementation((args) => {
      if (args[0] === "load") throw new Error("refused");
      return "";
    });
    vi.mocked(writeFileAtomicSync).mockImplementation((path) => {
      if (String(path).includes("second")) throw new Error("read-only folder");
    });

    const result = await repairAgentbrewLaunchAgentPaths();

    expect(result.failed).toEqual([
      { plist: expect.stringContaining("com.agentbrew.first"), reason: expect.stringContaining("launchctl load") },
      { plist: expect.stringContaining("com.agentbrew.second"), reason: expect.stringContaining("read-only folder") },
    ]);
  });
});
