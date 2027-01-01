/**
 * `revamp/usage-gaps.sh` (story S27): every row of the real table runs against a
 * synthetic home, so a gap closes only on readable data inside its limit.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REVAMP = join(__dirname, "..", "revamp");
const HEADER = "id\top\tlimit\tmin_volume\tgap\tcommand";

const which = (name: string): string =>
  spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf-8" }).stdout.trim();
const hasSqlite = which("sqlite3") !== "";

const scratch = mkdtempSync(join(tmpdir(), "usage-gaps-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function put(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (mode) chmodSync(path, mode);
}

/** A bin folder with the few real tools the commands need, plus stubs. */
function toolBin(root: string, stubs: Record<string, string>): string {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  for (const tool of ["jq", "sqlite3", "python3"]) if (which(tool)) symlinkSync(which(tool), join(bin, tool));
  symlinkSync(process.execPath, join(bin, "node"));
  for (const [name, body] of Object.entries(stubs)) put(join(bin, name), `#!/bin/bash\n${body}\n`, 0o755);
  return bin;
}

function run(root: string, home: string, bin: string, extra: Record<string, string> = {}) {
  const result = spawnSync("bash", [join(root, "revamp", "usage-gaps.sh")], {
    encoding: "utf-8",
    env: { HOME: home, PATH: [bin, "/usr/bin", "/bin"].join(delimiter), TMPDIR: scratch, ...extra },
  });
  const rows = new Map(
    result.stdout
      .split("\n")
      .filter((line) => line.startsWith("G"))
      .map((line) => [line.split("\t")[0], line.split("\t")]),
  );
  const total = result.stdout.match(/^open_gaps (\d+)$/m)?.[1];
  return { ...result, rows, total: total === undefined ? undefined : Number(total) };
}

const table = readFileSync(join(REVAMP, "data", "usage-gaps.tsv"), "utf-8")
  .trimEnd()
  .split("\n");

describe("the gap table", () => {
  it("holds the 26 limits and minimum volumes: set before the first fix, or changed with a decision row", () => {
    const limits = table.slice(1).map((line) => line.split("\t").slice(0, 4).join(" "));
    expect(table[0]).toBe(HEADER);
    expect(limits).toEqual([
      "G01 <= 300 2000",
      "G02 <= 10 300",
      "G03 <= 15 200",
      "G04 <= 0 1",
      "G05 <= 3 30",
      "G06 <= 15 15000",
      "G07 >= 3 20",
      "G08 >= 5 1",
      "G09 <= 7 1",
      "G10 >= 3 50",
      "G11 <= 2 1",
      "G12 <= 0 1",
      "G13 <= 3 20000",
      "G14 <= 0 1",
      "G15 <= 1 20000",
      "G16 >= 80 100",
      "G17 <= 40 1000",
      "G18 <= 12 7",
      "G19 <= 10 5000",
      "G20 <= 1 1",
      "G21 <= 25 1",
      "G22 <= 100 1",
      "G23 <= 10 20",
      "G24 >= 10 14",
      "G25 >= 5 1",
      "G26 <= 0 3",
    ]);
  });
});

describe("usage-gaps.sh with a synthetic table", () => {
  const root = join(scratch, "synthetic");
  const rows = (list: string[][]) => [HEADER, ...list.map((row) => row.join("\t"))].join("\n") + "\n";
  let bin = "";
  beforeAll(() => {
    cpSync(join(REVAMP, "usage-gaps.sh"), join(root, "revamp", "usage-gaps.sh"));
    bin = toolBin(root, {});
  });
  const count = (list: string[][]) => {
    put(join(root, "table.tsv"), rows(list));
    return run(root, root, bin, { REVAMP_GAPS_TABLE: join(root, "table.tsv") });
  };

  it("closes a gap only on a readable number, enough data and a met limit", () => {
    const result = count([
      ["G01", "<=", "3", "10", "at the limit", "echo 3 10"],
      ["G02", "<=", "3", "10", "over", "echo 3.1 10"],
      ["G03", ">=", "3", "10", "under", "echo 2 10"],
      ["G04", "<=", "3", "10", "quiet week", "echo 0 9"],
      ["G05", "<=", "3", "1", "broken", "echo 0 5; exit 1"],
      ["G06", "<=", "3", "1", "broken pipe", "false | echo 0 5"],
      ["G07", "<=", "3", "1", "not a number", "echo /private/session-text 5"],
      ["G08", "<=", "3", "1", "no volume", "echo 0"],
    ]);
    expect(result.status).toBe(0);
    expect(result.total).toBe(7);
    expect(result.rows.get("G01")?.[1]).toBe("closed");
    expect(result.rows.get("G04")?.[5]).toBe("too little data");
    for (const id of ["G05", "G06", "G07", "G08"]) expect(result.rows.get(id)?.[5]).toBe("not readable");
    expect(result.stdout).not.toContain("session-text");
  });

  it("tries a failed command once more", () => {
    const marker = join(root, "tried");
    const result = count([["G01", "<=", "0", "1", "flaky", `[ -e ${marker} ] || { : >${marker}; exit 1; }; echo 0 1`]]);
    expect(result.total).toBe(0);
  });

  it.each([
    ["no rows", []],
    [
      "a repeated id",
      [
        ["G01", "<=", "0", "1", "a", "echo 0 1"],
        ["G01", "<=", "0", "1", "b", "echo 0 1"],
      ],
    ],
    ["a limit that is not a number", [["G01", "<=", "soon", "1", "a", "echo 0 1"]]],
    ["a zero minimum volume", [["G01", "<=", "0", "0", "a", "echo 0 0"]]],
  ])("prints no total for %s", (_name, list) => {
    const result = count(list);
    expect(result.status).toBe(2);
    expect(result.total).toBeUndefined();
  });
});

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const allow = (days: number) =>
  `${JSON.stringify({ timestamp: daysAgo(days), hookId: "h", decision: "allow", sessionId: "s" })}\n`;
const sessionCommand = (id: string, exit_code: number | null) =>
  JSON.stringify({
    type: "event_msg",
    payload: { type: "item_completed", item: { type: "CommandExecution", id, exit_code } },
  });
const skillRecord = (summary: object | null) =>
  JSON.stringify({ summary, answers: Array.from({ length: 21 }, (_, i) => ({ skill: `s${i % 3}`, id: i })) });

