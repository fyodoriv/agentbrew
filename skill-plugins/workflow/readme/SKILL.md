---
name: readme
description: >
  Write or fix a repo's README.md so a busy developer gets value from the top
  down. Lead with what it does and why. Use the default quick start or show
  features before installation when requested. Keep one agent prompt and a
  one-line shell fallback. No fact appears twice. Plain Simple
  Technical English for developers with ADHD. Runs a checker script. Use when
  the user says "update the README", "fix the readme", "make the README
  readable", or when a change adds a feature or setup step. Don't use for
  AGENTS.md or docs/ pages (use companion-docs-sync) or for a new repo from
  scratch (use new-project, which calls this).
---

# README

Write for someone deciding whether the app solves a problem. Verify the
workflow against the current branch, its controls and its install guide.
Keep preview features and commands on the branch that ships them.

## Features before installation

Use this order when the user or project asks to explain capabilities first.
Otherwise use the default order below.

1. Name the reader's task and the result in one to three sentences.
2. Start with `## Features`, optionally preceded by `## Use cases`. Walk
   through one real task from action to outcome. Use the labels people see.
   If two controls share a name, say where to find each one. Explain which
   action commits a change and which one only previews it.
3. Show the limits that affect the decision to install. Put relevant
   screenshots beside the steps. Label simulated data. Link to the details.
4. Link `INSTALL.md` before the first code block. Give one short `text`
   prompt, then a one-line `bash` fallback. If `./setup` already runs the
   checks, use that command. Verify the actual installer before saying so.
   Explain the first sign of success, how long a slow step can take and
   what to do if it fails.
5. Keep supporting evidence and help after setup. Preserve any existing
   `## Proof` checks. Do not invent a chart for an unmeasured claim.
   Put history and the origin of the name once at the end.

Run the same mode before and after editing. This mode checks structure.
Read the copy to assess usefulness, accuracy and placement of the history.

```sh
python3 <skill-dir>/scripts/check-readme.py --features-first README.md
```

## Default order (top to bottom)

1. **What and why**: the H1, then 1-3 short sentences. What it does. Why you
   need it.
2. **Start**: a `text` block, the Claude-first start prompt. It installs or
   updates through the repo's `INSTALL.md`, runs the doctor, starts the app
   (`/<app>`), and walks the person through the first run. Right after it,
   one `bash` line as the fallback. It is safe to rerun and ends with the
   doctor.
3. **`## Use cases`**: a short list of jobs a person does with it.
4. **`## Features`**: the full feature list, grouped, one line each.
5. **`## Proof`**: theories, measurements, and proofs that it really does what
   the README claims. See "The Proof section" below.
6. **Everything else**, sorted by usefulness to a reader, most useful first.
   A good default order: daily use and commands; configuration; how it works;
   privacy and security; troubleshooting; contributing; license.

## The rules

- **No repetition.** Each fact appears once. Other places link to it. Before
  you add a line, search the README for the same fact. Merge near-duplicate
  sections. Keep every fact; cut only repeats.
- **Simple Technical English** (ASD-STE100 style), for developers with ADHD:
  - Answer first. One idea per sentence or bullet.
  - Short sentences (aim for 20 words or fewer). Active voice.
  - Lists and tables over walls of text. Paragraphs of 3 sentences at most.
  - Use the same word for the same thing every time.
  - Commands, code, and file names stay verbatim in code formatting.
- **Move, do not drop.** When you reorder, move existing sections. Detail that
  is too long goes to `docs/` with a one-line link.
- **Docs map.** Keep a link to `docs/README.md` when the repo has one.

## The Proof section

Prove each claim. Be honest about how strong the proof is.

- One table row per claim: **Claim**, **Theory** (why it should work, with a
  citation when one exists), **Metric** (what is measured, and the command),
  **Result** (the number), **Source** (the saved file and the kind of data).
- Kind of data, always named: `real use`, or `local run, <YYYY-MM-DD>,
  <machine>` when there is not enough real data. A claim with no measurement
  says `not measured yet` and names the task that adds it. Never invent a
  number.
- Use charts: Mermaid `xychart-beta` (a trend over runs) or `pie` blocks.
  GitHub renders them, so no image files go stale.
