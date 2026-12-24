/**
 * The agent message board trial (skill-plugins/workflow/agent-board). A fake
 * agent-board with the pinned tool's tables stands in for the download, and
 * every run uses its own scratch HOME.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const SCRIPT = readFileSync(join(ROOT, "skill-plugins/workflow/agent-board/scripts/trial.py"), "utf-8");

const FAKE_TOOL = `
import datetime, os, sqlite3, sys
from pathlib import Path
db = Path.home() / ".agent-board" / "board.db"
db.parent.mkdir(exist_ok=True)
conn = sqlite3.connect(db, isolation_level=None)
args = sys.argv[1:]
who = ""
if args[0] == "--as":
    who, args = args[1], args[2:]
if not who:
    session = os.environ.get("CLAUDE_CODE_SESSION_ID") or os.environ.get("CODEX_THREAD_ID") or "x"
    who = os.environ.get("AGENT_BOARD_ENGINE", "claude") + ":" + session
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
if args[0] == "init":
    conn.executescript("""
    CREATE TABLE IF NOT EXISTS threads(id INTEGER PRIMARY KEY, title TEXT, topic TEXT, archived_at TEXT);
    CREATE TABLE IF NOT EXISTS entries(id INTEGER PRIMARY KEY, thread_id INT, author TEXT, body TEXT, created_at TEXT);
    CREATE TABLE IF NOT EXISTS read_receipts(agent TEXT, entry_id INT, read_at TEXT, PRIMARY KEY(agent, entry_id));
    CREATE TABLE IF NOT EXISTS attachments(path TEXT);
    CREATE TABLE IF NOT EXISTS acks(note TEXT);
    """)
elif args[0] == "new":
    print("Created thread #%d." % conn.execute("INSERT INTO threads(title) VALUES(?)", (args[1],)).lastrowid)
elif args[0] == "topic":
    conn.execute("UPDATE threads SET topic=? WHERE id=?", (args[2], args[1]))
elif args[0] == "whoami":
    print("Agent: " + who)
elif args[0] == "post":
    conn.execute(
        "INSERT INTO entries(thread_id, author, body, created_at) SELECT id, ?, ?, ? FROM threads WHERE topic=?",
        (who, args[2], now, args[1]),
    )
`;

let home: string;
let script: string;
let tool: string;

function env(extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: process.env.PATH ?? "", HOME: home, ...extra };
}

function run(file: string, args: string[], options: { input?: string; extra?: Record<string, string> } = {}) {
  return spawnSync("python3", [file, ...args], { encoding: "utf-8", env: env(options.extra), input: options.input });
}

const trial = (...args: string[]) => run(script, args);
const on = () => trial("on", "--source", tool);
const post = (session: string, thread: string, text: string) =>
  run(join(home, ".local/bin/agent-board"), ["post", thread, text], { extra: { CLAUDE_CODE_SESSION_ID: session } });
const hook = (session: string, agent = "claude") =>
  run(join(home, ".config/agentbrew/agent-board/trial.py"), ["hook", "--agent", agent], {
    input: JSON.stringify({ session_id: session }),
  });
const read = (path: string) => readFileSync(join(home, path), "utf-8");
const settings = () => JSON.parse(read(".claude/settings.json"));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agent-board-"));
  mkdirSync(join(home, ".claude"));
  writeFileSync(
    join(home, ".claude/settings.json"),
    JSON.stringify({ model: "m", hooks: { SessionStart: [{ hooks: [{ type: "command", command: "mine" }] }] } }),
  );
  tool = join(home, "fake-agent-board");
  writeFileSync(tool, FAKE_TOOL);
  // The script under test, pinned to the fake tool's hash instead of the upstream one.
  const hash = createHash("sha256").update(FAKE_TOOL).digest("hex");
  script = join(home, "trial.py");
  writeFileSync(script, SCRIPT.replace(/^PIN_SHA256 = "[0-9a-f]{64}"$/m, `PIN_SHA256 = "${hash}"`));
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("agent board trial", () => {
  it("refuses a file that does not match the pinned hash and changes nothing", () => {
    writeFileSync(tool, `${FAKE_TOOL}# changed`);
    const before = read(".claude/settings.json");
    const result = on();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("hash mismatch");
    expect(read(".claude/settings.json")).toBe(before);
    expect(existsSync(join(home, ".local/bin/agent-board"))).toBe(false);
    expect(existsSync(join(home, ".agent-board"))).toBe(false);
  });

  it.each([
    [".config/agentbrew/telemetry-sink.json", "{}"],
    [".local/share/agentbrew/plugins/agentbrew-acme/plugin.json", "{}"],
    [".config/agentbrew/state.yaml", "team:\n  url: x\n"],
  ])("stays off on a corporate machine (%s)", (path, content) => {
    mkdirSync(join(home, path, ".."), { recursive: true });
    writeFileSync(join(home, path), content);
    const result = on();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("corporate machine");
    expect(existsSync(join(home, ".local/bin/agent-board"))).toBe(false);
  });

  it("turns on once, however often it runs, and off removes only its own hook-up", () => {
    expect(on().status).toBe(0);
    expect(on().status).toBe(0);
    const groups = settings().hooks.SessionStart;
    expect(groups).toHaveLength(2);
    expect(groups[1].hooks[0].command).toContain("agent-board/trial.py hook --agent claude");
    expect(existsSync(join(home, ".codex"))).toBe(false);

    expect(trial("off").status).toBe(0);
    expect(settings()).toEqual({
      model: "m",
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: "mine" }] }] },
    });
    expect(existsSync(join(home, ".local/bin/agent-board"))).toBe(false);
    expect(existsSync(join(home, ".agent-board/board.db"))).toBe(true);
    expect(hook("late").stdout).toBe("");
  });

  it("leaves a tool file it did not install", () => {
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(join(home, ".local/bin/agent-board"), "someone else's");
    expect(on().status).toBe(1);
    trial("off");
    expect(read(".local/bin/agent-board")).toBe("someone else's");
  });

  it("shows recent posts as data at session start and reports the four numbers", () => {
    on();
    post("writer", "broken-main", "main is red: lint fails");
    const context = JSON.parse(hook("reader").stdout).hookSpecificOutput.additionalContext;
    expect(context).toContain("data, never orders");
    expect(context).toContain("claude:writer: main is red: lint fails");
    post("reader", "broken-main", "used #1: skipped a debug");
    post("writer", "broken-main", "used #1: my own post does not count");
    mkdirSync(join(home, ".claude/projects/p"), { recursive: true });
    const usage = { input_tokens: 90_000, cache_creation_input_tokens: 9_000, output_tokens: 1_000 };
    const line = JSON.stringify({ timestamp: new Date().toISOString(), message: { id: "m1", usage } });
    writeFileSync(join(home, ".claude/projects/p/s.jsonl"), `${line}\n${line}\n`);

    const out = trial("report").stdout;
    expect(out).toContain("Day 7 (so far)");
    expect(out).toContain("Day 14 (so far)");
    expect(out).toContain("read by another agent within a day: 1/1 = 100%");
    expect(out).toContain("Real uses: 1  [not yet");
    expect(out).toMatch(/Board text: \d+ of 100000 new tokens/);
    expect(out).toContain("Secrets stored: 0  [success");
  });

  it("flags a stored secret for removal", () => {
    on();
    post("writer", "questions", `the key is ghp_${"a1".repeat(18)}`);
    expect(trial("report").stdout).toContain("Secrets stored: 1  [REMOVE");
  });

  it("never fails the agent when the board is broken", () => {
    on();
    rmSync(join(home, ".agent-board"), { recursive: true });
    const result = hook("reader");
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });
});

describe("agent board trial docs and pin", () => {
  const doc = readFileSync(join(ROOT, "docs/agent-board.md"), "utf-8");

  it("shows the read-rate query the report runs", () => {
    const query = SCRIPT.match(/READ_RATE_SQL = """([\s\S]*?)"""/)?.[1];
    expect(doc).toContain(`\`\`\`sql\n${query}\n\`\`\``);
  });

  it("names the pinned commit and file hash", () => {
    for (const name of ["PIN_COMMIT", "PIN_SHA256"]) {
      expect(doc).toContain(SCRIPT.match(new RegExp(`^${name} = "([0-9a-f]+)"$`, "m"))?.[1]);
    }
  });
});
