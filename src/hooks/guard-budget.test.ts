/**
 * A guard hook that passes its timeout is ignored, so the guarded action runs
 * (#1365). Each PreToolUse guard in the manifest must give a decision before the
 * deployed timeout and within its process budget, for relative paths and a
 * compound command. Rule: docs/hook-protocol.md "Guard hook budget".
 */
import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { manifestEntryToManagedHook, resolveManifest } from "./manifest.js";

const repo = resolve(import.meta.dirname, "../..");

/** Process starts one guard may use for one of the inputs below. */
const LAUNCH_BUDGET = 8;
/** Room for every input of one guard; each run has its own deadline. */
const GUARD_TEST_TIMEOUT_MS = 90_000;
/** Guards that were over the budget when their input was added. Lower these; never raise one. */
const OVER_BUDGET: Record<string, number> = {
  "async-human-comms-blocks": 12,
  "background-suite-fail-fast": 10,
  "code-no-timestamps": 11,
  "gdoc-surgical-edit-only": 10,
  "gh-pr-body-no-review-response": 9,
  "gh-pr-body-requires-rationale": 9,
  "manual-test-steps-start-at-app-url": 9,
};

/** The programs that get a recording shim. No other program is on PATH. */
const TOOLS = [
  "awk",
  "basename",
  "bash",
  "cat",
  "cksum",
  "cp",
  "cut",
  "date",
  "dirname",
  "env",
  "find",
  "gh",
  "git",
  "grep",
  "head",
  "jq",
  "ls",
  "mkdir",
  "mktemp",
  "mv",
  "node",
  "perl",
  "python3",
  "readlink",
  "realpath",
  "rm",
  "sed",
  "sort",
  "stat",
  "tail",
  "tee",
  "touch",
  "tr",
  "uname",
  "uniq",
  "wc",
  "xargs",
];

/** About 20 KB: a short command, then heredoc code with quotes, brackets and dollar signs. */
const LONG_COMMAND = [
  "git status --short && cat > sample.ts <<'EOF'",
  ...Array.from({ length: 400 }, (_, i) => `const a_${i} = fn("x", [1], {k: \`\${v}\`}) # $HOME (ok)`),
  "EOF",
  "",
].join("\n");

const INPUTS = [
  { tool_name: "Bash", tool_input: { command: LONG_COMMAND } },
  {
    tool_name: "Bash",
    tool_input: { command: "cd ./sub && git status --short; ls ../sub | head -n 1 && echo done" },
  },
  { tool_name: "Write", tool_input: { file_path: "sub/sample.ts", content: "export const sample = 1;\n" } },
  { tool_name: "Edit", tool_input: { file_path: "../sample.test.ts", old_string: "a", new_string: "b" } },
  { tool_name: "mcp__drive__update_document", tool_input: { documentId: "sample" } },
  { tool_name: "mcp__slack__send_message", tool_input: { channel_id: "C0ENG", message: "The build is green." } },
  { tool_name: "mcp__atlassian__createJiraIssue", tool_input: { projectKey: "PROJ" } },
];

const guards = resolveManifest(repo, { overlayPath: join(repo, "no-overlay.yaml"), requireCanonical: true })
  .hooks.filter((hook) => hook.event === "PreToolUse" && hook.verdict === "block")
  .map((hook) => ({
    ...hook,
    timeoutMs: (manifestEntryToManagedHook(hook, repo).timeout ?? 0) * 1000,
    inputs: INPUTS.filter((input) => !hook.matcher || new RegExp(`^(?:${hook.matcher})$`).test(input.tool_name)),
  }));

function onPath(name: string): string | undefined {
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    const path = join(folder, name);
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {}
  }
  return undefined;
}

