import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  readdirSync: vi.fn(),
  realpathSync: vi.fn((p: string) => p),
}));

vi.mock("../settings.js", () => ({ autoRepairOptedOut: vi.fn(() => false) }));

vi.mock("../utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils.js")>()),
  expandHome: vi.fn((p: string) => p.replace("~", "/home/user")),
}));

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { autoRepairOptedOut } from "../settings.js";
import {
  buildLaunchAgentPath,
  launchAgentPathHasRequiredPrefixes,
  requiredLaunchAgentPathPrefixes,
  resolveDotfilesBinPath,
} from "../sync/scheduler-paths.js";
import {
  checkLaunchAgentPathDrift,
  ensurePlistLocale,
  extractPlistPath,
  listAgentbrewLaunchAgentPlists,
  plistHasLocale,
  setPlistPath,
} from "./launchagent-path.js";

const mockExistsSync = vi.mocked(existsSync);
const mockReadFileSync = vi.mocked(readFileSync);
const mockReaddirSync = vi.mocked(readdirSync);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("DOTFILES_DIR", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it.runIf(process.platform === "darwin")("excludes the retired quota timer from environment repair", () => {
  mockExistsSync.mockReturnValue(true);
  mockReaddirSync.mockReturnValue([
    "com.agentbrew.check.plist",
    "com.agentbrew.quota-sprint.plist",
  ] as unknown as ReturnType<typeof readdirSync>);
  expect(listAgentbrewLaunchAgentPlists()).toEqual(["/home/user/Library/LaunchAgents/com.agentbrew.check.plist"]);
});

describe("extractPlistPath", () => {
  it("reads PATH from EnvironmentVariables", () => {
    const xml = `<dict><key>PATH</key><string>/a/bin:/b/bin</string></dict>`;
    expect(extractPlistPath(xml)).toBe("/a/bin:/b/bin");
  });
});

describe("setPlistPath", () => {
  it("replaces PATH string in plist XML", () => {
    const xml = `<dict><key>PATH</key><string>/old/bin</string></dict>`;
    expect(setPlistPath(xml, "/new/bin:/usr/bin")).toBe(
      `<dict><key>PATH</key><string>/new/bin:/usr/bin</string></dict>`,
    );
  });

  it("returns input unchanged when PATH key is missing", () => {
    const xml = `<dict><key>Label</key><string>com.example</string></dict>`;
    expect(setPlistPath(xml, "/new/bin")).toBe(xml);
  });
});

describe("plistHasLocale", () => {
  it("accepts LANG or LC_ALL", () => {
    expect(plistHasLocale("<key>LANG</key><string>C.UTF-8</string>")).toBe(true);
    expect(plistHasLocale("<key>LC_ALL</key><string>C.UTF-8</string>")).toBe(true);
  });

  it("rejects a plist with no locale key", () => {
    expect(plistHasLocale("<key>PATH</key><string>/usr/bin</string>")).toBe(false);
  });
});

describe("ensurePlistLocale", () => {
  it("adds LANG after PATH at the same indentation", () => {
    const xml = [
      "    <dict>",
      "        <key>PATH</key>",
      "        <string>/usr/bin:/bin</string>",
      "        <key>HOME</key>",
      "    </dict>",
    ].join("\n");
    expect(ensurePlistLocale(xml)).toBe(
      [
        "    <dict>",
        "        <key>PATH</key>",
        "        <string>/usr/bin:/bin</string>",
        "        <key>LANG</key>",
        "        <string>C.UTF-8</string>",
        "        <key>HOME</key>",
        "    </dict>",
      ].join("\n"),
    );
  });

  it("returns input unchanged when a locale is already set", () => {
    const xml = "<key>PATH</key><string>/usr/bin</string><key>LC_ALL</key><string>en_US.UTF-8</string>";
    expect(ensurePlistLocale(xml)).toBe(xml);
  });

  it("returns input unchanged when PATH key is missing", () => {
    const xml = `<dict><key>Label</key><string>com.example</string></dict>`;
    expect(ensurePlistLocale(xml)).toBe(xml);
  });
});

describe("buildLaunchAgentPath", () => {
  it("prepends node bin and dotfiles bin before /usr/bin", () => {
    mockExistsSync.mockImplementation((p) => {
      const s = String(p);
      if (s.includes("dotfiles/bin")) return true;
      if (s === "/opt/homebrew/bin") return true;
      if (s.endsWith("/.local/bin")) return true;
      return false;
    });
    const pathValue = buildLaunchAgentPath("/home/user", "/home/user/.nvm/versions/node/v22.0.0/bin");
    expect(pathValue.startsWith("/home/user/.nvm/versions/node/v22.0.0/bin:")).toBe(true);
    expect(pathValue).toContain("/home/user/apps/tooling/dotfiles/bin");
    expect(pathValue).toContain("/usr/bin");
  });
});

describe("launchAgentPathHasRequiredPrefixes", () => {
  it("accepts PATH with node and dotfiles segments first", () => {
    mockExistsSync.mockReturnValue(true);
    const prefixes = requiredLaunchAgentPathPrefixes("/home/user");
    const pathValue = `${prefixes.join(":")}:/usr/bin:/bin`;
    expect(launchAgentPathHasRequiredPrefixes(pathValue, "/home/user")).toBe(true);
  });

  it("rejects PATH that starts with /usr/bin only", () => {
    mockExistsSync.mockReturnValue(true);
    expect(launchAgentPathHasRequiredPrefixes("/usr/bin:/bin", "/home/user")).toBe(false);
  });

  it("rejects PATH that puts the fnm default ahead of the running node", () => {
    const fnmBin = "/home/user/.local/share/fnm/node-versions/v22.1.0/installation/bin";
    const nodeBin = dirname(process.execPath);
    const dotfilesBin = "/home/user/apps/tooling/dotfiles/bin";
    mockReadFileSync.mockImplementation((p) => {
      if (String(p) === "/home/user/.node-version") return "22.1.0\n";
      throw new Error("ENOENT");
    });
    mockExistsSync.mockImplementation((p) => {
      const s = String(p);
      return s === "/home/user/.node-version" || s === fnmBin || s === dotfilesBin;
    });
    expect(launchAgentPathHasRequiredPrefixes(`${fnmBin}:${nodeBin}:${dotfilesBin}:/usr/bin`, "/home/user")).toBe(
      false,
    );
    expect(launchAgentPathHasRequiredPrefixes(`${nodeBin}:${fnmBin}:${dotfilesBin}:/usr/bin`, "/home/user")).toBe(true);
  });
});

describe("checkLaunchAgentPathDrift", () => {
  it("returns empty on non-darwin", () => {
    const original = process.platform;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      expect(checkLaunchAgentPathDrift()).toEqual([]);
    } finally {
      Object.defineProperty(process, "platform", { value: original });
    }
  });

  it("skips the check job's plist once the user turned auto-repair off (its fix would never run)", () => {
    const original = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin" });
    vi.mocked(autoRepairOptedOut).mockReturnValueOnce(true);
    mockExistsSync.mockImplementation((p) => String(p).includes("LaunchAgents"));
    mockReaddirSync.mockReturnValue(["com.agentbrew.check.plist"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockReturnValue(`<?xml version="1.0"?>
<plist><dict>
<key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string>
</dict></plist>`);

    expect(checkLaunchAgentPathDrift()).toEqual([]);
    Object.defineProperty(process, "platform", { value: original });
  });

  it("flags stale com.agentbrew.check plist missing dotfiles bin", () => {
    const original = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin" });
    mockExistsSync.mockImplementation((p) => {
      const s = String(p);
      return s.includes("LaunchAgents") || s.includes("dotfiles/bin");
    });
    mockReaddirSync.mockReturnValue(["com.agentbrew.check.plist"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockReturnValue(`<?xml version="1.0"?>
<plist><dict>
<key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string>
</dict></plist>`);

    const drift = checkLaunchAgentPathDrift();
    expect(drift.length).toBeGreaterThan(0);
    expect(drift[0]?.type).toBe("launchagent");
    expect(drift[0]?.detail).toContain(resolveDotfilesBinPath("/home/user"));
    Object.defineProperty(process, "platform", { value: original });
  });

  it("accepts a PATH rooted in the configured Dotfiles worktree", () => {
    const original = process.platform;
    const dotfilesBin = "/home/user/apps/tooling/dotfiles-applied/bin";
    Object.defineProperty(process, "platform", { value: "darwin" });
    vi.stubEnv("DOTFILES_DIR", "/home/user/apps/tooling/dotfiles-applied");
    mockExistsSync.mockImplementation((path) => {
      const value = String(path);
      return value.includes("LaunchAgents") || value === dotfilesBin;
    });
    mockReaddirSync.mockReturnValue(["com.agentbrew.check.plist"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockReturnValue(`<?xml version="1.0"?>
<plist><dict>
<key>PATH</key><string>${dotfilesBin}:${dirname(process.execPath)}:/usr/bin:/bin</string>
<key>LANG</key><string>C.UTF-8</string>
</dict></plist>`);

    try {
      expect(checkLaunchAgentPathDrift()).toEqual([]);
    } finally {
      Object.defineProperty(process, "platform", { value: original });
    }
  });

  describe("node dir comes from the plist's applied ProgramArguments", () => {
    const appliedNodeBin = "/home/user/.local/share/fnm/node-versions/v24.21.0/installation/bin";
    const plistWith = (pathValue: string) => `<?xml version="1.0"?>
<plist><dict>
<key>ProgramArguments</key>
<array>
<string>${appliedNodeBin}/node</string>
<string>/home/user/apps/tooling/agentbrew/dist/cli.js</string>
<string>fix</string>
</array>
<key>PATH</key><string>${pathValue}</string>
<key>LANG</key><string>C.UTF-8</string>
</dict></plist>`;

    const run = (pathValue: string) => {
      const original = process.platform;
      Object.defineProperty(process, "platform", { value: "darwin" });
      mockExistsSync.mockImplementation((p) => {
        const s = String(p);
        // The applied node exists; a missing one is its own drift (#356).
        return (
          s.includes("LaunchAgents") ||
          s.includes("dotfiles/bin") ||
          s === `${appliedNodeBin}/node` ||
          s.endsWith("/dist/cli.js")
        );
      });
      mockReaddirSync.mockReturnValue(["com.agentbrew.check.plist"] as unknown as ReturnType<typeof readdirSync>);
      mockReadFileSync.mockReturnValue(plistWith(pathValue));
      try {
        return checkLaunchAgentPathDrift();
      } finally {
        Object.defineProperty(process, "platform", { value: original });
      }
    };

    it("accepts the applied node dir even when the running node differs", () => {
      expect(appliedNodeBin).not.toBe(dirname(process.execPath));
      // Resolve under the same mocked filesystem that run() uses.
      mockExistsSync.mockImplementation((p) => String(p).includes("dotfiles/bin"));
      const dotfilesBin = resolveDotfilesBinPath("/home/user");
      expect(run(`${appliedNodeBin}:${dotfilesBin}:/usr/bin:/bin`)).toEqual([]);
    });

    it("still flags a PATH that lacks the applied node dir", () => {
      const dotfilesBin = resolveDotfilesBinPath("/home/user");
      const drift = run(`${dirname(process.execPath)}:${dotfilesBin}:/usr/bin:/bin`);
      expect(drift.map((d) => d.detail).join("\n")).toContain("PATH missing node");
    });
  });

  describe("a Homebrew Cellar node with the stable opt link on PATH (#441)", () => {
    const cellarNode = "/opt/homebrew/Cellar/node/26.12.1/bin/node";
    const plist = (pathValue: string) => `<?xml version="1.0"?>
<plist><dict>
<key>ProgramArguments</key>
<array>
<string>${cellarNode}</string>
<string>/home/user/apps/tooling/agentbrew/dist/cli.js</string>
</array>
<key>PATH</key><string>${pathValue}</string>
<key>LANG</key><string>en_US.UTF-8</string>
<key>AGENTBREW_MEMORY_MAINTENANCE_TRACE</key><string>1</string>
</dict></plist>`;
    const run = (pathValue: string, optNodeTarget: string) => {
      const original = process.platform;
      Object.defineProperty(process, "platform", { value: "darwin" });
      mockExistsSync.mockImplementation((p) => {
        const s = String(p);
        return s.includes("LaunchAgents") || s.includes("dotfiles/bin") || s.endsWith("/node");
      });
      vi.mocked(realpathSync).mockImplementation(((p: string) =>
        String(p) === "/opt/homebrew/opt/node/bin/node" ? optNodeTarget : String(p)) as typeof realpathSync);
      mockReaddirSync.mockReturnValue(["com.agentbrew.mcp-memory-maintain.plist"] as unknown as ReturnType<
        typeof readdirSync
      >);
      mockReadFileSync.mockReturnValue(plist(pathValue));
      try {
        return checkLaunchAgentPathDrift().map((d) => d.detail);
      } finally {
        Object.defineProperty(process, "platform", { value: original });
        vi.mocked(realpathSync).mockImplementation(((p: string) => p) as typeof realpathSync);
      }
    };

    it("is not drift when a PATH node dir resolves to the same node", () => {
      mockExistsSync.mockImplementation((p) => String(p).includes("dotfiles/bin"));
      const dotfilesBin = resolveDotfilesBinPath("/home/user");
      const details = run(`/opt/homebrew/opt/node/bin:${dotfilesBin}:/usr/bin:/bin`, cellarNode);
      expect(details.filter((d) => d.includes("PATH missing node"))).toEqual([]);
      // The Cellar program itself is Node drift since #456: an upgrade deletes it.
      expect(details).toEqual([expect.stringContaining("run agentbrew memory fix")]);
    });

    it("is still drift when the PATH node is another node", () => {
      mockExistsSync.mockImplementation((p) => String(p).includes("dotfiles/bin"));
      const dotfilesBin = resolveDotfilesBinPath("/home/user");
      const details = run(
        `/opt/homebrew/opt/node/bin:${dotfilesBin}:/usr/bin:/bin`,
        "/opt/homebrew/Cellar/node/25.0.0/bin/node",
      );
      expect(details.join("\n")).toContain("PATH missing node");
    });
  });

  it("leaves the memory daemon's fixed PATH alone but still checks its locale", () => {
    const original = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin" });
    mockExistsSync.mockImplementation((path) => String(path).includes("LaunchAgents"));
    mockReaddirSync.mockReturnValue([
      "com.agentbrew.mcp-memory.plist",
      "com.agentbrew.check.plist",
    ] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockReturnValue(`<?xml version="1.0"?>
<plist><dict>
<key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string>
</dict></plist>`);

    try {
      const details = checkLaunchAgentPathDrift().map((item) => item.detail);
      expect(details.filter((d) => d.includes("com.agentbrew.mcp-memory.plist"))).toEqual([
        "/home/user/Library/LaunchAgents/com.agentbrew.mcp-memory.plist: no LANG, so launchd runs it without a locale — run agentbrew fix",
      ]);
      expect(details.some((d) => d.includes("com.agentbrew.check.plist: PATH missing node"))).toBe(true);
    } finally {
      Object.defineProperty(process, "platform", { value: original });
    }
  });

  describe("the memory maintenance stage trace (#1089)", () => {
    const plist = (env: string) => `<?xml version="1.0"?>
<plist><dict>
<key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string>
<key>LANG</key><string>C.UTF-8</string>${env}
</dict></plist>`;
    const run = (name: string, content: string) => {
      const original = process.platform;
      Object.defineProperty(process, "platform", { value: "darwin" });
      mockExistsSync.mockImplementation((path) => String(path).includes("LaunchAgents"));
      mockReaddirSync.mockReturnValue([name] as unknown as ReturnType<typeof readdirSync>);
      mockReadFileSync.mockReturnValue(content);
      try {
        return checkLaunchAgentPathDrift().filter((item) => item.detail.includes("stage trace"));
      } finally {
        Object.defineProperty(process, "platform", { value: original });
      }
    };

    it("flags a maintenance plist written before the trace", () => {
      expect(run("com.agentbrew.mcp-memory-maintain.plist", plist(""))).toEqual([
        {
          agent: "launchagent",
          type: "memory-launchagent",
          detail:
            "/home/user/Library/LaunchAgents/com.agentbrew.mcp-memory-maintain.plist: no stage trace, so a killed run cannot show its last step — run agentbrew memory fix",
        },
      ]);
    });

    it("accepts a maintenance plist with the trace on", () => {
      const env = "\n<key>AGENTBREW_MEMORY_MAINTENANCE_TRACE</key>\n<string>1</string>";
      expect(run("com.agentbrew.mcp-memory-maintain.plist", plist(env))).toEqual([]);
    });

    it("flags a maintenance plist with the trace off", () => {
      const env = "\n<key>AGENTBREW_MEMORY_MAINTENANCE_TRACE</key>\n<string>0</string>";
      expect(run("com.agentbrew.mcp-memory-maintain.plist", plist(env))).toHaveLength(1);
    });

    it("leaves other jobs alone", () => {
      expect(run("com.agentbrew.mcp-memory.plist", plist(""))).toEqual([]);
      expect(run("com.agentbrew.check.plist", plist(""))).toEqual([]);
    });
  });

  it("flags a plist with a good PATH but no locale", () => {
    const original = process.platform;
    const dotfilesBin = "/home/user/apps/tooling/dotfiles-applied/bin";
    Object.defineProperty(process, "platform", { value: "darwin" });
    vi.stubEnv("DOTFILES_DIR", "/home/user/apps/tooling/dotfiles-applied");
    mockExistsSync.mockImplementation((path) => {
      const value = String(path);
      return value.includes("LaunchAgents") || value === dotfilesBin;
    });
    mockReaddirSync.mockReturnValue(["com.agentbrew.mcp-memory.plist"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockReturnValue(`<?xml version="1.0"?>
<plist><dict>
<key>PATH</key><string>${dotfilesBin}:${dirname(process.execPath)}:/usr/bin:/bin</string>
</dict></plist>`);

    try {
      const drift = checkLaunchAgentPathDrift();
      expect(drift).toHaveLength(1);
      expect(drift[0]?.detail).toContain("com.agentbrew.mcp-memory.plist: no LANG");
    } finally {
      Object.defineProperty(process, "platform", { value: original });
    }
  });
});
