import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
const judges = ["plain-language-stop", "ask-full-context", "draft-as-user"];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function runEval(prefix: string, missingDeadServerRow: boolean) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  const script = join(root, "scripts/eval-local-judges.mjs");
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(join(import.meta.dirname, "../../scripts/eval-local-judges.mjs"), script);
  const cases = Object.fromEntries(
    judges.map((judge) => [
      judge,
      Array.from({ length: 20 }, (_, i) => {
        const text = i === 0 ? "fixture-block" : `fixture-allow-${i}`;
        const payload = judge === "ask-full-context" ? { questions: [{ question: text }] } : { text };
        return { id: `${judge}-${i}`, expect: i === 0 ? "BLOCK" : "ALLOW", ...payload };
      }),
    ]),
  );
  const casesFile = join(root, "agent-artifact-evals/local-judges/cases.json");
  mkdirSync(dirname(casesFile), { recursive: true });
  writeFileSync(casesFile, JSON.stringify(cases));
  const checks = join(root, "hooks/checks");
  mkdirSync(checks, { recursive: true });
  for (const judge of judges) {
    writeFileSync(
      join(checks, `judge-${judge}.sh`),
      `#!/bin/bash
IFS= read -r input || true
if [[ "$AGENTBREW_JUDGE_OLLAMA_URL" == "http://127.0.0.1:9" ]]; then
  ${missingDeadServerRow ? "exit 0" : "reason=fail-open"}
  decision=allow
elif [[ "$input" == *fixture-block* ]]; then
  printf '%s\\n' '[hook judge-${judge} WARN] fixture' >&2
  decision=warn
  reason=fixture
else
  decision=allow
  reason=fixture
fi
printf '{"decision":"%s","reason":"%s","latencyMs":1}\\n' "$decision" "$reason" > "$HOOK_DECISIONS_LOG"
`,
    );
  }
  const env = { ...process.env };
  delete env.BASH_ENV;
  delete env.ENV;
  // The missing-row case must reach the evaluator even on the old CLI entry check.
  const entryPoint = missingDeadServerRow ? realpathSync(script) : script;
  return spawnSync(process.execPath, [entryPoint, "--json"], { encoding: "utf8", env, timeout: 20000 });
}

describe("local judge evaluation CLI", () => {
  it("runs the labeled cases from a checkout path with spaces", () => {
    const run = runEval("local judge eval ", false);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('"pass": true');
    expect(JSON.parse(run.stdout).judges.map(({ total }: { total: number }) => total)).toEqual([20, 20, 20]);
  });

  it("fails when the outage fixture writes no decision row", () => {
    const run = runEval("local-judge-eval-", true);
    expect(run.status, run.stderr).toBe(1);
    expect(run.stderr).toContain("missing or invalid decision row");
  });
});
