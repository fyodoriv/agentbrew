# Weekly skill evals (S02)

The retro groups optional cases by repo. The append-only check accepts
another batch for the same skill immediately. On 2026-12-14, run-goal
already had an eval-only change on main in the preceding seven days
(6124494e). The issue reports a peak of 29 in a week.

- **Hypothesis:** Batching by skill and checking main before accepting another batch will keep each skill at or below one eval-only change per rolling seven days.
- **Measurement:** Run `npx vitest run src/scripts/lint-eval-history.test.ts` for repeat and allowed changes. Run `bash revamp/run.sh /tmp/s.tsv && grep S02 /tmp/s.tsv` to check the four-week outcome.
- **Success:** 0 repeat batches admitted, 0 skill fixes blocked, and S02 green within 4 weeks.
- **Pivot:** If 1 repeat gets through, check for concurrent merges and enforce the limit again at merge time. If 1 skill fix is blocked, revise the path classification.
- **Anchor:** [Agentbrew S02 acceptance criteria (2026)](https://github.com/fyodoriv/agentbrew/blob/0718124b7b00d26703a1fc63fbab3d27997d6e8e/revamp/STORIES.md) and [issue 2042](https://github.com/fyodoriv/agentbrew/issues/2042).

S02 also needs a successful goal with no skill edits. Historical weeks
stay in the measurement until they age out.
