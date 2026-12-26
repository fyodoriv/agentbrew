import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { plan } from "./tasks.mjs";
import { withWorker } from "./worker.mjs";

const earliest = Date.parse("2026-12-27T10:00:00-05:00");
const metrics = ["input", "uncached", "cacheReads", "cacheWrites", "steps", "ms"];
const number = (n) => Number.isSafeInteger(n) && n >= 0;
export const slotDirectory = (home) => join(home, ".cache", "agentbrew", "file-tools-trial", "slots");

export function measure({ usage, num_turns }) {
  const {
    input_tokens: uncached,
    cache_read_input_tokens: cacheReads,
    cache_creation_input_tokens: cacheWrites,
  } = usage ?? {};
  if (![uncached, cacheReads, cacheWrites, num_turns].every(number))
    throw Error("Incomplete usage. Stop and check fresh sign-in.");
  return { input: uncached + cacheReads + cacheWrites, uncached, cacheReads, cacheWrites, steps: num_turns };
}

function readSlot(dir, item, i) {
  const failed = { ...item, pass: false, replayed: false, ...Object.fromEntries(metrics.map((key) => [key, null])) };
  try {
    const path = join(dir, String(i));
    if (!lstatSync(path).isFile()) return failed;
    const row = JSON.parse(readFileSync(path, "utf8"));
    if (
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
export const report = (dir) => plan.map((item, i) => readSlot(dir, item, i));

function reserve(path) {
  try {
    closeSync(openSync(path, "wx", 0o600));
    return true;
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  }
}

function checkWindow(now) {
  if (!(now > earliest)) throw Error("Trial window has not opened");
  if (plan.length !== 30) throw Error("Unexpected call budget");
}

// Each exclusive file is a pilot-wide reservation, even if the process dies.
export function run(home, now, attempt) {
  checkWindow(now);
  const dir = slotDirectory(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw Error("Private slot directory required");
  for (const [i, item] of plan.entries()) {
    const path = join(dir, String(i));
    if (!reserve(path)) continue;
    const result = attempt(item, i);
    const row = {
      ...item,
      pass: result.pass && result.replayed,
      replayed: result.replayed,
      ms: result.ms,
      ...measure(result),
    };
    const temp = `${path}.partial`;
    writeFileSync(temp, `${JSON.stringify(row)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  }
}

export function summary(rows) {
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

function main(args) {
  if (!args.length) return console.log(JSON.stringify(plan));
  if (args.length !== 1 || !["--run", "--report"].includes(args[0])) throw Error("Use --run or --report");
  const home = homedir();
  const slots = slotDirectory(home);
  try {
    if (args[0] === "--run") {
      checkWindow(Date.now());
      if (plan.some((_, i) => !existsSync(join(slots, String(i)))))
        withWorker((attempt) => run(home, Date.now(), attempt));
    }
  } finally {
    const rows = report(slots);
    console.table(rows);
    console.table(summary(rows));
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
