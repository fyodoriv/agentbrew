import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it.each([
  { created: "", workflows: ["macOS nightly"], missing: 2 },
  {
    created: "2026-11-25T00:00:00Z..2026-11-25T17:30:00Z",
    workflows: ["macOS nightly", "CI"],
    missing: 3,
  },
])("counts missing macOS attempt traces from $workflows", ({ created, workflows, missing }) => {
  const scratch = mkdtempSync(join(tmpdir(), "gate-attempts-"));
  const apiCalls = join(scratch, "calls");
  const gh = String.raw`#!/bin/bash
set -euo pipefail
for arg in "$@"; do query="$arg"; done
if [ "$1" = run ] && [ "$2" = list ]; then
  while [ "$1" != --workflow ]; do shift; done
  workflow="$2"
  [ "$3 $4" = "--limit 50" ]
  [ "$5 $6" = "--created $FIXTURE_CREATED" ]
  printf '%s\n' "$workflow" >> "$FIXTURE_WORKFLOWS"
  if [ "$workflow" = CI ]; then
    jq -r "$query" <<'JSON'
[{"databaseId":5}]
JSON
    exit
  fi
  jq -r "$query" <<'JSON'
[{"databaseId":1},{"databaseId":2},{"databaseId":3},{"databaseId":4}]
JSON
  exit
fi

[ "$1" = api ]
printf '%s\n' "$2" >> "$FIXTURE_CALLS"
case "$2" in
  */1/jobs\?*) end="2026-11-25T01:20:00Z" ;;
  */jobs\?*) end="2026-11-25T01:50:00Z" ;;
  */2/artifacts\?*) name=gate-log-ubuntu-latest-attempt-2 ;;
  */3/artifacts\?*) name=gate-log-macos-latest-attempt-1 ;;
  */4/artifacts\?*) name=gate-log-macos-latest-attempt-2 ;;
  */5/artifacts\?*) printf '{"artifacts":[]}\n' | jq -r "$query"; exit ;;
  *) exit 97 ;;
esac
if [[ "$2" == */jobs\?* ]]; then
  printf '{"jobs":[{"name":"verify (macos-latest)","started_at":"2026-11-25T01:00:00Z","completed_at":"%s","run_attempt":2}]}\n' "$end" | jq -r "$query"
else
  printf '{"artifacts":[{"name":"%s","expired":true}]}\n' "$name" | jq -r "$query"
fi
`;

  try {
    writeFileSync(join(scratch, "gh"), gh, { mode: 0o700 });
    const script = resolve(import.meta.dirname, "../../scripts/count-macos-gate-overruns.sh");
    const result = execFileSync("bash", [script], {
      encoding: "utf-8",
      env: {
        PATH: `${scratch}:${process.env.PATH}`,
        CREATED: created,
        SINCE: "",
        FIXTURE_CALLS: apiCalls,
        FIXTURE_CREATED: created || ">=2026-11-25",
        FIXTURE_WORKFLOWS: join(scratch, "workflows"),
      },
    });

    expect(result).toBe(`${missing}\n`);
    expect(readFileSync(join(scratch, "workflows"), "utf-8").trim().split("\n")).toEqual(workflows);
    const calls = readFileSync(apiCalls, "utf-8").trim().split("\n");
    expect(calls).toHaveLength(created ? 9 : 7);
    expect(calls.filter((call) => call.includes("/artifacts?")).map((call) => call.split("/")[5])).toEqual(
      created ? ["2", "3", "4", "5"] : ["2", "3", "4"],
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

it("counts missing macOS traces across 50 runs with at most 60 API calls", () => {
  const scratch = mkdtempSync(join(tmpdir(), "gate-budget-"));
  const apiCalls = join(scratch, "calls");
  // Only the job durations matter: the script counts jobs that run over 40 minutes.
  const atMinute = (minute: number) => new Date(minute * 60_000).toISOString().replace(".000Z", "Z");
  const gh = String.raw`#!/bin/bash
set -euo pipefail
for arg in "$@"; do query="$arg"; done
if [ "$1" = run ] && [ "$2" = list ]; then
  jq -nr "[range(1; 51) | {databaseId: .}] | $query"
  exit
fi

[ "$1" = api ]
printf '%s\n' "$2" >> "$FIXTURE_CALLS"
case "$2" in
  */[234]/jobs\?*) end="$FIXTURE_LONG_END" ;;
  */jobs\?*) end="$FIXTURE_SHORT_END" ;;
  */2/artifacts\?*) name=gate-log-ubuntu-latest-attempt-2 ;;
  */3/artifacts\?*) name=gate-log-macos-latest-attempt-1 ;;
  */4/artifacts\?*) name=gate-log-macos-latest-attempt-2 ;;
  *) exit 97 ;;
esac
if [[ "$2" == */jobs\?* ]]; then
  printf '{"jobs":[{"name":"verify (macos-latest)","started_at":"%s","completed_at":"%s","run_attempt":2}]}\n' "$FIXTURE_START" "$end" | jq -r "$query"
else
  printf '{"artifacts":[{"name":"%s","expired":true}]}\n' "$name" | jq -r "$query"
fi
`;

  try {
    writeFileSync(join(scratch, "gh"), gh, { mode: 0o700 });
    const script = resolve(import.meta.dirname, "../../scripts/count-macos-gate-overruns.sh");
    const result = execFileSync("bash", [script], {
      encoding: "utf-8",
      env: {
        PATH: `${scratch}:${process.env.PATH}`,
        CREATED: "",
        SINCE: "",
        FIXTURE_CALLS: apiCalls,
        FIXTURE_START: atMinute(0),
        FIXTURE_LONG_END: atMinute(50),
        FIXTURE_SHORT_END: atMinute(20),
      },
    });

    expect(result).toBe("2\n");
    const calls = readFileSync(apiCalls, "utf-8").trim().split("\n");
    expect(calls.filter((call) => call.includes("/jobs?"))).toHaveLength(50);
    expect(calls.length).toBeLessThanOrEqual(60);
    expect(calls.filter((call) => call.includes("/artifacts?")).map((call) => call.split("/")[5])).toEqual([
      "2",
      "3",
      "4",
    ]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
