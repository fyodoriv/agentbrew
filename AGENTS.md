# AGENTS.md — agentbrew guide for agents

## Start here

agentbrew syncs skills, MCP, rules, commands, and agent definitions.
Repo: `github.com/fyodoriv/agentbrew` (`main`).

Bug or idea? Offer a [safe report](CONTRIBUTING.md#report-problems-and-ideas).

Read this file first, then only the doc the routing table names. `README.md`
is the user manual. `CLAUDE.md` links here. Docs map: [`docs/README.md`](docs/README.md).

## Commands

Run every command from the repo root.

PRs merge on the [hosted full gate](docs/ci.md#the-hosted-full-gate-is-the-merge-check)
(Linux; [perf](docs/agent-perf.md)); `local-gate` is optional.

| Task | Command |
|---|---|
| Install | `bash scripts/worktree-deps.sh` |
| Run the CLI from source | `npm run dev -- <command>` |
| One test file | `npx vitest run src/path/file.test.ts` |
| Tests for the diff (not a folder) | `npm test` (`vitest related`) |
| All tests | `npm run test:all` |
| Typecheck / lint changed files | `npx tsc --noEmit` / `npm run lint:changed` |
| Task queue lint | `node scripts/lint-tasks-stability.mjs TASKS.md` |
| Hook fixtures | `bash scripts/run-hook-fixtures.sh` |
| Inner-loop gate (what the diff can break); may say `merge-ready` | `npm run verify:changed` |
| Full gate, background (`NO_CACHE=1` runs all) | `bash scripts/local-gate.sh --checkout` |
| Optional local PR gate | `bash scripts/local-gate.sh <pr>` |
| Repo checkup (doctor, gate, metrics, speed, audit) | `npm run checkup` |
| Install e2e (scratch HOME) | `npm run test:install-e2e` (gates run it on install paths) |
| Build | `npm run build` |
| Metrics with goal and pivot | `bash scripts/metrics.sh` |
| Speed gate | `npm run perf:gate` |

## Where to change what

| I want to… | Change | Update this doc too |
|---|---|---|
| Add or change a supported agent | `src/core/agents.yaml` | README "Supported agents", [`docs/repo-map.md`](docs/repo-map.md) |
| Add a catalog skill, MCP server, or rule | `src/catalog.yaml` (skill `agentbrew-add-catalog-source`) | README "Install a skill or MCP server" |
| Change the instructions deployed to every agent | `templates/AGENTS.md` (tests pin its sections) | none beyond the template |
| Change how rules, MCP, skills, or hooks sync | `src/sync/*-{sync,delegate}.ts` | [`docs/repo-map.md`](docs/repo-map.md) data flow |
| Change MCP probe or auto-repair | `src/mcp/{probe,heal-cycle,heal-actions}.ts` | README "Drift detection" |
| Add a deterministic hook | `hooks/manifest.yaml`, `hooks/checks/<id>.sh` + `<id>.test.sh` | [`docs/hook-protocol.md`](docs/hook-protocol.md) |
| Add or change a CLI command or setting | `src/cli.ts`, `src/commands/`, `src/settings.ts` | README "CLI reference" |
| Add a built-in skill | `skill-plugins/workflow/` with `evals/evals.json` | `skill-plugins/*/README.md` or `SOURCES.md` |
| Change the Agentfile format | `src/agentfile*.ts` | README "Agentfile" |
| Change default models | `src/sync/model-sync.ts` | README "Agentfile" |
| Change context-budget measurement | `src/measure/` | README "Context budget measurement" |
| Add or close a task | a GitHub issue (`scripts/add-task.sh`); no `TASKS.md` | [`docs/task-backend-contract.md`](docs/task-backend-contract.md) |
| Plan a multi-PR change | a GitHub issue labelled `plan` (no plan files) | none |
| Change a leak or privacy gate | `src/oss/no-internal-refs.test.ts` | [`SECURITY.md`](SECURITY.md) |
| Add a docs test | `src/docs/*.test.ts` | [`docs/README.md`](docs/README.md) |

## Rules

Full text and examples: [`docs/editing-rules.md`](docs/editing-rules.md), which also
maps each rule to its check. Other files cite these numbers.

1. Pass the `## Delivery` gate before you say a change is done.
2. Update the docs that match a behavior change in the same PR (see `## Docs upkeep`).
3. Agent definitions live in `src/core/agents.yaml`.
4. Runtime state lives in `~/.config/agentbrew/state.yaml`. Never hardcode paths.
5. Resolve `~` with `expandHome()` from `src/utils.ts`.
6. Before you propose a feature, read [`VISION.md`](VISION.md), [`ARCHITECTURE.md`](ARCHITECTURE.md), and [`MILESTONES.md`](MILESTONES.md). Trace it to a user story in `docs/user-stories/`. Prefer wrapping a tool to writing one.
7. Delete before adding. Shrinking the code is always a valid PR.
8. Org-specific content goes to the `agentbrew-<org>` overlay, never into shared code or `src/catalog.yaml`.
8a. New skills go to a source repo or `skill-plugins/workflow/`, not `skill-plugins/dev/`.
8b. Career-data features belong to careerbrew; agentbrew only deploys their commands from careerbrew's source. Never hand-copy a repo-owned command.
8c. New workflows are plain `SKILL.md` folders. Add no command-to-skill generator.
9. Keep the CLI small. Add a visible command only for a distinct user problem.
10. Write tasks as outcomes ("users can do X"), with the why.
11. Scout while you work: file bugs, stale docs, and gaps as new GitHub issues.
12. A ticket key is optional. Never invent one.
13. Commits use conventional headers (`type: description`, <= 72 chars). Never bypass the hook.
14. Publishing outside `fyodoriv/agentbrew` (npm, releases, other repos, Slack, Jira) needs explicit approval in the current session.
15. Never mock `expandHome` as identity in a test that writes files.
16. Performance is a gate: `npm run perf:gate` must pass; new hot-path commands join `scripts/perf-budget.tsv`.

Also: no counts of agents, skills, tests, or files in docs or comments.
Windsurf and Devin were removed: keep them out ([note](README.md#supported-agents)). Augment is frozen (keep it, never fix it).

## Gotchas

- Quota sprint: confirm stop before relaunch.
- Test rule rewrites before removals; keep manual edits.
- [Hosts](docs/support-matrix.md), [owners](docs/skill-directories.md), [headless](docs/shared-memory-research.md#headless-session-save).
- Develop in a worktree under `~/apps/tooling/wt/` (not `.wt/`: vitest skips it).
  A symlinked `node_modules` breaks `src/cli.test.ts`; under load it can time out (re-run it).
- A test that creates this repo's `TASKS.md` fails (`vitest.tasks-guard.ts`); stub writers such as `writeFollowups`.
- Each test file gets a scratch `HOME` and scrubbed `AGENTBREW_*`/`NO_CACHE` env (`vitest.isolated-home.ts`). It fails on writes to the real `~/.config/agentbrew` or `~/.claude`, and on new repo files. Instructions sync writes `context/*.md` under `AGENTBREW_DIR`, so never point it at the repo root in a test; use a scratch copy (`scratchRepoRoot()` in `src/integration.test.ts`).
- The owner's global gitignore lists `TASKS.md`. Fixture git repos need `GIT_CONFIG_GLOBAL=/dev/null`; store templates as `*.template.md`.
- A vitest `globalSetup` teardown error only logs, never fails the run. Use a `setupFiles` `afterAll` hook.
- Agent sandbox: ssh, `gh` TLS, `.git/config` writes, tsx IPC and hook-fixture `mktemp` fail; run them outside. Sessions share its `$TMPDIR`: use `mktemp "$TMPDIR/x.XXXXXX"`.
- A fake tool first on `PATH` in a test needs `BASH_ENV` and `ENV` deleted from the child env (the host `BASH_ENV` re-adds dotfiles shims).
- `jks-js` is a local stub (`scripts/stubs/jks-js`) that keeps the unpatched `node-forge` out until upstream fixes it.
- Catalog builds: `dist/` templates can hold stale helpers; rebuild before sync. [Pull](README.md#selected-pull-modules).
- Per-user schedulers: `src/core/`, fakes; queued repair refuses inherited `HEAVY_RUN_HELD`.
- Hook scripts run under macOS `/bin/bash` 3.2 (no `${var,,}`). Put long jq programs in `hooks/lib/*.jq`. Write a JSON default as `"${INPUT:-{\}}"`; `scripts/lint-security.sh` rejects `"${INPUT:-{}}"`. Use `hook_python` for Python.
- Install e2e is scratch-only (`sandbox-exec`). Register new install paths in `scripts/install-e2e-if-needed.sh`.
- `.agents/requirements.yaml` maps each new-project area to the files that meet it. Change a mapped file, keep the map true.
- `gh auth token` returns an env `GITHUB_TOKEN`/`GH_TOKEN` before its keyring; `resolveEnvVar` strips both so the keyring wins. Tests stub `gh` on `PATH`.
- Tests run with `AGENTBREW_EVENTS=0`. A new event field must pass `sanitizeEvent` ([doc](docs/observability.md)).
- Name a real-e2e scenario after its stories (`usNN-usMM-...`) and list it in `real-e2e/SCENARIO_MAP.md`.
- [OpenCode](docs/hook-protocol.md#opencode-hooks) can admit sessions before V2 hooks load. Bootstrap settings use a schema fixture.
- Fast gate order: `git diff --check "$base"`, then the task lints. Fix schema, whitespace and conflict errors first.

## Delivery

1. Branch `type/short-description` from `main`, in a worktree.
2. Make the change, with its tests and its docs.
3. Iterate with `npm run lint:changed`; CI runs `npm run verify`.
   Then run the leak check. It must exit successfully and print `0`.

   ```bash
   bash -c 'source ~/.config/oss-readiness/oss-readiness.env >/dev/null || exit 2
   [ -n "${OSS_READINESS_INTERNAL_PATTERN:-}" ] || exit 2
   diff=$(git diff "$@") || exit
   count=$(printf "%s" "$diff" | grep -icE -f <(printf "%s\n" "$OSS_READINESS_INTERNAL_PATTERN"))
   rc=$?
   [ "$rc" -le 1 ] || exit "$rc"
   printf "%s\n" "$count"
   [ "$count" = 0 ]' leak-check origin/main
   ```

   A failed diff or scan exits with no count.
4. Commit the pre-registered hypothesis under a conventional header.
5. Open a PR with `## Summary`, `## Details`, `## Docs`, [predictions for the PR and changed tasks](docs/ci.md#pre-registration) and `## Visual proof` (terminal transcript).
6. When all hosted checks are green, squash-merge. Run the [file coverage check](docs/ci.md#check-a-squash-merge) from `/ship-it` after each merge. Verify its result before removing the worktree and branch.

## Docs upkeep

- Behavior changes update their routed docs ([feature guide](docs/feature-guide.md)).
- A gotcha that cost you time goes into `## Gotchas` in the same PR, or becomes a test or lint.
- Every PR body has a `## Docs` section: the docs you changed, or `Docs: none — <reason>` (opt-in hook `gh-pr-body-requires-docs`).
- A new top-level `docs/*.md` file needs a row in [`docs/README.md`](docs/README.md). `src/docs/agent-guide-contract.test.ts` checks it, this file, and the README opening.
- Repos outside agentbrew: follow [`docs/agent-guide-baseline.md`](docs/agent-guide-baseline.md).
