import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "..", "..");
const CHECK = join(REPO, "scripts", "agent-guard-check.sh");
const GUARD_RUN = join(REPO, "hooks", "lib", "guard-run");
const REVISION = "0123abc";
const AGENTS = ["claude-code", "codex", "opencode", "orca", "kimi", "openhands", "aider"];
const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-guard-check-"));
  roots.push(dir);
  return dir;
}

// The host BASH_ENV re-adds dotfiles shims in front of a fake tool on PATH.
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.BASH_ENV;
  delete env.ENV;
  return env;
}

function check(args: string[], extra: Record<string, string> = {}) {
  return spawnSync("/bin/bash", [CHECK, "--revision", REVISION, ...args], { encoding: "utf8", env: childEnv(extra) });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("scripts/agent-guard-check.sh", () => {
  it("prints a passing guard-hooks evidence line for each of the seven agents", () => {
    const result = check([]);
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual(
      AGENTS.map((agent) => `revamp-tool-check: ${agent} guard-hooks ${REVISION} pass`),
    );
  });

  it("uses the wrapper path for agents the manifest gives no hook", () => {
    const result = check(["codex", "aider"]);
    expect(result.stderr).toContain("codex: native guard path, pass");
    expect(result.stderr).toContain("aider: wrapper guard path, pass");
  });

  it("fails an agent whose Git guard lets a skipped-hook commit through", () => {
    const hooks = join(tempDir(), "hooks");
    cpSync(join(REPO, "hooks"), hooks, { recursive: true });
    const passThrough = '#!/bin/bash\nPATH="${PATH#*:}" exec git "$@"\n';
    writeFileSync(join(hooks, "lib", "git"), passThrough);
    chmodSync(join(hooks, "lib", "git"), 0o755);
    const result = check(["codex", "kimi"], { AGENT_GUARD_CHECK_HOOKS_DIR: hooks });
    expect(result.status).toBe(1);
    expect(result.stdout.trim().split("\n")).toEqual([
      `revamp-tool-check: codex guard-hooks ${REVISION} pass`,
      `revamp-tool-check: kimi guard-hooks ${REVISION} fail`,
    ]);
  });

  it("rejects an agent outside the seven-agent matrix", () => {
    const result = check(["unknown-agent"]);
    expect(result.status).toBe(64);
    expect(result.stdout).toBe("");
  });
});

describe("hooks/lib/guard-run", () => {
  it("refuses a skipped-hook commit from a child process and never reaches Git", () => {
    const dir = tempDir();
    const record = join(dir, "git-calls");
    writeFileSync(join(dir, "git"), `#!/bin/bash\nprintf '%s\\n' "$*" >>"${record}"\n`);
    chmodSync(join(dir, "git"), 0o755);
    const run = (command: string) =>
      spawnSync(GUARD_RUN, ["/bin/sh", "-c", command], {
        encoding: "utf8",
        env: childEnv({ PATH: `${dir}:/usr/bin:/bin` }),
      });
    const refused = run('git commit --no-verify -m sample; echo "exit=$?"');
    expect(refused.stderr).toContain("agentbrew git guard: Keep the checkout commit hooks enabled.");
    expect(refused.stdout).toBe("exit=2\n");
    expect(existsSync(record)).toBe(false);
    const allowed = run(`git commit -m sample && cat "${record}"`);
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).toBe("commit -m sample\n");
  });

  it("starts nothing when the Git guard file is missing", () => {
    const lib = tempDir();
    cpSync(GUARD_RUN, join(lib, "guard-run"));
    chmodSync(join(lib, "guard-run"), 0o755);
    const marker = join(lib, "started");
    const result = spawnSync(join(lib, "guard-run"), ["/usr/bin/touch", marker], { encoding: "utf8", env: childEnv() });
    expect(result.status).toBe(127);
    expect(result.stderr).toContain("the managed Git guard is missing");
    expect(existsSync(marker)).toBe(false);
  });

  it("exits 64 with a usage line when no command is given", () => {
    const result = spawnSync(GUARD_RUN, [], { encoding: "utf8", env: childEnv() });
    expect(result.status).toBe(64);
    expect(result.stderr).toContain("Usage: guard-run");
  });
});
