/**
 * `src/measure/repo-rules.ts` (usage gap G26): the repos used lately, and whether
 * Codex reads all of their rules. Every repo, remote and chat here is synthetic.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const READER = join(__dirname, "repo-rules.ts");
const PROJECT = join(__dirname, "..", "..");
const hasSqlite = spawnSync("sqlite3", ["-version"]).status === 0;

const scratch = mkdtempSync(join(tmpdir(), "repo-rules-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

describe.skipIf(!hasSqlite)("repo rules reader", { timeout: 60_000 }, () => {
  const home = join(scratch, "home");
  const at = (name: string) => join(home, "apps", name);

  function repo(name: string, bytes: number, remote?: string): void {
    const url = remote ? `[remote "origin"]\n\turl = ${remote}\n` : "";
    put(join(at(name), ".git/config"), `[core]\n\tbare = false\n${url}`);
    put(join(at(name), "AGENTS.md"), "x".repeat(bytes));
  }

  function chats(rows: [folder: string, daysAgo: number][]): void {
    const db = join(home, ".agentsview/sessions.db");
    rmSync(db, { force: true });
    mkdirSync(dirname(db), { recursive: true });
    const values = rows.map(
      ([folder, days]) => `('${folder}', '', strftime('%Y-%m-%dT%H:%M:%SZ','now','-${days} days','-1 minutes'))`,
    );
    execFileSync("sqlite3", [db], {
      input: `create table sessions(cwd, start_cwd, started_at); insert into sessions values ${values.join(",")};`,
    });
  }

  const read = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", READER, ...args], {
      cwd: PROJECT,
      encoding: "utf8",
      env: { HOME: home, TMPDIR: scratch, PATH: process.env.PATH ?? "" },
    });

  beforeAll(() => {
    put(join(home, ".config/gh/hosts.yml"), "github.example.com:\n    user: Fixture-Owner\n");
    put(join(home, ".codex/AGENTS.md"), "g".repeat(10_000));
    repo("small", 1_000, "git@github.example.com:fixture-owner/small.git");
    repo("long", 40_000);
    repo("together", 30_000, "https://github.example.com/fixture-owner/together");
    repo("theirs", 40_000, "https://github.example.com/somebody/theirs.git");
    repo("old", 40_000);
    // A linked worktree of "small" counts with its main checkout.
    const gitDir = join(at("small"), ".git/worktrees/side");
    put(join(gitDir, "commondir"), "../..\n");
    put(join(at("side"), ".git"), `gitdir: ${gitDir}\n`);
    put(join(at("side"), "AGENTS.md"), "x".repeat(50_000));
    mkdirSync(join(at("long"), "nested"), { recursive: true });
    mkdirSync(join(home, "plain"), { recursive: true });
    // A copy outside the home folder, under a temp folder.
    put(join(scratch, "copy/.git/config"), "[core]\n");
    put(join(scratch, "copy/AGENTS.md"), "x".repeat(40_000));
  });

  const used: [string, number][] = [
    [at("small"), 0],
    [at("side"), 1],
    [join(at("long"), "nested"), 2],
    [at("long"), 3],
    [at("together"), 3],
    [at("theirs"), 3],
    [at("old"), 20],
    [at("removed"), 1],
    [join(home, "plain"), 1],
    [join(scratch, "copy"), 1],
  ];

  it("counts the owned repos over the limit, alone or with the global rules", () => {
    chats(used);
    const result = read();
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("2 3\n");
  });

  it("names each repo with --details and shows another owner's repo without counting it", () => {
    chats(used);
    const lines = read("--details").stdout.trim().split("\n");
    const row = (name: string) => lines.find((line) => line.endsWith(`\t${name}`))?.split("\t");
    expect(row("long")).toEqual(["over", "owned", "40000", expect.any(String), "32768", "long"]);
    expect(row("together")).toEqual(["over", "owned", "30000", "40023", "32768", "together"]);
    expect(row("theirs")?.slice(0, 2)).toEqual(["over", "other"]);
    expect(row("small")?.slice(0, 3)).toEqual(["fits", "owned", "1000"]);
    expect(row("copy")?.slice(0, 2)).toEqual(["over", "scratch"]);
    expect(row("side")).toBeUndefined();
    expect(row("old")).toBeUndefined();
    expect(lines.at(-1)).toBe("folders not found: 1");
  });

  it("fails, never reads 0, when the archive is stale or missing", () => {
    chats([[at("small"), 3]]);
    expect(read().status).toBe(1);
    rmSync(join(home, ".agentsview/sessions.db"));
    const result = read();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  });
});
