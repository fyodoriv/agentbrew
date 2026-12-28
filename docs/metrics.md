# Metrics

How we know agentbrew works. Each metric is an outcome, not a count of tests
or commits. Each row has a goal, a pivot (the value at which we change the
approach, not only the change), and the exact command that measures it.

Print every value with:

```bash
bash scripts/metrics.sh
```

A metric with no data prints `(stub)`, never `0`. A missing log or an empty
history is not a real zero.

## Table

| Metric | Story | Goal | Pivot | Command |
|---|---|---|---|---|
| `source_lines`: non-test TypeScript lines under `src/` | all | ≤ 20000 by 2027-01-01 | > 30000 at a quarterly review: run the keep-or-kill review in [`VISION.md` § Kill criteria](VISION.md#kill-criteria) | `git ls-files 'src/*.ts' \| grep -v '\.test\.ts$' \| xargs cat \| wc -l` |
| `sync_ms`: median wall time of the last 20 `agentbrew sync` runs | US08 | ≤ 2000 ms | > 10000 ms: profile the slowest sync module and delegate or cut it | `bash scripts/metrics.sh` (reads `sync` events from the [event log](observability.md#events)) |
| `sync_fail_rate`: share of `agentbrew sync` runs that end with an error | US08 | ≤ 5% | > 20%: stop new sync features until the top error is fixed | `bash scripts/metrics.sh` (reads `sync` events) |
| `repair_fail_rate`: share of scheduled repairs (`agentbrew fix`) that leave drift or fail | US06 | ≤ 5% | > 20%: move the drift types that never clear out of the repair loop | `bash scripts/metrics.sh` (reads `repair` events) |
| `story_fail_rate`: failed events per story, last 30 days | each story | ≤ 5% per story | > 20% for one story: that story's next task becomes P0 | `bash scripts/metrics.sh` (groups `sync`, `command`, `repair`, and `error` events by `story`; a [finding](observability.md#events) from `status`, `lint`, `memory doctor` or `memory sync-projects --check` is not a failure; other commands that exit 1 still are. Do not compare a rate that includes events from before this change with a later one) |
| `zero_to_configured_s`: cold one-step install to a clean `agentbrew status --ci` | US01 | ≤ 120 s | > 300 s: cut install steps or delegate them | `bash scripts/metrics.sh` (reads `run.seconds` from the install receipt that `scripts/install.sh run` saves; `(stub)` without a finished run) |
| `gate_ms`: median wall time of the last 10 passing `npm run verify` runs, each cached step counted at its last uncached time (a run with a step never seen uncached is left out) | contributor | ≤ 300000 ms | > 600000 ms: split the slowest step or cache it | `bash scripts/metrics.sh` (reads `.metrics/gate-timings.jsonl`) |

## Current state (2026-11-16)

Checked values, not goals. Re-measure before you quote them.

| Item | Value | How it was checked |
|---|---|---|
| Hosted CI time per job, median of the last 5 green `main` CI runs (2026-11-16) | `verify (ubuntu-24.04)`: 439 s (~7.3 min, range 418-540); `verify (macos-latest)`: 1117 s (~18.6 min, range 1000-1255) | `gh run list --branch main --workflow CI --status success --limit 5`, then the jobs API `completed_at - started_at` per job |
| npm cache keep/drop check | Baseline with the npm cache, macOS `setup-node` + `Install` steps: median 38 s (n=5, the runs above). The cache was removed in #1029. The [ci.md cache table](ci.md#cache-measurements) shows 41 s: it is the warm median over 13 earlier runs, not these 5. **Success**: median ≤ 30 s over the next 5 green `main` runs. **Pivot**: median > 45 s, restore `cache: npm` | `for id in $(gh run list --branch main --workflow "macOS nightly" --status success --limit 5 --json databaseId -q '.[].databaseId'); do gh api repos/fyodoriv/agentbrew/actions/runs/$id/jobs -q '.jobs[]\|select(.name\|test("macos"))\|[.steps[]\|select(.name\|test("^Run actions/setup-node\|^Install$"))\|((.completed_at\|fromdate)-(.started_at\|fromdate))]\|add'; done` |
| Telemetry last send | `agentbrew telemetry send` exited 0 and sent its batch on 2026-11-16; `agentbrew telemetry status` shows last send 2026-11-16 | `agentbrew telemetry status` |
| Rust migration | Closed out 2026-11-16 (#1031): no port task is open; each remaining step is an exception with a reopen trigger; only `checkup-run` ships. A test checks that every native crate input is in `BUILD_INPUTS` | `scripts/build-native-prebuilt.mjs` (`BUILD_INPUTS`) |
| Tests | Hosted CI runs the full gate on each PR (the merge check), each `main` push and nightly; `scripts/local-gate.sh` is optional; the opt-in `block-local-tests` hook blocks other runs in a checkout | [`ci.md`](ci.md#the-hosted-full-gate-is-the-merge-check) |

## Weekly delivery

Run `agentbrew measure week --owner example` after a
[local PR import](observability.md#local-delivery-history). Each row starts
on Monday UTC. Read the merged PR count, PRs with a ticket, total changed
lines and mean hours to merge beside that week's tooling changes.
Four dashes mean no import covers the week. A partial week has data
through only part of the week or lacks coverage for some accounts.
A full week with zero merges has zero counts and a dash for mean hours.
Compare full weeks with similar workloads.
Timing alone cannot establish that a change caused an improvement.

## Notes

- Skill benefit (pass rate on eval cases with a skill, minus without it) is
  **not measured yet**. It joins the table above when a command prints a score
  that a person checked
  ([how](testing-agent-artifacts.md#check-the-grader-against-a-person)). See
  [`VISION.md` § What comes next](VISION.md#what-comes-next).
- The README `## Proof` section is generated. `npm run docs:proof` saves the
  numbers to `docs/proof/metrics.json` (value, date, data kind, command, and a
  history per metric) and rewrites the section. `npm run docs:proof -- --render`
  rewrites the section only. `src/docs/proof.test.ts` fails when they drift.
- Headline Proof rows are field outcomes from the local event log only. Gate
  and code counts sit under "Engineering health". Each machine is named by a
  salted hash (the salt stays in `~/.local/state/agentbrew/proof-salt`).
  Nothing is uploaded; how a second machine's totals reach the repo is open.

- **Invariants for a rendered metrics file.** Reject four things: a value with
  no `Updated` timestamp; a value older than its freshness budget (fixed before
  the observation, never tuned after a failure); a section with no budget; and
  drift between the rendered ids and the source list of metrics. A `(stub)` is
  always allowed. It is the visible signal for "no data yet" (Helland, 2007).
- **No-vanity guard.** A counter that only goes up is a vanity metric (Ries,
  2011): it rewards activity and cannot fail. A metric that is monotonic by
  design needs an explicit opt-in marker next to its definition. Adding a
  second one needs the same-commit edit that acknowledges it.
- Events are content-free: counts, times, and enum names only. The format and
  the privacy rules are in [`observability.md`](observability.md).
- `source_lines` uses the same rule as the 30K-line kill trigger: every tracked
  `src/**/*.ts` file except `*.test.ts`.
- Record what you predicted and what you observed for each change in
  [`learnings.md`](learnings.md).
