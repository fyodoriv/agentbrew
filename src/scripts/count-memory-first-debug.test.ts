import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

const script = fileURLToPath(new URL("../../scripts/count-memory-first-debug.mjs", import.meta.url));

type Step = "search" | { command: string; result: "ok" | "fail" | "blocked" };

const fail = (command = "npm run thing"): Step => ({ command, result: "fail" });
const ok = (command = "npm run thing"): Step => ({ command, result: "ok" });

function claudeRows(steps: Step[], timestamp = "2026-12-01T10:00:00Z") {
  return steps.flatMap((step, i) => {
    const id = `call-${i}`;
    const use =
      step === "search"
        ? { type: "tool_use", id, name: "mcp__memory__memory_search", input: { query: "q" } }
        : { type: "tool_use", id, name: "Bash", input: { command: step.command } };
    const content =
      step === "search"
        ? "found"
        : step.result === "fail"
          ? "Exit code 1\nboom"
          : step.result === "blocked"
            ? "PreToolUse:Bash hook error: blocked"
            : "fine";
    const isError = step !== "search" && step.result !== "ok";
    return [
      { type: "assistant", timestamp, message: { content: [use] } },
      {
        type: "user",
        timestamp,
        message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
      },
    ];
  });
}

function codexRows(steps: Step[]) {
  return steps.flatMap((step, i) => {
    const call_id = `call-${i}`;
    const call =
      step === "search"
        ? { type: "function_call", name: "mcp__memory__memory_search", arguments: "{}", call_id }
        : {
            type: "function_call",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: step.command }),
            call_id,
          };
    const code = step !== "search" && step.result === "fail" ? 1 : 0;
    const output = `Wall time: 1s\nProcess exited with code ${code}\nOutput:\nProcess exited with code 9`;
    return [call, { type: "function_call_output", call_id, output }].map((payload) => ({
      type: "response_item",
      timestamp: "2026-12-01T10:00:00Z",
      payload,
    }));
  });
}

/** The newer Codex format: one `exec` call that runs JavaScript. */
function codexScriptRows(commands: number) {
  const call = `const r = await tools.exec_command({workdir: "/x", cmd: "npm test"}); text(r)`;
  const rows = (call_id: string, input: string, result: string) =>
    [
      { type: "custom_tool_call", name: "exec", call_id, input },
      {
        type: "custom_tool_call_output",
        call_id,
        output: [{ text: "Script completed\nOutput:\n" }, { text: result }],
      },
    ].map((payload) => ({ type: "response_item", timestamp: "2026-12-01T10:00:00Z", payload }));
  return [
    ...rows("search", "await tools.mcp__memory__memory_search({query: 'q'})", "[]"),
    ...["a", "b", "c"].flatMap((id) => rows(id, Array(commands).fill(call).join(";"), '{"exit_code":1}')),
  ];
}

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "memory-first-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const claude = join(root, "claude");
  const codex = join(root, "codex");
  const write = (dir: string, name: string, rows: object[]) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n{"partial`);
  };
  const dirs = ["--claude-dir", claude, "--codex-dir", codex];
  return {
    claudeChat: (name: string, rows: object[]) => write(join(claude, "project"), `${name}.jsonl`, rows),
    subagentChat: (rows: object[]) => write(join(claude, "project", "session", "subagents"), "agent.jsonl", rows),
    codexChat: (rows: object[]) => write(join(codex, "2026", "12", "01"), "rollout.jsonl", rows),
    text: (...args: string[]) => execFileSync(process.execPath, [script, ...dirs, ...args], { encoding: "utf8" }),
    count(...args: string[]) {
      return JSON.parse(this.text("--json", ...args));
    },
  };
}

it.each([
  { name: "a search at the start", steps: ["search", fail(), fail(), fail()], first: 1, after: 0, third: 1 },
  {
    name: "a search after the second failure",
    steps: [fail(), fail(), "search", fail()],
    first: 1,
    after: 1,
    third: 1,
  },
  { name: "a search after the third failure", steps: [fail(), fail(), fail(), "search"], first: 0, after: 0, third: 1 },
  { name: "a search after the fix", steps: [fail(), fail(), ok(), "search"], first: 0, after: 0, third: 0 },
  { name: "no search and no third try", steps: [fail(), fail()], first: 0, after: 0, third: 0 },
] as { name: string; steps: Step[]; first: number; after: number; third: number }[])("judges $name on both hosts", ({
  steps,
  first,
  after,
  third,
}) => {
  const box = scratch();
  box.claudeChat("one", claudeRows(steps));
  box.codexChat(codexRows(steps));

  const result = box.count();

  const expected = { debugSessions: 1, searchedFirst: first, searchedAfterSecond: after, reachedThird: third };
  expect(result.claude).toMatchObject(expected);
  expect(result.codex).toMatchObject(expected);
});

it.each([
  { commands: 1, debugSessions: 1 },
  { commands: 2, debugSessions: 0 },
])("reads a Codex script that runs $commands command(s)", ({ commands, debugSessions }) => {
  const box = scratch();
  box.codexChat(codexScriptRows(commands));

  expect(box.count().codex).toMatchObject({ debugSessions, searchedFirst: debugSessions });
});

