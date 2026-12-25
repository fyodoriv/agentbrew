import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const repo = join(import.meta.dirname, "..");
const loader = pathToFileURL(join(repo, "node_modules/tsx/dist/loader.mjs")).href;
const { version } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
// A real spawn transpiles the whole import graph with tsx, which is slow under load.
const CLI_SPAWN_TIMEOUT_MS = 60_000;
const CLI_TEST_TIMEOUT_MS = CLI_SPAWN_TIMEOUT_MS + 5_000;
let home: string;

/** Plant a real skill folder, which no source owns, where sync would put a link. */
function plantCopy(skillsDir: string, name: string): string {
  const dir = join(home, skillsDir, name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  writeFileSync(file, `---\nname: ${name}\ndescription: an old copy\n---\nkept by hand\n`);
  return file;
}

async function statusOutput(): Promise<string> {
  const { stdout } = await run(process.execPath, ["--import", loader, join(repo, "src/cli.ts"), "status"], {
    cwd: home,
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: `${join(home, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`,
      AGENTBREW_NO_AUTO_INIT: "1",
      AGENTBREW_EVENTS: "0",
      NO_COLOR: "1",
    },
    timeout: CLI_SPAWN_TIMEOUT_MS,
  });
  return stdout;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agentbrew-shadowed-skill-"));
  const config = join(home, ".config/agentbrew");
  mkdirSync(config, { recursive: true });
  mkdirSync(join(home, "bin"));
  writeFileSync(
    join(config, "state.yaml"),
    "schemaVersion: 1\ncatalogVersion: '0.1.0'\nagents:\n  - name: claude-code\n    detected: true\n    skillsDir: ~/.claude/skills\n",
  );
  writeFileSync(
    join(config, "upgrade-check.json"),
    JSON.stringify({ checkedAt: new Date().toISOString(), latestVersion: version }),
  );
  writeFileSync(join(home, "bin/npm"), "#!/bin/sh\nprintf '/fixture-not-global\\n'\n", { mode: 0o700 });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("status with a skill copy that hides a built-in skill", () => {
  it("offers the adopt command and leaves the copy alone", { timeout: CLI_TEST_TIMEOUT_MS }, async () => {
    // review-pr is a catalog skill that agentbrew ships. No detected agent here
    // lists ~/.agents/skills, but the agent's skill folder links into it.
    const shipped = plantCopy(".agents/skills", "review-pr");
    mkdirSync(join(home, ".claude/skills"), { recursive: true });
    symlinkSync(dirname(shipped), join(home, ".claude/skills/review-pr"));
    // A skill from skill-plugins/dev, plus a folder that hides nothing.
    const builtIn = plantCopy(".claude/skills", "load-project-context");
    plantCopy(".claude/skills", "my-own-skill");
    const before = [shipped, builtIn].map((file) => readFileSync(file, "utf8"));

    const output = await statusOutput();

    expect(output).toContain("review-pr: your own copy in ~/.agents/skills hides the built-in skill");
    expect(output).toMatch(/review-pr: your own copy .* run `agentbrew install review-pr` /);
    expect(output).toContain("load-project-context: your own copy in ~/.claude/skills hides the built-in skill");
    // A rule set has this name too, so `install` would not replace the folder.
    expect(output).toMatch(/load-project-context: your own copy .* run `agentbrew sync` /);
    expect(output).not.toContain("agentbrew install load-project-context");
    // The general line must not give other advice for the same folder.
    expect(output).toMatch(/claude-code has unmanaged skill folders: my-own-skill —/);
    expect(output).not.toContain("agentbrew install my-own-skill");
    expect([shipped, builtIn].map((file) => readFileSync(file, "utf8"))).toEqual(before);
  });
});
