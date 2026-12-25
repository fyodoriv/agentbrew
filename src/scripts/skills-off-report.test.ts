import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Issue #2701: which skills to turn off, and who asked for one that is off.
const SCRIPT = join(import.meta.dirname, "..", "..", "scripts", "skills-off-report.mjs");
const hasSqlite = spawnSync("sqlite3", ["-version"]).status === 0;
const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

type Event = { days: number; skill?: string; tool?: string; text?: string };

function setup(menu: string[], events: Event[], off: string[] = []) {
  const home = mkdtempSync(join(tmpdir(), "skills-off-report-"));
  roots.push(home);
  for (const name of menu) mkdirSync(join(home, ".claude", "skills", name), { recursive: true });
  mkdirSync(join(home, ".agentsview"));
  mkdirSync(join(home, ".config", "agentbrew"), { recursive: true });
  if (off.length > 0) {
    const lines = off.map((name) => `  ${name}: no use in 28 days\n`).join("");
    writeFileSync(join(home, ".config", "agentbrew", "state.yaml"), `skillsOff:\n${lines}`);
  }
  const quote = (value: string | undefined) => (value === undefined ? "null" : `'${value.replaceAll("'", "''")}'`);
  const rows = events.map((event, id) => {
    const at = ago(event.days);
    const session = `insert into sessions values ('s${id}', '${at}');`;
    const message = `insert into messages values (${id}, 'user', ${quote(event.text ?? "")}, '${at}', 0, 0);`;
    const call = event.skill
      ? `insert into tool_calls values (${id}, 's${id}', ${quote(event.tool ?? "Skill")}, ${quote(event.skill)});`
      : "";
    return session + message + call;
  });
  execFileSync("sqlite3", [join(home, ".agentsview", "sessions.db")], {
    input: `create table sessions (id text, started_at text);
      create table messages (id integer, role text, content text, timestamp text, is_system integer, is_sidechain integer);
      create table tool_calls (message_id integer, session_id text, tool_name text, skill_name text);
      ${rows.join("\n")}`,
  });
  return (...args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, HOME: home } });
}

describe.skipIf(!hasSqlite)("skills-off report", () => {
  it("counts skills with no use in 28 days and drafts the list", () => {
    const run = setup(
      ["used", "read-only", "typed", "guard", "idle", "old"],
      [
        { days: 1, skill: "used" },
        { days: 2, skill: "read-only", tool: "Read" },
        { days: 3, text: "<command-message>typed</command-message>\n<command-name>/typed</command-name>" },
        { days: 40, skill: "old" },
      ],
    );
    const { stdout, status } = run("--keep", "guard");
    expect(status).toBe(0);
    expect(stdout).toContain("Menu: 6 skills. No use in 28 days: 4 (67%).");
    expect(stdout).toContain("Goal: 40% or less: not met.");
    expect(stdout.split("skillsOff:\n")[1]).toBe("  idle: no use in 28 days\n  old: no use in 28 days\n");
  });

  it("lists requests for skills that are off and names the pivot", () => {
    const run = setup(
      ["used"],
      [
        { days: 1, skill: "used" },
        { days: 2, skill: "gone" },
        { days: 3, text: "/gone-too please SECRET" },
        { days: 4, text: "what does /gone do?" },
        { days: 5, skill: "gone", tool: "Read" },
        { days: 20, skill: "gone" },
      ],
      ["gone", "gone-too"],
    );
    const { stdout } = run();
    expect(stdout).toContain("Skills that are off: 2. Requests for them in 14 days: 2.");
    expect(stdout).toContain("gone  (Skill call)");
    expect(stdout).toContain("gone-too  (typed command)");
    expect(stdout).toContain("Pivot: 2 or more requests in one week.");
    expect(stdout).not.toContain("SECRET");
  });

  it("names no pivot for two requests more than a week apart", () => {
    const run = setup(
      ["used"],
      [
        { days: 1, skill: "used" },
        { days: 2, skill: "gone" },
        { days: 12, skill: "gone" },
      ],
      ["gone"],
    );
    const { stdout } = run();
    expect(stdout).toContain("Requests for them in 14 days: 2.");
    expect(stdout).not.toContain("Pivot:");
  });

  it("drafts nothing from an empty history", () => {
    const run = setup(["used"], [{ days: 40, skill: "used" }]);
    const { status, stderr, stdout } = run();
    expect(status).toBe(2);
    expect(stderr).toContain("no session in the last 28 days");
    expect(stdout).toBe("");
  });
});