describe.skipIf(!hasSqlite)("usage-gaps.sh with the real table", { timeout: 60_000 }, () => {
  const root = join(scratch, "real");
  const home = join(root, "home");
  const hookLog = join(home, ".cache/agentbrew/hook-decisions.jsonl");
  let bin = "";

  beforeAll(() => {
    for (const file of [
      "usage-gaps.sh",
      "memory-at-start.py",
      "resident-workers.py",
      "tool-failures.py",
      "skill-retirement.py",
      "read-report.py",
      "viewer-outcomes.py",
      "data/usage-gaps.tsv",
    ]) {
      cpSync(join(REVAMP, file), join(root, "revamp", file));
    }
    // G26 runs from source, so it needs the sources and their packages.
    for (const folder of ["src", "node_modules"]) symlinkSync(join(REVAMP, "..", folder), join(root, folder));
    const now = new Date().toISOString();
    const gauges = "agentsview\nagentsview\nmac-dashboard\nagent-board\nagent-board\n";
    put(join(root, "revamp/metrics.sh"), gauges);
    put(join(root, "scripts/metrics.sh"), "true\n");
    put(
      join(root, "revamp/hook-false-blocks.sh"),
      "printf 'hook\\tsince\\tuntil\\tstate\\twould_blocks\\tright\\twrong\\tunmarked\\n'\n" +
        "for h in a b c; do printf '%s\\tx\\ty\\tended\\t50\\t49\\t1\\t0\\n' $h; done\n",
    );
    put(join(home, ".local/state/dotfiles/heavy-run-waits.log"), `${now} waited=10\n`.repeat(2000));
    put(
      join(home, ".config/agentbrew/scripts/agent-perf.mjs"),
      "console.log(JSON.stringify({sleepLoops:{groups:[]},toolMs:400*3600000,blocked:100,attempts:30000,unknown:0}))\n",
    );
    put(hookLog, allow(15) + allow(0));
    const rollout = join(root, "rollout-all.jsonl");
    put(rollout, Array.from({ length: 5000 }, (_, i) => sessionCommand(`exec-${i}`, 0)).join("\n"));
    put(join(home, ".codex/sessions/a.jsonl"), '{"used_percent":40.0,"window_minutes":10080}\n');
    put(join(home, ".cache/agentbrew/skill-eval/a.json"), skillRecord({}));
    put(join(home, ".local/state/revamp/metrics-last-sync"), `${Math.floor(Date.now() / 1000)}\n`);
    put(join(home, ".claude/skills/used/SKILL.md"), "x\n");
    put(join(home, ".claude/projects/p.jsonl"), "x\n");
    put(
      join(home, ".config/agentbrew/agent-board/trial.py"),
      "import sys\nassert sys.argv[1:] == ['usage']\nprint('12 14')\n",
    );
    for (const name of ["one", "two", "three"]) {
      put(join(home, "apps", name, ".git/config"), "[core]\n");
      put(join(home, "apps", name, "AGENTS.md"), "# Rules\n");
    }
    mkdirSync(join(home, ".agentsview"), { recursive: true });
    const ago = (i: string) => `strftime('%Y-%m-%dT%H:%M:%SZ','now','-'||(${i})||' days','-1 minutes')`;
    const series = (n: number) => `with recursive n(i) as (select 1 union all select i+1 from n where i<${n})`;
    execFileSync("sqlite3", [join(home, ".agentsview/sessions.db")], {
      input: `
        create table sessions(id text primary key, agent, started_at, compaction_count, outcome, project,
          parent_session_id, message_count);
        create table messages(session_id, role, ordinal, content, source_type);
        create table tool_calls(session_id, tool_name, skill_name, observed_outcome, tool_use_id);
        create table tool_result_events(session_id, status, content, tool_use_id, tool_call_message_ordinal, call_index);
        create index calls_by_session on tool_calls(session_id);
        create index results_by_call on tool_result_events(session_id, tool_use_id);
        create index results_by_slot on tool_result_events(session_id, tool_call_message_ordinal, call_index);
        create table friction_digests(date);
        ${series(1000)} insert into sessions select 'c'||i, 'claude', ${ago("i%7")}, 0, 'completed', 'p', '', 40 from n;
        insert into sessions values ('x', 'codex', ${ago("1")}, 0, 'completed', 'p', '', 1);
        insert into tool_calls select id, 'mcp__memory__get_bootstrap_profile', 'used', 'ok', id
          from sessions where agent='claude';
        update tool_calls set tool_name = 'mcp__memory__memory_bootstrap_profile' where tool_use_id = 'c6';
        insert into tool_result_events select id, '', '=== BEHAVIORAL PROFILE (v1) ===' || char(10) || '- note', id, 2, 0
          from sessions where agent='claude';
        ${series(20000)} insert into tool_calls select 'c1', 'Bash', null, 'ok', null from n;
        ${series(5000)} insert into tool_calls select 'x', 'exec', null, 'ok', 'call-'||i from n;
        alter table tool_calls add column input_json;
        alter table tool_calls add column message_id;
        alter table tool_calls add column call_index integer default 0;
        alter table messages add column id;
        alter table messages add column timestamp;
        alter table messages add column source_subtype;
        alter table messages add column prompt_source;
        alter table messages add column is_system integer default 0;
        alter table messages add column is_compact_boundary integer default 0;
        alter table messages add column has_tool_use integer default 0;
        alter table sessions add column final_failure_streak integer default 0;
        alter table sessions add column file_path;
        alter table sessions add column ended_at;
        alter table sessions add column cwd;
        alter table sessions add column start_cwd default '';
        update sessions set cwd='${home}/apps/one' where id='c1';
        update sessions set cwd='${home}/apps/two' where id='c2';
        update sessions set cwd='${home}/apps/three' where id='c3';
        update sessions set start_cwd='${home}/orca/workspaces/one/sprint-one-'||id
          where agent='claude' and cast(substr(id,2) as integer) > 900;
        update tool_calls set message_id=cast(substr(tool_use_id,6) as integer) where session_id='x';
        ${series(5000)} insert into messages(session_id,role,ordinal,id) select 'x','assistant',i,i from n;
        ${series(5000)} insert into tool_result_events
          select 'x','completed','{"chunk_id":"fixture","exit_code":0}','call-'||i,i,0 from n;
        update sessions set file_path='${rollout}' where id='x';
        ${series(5)} insert into friction_digests select date('now') from n;
      `,
    });
    bin = toolBin(root, {
      ...(which("rg") ? {} : { rg: 'exec grep -E "$@"' }),
      "dotfiles-load-sampler": "echo 'last 336h: 16000 rows'; echo 'overload rows (load1 > 20): 100'",
      agentsview: `echo '{"findings":null}'`,
      orca: `echo '{"result":{"truncated":false,"worktrees":[{"agents":[],"worktreeId":"w","sessions":[]}],"unattributedTerminalCount":0,"processMemoryMetric":"footprint"}}'`,
      gh: "for i in $(seq 20); do echo 1; done",
    });
    if (which("rg")) symlinkSync(which("rg"), join(bin, "rg"));
  });

  it("counts 0 open gaps when every source is readable and inside its limit", () => {
    const result = run(root, home, bin);
    expect([...result.rows.values()].filter((row) => row[1] === "open")).toEqual([]);
    expect(result.total).toBe(0);
  });

  function viewerSample(gap: string, input: string, ...args: string[]) {
    const isolated = join(root, gap);
    const db = join(isolated, ".agentsview/sessions.db");
    cpSync(join(home, ".agentsview/sessions.db"), db);
    execFileSync("sqlite3", [db], { input: `update sessions set file_path=null;\n${input}` });
    return execFileSync("python3", ["-I", join(root, "revamp/viewer-outcomes.py"), gap, ...args], {
      encoding: "utf8",
      env: { ...process.env, HOME: isolated },
    }).trim();
  }

  it("G11 recognizes a reply followed by bookkeeping and preserves genuine abandonment", () => {
    const counts = viewerSample(
      "G11",
      `update sessions set outcome='abandoned' where id in ('c1','c2','c3','c4','c6','c7');
      insert into messages(session_id,role,ordinal,source_subtype,prompt_source) values
        ('c1','assistant',1,'',''), ('c1','system',2,'compact_boundary',''), ('c1','system',3,'hook_success',''),
        ('c2','assistant',1,'',''), ('c2','user',2,'','sdk'), ('c2','system',3,'compact_boundary',''),
        ('c3','assistant',1,'api_error',''), ('c3','system',2,'compact_boundary',''),
        ('c4','assistant',1,'',''), ('c4','user',2,'local_command',''),
        ('c5','assistant',1,'',''), ('c5','system',2,'compact_boundary',''),
        ('c6','assistant',1,'','');
      insert into messages(session_id,role,ordinal,content) values
        ('c6','user',2,'/compact keep the plan'), ('c7','user',2,'/compact');
      insert into messages(session_id,role,ordinal,has_tool_use) values ('c7','assistant',1,1);`,
    );
    expect(JSON.parse(counts)).toEqual({
      volume: 1000,
      known: 999,
      not_known: 1,
      open: 0,
      viewer_abandoned: 6,
      abandoned_not_known: 1,
      terminal_compact: 2,
      terminal_local_command: 1,
      viewer_misses: 3,
      upper_bound: 4,
    });
  });

  it("G11 leaves a recent chat with no outcome out as open, up to 6 hours", () => {
    const now = Date.now();
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const hour = 3_600_000;
    const sample = `update sessions set outcome='unknown', ended_at='${ago(hour)}' where id='c1';
      update sessions set outcome=null, ended_at='${ago(6 * hour - 1)}' where id='c2';
      update sessions set outcome='unknown', ended_at='${ago(6 * hour)}' where id='c3';
      update sessions set outcome='unknown', ended_at='${ago(7 * hour)}' where id='c4';
      update sessions set outcome='abandoned', ended_at='${ago(hour)}' where id='c5';
      insert into messages(session_id,role,ordinal,source_subtype) values
        ('c5','assistant',1,''), ('c5','system',2,'compact_boundary');`;
    const at = ["--now", ago(0)];
    expect(JSON.parse(viewerSample("G11", sample, ...at, "--details"))).toMatchObject({
      volume: 998,
      known: 996,
      not_known: 2,
      open: 2,
      viewer_abandoned: 1,
      abandoned_not_known: 0,
      viewer_misses: 1,
      upper_bound: 3,
    });
    expect(viewerSample("G11", sample, ...at, "--for-gap")).toBe("3 996");
  });

  it("G11 asks for evidence on finished chats only, so open chats do not block it", () => {
    viewerSample(
      "G11",
      `update sessions set outcome='unknown', ended_at='${daysAgo(0)}' where cast(substr(id,2) as integer) <= 200;`,
      "--details",
    );
    expect(viewerGap("G11")).toEqual(["closed", "0"]);
  });

  it("G19 counts one unmarked result per call and ignores exit codes quoted in output", () => {
    const nested = (exitCode: number) =>
      JSON.stringify([
        {
          type: "input_text",
          text: JSON.stringify({ chunk_id: "fixture", exit_code: exitCode, output: "synthetic exit code 3" }),
        },
      ]);
    const counts = viewerSample(
      "G19",
      `delete from tool_result_events where session_id='x' and tool_call_message_ordinal <= 6;
      insert into tool_result_events values
        ('x','completed','${nested(2)}','call-1',1,0),
        ('x','completed','${nested(2)}','call-1',1,0),
        ('x','completed','${nested(1)}',null,2,0),
        ('x','completed','${nested(0)}',null,3,0),
        ('x','completed','${nested(4)}','call-4',4,0),
        ('x','errored','not available','call-4',4,0),
        ('x','completed','log: exited with code 5','call-5',5,0),
        ('x','completed','Exit code: 6','call-6',6,0);`,
      "--details",
    );
    expect(JSON.parse(counts)).toEqual({
      volume: 5000,
      known: 4998,
      not_known: 2,
      exit_one: 1,
      other_nonzero_exit: 1,
      viewer_misses: 2,
      upper_bound: 4,
      calls_without_session_file: 5000,
      calls_without_file_in_removed_folder: 0,
      commands_without_owner: 0,
      sessions_with_file: 0,
      sessions_without_file: 1,
      commands: 0,
      commands_exit_one: 0,
      commands_other_nonzero_exit: 0,
      commands_without_exit_code: 0,
      unmarked_command_failures: 0,
    });
    expect(JSON.parse(viewerSample("G19", "", "--since", daysAgo(0), "--details"))).toEqual({
      volume: 0,
      known: 0,
      not_known: 0,
      exit_one: 0,
      other_nonzero_exit: 0,
      viewer_misses: 0,
      upper_bound: 0,
      calls_without_session_file: 0,
      calls_without_file_in_removed_folder: 0,
      commands_without_owner: 0,
      sessions_with_file: 0,
      sessions_without_file: 0,
      commands: 0,
      commands_exit_one: 0,
      commands_other_nonzero_exit: 0,
      commands_without_exit_code: 0,
      unmarked_command_failures: 0,
    });
  });

  it("G19 keeps a call with a missing exit code unknown unless a nonzero exit proves a failure", () => {
    const result = (call: number, chunk: object) =>
      `('x','completed','${JSON.stringify({ chunk_id: "fixture", ...chunk })}','call-${call}',${call},0)`;
    const counts = viewerSample(
      "G19",
      `delete from tool_result_events where session_id='x' and tool_call_message_ordinal <= 3;
      update tool_calls set tool_name='wait' where tool_use_id='call-3';
      insert into tool_result_events values
        ${result(1, { exit_code: 0 })}, ${result(1, { session_id: 7 })},
        ${result(2, { exit_code: 3 })}, ${result(2, { exit_code: null })},
        ${result(3, { exit_code: 0 })}, ${result(3, { exit_code: null })};`,
      "--details",
    );
    expect(JSON.parse(counts)).toMatchObject({ known: 4998, not_known: 2, other_nonzero_exit: 1, viewer_misses: 1 });
  });

  it.each(["plain", "zstd"])("G19 reads exit codes by recorded owner from a %s Codex session file", (packing) => {
    const file = join(root, `rollout-${packing}.jsonl`);
    const item = (payload: object) => JSON.stringify({ type: "response_item", payload });
    const open = (id: number) => item({ type: "custom_tool_call", call_id: `call-${id}` });
    const close = (id: number) => item({ type: "custom_tool_call_output", call_id: `call-${id}` });
    const command = (id: string, exit_code: number | null) =>
      JSON.stringify({
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "CommandExecution", id, exit_code } },
      });
    put(
      file,
      [
        // A nonzero exit proves a failure, also beside a missing one.
        ...[open(1), command("call-1", 0), command("call-1", 2), command("call-1", null), close(1)],
        ...[open(2), command("call-2", 0), close(2)],
        // A background command ends after its call returned, while another call is open.
        ...[open(3), close(3), open(4), command("call-3", 1), close(4)],
        // The same without a recorded owner: the one open call does not get it.
        ...[open(5), command("exec-fixture", 7), close(5)],
        ...[open(6), command("call-6", 0), command("call-6", null), close(6)],
        "not json CommandExecution",
      ].join("\n"),
    );
    if (packing === "zstd") {
      // Not skipped without it: the hosted runner must run this case.
      expect(which("zstd"), "this test needs the zstd command on PATH").not.toBe("");
      execFileSync("zstd", ["-q", "-f", "--rm", file]);
    }
    const counts = viewerSample(
      "G19",
      `update sessions set file_path='${file}' where id='x';
      update tool_calls set observed_outcome='failed' where tool_use_id='call-3';
      delete from tool_result_events where session_id='x' and tool_call_message_ordinal <= 6;`,
      "--details",
    );
    // Call 3 is already marked: its late exit adds no miss, but call 4 would.
    expect(JSON.parse(counts)).toEqual({
      volume: 5000,
      known: 4997,
      not_known: 3,
      exit_one: 0,
      other_nonzero_exit: 1,
      viewer_misses: 1,
      upper_bound: 4,
      calls_without_session_file: 0,
      calls_without_file_in_removed_folder: 0,
      commands_without_owner: 1,
      sessions_with_file: 1,
      sessions_without_file: 0,
      commands: 8,
      commands_exit_one: 1,
      commands_other_nonzero_exit: 2,
      commands_without_exit_code: 2,
      // One call is marked: 3 nonzero exits minus 1.
      unmarked_command_failures: 2,
    });
  });

  it("G19 counts the calls whose session file went with a removed folder", () => {
    const readFrom = (cwd: string) =>
      JSON.parse(
        viewerSample(
          "G19",
          `update sessions set file_path='${join(root, "rollout-removed.jsonl")}', cwd='${cwd}' where id='x';`,
          "--details",
        ),
      );
    expect(readFrom(join(root, "removed-workspace"))).toMatchObject({
      calls_without_session_file: 5000,
      calls_without_file_in_removed_folder: 5000,
    });
    // A folder that still exists does not explain a missing file.
    expect(readFrom(root)).toMatchObject({
      calls_without_session_file: 5000,
      calls_without_file_in_removed_folder: 0,
    });
  });

  it("measures outcomes after the cutoff for chats that were already open", () => {
    const after = ["--events", "--since", daysAgo(0.5), "--details"];
    const now = new Date().toISOString();
    const claude = viewerSample(
      "G11",
      `update sessions set ended_at='${now}',outcome='abandoned' where id='c2';
      insert into messages(session_id,role,ordinal,source_subtype) values
        ('c2','assistant',1,''), ('c2','system',2,'compact_boundary');`,
      ...after,
    );
    const codex = viewerSample(
      "G19",
      `alter table tool_result_events add column timestamp;
      delete from tool_result_events where session_id='x' and tool_call_message_ordinal <= 2;
      insert into tool_result_events values
        ('x','completed','{"chunk_id":"fixture","exit_code":4}','call-1',1,0,'${daysAgo(1)}'),
        ('x','completed','{"chunk_id":"fixture","exit_code":5}','call-2',2,0,'${now}');`,
      ...after,
    );
    expect(JSON.parse(claude)).toMatchObject({ volume: 1, terminal_compact: 1, viewer_misses: 1 });
    expect(JSON.parse(codex)).toMatchObject({ volume: 1, other_nonzero_exit: 1, viewer_misses: 1 });
  });

  it("G19 with --events counts only the session file commands that ended after the cutoff", () => {
    const file = join(root, "rollout-window.jsonl");
    const command = (id: string, exit_code: number, daysOld: number) =>
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "item_completed",
          completed_at_ms: Date.parse(daysAgo(daysOld)),
          item: { type: "CommandExecution", id, exit_code },
        },
      });
    const open = (id: number) =>
      JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", call_id: `call-${id}` } });
    put(
      file,
      [
        ...[open(1), open(2)],
        ...[command("call-1", 3, 1), command("call-2", 4, 0)],
        ...[command("exec-before", 5, 1), command("exec-after", 5, 0)],
      ].join("\n"),
    );
    const result = (call: number) =>
      `('x','completed','{"chunk_id":"fixture"}','call-${call}',${call},0,'${daysAgo(0)}')`;
    const counts = viewerSample(
      "G19",
      `update sessions set file_path='${file}' where id='x';
      alter table tool_result_events add column timestamp;
      delete from tool_result_events where session_id='x' and tool_call_message_ordinal <= 2;
      insert into tool_result_events values ${result(1)}, ${result(2)};`,
      "--events",
      "--since",
      daysAgo(0.5),
      "--details",
    );
    expect(JSON.parse(counts)).toMatchObject({
      volume: 2,
      known: 1,
      not_known: 1,
      viewer_misses: 1,
      commands_without_owner: 1,
    });
  });

  function viewerGap(gap: string) {
    const only = join(root, `${gap}.tsv`);
    put(only, [HEADER, table.find((line) => line.startsWith(`${gap}\t`)), ""].join("\n"));
    return run(root, join(root, gap), bin, { REVAMP_GAPS_TABLE: only }).rows.get(gap)?.slice(1, 3);
  }

  it.each<[string, string, number]>([
    ["G11", "update sessions set outcome='abandoned' where id='c1';", 1],
  ])("%s keeps missing evidence from closing the gap", (gap, fixtures, missing) => {
    const counts = viewerSample(gap, fixtures, "--details");
    expect(JSON.parse(counts)).toMatchObject({ not_known: missing, viewer_misses: 0 });
    expect(viewerGap(gap)).toEqual(["open", "-"]);
  });

  it("G11 applies the limit even when 27 of 30 abandoned endings are known", () => {
    const gap = "G11";
    const sample = `update sessions set outcome='abandoned' where cast(substr(id,2) as integer) between 1 and 30;
       insert into messages(session_id,role,ordinal,prompt_source)
         select id,'user',0,'sdk' from sessions where outcome='abandoned' and cast(substr(id,2) as integer) <= 27;`;
    viewerSample(gap, sample, "--details");
    expect(viewerGap(gap)).toEqual(["open", "3"]);
    viewerSample(gap, `${sample} update sessions set outcome='completed' where id='c30';`, "--details");
    expect(viewerGap(gap)).toEqual(["closed", "2"]);
  });

  /** Point a Codex session at a file with these exit codes. */
  function codexFile(id: string, codes: (number | null)[]) {
    const file = join(root, `rollout-${id}.jsonl`);
    put(file, codes.map((code, i) => sessionCommand(`exec-${id}-${i}`, code)).join("\n"));
    return `update sessions set file_path='${file}' where id='${id}';`;
  }
  const codexSession = (id: string) =>
    `insert into sessions(id,agent,started_at) select '${id}','codex',started_at from sessions where id='x';`;
  const successes = (count: number): number[] => Array(count).fill(0);

  it("G19 counts per session, never below zero, and reports the sessions without a file", () => {
    const marked = (session: string, call: string) =>
      `insert into tool_calls(session_id,tool_name,observed_outcome,tool_use_id) values ('${session}','exec','failed','${call}');`;
    const counts = viewerSample(
      "G19",
      [
        ...["y", "z"].map(codexSession),
        // Three nonzero exits, one of them exit 1, and one mark in this session.
        codexFile("x", [0, 1, 2, 3, null]),
        marked("x", "m1"),
        // Two marks and no nonzero exit: they must not cancel the failures of x.
        codexFile("y", [0]),
        marked("y", "m2"),
        marked("y", "m3"),
      ].join("\n"),
      "--details",
    );
    expect(JSON.parse(counts)).toMatchObject({
      sessions_with_file: 2,
      sessions_without_file: 1,
      commands: 6,
      commands_exit_one: 1,
      commands_other_nonzero_exit: 2,
      commands_without_exit_code: 1,
      unmarked_command_failures: 2,
    });
  });

  it.each<[string, (number | null)[], string[]]>([
    ["at the limit, exit 1 included", [...successes(4990), ...Array(5).fill(1), ...Array(5).fill(2)], ["closed", "10"]],
    ["over the limit on exit 1 alone", [...successes(4989), ...Array(11).fill(1)], ["open", "11"]],
    ["too few commands", successes(4999), ["open", "0"]],
    ["too few exit codes", [...successes(5000), ...Array(600).fill(null)], ["open", "-"]],
  ])("G19 gap: %s", (_name, codes, expected) => {
    viewerSample("G19", codexFile("x", codes), "--details");
    expect(viewerGap("G19")).toEqual(expected);
  });

  it("G19 gap stays open when no session has a file", () => {
    viewerSample("G19", "", "--details");
    expect(viewerGap("G19")).toEqual(["open", "0"]);
  });

  function g13(input: string) {
    const isolated = join(root, "g13-home");
    const db = join(isolated, ".agentsview/sessions.db");
    cpSync(join(home, ".agentsview/sessions.db"), db);
    execFileSync("sqlite3", [db], {
      input: `delete from tool_calls; delete from tool_result_events; ${input}`,
    });
    return execFileSync("python3", ["-I", join(root, "revamp/tool-failures.py")], {
      encoding: "utf8",
      env: { ...process.env, HOME: isolated },
    }).trim();
  }

  const noMatch = "Exit code 1";
  const zero = "Exit code 1\n0";
  const refused =
    "PreToolUse:Bash hook error: [detached-start-needs-watch] this starts a detached process with no watch, so a refused or dead start looks like success.";
  const pending = "Exit code 8\nhint: if you need to wait, use this instead of polling:\nbuild\tpending\t0";
  const oid = "0".repeat(40);
  const conflict = `Exit code 1\n${oid}\nfile.txt\n\nAuto-merging file.txt\nCONFLICT (content): Merge conflict in file.txt`;
  const checker = "check-preregistration.mjs";
  const finding = "Exit code 1\ndocument: Pivot: no numeric threshold";
  it.each<[string, string[], boolean]>([
    ["rg absent file", [noMatch, noMatch], false],
    ["rg 'foo|bar' file", [noMatch], false],
    ['grep -c "foo|bar" file', [zero], false],
    ["diff left right", ["Exit code 1\n1c1"], false],
    ["test -f marker", [noMatch], false],
    ["grep -c absent file", [zero], false],
    ['cd dir && pattern=absent\nrg --count "$pattern" file', [zero], false],
    ["echo start; grep -c pattern file", ["Exit code 1\nstart\n0"], true],
    ["git show missing-ref | grep -c pattern", ["Exit code 1\nfatal: bad revision 'missing-ref'\n0"], true],
    ["grep -c pattern file", ["Exit code 1\nfatal: upstream failed\n0"], true],
    ["gh pr checks 1", ["Exit code 8\nbuild\tpending\t0"], false],
    ["rg missing", ["Exit code 2\nmissing file"], true],
    ["diff left right", ["Exit code 2"], true],
    ["test -f marker && false", [noMatch], true],
    ["build", [zero], true],
    ["grep -c pattern file && build", [zero], true],
    ["build && grep -c pattern file", [zero], true],
    ["build; grep -c pattern file", [zero], true],
    ["cd missing; grep -c pattern file", ["Exit code 1\ncd: no such directory\n0"], true],
    ["build | grep -c pattern", [zero], true],
    ["git diff | grep -icE pattern", [zero], true],
    ["value=$(build); grep -c pattern file", [zero], true],
    ["echo 0 && build && grep -c pattern file", [zero], true],
    ["gh pr checks 1 && build", ["Exit code 8\npending"], true],
    ["nohup build &", [refused], true],
    ["rg missing-result", [], true],
    ["rg conflicting", [noMatch, refused], true],
    ["for p in 1 2; do gh pr checks $p; done", [pending], true],
    ["cd dir && timeout 600 gh pr checks 1 2>/dev/null", [pending], false],
    ["for p in 1 2; do gh pr checks $p; build; done", [pending], true],
    ["for p in 1 2; do gh pr checks $p; done", ["Exit code 8\nbuild fail"], true],
    ["git merge-tree --write-tree --name-only main topic", [conflict], false],
    ["cd dir; B=main; timeout 60 git -C ../repo merge-tree --write-tree $B topic 2>&1", [conflict], false],
    ["cd dir; git fetch -q && git merge-tree --write-tree main topic", [conflict], true],
    ["cd $(build) && git merge-tree --write-tree main topic", [conflict], true],
    ["value=$(build); git merge-tree --write-tree main topic", [conflict], true],
    ["false || git merge-tree --write-tree main topic", [conflict], true],
    ["echo main | git merge-tree --write-tree --stdin", [conflict], true],
    ["sh -c 'git merge-tree --write-tree main topic'", [conflict], true],
    ["eval git merge-tree --write-tree main topic", [conflict], true],
    ["false; git merge-tree --write-tree main topic", [conflict], true],
    [`false; node ${checker} body.md`, [finding], true],
    [
      `echo 'document: Pivot: missing' && false && node ${checker} body.md`,
      ["Exit code 1\ndocument: Pivot: missing"],
      true,
    ],
    ["echo pending && sh -c 'exit 8' && timeout 600 gh pr checks 1", [pending], true],
    ["gh pr checks 1", ["Exit code 8\npending"], true],
    [`node ${checker} TASKS.md`, [`${finding}\nnext-task: exempt (**Exempt**: typo)`], false],
    [`node ${checker} TASKS.md`, [`${finding}\nsh: build failed`], true],
    [`node ${checker} TASKS.md`, ["Exit code 1\ndocument: Anchor: warning: prefer a primary source"], true],
    ["git merge-tree --write-tree main topic", [`Exit code 1\n${oid}`], true],
    ["git merge-tree --write-tree main topic && build", [conflict], true],
    ["git merge-tree --write-tree main topic | build", [conflict], true],
    ["cat gone; git merge-tree --write-tree main topic", [`${conflict}\ncat: gone: No such file or directory`], true],
    ["build; git merge-tree --write-tree main topic", [`${conflict}\nfatal: bad object`], true],
    ["git merge-tree --write-tree main topic", ["Exit code 128\nfatal: not something we can merge"], true],
    [`cd dir && node ~/x/${checker} body.md`, [finding], false],
    [`node "$S/${checker}" "$S/body.md" --self-grade`, [finding], false],
    [`node ${checker} body.md`, ["Exit code 1\nError: Cannot find module"], true],
    [`node ${checker} body.md; build`, [finding], true],
    [`node ${checker} body.md`, ["Exit code 2\ncheck-preregistration: cannot read"], true],
    [`build; node ${checker} body.md`, ["Exit code 1\nfatal: bad\ndocument: Pivot: no numeric threshold"], true],
    [`node "my tools/${checker}" body.md`, [finding], false],
    ['git -C "my repo" merge-tree --write-tree main topic', [conflict], false],
  ])("G13 classifies %s", (command, outputs, failed) => {
    const sql = (value: string) => `'${value.replaceAll("'", "''")}'`;
    const results = outputs.map(
      (output) => `insert into tool_result_events values ('c1','errored',${sql(output)},'t',0,0);`,
    );
    expect(
      g13(`insert into tool_calls(session_id,tool_name,skill_name,observed_outcome,tool_use_id,input_json)
      values ('c1','Bash',null,'errored','t',${sql(JSON.stringify({ command }))});
      ${results.join("")}`),
    ).toBe(failed ? "100.0 1" : "0.0 1");
  });

  it.each([
    ["bare", (words: string) => `echo ${words} | cat`],
    ["quoted", (words: string) => `echo "${words}" | cat`],
    ["assigned", (words: string) => `A=${words} | cat`],
    ["unclosed", (words: string) => `echo "${words}`],
  ])("G13 classifies 40 %s variables in under a second", (_, command) => {
    const words = Array.from({ length: 40 }, (_, i) => `$LONG_VARIABLE_${i}`).join("/");
    const input = JSON.stringify({ command: command(words) }).replaceAll("'", "''");
    const started = Date.now();
    expect(
      g13(`insert into tool_calls(session_id,tool_name,skill_name,observed_outcome,tool_use_id,input_json)
      values ('c1','Bash',null,'errored','t','${input}');
      insert into tool_result_events values ('c1','errored','Exit code 1','t',0,0);`),
    ).toBe("100.0 1");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("G13 rounds 610 failures in 20000 calls up to 3.1 percent on every SQLite version", () => {
    const result = g13(`with recursive n(i) as (select 1 union all select i+1 from n where i<20000)
      insert into tool_calls(session_id,tool_name,skill_name,observed_outcome,tool_use_id,input_json)
      select 'c1','Bash',null,case when i<=610 then 'errored' else 'ok' end,i,null from n;`);
    expect(result).toBe("3.1 20000");
  });

  it("checks G12 freshness and volume in the selected archive", () => {
    const archive = join(root, "selected archive");
    mkdirSync(archive);
    const db = join(archive, "sessions.db");
    const only = join(root, "g12.tsv");
    put(only, [HEADER, table.find((line) => line.startsWith("G12\t")), ""].join("\n"));
    const env = { AGENTSVIEW_DATA_DIR: archive, REVAMP_GAPS_TABLE: only };
    execFileSync("sqlite3", [db, "create table sessions(started_at); insert into sessions values ('2000-01-01')"]);
    expect(run(root, home, bin, env).rows.get("G12")?.[5]).toBe("not readable");
    execFileSync("sqlite3", [db, "insert into sessions values (datetime('now'))"]);
    expect(run(root, home, bin, env).rows.get("G12")?.[4]).toBe("volume 1 of 1");
    const both = { ...env, AGENT_VIEWER_DATA_DIR: archive, AGENTSVIEW_DATA_DIR: join(home, ".agentsview") };
    expect(run(root, home, bin, both).rows.get("G12")?.[4]).toBe("volume 1 of 1");
  });

  it("counts one more open gap when one input changes", () => {
    const before = readFileSync(hookLog, "utf-8");
    writeFileSync(hookLog, `${before}${" ".repeat(101_000_000)}\n${before}`);
    try {
      const result = run(root, home, bin);
      expect(result.total).toBe(1);
      expect(result.rows.get("G22")?.slice(1, 3)).toEqual(["open", "101"]);
    } finally {
      writeFileSync(hookLog, before);
    }
  });

  it("counts a startup receipt or a valid first-turn profile once per eligible chat", () => {
    const db = join(home, ".agentsview/sessions.db");
    const receipts = join(home, ".local/state/agentbrew/memory-profile-receipts");
    const receiptOnly = "00000000-0000-4000-8000-000000000001";
    const both = "00000000-0000-4000-8000-000000000004";
    execFileSync("sqlite3", [db], {
      input: `update sessions set id = '${receiptOnly}' where id = 'c1';
        update sessions set id = '${both}' where id = 'c4';
        update tool_calls set session_id = '${both}' where tool_use_id = 'c4';
        update tool_result_events set session_id = '${both}' where tool_use_id = 'c4';
        update tool_result_events set status = 'errored' where tool_use_id = 'c2';
        update tool_result_events set content = '=== BEHAVIORAL PROFILE (v1) ===' || char(10) || 'No data available yet.'
          where tool_use_id = 'c3';
        insert into messages(session_id,role,ordinal,content,source_type) values ('c5', 'user', 0, 'first prompt', 'user'),
          ('c5', 'user', 1, 'second prompt', 'user');`,
    });
    try {
      put(join(receipts, receiptOnly), "");
      put(join(receipts, both), "copy\n");
      expect(run(root, home, bin).rows.get("G16")?.slice(1, 3)).toEqual(["closed", "99.7"]);
      // An empty receipt is from before copies existed, so it was a fresh answer.
      const split = spawnSync("python3", ["-I", join(root, "revamp/memory-at-start.py")], {
        encoding: "utf8",
        env: { ...process.env, HOME: home },
      });
      expect(split.stderr.trim()).toBe("receipts: 1 fresh, 1 copy");
    } finally {
      rmSync(receipts, { recursive: true, force: true });
      execFileSync("sqlite3", [db], {
        input: `update sessions set id = 'c1' where id = '${receiptOnly}';
          update sessions set id = 'c4' where id = '${both}';
          update tool_calls set session_id = 'c4' where tool_use_id = 'c4';
          update tool_result_events set session_id = 'c4' where tool_use_id = 'c4';
          update tool_result_events set status = '' where tool_use_id = 'c2';
          update tool_result_events set content = '=== BEHAVIORAL PROFILE (v1) ===' || char(10) || '- note'
            where tool_use_id = 'c3';
          delete from messages where session_id = 'c5';`,
      });
    }
  });

  it("counts a first-turn profile when another tool runs first", () => {
    const db = join(home, ".agentsview/sessions.db");
    execFileSync("sqlite3", [db], {
      input: `insert into messages(session_id,role,ordinal,content,source_type) values ('c7', 'user', 0, 'first prompt', 'user'),
        ('c7', 'assistant', 1, 'tool call', 'assistant'), ('c7', 'user', 2, '', 'user');
        insert into tool_calls(session_id,tool_name,skill_name,observed_outcome,tool_use_id)
        values ('c7', 'Read', null, 'ok', 'earlier-tool');
        insert into tool_result_events values ('c7', '', 'tool output', 'earlier-tool', 1, 0);
        update tool_result_events set tool_call_message_ordinal = 3 where tool_use_id = 'c7';`,
    });
    try {
      const coverage = execFileSync("python3", ["-I", join(root, "revamp/memory-at-start.py")], {
        encoding: "utf8",
        env: { ...process.env, HOME: home },
      });
      expect(coverage.trim()).toBe("100.0 1000");
    } finally {
      execFileSync("sqlite3", [db], {
        input: `delete from messages where session_id = 'c7';
          delete from tool_calls where tool_use_id = 'earlier-tool';
          delete from tool_result_events where tool_use_id = 'earlier-tool';
          update tool_result_events set tool_call_message_ordinal = 2 where tool_use_id = 'c7';`,
      });
    }
  });

  it("counts the hook blocks in rotated logs, and needs rows back to the window start", () => {
    const before = readFileSync(hookLog, "utf-8");
    const rotated = join(dirname(hookLog), "hook-decisions.2026-01-01.jsonl");
    const blocks = Array.from({ length: 160 }, (_, i) =>
      JSON.stringify({ timestamp: daysAgo(1), hookId: "h", decision: "block", sessionId: `s${i % 16}` }),
    );
    try {
      writeFileSync(hookLog, allow(0));
      put(rotated, allow(15) + blocks.join("\n") + "\n");
      expect(run(root, home, bin).rows.get("G03")?.slice(1, 3)).toEqual(["open", "16"]);
      rmSync(rotated);
      expect(run(root, home, bin).rows.get("G03")?.[5]).toBe("not readable");
    } finally {
      rmSync(rotated, { force: true });
      writeFileSync(hookLog, before);
    }
  });

  it("keeps G15 open when the refusals were not checked against the viewer (#3163)", () => {
    const script = join(home, ".config/agentbrew/scripts/agent-perf.mjs");
    const before = readFileSync(script, "utf-8");
    try {
      writeFileSync(script, before.replace("unknown:0", "unknown:null"));
      expect(run(root, home, bin).rows.get("G15")?.[5]).toBe("not readable");
    } finally {
      writeFileSync(script, before);
    }
  });

  it("keeps G07 open for a record with no score", () => {
    const record = join(home, ".cache/agentbrew/skill-eval/a.json");
    writeFileSync(record, skillRecord(null));
    try {
      expect(run(root, home, bin).rows.get("G07")?.[1]).toBe("open");
    } finally {
      writeFileSync(record, skillRecord({}));
    }
  });

  it("closes no gap from a viewer that stopped 13 days ago", () => {
    const db = join(home, ".agentsview/sessions.db");
    cpSync(db, `${db}.saved`);
    try {
      execFileSync("sqlite3", [db], {
        input: "update sessions set started_at = strftime('%Y-%m-%dT%H:%M:%SZ','now','-13 days');",
      });
      const result = run(root, home, bin);
      for (const id of ["G03", "G05", "G11", "G12", "G13", "G16", "G17", "G18", "G19", "G20", "G25", "G26"])
        expect(result.rows.get(id)?.[5], id).toBe("not readable");
    } finally {
      cpSync(`${db}.saved`, db);
    }
  });

  it("counts long chats that start in a worker folder in G05 and no other chats", () => {
    const db = join(home, ".agentsview/sessions.db");
    const sql = (text: string) => execFileSync("sqlite3", [db, text]);
    const folder = (id: string, path: string) =>
      sql(`update sessions set compaction_count=5, start_cwd='${home}/${path}' where id='${id}'`);
    try {
      folder("c1", "apps/one");
      folder("c2", "orca/workspaces/one/my-sprint-notes");
      folder("c901", "orca/workspaces/one/sprint-one-c901");
      sql("update sessions set compaction_count=4 where id='c902'");
      expect(run(root, home, bin).rows.get("G05")?.[2]).toBe("1");
      ["finish-a", "fin2-b", "audit-c", "review-d"].forEach((name, i) => {
        folder(`c${903 + i}`, `orca/workspaces/one/${name}`);
      });
      expect(run(root, home, bin).rows.get("G05")?.slice(1, 3)).toEqual(["open", "5"]);
      // A chat keeps the folder that it started in. An old row without that folder uses its last one.
      sql("update sessions set cwd='/elsewhere' where id='c901'");
      sql(`update sessions set start_cwd='', cwd='${home}/orca/workspaces/one/sprint-old' where id='c1'`);
      expect(run(root, home, bin).rows.get("G05")?.[2]).toBe("6");
      sql("update sessions set start_cwd='/none' where agent='claude'");
      expect(run(root, home, bin).rows.get("G05")?.[5]).toBe("too little data");
    } finally {
      sql(`update sessions set cwd='${home}/apps/one' where id='c1'; update sessions set cwd=null where id='c901';
        update sessions set compaction_count=0, start_cwd=iif(cast(substr(id,2) as integer) > 900,
          '${home}/orca/workspaces/one/sprint-one-'||id, '') where agent='claude'`);
    }
  });

  it("counts only resident stale workers in G14", () => {
    const stub = join(bin, "orca");
    const before = readFileSync(stub, "utf-8");
    const done = { state: "done", stateStartedAt: Date.now() - 25 * 3600_000 };
    const agents = [
      { ...done, orcaSessionId: "live", structuredHostOwned: true },
      { ...done, paneKey: "asleep" },
      { ...done, paneKey: "recent", stateStartedAt: Date.now() },
      { ...done, paneKey: "busy", state: "working" },
    ];
    const worker = { worktreeId: "w", path: "repo/sprint-test", cliCreated: true, agents };
    const worktrees = [
      worker,
      { ...worker, worktreeId: "idle", agents: [] },
      { ...worker, cliCreated: false, worktreeId: "personal" },
      { ...worker, path: "repo/other", worktreeId: "other" },
    ];
    const snapshot = {
      processMemoryMetric: "footprint",
      unattributedTerminalCount: 0,
      worktrees: worktrees.map(({ worktreeId }) => ({
        worktreeId,
        chats: [{ agentSessionId: "live", memory: 1024 }],
        sessions: ["recent", "busy"].map((paneKey: string | null) => ({ paneKey, memory: 256 })),
      })),
    };
    const install = () =>
      writeFileSync(
        stub,
        `#!/bin/bash
if [ "$1" = diagnostics ]; then
  echo '${JSON.stringify({ result: snapshot })}'
else
  echo '${JSON.stringify({ result: { truncated: false, worktrees } })}'
fi\n`,
      );
    try {
      install();
      const { rows } = run(root, home, bin);
      expect(rows.get("G14")?.[2]).toBe("1");
      const terminal = { paneKey: null, memory: 256 };
      snapshot.worktrees[1].sessions.push(terminal);
      install();
      expect(run(root, home, bin).rows.get("G14")?.[2]).toBe("1");
      snapshot.worktrees[1].sessions.pop();
      snapshot.worktrees[0].sessions.push(terminal);
      install();
      expect(run(root, home, bin).rows.get("G14")?.[5]).toBe("not readable");
      snapshot.worktrees[0].sessions.pop();
      snapshot.worktrees[1].sessions.push({ paneKey: "", memory: 256 });
      install();
      expect(run(root, home, bin).rows.get("G14")?.[5]).toBe("not readable");
      snapshot.worktrees[1].sessions.pop();
      snapshot.worktrees[0].chats[0].memory = 0;
      install();
      expect(run(root, home, bin).rows.get("G14")?.slice(1, 3)).toEqual(["closed", "0"]);
      snapshot.worktrees[0].chats[0].memory = 1024;
      snapshot.worktrees[0].sessions.push({ paneKey: "asleep", memory: 256 });
      install();
      expect(run(root, home, bin).rows.get("G14")?.[2]).toBe("2");
      snapshot.unattributedTerminalCount = 1;
      install();
      expect(run(root, home, bin).rows.get("G14")?.[5]).toBe("not readable");
    } finally {
      writeFileSync(stub, before);
    }
  });

  it("keeps G14 open when the chat list is cut off", () => {
    const stub = join(bin, "orca");
    const before = readFileSync(stub, "utf-8");
    writeFileSync(stub, `#!/bin/bash\necho '{"result":{"truncated":true,"worktrees":[{"agents":[]}]}}'\n`);
    try {
      expect(run(root, home, bin).rows.get("G14")?.[5]).toBe("not readable");
    } finally {
      writeFileSync(stub, before);
    }
  });

  it("counts every gap as open, never closed, when no local source exists", () => {
    const empty = join(scratch, "empty");
    const emptyHome = join(empty, "home");
    mkdirSync(emptyHome, { recursive: true });
    for (const file of ["usage-gaps.sh", "data/usage-gaps.tsv"])
      cpSync(join(REVAMP, file), join(empty, "revamp", file));
    const result = run(empty, emptyHome, toolBin(empty, { gh: "exit 1" }));
    expect(result.status).toBe(0);
    expect(result.rows.size).toBe(26);
    expect(result.total).toBe(26);
  });
});

