#!/usr/bin/env bats
# Acceptance checks for the tooling revamp, one per story in ../STORIES.md.
# Each test runs story_SNN from helpers.bash. A test fails as RED (not done)
# or INCOMPLETE (evidence could not be read); only a pass is green.
# Run: bash revamp/run.sh   Negative controls: tests/acceptance-integrity.bats

load helpers

@test "S01 undo tag pre-revamp-2026-12 is on origin in all four repos" { check_story S01; }

@test "S02 a good goal ends without edits: at most one eval-only commit per skill per week" { check_story S02; }

@test "S03 weekly upkeep report has 8 dated baseline weeks and the latest 4 weeks, with gross, bot, revamp, self_made" { check_story S03; }

@test "S04 net upkeep (gross minus bot; revamp work counts) in the last 4 weeks is at most 25% of the baseline" { check_story S04; }

@test "S05 every PR merged in 14 days has a written task, passing checks and a saved review" { check_story S05; }

@test "S06 tooling tasks live only in GitHub Issues, with all five fields filled in" { check_story S06; }

@test "S07 app tasks moved to GitHub Issues, private rows match public digests, none lost, no npm tasks.md" { check_story S07; }

@test "S08 brew installs the first native tool, agentbrew-hook" { check_story S08; }

@test "S09 old npm packages are deprecated with a message that names brew" { check_story S09; }

@test "S10 every eligible Claude hook runs agentbrew-hook, median under 10 ms" { check_story S10; }

@test "S11 every Claude skill reaches Codex, OpenCode and ~/.agents; aider reads AGENTS.md" { check_story S11; }

@test "S12 agentbrew writes rules and commands itself; the wrappers are gone" { check_story S12; }

@test "S13 stock tools look after the Mac" { check_story S13; }

@test "S14 exactly one Ollama owner" { check_story S14; }

@test "S15 careerbrew has no Python, and backups use restic" { check_story S15; }

@test "S16 job search has a parity record before any replacement" { check_story S16; }

@test "S17 every upstream contribution is merged, or declined with a working fallback" { check_story S17; }

@test "S18 every core row of the replace list is done" { check_story S18; }

@test "S19 plans live in issues: no docs/plans files in agentbrew or dotfiles" { check_story S19; }

@test "S20 the report page was published in the last 16 hours (9 am and 6 pm), pivots first" { check_story S20; }

@test "S21 owner minutes on tooling fall below baseline and average at most 230 a week over 4 weeks" { check_story S21; }

@test "S22 every agent has a pass row in the agent matrix from the last 30 days" { check_story S22; }

@test "S23 the agent-config restore was rehearsed byte-identical in the last 30 days" { check_story S23; }

@test "S24 careerbrew pins career-ops to a full commit that includes the US-only location fix" { check_story S24; }

@test "S25 the work-plan skill names claude, codex and kimi, and each host worked on plan tasks in the last 2 days" { check_story S25; }

@test "S26 the plan reads both dashboards and the board" { check_story S26; }

@test "S27 the usage gap script counts 0 open gaps" { check_story S27; }

@test "S28 a person-checked score shows what 3 skills gain" { check_story S28; }

@test "S29 weekly tokens per merged PR stay at or below 13 million" { check_story S29; }
