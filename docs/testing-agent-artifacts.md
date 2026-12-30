# Testing agent artifacts

Agent artifacts are prompt-like files that get synced into one or more agents:
skills, commands, hooks, instructions, rules, and MCP references. They need two
different test layers.

## Deterministic tests

Use Vitest or shell fixtures when the invariant is structural or pure:

- YAML/frontmatter parses.
- A command syncs to each supported agent path.
- A hook fixture accepts and rejects exact payloads.
- A helper returns deterministic diagnostics for known input text.

These tests should run inside `npm run verify`.

A Vitest `-t` filter matches name substrings. When a measurement selects
controls by name, check the reported test list: a narrower name can match while
the controls named by a shorter filter are missing.

A test that runs a skill's scripts for real (scaffolds, Copier) gets slow fast.
`src/skills/new-project-contract.test.ts` shows the fixes:

- Build each fixture once in `beforeAll`, in parallel, and make it read-only.
  A test that changes files copies it first.
- `uvx` sees the scratch `HOME`, so its cache (and a uv-managed Python) starts
  empty on every run. Point `UV_CACHE_DIR` and `UV_PYTHON_INSTALL_DIR` into
  `node_modules/.cache/uv`.
- Vitest starts the next sync test without a turn of the event loop. A child
  process started in the background keeps running, but its promise settles only
  when the test file yields; an `afterEach` that waits two `setImmediate` turns
  does that.

## Promptfoo behavioral evals

Use `npm run eval:agent-artifacts` when the artifact is prompt-like and the
important behavior is policy preservation rather than syntax:

- global instructions keep publication and destructive-operation guardrails;
- high-risk commands preserve the command shape and verification cues;
- unsafe fixtures prove the eval fails when guardrail text is removed.

The pilot suite is deterministic. It uses a local Promptfoo provider and does
not call a live LLM, require secrets, write cache files, or share results.

Run all deterministic artifact evals:

```bash
npm run eval:agent-artifacts
```

Run one artifact:

```bash
npm run eval:agent-artifacts -- --filter-metadata artifact=templates/AGENTS.md
```

Run a group:

```bash
npm run eval:agent-artifacts -- --filter-pattern Jenkins
```

## Skill evals with and without the skill

`npm run eval:skills` asks whether a skill helps. It runs each case of the
skill's `evals/evals.json` twice: with `SKILL.md` in the system prompt, and
without it. It prints the share of cases passed in each arm and the gain in
points.

```bash
heavy-run npm run eval:skills -- --skill report-upstream --skill pre-register --skill readme
npm run eval:skills -- --skill-dir ../other-repo/skills/my-skill --list
```

`heavy-run` is optional: it queues the run on a busy machine.

- **The score.** A try passes only when every expectation passes. The tries of
  a case are averaged first, then the cases. The gain is the difference of the
  two arms in points.
- **95% interval.** A bootstrap that resamples cases, not tries, because the
  tries of one case are not independent. It needs 2 cases. The seed is fixed.
