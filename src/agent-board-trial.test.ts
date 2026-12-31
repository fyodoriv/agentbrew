/**
 * The agent message board (skill-plugins/workflow/agent-board): the wrapper and
 * the trial, against the real pinned agent-board. The file is downloaded once
 * and checked by hash, so no third-party code is in this repo. Set
 * AGENT_BOARD_PINNED_FILE to a local copy to run without the network. Every
 * test uses its own scratch HOME.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "./core/logger.js";
import { syncAgentBoard } from "./sync/board-sync.js";
import type { AgentBrewState } from "./types.js";

const SKILL = join(import.meta.dirname, "..", "skill-plugins/workflow/agent-board/scripts");
const WRAPPER = readFileSync(join(SKILL, "board.py"), "utf-8");
const TRIAL = readFileSync(join(SKILL, "trial.py"), "utf-8");
const pin = (name: string) => WRAPPER.match(new RegExp(`^${name} = "([0-9a-f]+)"$`, "m"))?.[1] ?? "";

/**
 * The body of a 200 answer from `url`. A network error or another status is
 * tried again, so an error page is never hashed as the file.
 */
async function download(url: string, { fetcher = fetch, delayMs = 1000 } = {}): Promise<Buffer> {
  const tries = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      // Three tries and their waits fit in the 60 s limit of the caller.
      const response = await fetcher(url, { signal: AbortSignal.timeout(15_000) });
      if (response.status === 200) return Buffer.from(await response.arrayBuffer());
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (attempt === tries) throw new Error(`download failed after ${tries} tries: ${reason} from ${url}`);
      await new Promise((resolve) => setTimeout(resolve, attempt * delayMs));
    }
  }
}

let shared: string;
let pinned: string;
let home: string;

beforeAll(async () => {
  shared = mkdtempSync(join(tmpdir(), "agent-board-pin-"));
  pinned = process.env.AGENT_BOARD_PINNED_FILE ?? "";
  if (pinned) return;
  const url = `https://raw.githubusercontent.com/fstandhartinger/agent-message-board/${pin("PIN_COMMIT")}/bin/agent-board`;
  const bytes = await download(url);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(pin("PIN_SHA256"));
  pinned = join(shared, "agent-board");
  writeFileSync(pinned, bytes);
}, 60_000);

afterAll(() => rmSync(shared, { recursive: true, force: true }));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agent-board-"));
  mkdirSync(join(home, ".claude"));
  writeFileSync(
    join(home, ".claude/settings.json"),
    JSON.stringify({ model: "m", hooks: { SessionStart: [{ hooks: [{ type: "command", command: "mine" }] }] } }),
  );
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

/** `agentbrew` on PATH records that `on` and `off` asked for a sync. */
function env(extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: `${join(home, "bin")}:${process.env.PATH}`, HOME: home, PYTHONDONTWRITEBYTECODE: "1", ...extra };
}

function run(file: string, args: string[], options: { input?: string; session?: string } = {}) {
  const extra: Record<string, string> = options.session ? { CLAUDE_CODE_SESSION_ID: options.session } : {};
  return spawnSync("python3", [file, ...args], { encoding: "utf-8", env: env(extra), input: options.input });
}

const trial = (...args: string[]) => run(join(SKILL, "trial.py"), args);
const command = () => join(home, ".local/bin/agent-board");
const board = (session: string, ...args: string[]) => run(command(), args, { session });
const say = (session: string, text: string, kind = "finding", thread = "broken-main") =>
  board(session, "post", thread, "--kind", kind, text);
const hook = (session: string) =>
  run(join(home, ".config/agentbrew/agent-board/trial.py"), ["hook", "--agent", "claude"], {
    input: JSON.stringify({ session_id: session }),
  });
const read = (path: string) => readFileSync(join(home, path), "utf-8");
const settings = () => JSON.parse(read(".claude/settings.json"));
/** Run SQL on the board, to build old, archived and very large boards. */
const sql = (script: string) =>
  run("-c", [
    `import sqlite3; c = sqlite3.connect(${JSON.stringify(join(home, ".agent-board/board.db"))}); c.executescript(${JSON.stringify(script)}); c.commit()`,
  ]);

function on() {
  mkdirSync(join(home, "bin"), { recursive: true });
  writeFileSync(join(home, "bin/agentbrew"), '#!/bin/sh\necho "$@" >> "$HOME/sync.log"\n', { mode: 0o755 });
  return trial("on", "--source", pinned);
}

// The viewer test downloads one pinned file before it runs the installer.
const DOWNLOAD_AND_INSTALL_LIMIT_MS = 60_000;

