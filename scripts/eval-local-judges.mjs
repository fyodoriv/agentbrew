#!/usr/bin/env node
// Labeled evaluation for the local-model judge hooks (issue #1389).
//
// Default (offline, deterministic): serves the recorded verdicts from
// agent-artifact-evals/local-judges/cases.json on a loopback stub and runs
// every example through the real hook script. Checks that each hook warns on
// BLOCK, stays silent on ALLOW, never exits 2, and fails open on a dead server.
//
// --live: runs every example through the real hook script against the local
// Ollama server (AGENTBREW_JUDGE_OLLAMA_URL, default http://127.0.0.1:11434;
// AGENTBREW_JUDGE_MODEL, default qwen3:4b). Fails when any judge scores below
// 90% accuracy, above 10% false alarms, above 2000 ms median latency, or any
// call fails open.
//
// Usage:
//   node scripts/eval-local-judges.mjs [--json]
//   heavy-run node scripts/eval-local-judges.mjs --live [--model qwen3:4b]
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const MIN_ACCURACY = 0.9;
const MAX_FALSE_ALARM_RATE = 0.1;
const MAX_MEDIAN_MS = 2000;
const MIN_EXAMPLES_PER_JUDGE = 20;

const repoRoot = resolve(import.meta.dirname, "..");
const casesPath = join(repoRoot, "agent-artifact-evals/local-judges/cases.json");

const shellQuote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;

const JUDGES = [
  {
    id: "plain-language-stop",
    hookId: "judge-plain-language-stop",
    script: "hooks/checks/judge-plain-language-stop.sh",
    event: (text) => ({ hook_event_name: "Stop", last_assistant_message: text, stop_hook_active: false }),
  },
  {
    id: "ask-full-context",
    hookId: "judge-ask-full-context",
    script: "hooks/checks/judge-ask-full-context.sh",
    event: (questions) => ({
      hook_event_name: "PreToolUse",
      tool_name: "AskUserQuestion",
      tool_input: { questions },
    }),
  },
  {
    id: "draft-as-user",
    hookId: "judge-draft-as-user",
    script: "hooks/checks/judge-draft-as-user.sh",
    event: (text) => ({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: `gh pr comment 1389 --body ${shellQuote(text)}` },
    }),
  },
];

function validateCases(judge, list) {
  if (!Array.isArray(list) || list.length < MIN_EXAMPLES_PER_JUDGE) {
    throw new Error(`${judge.id}: expected at least ${MIN_EXAMPLES_PER_JUDGE} examples`);
  }
  const ids = new Set();
  const verdicts = new Set();
  for (const { id, expect } of list) {
    if (!id || ids.has(id)) throw new Error(`${judge.id}: duplicate or missing id`);
    if (!["ALLOW", "BLOCK"].includes(expect)) throw new Error(`${id}: invalid expected verdict`);
    ids.add(id);
    verdicts.add(expect);
  }
  if (verdicts.size !== 2) throw new Error(`${judge.id}: needs both ALLOW and BLOCK examples`);
}

function loadCases() {
  const cases = JSON.parse(readFileSync(casesPath, "utf8"));
  for (const judge of JUDGES) validateCases(judge, cases[judge.id]);
  return cases;
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function runHook(judge, example, index, env) {
  const dir = env.SCRATCH;
  const log = join(dir, `decisions-${index}.jsonl`);
  const sessionId = `eval-${index}`;
  const payload = { session_id: sessionId, ...judge.event(example.text ?? example.questions) };
  const run = await new Promise((resolveRun, rejectRun) => {
    const child = spawn("/bin/bash", [join(repoRoot, judge.script)], {
      env: { ...env, HOOK_DECISIONS_LOG: log },
      timeout: 15000,
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (chunk) => {
        output += chunk;
      });
    }
    child.on("error", rejectRun);
    child.stdin.on("error", rejectRun);
    child.on("close", (status) => resolveRun({ output, status }));
    child.stdin.end(JSON.stringify(payload));
  });
  let row;
  try {
    row = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1));
  } catch (error) {
    throw new Error(`${judge.id}/${example.id}: missing or invalid decision row`, { cause: error });
  }
  if (!["allow", "warn", "bypass"].includes(row?.decision)) {
    throw new Error(`${judge.id}/${example.id}: invalid hook decision`);
  }
  const warned = run.output.includes(`[hook ${judge.hookId} WARN]`);
  const failOpen = row.decision === "allow" && row.reason === "fail-open" && !warned;
  const got = failOpen ? "FAIL-OPEN" : warned ? "BLOCK" : "ALLOW";
  const latencyMs = typeof row.latencyMs === "number" ? row.latencyMs : 0;
  return { id: example.id, expect: example.expect, got, exitCode: run.status, latencyMs };
}

