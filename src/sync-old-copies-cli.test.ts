import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
/** The test runs the CLI four times. */
const TEST_TIMEOUT_MS = 4 * CLI_SPAWN_TIMEOUT_MS;
const OLD = ["grind", "review-pr", "sweep"];
const EDITED = "wrap-up";
let home: string;
let remote: string;

const skillText = (name: string, body: string) => `---\nname: ${name}\ndescription: a fixture\n---\n${body}\n`;

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** A stand-in for agentbrew's repo, with an old release and the current one of each skill. */
function makeRemote(): void {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: remote,
      env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  mkdirSync(remote);
  git("init", "-q", "-b", "main");
  for (const release of ["old release", "current release"]) {
    write(join(remote, "skill-plugins/dev/fixture-dev/SKILL.md"), skillText("fixture-dev", release));
    for (const name of [...OLD, EDITED]) {
      write(join(remote, "skill-plugins/workflow", name, "SKILL.md"), skillText(name, release));
    }
    git("add", "--", "skill-plugins");
    git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", release);
  }
}

async function cli(...args: string[]): Promise<{ code: number; stdout: string }> {
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: `${join(home, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`,
    AGENTBREW_DIR: remote,
    AGENTBREW_NO_AUTO_INIT: "1",
    AGENTBREW_EVENTS: "0",
    NO_COLOR: "1",
    // No network: every GitHub clone goes to a folder that is not there, and
    // agentbrew's own repo goes to the local fixture (the longer rule wins).
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(join(home, "nowhere")).href}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
    GIT_CONFIG_KEY_1: `url.${pathToFileURL(remote).href}.insteadOf`,
    GIT_CONFIG_VALUE_1: "https://github.com/fyodoriv/agentbrew.git",
  };
  const command = ["--import", loader, join(repo, "src/cli.ts"), ...args];
  try {
    const { stdout } = await run(process.execPath, command, { cwd: home, env, timeout: CLI_SPAWN_TIMEOUT_MS });
    return { code: 0, stdout };
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: string };
    if (typeof failed.code !== "number") throw error;
    return { code: failed.code, stdout: failed.stdout ?? "" };
  }
}

const folder = (name: string) => join(home, ".claude/skills", name);
const read = (name: string) => readFileSync(join(folder(name), "SKILL.md"), "utf8");
const sync = (...args: string[]) => cli("sync", "--only", "skills", "--no-recommended", ...args);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agentbrew-old-copies-"));
  remote = join(home, "remote");
  const config = join(home, ".config/agentbrew");
  write(
    join(config, "state.yaml"),
    "schemaVersion: 1\ncatalogVersion: '0.1.0'\nagents:\n  - name: claude-code\n    detected: true\n    skillsDir: ~/.claude/skills\n",
  );
  write(
    join(config, "upgrade-check.json"),
    JSON.stringify({ checkedAt: new Date().toISOString(), latestVersion: version }),
  );
  mkdirSync(join(home, "bin"));
  writeFileSync(join(home, "bin/npm"), "#!/bin/sh\nprintf '/fixture-not-global\\n'\n", { mode: 0o700 });
  write(join(home, ".claude/settings.json"), "{}");
  write(join(home, ".claude.json"), "{}");
  makeRemote();
  for (const name of OLD) write(join(folder(name), "SKILL.md"), skillText(name, "old release"));
  write(join(folder(EDITED), "SKILL.md"), skillText(EDITED, "old release\nkept by hand"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("sync with old copies that hide a built-in skill", () => {
  it("names all of them, repairs the released ones and keeps the edited one", {
    timeout: TEST_TIMEOUT_MS,
  }, async () => {
    const edited = read(EDITED);

    const plain = await sync();

    expect(plain.stdout).toContain(
      "4 built-in skill(s) hidden by your own copies (grind, review-pr, sweep, wrap-up): 3 out of date, 1 edited by you",
    );
    expect(plain.stdout).toContain("repair: agentbrew sync --replace-old-copies");

    // No terminal and no --yes: it says how, and changes nothing.
    const asked = await sync("--replace-old-copies");
    expect(asked.code).toBe(1);
    expect(asked.stdout).toContain("--replace-old-copies --yes");
    expect(read(OLD[0])).toContain("old release");

    const repaired = await sync("--replace-old-copies", "--yes");

    expect(repaired.stdout).toContain("wrap-up: left as it is");
    for (const name of OLD) {
      expect(lstatSync(folder(name)).isSymbolicLink()).toBe(true);
      expect(read(name)).toContain("current release");
    }
    expect(lstatSync(folder(EDITED)).isDirectory()).toBe(true);
    expect(read(EDITED)).toBe(edited);
    const backups = join(home, ".config/agentbrew/backups/skill-copies");
    const [stamp] = readdirSync(backups);
    expect(existsSync(join(backups, stamp, "claude-skills/grind/SKILL.md"))).toBe(true);
    const status = await cli("status");
    expect(status.stdout.match(/hides the built-in skill/g)).toHaveLength(1);
  });
});
