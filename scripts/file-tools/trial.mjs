import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { plan, tasks } from "./tasks.mjs";

const earliest = Date.parse("2026-12-27T10:00:00-05:00");

export function score(cwd, expected, result) {
  const file = join(cwd, "sample.txt");
  return (
    result.is_error === false &&
    result.subtype === "success" &&
    readdirSync(cwd).length === 1 &&
    existsSync(file) &&
    lstatSync(file).isFile() &&
    readFileSync(file, "utf8") === expected + "\n"
  );
}

export function measure(result) {
  const u = result.usage;
  const tokens = [u.input_tokens, u.cache_creation_input_tokens ?? 0, u.cache_read_input_tokens ?? 0];
  if (![...tokens, result.num_turns].every((n) => Number.isSafeInteger(n) && n >= 0)) throw Error("Invalid metrics");
  return { input: tokens.reduce((a, b) => a + b), uncached: tokens[0], steps: result.num_turns };
}

export function run(dir, now = Date.now(), launch = spawnSync) {
  if (!(now > earliest)) throw Error("Trial window has not opened");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (plan.length !== 30) throw Error("Unexpected call budget");
  for (const [i, { task, tools }] of plan.entries()) {
    // Reserve before launch. Crashes consume a slot even without a result.
    const slot = join(dir, String(i));
    try {
      closeSync(openSync(slot, "wx", 0o600));
    } catch (e) {
      if (e.code === "EEXIST") continue;
      throw e;
    }
    const [, input, instruction, expected] = tasks.find((t) => t[0] === task);
    const cwd = mkdtempSync(join(tmpdir(), "tool-trial-"));
    try {
      writeFileSync(join(cwd, "sample.txt"), input + "\n");
      const prompt =
        "Edit only sample.txt in this folder. " + instruction + " End with a newline. Do not create other files.";
      const start = performance.now();
      const proc = launch(
        "claude",
        [
          "-p",
          "--model",
          "sonnet",
          "--effort",
          "medium",
          "--output-format",
          "json",
          "--tools",
          tools,
          "--strict-mcp-config",
          "--no-session-persistence",
          "--max-turns",
          "12",
          "--permission-mode",
          "acceptEdits",
          "--settings",
          JSON.stringify({ sandbox: { enabled: true, allowUnsandboxedCommands: false } }),
        ],
        { cwd, input: prompt, encoding: "utf8", timeout: 180000 },
      );
      const ms = Math.round(performance.now() - start);
      let row = { task, tools, ms, pass: false, input: null, steps: null };
      try {
        const result = JSON.parse(proc.stdout);
        row = { ...row, ...measure(result), pass: proc.status === 0 && score(cwd, expected, result) };
      } catch {
        /* Do not persist raw errors or model output. */
      }
      writeFileSync(slot, JSON.stringify(row) + "\n");
      if (row.input === null) throw Error("Missing metrics. Inspect the isolated runner before resuming.");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length === 2) console.log(JSON.stringify(plan));
  else if (process.argv.length === 3 && process.argv[2] === "--run") {
    const gitDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
    }).trimEnd();
    const dir = join(gitDir, "agentbrew-2849-pilot");
    run(dir);
    const rows = plan.map((item, i) => {
      const line = readFileSync(join(dir, String(i)), "utf8").trim();
      return line ? JSON.parse(line) : { ...item, pass: false, input: null };
    });
    console.table(rows);
    console.table(summary(rows));
  } else throw Error("Use no arguments to plan or --run in an isolated worker");
}

export function summary(rows) {
  const totals = [...new Set(rows.map((row) => row.tools))].map((tools) => {
    const group = rows.filter((row) => row.tools === tools);
    const total = (key) =>
      group.every((r) => Number.isFinite(r[key])) ? group.reduce((sum, r) => sum + r[key], 0) : null;
    return {
      tools,
      pass: group.filter((r) => r.pass).length,
      input: total("input"),
      steps: total("steps"),
      ms: total("ms"),
    };
  });
  const baseline = totals.find((t) => t.tools === "default")?.input;
  return totals.map((row) => ({
    ...row,
    savedPercent: baseline && row.input !== null ? 100 * (1 - row.input / baseline) : null,
  }));
}
