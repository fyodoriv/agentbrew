# Tooling revamp: end-state stories

These stories say what the owner sees when the tooling revamp is done.
Each one has a red check in [`tests/stories.bats`](tests/stories.bats) with the same id.
A check turns green only when the story is true on this Mac and in the repos.

Run all checks: `bash revamp/run.sh`. It writes `revamp/last-run.tsv`, which the plan dashboard reads.
The checks are read-only. They need `bats`, `jq`, `gh` (signed in) and `npm`.

Source: the 12 research reports merged on 2026-12-06 (`SYNTHESIS.md` in the plan's scratch folder).
Main finding: no outside project replaces a whole tool. Most upkeep comes from our own rules, so most stories are about rules and measurement, not rewrites.

| Id | As the owner, I… | Green when |
|---|---|---|
| S01 | can undo the revamp in any repo with one tag | `pre-revamp-2026-12` is on origin in all four tooling repos |
| S02 | see a good goal end with no skill or eval edit | in the last 4 weeks, no skill gets more than one eval-only commit in a week |
| S03 | read one weekly upkeep report with 8 weeks of history | `upkeep-report --json` has 8+ weeks and the columns gross, bot, revamp, self_made |
| S04 | see self-made upkeep down 75% for real | in that report, the last 4 weeks of self-made upkeep are at most 25% of the 8-week baseline |
| S05 | know every merged PR answers a real request and passed two judges | every PR merged in the last 14 days says `Closes #N` and records two judge scores of 8 or more |
| S06 | find every tooling task in GitHub Issues with its five fields filled | the four tooling repos have no `TASKS.md`, and every open `tasks.md` issue has non-blank Hypothesis, Measurement, Success, Pivot and Anchor |
| S07 | keep a working task lint in my apps that still use `TASKS.md` | comic-studio, sidequest and cashcast lint with the native `tasks-md` tool, not the npm packages |
| S08 | install the first native tool with one brew command | `brew install fyodoriv/tap/agentbrew-hook` is done and the binary is native |
| S09 | see old npm packages point to Homebrew, only after brew works | each old npm package is deprecated with a message that names `brew` |
| S10 | get fast guard hooks from one native binary | every Claude hook command runs `agentbrew-hook`, with a median under 10 ms on its fixtures |
| S11 | get every skill in every agent I use | every Claude skill is also in Codex, OpenCode and `~/.agents/skills` (Kimi, Orca), and aider reads `AGENTS.md` through `read:` |
| S12 | get rules and commands rendered by Rulesync without losing hand edits | `rulesync` is installed and our own rules and commands delegates are gone |
| S13 | let stock tools look after my Mac | git maintenance, chezmoi add/forget, topgrade, mise and brew bundle replace our scripts (rows X01, X08, X10, X13, X14, X17, X18, X19) |
| S14 | have exactly one Ollama owner | no LaunchAgent of ours starts Ollama, and its API answers on port 11434 |
| S15 | run careerbrew with no Python | careerbrew tracks no `.py` files, and its backups run through restic |
| S16 | replace job search only after a parity check | careerbrew has a job-search parity record with no `fail` row |
| S17 | see upstream fixes land, not only get filed | every CONTRIBUTE row links an upstream PR that is merged or closed |
| S18 | see every core item of the replace list done | every `core` row in `replacements.tsv` passes its check and its old path is gone |
| S19 | keep plans in issues, not repo files | agentbrew and dotfiles track no files under `docs/plans/` |

`replacements.tsv` lists each replace-list item: `id`, `verdict`, `repo` (under `~/apps`), `path` that must be gone, read-only `check`, `upstream_pr`, and `kind`.
`core` rows count toward S18. `bet` rows are trials that may be dropped. `done-already` rows need no work.
