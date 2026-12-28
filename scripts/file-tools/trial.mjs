import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { codexArgs, codexPlan, parseCodex } from "./codex.mjs";
import { captureTree, replayTree } from "./replay.mjs";
import { plan, tasks } from "./tasks.mjs";

const earliest = Date.parse("2026-12-27T10:00:00-05:00");
const codexMetrics = ["input", "cacheReads", "output", "steps", "ms"];
const claudeMetrics = ["input", "uncached", "cacheReads", "cacheWrites", "steps", "ms"];
const number = (n) => Number.isSafeInteger(n) && n >= 0;
export const slotDirectory = () => join(userInfo().homedir, ".cache", "agentbrew", "file-tools-trial", "slots");

export function measure({ usage, num_turns }) {
  const {
    input_tokens: uncached,
    cache_read_input_tokens: cacheReads,
    cache_creation_input_tokens: cacheWrites,
  } = usage ?? {};
  if (![uncached, cacheReads, cacheWrites, num_turns].every(number))
    throw Error("Incomplete usage. Stop and inspect the failed attempt.");
  return { input: uncached + cacheReads + cacheWrites, uncached, cacheReads, cacheWrites, steps: num_turns };
}

function readSlot(dir, item, i) {
  const metrics = item.repeat ? codexMetrics : claudeMetrics;
  const failed = { ...item, pass: false, replayed: false, ...Object.fromEntries(metrics.map((key) => [key, null])) };
  try {
    const path = join(dir, String(i));
    if (!lstatSync(path).isFile()) return failed;
    const row = JSON.parse(readFileSync(path, "utf8"));
    if (
      row.repeat !== item.repeat ||
      (item.repeat && row.cacheReads > row.input) ||
      row.task !== item.task ||
      row.tools !== item.tools ||
      typeof row.pass !== "boolean" ||
      typeof row.replayed !== "boolean" ||
      !metrics.every((k) => number(row[k]))
    )
      return failed;
    for (const key of metrics) failed[key] = row[key];
    return { ...failed, pass: row.pass && row.replayed, replayed: row.replayed };
  } catch {
    return failed;
  }
}
export const report = (dir, schedule = plan) => schedule.map((item, i) => readSlot(dir, item, i));

function reserve(path) {
  try {
    closeSync(openSync(path, "wx", 0o600));
    return true;
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  }
}

function checkWindow(now, schedule) {
  if (!(now > earliest)) throw Error("Trial window has not opened");
  if (schedule.length !== (schedule === codexPlan ? 90 : 40)) throw Error("Unexpected call budget");
}