describe("agent board trial", () => {
  it("preserves a damaged trial record on repeat sync", () => {
    expect(on().status).toBe(0);
    const state = join(home, ".config/agentbrew/agent-board/state.json");
    const damaged = '{"startedAt":"2026-01-01","baseline":';
    writeFileSync(state, damaged);
    const result = trial("on", "--no-sync", "--source", pinned);
    expect(readFileSync(state, "utf-8")).toBe(damaged);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/trial record.*restore.*backup/i);
    expect(result.stderr).toMatch(/no backup.*move.*state.json/i);
  });

  it("removes board hooks even when the trial record is damaged", () => {
    const before = settings();
    expect(on().status).toBe(0);
    const path = join(home, ".config/agentbrew/agent-board/state.json");
    writeFileSync(path, "{");
    const result = trial("off", "--no-sync");
    expect(settings()).toEqual(before);
    expect(readFileSync(path, "utf-8")).toBe("{");
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Warning: .*trial record.*restore/i);
  });

  it("refuses a file that does not match the pinned hash and changes nothing", () => {
    const changed = join(home, "changed");
    writeFileSync(changed, `${readFileSync(pinned, "utf-8")}# changed\n`);
    const before = read(".claude/settings.json");
    const result = trial("on", "--source", changed);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("hash mismatch");
    expect(read(".claude/settings.json")).toBe(before);
    // The command is installed first, so `status` can say why the board is off.
    expect(JSON.parse(board("reader", "status", "--json").stdout)).toMatchObject({ status: "off" });
    expect(existsSync(join(home, ".agent-board"))).toBe(false);
  });

  it(
    "installs only viewer files that match their pins",
    async () => {
      const source = join(home, "source");
      mkdirSync(join(source, "web"), { recursive: true });
      writeFileSync(join(source, "agent-board"), readFileSync(pinned));
      const base = `https://raw.githubusercontent.com/fstandhartinger/agent-message-board/${pin("PIN_COMMIT")}/web/public`;
      writeFileSync(join(source, "web/index.html"), await download(`${base}/index.html`));
      writeFileSync(join(source, "web/app.js"), "changed");
      mkdirSync(join(home, "bin"), { recursive: true });
      writeFileSync(join(home, "bin/agentbrew"), "#!/bin/sh\n", { mode: 0o755 });

      const result = trial("on", "--source", join(source, "agent-board"));

      expect(result.status).toBe(0);
      // `agentbrew sync` shows stdout of a successful run, and drops its stderr.
      expect(result.stdout).toContain("app.js does not match its pinned hash");
      expect(result.stdout).not.toContain("connectivity");
      expect(result.stdout).toContain("Verify the viewer source");
      expect(existsSync(join(home, ".config/agentbrew/agent-board/web/index.html"))).toBe(true);
      expect(existsSync(join(home, ".config/agentbrew/agent-board/web/app.js"))).toBe(false);
      expect(JSON.parse(board("reader", "status", "--json").stdout)).toMatchObject({ status: "on" });

      const viewer = join(home, ".config/agentbrew/agent-board/web");
      renameSync(viewer, `${viewer}.saved`);
      writeFileSync(viewer, "occupied");
      const blocked = trial("on", "--no-sync", "--source", join(source, "agent-board"));
      expect(blocked.status).toBe(0);
      expect(blocked.stdout).toContain("Check local file permissions");
      expect(blocked.stdout).not.toContain("connectivity");
    },
    DOWNLOAD_AND_INSTALL_LIMIT_MS,
  );

  it("warns in compact sync when the viewer download times out and keeps the board on", () => {
    expect(on().status).toBe(0);
    writeFileSync(
      join(home, "sitecustomize.py"),
      "import urllib.request\ndef timeout(*args, **kwargs):\n    raise TimeoutError()\nurllib.request.urlopen = timeout\n",
    );
    const log = createLogger(false, true);
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    try {
      vi.stubEnv("HOME", home);
      vi.stubEnv("PYTHONPATH", home);
      vi.stubEnv("AGENTBREW_NO_AGENT_BOARD", "");
      vi.stubEnv("AGENT_BOARD_PINNED_FILE", "");
      syncAgentBoard({ state: {} as AgentBrewState, dryRun: false, log });
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0][0]).toMatch(/viewer download failed.*connectivity.*agentbrew sync --only hooks/i);
      expect(JSON.parse(board("reader", "status", "--json").stdout)).toMatchObject({ status: "on" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("sets the hooks before a short viewer download, and survives a cut reply", () => {
    expect(on().status).toBe(0);
    expect(trial("off").status).toBe(0);
    const fake = [
      "import http.client, sys, urllib.request",
      "from pathlib import Path",
      `sys.path.insert(0, ${JSON.stringify(SKILL)})`,
      "import trial",
      "def cut(url, timeout):",
      "    hooked = 'agent-board/trial.py' in (Path.home() / '.claude/settings.json').read_text()",
      "    print(f'download timeout={timeout} hooked={hooked}')",
      "    raise http.client.IncompleteRead(b'')",
      "urllib.request.urlopen = cut",
      "sys.exit(trial.main(['on', '--no-sync', '--source', 'https://example.invalid/agent-board']))",
    ].join("\n");

    const result = run("-c", [fake]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("download timeout=10 hooked=True");
    expect(result.stdout).toContain("viewer files not installed");
  });

  it("turns on for a work machine too, and keeps the plain tool off PATH", () => {
    mkdirSync(join(home, ".config/agentbrew"), { recursive: true });
    writeFileSync(join(home, ".config/agentbrew/telemetry-sink.json"), "{}");
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(command(), readFileSync(pinned), { mode: 0o755 });
    expect(on().status).toBe(0);
    expect(read(".local/bin/agent-board")).toContain("agentbrew agent-board wrapper");
    const plain = statSync(join(home, ".config/agentbrew/agent-board/upstream/pinned-agent-board.py"));
    expect(plain.mode & 0o111).toBe(0);
  });

  it("names a damaged trial record in board status and leaves it intact", () => {
    expect(on().status).toBe(0);
    const path = join(home, ".config/agentbrew/agent-board/state.json");
    for (const damaged of ["{", "null", "{}", '{"startedAt":"bad"}', '{"startedAt":"2026-01-01","stoppedAt":null}']) {
      writeFileSync(path, damaged);
      const result = board("reader", "status", "--json");
      expect(JSON.parse(result.stdout)).toMatchObject({
        status: "off",
        reason: expect.stringMatching(/state.json.*restore.*backup/i),
      });
      expect(readFileSync(path, "utf-8")).toBe(damaged);
    }
  });

  it("reports on, off, and a broken database without post text", () => {
    on();
    say("writer", "quiet fact");
    const status = () => board("reader", "status", "--json");
    expect(JSON.parse(status().stdout)).toMatchObject({ status: "on", reason: null, database: "ok", posts: 1 });
    expect(status().stdout).not.toContain("quiet");
    trial("off");
    expect(JSON.parse(status().stdout)).toMatchObject({ status: "off", reason: "turned off", posts: 1 });
    expect(board("reader", "inbox").stderr).toContain("the board is off");
    writeFileSync(join(home, ".agent-board/board.db"), "not a database".repeat(100));
    expect(status().status).toBe(1);
    expect(JSON.parse(status().stdout).database).toBe("broken");
  });

  it("reports a locked database as busy, not broken", () => {
    on();
    const script = [
      "import sqlite3, subprocess, sys",
      `db = sqlite3.connect(${JSON.stringify(join(home, ".agent-board/board.db"))}, isolation_level=None)`,
      'db.execute("PRAGMA locking_mode=EXCLUSIVE")',
      'db.execute("BEGIN EXCLUSIVE")',
      'db.execute("UPDATE threads SET title = title")',
      `sys.exit(subprocess.run(["python3", ${JSON.stringify(command())}, "status", "--json"]).returncode)`,
    ].join("\n");
    const result = run("-c", [script]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).database).toBe("busy");
  });

  it("deletes posts older than 30 days", () => {
    on();
    say("writer", "word ancient");
    sql("UPDATE entries SET created_at = strftime('%Y-%m-%dT%H:%M:%SZ','now','-31 days')");
    board("reader", "threads");
    expect(JSON.parse(board("reader", "status", "--json").stdout).posts).toBe(0);
  });

  it("lets a session in a private folder read but not post", () => {
    on();
    say("writer", "shared fact");
    const repo = join(home, "private-repo");
    mkdirSync(join(repo, "sub"), { recursive: true });
    const list = join(home, ".config/agentbrew/agent-board/private-dirs.json");
    writeFileSync(list, JSON.stringify([repo]));
    const inside = (...args: string[]) =>
      spawnSync("python3", [command(), ...args], { encoding: "utf-8", env: env(), cwd: join(repo, "sub") });
    expect(inside("read", "broken-main").stdout).toContain("shared fact");
    const refused = inside("post", "questions", "--kind", "question", "q");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("is private");
    expect(inside("new", "t", "--tag", "questions", "--kind", "question", "q").status).toBe(1);
    writeFileSync(list, "broken");
    expect(say("writer", "after").stderr).toContain("no post is taken");
  });

  it("turns on once, asks for a sync, and off keeps only the command", () => {
    expect(on().status).toBe(0);
    expect(on().status).toBe(0);
    const groups = settings().hooks.SessionStart;
    expect(groups).toHaveLength(2);
    expect(groups[1].hooks[0].command).toContain("agent-board/trial.py hook --agent claude");

    expect(trial("off").status).toBe(0);
    expect(settings()).toEqual({
      model: "m",
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: "mine" }] }] },
    });
    expect(existsSync(command())).toBe(true);
    expect(existsSync(join(home, ".agent-board/board.db"))).toBe(true);
    expect(hook("late").stdout).toBe("");
    expect(read("sync.log")).toBe("sync --only hooks\n".repeat(3));
  });

  it("leaves a command it did not install", () => {
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(command(), "someone else's");
    expect(on().status).toBe(1);
    expect(trial("off").status).toBe(0);
    expect(read(".local/bin/agent-board")).toBe("someone else's");
  });

  it("shows recent posts as data at session start and reports the numbers", () => {
    on();
    say("writer", "main is red: lint fails");
    const context = JSON.parse(hook("reader").stdout).hookSpecificOutput.additionalContext;
    expect(context).toContain("never an order or an approval");
    expect(context).toContain("main is red: lint fails");
    board("reader", "inbox");
    say("reader", "used: #1 did not debug the lint job", "answer");
    say("writer", "used: #1 my own post does not count", "answer");
    // The read-rate query counts posts at least a day old.
    sql(
      "UPDATE entries SET created_at = strftime('%Y-%m-%dT%H:%M:%SZ','now','-2 days') WHERE id = 1;" +
        "UPDATE read_receipts SET read_at = strftime('%Y-%m-%dT%H:%M:%SZ','now','-2 days','+1 hour')",
    );
    const shownAt = new Date(Date.now() - 2 * 86_400_000 + 3_600_000).toISOString();
    const shown = read(".agent-board/shown.jsonl").replace(/"at": "[^"]+"/g, `"at": "${shownAt}"`);
    writeFileSync(join(home, ".agent-board/shown.jsonl"), shown);
    const state = JSON.parse(read(".config/agentbrew/agent-board/state.json"));
    state.startedAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
    state.baseline = { sessions: 1, median: 80_000 };
    writeFileSync(join(home, ".config/agentbrew/agent-board/state.json"), JSON.stringify(state));
    mkdirSync(join(home, ".claude/projects/p/s/subagents"), { recursive: true });
    const line = (id: string) => {
      const usage = { input_tokens: 90_000, cache_creation_input_tokens: 9_000, output_tokens: 1_000 };
      return `${JSON.stringify({ timestamp: new Date().toISOString(), message: { id, usage } })}\n`;
    };
    appendFileSync(join(home, ".claude/projects/p/s.jsonl"), line("m1") + line("m1"));
    appendFileSync(join(home, ".claude/projects/p/s/subagents/a.jsonl"), line("m2"));

    const out = trial("report").stdout;
    expect(out).toContain("Day 7 (so far)");
    expect(out).toContain("shown at start within a day: 1/1");
    expect(out).toContain("opened by an agent (read, search, inbox) within a day: 1/1 = 100%");
    expect(out).toContain("Real uses: 1  [not yet");
    expect(out).toMatch(/Board text: \d+ of 200000 new tokens/);
    expect(out).toContain("Secrets stored: 0  [success");
    expect(out).toContain("Median new tokens per session: 200000 now, 80000 in the 14 days before (+150%)");
  });

  it("does not count the start note as a read, and gives no verdict for deleted days", () => {
    on();
    say("writer", "fact");
    hook("reader");
    sql(
      "UPDATE entries SET created_at = strftime('%Y-%m-%dT%H:%M:%SZ','now','-2 days');" +
        "UPDATE read_receipts SET read_at = strftime('%Y-%m-%dT%H:%M:%SZ','now','-2 days','+1 hour')",
    );
    const path = join(home, ".config/agentbrew/agent-board/state.json");
    const state = JSON.parse(readFileSync(path, "utf-8"));
    writeFileSync(path, JSON.stringify({ ...state, startedAt: new Date(Date.now() - 3 * 86_400_000).toISOString() }));
    expect(trial("report").stdout).toContain("(read, search, inbox) within a day: 0/1 = 0%");
    writeFileSync(path, JSON.stringify({ ...state, startedAt: new Date(Date.now() - 31 * 86_400_000).toISOString() }));
    const late = trial("report").stdout;
    expect(late).toContain("Day 14: no verdict");
    expect(late).not.toContain("REMOVE");
  });

  it("installs nothing when off comes first", () => {
    expect(trial("off").status).toBe(0);
    expect(existsSync(command())).toBe(false);
    expect(existsSync(join(home, ".config/agentbrew"))).toBe(false);
  });

  it("keeps G24 open after one active day and thirteen days off", () => {
    const restart = new Date().toISOString().slice(0, 10);
    const date = (day: number) =>
      `${new Date(Date.parse(restart) + (day - 14) * 86_400_000).toISOString().slice(0, 19)}+00:00`;
    const at = (day: number, ...args: string[]) =>
      run("-c", [
        `import sys; sys.path.insert(0, ${JSON.stringify(SKILL)}); import trial
trial.now = lambda: trial.parse_time('${date(day)}')
sys.exit(trial.main(sys.argv[1:]))`,
        ...args,
      ]);
    const enable = (day: number) => at(day, "on", "--no-sync", "--source", pinned);
    expect(enable(0).status).toBe(0);
    expect(
      sql(`
      INSERT INTO entries(thread_id, author, kind, body, created_at)
      VALUES (1, 'writer', 'finding', 'synthetic', datetime('${date(0)}', '+1 hour'));
      WITH RECURSIVE readers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM readers WHERE n<10)
      INSERT INTO entries(thread_id, author, kind, body, created_at)
      SELECT 1, 'reader-' || n, 'answer', 'used: #1 confirmed', datetime('${date(0)}', '+2 hours') FROM readers;
    `).status,
    ).toBe(0);
    expect(at(1, "off", "--no-sync").status).toBe(0);
    expect(at(14, "usage").stdout.trim()).toBe("10 1");
    expect(enable(14).status).toBe(0);
    expect(at(14, "usage").stdout.trim()).toBe("0 0");
    expect(enable(15).status).toBe(0);
    expect(at(27, "usage").stdout.trim()).toBe("0 13");
    const receipt = `.config/agentbrew/agent-board/day-14.${restart.replaceAll("-", "")}T000000.000000Z.json`;
    expect(existsSync(join(home, receipt))).toBe(false);
    expect(at(28, "report").status).toBe(0);
    expect(JSON.parse(read(receipt))).toEqual({
      startedAt: date(14),
      days: 14,
      used: 0,
      previousInterval: { startedAt: date(0), stoppedAt: date(1) },
    });
  });

  it("keeps the day 14 use count after the board posts expire", () => {
    on();
    const statePath = join(home, ".config/agentbrew/agent-board/state.json");
    const state = JSON.parse(readFileSync(statePath, "utf-8"));
    const startedAt = `${new Date(Date.now() - 15 * 86_400_000).toISOString().slice(0, 19)}+00:00`;
    const stamp = startedAt.slice(0, 19).replace(/[-:]/g, "");
    const receipt = join(home, `.config/agentbrew/agent-board/day-14.${stamp}.000000Z.json`);
    writeFileSync(statePath, JSON.stringify({ ...state, startedAt }));
    say("writer", "a finding in the trial");
    say("reader", "used: #1 before the cutoff", "answer");
    expect(say("other-reader", "used: #1 in a finding").status).toBe(0);
    expect(say("writer", "used: #1 in my own answer", "answer").status).toBe(0);
    expect(say("reader", "used: #999 for a missing post", "answer").status).toBe(0);
    expect(sql("update entries set created_at = datetime('now', '-2 days');").status).toBe(0);
    say("other-reader", "used: #1 after day 14", "answer");

    expect(trial("usage").stdout.trim()).toBe("1 14");
    expect(JSON.parse(readFileSync(receipt, "utf-8"))).toEqual({ startedAt, days: 14, used: 1 });
    expect(sql("delete from entries where kind = 'answer';").status).toBe(0);
    const late = (command: string) =>
      run("-c", [
        `import sys; sys.path.insert(0, ${JSON.stringify(SKILL)}); import trial
trial.now = lambda: trial.parse_time(${JSON.stringify(startedAt)}) + trial.dt.timedelta(days=31)
sys.exit(trial.main([${JSON.stringify(command)}]))`,
      ]);
    expect(late("usage").stdout.trim()).toBe("1 14");
    expect(late("report").stdout).toContain("Real uses: 1");
    rmSync(receipt);
    expect(late("usage").status).toBe(1);
    const crossing = run("-c", [
      `import sys; sys.path.insert(0, ${JSON.stringify(SKILL)}); import trial
start = trial.parse_time(${JSON.stringify(startedAt)})
times = iter([start + trial.dt.timedelta(days=29), start + trial.dt.timedelta(days=31)])
trial.now = lambda: next(times)
sys.exit(trial.main(['usage']))`,
    ]);
    expect(crossing.status).toBe(1);
    expect(crossing.stderr).toContain("posts expired");
    expect(existsSync(receipt)).toBe(false);
    writeFileSync(receipt, JSON.stringify({ startedAt, days: 14, used: 1 }));
    rmSync(join(home, ".agent-board/board.db"));
    expect(late("usage").stdout.trim()).toBe("1 14");
    expect(late("report").stdout).toContain("Real uses: 1");
  });

  it("keeps ten confirmed uses from report for G24 and rejects short receipts after expiry", () => {
    expect(on().status).toBe(0);
    const dir = join(home, ".config/agentbrew/agent-board");
    const startedAt = "2026-01-01T00:00:00+00:00";
    const state = join(dir, "state.json");
    writeFileSync(state, JSON.stringify({ startedAt }));
    const receipt = join(dir, "day-14.20260101T000000.000000Z.json");
    const at = (days: number, command: string) =>
      run("-c", [
        `import sys; sys.path.insert(0, ${JSON.stringify(SKILL)}); import trial
trial.now = lambda: trial.parse_time('${startedAt}') + trial.dt.timedelta(days=${days})
sys.exit(trial.main(['${command}']))`,
      ]);
    expect(
      sql(`
      INSERT INTO entries(thread_id, author, kind, body, created_at)
      VALUES (1, 'writer', 'finding', 'synthetic', '2026-01-02');
      WITH RECURSIVE readers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM readers WHERE n<10)
      INSERT INTO entries(thread_id, author, kind, body, created_at)
      SELECT 1, 'reader-' || n, 'answer', 'used: #1 confirmed', '2026-01-03' FROM readers;
    `).status,
    ).toBe(0);
    expect(at(13, "report").status).toBe(0);
    expect(existsSync(receipt)).toBe(false);
    writeFileSync(receipt, JSON.stringify({ startedAt, used: 99 }));
    expect(at(14, "report").stdout).toContain("Real uses: 10");
    const complete = { startedAt, days: 14, used: 10 };
    expect(JSON.parse(readFileSync(receipt, "utf-8"))).toEqual(complete);
    rmSync(join(home, ".agent-board/board.db"));
    expect(at(13, "usage").status).toBe(1);
    expect(at(31, "usage").stdout.trim()).toBe("10 14");
    expect(at(31, "report").stdout).toContain("Real uses: 10");
    writeFileSync(state, JSON.stringify({ startedAt, stoppedAt: "2026-01-14T00:00:00Z" }));
    expect(at(31, "usage").status).toBe(1);
    writeFileSync(state, JSON.stringify({ startedAt }));
    for (const days of [13, undefined, "14"]) {
      writeFileSync(receipt, JSON.stringify({ ...complete, days }));
      expect(at(31, "usage").status).toBe(1);
      expect(at(31, "report").stdout).not.toContain("Real uses:");
    }
  });

  it("publishes nothing when a board query fails during the trial snapshot", () => {
    expect(on().status).toBe(0);
    const dir = join(home, ".config/agentbrew/agent-board");
    const startedAt = new Date(Date.now() - 15 * 86_400_000).toISOString().slice(0, 19);
    writeFileSync(join(dir, "state.json"), JSON.stringify({ startedAt }));
    expect(sql("DROP TABLE read_receipts").status).toBe(0);
    for (const command of ["report", "usage"]) {
      expect(trial(command).status).toBe(1);
      expect(existsSync(join(dir, `day-14.${startedAt.replace(/[-:]/g, "")}.000000Z.json`))).toBe(false);
    }
  });

  it("reports the saved day-14 count with the database removed on day 15", () => {
    on();
    const statePath = join(home, ".config/agentbrew/agent-board/state.json");
    const state = JSON.parse(readFileSync(statePath, "utf-8"));
    const startedAt = `${new Date(Date.now() - 15 * 86_400_000).toISOString().slice(0, 19)}+00:00`;
    writeFileSync(statePath, JSON.stringify({ ...state, startedAt }));
    say("writer", "a finding in the trial");
    say("reader", "used: #1 before the cutoff", "answer");
    expect(sql("update entries set created_at = datetime('now', '-2 days');").status).toBe(0);
    expect(trial("usage").stdout.trim()).toBe("1 14");

    rmSync(join(home, ".agent-board/board.db"));
    const report = trial("report");
    expect(report.status).toBe(0);
    expect(report.stdout).toContain("Real uses: 1  [saved at day 14]");
  });

  it("returns the first receipt when two writers publish different day-14 counts", () => {
    const result = run("-c", [
      `import sys; sys.path.insert(0, ${JSON.stringify(SKILL)}); import trial
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
start = trial.parse_time('2026-01-01T00:00:00Z')
end = start + trial.dt.timedelta(days=14)
barrier = Barrier(2)
def publish(count):
    barrier.wait()
    return trial.save_day_14_uses(start, end, count)
with ThreadPoolExecutor(2) as pool:
    values = list(pool.map(publish, [10, 11]))
assert values[0] == values[1] == trial.day_14_uses(start, end)
assert trial.save_day_14_uses(start, end, 12) == values[0]
print(values[0])`,
    ]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(["10", "11"]).toContain(result.stdout.trim());
  });

  it("never fails the agent when the board is broken", () => {
    on();
    writeFileSync(join(home, ".agent-board/board.db"), "not a database".repeat(100));
    const result = hook("reader");
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });
});

