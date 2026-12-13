# Workflow skills

Opt-in methodology skills maintained in agentbrew. They moved here from the
former `fyodoriv/dev-skills` repository on 2026-10-07 (owner decision).

These skills are **not** deployed by default. That is the difference from
`skill-plugins/dev/`, whose agentbrew built-ins deploy to every agent.

## Install

Select a skill by name. Either:

- list it under `skills:` in an Agentfile, or
- run `agentbrew install <skill-name>` (catalog source `fyodoriv/agentbrew`).

The agentbrew repo's own `Agentfile.yaml` registers this directory as a local
source (`./skill-plugins/workflow`).

## Find a workflow

| Job | Skills | What you handle |
|---|---|---|
| Set up a project or plan a change | `new-project`, `writing-plans`, `rfc`, `pre-register`, `failure-modes`, `to-issues` | Choose the outcome, scope, and success checks. |
| Inspect code or product quality | `analyze`, `project-audit`, `strategic-review`, `git-diagnose-codebase`, `perf-review`, `cli-design`, `ui-ux-rankings`, `sourced-calculations` | Supply the evidence and decide which findings warrant a change. |
| Guide implementation | `karpathy-disciplines`, `code-smells-aware`, `modern-web-guidance`, `ubiquitous-language`, `rule-to-lint`, `split-roles`, `confirm-setup-works` | Set acceptance criteria and review results. |
| Run a longer work loop | `run-goal`, `iterate`, `grind`, `sweep`, `task-command-center`, `watch-issues`, `quota-sprint` | Set boundaries, access, and a stopping condition. |
| Get a focused second pass | `companion-researcher`, `companion-competitor-watch`, `companion-docs-sync`, `companion-skill-curate`, `companion-task-groom`, `companion-test-gaps` | Pick the question and decide what to do with the findings. |
| Review, report, and hand off work | `review-pr`, `report-upstream`, `handoff`, `wrap-up` | Review any proposed changes or external submission. |
| Handle a specific communication task | `readme`, `caveman`, `markdown-for-gdoc`, `browser-forms` | Supply the audience or form inputs and review the result. |

Compare these workflows with configuration and recovery features in the
[feature guide](../../docs/feature-guide.md).

## Rules for skills in this directory

- Every skill ships a spec-valid `evals/evals.json`.
- Record provenance and local deltas in [SOURCES.md](SOURCES.md).
- Prefer an upstream skill when it covers the use case. Move a skill out when
  upstream closes the gap.
- Windsurf and Devin support was removed on 2026-10-08. Augment stays frozen.
  Leave its existing mentions as they are, and add no fixes or features for it.
- Keep inventory counts (agents, skills, tests, packages) out of SKILL.md and
  `references/`: delete the count, link its source of truth, or generate it.
  `src/docs/volatile-count-claims.test.ts` enforces this in `npm test` and
  `npm run verify`. Run it before committing a skill edit:
  `npx vitest run src/docs/volatile-count-claims.test.ts`.
