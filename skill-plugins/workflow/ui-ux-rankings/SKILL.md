---
name: ui-ux-rankings
description: >
  Measure and improve a web page's UI and UX with many rankings at once, one round per ranking:
  axe-core WCAG 2.2, the Vercel Web Interface Guidelines, target size, text and state contrast,
  keyboard, Reduce motion and dark scheme, readability, Nielsen's heuristics, task time (KLM),
  Lighthouse, performance at real scale, and a design panel that rates the look as ten design-award
  sites would, plus a principal-engineer judge panel scored by issues, and a whole-site usefulness
  audit. Use for "rate my UI", "judge this page", "UX audit", "audit every page of my site for
  usefulness", "make it look modern", "iterate on the UI until it
  scores N", before shipping a page, and before building or reshaping any UI (build to its comfort
  budget from the start). Don't use for one Lighthouse run alone (use web-quality-audit) or for
  creative direction from scratch (use hallmark, if installed).
---

# UI and UX rankings

Turn "is this page good?" into numbers, fix the worst ranking, re-measure, repeat. Built on the
third-party audits it wraps (axe-core, Lighthouse via `web-quality-audit`, and Vercel's audit
checklist) and adds touch targets and selected-state contrast in both
themes, focus hidden under sticky bars, Reduce motion, phone readability, task time, behavior at
real scale, and a design rating.

## Build to the budget from the start

Before you write UI, read [references/comfort-patterns.md](references/comfort-patterns.md) and
build to it: a home view that opens on what needs the user, touch targets of at least 44 px, text of
at least 14 px, one add button everywhere, state-specific controls with rare actions behind "⋯",
capped lists, friendly dates, and an accent picked by measured contrast in both themes. Pin the
comfort budget as a test in the repo's gate: no serious axe problem, no touch target under 44 px,
no text under 14 px, no text that spills out of its box, no raw ISO dates in app text,
no sideways scroll, and a tap budget per everyday job.
Every button and tappable control has a hover, active (pressed) and keyboard-focus state that
changes over a short transition (about 120-200 ms; none under Reduce motion), built once in a
shared adapter on a maintained library (React: Motion `whileHover`/`whileTap`/`whileFocus`, or
shadcn/Radix), never one-off CSS per control. Pin it with a gate step that fails a raw `<button>`
outside the adapter and a UI test that samples each state mid-transition and settled.
**Judges fail a control whose state changes with no transition.** Then the rankings below confirm the work
instead of finding all of it.

## Read the brand doc first

