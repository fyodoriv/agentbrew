# Tagged package versions (#1701)

Hypothesis: Checking the tag on each commit that changes the root package
version detects hand bumps while allowing ordinary package metadata edits.

Measurement: Run `bash scripts/check-version-tags.sh --since=30.days origin/main`
with full Git history and release tags. Count the reported untagged changes.

Success: Zero untagged version changes in 30 days. Scratch repositories must
reject a missing, wrong, or misplaced tag and accept the exact release tag.

Pivot: At one missed untagged change, revisit enforcement at PR admission.

Anchor: [Git's tag documentation](https://git-scm.com/docs/git-tag) defines
lightweight and annotated tags. The [pre-start rule N9](../../revamp/data/prestart.tsv)
calls for checking version bumps in the daily report.
