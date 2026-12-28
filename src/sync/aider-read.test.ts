import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../core/logger.js";
import { saveState } from "../state.js";
import { ensureAiderReadsRules, syncAiderRead } from "./aider-read.js";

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

  // A write in place empties the file first, so a full disk would leave nothing.
  it("writes a new file and moves it into place when it adds to a read: list", () => {
    const before = "api-key: placeholder\nread:\n  - /kept.md\n";
    writeFileSync(configPath, before, { mode: 0o600 });
    const sameFile = join(dir, "same-file");
    linkSync(configPath, sameFile);

    expect(run().status).toBe("added");

    expect(readFileSync(sameFile, "utf-8")).toBe(before);
    expect(readFileSync(configPath, "utf-8")).toContain(rulesPath);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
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

  describe("chosen skills", () => {
    let handoff: string;
    let analyze: string;

    beforeEach(() => {
      handoff = join(dir, "skills", "handoff", "SKILL.md");
      analyze = join(dir, "skills", "analyze", "SKILL.md");
      for (const file of [handoff, analyze]) {
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, "---\nname: x\n---\n");
      }
    });

    it("creates the config with the rules file first, then the skills", () => {
      const result = run({ skillPaths: [handoff, analyze] });
      expect(result).toMatchObject({ status: "created", added: [rulesPath, handoff, analyze] });
      expect(readFileSync(configPath, "utf-8")).toBe(`read:\n  - ${rulesPath}\n  - ${handoff}\n  - ${analyze}\n`);
    });

    it("adds skills to an owner's block list and keeps every other line and comment", () => {
      const before = `# mine\nread:\n  - ${rulesPath} # rules\n  # keep me\n  - CONVENTIONS.md\nmodel: local/x\n`;
      writeFileSync(configPath, before);
      expect(run({ skillPaths: [handoff, analyze], dryRun: true })).toMatchObject({
        status: "added",
        added: [handoff, analyze],
      });
      expect(readFileSync(configPath, "utf-8")).toBe(before);
      expect(run({ skillPaths: [handoff, analyze] }).status).toBe("added");
      expect(readFileSync(configPath, "utf-8")).toBe(
        `# mine\nread:\n  - ${rulesPath} # rules\n  # keep me\n  - CONVENTIONS.md\n  - ${handoff}\n  - ${analyze}\nmodel: local/x\n`,
      );
      expect(run({ skillPaths: [handoff, analyze] }).status).toBe("listed");
    });

    it("adds only what is missing, to a list written at column 0", () => {
      writeFileSync(configPath, `read:\n- ${rulesPath}\n- ${handoff}\n`);
      expect(run({ skillPaths: [handoff, analyze] })).toMatchObject({ status: "added", added: [analyze] });
      expect(readFileSync(configPath, "utf-8")).toBe(`read:\n- ${rulesPath}\n- ${handoff}\n- ${analyze}\n`);
    });

    it("never rewrites a flow list or a scalar; it names the lines to add", () => {
      for (const before of [`read: [${rulesPath}]\n`, `read: ${rulesPath}\n`]) {
        writeFileSync(configPath, before);
        const result = run({ skillPaths: [handoff] });
        expect(result.status).toBe("manual");
        expect(result.hint).toContain(`- ${handoff}`);
        expect(result.hint).not.toContain(`- ${rulesPath}"`);
        expect(readFileSync(configPath, "utf-8")).toBe(before);
      }
    });

    it("reports a chosen skill that is not deployed and adds the rest", () => {
      const absent = join(dir, "skills", "nope", "SKILL.md");
      const result = run({ skillPaths: [absent, handoff] });
      expect(result).toMatchObject({ status: "created", missing: [absent] });
      expect(readFileSync(configPath, "utf-8")).not.toContain("nope");
    });
  });

  it("skips when the rules file does not exist yet, and writes nothing in a dry run", () => {
    expect(run({ rulesPath: join(dir, "missing", "AGENTS.md") }).status).toBe("no-rules");
    expect(run({ dryRun: true }).status).toBe("created");
    expect(() => readFileSync(configPath)).toThrow();
  });
});

describe("syncAiderRead with skillsOff", () => {
  const config = () => join(homedir(), ".aider.conf.yml");
  afterEach(() => rmSync(config(), { force: true }));

  it("says an off skill is off and does not ask to install it", () => {
    saveState({
      catalogVersion: "fixture",
      agents: [],
      aiderReadSkills: ["handoff"],
      skillsOff: { Handoff: "no use in 28 days" },
    });
    writeFileSync(config(), "model: local/x\n");
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      syncAiderRead({ dryRun: false, quiet: false, log: createLogger(false) });
      const warnings = warn.mock.calls.join("\n");
      expect(warnings).toContain("skill handoff is off (skillsOff)");
      expect(warnings).not.toContain("install it, then sync");
    } finally {
      warn.mockRestore();
    }
    expect(readFileSync(config(), "utf-8")).not.toContain("handoff");
  });

  it("warns about an off skill that read: already lists, and leaves the entry", () => {
    saveState({ catalogVersion: "fixture", agents: [], skillsOff: { Handoff: "no use in 28 days" } });
    const before = "read:\n  - ~/.agents/skills/handoff/SKILL.md\n";
    writeFileSync(config(), before);
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      syncAiderRead({ dryRun: false, quiet: false, log: createLogger(false) });
      expect(warn.mock.calls.join("\n")).toContain("~/.agents/skills/handoff/SKILL.md is still under read:");
    } finally {
      warn.mockRestore();
    }
    expect(readFileSync(config(), "utf-8").startsWith(before)).toBe(true);
  });
});