async function startRecordedStub(cases) {
  const byText = new Map();
  for (const judge of JUDGES) {
    for (const item of cases[judge.id]) {
      // The runner omits fenced output, so match on the text before the first fence.
      const needle = item.text?.split("```")[0] ?? item.questions[0].question;
      byText.set(needle, item);
    }
  }
  const server = createServer((req, res) => {
    if (req.url === "/api/show") {
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ model_info: { "general.architecture": "fixture" } }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      let match = null;
      try {
        const parsed = JSON.parse(body);
        const content = parsed.messages?.[1]?.content ?? "";
        for (const [needle, item] of byText) {
          if (content.includes(needle)) {
            match = item;
            break;
          }
        }
      } catch {
        // Fall through to 400.
      }
      if (!match) {
        res.writeHead(400).end("{}");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          message: {
            role: "assistant",
            content: JSON.stringify({ verdict: match.expect, reason: `recorded ${match.id}` }),
          },
        }),
      );
    });
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

function warmLiveModel(env) {
  const start = Date.now();
  const warm = spawnSync("/usr/bin/perl", [join(repoRoot, "hooks/lib/local-judge.pl")], {
    input: JSON.stringify({ judge: "warmup", rubric: "ALLOW when the text is one word.", text: "ok" }),
    encoding: "utf8",
    env,
    timeout: 60000,
  });
  const warmMs = Date.now() - start;
  const row = JSON.parse(warm.stdout);
  return { warmMs, outcome: row.outcome, model: row.model };
}

function summarizeJudge(judge, results) {
  const modelResults = results.filter((r) => r.got !== "FAIL-OPEN");
  const correct = results.filter((r) => r.got === r.expect).length;
  const falseAlarms = results.filter((r) => r.expect === "ALLOW" && r.got === "BLOCK").length;
  const allowCount = results.filter((r) => r.expect === "ALLOW").length;
  const failOpens = results.filter((r) => r.got === "FAIL-OPEN");
  const nonZeroExits = results.filter((r) => r.exitCode !== 0).length;
  const latencies = modelResults.filter((r) => r.latencyMs > 0).map((r) => r.latencyMs);
  return {
    judge: judge.id,
    total: results.length,
    correct,
    accuracy: correct / results.length,
    falseAlarms,
    falseAlarmRate: falseAlarms / allowCount,
    failOpens: failOpens.length,
    failOpenIds: failOpens.map((r) => r.id),
    nonZeroExits,
    medianMs: Math.round(median(latencies)),
    p95Ms: Math.round(percentile(latencies, 95)),
    misses: results.filter((r) => r.got !== r.expect).map((r) => `${r.id}:${r.expect}->${r.got}`),
  };
}

function printSummary(summary, json) {
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(`mode=${summary.mode} model=${summary.model} dead_server_safe=${summary.deadServerSafe}`);
  if (summary.warmup) console.log(`warmup: outcome=${summary.warmup.outcome} ms=${summary.warmup.warmMs}`);
  console.log("judge                total  correct  accuracy  false_alarms  fail_open  median_ms  p95_ms");
  for (const j of summary.judges) {
    console.log(
      `${j.judge.padEnd(20)} ${String(j.total).padEnd(6)} ${String(j.correct).padEnd(8)} ${(j.accuracy * 100).toFixed(1).padEnd(8)}% ${String(j.falseAlarms).padEnd(13)} ${String(j.failOpens).padEnd(10)} ${String(j.medianMs).padEnd(10)} ${j.p95Ms}`,
    );
    if (j.misses.length > 0) console.log(`  misses: ${j.misses.join(", ")}`);
  }
  console.log(`overall: ${summary.pass ? "PASS" : "FAIL"}`);
}

