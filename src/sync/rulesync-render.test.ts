import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderCommands, renderRules } from "./rulesync-render.js";

const RULES = "# Style\n\nUse strict mode.\n\n\ntrail  \n\n";
const COMMAND = '---\ndescription: Commit\nargument-hint: "[msg]"\n---\n\nRun $ARGUMENTS now.\n';
const HEADED = `# agentbrew\n\n${RULES}`;
const sources = [{ filename: "commit.md", content: COMMAND }];

const hasRulesync = (() => {
  try {
    execFileSync("rulesync", ["--version"], { stdio: "ignore", timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
})();

let bin: string;
beforeEach(() => {
  bin = mkdtempSync(join(homedir(), "fake-rulesync-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(bin, { recursive: true, force: true });
});

/** Put a `rulesync` shell script first on PATH; it runs in the render folder with the scratch HOME. */
function fakeRulesync(script: string): void {
  writeFileSync(join(bin, "rulesync"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, "rulesync"), 0o755);
  vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
}

describe("renderRules", () => {
  it("returns the marked body of each target's output, and the native text where Rulesync has no target", () => {
    fakeRulesync(
      'mkdir -p "$HOME/.claude" && sed "s/strict/RENDERED/" .rulesync/rules/agentbrew.md >"$HOME/.claude/CLAUDE.md"',
    );
    const run = renderRules(["claude-code", "firebender", "augment"], RULES);
    expect(run.failure).toBeUndefined();
    expect(run.content).toEqual(
      new Map([
        ["claude-code", HEADED.replace("strict", "RENDERED")],
        ["firebender", HEADED],
      ]),
    );
  });

  it("gives Rulesync a scratch HOME and no redirecting variables", () => {
    vi.stubEnv("CODEX_HOME", "/fixture/codex-home");
    fakeRulesync(
      '[ -z "$CODEX_HOME" ] && [ "${HOME#*agentbrew-rulesync-}" != "$HOME" ] || exit 1\nmkdir -p "$HOME/.codex" && cp .rulesync/rules/agentbrew.md "$HOME/.codex/AGENTS.md"',
    );
    expect(renderRules(["codex"], RULES).failure).toBeUndefined();
  });

  it.each([
    ["is not installed", () => vi.stubEnv("PATH", bin), "rulesync is not installed"],
    ["exits non-zero", () => fakeRulesync("exit 3"), "Command failed"],
    ["writes nothing", () => fakeRulesync("exit 0"), "rulesync wrote no .claude/CLAUDE.md"],
  ])("returns the native text and the reason when Rulesync %s", (_case, arrange, reason) => {
    arrange();
    const run = renderRules(["claude-code"], RULES);
    expect(run.content.get("claude-code")).toBe(HEADED);
    expect(run.failure).toContain(reason);
  });

  it("does not run Rulesync when no wanted agent has a target", () => {
    fakeRulesync(`touch "${bin}/ran"`);
    expect(renderRules(["firebender", "augment"], RULES).content).toEqual(new Map([["firebender", HEADED]]));
    expect(existsSync(join(bin, "ran"))).toBe(false);
  });
});

describe("renderCommands", () => {
  it("keeps CRLF line endings that Rulesync turns into LF", () => {
    fakeRulesync(
      'mkdir -p "$HOME/.claude/commands" && tr -d "\\r" <.rulesync/commands/crlf.md >"$HOME/.claude/commands/crlf.md"',
    );
    const run = renderCommands(["claude-code"], [{ filename: "crlf.md", content: "a\r\nb\r\n" }]);
    expect(run.content.get("claude-code")?.get("crlf.md")).toBe("a\r\nb\r\n");
    expect(run.failure).toBeUndefined();
  });

  it("keeps the source text and reports the reason when Rulesync fails", () => {
    fakeRulesync("exit 1");
    const run = renderCommands(["claude-code", "amp"], sources);
    expect(run.content).toEqual(new Map([["claude-code", new Map([["commit.md", COMMAND]])]]));
    expect(run.failure).toBeDefined();
  });

  it("renders nothing without commands", () => {
    expect(renderCommands(["claude-code"], []).content.size).toBe(0);
  });
});

describe.skipIf(!hasRulesync)("real rulesync", { timeout: 60_000 }, () => {
  it("renders rules and commands byte for byte", () => {
    const agents = ["claude-code", "codex", "gemini-cli", "amp", "cline", "copilot", "goose", "kilo", "roo-code"];
    const rules = renderRules(agents, RULES);
    expect(rules.failure).toBeUndefined();
    expect([...rules.content.values()]).toEqual(agents.map(() => HEADED));

    const commands = renderCommands(["claude-code"], [...sources, { filename: "plain.md", content: "  indented\n\n" }]);
    expect(commands.failure).toBeUndefined();
    expect(commands.content.get("claude-code")).toEqual(
      new Map([
        ["commit.md", COMMAND],
        ["plain.md", "  indented\n\n"],
      ]),
    );
  });
});
