# Research page: evidence check

Issue: #1630. Script: [`research_evidence_check.py`](research_evidence_check.py).
Test: [`src/revamp/research-evidence-check.test.ts`](../src/revamp/research-evidence-check.test.ts).

## Why

The revamp research page (`revamp-research.html`, in the plan artifact) labels
each evidence cell `verified`, `documented` or `unknown`. `verified` means a
command ran on this Mac. The build-vs-adopt judge (gate round 2, score 7) found
that nothing proves it. A cell can say `verified` and quote no command.

## What the check does

It reads the page and never runs a command. A page is data, not a script.

1. A **label** is the word `verified` or the phrase `in use` in the visible text
   of a table cell. `unverified`, `not verified`, a quoted `"verified"` and text
   inside `<code>` are not labels.
2. A labelled cell needs a **quoted command**: a `<code>` span with a program
   name and at least one argument. A path, a lone word or an `a -> b` line is
   output, not a command.
3. A labelled cell needs an **ISO date** (`YYYY-MM-DD`).
4. Each cell that fails 2 or 3 prints one `GAP` line.

## How to run it

```bash
python3 -I revamp/research_evidence_check.py PAGE.html          # lint
python3 -I revamp/research_evidence_check.py --list PAGE.html   # commands to re-run
```

Exit codes: `0` no gap; `1` at least one gap; `2` usage error (no file, a file
that cannot be read, or an unknown flag).

`--list` prints `row<TAB>label<TAB>command` for each quoted command of a
labelled cell.

## Phase 0 procedure

1. Run the lint. It must print `gaps: 0`. A cell with a gap is relabelled
   `documented` (or `unknown`), and the plan rows that depend on it are
   re-checked.
2. Run `--list`. Re-run each command on this Mac and compare its output with
   the text quoted in the cell. 100% must reproduce.
3. A row that does not reproduce is relabelled `documented`, and the plan rows
   that depend on it are re-checked.

Step 2 stays manual on purpose. The commands are prose in a page, so the check
does not run them for you.

## Limits

- The label match is by word. A cell that proves a claim in prose only, with
  a command in `<code>` that is unrelated to it, still passes the lint.
  Step 2 is the check for that.
- A label in a heading or a list item is not checked. Only table cells are.
