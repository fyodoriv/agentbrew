import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const CLI_LIMIT_MS = 60_000;
const TEST_LIMIT_MS = CLI_LIMIT_MS + 5_000;
const url = "https://sse.example.com/sse";

it.each([
  ["mcp", "add", "demosse", "--url", url, "--transport", "sse"],
  ["mcp", "add", "demo", "--command", "demo"],
  ["mcp", "add", "demo", "--git", "./demo.git"],
  ["mcp", "setup"],
  ["install", "demosse", "--url", url, "--transport", "sse"],
  ["install", "demo", "--git", "./demo.git"],
  ["install", "demo", "--", "demo"],
  ["install", "@example/demo"],
])(
  "rejects %s %s before sync without a setup",
  (...args) => {
    const home = mkdtempSync(join(homedir(), "empty-"));
    try {
      const cli = join(import.meta.dirname, "../cli.ts");
      const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), cli, ...args], {
        cwd: home,
        env: { ...process.env, HOME: home, NO_COLOR: "1", FORCE_COLOR: "0" },
        encoding: "utf8",
        timeout: CLI_LIMIT_MS,
      });
      expect(result.error).toBeUndefined();
      const output = (result.stdout + result.stderr).trim();
      expect(result.status, output).toBe(1);
      expect(output).toBe("agentbrew not initialized. Run `agentbrew init` first.");
      expect(output).not.toMatch(/Syncing|Synced/);
      const config = join(home, ".config", "agentbrew");
      expect(existsSync(join(config, "mcp-builds"))).toBe(false);
      expect(existsSync(join(config, "mcp-repos"))).toBe(false);
      expect(existsSync(join(config, "state.yaml"))).toBe(false);
      expect(existsSync(join(config, "Agentfile.yaml"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  TEST_LIMIT_MS,
);