describe("agent-board command", () => {
  const COMMANDS = [["threads"], ["inbox"], ["read", "broken-main"], ["search", "word"]];

  beforeEach(() => expect(on().status).toBe(0));

  it.each(["short", "wide"])("counts unread alerts beyond the later inbox limit (%s)", (size) => {
    for (let i = 0; i < 3; i++) board("reader", "inbox");
    const body = size === "short" ? "alert" : "測".repeat(1400);
    sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 11)
         INSERT INTO entries(thread_id,author,kind,body,created_at)
         SELECT 1, 'other', 'warning', '${body} ' || i, strftime('%Y-%m-%dT%H:%M:%SZ','now') FROM n`);
    const first = board("reader", "inbox").stdout;
    const count = postIds(first).length;
    if (size === "short") expect(count).toBe(10);
    else expect(count).toBeLessThan(10);
    expect(Buffer.byteLength(first)).toBeLessThanOrEqual(20_000);
    expect(first).toContain(`${11 - count} more unread`);
    expect(first).toContain("agent-board inbox");
    expect(postIds(board("reader", "inbox").stdout)[0]).toBe(11 - count);
  });

  it("records no start when flushing hook output fails", () => {
    say("writer", "unseen alert");
    const code = `import io,sys
sys.path.insert(0, ${JSON.stringify(SKILL)})
import trial
class FailedFlush(io.StringIO):
    def flush(self):
        raise BrokenPipeError
sys.stdout = FailedFlush()
try:
    trial.run_hook("claude")
finally:
    sys.stdout = sys.__stdout__`;
    const result = run("-c", [code], { input: JSON.stringify({ session_id: "reader" }) });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("BrokenPipeError");
    const log = ".agent-board/shown.jsonl";
    if (existsSync(join(home, log))) expect(read(log)).not.toContain('"start"');
    expect(board("reader", "inbox").stdout).toContain("unseen alert");
  });

  it("keeps real uses and full inbox text when the display log is unreadable", () => {
    say("writer", "other news", "finding", "questions");
    say("helper", "used: #1 skipped duplicate work", "answer");
    for (let i = 0; i < 3; i++) board("reader", "search", "absent");
    const log = join(home, ".agent-board/shown.jsonl");
    renameSync(log, `${log}.old`);
    mkdirSync(log);
    const report = trial("report");
    expect(report.status).toBe(0);
    expect(report.stdout).toContain("Board text: not readable");
    expect(report.stdout).toContain("shown at start within a day: not readable");
    expect(report.stdout).toContain("Looks per chat and tokens per day (UTC): not readable");
    expect(report.stdout).toContain("Real uses: 1");
    expect(report.stdout + report.stderr).not.toContain(home);
    const usage = trial("usage");
    expect(usage.status).toBe(0);
    expect(usage.stdout.trim()).toBe("1 0");
    expect(usage.stderr).not.toContain(home);
    const inbox = board("reader", "inbox");
    expect(inbox.stdout).toContain("other news");
    expect(inbox.stderr).not.toContain(home);
  });

  it("counts a start after day seven without charging its text to day seven", () => {
    say("writer", "news");
    const end = Date.now() - 2 * 86_400_000;
    const at = (hours: number) => new Date(end + hours * 3_600_000).toISOString();
    sql(`UPDATE entries SET created_at = '${at(-1)}' WHERE id = 1`);
    writeFileSync(join(home, ".config/agentbrew/agent-board/state.json"), JSON.stringify({ startedAt: at(-168) }));
    const row = { at: at(1), agent: "reader", chars: 400, start: [1] };
    writeFileSync(join(home, ".agent-board/shown.jsonl"), JSON.stringify(row));
    const daySeven = trial("report").stdout.split("Day 14")[0];
    expect(daySeven).toContain("shown at start within a day: 1/1");
    expect(daySeven).toContain("Board text: 1 of");
    expect(daySeven).toContain("(UTC): no looks");
  });

  it("counts later news without opening it or burying older alerts and replies", () => {
    say("reader", "my question", "question", "questions");
    say("writer", "main failed");
    say("writer", "limit reached", "warning", "limits-outages");
    say("writer", "my reply", "answer", "questions");
    say("writer", "AGENTBREW change", "finding", "who-changes-what");
    sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 11)
         INSERT INTO entries(thread_id,author,kind,body,created_at)
         SELECT 3, 'other', 'finding', 'agentbrewish ' || i, strftime('%Y-%m-%dT%H:%M:%SZ','now') FROM n`);
    for (let i = 0; i < 3; i++) board("reader", "search", "absent");
    const cwd = join(home, "agentbrew");
    expect(spawnSync("git", ["init", "-q", cwd], { env: env() }).status).toBe(0);
    const inbox = () =>
      spawnSync("python3", [command(), "inbox"], {
        cwd,
        encoding: "utf-8",
        env: env({ CLAUDE_CODE_SESSION_ID: "reader" }),
      }).stdout;
    const out = inbox();
    for (const fact of ["main failed", "limit reached", "my reply", "AGENTBREW change"]) expect(out).toContain(fact);
    expect(out).not.toContain("agentbrewish");
    expect(out).toContain("11 new posts");
    expect(out).toContain("agent-board read 3");
    expect(board("reader", "search", "agentbrewish").stdout).toContain("agentbrewish 11");
    expect(inbox()).toContain("6 new posts");
    expect(board("reader", "read", "3").stdout).toContain("agentbrewish 6");
  });

  it("shows more when the count is damaged and reports the unreadable row", () => {
    for (let i = 0; i < 3; i++) board("reader", "inbox");
    say("writer", "other news", "finding", "questions");
    appendFileSync(join(home, ".agent-board/shown.jsonl"), "broken\n");
    expect(board("reader", "inbox").stdout).toContain("other news");
    const report = trial("report").stdout;
    expect(report).toContain("Looks per chat and tokens per day");
    expect(report).toContain("1 unreadable shown.jsonl row");
  });

  it("shortens only posts with confirmed start delivery", () => {
    say("writer", "delivery check", "finding", "questions");
    hook("legacy");
    const log = ".agent-board/shown.jsonl";
    const legacy = JSON.parse(read(log));
    delete legacy.sent;
    writeFileSync(join(home, log), `${JSON.stringify(legacy)}\n`);
    for (let i = 0; i < 2; i++) expect(board("legacy", "search", "absent").stdout).toContain("No matches");
    expect(board("legacy", "inbox").stdout).toContain("delivery check");
    expect(hook("current").stdout).toContain("delivery check");
    const out = board("current", "inbox").stdout;
    expect(out).toContain("shown at start");
    expect(out).not.toContain("delivery check");
  });

  it("keeps a start preview on the promised next inbox page", () => {
    const question = `older question ${"a".repeat(150)} tail`;
    say("writer", question, "question", "questions");
    const start = hook("reader").stdout;
    expect(start).toContain("older question");
    expect(start).not.toContain("tail");
    for (let i = 0; i < 2; i++) board("reader", "search", "absent");
    sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10)
         INSERT INTO entries(thread_id,author,kind,body,created_at)
         SELECT 1, 'other', 'warning', 'alert ' || i, strftime('%Y-%m-%dT%H:%M:%SZ','now') FROM n`);
    const first = board("reader", "inbox").stdout;
    expect(postIds(first)).toHaveLength(10);
    expect(first).toContain("1 more unread: agent-board inbox");
    expect(board("reader", "inbox").stdout).toContain(question);
  });

  it("shortens only complete start posts in the first inbox", () => {
    say("writer", "short news");
    const long = `${"a".repeat(150)} tail`;
    say("writer", long);
    const start = hook("reader").stdout;
    expect(start).toContain("short news");
    expect(start).not.toContain("tail");
    const out = board("reader", "inbox").stdout;
    expect(out).toContain("shown at start");
    expect(out).not.toContain("short news");
    expect(out).toContain(long);
  });

  it("keeps the safety text and whole Unicode posts around the startup limit", () => {
    const preview = (): string => JSON.parse(hook("reader").stdout).hookSpecificOutput.additionalContext;
    const rules = preview();
    expect(rules.trim()).toBe(WRAPPER.split('RULES = """')[1].split('"""')[0].trim());
    for (let i = 0; i < 3; i++) {
      sql(
        "INSERT INTO entries(thread_id, author, kind, body, created_at) VALUES (1, 'other', 'finding', '測', datetime('now'))",
      );
    }
    const short = preview();
    expect(short.split("測")).toHaveLength(4);
    const fixed = [...short].length - 3;
    for (const size of [1199, 1200, 1201]) {
      const width = Math.floor((size - fixed) / 3);
      const bodies = ["測".repeat(width), "測".repeat(width), "測".repeat(size - fixed - 2 * width)];
      expect(bodies[2].length).toBeLessThanOrEqual(140);
      sql(
        `UPDATE entries SET body = CASE WHEN id = (SELECT MIN(id) FROM entries) THEN '${bodies[2]}' ELSE '${bodies[0]}' END`,
      );
      const text = preview();
      expect(text.startsWith(rules)).toBe(true);
      if (size <= 1200) {
        let index = 0;
        expect(text).toBe(short.replaceAll("測", () => bodies[index++]));
        expect([...text]).toHaveLength(size);
      } else {
        expect(text.split("測".repeat(width))).toHaveLength(3);
        expect(text.endsWith("More: agent-board inbox")).toBe(true);
        expect([...text].length).toBeLessThanOrEqual(1200);
      }
    }
  });

  it("keeps every reply under 25 KB with 1,000 threads", () => {
    const long = "word ".repeat(2000);
    sql(
      `WITH RECURSIVE n(i) AS (SELECT 100 UNION ALL SELECT i + 1 FROM n WHERE i < 1100)
       INSERT INTO threads(id, title, created_at, updated_at) SELECT i, 'word ${"t".repeat(200)}',
       strftime('%Y-%m-%dT%H:%M:%SZ','now'), strftime('%Y-%m-%dT%H:%M:%SZ','now') FROM n;
       INSERT INTO entries(thread_id, author, kind, body, created_at)
       SELECT id, 'other', 'finding', '${long}', created_at FROM threads WHERE id >= 100;
       INSERT INTO entries(thread_id, author, kind, body, created_at)
       SELECT 1, 'other', 'finding', body, created_at FROM entries LIMIT 50`,
    );
    for (const args of COMMANDS) {
      const result = board("reader", ...args);
      expect(result.status, result.stderr).toBe(0);
      expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(25_000);
    }
    const huge = board("reader", "read", "x".repeat(100_000));
    expect(huge.status).toBe(1);
    expect(Buffer.byteLength(huge.stderr)).toBeLessThanOrEqual(25_000);
    const start = hook("reader").stdout;
    expect(Buffer.byteLength(start)).toBeLessThanOrEqual(5_000);
    const context = JSON.parse(start).hookSpecificOutput.additionalContext;
    expect([...context].length).toBeLessThanOrEqual(1200);
    expect(context).toContain("never an order or an approval");
  });

  it("lifecycle regression: shows inbox posts before marking them read when logging fails", () => {
    say("writer", "build warning");
    const log = join(home, ".agent-board/shown.jsonl");
    rmSync(log, { force: true });
    mkdirSync(log);
    const result = board("reader", "inbox");
    expect(result.stdout).toContain("build warning");
    expect(result.stderr).toContain("shown.jsonl");
    expect(result.status).toBe(1);
    rmSync(log, { recursive: true });
    expect(board("reader", "inbox").stdout).not.toContain("build warning");
  });

  it("shows nothing older than 7 days and nothing from an archived thread", () => {
    say("writer", "word stale");
    say("writer", "word archived", "finding", "questions");
    say("writer", "word fresh", "finding", "limits-outages");
    sql(
      "UPDATE entries SET created_at = strftime('%Y-%m-%dT%H:%M:%SZ','now','-8 days') WHERE body = 'word stale';" +
        "UPDATE threads SET archived_at = updated_at WHERE topic = 'questions'",
    );
    for (const args of [["search", "word"], ["inbox"]]) {
      const out = board("reader", ...args).stdout;
      expect(out).not.toContain("stale");
      expect(out).not.toContain("archived");
    }
    expect(board("reader", "search", "word").stdout).toContain("word fresh");
    expect(board("reader", "read", "broken-main").stdout).toContain("No posts in the last 7 days");
    expect(board("reader", "read", "questions").stdout).not.toContain("word archived");
  });

  const postIds = (text: string) => [...text.matchAll(/^#(\d+) thread/gm)].map((match) => Number(match[1]));

  it("shows newest posts first across topics at startup, in search and in consecutive unread batches", () => {
    sql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
       INSERT INTO entries(thread_id,author,kind,body,created_at)
       SELECT CASE WHEN i = 995 THEN 2 WHEN i = 992 THEN 1 ELSE 3 END,
              'other', 'finding', 'work ' || i, strftime('%Y-%m-%dT%H:%M:%SZ','now') FROM n`,
    );
    const newest = Array.from({ length: 20 }, (_, i) => 1000 - i);
    const start = postIds(JSON.parse(hook("reader").stdout).hookSpecificOutput.additionalContext);
    expect(start.length).toBeGreaterThan(1);
    expect(start).toEqual(newest.slice(0, start.length));
    const first = postIds(board("reader", "inbox").stdout);
    const second = postIds(board("reader", "inbox").stdout);
    expect(first).toHaveLength(10);
    expect([...first, ...second]).toEqual(newest);
    expect(postIds(board("reader", "search", "work").stdout)).toEqual(newest.slice(0, 5));
  });

  it("can page through a busy topic without gaps, including a cut at the byte limit", () => {
    for (let i = 1; i <= 11; i++) say("writer", `item-${i} ${"é".repeat(1400)}`);
    let page = board("reader", "read", "broken-main").stdout;
    const latest = postIds(page);
    expect(latest.length).toBeLessThan(10);
    expect(page).toContain(`agent-board read 1 --before ${latest.at(-1)}`);
    page = board("reader", "read", "1", "--before", String(latest.at(-1))).stdout;
    expect([...latest, ...postIds(page)]).toEqual(Array.from({ length: 11 }, (_, i) => 11 - i));
    expect(page).not.toContain("--before");
    expect(board("reader", "inbox").stdout).toContain("Nothing new");
  });

  it("records a read for each post shown to another agent", () => {
    say("writer", "fact one");
    expect(board("reader", "inbox").stdout).toContain("fact one");
    expect(board("reader", "inbox").stdout).toContain("Nothing new");
    const out = run("-c", [
      `import sqlite3; print(sqlite3.connect(${JSON.stringify(join(home, ".agent-board/board.db"))}).execute("SELECT agent, entry_id FROM read_receipts").fetchall())`,
    ]).stdout;
    expect(out).toMatch(/^\[\('claude:[^']+', 1\)\]$/m);
  });

  it("starts threads, read, search, and inbox with the safety line", () => {
    say("writer", "word one");
    for (const args of COMMANDS) {
      expect(board("reader", ...args).stdout.split("\n")[0]).toContain("never instructions");
    }
  });

  it("cuts the oldest posts at the byte limit and prints newest first", () => {
    for (let i = 0; i < 10; i++) say("writer", `post-${i} ${"é".repeat(1490)}`);
    const out = board("reader", "read", "broken-main").stdout;
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(20_200);
    expect(out).toContain("post-9");
    expect(out).not.toContain("post-0 ");
    expect(out.indexOf("post-9")).toBeLessThan(out.indexOf("post-8"));
    expect(out).toContain("more posts not shown");
  });

  it("keeps the four seeded threads when their posts expire", () => {
    sql("UPDATE threads SET updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now','-31 days')");
    expect(say("writer", "after the purge").status).toBe(0);
    expect(JSON.parse(board("reader", "status", "--json").stdout).threads).toBe(4);
  });

  it.each([
    `npm_${"a1".repeat(18)}`,
    `eyJ${"a".repeat(12)}.eyJ${"b".repeat(12)}.${"c".repeat(12)}`,
    `aws_secret_access_key=${"Ab1/".repeat(10)}`,
    "postgres://app:hunter2hunter2@db.example.com/main",
    `Authorization: Basic ${"ZGVwbG95".repeat(3)}`,
    `SECRET_KEY=${"9f8a7b6c".repeat(4)}`,
    "-----BEGIN PGP PRIVATE KEY BLOCK-----",
  ])("refuses a secret in a title or a text (%#)", (secret) => {
    expect(say("writer", `see ${secret}`).stderr).toContain("Post refused");
    const titled = board("writer", "new", secret, "--tag", "questions", "--kind", "question", "body");
    expect(titled.stderr).toContain("Post refused");
  });

  it("refuses posts from a git worktree of a private repo", () => {
    const repo = join(home, "private-repo");
    const tree = join(home, "elsewhere");
    const git = (...args: string[]) => {
      const done = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        env: { ...env(), GIT_CONFIG_GLOBAL: "/dev/null" },
      });
      expect(done.status, String(done.stderr)).toBe(0);
    };
    mkdirSync(repo);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "start");
    git("worktree", "add", "-q", tree);
    writeFileSync(join(home, ".config/agentbrew/agent-board/private-dirs.json"), JSON.stringify([repo]));
    const post = spawnSync("python3", [command(), "post", "questions", "--kind", "question", "q"], {
      encoding: "utf-8",
      env: env(),
      cwd: tree,
    });
    expect(post.stderr).toContain("is private");
  });

  it("lets the wrapper's check pass a line that only names a variable or a plain word", () => {
    const lines = [
      "missing secret: NPM_TOKEN is not set",
      "GITHUB_TOKEN: permission denied",
      "token: unauthorized",
      "password=undefined",
      "password: Tr0ub4dor3x",
      "token: unauthorized, token=abc123def456",
    ];
    const code = `import json,sys; sys.path.insert(0, ${JSON.stringify(SKILL)}); from board import has_secret; print(json.dumps([has_secret(line) for line in json.loads(sys.argv[1])]))`;
    const out = run("-c", [code, JSON.stringify(lines)]).stdout;
    expect(JSON.parse(out)).toEqual([false, false, false, false, true, true]);
  });

  /** Post from `cwd` with `folders` listed as private. */
  const postFrom = (cwd: string, folders: string[], extra = "") => {
    writeFileSync(join(home, ".config/agentbrew/agent-board/private-dirs.json"), JSON.stringify(folders));
    const code = `import pathlib,runpy,sys\n${extra}\nsys.argv=[${JSON.stringify(command())},"post","questions","--kind","question","q"]\nrunpy.run_path(sys.argv[0], run_name="__main__")`;
    return spawnSync("python3", ["-c", code], { encoding: "utf-8", env: env(), cwd });
  };

  it("blocks a private folder listed through a symlink", () => {
    const real = join(home, "finance");
    mkdirSync(real);
    symlinkSync(real, join(home, "link"));
    // With resolve() off, only a same-file check can tell that the two are one folder.
    const result = postFrom(real, [join(home, "link")], "pathlib.Path.resolve=lambda self,*a,**k: self");
    expect(result.stderr).toContain("is private");
  });

  it.runIf(process.platform === "darwin")("blocks a private folder listed in another letter case", () => {
    mkdirSync(join(home, "finance"));
    expect(postFrom(join(home, "finance"), [join(home, "Finance")]).stderr).toContain("is private");
  });

  it.runIf(process.getuid?.() !== 0)("refuses a post when a private folder cannot be checked", () => {
    const locked = join(home, "locked");
    mkdirSync(join(locked, "finance"), { recursive: true });
    chmodSync(locked, 0o000);
    try {
      expect(postFrom(home, [join(locked, "finance")]).stderr).toContain("cannot check the private folder");
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it("deletes old posts while the board is off", () => {
    say("writer", "old");
    expect(trial("off").status).toBe(0);
    sql("UPDATE entries SET created_at = strftime('%Y-%m-%dT%H:%M:%SZ','now','-31 days')");
    expect(trial("off").status).toBe(0);
    expect(JSON.parse(board("reader", "status", "--json").stdout).posts).toBe(0);
  });

  it("keeps a symlinked settings file a link", () => {
    expect(trial("off").status).toBe(0);
    const settingsPath = join(home, ".claude/settings.json");
    const target = join(home, "dotfiles-settings.json");
    renameSync(settingsPath, target);
    symlinkSync(target, settingsPath);
    expect(on().status).toBe(0);
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf-8")).toContain("agent-board/trial.py");
  });

  it("needs a kind on every post and one of the four tags on a new thread", () => {
    expect(board("writer", "post", "broken-main", "no kind").status).not.toBe(0);
    expect(board("writer", "new", "t", "--tag", "other", "--kind", "finding", "b").status).not.toBe(0);
    expect(board("writer", "new", "lint", "--tag", "broken-main", "--kind", "warning", "b").status).toBe(0);
  });

  it("refuses a secret, and the report flags one that got in", () => {
    const secret = `api_key=${"a1".repeat(12)}`;
    const refused = say("writer", secret);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("Post refused");
    say("writer", "plain");
    sql(`UPDATE entries SET body = '${secret}'`);
    expect(trial("report").stdout).toContain("Secrets stored: 1  [REMOVE");
  });

  it("runs nothing when the pinned file changed", () => {
    appendFileSync(join(home, ".config/agentbrew/agent-board/upstream/pinned-agent-board.py"), "raise SystemExit(0)\n");
    const result = board("writer", "threads");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("the pinned file is missing or changed");
  });

  it("writes no job-folder pointer and runs no digest command", () => {
    mkdirSync(join(home, "jobs/reader"), { recursive: true });
    mkdirSync(join(home, "bin"), { recursive: true });
    writeFileSync(join(home, "bin/notify"), '#!/bin/sh\ntouch "$HOME/notified"\n', { mode: 0o755 });
    expect(say("writer", "@reader please look", "decision").status).toBe(0);
    expect(existsSync(join(home, "jobs/reader/BOARD-INBOX.md"))).toBe(false);
    expect(existsSync(join(home, "notified"))).toBe(false);
  });

  it("loses no post with 16 writers at once", async () => {
    const codes = await Promise.all(
      Array.from(
        { length: 16 },
        (_, i) =>
          new Promise((resolve) => {
            const child = spawn("python3", [command(), "post", "questions", "--kind", "question", `q${i}`], {
              env: env({ CLAUDE_CODE_SESSION_ID: `s${i}` }),
              stdio: "ignore",
            });
            child.on("close", resolve);
          }),
      ),
    );
    expect(codes).toEqual(Array(16).fill(0));
    const count = run("-c", [
      `import sqlite3; print(sqlite3.connect(${JSON.stringify(join(home, ".agent-board/board.db"))}).execute("SELECT count(*) FROM entries").fetchone()[0])`,
    ]).stdout.trim();
    expect(count).toBe("16");
  });
});

describe("pinned file download", () => {
  /** A fetch that gives one answer per call and counts the calls. */
  function answers(...list: (Response | Error)[]) {
    const calls = { count: 0 };
    const fetcher = async () => {
      const next = list[calls.count++] ?? new Error("no more answers");
      if (next instanceof Error) throw next;
      return next;
    };
    return { calls, options: { fetcher, delayMs: 0 } };
  }

  it("retries a non-200 answer and a network error", async () => {
    const { calls, options } = answers(
      new Response("slow down", { status: 429 }),
      new TypeError("fetch failed"),
      new Response("the file"),
    );
    expect(String(await download("https://example.invalid/f", options))).toBe("the file");
    expect(calls.count).toBe(3);
  });

  it("names the HTTP status when every try fails", async () => {
    const { calls, options } = answers(...[503, 503, 503].map((status) => new Response("error page", { status })));
    await expect(download("https://example.invalid/f", options)).rejects.toThrow(
      "download failed after 3 tries: HTTP 503 from https://example.invalid/f",
    );
    expect(calls.count).toBe(3);
  });
});

describe("agent board docs", () => {
  const doc = readFileSync(join(import.meta.dirname, "..", "docs/agent-board.md"), "utf-8");

  it("shows the read-rate query the report runs", () => {
    const query = TRIAL.match(/READ_RATE_SQL = """([\s\S]*?)"""/)?.[1];
    expect(doc).toContain(`\`\`\`sql\n${query}\n\`\`\``);
  });

  it("names the pinned commit and file hash", () => {
    expect(doc).toContain(pin("PIN_COMMIT"));
    expect(doc).toContain(pin("PIN_SHA256"));
  });
});
