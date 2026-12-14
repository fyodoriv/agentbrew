import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureAiderReadsRules } from "./aider-read.js";

describe("ensureAiderReadsRules", () => {
  let dir: string;
  let configPath: string;
  let rulesPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aider-read-"));
    configPath = join(dir, ".aider.conf.yml");
    rulesPath = join(dir, "agentbrew", "AGENTS.md");
    mkdirSync(join(dir, "agentbrew"));
    writeFileSync(rulesPath, "# rules\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (overrides: Partial<Parameters<typeof ensureAiderReadsRules>[0]> = {}) =>
    ensureAiderReadsRules({ configPath, rulesPath, aiderOnPath: true, dryRun: false, ...overrides });

  it("creates the config with a read: entry when aider is installed and has no config", () => {
    expect(run().status).toBe("created");
    expect(readFileSync(configPath, "utf-8")).toBe(`read:\n  - ${rulesPath}\n`);
  });

  it("leaves the machine alone when aider is neither installed nor configured", () => {
    expect(run({ aiderOnPath: false }).status).toBe("absent");
    expect(() => readFileSync(configPath)).toThrow();
  });

  it("appends a read: list and keeps the owner's lines and comments", () => {
    writeFileSync(configPath, "# mine\nmodel: local/x");
    expect(run().status).toBe("added");
    expect(readFileSync(configPath, "utf-8")).toBe(`# mine\nmodel: local/x\nread:\n  - ${rulesPath}\n`);
  });

  it.each(["{model: local/x}\n", "model: local/x\n...\n"])("preserves YAML that cannot be extended: %s", (before) => {
    writeFileSync(configPath, before);
    expect(run({ dryRun: true }).status).toBe("manual");
    expect(run().status).toBe("manual");
    expect(readFileSync(configPath, "utf-8")).toBe(before);
  });

  it("is a no-op when read: already lists the rules file, as a list or a ~ scalar", () => {
    writeFileSync(configPath, `read:\n  - ${rulesPath}\n`);
    expect(run().status).toBe("listed");
    const homeRules = join(homedir(), "aider-read-test", "AGENTS.md");
    mkdirSync(join(homedir(), "aider-read-test"), { recursive: true });
    writeFileSync(homeRules, "# rules\n");
    writeFileSync(configPath, "read: ~/aider-read-test/AGENTS.md\n");
    try {
      expect(run({ rulesPath: homeRules }).status).toBe("listed");
    } finally {
      rmSync(join(homedir(), "aider-read-test"), { recursive: true, force: true });
    }
  });

  it("never rewrites an existing read: that lacks the file; it names the line to add", () => {
    const before = "read: [CONVENTIONS.md]\n";
    writeFileSync(configPath, before);
    const result = run();
    expect(result.status).toBe("manual");
    expect(result.hint).toContain(`- ${rulesPath}`);
    expect(readFileSync(configPath, "utf-8")).toBe(before);
  });

  it("reports a config it cannot parse instead of editing it", () => {
    writeFileSync(configPath, "read: [unclosed\n");
    expect(run().status).toBe("manual");
    expect(readFileSync(configPath, "utf-8")).toBe("read: [unclosed\n");
  });

  it("writes through a symlinked config so a dotfiles link stays a link", () => {
    const real = join(dir, "real.yml");
    writeFileSync(real, "model: x\n");
    symlinkSync(real, configPath);
    expect(run().status).toBe("added");
    expect(readFileSync(real, "utf-8")).toContain(`  - ${rulesPath}`);
  });

  it("skips when the rules file does not exist yet, and writes nothing in a dry run", () => {
    expect(run({ rulesPath: join(dir, "missing", "AGENTS.md") }).status).toBe("no-rules");
    expect(run({ dryRun: true }).status).toBe("created");
    expect(() => readFileSync(configPath)).toThrow();
  });
});