// Each exclusive file is a pilot-wide reservation, even if the process dies.
export async function run(dir, now, attempt, schedule = plan) {
  checkWindow(now, schedule);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw Error("Private slot directory required");
  for (const [i, item] of schedule.entries()) {
    const path = join(dir, String(i));
    if (!reserve(path)) continue;
    const result = await attempt(item, i);
    const row = {
      ...item,
      pass: result.pass && result.replayed,
      replayed: result.replayed,
      ms: result.ms,
      ...(item.repeat ? Object.fromEntries(codexMetrics.map((k) => [k, result[k]])) : measure(result)),
    };
    const temp = `${path}.partial`;
    writeFileSync(temp, `${JSON.stringify(row)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  }
}

export function summary(rows) {
  const metrics = rows[0]?.repeat ? codexMetrics : claudeMetrics;
  const totals = [...new Set(rows.map((row) => row.tools))].map((tools) => {
    const group = rows.filter((row) => row.tools === tools);
    const total = (key) => (group.every((r) => number(r[key])) ? group.reduce((sum, r) => sum + r[key], 0) : null);
    return {
      tools,
      pass: group.filter((r) => r.pass).length,
      replayed: group.filter((r) => r.replayed).length,
      ...Object.fromEntries(metrics.map((k) => [k, total(k)])),
    };
  });
  const baseline = totals.find((t) => t.tools === "default")?.input;
  return totals.map((row) => ({
    ...row,
    savedPercent: baseline && row.input !== null ? 100 * (1 - row.input / baseline) : null,
  }));
}

// Only Git uses a clean environment. The CLIs use their normal login.
function localGit(cwd, [cmd, ...args]) {
  return spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: 15000,
    env: {
      PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_DIR: join(cwd, ".git"),
      GIT_WORK_TREE: cwd,
    },
  });
}

const permissions = ["Bash", "Read", "Edit", "Write", "Glob", "Grep"];

function validInit(event, arm) {
  if (event?.type !== "system" || event.subtype !== "init") return false;
  const { tools, mcp_servers: servers = [] } = event;
  if (!Array.isArray(servers) || servers.length || !Array.isArray(tools)) return false;
  if (tools.some((name) => typeof name !== "string" || !name || /^(mcp__|artifact)/i.test(name))) return false;
  // The baseline exposes all native tools, including those requiring approval.
  const required = arm === "default" ? permissions : arm.split(",");
  return (arm === "default" || tools.length === required.length) && required.every((name) => tools.includes(name));
}

function parseEvent(line) {
  try {
    return JSON.parse(line);
  } catch {
    throw Error("Invalid Claude stream");
  }
}

async function parseStream(lines, arm) {
  let initialized = false;
  let result;
  for await (const line of lines) {
    const event = parseEvent(line);
    if (event?.type === "system" && event.subtype !== "init") continue;
    if (!initialized) {
      if (!validInit(event, arm)) throw Error("Unexpected Claude init or tool list");
      initialized = true;
    } else if (event?.subtype === "init" || result) {
      throw Error("Unexpected Claude stream sequence");
    } else if (event?.type === "result") {
      result = event;
    }
  }
  if (!result) throw Error("Missing Claude init or result");
  return result;
}

async function readResult(child, arm, prompt, parse) {
  const closed = new Promise((resolve) => {
    child.on("error", () => resolve(null));
    child.once("close", resolve);
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stdin.on("error", () => child.kill("SIGKILL"));
  child.stdin.end(prompt);
  try {
    const result = await parse(lines, arm);
    return { status: await closed, result };
  } catch (error) {
    child.kill("SIGKILL");
    await closed;
    throw error;
  }
}

function claudeArgs(tools) {
  const args = [
    "-p",
    "--model",
    "claude-sonnet-5-6",
    "--effort",
    "medium",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--output-format",
    "stream-json",
    "--verbose",
    "--settings",
    '{"enableArtifact":false}',
    "--permission-mode",
    "acceptEdits",
    "--allowedTools",
    ...permissions,
  ];
  if (tools !== "default") args.push("--tools", tools);
  return args;
}

export async function attemptTask({ task, tools, repeat }, launch = spawn) {
  const [, input, instruction, expected] = tasks.find((t) => t[0] === task);
  const cwd = mkdtempSync(join(tmpdir(), "file-trial-"));
  try {
    if (localGit(cwd, ["git", "init", "-q", "--template="]).status !== 0)
      throw Error("Cannot initialize the trial repository");
    writeFileSync(join(cwd, "sample.txt"), `${input}\n`);
    const args = repeat ? codexArgs(tools) : claudeArgs(tools);
    const start = performance.now();
    const child = launch(repeat ? "codex" : "claude", args, {
      cwd,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 180000,
      killSignal: "SIGKILL",
    });
    const { status, result } = await readResult(
      child,
      tools,
      `Edit only sample.txt in this folder. ${instruction} End with a newline. Do not create other files.`,
      repeat ? parseCodex : parseStream,
    );
    const ms = Math.round(performance.now() - start);
    if (!lstatSync(join(cwd, ".git")).isDirectory()) throw Error("Trial repository missing");
    const replayed = replayTree(captureTree(localGit, cwd), `${expected}\n`, result.session_id);
    if (repeat) {
      const { input, cacheReads, output, steps } = result;
      return { pass: status === 0 && replayed, replayed, ms, input, cacheReads, output, steps };
    }
    const pass = status === 0 && result.is_error === false && result.subtype === "success" && replayed;
    return { pass, replayed, ms, usage: result.usage, num_turns: result.num_turns };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function main(args) {
  const codex = args[0] === "--codex";
  if (codex) args.shift();
  const schedule = codex ? codexPlan : plan;
  if (!args.length) return console.log(JSON.stringify(schedule));
  if (args.length !== 1 || !["--run", "--report"].includes(args[0])) throw Error("Use --run or --report");
  const slots = codex ? join(slotDirectory(), "..", "codex") : slotDirectory();
  try {
    if (args[0] === "--run") {
      const worker = () => run(slots, Date.now(), (item) => attemptTask(item), schedule);
      const results = await Promise.allSettled(Array.from({ length: codex ? 4 : 1 }, worker));
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    }
  } finally {
    const rows = report(slots, schedule);
    const display = (items) =>
      console.table(
        codex ? items.map(({ ms, ...row }) => ({ ...row, seconds: ms === null ? null : ms / 1000 })) : items,
      );
    display(rows);
    display(summary(rows));
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
