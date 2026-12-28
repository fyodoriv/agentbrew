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
vi.mock("../drift-checks/launchagent-path.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../drift-checks/launchagent-path.js")>()),
  listAgentbrewLaunchAgentPlists: () => [
    "/home/user/Library/LaunchAgents/com.agentbrew.mcp-memory.plist",
    "/home/user/Library/LaunchAgents/com.agentbrew.competitor-watch.plist",
  ],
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
  Object.defineProperty(process, "platform", { value: "darwin" });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.mocked(runLaunchctl).mockReturnValue("");
  vi.mocked(readFileSync).mockReturnValue(plist);
});

describe("repairAgentbrewLaunchAgentPaths", () => {
  it("rewrites stale PATHs but never the memory daemon plist", async () => {
    const repaired = await repairAgentbrewLaunchAgentPaths();

    expect(repaired).toBe(1);
    const written = vi.mocked(writeFileAtomicSync).mock.calls.map(([path]) => String(path));
    expect(written).toEqual(["/home/user/Library/LaunchAgents/com.agentbrew.competitor-watch.plist"]);
  });

  // `launchctl load` can exit 0 when launchd refuses the job, so `print` decides (#3076).
  it.each(["load", "print"])("reports the load command, not success, when %s fails", async (failing) => {
    vi.mocked(runLaunchctl).mockImplementation((args) => {
      if (args[0] === failing) throw new Error("refused");
      return "";
    });

    const repaired = await repairAgentbrewLaunchAgentPaths();

    const lines = [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls].join("\n");
    expect(repaired).toBe(0);
    expect(lines).not.toContain("Repaired environment");
    expect(lines).toContain('launchctl load "/home/user/Library/LaunchAgents/com.agentbrew.competitor-watch.plist"');
  });
});