- Every number comes from a metric the repo really computes and saves:
  - a command writes it to `docs/proof/metrics.json` (or the repo's own
    metrics file), with the date and data kind per value;
  - a generator writes the Proof section from that file, between
    `<!-- proof:start -->` and `<!-- proof:end -->`;
  - a repo test fails when the README section differs from what the
    generator writes.
- Pick the metrics a reader cares about: the outcome the app promises
  (for example, time saved, errors caught, tasks finished), then its
  reliability (gate pass rate, test count), then speed.

## Steps

1. Read the README, `INSTALL.md`, and the repo's `AGENTS.md`.
2. Run the checker for the chosen order and note each failure. Default:
   `python3 <skill-dir>/scripts/check-readme.py README.md`
3. Fix the order first, then repeats, then wording.
4. Run the checker again until it prints `0 problems`.
5. Run the repo's own docs tests and gate. A repo test that pins the README
   wins over this skill: keep both green.
6. In the PR, paste the checker output before and after.

When asked for a panel, use three independent readers unless the user
specifies another number. Give them the same draft and criteria. Cover
plain language, a newcomer's first task and accuracy against the app.
Set the pass marks before review. Ask each reader to
score readability and practical guidance separately and cite blockers.
Revise, then have every reviewer read the final text. Report the lowest
scores and unresolved issues. Averages can hide a failed review.

## First-run usability test

When the user asks whether people can start from the README alone, use the
[first-run protocol](references/human-first-run-test.md) and its run template.
Measure three unfamiliar people on clean setups against a five-minute median.

## Reader-priority tiers

Use the tiers for the default order. For features first, move the walkthrough
and relevant limits ahead of setup.

| Tier | Reader question | Content |
|---|---|---|
| 1 | What is this? Does it solve my problem? | Hook plus 2-3 sentences of what it does, not what it competes with |
| 2 | How do I try it? | Install and run in two commands or fewer |
| 3 | What does it do? | Numbered walkthrough and one or two key terms |
| 4 | Should I commit to it? | Honest capability table, known limits, error modes; positioning only here |
| 5 | How do I use it daily? | web UI and agent commands, CLI reference (only when the app has a CLI), configuration, key files |
| 6 | How do I maintain it? | Update, uninstall, contribute, license |

Common bugs: maintenance (tier 6) right after the start block, a competitor
table before the reader knows what the tool does, internals before behavior,
and tracker IDs inside the install section. Move such content down or to
`docs/`.

## Cited paths and task IDs must exist

Before you ship, check that every file path the README cites exists, and every
task ID it cites is in the task backend (`TASKS.md` or the issue tracker):

```bash
grep -oE '`[A-Za-z0-9_./-]+\.[a-z]{1,4}`' README.md | tr -d '`' | sort -u \
  | while read f; do test -e "$f" || echo "MISS $f"; done
```

A broken citation is debt. Fix it or remove it.

## The checker

`scripts/check-readme.py` prints one line per problem and exits 1 when any
exist. By default it checks:

- the intro under the H1 has 1-3 sentences,
- the first fenced block is `text` and links `INSTALL.md`,
- a `bash` block comes next, is one line, and ends with a doctor or check,
- `## Use cases` comes before `## Features`, both after the start blocks,
- a `## Proof` section comes right after `## Features`, has a Mermaid chart,
  and every table row names its data kind (`real use`, `local run`, or
  `not measured yet`),
- no sentence of 8+ words appears twice (repetition),
- sentences of more than 30 words (STE: too long),
- paragraphs of more than 4 sentences (wall of text).

It cannot judge usefulness order. Judge that yourself, by the default order
above.

### Project byte budget

Run `python3 <skill-dir>/scripts/check-readme.py --budget README.md` for a
project with a budget. Commit `.readme-budget.json` beside the README with
`baseline_bytes`, `headroom_percent`, and a `reason`. Get the baseline with
`wc -c < README.md`. A 100-byte baseline and 10% headroom permit 110 bytes.

Use `--budget --staged README.md` in pre-commit to check the staged README
and staged budget. Exit 1 identifies growth over the limit. Exit 2 means
the README or budget needs a valid file. To raise the budget, update the
baseline and reason in the same review as the README change.

Agentbrew uses one repo-local hook for both native Lefthook and the Dotfiles
dispatcher. It runs the budget check when the README or budget is staged.
