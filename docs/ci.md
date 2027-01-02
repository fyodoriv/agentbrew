# Hosted CI

GitHub Actions runs the full gate on each pull request, each push to `main`,
and nightly. A pull request merges when [the hosted full gate](#the-hosted-full-gate-is-the-merge-check)
passes on its head. The [local gate](#optional-the-local-gate) on the owner's
Mac is an optional second route.

## What runs where

CI is Linux only; macOS coverage is the local gate and the nightly job.

- No job on a `pull_request`, `push` or `merge_group` trigger uses a macOS runner. `src/docs/ci-workflows.test.ts` fails if one comes back.
- Why: the account shares a few macOS slots across every repo. On 2026-12-13, PR jobs waiting for them queued about 300 runs for hours.
- `macos-nightly.yml` runs the macOS full gate and the revamp negative controls, the Mac launchd handover cases included. It runs every night and by hand (`gh workflow run macos-nightly.yml`). It is never a required check.
- On macOS, a temporary directory under `/var` can resolve to `/private/var`. Use the physical path in fixtures that compare it with a child process’s working directory or a resolved archive path. Keep a symlink in tests of CLI entry points so they also exercise aliased paths.
- The release needs no Mac runner. It cross-builds the Apple silicon `agentbrew-hook` archive on Linux ([how](hook-protocol.md#native-entry-point)). The nightly builds main's file the same way and, on a Mac, checks its signature and runs it.
- A macOS job that a run cancelled before any step ran (no runner ever acquired it) is rerun once by `macos-rerun.yml`. It watches the nightly (and the release, which has had no macOS job since the Mac file builds on Linux) and reruns a job that is cancelled with 0 steps, whose check-run annotation says no runner acquired it (the signal `ci-watch-fail-fast.sh` trusts), on a run still at attempt 1 — and never reruns anything else. A deliberate cancel carries no such annotation, so work someone stopped is not restarted; an absent or unreadable annotation means no rerun, with the reason in the plan output. Several qualifying jobs in one run go through one `rerun-failed-jobs` call so the posts cannot stale each other; a run with another failed job gets per-job reruns only. A run already at attempt 2 or later is never retried (#1576). The job names the count of those in its `retry_cancelled` output field for the pivot check. The watcher's own check lands on main's head and never gates a release.
- On a PR, the optional local gate on the Mac is the macOS coverage.
- GitHub Free runs at most 5 macOS jobs at once for the whole account ([limits](https://docs.github.com/en/actions/reference/limits#job-concurrency-limits-for-github-hosted-runners)). agentbrew, careerbrew and dotfiles share them, and the owner chose no paid runners. So this repo holds at most 1 macOS slot (#2233):
  - The nightly runs hook fixtures first. If the fixture job fails or times out, verification runs the remaining checks. Cancelling the whole workflow stops both jobs. The revamp controls follow verification, pass or fail, and the Mac archive check runs last.
  - Scheduled runs, manual runs, and timeout probes queue in one shared group across refs. They use one Mac slot in turn.
  - Scheduled macOS runs start at 05:xx UTC on an odd minute. careerbrew uses 07:xx and dotfiles 09:xx.
  - `src/docs/ci-workflows.test.ts` pins each of these rules.
- Linux also checks the macOS socket lookup in `src/sync/hooks-sync.test.ts`. The test passes `"darwin"` to `orcaSocketDir` so a missing `lstatSync` mock fails on either platform.
- Why the full gate is back on PRs: on 2026-12-14 the local-gate route (#2080) gave no passing result in six hours, while hosted runs finished in under an hour (#2097).

For the Linux gate, a new PR update or main push replaces the previous check for that branch. Manual repro runs replace an older manual run on the same ref. Scheduled runs have their own group.

The full and changed-file lint commands include shipped skill scripts in
`skill-plugins/*/*/scripts/`. Skill pages and eval data use their own checks.

PR lint checks document and skill budgets on every pull request, including
drafts. It reports the file and byte limit for an oversized README. It also
flags volatile counts in prose, source comments and test titles. Reproduce
with `npx vitest run src/agent-bloat-lint.test.ts src/docs/volatile-count-claims.test.ts`.

PR lint runs ShellCheck SC2251 on shell tests in `hooks/`, `scripts/` and
`skill-plugins/`. A standalone `! grep` can fail without stopping Bash under
`set -e`. Check the exit status explicitly so a later command cannot hide it.

| Check | Hosted runner | Your machine |
|---|---|---|
| Full gate, `npm run verify` | Linux on pull requests, main pushes, nightly and manual runs. Hook fixtures run alongside the remaining steps, in their own job without the gate step cache, so every PR runs every hook `.test.sh` (`src/docs/ci-workflows.test.ts` pins this). Both jobs, `Linux verification` and `Linux hook fixtures`, must pass. macOS runs the full gate only in `macos-nightly.yml`, nightly and by hand | Optional: `bash scripts/local-gate.sh <pr>` posts the `local-gate` status. Iterate with `npm run verify:changed` |
| User-files proof (`ci.yml`, `Linux hook fixtures` job): `sync` on a seeded scratch home changes no user file | Nightly and manual runs. Fails on a changed file, a failed `sync` or `fix`, or when `sync` deployed no skill. On failure the job log shows the run number, command, exit code and last 10 lines of scrubbed stderr (up to 4,000 characters). Keeps the content-free record as the `user-files-proof-attempt-N` artifact for 90 days | `npm run proof:user-files`, then `npm run docs:proof` to update the README |
| PR lint (`pr-lint.yml`: `npm run lint`, `npx tsc --noEmit`) | Every pull request | `npm run lint:changed`, `npx tsc --noEmit` |
| Memory pin upgrade fixture (`memory-pin-upgrade.yml`) | Linux on pull requests that change the memory pin, database guard, guard tests or fixture. It checks the backup, tool policy, and hook guards. It also verifies a synthetic backup and recalls the record after upgrading from 12.9.0 to 14.1.0. | `bash scripts/test-memory-pin-upgrade.sh` in a scratch home |
| Rust inventory core | Pull requests changing the shared core or its workflow | Runs focused offline Rust controls |
| M13 MCP writer parity (`m13-mcp-writer.yml`) | Pull requests changing the scratch writer, paired fixture, or reference inputs | Builds the Rust fixture writer and compares both writers on Linux with the [applied-state check](../revamp/applied-state-check.md#run-the-paired-writers) |
| Rust agentbrew-hook (`rust-agentbrew-hook.yml`) | Pull requests changing `rust/agentbrew-hook/`, its build script, `hooks/checks/`, `hooks/lib/`, `hooks/manifest.yaml` (the bench builds it in) or the fixture runner. Runs `cargo fmt --check` in `rust/agentbrew-hook` with the crate's `rustfmt.toml`, runs the unit and parity tests, runs the hook fixtures against the binary's [native fronts](hook-protocol.md#native-fronts), then builds the static Linux release archive and the Apple silicon one | `heavy-run cargo test --locked --offline --manifest-path rust/agentbrew-hook/Cargo.toml` ([details](hook-protocol.md#native-entry-point)) |
| Revamp negative controls (`macos-nightly.yml`, `revamp/tests/acceptance-integrity.bats` on fixtures) | Full suite nightly and by hand on macOS. Never on a PR or push | `bats --jobs 4 --no-parallelize-across-files revamp/tests/acceptance-integrity.bats` (parallel tests, no GNU `parallel` needed); the live story run (`bash revamp/run.sh`) stays local |
| Revamp backup fixtures (`revamp-backup.yml`) | Linux on pull requests that touch the revamp test inputs, viewer sync counter, hook false-block tool or gauge collector | Viewer sync Python check and filtered Bats fixtures for backup retirement, S15, hook false blocks, merge count and timestamp gauges, GitHub read caching, CI minutes and S05 evidence |
| PR pre-registration | Pull request source or description changes | The changed-task check also runs in `npm run verify:changed` |
| `oss-readiness` (no-internal-refs test, private-email check) | Every pull request and push to `main` | Part of `npm run verify` |
| Private-pattern leak gates (pre-commit, pre-push, `gh` guard) | Never | Always |
| Release on need (`release-on-need.yml`): tag, GitHub Release, `agentbrew-hook` archives, Homebrew formulae | After `CI` or `OSS Readiness` finishes on `main`, and by hand. Releases `main`'s head only when every check on it passed and a `feat`, `fix`, `perf` or breaking commit landed since the last tag. Never commits to `main`. Its `agentbrew-hook` jobs then attach one archive per platform and write the tap formula ([details](hook-protocol.md#native-entry-point)); the safe gate skips checks named `Release on need: ...`, so a failed one never blocks its own rerun, and the macOS rerun watcher check (`Rerun a capacity-cancelled macOS job once`), which nothing restarts. A run with no release need finishes the newest release (missing archives, a tap formula that is behind) and never lowers a tap version | Not needed |
| Build check on a `v*` tag push (`publish.yml`, read-only) | Tags a person pushes. Tags from the release job use the workflow token, which starts no workflow | Not needed |
| npm publish | Never (frozen until the Homebrew install works) | Never |

The macOS memory daemon fixture resets its `runLaunchctl` mock after each
case so a `load` error stays in the case that sets it. Use `mockReset()` for
module-factory mocks created with `vi.fn(defaultImplementation)` when a
case replaces the default. Clearing call history or restoring spies leaves
that replacement active in Vitest 4.

The nightly macOS gate installs Homebrew coreutils for quota-sprint deadlines and ripgrep for the retired-command lint. It resolves `TMPDIR` to its physical path so scratch homes match resolved skill links. Checkup scripts pass an explicit template to `mktemp` so interrupted runs retain their logs in the caller's temporary directory.

Hosted runners can start jobs with SIGPIPE ignored. A pipe that relies on
it to stop, such as `tr </dev/urandom | head -c 36`, then hangs until the
job timeout. Bound the input first: `head -c 4096 /dev/urandom | tr ...`.

The full gate runs `agentbrew status` from the compiled checkout and from
a disposable copy with no build commit. Both runs use a test home.

## Pre-registration

The pull request description includes Hypothesis, Measurement, Success, Pivot,
and Anchor. For a change covered by an existing check, write `Exempt:` and name
that check. Editing an open pull request description reruns this check on
its own. An edit to a closed pull request skips the job. A queued check
from when the pull request was open still runs against its original event.
The check reads the description as GitHub shows it. It skips HTML comments
and fenced code blocks. A comment opener inside a code span is plain text.

New and edited task blocks use the same fields. The check compares task text
with the target revision and accepts an unchanged block after a section move.
Both gates run `scripts/check-task-predictions.sh`. A first `TASKS.md` has
an empty baseline, so every task must pass. An unreadable base revision
stops the check. With no task file in the checkout, only the description
needs a prediction in this job. The separate task backend lint still
rejects file queues in repositories that use GitHub issues.
Run `npm run verify:changed` to check task changes before pushing.

### Second field sample for #1425

The [first sample](https://github.com/fyodoriv/agentbrew/issues/2051#first-field-sample)
found one missing prediction in ten merges. Keep that result separate.
On 2026-12-15, `main` required the prediction check for non-admins.
Verify the requirement again when this change lands.

Start immediately after the PR that adds this section merges into `main`.
Take the first ten subsequent merges into `main`, including PRs already
open. Separately take the first twenty PRs opened against `main` after
that cutoff. Order by event time, then PR number. Keep closed PRs in the
opening sample. Record the selected numbers in [#2051](https://github.com/fyodoriv/agentbrew/issues/2051).

- **Hypothesis**: Requiring predictions reduces missing or invalid descriptions to zero.
- **Measurement**: For each merge, run `gh pr view "$n" --json body | jq '{pull_request: .}' | node skill-plugins/workflow/pre-register/scripts/check-preregistration.mjs - --pull-request-event`. Check the prediction job on the merged PR's exact head before merge. For each opening, inspect failed prediction runs through closure or the observation date with `gh run view "$run" --log-failed`. Count each PR blocked despite valid input once.
- **Success**: 0 invalid descriptions in the next 10 merges.
- **Pivot**: More than 2 false blocks in the next 20 openings.
- **Anchor**: [Original observations and failed runs](https://github.com/fyodoriv/agentbrew/issues/2051#first-field-sample).

Record the cutoff, observation date, head SHAs and run links. A later edit
can change the replay result. Report missing evidence, post-merge edits
and bypasses separately. Leave uncertain outcomes unresolved until the
original event or run proves the decision.

#### Result: pass (observed 2026-12-16)

- **Cutoff**: [PR #2172](https://github.com/fyodoriv/agentbrew/pull/2172) merged at 2026-12-16T00:59:53Z.
- **Requirement**: `main` still requires `PR and changed tasks have a prediction`. Admins are not held to it (`enforce_admins` is off).
- **Merges**: #2174, #2181, #2187, #2193, #2198, #2189, #2185, #2202, #2200 and #2205.
  All 10 descriptions pass the replay. Each merged head has a successful
  prediction run that ended before the merge. No description changed after
  the merge. No merge needed a bypass. Result: 0 of 10 invalid.
- **Openings**: #2187, #2189, #2191, #2193, #2195, #2198, #2200, #2202, #2205,
  #2206 and #2209 to #2218. One prediction run failed:
  [run 49777071623](https://github.com/fyodoriv/agentbrew/actions/runs/49777071623)
  on #2217 reported `Pivot: no numeric threshold`. The first description of
  #2217 had a pivot with no number, so the refusal was correct. The author
  added the number, and the next run passed. Result: 0 false blocks in 20.

Both thresholds hold. This closes the field observation for #1425.

## What the hosted gate does not cover

- **Leaks.** The private-pattern file is not on the runner. Run the local leak check before every push. `npm run verify:changed` runs it. It stops if `git diff` fails, and prints `leak check: skipped, no local pattern file` on a machine without the file.
- **Tools the runner lacks.** The runner has no agent CLIs. Tests that need them accept the documented skip there.
- **Browsers.** No test starts a browser, so the gate downloads none. A change that adds a browser test must also add the download step and its cache.

The pre-push hook runs `npm run check:oss`. Its tracked-file scan reports
literal user home paths in Markdown, shell scripts, and JavaScript or
TypeScript source. Use `~/` or `$HOME` for portable paths.

The build preflight compares installed package versions with the tracked
lockfile before running the build. It refuses missing or incomplete npm
comparison data. A declared optional package can be absent, and checked-in
local package links must still point to their recorded targets.
When an npm call times out, nothing was compared: the preflight exits 75 and
says to retry, not to run `npm ci`.

The promptfoo dependency tree uses npm overrides for `@hono/node-server`,
`glob` and `minimatch`. Its current dependency ranges exclude the patched
releases. When updating promptfoo, remove each override once
`npm ls @hono/node-server glob minimatch --all` shows only patched versions
without it, including the MCP filesystem server's dependencies.

Before `npm ci`, hosted CI compares the npm lockfile with the first parent
of GitHub's verified PR merge checkout or the validated previous push
commit. A nightly or manual workflow run compares with `origin/main`.
It refuses a new integrity hash for
an existing package and version, even when npm moves that package. At the
same location it also refuses replacing or removing a previously locked hash.
Run `node scripts/check-lockfile-integrity.mjs --base origin/main` from the
checkout to review a lockfile change. Exit 1 names the affected packages.
Exit 2 means the comparison could not run.

### Rechecking the missing hashes in #2028

At `2d486de9`, 79 of 910 non-root, non-link records lack both
`resolved` and `integrity`. The registry gaps already existed at the same versions in
the initial public revision (`6e149f65`).

| Source to verify | Platform | Optional | Records |
| --- | --- | --- | ---: |
| npm registry, all other affected `node_modules/` paths (including nested) | Unrestricted | No | 75 |
| `@rollup/rollup-darwin-arm64` | macOS arm64 | Yes | 1 |
| `@rollup/rollup-darwin-x64` | macOS x64 | Yes | 1 |
| `fsevents` | macOS, any CPU | Yes | 1 |
| `scripts/stubs/jks-js` (local link target) | Unrestricted | No | 1 |

To reproduce the experiment, start with a scratch copy of `2d486de9`.
Check the stub's manifest against the root file dependency and lock link.
For each missing registry entry, derive the name after the last
`node_modules/` and use the exact locked version. Fetch its version manifest
and tarball only from `https://registry.npmjs.org` without credentials or
redirects. Require matching name and version and compare the downloaded
archive's SHA-512 with `dist.integrity`, including off-platform archives.
Add only the verified `dist.tarball` and `dist.integrity` as `resolved` and
`integrity`. Remove those additions in memory and require deep equality
with the original lock. Run `npm ci --ignore-scripts --no-audit --no-fund`
in scratch before replacing the lock. Reject any mismatch or failed install.
Run the lockfile checks above and require the hosted Linux gate before merge.

To test the old fallback, serve a fixture package on loopback. Use a v3
lock with only the package version and a fresh cache for each install.
Run `npm ci` on npm 10 with scripts, audit and funding disabled. Keep the archive
fixed and change only its registry manifest digest. Expect success with
the matching digest and `EINTEGRITY` with a wrong SHA-512.

All 78 registry archives matched. The scratch install passed with no
graph changes. The sole remaining gap is the tracked `jks-js` directory.
npm linked it to `node_modules/jks-js`. There is no archive to hash.
Review changes to the stub in Git.

Both fixture cases behaved as expected with npm 10.9.11.
[Arborist falls back to the exact name and version](https://github.com/npm/cli/blob/v10.9.11/workspaces/arborist/lib/arborist/reify.js#L717-L764)
when the URL is absent. [Pacote reads the registry digest](https://github.com/npm/pacote/blob/v19.0.3/lib/registry.js)
and verifies the fetched archive. That check depends on the manifest
served at install time. The new lock pins the expected bytes in Git.
Neither check covers later changes to extracted files.

List the gaps at the baseline or substitute `HEAD` to check the result.

```sh
git show 2d486de9:package-lock.json | jq -r '
  .packages | to_entries[] |
  select(.key != "" and (.value.link | not) and (.value.integrity | not)) |
  [.key, .value.version, (.value.os // [] | join(",")),
   (.value.cpu // [] | join(",")), (.value.optional // false)] | @tsv'
```

## Parallel Linux verification

The two required jobs share Vitest. Both must pass on the PR head.
`Linux hook fixtures` runs all hook fixtures, builds the CLI and runs the
uncached tests with paths sorting before `src/i`. `Linux verification`
runs the rest of the gate, including both cacheable suites. Local and
macOS gates keep the full plan.

The last 20 green PR runs had a median of 716 seconds for verification
and 1177 runner seconds in total. In [run 4814](https://github.com/fyodoriv/agentbrew/actions/runs/52208792098),
the transferred tests took about 150 seconds including setup and imports.
The extra build took about 3 seconds. A separate result job waited 581
seconds for a runner in [run 4832](https://github.com/fyodoriv/agentbrew/actions/runs/52211568441).

`scripts/verify-test-part.mjs` uses Vitest discovery with the normal
exclusions. It compares the combined groups with the full list, rejects
duplicates and checks each runner's selection. A new path joins one
group automatically.

On GitHub-hosted Linux, each remainder job first runs files that build
the checkout, use the npm cache, listen on a port or measure elapsed
time in a serial batch.
Add such files to the serial set in `scripts/verify-test-part.mjs`.
The rest run in isolated forked processes with at most two workers.
Vitest checks each batch against its file list. The runtime and skill
suites still run separately. Local and macOS runs stay serial.

The hosted Linux hook job gives each fixture its own home, temporary
directory and decision log. All fixture modes read from `/dev/null` so a
fixture cannot consume the runner’s file list. Add fixtures with real deadlines to
`runs_alone` in `scripts/run-hook-fixtures.sh`. They run alone, as do
the goal judge and watcher. Two workers share the remaining files.
A missing success record fails the job. Native parity, dispatcher
and host-environment runs keep the serial runner.

Use `gh run view <id> --json jobs` for 20 green PR runs after merge.
Measure from the first job start to the last job end. Sum job durations
separately. Rebalance if median elapsed time exceeds 620 seconds or
median runner seconds increase by more than 5%. Require zero missing
or duplicate files.

## Step cache (like nx)

`scripts/verify.sh` records steps that pass, keyed on their inputs. Reuse in
GitHub Actions is limited to the same runner image name, image version and
architecture. If the runner does not report all three, the hosted cache
restore and save are skipped.

The Mac nightly saves the step cache even after a gate failure or step
timeout. Each job writes a separate snapshot for the run attempt.
`scripts/verify.sh` removes an old pass before a forced rerun starts.
Only a successful command can write its pass back. If a later command
stops, the earlier passes remain available. The timeout probe neither
restores nor saves a snapshot.

The fixture job restores the latest matching image snapshot and forces
a fresh build and hook suite. Check `hook-fixtures-macos-latest-attempt-<number>`
for the fixture result. Verification prefers this attempt's snapshot, then
the latest from the same run and image when only failed jobs rerun.
After a fixture pass it runs the default plan, so a missing
snapshot or changed fixture inputs make the fixtures run again. Check
`gate-log-macos-latest-attempt-<number>` for the matching `hook-fixtures`
row and the final `install-e2e` result.

The source-only artifact and task-stability lints can reuse a pass across an
unrelated docs change. The artifact lint checks for a root artifact before
using a cached pass. The task lint checks the queue and allowlist and declines
cache reuse for untracked ignored inputs or unresolved file types.

The Linux gate can reuse passing results for the runtime and skill-tool
test shards in `scripts/verify-test-shards.sh`. Their keys include
the reviewed inputs, test configuration and setup, lockfile, tool versions
and runner image. The workflow enables reuse after a fresh `npm ci`. Local
and macOS gates run these shards fresh. Across both jobs, the `test-all` steps run the remaining
tests every time, including new tests and tests with unresolved inputs such as
repository history, built artifacts or live services. When a scoped suite adds
an input, add its path to the shard and extend its invalidation test. Move the
suite back to `test-all` if its inputs cannot be bounded.

PR jobs restore the shared snapshot from `main`. Only successful `main` jobs
save it. The save key uses the runner image and a digest of the pass marker
names. A run that restores the same marker set skips the save.
Cache readers refresh existing markers only. If a forced rerun removes a
marker during a read, the next run needs a fresh pass.

Hosted CI allows 40 minutes for the verification step and 45 minutes for the
verification job. The Linux hook job has a 20-minute limit and uploads its test trace as `gate-log-ubuntu-latest-hooks-attempt-N`. Open the run's `gate-log-<runner>-attempt-<number>` artifact to see UTC
timestamps and outcomes for each gate step. If a step was interrupted, its
end row gives the time the runner recorded the interruption. A runner that
stops or uses the full job budget may be unable to upload the trace.

To check macOS timeout reporting, run
`gh workflow run macos-nightly.yml --ref <branch> -f gate_timeout_probe=true`.
In `verify timeout probe (macos-latest)`, check that the gate hits its
one-minute limit and `Upload the gate trace` succeeds. Download the
`gate-log-macos-latest-attempt-<number>` artifact for that job attempt.
The TSV must have a UTC `start` row and a later `end` row marked `interrupted`
for `probe-sleep`. The probe runs alone. Each normal Mac gate step has
40 minutes within its own 45-minute job budget.

To count macOS verification runs that exceeded 40 minutes without a matching
attempt trace, run `SINCE=<merge date> bash scripts/count-macos-gate-overruns.sh`.
It checks the latest 50 macOS nightly runs in that period. To check a historical
window across the nightly and legacy CI workflows, set `CREATED` instead. For
the original incident, use `CREATED=2026-11-25T00:00:00Z..2026-11-25T17:30:00Z`.

The last gate line reports `verify: passed; N of M steps from cache`. To run
every step, delete the entries with `gh cache delete --all`.

## The hosted full gate is the merge check

A pull request merges when both full-gate jobs in `ci.yml` pass on its head:
`Linux verification` and `Linux hook fixtures`. The other hosted PR checks
must pass too: `Lint and typecheck`, `No private identity / content leaks`,
and `PR and changed tasks have a prediction`.

- Watch a PR's run: `gh run list --repo fyodoriv/agentbrew --workflow CI --branch <branch>`,
  then the fail-fast watcher on its run ID.
- A draft pull request runs neither job (#2531). Each job takes another name
  on a draft, so both required names stay missing. A plain skip would not do:
  GitHub counts a skipped required check as passed. `gh pr ready` starts both.
- There is no summary job: a job that only combines two results still waits
  for a runner, and it waited 15 to 39 minutes per run (#2097).
- Branch protection for `main` (applied by the owner): require
  `Linux verification` and `Linux hook fixtures` with the checks above.

### Optional: the local gate

The local gate runs the same full gate on the owner's Mac and posts a
`local-gate` commit status. It is a second opinion, not the merge check.
It stays as an optional owner tool (#2098): a PR never needs it to merge, so
do not queue it on the shared Mac to gate a PR.
Quota-sprint workers follow the same rule: their launch brief gates a PR on
the merge check the repo rules declare, so they wait for the hosted checks
here (#2129).
Run it from any checkout of this repo, after the PR head is pushed:

```sh
bash scripts/local-gate.sh <pr-number>
```

- It reads the PR over the REST API and refuses a closed PR or a PR from a
  fork. Fork code never runs on the owner's Mac.
- It fetches the PR head, checks it is the head the API reported, and merges
  `main` into it in a scratch worktree. Nothing is pushed.
- It posts `pending`, installs dependencies, and runs `npm run verify`
  through `heavy-run --no-pause`, the Mac-wide queue. Do not wrap the script
  in `heavy-run`: it queues the gate itself.
- It posts `success` or `failure` on the tested head SHA. The description
  holds the gate summary or the failed step. A stopped or paused run posts
  `error`. For a pause, the description says the run is inconclusive.
- When the head moved during the run, the result stays on the tested SHA and
  the script exits 3. Run it again for the new head.
- It always removes the scratch worktree and prints the path of the kept log.
  It never prints the environment or a token.
- Run folders live under `~/.cache/agentbrew/local-gate.noindex/` (or
  `$XDG_CACHE_HOME`), not under `$TMPDIR`. macOS deletes files older than
  3 days under `$TMPDIR` every day at 03:35, and the cloned `node_modules`
  keep their old dates, so a gate running at that time lost its dependency
  files (#2105). Each run removes run folders older than 14 days that hold
  no pid file.
- A stopped run removes its worktree before it posts `error`, and ignores a
  second stop signal while it cleans up. A run killed with SIGKILL cannot
  clean up: the next run removes worktrees whose run is gone (each run folder
  holds the pid of its run) (#2094).
- Exit codes: 0 passed, 1 failed, 2 refused or usage error, 3 head moved,
  4 inconclusive after a pause.
  `NO_CACHE=1` runs every gate step.

Who may run it: the owner, and agent sessions on the owner's Mac that use the
owner's `gh` login when the owner asks for a second opinion.
Posting a commit status needs write access to the repository, so nobody else
can set it. Never run it on a hosted runner.

If the hosted gate fails where the local gate passed, find the environment
difference before you trust the local status again.

### Focus a watcher fixture

For a local run, use `CI_WATCH_CASE=green bash hooks/lib/ci-watch-fail-fast.test.sh`.
Use the name after `selected` or a quoted shell pattern such as `'prbatch*'`.
Each match runs the whole fixture, including its follow-up checks.
An unmatched pattern fails. Leave the variable unset to run every fixture.
Hosted CI rejects the variable even when it is empty.

### Ad hoc test runs (hook `block-local-tests`)

Outside the hosted and local gates, run lint, typecheck and build on your machine.

- The opt-in PreToolUse:Bash hook `block-local-tests` (`hooks/checks/block-local-tests.sh`) blocks a test run inside an agentbrew checkout. It recognizes `pytest`, `jest`, `bats`, `cargo test`, `cargo nextest`, `go test`, `vitest`, `npm t`, `npm test`, `npm run test*`, `npm run verify*`, `npm run check:oss`, `npm run checkup`, `node --test`, `tsx --test`, `bun test`, `yarn vitest`, `playwright test`, `scripts/verify*.sh`, `scripts/checkup.sh`, `scripts/run-hook-fixtures.sh`. It also catches them behind `xargs`, `find -exec`, `npx`, `npm exec`, `pnpm dlx`, `env -u NAME`, `command`, `bash -c` and `eval`.
- It allows lint, typecheck, build, `shellcheck`, one hook's own `.test.sh`, a lookup such as `command -v vitest`, `bash scripts/local-gate.sh <pr>`, and every command outside an agentbrew checkout.
- Turn it on: add `block-local-tests` under `enabled:` in your hooks overlay, then `agentbrew sync`.
- Opt out: `export AGENTBREW_ALLOW_LOCAL_TESTS=1` before the agent starts. Setting it inside an agent command does nothing: the hook reads its own environment.
- It is a guardrail, not a security boundary. A command name built at run time (`$(which vitest)`) passes. `npm run verify:build-pipeline` (a build check) is allowed. The session folder counts, unless the command starts with its one `cd` into an existing folder, as in `cd ~/other-repo && npm test`. A folder flag counts on the test command itself, so `git -C <checkout> log; npm test` from another repo passes.

The clean health-check fixture in `src/integration.test.ts` deploys its own
commands and hooks. You can filter it by its test name to check it in isolation.

## Check a squash merge

Run this after each Agentbrew squash merge, from a checkout that contains the
merged commit and its parent. Fetch the default branch first if needed.

```sh
node scripts/verify-squash-merge-completeness.mjs --pr <number>
```

The check reads the merged pull request's file list from GitHub and compares
it with the exact commit's paths in Git. It checks both sides of a rename.
Exit 0 confirms file coverage.
Exit 1 lists the missing paths. Check whether each change was already in the
parent before preparing a repair. Exit 2 means the check lacks complete
evidence. Resolve that gap before reporting verification or cleanup. The
check is read-only.

## Cache measurements

Measured 2026-11-16 from `gh run view --log` and the jobs API on `ci.yml` runs: 10 warm `main` runs (2026-11-15 to 11-16) and the cold runs of 2026-11-10 (the first `main` run and the `ci/hosted-gate-on` PR runs, before any entry existed). Each cell is the median seconds the cache touches: restore + save + the work it saves.

| Cache | What the time covers | Ubuntu cold | Ubuntu warm | macOS cold | macOS warm | Verdict |
|---|---|---|---|---|---|---|
| npm (`setup-node` `cache: npm`) | setup-node + `npm ci` | 26 (n=1) | 28 (n=16) | 26 (n=4) | 41 (n=13) | **Removed**: no gain; restoring ~0.5 GB costs more than `npm ci` downloads |
| Playwright browsers | cache step + its save + `playwright-install` | 8.9 (n=3) | 4.7 (n=14) | 11.7 (n=4) | 7.3 (n=13) | **Removed** (#2774): no test starts a browser |
| Gate step cache | `hook-fixtures` step (+ ~2 s restore/save) | 37 (n=3) | ~2 (n=16) | 71 (n=4) | ~2 (n=13) | Kept: saves 35-69 s per job |

Re-measure after a lockfile or workflow change; drop a cache whose warm median is not below its cold median.

## Cost and limits

- **Cost: zero.** Standard GitHub-hosted runners are free and unlimited for public repositories ([GitHub docs](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)). Never switch a job to a larger runner: those are billed.
- **Limits on the free plan** ([GitHub docs](https://docs.github.com/en/actions/reference/limits)): 20 jobs at a time, of which 5 on macOS; 6 hours per job; 10 GB of cache per repository, and an entry unused for 7 days is removed.
- A new push cancels the previous push run for that pull request. Pre-registration always checks the description, even on title edits. A skipped required job would count as a pass. On edits that leave the base unchanged, the task step runs only if the checkout contains `TASKS.md`. A base change checks both. GitHub can still show separate events for a push and a description edit. Pre-registration groups runs by PR and event action so a description edit cannot cancel a push check on the same commit. `src/docs/ci-workflows.test.ts` checks that every pull request workflow has a `concurrency` group keyed on the PR with `cancel-in-progress`.
- A push and a description edit can each start a pre-registration run for one commit. Both stay (#3047). The last ten pull requests on 28 December 2026 (#3033 to #3046) had 32 runs on 20 commits. Each of the 10 commits with more than one run had a description edit after its push, so the extra runs were not plain repeats. A finished job mostly took 5 to 12 seconds. Some edits came within 2 seconds of the push, and the data does not show which text the push run read. Skipping a run would need a change to the check, and one shared group would bring back cancelled checks (#2836).

## Safety rules

`src/docs/ci-workflows.test.ts` enforces these. Change the test in the same PR as a workflow.

- No workflow reads a secret, with one exception: the release workflow gives `HOMEBREW_TAP_TOKEN` to its Homebrew tap steps only. A pull request from a fork gets a read-only token.
- Every workflow sets `permissions`. Only the release workflow may write to the repository, and only `macos-rerun.yml` may write at all: it holds `actions: write` for the rerun call, with `checks: read` for the annotation lookup and `contents: read` for the checkout, pinned in `src/docs/ci-workflows.test.ts`.
- Every action is GitHub-owned and pinned to a full commit SHA.
- No `pull_request_target` or `issue_comment` trigger. Only `release-on-need.yml` and `macos-rerun.yml` start on `workflow_run`: the release releases `main`'s head and never a pull request's run, and the rerun watcher only reruns a completed run's cancelled macOS job — it never checks out or runs the watched run's code.
- No job on a `pull_request`, `push` or `merge_group` trigger uses a macOS runner, a runner expression, or a reusable workflow.
- No step prints the environment. The gate job sets `DO_NOT_TRACK=1`, so it sends no usage data.
- The private-pattern file is never uploaded. The local gates stay the authority for leaks ([`SECURITY.md`](../SECURITY.md)).

## Flake detection thresholds

A flaky gate trains people to ignore it. Detect flakes from run history, not
by feel.

- Read up to 100 completed CI runs. Compare repeated attempts of the same run,
  using the same named job and source SHA. In each job's history, compare
  consecutive observations where both results are failures or successes.
  Cancelled or ambiguous observations break the pair.
- Report a job when its flake rate is at least 10% over at least 5 same-SHA
  pairs. 10% is the empirical mark where a team learns to ignore a gate
  (Memon et al., 2017; Forsgren, Humble, Kim, *Accelerate*, 2018). Under 5
  pairs, a high rate is noise.
- Keep both numbers as named constants so a test can pin them.
- Run **CI flake report** from GitHub Actions or use
  `node scripts/gh-actions-flake-tracker.mjs --repo OWNER/REPO`. The report
  shows the sample size and each job's denominator. `eligible: false` means
  the sample is too small. Missing attempt history gives an unavailable
  result. The manual workflow reads Actions metadata outside the merge gate.
- For each hit, write a task block with the fix hypothesis. If the root cause
  takes more than a day, downgrade the job to non-blocking and file a
  follow-up.

Tests that drive a child process on a busy runner:

- Use a watchdog only to catch a hung child. Set it well above the child's
  startup time (15 s, as in `scripts/eval-chat-message-rule-821.test.mjs`).
- Prove a bounded wait with the child's own exit reason, not wall-clock time.
- Wait until a signal file holds its expected text, not only until it exists.
  The writer creates the file before it writes the text.
- Share readiness and release events between concurrent fixtures. Check a
  deadline with a controlled clock and transport. For generated gates, keep
  the stage under test real and stub unrelated package scripts.

The hook startup tests give the real PreToolUse verdict cases a 15-second
watchdog and use a separate one-second deadline to test timeout reporting.
If a fixture exceeds its deadline, the error lists the command and its
arguments.

For the goal state hash cache fixture, run
`/bin/bash hooks/checks/goal-judges-before-stop.test.sh cache`.
The fixture sets the reader's clock from the file's modification and change
times. It checks cache exclusion at an age of one second and inclusion at
three seconds, on either side of the two-second window.

## Run the local gate without pauses

Select the Node version in [`.node-version`](../.node-version) with npm 10, then
run `bash scripts/local-gate.sh --checkout` from the repo root. It queues the
full gate through `heavy-run --no-pause` and exits 4 if the scheduler pauses it.
This mode checks the current checkout and posts no commit status.
The gate prints the Node and npm
versions before its first step and stops if either version is wrong.
`npm run verify` clears `BASH_ENV` and `ENV` before starting the gate shell.

If shell startup also changes the versions used by `heavy-run` itself, select
the pinned Node version and clear the startup variables before launching the queue.

```sh
env -u BASH_ENV -u ENV bash scripts/local-gate.sh --checkout
```

- A plain `heavy-run` run can be paused under memory pressure. heavy-run
  stops the whole process tree (SIGSTOP) and lets it go on later (SIGCONT).
- Test time-outs use wall-clock time. They keep counting while the run is
  stopped. So a test fails after the pause with no code fault: `Test timed
  out in 30000ms`, or `spawnSync git ETIMEDOUT`.
- `--no-pause` keeps the run in a normal shared slot that memory pressure
  never pauses. A real-time app (a game) still pauses it.
- The `heavy-run: paused` line in the log marks an inconclusive run.
  The wrapper keeps the gate output for diagnosis. Retry after the
  real-time app releases the queue.
- The `verify-before-completion` hook counts `bash scripts/local-gate.sh --checkout`
  and `heavy-run --no-pause <gate>` as local gates.

Seen on 2026-12-12 (#1797): a paused full gate failed three cases in
`src/plugins/claude-native.test.ts` and one in
`src/sync/pull-source-caches.test.ts`. The same files passed 43 of 43 with
`--no-pause`.

## Test timeout check

The gate runs `node scripts/check-vitest-timeouts.mjs` against the
`origin/main` merge base. Pass a different base ref for another branch.
`npm run verify:changed` runs it against its own base ref when the diff
touches `src/**/*.test.ts`, so the inner loop catches a new inline timeout
before the hosted gate does.
Use a named constant for a new numeric timeout in a Vitest `it` or `test`
call. The check compares deadline values within changed Git hunks and their
enclosing suites. It also catches a test that becomes a Vitest case after
an import change. It keeps established deadlines, Git-detected file renames,
and global defaults.
Its scope is ordinary source test cases. Shell, subprocess, polling, fixture
and separately scheduled tests retain their own timeout controls.

**Hypothesis.** A syntax-based check can flag new inline deadlines in Vitest
test calls while preserving existing deadlines and unrelated fixture values.

**Measurement.** Run the timeout lint fixtures and compare change-base results
for positional, options-object, and parameterized test cases. Use the
repository gate after checking a named constant and an unchanged legacy deadline.

**Success.** Flag all three inline-deadline forms and zero normal controls.
Preserve both global 30-second defaults. A title-only edit must keep an
existing deadline. A same-titled test in a different suite cannot inherit
that deadline. A .prep.test.ts filename alone does not exempt a test. Fail
when the change base or source cannot be read.

**Pivot.** Any false block on an unrelated edit or an eligible existing
deadline rejects the gate design.

**Anchor.** [Vitest test API](https://vitest.dev/api/test) and the existing
flake tracker task's one seeded literal control.

## Measure pre-push time

Run this from committed Agentbrew source with Lefthook installed:

```bash
heavy-run --exclusive node scripts/check-pre-push-budget.mjs
```

The check sets up disposable repositories for Agentbrew and a new project.
Both fixtures come from the same commit. Agentbrew's leak test uses a
synthetic pattern in the fixture. The timing check feeds each hook a real
five-file Git diff with no manifest changes. It measures each hook five times after setup and fails if a sample exceeds
10 seconds, the hook fails, or the expected check does not run. The fixture
uses local Git refs.

## Merge rule

Merge only when every hosted check on the pull request is green. Never merge on a pending or red check. Wait on the `CI` run for your head commit by its ID:
`gh run list --repo fyodoriv/agentbrew --workflow CI --commit "$(git rev-parse HEAD)"`, then
`bash hooks/lib/ci-watch-fail-fast.sh <run-id> --repo fyodoriv/agentbrew` in the background,
with a Bash tool timeout of at least 2700000 ms (deployed as `~/.claude/codeassist/hooks-scripts/lib/ci-watch-fail-fast.sh`). `--commit` needs the full
SHA. Without `--repo`, the watcher uses `GH_REPO`, then a recognized Git
origin. For an SSH alias it reads the hostname from `ssh -G` and passes the
host, owner and repository to `gh repo view`. If resolution fails, pass
`--repo` explicitly.
Long job logs still get a bounded excerpt of distinct failure lines. A TLS or network error (for example the x509 error
`gh` gets in the agent sandbox) makes it exit 3 at once with the cause; run it outside the sandbox. If the list is empty, the run does not exist yet: wait and list again. Do not start
`gh pr checks <n> --watch` right after a push: it can exit green while only the fast
`OSS Readiness` check is listed and `CI` has not started. Before you merge, confirm with
one `gh pr checks <n>` that no check is pending.

Watchers of one user share their reads of GitHub (#2825). The folder is
`ci-watch-shared` in `CI_WATCH_CACHE_DIR`, by default in
`~/.cache/agentbrew/ci-watch`. Only the user can open it. It holds job names,
states, IDs and links: no token and no log text. The watcher deletes only its
own day-old files there. A watcher takes a saved answer that is younger than
its pause and new to it. Otherwise it reads GitHub, under a lock. The next
watcher takes over a lock whose reader died or is older than one pause. A new
watch reads a finished run again. After an event, an answer whose read started
since the event is enough. All watched runs of one repository are read with one
GraphQL query. A run that GitHub cannot read leaves that query. A run with more
than 100 jobs is read alone with `gh run view`. On GitHub.com, up to 25 live PRs
in the same repository also share a query for their heads and checks
([#2828](https://github.com/fyodoriv/agentbrew/issues/2828)). Saved results belong
to the head returned with the checks. A watch stops when it detects that the
PR moved to a new head. Only a complete `#pr-changed <head>` response signals
that move. A check with that name still counts toward the result.
A head with more than one page leaves later batches.
Single PR watches, paginated checks, and ambiguous rows use `gh pr checks`.
Before a watch reports green, the confirming read must start after the full
pause. The batch follows
[GitHub CLI's check grouping and states](https://github.com/cli/cli/blob/v2.108.0/pkg/cmd/pr/checks/aggregate.go),
including commit statuses. A failed check still ends the watch as soon as it
is read.

At a used-up hourly limit the watcher takes the reset time from the
`X-Ratelimit-Reset` header of a refused call, not from `gh api rate_limit`.

A red job can show after up to two pauses (up to about 4 minutes at the
120-second pause): a watcher can take an answer that is almost one pause old,
and then it sleeps one more pause.

A PR has no check runs for a short time after `gh pr create`. In PR mode the
watcher counts `no checks reported` as pending for 600 seconds
(`--no-checks-grace S` changes this). After that it counts it as a `gh` error
and exits 3 after three in a row. `--timeout` still ends the wait.
The watcher confirms green with two matching all-pass lists. A replacement
job needs a fresh confirmation even if the count stays the same. If a read
shows zero or one check, the watcher also waits for 60 seconds without a new
check (`--checks-settle S` changes this). A failure still stops the default
watch immediately. A PR that starts with multiple checks keeps the normal
confirmation pause. GitHub can still register a check after confirmation.
Use the required checks on the current head for merge decisions.

Many watchers share one GitHub limit, so a watcher reads less while nothing
changes. The pause starts at `--interval` (20 seconds) and doubles up to 120
seconds while the answer stays the same. A changed answer sets it back. A
larger `--interval` stays as it is, and the last pause ends at `--timeout`.
When the hourly limit is used up, the watcher waits for the reset (see above).
This wait is not a `gh` error.

In PR mode on github.com the watcher also runs `gh event listen` (gh 2.108.0 or
newer). While checks are pending, a finished check suite starts the next read
at once. No event shortens the pause between the two all-pass reads. While
checks are pending and the answer stays the same, it reads every 5 minutes.
Near the deadline it can shorten a pending wait to leave time for a second
green read if an event was lost. This can add one poll. A red job in a
suite that still runs can show up to 5 minutes late. Without the command,
for a run ID, on another host, or when the listener ends, the watcher only polls. The listener ends with the watcher.
After `kill -9` of the watcher it lives on until its own time-out, `--timeout`
plus 60 seconds.

An account holds a limited number of event subscriptions (#2827). When the
watcher ends, it deletes its subscription, unless another live watcher of this
user on this machine listens to the same PR. A listener elsewhere on the same
PR and event can lose its events, and then only polls. After `kill -9` the
subscription stays until GitHub removes it, after 24 hours. After
`Subscription limit exceeded`, the watchers of this user ask for no new
subscription for an hour and only poll.

If the command ends with `--repo`, `--interval`, `--timeout`,
`--no-checks-grace` or
`--checks-settle` without a
value, the watcher names the flag on stderr and exits 2 before calling GitHub.

When you watch a run ID, the watcher waits for GitHub to mark the run
`completed` before it reports success. If the run ends without jobs, the
watcher prints the run conclusion and exits 1 for a failure such as
`startup_failure`. An explicit `success` exits 0 without a job verification
receipt. Without a conclusion or jobs, the watcher keeps waiting.

It reads `gh` stderr
(hints and warnings) apart from the job list and the start line, in run and PR mode, so a hint
never counts as a passed job. It still reads that stderr for TLS and network errors.
It still reports the first failed job immediately. If the run stays pending
until the timeout, the watcher exits with code 124.

If GitHub rate limits a run or PR read (HTTP 403 with a rate-limit message
or HTTP 429), the watcher retries after 60 seconds, then doubles the wait
up to 5 minutes. A numeric `Retry-After` in the `gh` error sets the minimum
wait, even above that cap. A successful read resets the delay. These waits
count toward `--timeout`. Other read errors still stop the watch after
three consecutive failures.

When the base keeps moving, run
`python3 scripts/pr_readiness.py <number> --repo fyodoriv/agentbrew`.
It merges the latest base into a behind PR and polls its checks again.
`FAIL` stops the wait. `READY <sha>` identifies the head whose reported
checks passed or were skipped. Confirm the expected CI run and apply the
merge guard with `--match-head-commit <sha>`. The helper exits after
30 minutes by default. Use `--timeout <seconds>` for a shorter wait.

## When a hosted check fails

The volatile inventory checker accepts numeric durations. It still flags
separate counts on the same line.

Act on the first failure, not the end of the run. `gh run watch` returns only when the last
job ends: on 17 failed runs that hid the first failure for a median 84 s and a p90 582 s
(`bash scripts/ci-first-failure-lag.sh`). It also reads GitHub every 3 seconds, so one watch
uses about 2,400 of the 5,000 requests that all agents share each hour. The hook
`background-suite-fail-fast` is opt-in. When enabled, it blocks that wait in Claude Code and
Codex and names the watcher.

1. The watcher exits 1 on the first failed job and prints its failed log lines. It never
   cancels the run, so the other jobs keep going.
2. Reproduce that failure locally with the failing step's command, and fix the cause.
3. Before you push, run the same watcher command with `--rest`, in the background. It waits
   for the other jobs and lists every failure. Fold them into the same fix, then push once.
   Give the background run a time limit at least as long as the watcher's own limit
   (`--timeout`, default 2700 s). The hook blocks a background watcher whose limit
   (a `timeout N` wrapper, `--timeout`, or else the 2700 s default) is longer than the
   tool's background limit (default 1800 s). It finds the watcher on any line of the
   command, after `env` or `VAR=value` words, and inside `(...)`.
   Put the wrapper or flag on the watcher command. Timeouts on other lines
   do not apply, except on lines joined with a backslash.
4. Never push an empty commit to start the run again.

A job that GitHub cancelled before any step ran is often not a code failure. On busy
macOS days no hosted runner takes the job, and only the check-run annotation says so.
When a failed job is `cancelled` with 0 steps, the watcher reads its annotations. If one
says the job was not acquired by a runner, it prints
`RUNNER CAPACITY: not a code failure; rerun with gh run rerun <run-id> --failed` in place
of `FAILED`. Rerun the job; do not change code. A cancel with no annotation (a newer push
or a manual cancel) stays `FAILED`. If the annotations cannot be read, it prints
`RUNNER CAPACITY (likely)`. The exit code stays 1 until the rerun passes. On the two
workflows it watches this rerun now happens once by itself: `macos-rerun.yml`
reruns a macOS job cancelled with 0 steps whose check-run annotation says no runner
acquired it, on a run at attempt 1, and never reruns a run already at attempt 2 or
later or a job with a failed step (#1576). A cancel with a different or missing
annotation (a newer push, a manual cancel) is left alone.

## Build, e2e and release checks

`npm run lint` and `npm run verify` also fail on repo-root `=...` files, which usually come from unquoted shell package constraints. Quote Python specs in docs or setup commands, for example `pip install 'package>=1.2.3'`.

`npm run build` fails before `tsup` when `node_modules` has drifted from `package-lock.json`, with the remediation `deps out of sync — run npm ci`. After `tsup`, the postbuild guard runs `node dist/cli.js --version` so CI catches missing or unrunnable CLI output instead of leaving `bin/agentbrew` to fall back to source execution later.

Apple Silicon source builds use installed Cargo, including ordinary Rustup
and Homebrew locations outside PATH. Without Cargo, or when Cargo cannot
compile or link the helper, they use the source-bound checked-in native pair
through the same staged atomic publisher. A linker failure warns that an
unreadable SDK may be the cause and names `SDKROOT` as the override. They never
reuse an unverified Cargo target or silently omit native checkup records.
[Installation behavior](../INSTALL.md) explains refusal and recovery, including
the build, privacy and reproducibility controls. Native source or bootstrap
changes require regenerating that pair with the registered offline builder.

The native Cargo cache tests (`src/source-build-capability.test.ts`) run Cargo
under a scratch `HOME`, which hides the host Rustup home. A Rustup `cargo`
proxy would then sync the stable channel over the network. The tests pin
`RUSTUP_HOME` and `RUSTUP_TOOLCHAIN` to the toolchain the host already has, and
point `RUSTUP_DIST_SERVER` and `RUSTUP_UPDATE_ROOT` at a loopback endpoint that
refuses every request and counts them
(`src/test-utils/rustup-outage.ts`). Each case asserts zero requests. In
`macos-nightly.yml` the step "Provision the Rust toolchain" installs stable
before the gate. A host with no such toolchain makes the cases fail against the
refusing endpoint instead of downloading one.

Real e2e scenarios (opt-in; fixture-backed):

```bash
npm run test:real-e2e                  # all scenarios
npm run test:real-e2e:selected -- real-e2e/scenarios/us04-share-rules.test.ts
npm run test:real-e2e:selected -- instructions rules agents hooks mcp
```

Before an npm/public release, run
[`scripts/validate-public-release.sh`](../scripts/validate-public-release.sh). It checks
that package metadata points at `github.com/fyodoriv/agentbrew` and that the
publish surface passes the strict no-internal-refs scrub:

```bash
scripts/validate-public-release.sh
```

The scrub fails on any `github.<name>.<tld>` host and any ticket-shaped key
(`ABC-123`). It allows three look-alikes: the `github.example.com` placeholder,
`UTF-8` (and `UTF-16`/`UTF-32`), and `SHA-256` (and the other SHA sizes). A
real host or key on the same line still fails.

## Turn it off or on

This is a repo setting; the owner decides.

- Off: `gh api -X PUT repos/fyodoriv/agentbrew/actions/permissions -F enabled=false`. `npm run verify` on your machine is then the only gate again.
- On: `gh api -X PUT repos/fyodoriv/agentbrew/actions/permissions -F enabled=true -f allowed_actions=selected -F sha_pinning_required=true`, then `gh api -X PUT repos/fyodoriv/agentbrew/actions/permissions/selected-actions -F github_owned_allowed=true -F verified_allowed=false`.
