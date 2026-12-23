// Throwaway: the one approved measured run of issue #1419. Never merged.
import { spawnSync } from "node:child_process";
import { MARKETPLACE_STAGES } from "../src/plugins/lifecycle-observation.js";
import { captureMarketplaceDiagnostic } from "../src/plugins/lifecycle-observation-capture.js";
import { STAGE_PREFIX, WORKER_STDERR_COMPLETE } from "../src/plugins/lifecycle-observation-output.js";
import { OUTCOME_PREFIX, STDERR_COMPLETE } from "../src/plugins/lifecycle-observation-reporter.js";
import { parseStageRecord } from "../src/plugins/lifecycle-observation-verdict.js";

if (process.env.GITHUB_ACTIONS !== "true") process.exit(2);
const preflight = process.argv[2] === "preflight";
const other =
  "^plugin commands re-emit the Claude Code plugin copy \\(#447\\) refuses add before a pin change while a publisher owns the output$";
let facts: Record<string, unknown> = {};
const records: unknown[] = [];

const verdict = captureMarketplaceDiagnostic(process.cwd(), (executable, args, options) => {
  if (preflight) args[args.indexOf("--testNamePattern") + 1] = other;
  const started = Date.now();
  const child = spawnSync(executable, args, options);
  const out = (child.stdout ?? "").split("\n");
  const err = (child.stderr ?? "").split("\n");
  const outcome = out.find((line) => line.startsWith(OUTCOME_PREFIX))?.slice(OUTCOME_PREFIX.length);
  facts = {
    exit: child.status,
    signaled: child.signal !== null,
    launchError: child.error !== undefined,
    childMs: Date.now() - started,
    outcome: /^(passed|failed|timed-out \d+)$/.test(outcome ?? "") ? outcome : "absent",
    workerReceipt: err.includes(WORKER_STDERR_COMPLETE),
    coordinatorReceipt: err.includes(STDERR_COMPLETE),
  };
  for (const line of err.filter((entry) => entry.startsWith(STAGE_PREFIX))) {
    const record = parseStageRecord(line);
    const { stage, state, time, duration } = record ?? {};
    const known =
      (MARKETPLACE_STAGES as readonly unknown[]).includes(stage) &&
      ["begin", "complete", "failed", "invalid"].includes(state as string) &&
      [time, duration].every((value) => value === undefined || typeof value === "number");
    records.push(known ? { stage, state, time, duration } : "unrecognized");
  }
  return child;
});

console.log(JSON.stringify({ mode: preflight ? "preflight" : "once", ...facts }));
if (preflight) {
  const ready = facts.outcome === "passed" && facts.exit === 0 && facts.workerReceipt && facts.coordinatorReceipt;
  process.exit(ready ? 0 : 1);
}
for (const record of records) console.log(JSON.stringify(record));
console.log(JSON.stringify({ records: records.length, verdict }));
process.exit(verdict.status === "unqualified" ? 1 : 0);
