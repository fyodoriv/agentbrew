import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

let dir: string;
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function report(mode = "") {
  if (!dir) dir = mkdtempSync(join(tmpdir(), "usage-"));
  const counts = { inputTokens: 10, cacheCreationTokens: 20, cacheReadTokens: 60, outputTokens: 6 };
  const daily = [1, 8].map((days) => ({
    ...counts,
    date: new Date(Date.now() - days * 86400000).toISOString().slice(0, 10),
    agentBreakdowns: [{ ...counts, agent: "worker" }],
    modelBreakdowns: [{ ...counts, modelName: "tiny" }],
    project: "hidden",
  }));
  writeFileSync(
    join(dir, "agentsview"),
    `#!/bin/sh
case "$MODE" in
 stale) echo 'Archive results may be stale.' >&2 ;;
 missing) exit 1 ;;
esac
if [ "$2" = stats ]; then echo '{"tool_mix":{"total_calls":3}}'
else echo '${JSON.stringify({ daily })}'; fi
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
echo query >> "$HOME/log"
[ "$MODE" != partial ] || exit 1
echo '${JSON.stringify(daily.map(({ date }) => ({ closedAt: date + "T10:00:00Z" })))}'
`,
    { mode: 0o755 },
  );
  return execFileSync(process.execPath, ["revamp/token-usage.mjs", "--json"], {
    encoding: "utf8",
    env: { HOME: dir, PATH: dir, MODE: mode, REVAMP_TOKEN_REPOS: "fixture/a fixture/b" },
  });
}

test("compares complete weeks and reuses one query per repo", () => {
  const result = report();
  expect(result).not.toContain("hidden");
  for (const week of JSON.parse(result)) {
    expect(week).toMatchObject({
      total: 96,
      agents: { worker: 96 },
      models: { tiny: 96 },
      calls: 3,
      meanContext: 30,
      merged: 2,
      tokensPerPR: 48,
    });
  }
  report();
  expect(readFileSync(join(dir, "log"), "utf8")).toBe("query\nquery\n");
});

test.each(["missing", "stale", "partial"])("%s evidence cannot pass", (mode) => {
  const week = JSON.parse(report(mode))[0];
  expect(week.tokensPerPR).toBeNull();
  expect(week.warnings.length).toBeGreaterThan(0);
});