it("counts only repeated failures of one attempt that really ran", () => {
  const box = scratch();
  box.claudeChat("different", claudeRows([fail("npm test a"), fail("npm test b")]));
  box.claudeChat("fixed", claudeRows([fail(), ok(), fail()]));
  box.claudeChat("blocked", claudeRows([fail(), { command: "npm run thing", result: "blocked" }]));
  box.claudeChat("wrapped", claudeRows([fail("cd /x && heavy-run npm test 2>&1 | tail -5"), fail("npm test")]));
  box.subagentChat(claudeRows([fail(), fail()]));

  expect(box.count().claude).toMatchObject({ chats: 4, chatsWithCommands: 4, debugSessions: 1 });
});

const piped = "npm run thing 2>&1 | tail -5";

it.each([
  { name: "a piped run that exits 0 as no fix", steps: [fail(), ok(piped), fail()], debugSessions: 1 },
  { name: "a piped run that exits non-zero as a failure", steps: [fail(), fail(piped)], debugSessions: 1 },
])("counts $name on both hosts", ({ steps, debugSessions }) => {
  const box = scratch();
  box.claudeChat("one", claudeRows(steps));
  box.codexChat(codexRows(steps));

  expect(box.count().total).toMatchObject({ debugSessions: debugSessions * 2, reachedThird: 0 });
});

/** One Claude Code shell call and its result. */
function claudeCall(id: string, input: object, content: string, isError: boolean, type?: string) {
  return [
    { type: type ?? "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input }] } },
    {
      type: type ?? "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
    },
  ];
}

const command = "npm run thing";
const failed = (id: string, type?: string) => claudeCall(id, { command }, "Exit code 1", true, type);

it.each([
  {
    name: "a background start is no fix",
    rows: [...failed("a"), ...claudeCall("b", { command, run_in_background: true }, "started", false), ...failed("c")],
    debugSessions: 1,
  },
  {
    name: "a timeout is a failure",
    rows: [...failed("a"), ...claudeCall("b", { command }, "Command timed out after 2m", true)],
    debugSessions: 1,
  },
  {
    name: "a copy in another row type is not a second failure",
    rows: [...failed("a"), ...failed("a", "api-request-blob")],
    debugSessions: 0,
  },
])("reads Claude Code rows: $name", ({ rows, debugSessions }) => {
  const box = scratch();
  box.claudeChat("one", rows);

  expect(box.count().claude).toMatchObject({ chats: 1, debugSessions });
});

/** One Codex `exec_command` call and its raw output. */
function codexCall(call_id: string, args: object, output: string) {
  return [
    { type: "function_call", name: "exec_command", arguments: JSON.stringify(args), call_id },
    { type: "function_call_output", call_id, output },
  ].map((payload) => ({ type: "response_item", payload }));
}

const exited = "Process exited with code 1\nOutput:\n";
const running = "Process running with session ID 5\nOutput:\nProcess exited with code 1";

it.each([
  { name: "a command still running is no failure", args: [{ cmd: command }], output: running, debugSessions: 0 },
  {
    name: "two exit codes in one output prove nothing",
    args: [{ cmd: command }],
    output: '{"exit_code":1} {"exit_code":1}',
    debugSessions: 0,
  },
  {
    name: "a `bash -lc` wrapper is the same attempt as its script",
    args: [{ command: ["bash", "-lc", command] }, { cmd: command }],
    output: exited,
    debugSessions: 1,
  },
])("reads Codex rows: $name", ({ args, output, debugSessions }) => {
  const box = scratch();
  const calls = args.length === 1 ? [args[0], args[0]] : args;
  box.codexChat(calls.flatMap((arg, i) => codexCall(`call-${i}`, arg as object, output)));

  expect(box.count().codex).toMatchObject({ chats: 1, debugSessions });
});

it("counts a chat whose only command was piped as one with commands", () => {
  const box = scratch();
  box.claudeChat("one", claudeRows([ok(piped)]));

  expect(box.count().claude).toMatchObject({ chatsWithCommands: 1, debugSessions: 0 });
});

it("selects chats by start time", () => {
  const box = scratch();
  box.claudeChat("before", claudeRows([fail(), fail()], "2026-12-01T10:00:00Z"));
  box.claudeChat("after", claudeRows(["search", fail(), fail()], "2026-12-10T10:00:00Z"));

  expect(box.count("--until", "2026-12-05").total).toMatchObject({ chats: 1, searchedFirst: 0 });
  expect(box.count("--since", "2026-12-05").total).toMatchObject({ chats: 1, searchedFirst: 1 });
});

it("prints counts and the share, with no chat content", () => {
  const box = scratch();
  box.claudeChat("secret-name", claudeRows(["search", fail("secret-command"), fail("secret-command")]));
  box.claudeChat("other", claudeRows([fail("secret-command"), fail("secret-command")]));

  const text = box.text();

  expect(text).toContain("searched memory first: 50%");
  expect(text).not.toContain("secret");
});

it("reports no share when there are no chats", () => {
  expect(scratch().text()).toContain("searched memory first: no debug sessions");
});

it.each([["--since", "soon"], ["--unknown"], ["--until"]])("rejects %s %s", (...args) => {
  expect(spawnSync(process.execPath, [script, ...args.filter(Boolean)]).status).toBe(2);
});
