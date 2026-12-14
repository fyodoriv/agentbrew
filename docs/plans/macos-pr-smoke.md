# macOS PR smoke prediction

Superseded by #2038: CI is Linux only. The ready-PR macOS smoke and the main-push macOS gate moved to `macos-nightly.yml` ([`docs/ci.md`](../ci.md#what-runs-where)).

Hypothesis: A focused macOS smoke and a separate Linux hook-fixture job reduce runner demand and elapsed Linux verification time.

Measurement: For the same ready PR head, collect each workflow's jobs with `gh api repos/fyodoriv/agentbrew/actions/runs/<id>/jobs`. Count started macOS runners across workflows. Measure Linux verification from its first shard start to its final gate completion. Exclude ancillary PR metadata checks.

Success: One macOS job on a ready PR, zero on a draft, and Linux verification below 833 seconds. The full macOS gate remains on main, nightly and manual runs.

Pivot: Revisit the split if Linux takes 833 seconds or more. Reject a second ready-PR macOS job or a missing full-gate trigger.

Anchor: [Baseline CI](https://github.com/fyodoriv/agentbrew/actions/runs/48865231182) and [revamp controls on the same head](https://github.com/fyodoriv/agentbrew/actions/runs/48865231484). Linux spent 307 seconds on hook fixtures and 440 seconds on Vitest.

Plan: Pin runner admission in tests, change the workflow routing, then verify the hosted job counts and times and run the full local gate.