describe("G01 reads the queue log in local time (#3163)", () => {
  const command = table.find((line) => line.startsWith("G01\t"))?.split("\t")[5] ?? "";
  const MINUTE = 60_000;
  const DAY = 86_400_000;
  const dayOfYear = (ms: number) => Math.floor((ms - Date.UTC(new Date(ms).getUTCFullYear(), 0, 0)) / DAY);
  // heavy-run stamps each line with local time and no offset.
  const stamp = (ms: number, offsetHours: number) => new Date(ms + offsetHours * 3_600_000).toISOString().slice(0, 19);

  // The percentile needs several rows: 20 inside the window, one before it.
  function read(tz: string, [before, inside]: string[]) {
    return readWaits(tz, [before, ...Array<string>(20).fill(inside)]);
  }

  function readWaits(tz: string, lines: string[]) {
    const home = mkdtempSync(join(scratch, "g01-"));
    put(join(home, ".local/state/dotfiles/heavy-run-waits.log"), lines.join("\n") + "\n");
    const bin = toolBin(home, {});
    return spawnSync("bash", ["-c", `set -o pipefail; ${command}`], {
      encoding: "utf-8",
      env: { HOME: home, PATH: [bin, "/usr/bin", "/bin"].join(delimiter), TZ: tz },
    }).stdout.trim();
  }

  it.each([
    ["west of UTC", "STD10", -10],
    ["east of UTC", "STD-10", 10],
  ])("holds each start of the last 14 days, %s", (_name, tz, offset) => {
    const cut = Date.now() - 14 * DAY;
    const lines = [`${stamp(cut - 30 * MINUTE, offset)} waited=900`, `${stamp(cut + 30 * MINUTE, offset)} waited=7`];
    expect(read(tz, lines)).toBe("7 20");
  });

  it.each([
    [2000, 1900],
    [2001, 1901],
    [2002, 1902],
    [2020, 1919],
  ])("selects the first wait covering 95 percent of %i runs at rank %i", (count, rank) => {
    const now = stamp(Date.now(), 0);
    const lines = Array.from({ length: count }, (_, i) => `${now} waited=${i < rank - 1 ? 7 : 900}`);
    expect(readWaits("UTC", lines)).toBe(`900 ${count}`);
    lines[rank - 1] = `${now} waited=7`;
    expect(readWaits("UTC", lines)).toBe(`7 ${count}`);
  });

  it("uses the offset at the cut when daylight saving began inside the window", () => {
    const now = Date.now();
    const cut = now - 14 * DAY;
    // Summer time, one hour ahead, from 7 days ago to 100 days from now.
    const tz = `STD0DST,${dayOfYear(now - 7 * DAY) % 365},${dayOfYear(now + 100 * DAY) % 365}`;
    const lines = [`${stamp(cut - 30 * MINUTE, 0)} waited=900`, `${stamp(cut + 30 * MINUTE, 0)} waited=7`];
    expect(read(tz, lines)).toBe("7 20");
  });
});