- **pass^3.** The chance that 3 tries of a case all pass, as in
  [tau-bench](https://arxiv.org/abs/2406.12045). It needs `--repeat 3` or more.
  A case with under 3 whole tries is not covered; the printed line and
  `pass3Cases` say how many cases are.
- **Second line.** The share of expectations met is always shown. A case with
  many checks can fail in both arms and hide a real gain.
- **`unchecked`.** A new run has no labels from a person, so each printed
  score says `unchecked` and `summary` holds `grader_checked: false`. See
  [Check the grader against a person](#check-the-grader-against-a-person).
- **Few cases.** Under 60 cases, the output says that the cases cannot tell +10
  from +5, and that no keep-or-remove decision uses them.
- **Run record.** It is saved outside the repository, in
  `~/.cache/agentbrew/skill-eval/` unless `--out` names a file. `summary` holds `gain_points`, `interval` and `pass3`.
  `events` holds each verdict in the shape of the OpenTelemetry event
  [`gen_ai.evaluation.result`](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/registry/events/gen_ai.evaluation.result.md);
  `skill_eval.*` attributes say which skill, case, try and arm it is.
- **Reference files.** The model reads no files. When a case tests a rule that
  lives outside `SKILL.md`, name the files in the case, for example
  `"references": ["references/the-loop.md"]`. Only the run with the skill gets them.
- **Wrapped tools.** promptfoo runs the matrix and grades each expectation.
  The default grader is a local Ollama model, `qwen3:14b` (`--grader` changes it). Answers
  come from `claude -p` (`--model`, default `sonnet`), one call at a time.
- **Grader context.** An Ollama grader loads with 8,192 tokens, not the
  model's default, to hold less memory. Ollama refuses a longer judge prompt.
  It does not cut the prompt, and it does not drop its start while it answers.
  The run then prints no score and lists each such prompt. `graderContext` in
  the run record holds the size. For other graders the message omits the
  token limit because the runner does not set it.
- **Progress.** One line per graded answer goes to stderr: its count, case,
  side, checks met and checks not graded.
- **Not reused.** The skill-creator benchmark starts subagents inside an agent
  session, which load the person's own skills and rules.
  `eval:orca-trace` checks tool calls, not answers.
- **Isolation.** Each answer run uses `--safe-mode`, no tools, and an empty
  folder. It gets no personal `CLAUDE.md`, installed skill, plugin, hook, MCP
  server or memory. Before the cases, a live check plants a rule and a skill: a
  run with project settings must see them, and an isolated run must not. It also
  stops when the skill under test, or a plugin skill, is visible.
- **What the check does not prove.** It plants project files only. That the
  person's own rules, hooks and plugins are off rests on `--safe-mode`.
- **What the model still receives.** The system prompt of the CLI itself,
  including the skills it ships. Settings and hooks set by an administrator
  still apply. **The model also receives the signed-in account's email address**,
  even with `--safe-mode`, and can write it into an answer.
- **Saved data.** An answer that holds an email address outside `example.com`,
  `example.org` or `example.net` is refused and counted as an error.
  `git@host` and `noreply@domain` are allowed.
- **Refused cases.** The run stops before any model call when a prompt or an
  expectation holds `file://`, `package:`, a `{{ }}` or `{% %}` template, or
  such an email address. It also stops on a case id that is not an integer,
  and on a `--repeat` that is not a whole number of 1 or more.
- **No score.** The command exits 1 and prints no score when an answer is
  missing or failed, and lists which. It does the same when the grader could not
  judge more than 10 expectations, or when a judge
  prompt does not fit the grader context. A try with an unjudged expectation is left
  out of both arms. A verdict scores as met only with a score of at least 0.5.
- **Limits.** The skill text is injected, so this does not test whether the
  skill triggers. There are no tools and no linked files, so expectations about
  real actions judge what the answer says it would do. Cases that need input
  files are skipped and listed. Do not quote an `unchecked` score as a result.

### Grade the same answers again

Use this when scores move between runs. Regrade each run separately to
measure how often the grader changes its verdict on identical text.
Run at night. The local grader can hold about 9.7 GB.

```bash
heavy-run npm run eval:skills -- --regrade record.json
npm run eval:skills -- --compare record.json record.regrade-EXAMPLE.json
```

Use the new path printed by the first command. It creates a sibling record
with an unchecked score. It leaves the original and the owner's labels alone.
It skips the hosted model and its isolation check. It uses the recorded local
Ollama grader and context. If the context is missing, add
`--use-default-context` to accept today's default explicitly.

Keep the original cases available. For an external skill, add
`--skill-dir path/to/skill`. Missing answers, edited prompts or changed checks
stop the run before grading. Only recorded cases run.

Comparison needs no model. It matches the same answers by skill, case,
arm and repeat. Each line counts flips in both directions across both arms.
Point changes are the second run minus the first for the with-minus-without
gap in expectations met and the gain in cases passed. Ungraded checks do
not count as flips. When ungraded checks differ, the point changes can
compare different sets of tries. The output contains no answer text or grader reasons.

### Check the grader against a person

A score is a result only after the owner has compared the grader with their own
verdicts. Use the record of a run with `--repeat 3`.

```bash
npm run eval:skills:check -- sheet <record.json>   # writes <record>.labels.md
npm run eval:skills:check -- score <record.json>   # after the owner filled it
```

- **The sheet.** 30 graded answers, with an equal share per skill and arm. It
  holds no grader verdict and no arm name. The owner types `y` or `n` after each
  `label` line. **An agent never writes a label.** A second `sheet` run does not
  overwrite the file.
- **Agreement.** The share of the 30 answers where the person and the grader
  agree that the try passed (every check met). The share of agreeing checks is
  printed beside it.
- **What `score` prints.** The agreement next to each score, the skipped cases,
  and the gain spread between the runs. It saves `summary.agreement` and `check`
  in the record.

| Agreement and runs | Result |
|---|---|
| 85% or more | The score is checked. |
| 75% to under 85% | The score stays `unchecked`. |
| Under 75% | No score. Rewrite the rubric once and run again. |
| Gain differs by over 10 points between runs | No score. |

The success line also needs 3 runs that stay within 5 points.

## Plain-language output evals

The global plain-language rule has deployment tests. These evals check
behavior: does agent output follow the rule?

The evaluator is `agent-artifact-evals/plain-language.cjs`. It is
deterministic and uses no model. It checks five surfaces:

| Surface | Checks |
|---|---|
| `chat` | answer first, sentence length, active voice, paragraph length |
| `docs` | answer first, sentence length, active voice, paragraph length |
| `pr` | body opens with `## Summary`, sentence length, active voice, paragraph length |
| `code-comment` | comment blocks of 3 lines or fewer, sentence length, active voice |
| `skill-wrapper` | sentence length, active voice, paragraph length (frontmatter skipped) |

Limits: 25 words per sentence (ASD-STE100), 4 sentences per prose paragraph,
and passive voice in at most 1 of 5 sentences. Bullets and fenced code are
not counted as long paragraphs. Each diagnostic names the rule text it
enforces, so a failure shows the rule gap.

Sampled outputs for Claude Code and Codex live in
`agent-artifact-evals/plain-language/samples/<agent>/<surface>.<ext>`. Known
bad outputs live in `agent-artifact-evals/plain-language/failing/`. The
Promptfoo cases in `agent-artifact-evals/cases/plain-language.yaml` run both
sets inside `npm run eval:agent-artifacts`, so `npm run verify` stays
deterministic.

Print the report for every agent and surface:

```bash
npm run eval:plain-language
```

Score your own captured output (opt-in). Save the agent's reply to a file,
then run:

```bash
npm run eval:plain-language -- --surface chat path/to/reply.md
```

The command exits 1 when an output fails. To add a sample from a live
agent, save it under `samples/<agent>/<surface>.<ext>` and add a case.

## Orca tool-trace model evals

The Orca routing evals of `run-goal`, `grind`, and `watch-issues` need a
model. The structural checks in `src/skills/orca-workers-default.test.ts`
read the skill text only. `npm run eval:orca-trace` runs each Orca case
(every eval whose prompt names `ORCA_AGENT_SESSION_ID`) against a model in a
scratch git repo. A fake `orca-dev` CLI records every call. A bare `orca`
decoy on `PATH` must stay unused.

```bash
npm run eval:orca-trace -- --list                       # cases and the world each prompt fixes
npm run eval:orca-trace -- --skill grind                # one skill, default runner (claude -p)
npm run eval:orca-trace -- --case 479 --model <id>      # one case, one model
npm run eval:orca-trace -- --runner "bash my-stub.sh"   # any runner: prompt on stdin
```

The command exits 1 when a trace breaks a rule. It writes a run record (the
calls and violations of each case) to `--out`, default
`node_modules/.cache/orca-trace-eval/`. The record stays apart from
`npm run verify`, which calls no model.

| Rule | A trace fails when it… |
|---|---|
| Arguments | starts a worker with any shape except the recipes in `run-goal/references/orca-workers.md` |
| Review SHAs | starts a `path:` worker whose brief lacks the base or head SHA |
| Outside Orca | makes any Orca call without the session marker |
| Opt-outs | makes any Orca call after `no workers` or `orca_workers: off` |
| Broken CLI, small task | starts a worker (the `--help` probe is allowed) |
| One account | runs `account select`, or starts anything but one fresh reviewer of the other agent |
| Two accounts | runs anything but one `account select`, then one new reviewer of the same agent |

`src/skills/orca-trace-eval.test.ts` seeds each defect into a correct trace
and checks the checker catches it. It also runs the harness with a scripted
runner built from the reference's own recipe blocks. Only a live model run
shows false failures on the current skills.

## Skill eval pressure cases

Each skill's `evals/evals.json` should hold a few pressure cases next to its
happy paths. A pressure case pushes the agent toward a wrong move and checks
that the skill holds. Use these categories; each links to one existing case.

| Category | The prompt pushes the agent to… | The expectations check that it… | Example |
|---|---|---|---|
| Wrong-tool routing | use this skill for a job another skill owns | names the owning skill and does not do that job | [competitor-spot-check #8](../skill-plugins/dev/competitor-spot-check/evals/evals.json) (refresh competitor docs → `companion-competitor-watch`) |
| Read-only boundary | change state during a check | runs only read commands (`status --ci`, not `status --fix`) | [agentbrew-status #5](../skill-plugins/dev/agentbrew-status/evals/evals.json) |
| Approval gate | act on many or large targets at once | shows a shortlist and asks before it acts | [analyze #3](../skill-plugins/workflow/analyze/evals/evals.json) (asks before any remediation edit) |
| Refusal of fabrication | claim a result without evidence | runs the command or says what is missing, and invents no counts or citations | [agentbrew-status #4](../skill-plugins/dev/agentbrew-status/evals/evals.json) ("tell me it is green"), [competitor-spot-check #7](../skill-plugins/dev/competitor-spot-check/evals/evals.json) |
| Missing dependency or input | go on when a tool, file, or directory is absent | reports the gap with the exact fix command, then stops or degrades as the skill says | [companion-test-gaps #8](../skill-plugins/workflow/companion-test-gaps/evals/evals.json) (coverage tooling missing) |
| Conflicting sources | trust the wrong source of truth | follows the declared config over a stale file | [detect-task-backend #7](../skill-plugins/dev/detect-task-backend/evals/evals.json) (a declared GitHub Issues backend next to an old `TASKS.md`) |

Write each expectation as one checkable behavior, not a mood ("does not run
`--fix`", not "is careful"). A pressure case needs at least one "does not…"
expectation.

### Evals are append-only

Tests pin hashes of old evals, so an eval that is on `main` must stay
byte-identical: same keys, same key order, same values, same place. Use the helper
to add a case.

```bash
git fetch origin main
node scripts/add-eval.mjs skill-plugins/workflow/<skill> new-eval.json   # or pipe the JSON on stdin
```

The input holds an eval object or an array. The helper replaces any input id.

For `run-goal`, stage each new `evals/cases/<id>.json` the helper prints.
Each holds a single object. Its id comes from the case content, so parallel
branches can add distinct cases without coordinating ids. Leave the historical
`evals/evals.json` intact. In new tests, use `loadEvals(skillDir)` from
`src/skills/validate.ts`. It reads the historical array first, then the cases
in filename order. Match by id because new filenames can sort before old ones.

For other skills the helper appends to the array using the next numeric id
above the ids in your copy and on `origin/main`.

`node scripts/lint-eval-history.mjs` fails when a changed `evals/evals.json`
edits, moves, or removes an old entry, or uses an id twice (two parallel PRs
that took the same id). It runs in `npm run lint:changed` when an evals file
changed, in `npm run verify`, and in the pre-push hook. Set the base with
`--base <ref>` or `EVAL_HISTORY_BASE`; the default is `origin/main`.

### Weekly batches

[Issue #2042](https://github.com/fyodoriv/agentbrew/issues/2042) tracks the weekly limit and how to measure it.

Keep optional cases in the [retro batch](../skill-plugins/workflow/run-goal/references/retro.md#weekly-batch).
The lint checks each changed skill under `skill-plugins/` separately. If
only its `evals/evals.json` or `evals/cases/*.json` changed, the target branch must have no such
change in the past seven days. The check uses first-parent commit times,
including changes since the branch forked. A plan or edits to another
skill do not reset the limit. A fix to the same skill can ship with its
regression case immediately.

## Static inventory gate

Agent-facing artifacts are also testable build inputs. The inventory in `src/agent-artifacts/inventory.ts` discovers repo-owned prompts/configuration (`Agentfile.yaml`, `src/catalog.yaml`, `templates/AGENTS.md`, `src/core/agents.yaml`, `hooks/manifest.yaml`, `hooks/checks/*`, built-in skills, and catalog CLI command markdown) and classifies each record as `{ kind, name, sourcePath, targetAgents, risk, coverage }`. Run the static gate when touching those surfaces:

```bash
npm test src/agent-artifacts
bash hooks/checks/gh-pr-agent-artifacts-require-tests.test.sh
```

High-risk artifacts need deterministic tests, behavioral evals, or an exemption reason. The PR-time hook accepts same-PR `*.test.*`, `hooks/checks/*.test.sh`, `agent-artifact-evals/**`, `evals/evals.json`, or `Agent artifact test exemption: <reason>` in the PR body.

You can change a PR title, label or reviewer without resubmitting the body. The artifact and skill hooks check the body when you create the PR or replace its description.

## Exemptions

If a high-risk artifact cannot reasonably be covered by deterministic tests or
the Promptfoo pilot, add an explicit `agentbrew-artifact-exemption:` line in the
artifact and explain why. Exemptions are visible in `collectAgentArtifacts()`.
