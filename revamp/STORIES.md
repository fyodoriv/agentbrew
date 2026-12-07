# Tooling revamp: end-state stories

These stories say what the owner sees when the tooling revamp is done.
Each one has a check in [`tests/stories.bats`](tests/stories.bats) with the same id.
A check turns green only when the story is true on this Mac and in the repos.

## Run

- All stories: `bash revamp/run.sh [out.tsv]`. It writes one row per story (`story`, `status`, `reason`) and a receipt `out.tsv.receipt` with the command, suite revision, start and end time, bats exit code and TAP counts. The plan dashboard reads both.
- Status is `green`, `red` (not done yet) or `incomplete` (the evidence could not be read: a tool is missing, GitHub or the network failed, a file or repo is unreadable). A skipped test is `incomplete`. Only `green` counts.
- `run.sh` exits non-zero and leaves the old results alone when bats is missing (2), the TAP output is truncated or empty (3), or the story ids differ from this file (4).
- Negative controls: `bats revamp/tests/acceptance-integrity.bats`. It runs every story check against fixtures (stub commands first on `PATH`, small git repos) and shows that broken inputs turn red or incomplete, never green.
- The first run is kept as history in `baseline-2026-12-06.tsv` (0 of 19 green).
- The checks are read-only toward repos and this Mac. Behavior checks (Rulesync render, restic round trip, chezmoi add/forget and verify) run only in scratch folders. The checks need `bats`, `jq`, `rg`, `gh` (signed in) and `npm`.

Source: the 12 research reports merged on 2026-12-06 (`SYNTHESIS.md` in the plan's scratch folder).
Main finding: no outside project replaces a whole tool. Most upkeep comes from our own rules, so most stories are about rules and measurement, not rewrites.

| Id | As the owner, I… | Green when |
|---|---|---|
| S01 | can undo the revamp in any repo with one tag | `pre-revamp-2026-12` is on origin in all four tooling repos |
| S02 | see a good goal end with no skill or eval edit | in the last 4 weeks, no skill gets more than one eval-only commit in a week |
| S03 | read one weekly upkeep report with 8 weeks of history | `upkeep-report --json` has 8+ weeks, each with numbers for gross, bot, revamp and self_made, none negative, and self_made = gross - bot - revamp |
| S04 | see net upkeep down 75% for real | over the last 4 weeks, gross minus bot (revamp and adoption work count as upkeep) is at most 25% of the 8 baseline weeks per 4 weeks |
| S05 | know every merged PR answers a real request and passed two judges | every PR merged in the last 14 days says `Closes #N` and names two different judges with `Judge: <name> Score: <n>/10` of 8 or more |
| S06 | find every tooling task in GitHub Issues with its five fields filled | the four tooling repos track no `TASKS.md`, and every open `tasks.md` issue has a non-blank Hypothesis, Measurement, Success, Pivot and Anchor |
| S07 | keep a working task lint in my apps that still use `TASKS.md` | comic-studio, sidequest and cashcast call `tasks-md lint` and pass it, with no npm tasks.md package left |
| S08 | install the first native tool with one brew command | `fyodoriv/tap/agentbrew-hook` is installed by Homebrew and the `agentbrew-hook` on PATH is that native executable |
| S09 | see old npm packages point to Homebrew, only after brew works | each old npm package is deprecated with a notice that names its brew formula, and that formula is installed through brew |
| S10 | get fast guard hooks from one native binary | every Claude hook command runs `agentbrew-hook`, with a median under 10 ms on its fixtures |
| S11 | get every skill in every agent I use | every Claude skill is also in Codex, OpenCode and `~/.agents/skills` (Kimi, Orca), and `~/.aider.conf.yml` lists `AGENTS.md` under `read:` |
| S12 | get rules and commands rendered by Rulesync without losing hand edits | row X07 is done: Rulesync renders a fixture rule into staging without touching a hand-edited file, and our delegates are gone |
| S13 | let stock tools look after my Mac | rows X01, X08, X10, X13, X14, X17, X18 and X19 pass their behavior checks |
| S14 | have exactly one Ollama owner | no LaunchAgent of ours for Ollama is installed or loaded, port 11434 answers as Ollama, and the Ollama app owns the listener |
| S15 | run careerbrew with no Python | careerbrew tracks no `.py` files, and row X09 passes (restic backup and restore round trip) |
| S16 | replace job search only after a parity check | careerbrew has a readable job-search parity record with pass rows and no fail row |
| S17 | see upstream fixes land, not only get filed | each of the four M14 contributions (X07, X08, X14, X26) has a merged upstream PR, or a closed one with a working fallback |
| S18 | see every core item of the replace list done | every `core` row in `replacements.tsv` passes (old path gone and check passes, or upstream declined and fallback passes) |
| S19 | keep plans in issues, not repo files | agentbrew and dotfiles track no files under `docs/plans/` |

## Replace list

`replacements.tsv` has one row per replace-list item and 8 columns:

- `id`, `verdict`, `repo` (under `~/apps`), `path` that must be untracked when done.
- `check`: a read-only command that exercises the replacement, usually a `check_*` function in `tests/helpers.bash`.
- `upstream_pr`: `-` (no upstream change needed), `pending` (needed, not filed yet) or the PR link.
- `kind`: `core` rows count toward S18; `bet` rows are trials that may be dropped; `done-already` rows need no work.
- `fallback`: for a row that needs an upstream change, the command that must pass when the PR is closed without merging (we keep our own path and it still works).

A row with an upstream PR is done only when the PR is merged and its check passes, or the PR is closed and its fallback passes. A pending or open PR is red.

## Owner decisions

`decisions.tsv` records the answer used for each open question. Until the owner answers, it holds the recommended default.

- Q2 (a), copies: X10 needs `bin/dotfiles-add` and `bin/dotfiles-unmanage` untracked and a chezmoi `add`/`forget` round trip that leaves a copy, not a link.
- Q2 (b), links: X10 needs both scripts kept, executable and parsing.

## LaunchAgent snapshot

X08 and the rollback check read a snapshot of LaunchAgent state taken **before M7** (the first launcher removal) at `~/.local/state/revamp/launchd-before-M7.tsv`. Take it with `launchd_state <labels> > <file>` from `tests/helpers.bash`. With no snapshot, X08 is incomplete.