let scratch: string;
let shims: string;
let runs = 0;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "agentbrew-guard-budget-"));
  shims = join(scratch, "bin");
  mkdirSync(shims);
  mkdirSync(join(scratch, "sub"));
  for (const tool of TOOLS) {
    const real = onPath(tool);
    if (!real) continue;
    const shim = `#!/bin/bash\nprintf '%s\\n' ${tool} >>"$GUARD_RECEIPT"\nPATH="$GUARD_HOST_PATH" exec '${real}' "$@"\n`;
    writeFileSync(join(shims, tool), shim, { mode: 0o755 });
  }
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Run one hook command and throw when it gives no decision inside its budget. */
async function runGuard(
  args: string[],
  input: object,
  timeoutMs: number,
  budget: number,
  sampleLogSize = false,
): Promise<number> {
  const receipt = join(scratch, `launches-${runs++}`);
  writeFileSync(receipt, "");
  const log = join(scratch, sampleLogSize ? `sampled-decisions-${runs}.jsonl` : "decisions.jsonl");
  if (sampleLogSize) writeFileSync(log, `${JSON.stringify({ timestamp: new Date().toISOString() })}\n`);
  // Its own process group, so the deadline also stops a looping child.
  const child = spawn("/bin/bash", args, {
    cwd: scratch,
    detached: true,
    env: {
      HOME: scratch,
      TMPDIR: scratch,
      PATH: shims,
      HOOK_PYTHON: join(shims, "python3"),
      HOOK_DECISIONS_LOG: log,
      ...(sampleLogSize ? { HOOK_DECISIONS_TEST_CHECK_SIZE: "1" } : {}),
      GUARD_RECEIPT: receipt,
      GUARD_HOST_PATH: process.env.PATH,
    },
    stdio: ["pipe", "ignore", "pipe"],
  });
  let stderr = "";
  let late = false;
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(input));
  const timer = setTimeout(() => {
    late = true;
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  }, timeoutMs);
  const status = await new Promise<number | null>((done, fail) => {
    child.on("error", fail);
    child.on("close", done);
  });
  clearTimeout(timer);

  if (late) throw new Error(`no decision before the ${timeoutMs} ms timeout`);
  if (status !== 0 && status !== 2) throw new Error(`no decision, exit ${status}: ${stderr}`);
  if (stderr.includes("command not found")) throw new Error(`add the program to TOOLS: ${stderr}`);
  const launches = readFileSync(receipt, "utf8").split("\n").filter(Boolean);
  if (launches.length > budget) {
    throw new Error(`${launches.length} process starts, budget ${budget}: ${launches.join(" ")}`);
  }
  return status;
}

describe("guard hook budget helper", () => {
  const input = { tool_name: "Bash", tool_input: { command: "ls" } };

  it("passes a guard that decides in time", async () => {
    await expect(runGuard(["-c", "cat >/dev/null; exit 2"], input, 10_000, 1)).resolves.toBe(2);
  });

  it("fails a guard that loops", async () => {
    await expect(runGuard(["-c", "while :; do :; done"], input, 500, LAUNCH_BUDGET)).rejects.toThrow(
      "no decision before the 500 ms timeout",
    );
  });

  it("fails a guard that starts too many processes", async () => {
    await expect(runGuard(["-c", "date; date; date"], input, 10_000, 2)).rejects.toThrow(
      "3 process starts, budget 2: date date date",
    );
  });
});

describe("PreToolUse guard hooks", () => {
  it("each has a timeout of at least 15 s and an input to run with", () => {
    expect(guards.length).toBeGreaterThan(0);
    expect(guards.filter((guard) => guard.timeoutMs < 15_000 || guard.inputs.length === 0)).toEqual([]);
  });

  it("lists only guards that still exist as over budget", () => {
    const ids = guards.map((guard) => guard.id);
    expect(Object.keys(OVER_BUDGET).filter((id) => !ids.includes(id))).toEqual([]);
  });

  it.each(guards)(
    "$id decides in time and within its process budget",
    async (guard) => {
      for (const input of guard.inputs) {
        const event = { ...input, hook_event_name: "PreToolUse", cwd: ".", session_id: "guard-budget" };
        await runGuard(
          [join(repo, "hooks", guard.script)],
          event,
          guard.timeoutMs,
          OVER_BUDGET[guard.id] ?? LAUNCH_BUDGET,
          guard.id === "gh-pr-agent-artifacts-require-tests",
        );
      }
    },
    GUARD_TEST_TIMEOUT_MS,
  );
});