Before any UI work or judge round, look for the repo's brand doc (`docs/brand.md`, else
`BRAND.md` or a "Brand" section in `docs/design.md`). Read it and build to it: the mark and its
sizes, the color tokens, the type, the voice and its do/don't table. Give every judge panel the
doc's rules and score **brand fit** as its own ranking (1-10): the mark is the repo's own component
at a listed size, colors come from its tokens, and copy matches its voice (no jokes where the doc
forbids them). A finding cites the doc line it breaks. When a repo has a visible brand but no doc,
say so and offer to write one (mark rules, sizes, colors, voice, do/don't) before you judge.

## Whole-site usefulness audit

To audit every page of a site the owner owns, follow
[references/site-audit.md](references/site-audit.md): inventory every page and element, take
private local shots and page text on real data, run three blind panels (design, UX, usefulness)
as separate subagents, merge them with `scripts/site-report.mjs` into a private `report.html`, then
fix in waves of 6 or fewer until every page averages at least 80, or propose a cut or merge for a
page that plateaus.

## 0. Serve the page with realistic, synthetic data

Rankings lie on toy data. Build the page from a fixture as large as real use (a long list, a full
book, a thousand items) and serve it on 127.0.0.1. Never point the tools at private user data.
After the synthetic rankings pass, open the main views once on a scratch copy of the owner's real
data, read-only and local (never sent anywhere, screenshots never committed). Real data finds what
fixtures hide: 100+ item lists, shouting ALL-CAPS titles, crowded queues.

## 1. Set up the tools once

```bash
T=$(mktemp -d) && npm i --prefix "$T" --silent playwright axe-core
S=<this skill's folder>/scripts
export NODE_PATH="$T/node_modules"   # rankings.cjs requires playwright and axe-core from here
# CHROME_PATH=/path/to/chrome when Playwright has no browser of its own (do not download one in CI)
```

## 2. Measure everything first (the baseline)

```bash
node $S/rankings.cjs all http://127.0.0.1:8000/page.html "http://127.0.0.1:8000/page.html#other-view" --min 95
npx -y lighthouse@13 http://127.0.0.1:8000/page.html --only-categories=performance,accessibility,best-practices \
  --output=json --output-path=lh.json --quiet      # mobile; add --preset=desktop for desktop
node $S/rankings.cjs shots http://127.0.0.1:8000/page.html --out ui-shots
node $S/rankings.cjs frames http://127.0.0.1:8000/page.html --click '.card' --at 40,140,460 --out ui-shots  # a motion strip
```

List every view a user reaches (modes, tabs, dev or admin views, dialogs opened by a hash) as its own
URL. `--min` makes the run exit 1 when a measured ranking is below it, so it can gate a commit.

The expert rankings have no script. Score them by hand and write the numbers down:

| Ranking | How |
|---|---|
| Vercel Web Interface Guidelines | fetch `https://raw.githubusercontent.com/vercel-labs/web-interface-guidelines/main/command.md`; count the rules the page breaks. Note any rule you skip on purpose (for example Title Case when the product writes sentence case) |
| Nielsen's 10 heuristics | severity 0-4 per problem; report the total. A modal with no visible way out is a 3 |
| Task time (KLM) | K .28 s, P 1.1 s, B .1 s, M 1.35 s per step; time the 4 to 8 most common tasks; report the sum |
| Scale | bytes and time a phone loads for the largest realistic data set (Playwright `response` sizes, or Lighthouse LCP and total byte weight) |
| Design panel | three blind rater subagents, [references/design-panel.md](references/design-panel.md), from the `shots` screenshots; never self-scored; rounds follow [references/judging-protocol.md](references/judging-protocol.md) |
| Principal judges | ten blind lens judges list issues; `scripts/judge.mjs score` turns them into scores by a rubric and lists the issues two or more name ([references/design-judges.md](references/design-judges.md)); `judge.mjs conflicts` blocks opposite asks before you build; read [references/judge-learnings.md](references/judge-learnings.md) first and add a line after |
| Preference vs before | one fresh agent gets before/after screenshots per view as A/B pairs in random order; the key stays in a folder it does not read; report "preferred on N of M screens" and fix the issues it names |

## 3. One round per ranking

Take the rankings worst first. Per round:

1. Fix what that ranking names, nothing else. Keep every id, class and attribute that tests or
   scripts use.
2. Re-run that ranking, then `rankings.cjs all` (a fix for one can break another: a pill painted
   behind a label passes the eye and fails contrast).
3. Verify any finding you call a false positive in a real browser, then fix the checker or say why.
4. Commit with the ranking, before → after, and what changed in the message.

Stop when every measured ranking is at least 95 (target 100), Lighthouse accessibility is 100, the
expert rankings meet their targets, the design panel reaches its target (a best-in-class reference mean minus 0.3, per judging-protocol.md), and
`judge.mjs score --target <same target>` exits 0 (every principal judge at that target).

After every judged run, add a dated line to `references/judge-learnings.md` (what moved the score,
what did not). A learning that holds twice goes into `design-judges.md` or `judge.mjs` with a test.

## 4. Keep it

Add one regression test that pins what each round fixed (the markup and CSS hooks), and a table in
the project's agent guide: ranking, before → after. Name what was tried and dropped, and why.
Pin the comfort budget itself as gate tests: one audit test over every view (phone and desktop,
light and dark, reduced motion, after the view loaded), and one tap-count test that asserts each
everyday job's budget.

## Rules

- Measure before and after every change; never report a score you did not re-run.
- A ranking you cannot run here (no Chrome, no network for the guidelines) is reported as not run,
  with the next step, never as passed.
- Report the design panel as blind agents' judgment against public criteria, not as an award; never
  report a score the changing agent gave its own work.
- Add no feature the product does not need; a look change keeps every measured ranking where it was.
- Audit the settled screen: run axe with reduced motion after the view loaded. A view that is
  fading in reads as low contrast and fails at random.
- In UI tests, wait for the state you branch on (`await expect(nav).toBeVisible()`); `isVisible()`
  does not wait, and a loading screen sends the helper down the wrong path.