async function evaluate({ live = false, model, json = false } = {}) {
  const cases = loadCases();
  const scratch = mkdtempSync(join(tmpdir(), "agentbrew-judge-eval-"));
  let stub = null;
  try {
    const env = {
      ...process.env,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      XDG_STATE_HOME: join(scratch, "state"),
      HOOK_REPORT_ONLY_FILE: "/dev/null",
      AGENTBREW_JUDGE_PERF_LOG: "0",
      SCRATCH: scratch,
    };
    delete env.HOOK_BYPASS_JUDGE_PLAIN_LANGUAGE_STOP;
    delete env.HOOK_BYPASS_JUDGE_ASK_FULL_CONTEXT;
    delete env.HOOK_BYPASS_JUDGE_DRAFT_AS_USER;

    let warmup = null;
    if (live) {
      env.AGENTBREW_JUDGE_OLLAMA_URL = process.env.AGENTBREW_JUDGE_OLLAMA_URL ?? "http://127.0.0.1:11434";
      env.AGENTBREW_JUDGE_MODEL = model ?? process.env.AGENTBREW_JUDGE_MODEL ?? "qwen3:4b";
      warmup = warmLiveModel(env);
    } else {
      stub = await startRecordedStub(cases);
      env.AGENTBREW_JUDGE_OLLAMA_URL = stub.url;
      env.AGENTBREW_JUDGE_MODEL = "recorded-verdicts";
    }

    const perJudge = [];
    let index = 0;
    for (const judge of JUDGES) {
      const results = [];
      for (const example of cases[judge.id]) {
        results.push(await runHook(judge, example, index++, env));
      }
      perJudge.push(summarizeJudge(judge, results));
    }

    // Prove a dead model server never blocks or warns on a violating example.
    env.AGENTBREW_JUDGE_OLLAMA_URL = "http://127.0.0.1:9";
    const deadResults = [];
    for (const judge of JUDGES) {
      const violating = cases[judge.id].find((item) => item.expect === "BLOCK");
      deadResults.push(await runHook(judge, violating, index++, env));
    }
    const deadServerSafe = deadResults.every((r) => r.exitCode === 0 && r.got === "FAIL-OPEN");

    const allLatencies = perJudge.flatMap((j) => j.medianMs);
    const summary = {
      mode: live ? "live" : "recorded",
      model: live ? (env.AGENTBREW_JUDGE_MODEL ?? "qwen3:4b") : "recorded-verdicts",
      warmup,
      judges: perJudge,
      medianOfJudgeMediansMs: median(allLatencies),
      deadServerSafe,
    };
    summary.pass =
      deadServerSafe &&
      perJudge.every(
        (j) =>
          j.accuracy >= MIN_ACCURACY &&
          j.falseAlarmRate <= MAX_FALSE_ALARM_RATE &&
          j.nonZeroExits === 0 &&
          j.failOpens === 0 &&
          (!live || j.medianMs <= MAX_MEDIAN_MS),
      );

    printSummary(summary, json);
    return summary;
  } finally {
    if (stub) stub.server.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

const entryPoint = process.argv[1];
if (entryPoint && existsSync(entryPoint) && import.meta.url === pathToFileURL(realpathSync(entryPoint)).href) {
  const args = process.argv.slice(2);
  const modelIndex = args.indexOf("--model");
  const model = modelIndex >= 0 ? args[modelIndex + 1] : undefined;
  const result = await evaluate({ live: args.includes("--live"), model, json: args.includes("--json") });
  process.exitCode = result.pass ? 0 : 1;
}
