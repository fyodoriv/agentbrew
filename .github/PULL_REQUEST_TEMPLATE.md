## Why needed

<one-paragraph explanation of motivation; what user or operator problem this solves>

## What changed

<bullet list of the substantive deltas; group by file area>

## Patterns and defaults

- **Pattern**: <the pattern this change follows, as named in VISION.md "Pattern conformance index", or "deviation: <why>", or `N/A — <reason>`>
- **New flags**: <for each new CLI flag, why it is not the default (opt-out, debug, knob, or disruptive), plus its row in docs/cli-flags-audit.md, or "none">

## Hypothesis

<!-- For a change covered by an existing check, replace the five fields with
     an Exempt line that names the check. -->
- **Hypothesis**: <observable change>
- **Measurement**: <runnable command>
- **Success**: <numeric threshold>
- **Pivot**: <numeric threshold for changing approach>
- **Anchor**: <primary source>

## How to test manually

```bash
<commands a reviewer can run locally>
```

## Verification

- `npm run verify` — <pass/fail; if fail, why>
- <other gates the PR exercises>

## Rollback

```bash
git revert <merge-commit>
```

<one line on whether revert is safe; mention any state migrations to undo>

## Linked

- Ticket: PROJ-XXX (optional; only when a real ticket exists, per agentbrew rule #12)
- Sibling PRs / dependent work / TASKS.md ids
