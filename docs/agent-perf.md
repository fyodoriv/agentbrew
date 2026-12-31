# Agent time measurement

agentbrew records how long each agent tool call takes, so you and your
agents can see which steps are slow and which slow steps repeat.

## What runs

| Part | What it does |
|---|---|
| Hook `perf-record` (PostToolUse) | Appends one row per tool call. |
| Hook `perf-record-failure` (PostToolUseFailure) | Appends one row per failed tool call (`ok: false`). |
| Hook `perf-record-turn` (UserPromptSubmit) | Appends a turn boundary row. It does not store the prompt. |
| Hook `perf-record-attempt` (PreToolUse, all tools) | Appends an attempt row before each tool call, so a call that never runs still counts. |
| Hook `perf-record-denied` (PermissionDenied) | Appends a denied row when the auto mode classifier denies a call. |
| `~/.config/agentbrew/scripts/agent-perf.mjs` | Reads the log: `report`, `brief`, `statusline`, `turn`. |
| Hook `perf-brief` (SessionStart) | Shows installed guard forms first, then blocked calls and project timing when space permits. |
| Hook `perf-task-review` (Stop, opt-in) | Asks for a "Time review" after a long turn. Enable it in the hooks overlay `enabled:` list. |
| Hook `poll-loop-hint` (PreToolUse Bash, opt-in) | Moves a foreground command that can `sleep` over 60 seconds to the background. Enable it in the hooks overlay `enabled:` list. |
| Claude Code `statusLine` | Shows session time, tool time, and the slowest step. |
| Skill `perf-review` | Tells an agent how to read the report and when to file a speedup task. |

The reviewer checks a fresh, input-bound required-gate result independently. If evidence or external inputs cannot be verified, the reviewer re-executes affected steps without that cache or reports blocked. A qualified pass need not be repeated unless the user or project requires an independent or uncached run.

The hooks are on by default for Claude Code. They run with `async: true`, so
Claude Code does not wait for them. They never block and never print. The
time comes from the `duration_ms` field that Claude Code puts in the
PostToolUse and PostToolUseFailure payloads.

Some calls never run, so they fire no PostToolUse or PostToolUseFailure
event: a permission prompt that nobody answers (for example "This Bash
command contains multiple operations"), a PreToolUse block by another hook,
or an auto mode denial. PreToolUse fires before the permission check and
before the other hooks decide, so the attempt row records these calls too.
The `id` field pairs each attempt with its completion row.

Claude Code 2.1.301 limits, from captured payloads:

- An input-validation error (`<tool_use_error>File does not exist` from
  Edit) fires no hook at all, not even PreToolUse. The log cannot see it.
- `PermissionDenied` fires only for auto mode classifier denials. A prompt
  that is refused in `claude -p` default mode fires `PermissionRequest`
  (without a `tool_use_id`) and then nothing. The attempt row still covers it.

To turn them off on one machine, list the IDs under `disabled:` in
`~/.config/agentbrew/hooks-overlay/manifest.yaml`, or set
`HOOK_BYPASS_PERF_RECORD=1` in the agent environment.

## Perf log

Path: `${XDG_STATE_HOME:-~/.local/state}/agentbrew/perf/YYYY-MM.jsonl`. One
file per UTC month, append-only, mode `600`. When a new month file starts, the
hook deletes month files and session caches (`.cache/statusline-*.json`)
last modified more than 180 days ago. When an installed company plugin
ships leak patterns, `agentbrew sync` writes them to
`${XDG_STATE_HOME:-~/.local/state}/agentbrew/redact-patterns.txt`, and the hook
logs a project whose name matches one as `redacted`. Dated context-budget
snapshots under `~/.config/agentbrew/metrics/` are also kept for 180 days.

Tool row:

```json
{"project":"agentbrew","ts":"2026-10-15T12:00:00Z","sid":"<session id>","tool":"Bash","ms":61234,"ok":true,"key":"<command>","id":"toolu_01…","agent":null}
```

Attempt row (PreToolUse) and denied row (PermissionDenied, `"ev":"denied"`):

```json
{"project":"agentbrew","ts":"2026-10-15T12:00:00Z","sid":"<session id>","ev":"attempt","tool":"Bash","key":"<command>","id":"toolu_01…","agent":null}
```

Turn row:

```json
{"project":"agentbrew","ts":"2026-10-15T12:00:00Z","sid":"<session id>","ev":"turn"}
```

| Field | Meaning |
|---|---|
| `project` | Name of the git repo of the session `cwd`. A linked worktree maps to its main repo. Outside git: the `cwd` folder name. |
| `ts` | UTC time when the hook ran, to the second. |
| `sid` | Claude Code `session_id`. |
| `tool` | Tool name (`Bash`, `Edit`, an MCP tool name, …). |
| `ms` | `duration_ms` from Claude Code: tool run time, not model time. `null` when absent. |
| `ok` | `false` for PostToolUseFailure rows. |
| `ev` | `attempt`, `denied`, or `turn`. Absent on tool (completion) rows. |
| `key` | The step key (below). |
| `id` | Claude Code `tool_use_id`, kept only as an opaque pairing key (`[A-Za-z0-9_-]`). Rows written before this field existed have none. |
| `agent` | Set only when the payload has `agent_id` (a subagent ran the call): its `agent_type`, or `subagent` without one. Else `null`, also for the main chat of an `--agent` session, which sends `agent_type`. |
| `bg` | `true` on the attempt and tool rows of an `Agent` or `Task` call with `run_in_background`. Absent otherwise. The tool row comes when the worker ends, often in a later turn; its `ms` is the worker's run time, so it stays out of tool time, the step ranking, and human wait. |

### Step key and privacy

The log never holds prompts, full commands, file paths, file contents, or
secrets. It holds only a short step key:

| Tool | Key |
|---|---|
| Bash | The program of the dominant command and one known word, plus one more after `run` (`npm run verify`). |
| Edit, Write, Read, MultiEdit, NotebookEdit | `<tool>:<file extension>` (`Edit:ts`). |
| Agent / Task | `agent:<subagent_type>`. |
| Skill | `skill:<name>`. |
| Other tools, MCP tools | The tool name. |

For a compound Bash line (`a ; b`, `a && b`, `a | b`), the key names the
dominant command, so the cheap prefix does not hide the slow step:

- Pipe stages after the first are filters (`grep`, `tail`, `jq`) and never win: `ps aux | grep node` → `ps aux`.
- Otherwise the first known build, test, or package command wins (`make`, `npm`, `npx`, `vitest`, `bats`, `cargo`, `bash`, …): `pgrep -lf foo ; make check` → `make check`.
- Otherwise the last command that is not trivial (`cd`, `echo`, `export`, `[`) wins.
- A loop or `if` header is not a candidate. Its keyword prefixes the body command: `until [ -f done ]; do sleep 1; done` → `until sleep 1`.
- Quoted text and `$(…)` do not split the line. A command that is only `$(…)` keys the command inside it. A quoted or `$(…)`-prefixed command word keeps its file name: `$(npm bin)/vitest run` → `vitest run`, `"$HOME/x.sh" arg` → `x.sh <arg>`.

Why this rule and not "always the last command": a pipe puts the slow
producer first, and a check-then-build line puts it last. The known-heavy list
covers both without storing anything beyond the key.

A multi-line command is read whole: each newline splits commands like `;`,
and heredoc bodies (`<<'EOF'` … `EOF`) are skipped as data. Rows written
before 2026-10-18 read only the first line, so a heredoc or multi-line
`printf` step (`python3 <arg>`, `cat <arg>`, `git fetch`) carried the time of
the build or test commands after it. Treat those old keys with care.

For each simple command, the hook first drops `cd X &&`, `VAR=value`, `(`, and the `env`,
`nice`, `time`, `nohup`, `command`, `exec`, `timeout`, and `heavy-run` wrappers with their
flags. Then it checks each kept word:

- A path keeps only a script file name (`bash scripts/run-hook-fixtures.sh` → `bash run-hook-fixtures.sh`). Other paths become `<path>`.
- A word of 20 or more characters with a digit, or a known token prefix (`ghp_`, `sk-`, `AKIA`, …), becomes `<redacted>`.
- The word after the program stays only when it is a known subcommand of that program (`git commit`, `gh pr`), a plain long flag without a value (`rg --files`), a script name built from known words after `make`, `just`, `pnpm`, `yarn`, or `bun` (`make check`), a script file name after an interpreter, the number of a `sleep`, or the line count of `head` and `tail`. Any other word becomes `<arg>`, `NAME=value` words and unlisted short flags included.
- After `run`, a package manager keeps a script name built from known words (`npm run test:all`). `gh` and `uv` keep their own known words (`gh run watch`).
- `echo`, `printf`, `say`, and similar programs never keep an argument.

The rule lives in `hooks/lib/perf-row.jq`, and the known words in
`hooks/lib/step-words.json`. Add a subcommand there when its key should stay
readable. `src/metrics/step-key.ts` applies the same rule to saved rows and to
`agentbrew metrics --share`, which also hides script file names. A shared
snapshot names a program only when it is in the public `programs` list of that
file. Every other program name becomes `<arg>`, so a private tool name is not
shared.

The next `agentbrew sync` rewrites the keys of saved Bash rows once and prints
only the number of changed rows. It runs only when every hook deployed without
an error, so an old hook cannot write new unsafe keys afterwards. All other fields stay. Two syncs at the same
time are safe: one of them does the work.

`hooks/checks/perf-record.test.sh` and `src/scripts/agent-perf.test.ts` prove
that free words, a token-like argument, and a path never reach the log.

## Measurement windows after wrapper changes

Most rows unwrap `heavy-run`. For example, `heavy-run npm run verify` keeps the key
`npm run verify`, and `heavy-run make check` keeps `make check`. Management
actions such as `heavy-run --status` keep their own keys. The privacy
filter still keeps only the short key; it does not save raw commands or
arguments. This corrects attribution, not execution speed.

For `npx biome` and `npm run lint:changed`, compare these rows separately.

- A direct call keeps its usual key. A pipe to a filter still counts with its producer.
- A wrapped call keeps the `heavy-run` prefix because its time can include a slot wait.
- If lint wins the command selection and another non-trivial command runs
  on the same line, the key gets a `compound` prefix instead. For example,
  `npx biome check src && npm test` becomes `compound npx biome`.
  The duration covers the whole call, even if the shell skips the second command.
  Loop and conditional prefixes still take precedence.

Old rows named `heavy-run npm` or `heavy-run make` remain unchanged. Their
leaf command is unknown; do not relabel them as tests, lint, or installation.
An absent direct key is not a zero. Loop-prefixed rows contain the whole loop's
wall time, and a compound command's duration belongs to the whole call. These
rows cannot prove a component's runtime. Queue wait and runtime are not
separate telemetry fields; do not invent that split.

After deployment, verify the installed `perf-row.jq` contains the new wrapper
rule and record that UTC cutover time in the private run report. Start a fresh
full seven-day window there before judging the open performance tasks. Keep
the earlier window as ambiguous evidence; never rewrite its rows. Compare the
same covered project scopes, including tooling-started sessions. A session's
payload cwd does not prove the execution directory of commands inside it.

## Read the log

Run every command with `node ~/.config/agentbrew/scripts/agent-perf.mjs`.

| Command | Output |
|---|---|
| `report [--project NAME \| --all] [--days N] [--json]` | Total tool time and calls, then per-step count, total, p50, p95, and max; the 10 slowest calls; the top 5 steps by total time; the human-wait calls, apart from tool time; failures by step; and the change against the previous window of the same length. Default: the current project, 7 days. |
| `report --session ID\|latest [--project NAME \| --all] [--json]` | The same for one session. `latest` is the session of the newest row in scope. |
| `report --project NAME [--days N] --blocked-pct --guards-hash HASH` | A bet measure. Prints counts on one line, then one number on the last line: main-thread blocked calls ÷ (main-thread calls that ran + main-thread blocked calls) × 100, one decimal, so it stays in 0 to 100. Calls that ran include background launches and long calls, each counted once. A call that starts in one project and completes in another counts once, in the project and the day window of its attempt row: if that row is older than the window, the window does not count the call. An attempt under 10 minutes old may still be running and is not counted, unless a denied row names it. `--days` takes 1 to 3650. The scope is one named project; `--all`, `--session`, and a bad `--days` exit 2. No calls in scope exits 4. Exit 3 and no number when the guard list hash differs from `HASH`. Prints no command text, paths, or arguments. |
| `report --print-guards-hash` | Prints today's guard list hash. The guard list is every `PreToolUse` and `PermissionRequest` hook entry in `~/.claude/settings.json` (event, matcher, command, and a sha256 of each script it names), plus every field of each hook entry (`if`, `type`, `async`, `prompt`, `url`, `timeout`), the permission `deny`, `ask`, and `allow` rules, `disableAllHooks`, and `permissions.defaultMode`, sorted. Script paths may be quoted, start with `~` or `$HOME`, or touch shell punctuation (`;`, `(`, `)`, `&`, `|`, `<`, `>`, a backtick). A redirection target is not a script (`> file`, `>>log`, `2>x.log`), so a log that grows keeps the hash; a script fed on stdin (`< guard.sh`) is read. Not covered: a quoted script path with spaces, files a script sources, script paths built from other variables (such as `$CLAUDE_PROJECT_DIR`), and project, local, or managed settings files. A settings file that does not parse hashes by its raw bytes. |
| `brief [--project NAME]` | At most 5 lines: 7-day tool time, the top 3 steps with p50, the slowest single step, blocked calls (when there are any), shell guidance under 400 characters, and one speedup candidate (a step that ran 3 or more times and cost at least a minute). Without log rows, only installed-guard guidance can appear. A form shows only when its guard hook is in `~/.claude/settings.json`. `heavy-run` also needs to be on `PATH`, the CI watcher needs its deployed script, and the hosted CI form needs an agentbrew checkout. |
| `statusline` | Reads Claude Code status-line JSON on stdin and prints one performance line, for example `Opus 5.5 · 42m (api 18m · tools 15m) · slowest: npm run verify 6m12s · ctx 38%`. It does not read or replay retired usage tips. |
| `turn --session ID [--stopped] [--json]` | Tool time, call count, the 3 slowest calls, the top 3 steps, and `attempts`, `blocked`, and `blockedKeys` (top 5) since the last turn row of that session. Blocked calls are main-thread only. A call with no end row may still run: without `--stopped`, it counts only when a denied row names it or it is over 10 minutes old. `--stopped` says the main chat has stopped, so every unfinished call counts, hook refusals too. |

No command, an unknown command, or `--days` with no value prints an error to
stderr and exits 2. `help` and `--help` exit 0.

`--cwd DIR` picks the project for `report` and `brief` when you run them from
another folder.

### Counting rules

- Totals (`toolMs`, `calls`, `failures`) count only main-thread rows (`agent: null`). A subagent's calls run inside its Agent call, so adding them would count the time twice. `subagentCalls` reports them.
- Per-step stats (`keys`, `topKeys`, `slowest`) count every row.
- A call that ran 30 min or more is human wait (below). It is left out of the totals, the per-step stats, the brief, `turn`, and the status line.
- A completion row with no `id` counts as a call that ran, but it can never count as blocked. Only rows written before ids existed have none, so a window that holds them reads a lower blocked share.
- Percentiles use the nearest-rank method.
- A row without a number in `ms` does not count toward time. Attempt and denied rows have no `ms`.

### Human wait

A call can wait on a person: a permission prompt, a question, or a prompt
inside the tool. That time is not tool time, so it must not rank a step. One
browser `navigate` call once waited 8.8 h on a site-approval prompt and made
that tool the top step for a week. `humanWait` counts every row (subagent rows
too) and lists two kinds of wait:

| Reason | How the log shows it | Effect |
|---|---|---|
| `prompt` | The run started 60 s or more after the attempt row: completion `ts` − `ms` − attempt `ts`. Claude Code leaves this wait out of `duration_ms`, so it was never tool time. `AskUserQuestion` waits here too. | Listed. The call's own `ms` stays tool time. |
| `over 30 min` | `ms` is 30 min or more. A prompt inside the tool (a browser site approval) is inside `duration_ms`, and the hooks cannot tell it from a slow call. No real step runs that long: Bash stops at 10 min, and subagent calls peaked at 8 min in the 2026-10-22 data. | The whole call moves out of tool time and the step ranking. |

Limits:

- `PermissionRequest` has no `tool_use_id`, so the hooks cannot pair a prompt with its call. The `prompt` reason is read from the timestamps instead.
- Timestamps are to the second, and other PreToolUse hooks or a queued parallel call add a few seconds. Gaps under 60 s are not counted: in the 2026-10-22 data, 34 of 207 gaps of 10–60 s overlapped another call of the same session, but only 2 of 66 gaps of 60 s or more did.
- A prompt inside the tool that is shorter than 30 min stays in tool time.

### Attempts, blocked calls, and capture rate

Pairing uses `sid` plus `id`. Rows without an `id` take no part.

Pairing looks across all projects. A Bash call such as `cd <other repo> && …`
writes its attempt row under the first project and its completion row under
the other one. A per-project report finds the other half in every loaded row,
so that call is not blocked. Each row still counts under its own project. A
per-project `blocked` count is never above the `--all` count.

| Field | Meaning |
|---|---|
| `attempts` | Main-thread calls with an attempt or denied row. |
| `blocked` | Main-thread attempts with no completion row (PostToolUse or PostToolUseFailure) of the same `sid` and `id`. The call never ran: a permission prompt, a hook block, or a denial. A denied call that later completes ran, and is not blocked. A call that is still running also counts until it ends. The `report` command differs: see `unknown`. A background agent launch (`bg`) returns at once and its completion row comes when the worker ends, so it counts as ran unless a denied row names it. A hook-blocked background launch therefore does not count. |
| `unknown` | Only from the `report` command. Calls with no end row whose result in the session viewer (`~/.agentsview/sessions.db`, read with `sqlite3`) is not a refusal. They are not in `blocked`. A call stays in `blocked` with a `denied` row, a refusal as its result, or no result in the viewer. `null` means the viewer was not read, and `blocked` then holds every call. An attempt younger than 10 minutes with no end row may still run. It counts in `attempts`, but not in `blocked` or `unknown`, unless a `denied` row names it. |
| `subagentBlocked` | The same count for subagent calls, as one number. The time review never counts them. |
| `blockedKeys` | `blocked` by step key, most first: `[{ "key", "count" }]`. |
| `callsWithId` | Calls with any row that has an `id`. |
| `captureRate` | Calls with an attempt row ÷ `callsWithId`. `1` means every call that reached the log has its attempt recorded. `null` without `id` rows. |

**Old values differ.** Before 2026-12-25, `attempts`, `blocked` and
`blockedKeys` counted subagent calls too. Do not compare a number saved
before the day a machine synced this change with a later one. This holds for
row G15 of `revamp/usage-gaps.sh` (`.blocked` ÷ `.attempts`, unreadable while `unknown` is `null`), for
`blockedCalls` of `agentbrew metrics` and for the session brief. Rows that an
older recorder wrote for the main chat of an `--agent` session carry
`agent`, so they count as subagent rows.

`captureRate` checks the hooks against each other. The outside check
compares the log with the session transcript: attempt rows for a session ÷
`tool_use` blocks in `~/.claude/projects/*/<sid>.jsonl`. Only an
input-validation error (above) can make that ratio miss.

### report --json shape

```json
{
  "scope": { "project": "agentbrew", "session": null, "days": 7, "since": "…" },
  "toolMs": 0, "calls": 0, "subagentCalls": 0, "failures": 0,
  "keys": [{ "key": "<command>", "count": 0, "sumMs": 0, "p50Ms": 0, "p95Ms": 0, "maxMs": 0, "failures": 0 }],
  "topKeys": [{ "key": "<command>", "sumMs": 0, "previousSumMs": 0, "sumChangePct": null }],
  "slowest": [{ "ts": "…", "key": "<command>", "ms": 0, "project": "…", "sid": "…", "ok": true }],
  "failuresByKey": [{ "key": "<command>", "failures": 0, "count": 0 }],
  "humanWait": {
    "calls": 0, "ms": 0, "promptCalls": 0, "longCalls": 0,
    "longest": [{ "ts": "…", "key": "<command>", "ms": 0, "reason": "prompt | over 30 min", "project": "…", "sid": "…", "agent": null }]
  },
  "attempts": 0, "callsWithId": 0, "blocked": 0, "subagentBlocked": 0, "captureRate": null,
  "blockedKeys": [{ "key": "<command>", "count": 0 }],
  "previous": { "toolMs": 0, "calls": 0, "toolMsChangePct": null, "callsChangePct": null }
}
```

`humanWait.ms` is the wait: the prompt gap, plus the whole call for
`over 30 min`. `longest` holds the 10 longest waits.
`*ChangePct` is `null` when the previous window had no time for that value.
`--session` reports have no `previous` and no `previousSumMs`.
`--session` reports set `scope.days` to `null`. When `--session latest` finds no
row in scope, `scope.session` is `null` and the text header says
`session latest (none found)`.

## Hooks that use the log

Both hooks are on by default for Claude Code and need `node` on the hook
`PATH`. Without `node` or the helper, they stay silent.

- `perf-brief` (SessionStart) runs `agent-perf.mjs brief --startup --cwd <session cwd>`.
  The 320-character limit covers the whole message. Installed guard forms
  come first, even without history. For detached jobs and waits over
  60 seconds, the brief recommends the Bash tool's background setting.
  When the queue guard and `heavy-run` are available, the brief distinguishes
  whole-crate formatting from formatting changed Rust files directly.
  The full brief shows how to skip child modules. Use the crate's edition.
  Check the working directory and locate paths before reading them.
  The blocked count comes next, followed
  by complete timing lines. The hook adds the iteration hint only if it fits.
  Run `agent-perf.mjs brief` for the full report.
  Bypass: `HOOK_BYPASS_PERF_BRIEF=1`.
- `perf-task-review` (Stop) runs `agent-perf.mjs turn --session <id> --stopped`. When
  the turn spent at least `AGENTBREW_PERF_REVIEW_MIN_SECS` seconds (default
  300) in tools, or had at least `AGENTBREW_PERF_REVIEW_MIN_BLOCKED` blocked
  calls (default 3), it blocks the stop once with
  `{"decision":"block","reason":…}`. The reason lists the turn's 3 slowest
  steps (long turn) and the blocked calls by step key (blocked turn). A
  blocked call wastes a model round trip, so the reason suggests splitting
  compound Bash commands and meeting hook gates first. It asks for a Time review of at most 5 lines: what took longest, one
  concrete speedup, and whether it recurs. Fix unblocked in-scope speedups;
  follow user and repository task policy for remaining work.
  A long turn can already end with the review. The hook checks the final
  lines of the current Stop reply against the measured total and slowest step.
  For example, if the build took the entire turn, the ending could be

  ```text
  Time review: 5m40s in tools.
  Longest: build 5m40s
  Speedup: cache unchanged build outputs
  Recurs: yes, on each edit.
  ```

  The hook compares the reply in memory and logs only the decision and reason.
  An incomplete review or a different measurement still prompts. A review
  never clears the warning for calls that did not run.
  The next stop has `stop_hook_active: true`, so the hook stays
  silent and cannot loop. When the review names calls that never ran, its row
  in the hook decision log says `(never ran)`, in a report-only week too, so
  you can count such reviews.
  Bypass: `HOOK_BYPASS_PERF_TASK_REVIEW=1`;
  `MINSKY_PIPELINE=1` also skips it.

## Poll-loop hint

The recorder adds fixed `sleepLoop` and `shellMode` enums to new Bash rows.
`sleepLoop` is `until-while-sleep-v1`, `for-sleep-v1`, `not-observed-v1`, or
`unknown-v1`. It reuses the hint's code-only helper and command-position
heuristic: a sleep command comes after a loop keyword and before that
loop's `done`. Each loop keyword opens a loop and each `done` closes the
newest one, so a sleep after the loop ends does not count. Quotes,
comments and heredoc bodies are removed. This is not a shell grammar; it
does not prove execution or causal polling. Until/while takes precedence
when both signals occur. These enums only
describe syntax; the hook decides on the length of the sleeps (below).

`shellMode` is foreground or background only when the payload explicitly
sets the Boolean `run_in_background`; otherwise it is unknown. Raw commands
remain only in the recorder process during the hook invocation. The log gets
only enums and its existing sanitized keys, ids, durations and outcomes.
No privacy setting, dashboard or extra command log is added.

The existing `report --json` adds `sleepLoops`. It counts main-thread Bash
completion rows, tagged and unknown rows, syntax not observed, and positive
syntax observations separately. Duration groups require a matching session
and call id on an attempt with matching enums, a nonnegative finite duration,
and an explicit outcome. Missing evidence increases unresolved observations;
it is never zero observed time. Groups contain whole recorded tool-call
duration and failures by syntax and mode. Background durations describe the
tool return, never background worker runtime. Failure does not mean timeout.
Behavior coverage stays unknown even with complete tagging and correlation.

Historical rows have unknown syntax and stay unchanged on disk. Before a
new full seven-day measurement, verify the installed recorder, jq, Perl
helper and report match this source, run a safe synthetic loop, and record
the UTC cutover locally. Do not close the event-wait task from fixtures,
absent aliases, partial cohorts, or an unavailable timeout-rate guard.

The time review on 2026-10-18 found that foreground `until` loops were the
most expensive recurring step: an agent that polls with `sleep` waits until
the loop ends or the call times out. The opt-in hook `poll-loop-hint`
(PreToolUse, Bash) does not read the log. It fires before such a call.

- It moves to the background a command whose `sleep` calls can add up to more than 60
  seconds, in a loop or not. Any `until` or `while` sleep loop counts as long,
  and a `for` loop counts iterations times sleep. For a C-style loop
  with only a sleep in its body, a fixed positive step such as `i+=10`
  counts only the iterations it runs, even when the sleep starts on the
  next line. A `for` list that the command text does not show (a variable
  or a glob) counts as one item. `while read` counts as one item too.
- The call runs with `run_in_background: true` and a time limit that fits the
  wait, and a note says to wait for the completion notice. A wait with no known
  end, such as an `until` loop, is refused. A refusal cost one more turn for the same call
  ([issue 2686](https://github.com/fyodoriv/agentbrew/issues/2686)).
  [When it refuses instead](hook-protocol.md#foreground-waits).
- Only a hint (`additionalContext`) goes to a `while read` loop with 60
  seconds of sleep or less, and to an `until` or `while` loop in a command
  with `&` or in a call with a Bash `timeout` of 60000 ms or less. A `for`
  loop with that timeout gets nothing.
- To wait a short time for a local server, set the tool `timeout` to 60000 ms
  or less.
- A command that the parser cannot read within 2 seconds passes.
- It never moves or refuses `run_in_background: true` calls or commands that detach
  with `&`. Sleeps of 60 seconds or less in total outside loops pass.
  Long single sleeps were added after waits moved to them: they took about
  7 tool hours in the 10 hours after loops were refused (issue 2719).
- Words inside quotes, comments, or heredoc bodies do not count.
  `hooks/lib/shell-code-only.pl` strips those parts first. A loop inside
  `bash -c '...'` is quoted text, so the hook misses it.
- Turn it on with `- poll-loop-hint` under `enabled:` in
  `~/.config/agentbrew/hooks-overlay/manifest.yaml`, then run
  `agentbrew sync`. Bypass: `HOOK_BYPASS_POLL_LOOP_HINT=1`.
- Check the effect with row G02 of `bash revamp/usage-gaps.sh` 7 days after
  the change is synced.

## Status line

`agentbrew sync` sets the Claude Code `statusLine` in
`~/.claude/settings.json`:

```json
{"type": "command", "command": "node ~/.config/agentbrew/scripts/agent-perf.mjs statusline", "refreshInterval": 5}
```

The command holds the absolute path. Sync writes the setting only when it is
absent or still equals the value that agentbrew wrote last time (kept in
`~/.config/agentbrew/manifest.json` as `managedStatusLine`). A status line
that you set yourself is never changed, and `agentbrew status` lists it under
"User additions". To opt out, set your own `statusLine`.

The managed status line decodes log rows for the selected session. It saves
its position in complete file bytes so the next refresh can read appended
rows, including after an invalid line. The first run after upgrading
rebuilds an older status line cache from the log.

## Tokens, cost, and hours

The perf log has no token data. For tokens, cache hits, cost, and active
hours per project, use the official `session-report` skill (catalog,
`recommended: true`). Its analyzer prints JSON:

```bash
node ~/.claude/skills/session-report/analyze-sessions.mjs --json --since 7d
```

A machine with an Agentfile installs only the skills that the Agentfile
lists, so add `session-report` (and `perf-review`) to its `skills:`.

## Speed

`statusline` keeps a small per-session cache under `perf/.cache/`. Each
refresh reads only the bytes appended since the last refresh.

## Inner-loop gate

`npm run verify:changed` (`scripts/verify-changed.sh`) runs only the checks
that the changed files can break. The 2026-10-22 review of agent commands
showed why: most of its time went to code diffs, where it ran the whole
`npm run verify` (6 to 10 minutes) on every iteration.

| Diff | What runs |
|---|---|
| Skills, hooks, docs, rule templates, task queue | The lints, the tests that read those files, and the skill or hook checks. |
| Code (`src/`, `scripts/`, `real-e2e/`, `templates/`) | The same, plus `npx tsc --noEmit` and `npm run lint:changed` when source files changed, and `vitest related` on the changed source files instead of the whole suite. A `src/**/*.test.ts` change also runs the [inline timeout check](ci.md#test-timeout-check). |
| Package files, `tsconfig`, vitest, Biome, or knip config | The full `npm run verify`. |

Changed-file lint checks named imports from relative modules in JavaScript
tests under `src/`, `scripts/` and `real-e2e/`. It also checks an unchanged
test when its source changes. The diagnostic gives the file, line and
missing name. Run `node scripts/check-orphan-tests.mjs` from the repo root
to check those imports on their own.

A code diff ends with "the hosted check must pass npm run verify before
merge": the hosted check runs the full gate on the pull request, not you in
the loop. `npm test` runs `vitest related` on
the diff alone; prefer it to a whole folder (`npx vitest run src/`).

### Test selection

The tests that read the changed files:

- `src/docs` and `src/oss` always run. They scan the docs and hold the
  `TASKS.md` schema tests, so an invalid `**Output**:` value still fails.
- A test runs when it names a changed file at the end of a quoted path
  (`"guide.md"`) or a changed skill as a quoted path part (`"run-goal"`). A
  name in a comment does not count.
- For `TASKS.md` and `RECURRING.md`, the name counts only on a line with a
  root path (`join(repoRoot, "TASKS.md")`). Many tests write a fixture
  `TASKS.md` in a scratch repo.
- A skill change runs the `src/skills` tests and the tests that read every
  skill through code, including the skill size caps (`agent-bloat-lint` for
  the `docs/skill-baselines.json` growth cap, `skill-structural` for the hard
  token cap). A `src/skills` test that pins one skill
  (`join(…, "skill-plugins", "<plugin>", "<skill>")`) runs only when that
  skill changes.

`npm run verify:changed -- --dry-run` prints the tests, the steps, and the
verdict.
A full-suite read probe (2026-10-22) checked the rules: every test that reads
`TASKS.md` or an `evals.json` is in the list. On a retro diff (`TASKS.md` and
one `evals.json`), the run no longer includes the slow contract tests of other
skills or the sync tests that only use a fixture `TASKS.md`.

### Full gate cache

`npm run verify` skips a step that already passed on the same inputs. The
cache lives in the git common dir (`.git/agentbrew-gate-cache`), so all
worktrees share it. The hook fixtures (about 2 minutes) are keyed on the
files they run: `hooks/`, `templates/scripts/`, the wrap-up skill, and
`scripts/run-hook-fixtures.sh`. So a new worktree skips them when another
worktree already passed them on the same files. A test fails when a hook
fixture reaches a repo path that the key leaves out.

## Why not OpenTelemetry

Claude Code can export OpenTelemetry events with `tool_result.duration_ms`
(`CLAUDE_CODE_ENABLE_TELEMETRY`), but that needs a collector. The hooks need
nothing extra. If hook capture misses more than 20% of tool calls, or the
hook costs more than 50 ms at p95, switch to the OpenTelemetry path.

### Block reasons (`safety_event`)

Claude Code 2.1.307 added the event `claude_code.safety_event`. It fires for
each tool call that a permission rule, auto mode, a hook, or the sandbox
stopped or sent back. It names the reason in `category` (for example
`permission_rule`, `managed_policy`, `permission_mode`, `hook`,
`auto_mode_block`, `sandbox_network`, `safety_check`) and carries the
`tool_use_id`, so it could pair with attempt rows.

A probe on 2026-10-22 ran `claude -p` with a deny rule and
`CLAUDE_CODE_ENABLE_TELEMETRY=1 OTEL_LOGS_EXPORTER=console`:

- In `-p` text mode, the `console` exporter prints the event to stdout, mixed
  with the reply, as Node `util.inspect` text (not JSON).
- In `--output-format stream-json` mode, it prints nothing to stdout or
  stderr. Claude Desktop runs Claude Code in this mode.
- Claude Code has no file exporter. To capture the event, you need an OTLP
  receiver (for example `http/json` to a local listener).

So the brief keeps the count of blocked calls by step key, without the
reason. Try again when Claude Code gets a file exporter, or puts the reason in
a hook payload.

## File tools pilot

Print the schedule without starting an agent.

```sh
node scripts/file-tools/trial.mjs
```

Start the pilot by hand on the Mac **after Sunday, 27 December 2026
at 10:00 Toronto time**. Use the normal worker sign-in.

```sh
node scripts/file-tools/trial.mjs --run
```

Each attempt runs `claude -p` in a new temporary Git repository with
synthetic input. The runner passes `--setting-sources ""`,
`--strict-mcp-config`, `--no-session-persistence` and
`--output-format stream-json --verbose`. It disables the
[built-in artifact server](https://code.claude.com/docs/en/artifacts)
for each process with `--settings '{"enableArtifact":false}'`.
The temporary working directory does not
restrict the worker's access to the rest of the Mac.

All clones under the same OS account share a limit of 40 attempts in
`~/.cache/agentbrew/file-tools-trial/slots`. The runner gets the account
directory from `os.userInfo().homedir`, so changing `$HOME` cannot reset
the limit. Keep this directory intact.
An exclusive reservation consumes a slot before each attempt. A rename
publishes its result. Resume with the same command. Use
`node scripts/file-tools/trial.mjs --report` to read the table without
signing in. Unfinished slots count as failed with missing numbers.
Missing usage prevents a savings claim.

The [Claude CLI](https://code.claude.com/docs/en/cli-reference) runs
`claude-sonnet-5-6` at medium effort. The default arm omits `--tools`.
The other arms pass the tool lists below to `--tools`. Each arm gets
10 attempts. A short Mac check measured these first-turn inputs.

| Tools | First-turn input tokens |
| --- | ---: |
| Default | 22,039 |
| `Bash` | 5,909 |
| `Bash,Read` | 6,652 |
| `Bash,Read,Edit,Write` | 7,351 |

Adding Edit and Write cost 699 tokens and kept the file guards available
for those tools. The other built-ins accounted for most of the difference
from default tools. Workflow alone used about 8,700 tokens. The pilot
compares complete tasks because later turns can change the savings.

All arms use `--permission-mode acceptEdits` and
`--allowedTools Bash Read Edit Write Glob Grep` for unattended edits.
The runner ignores non-init `system` events, including state changes
before `system/init` and after `result`. Assistant output or a result
before initialization stops the pilot. The default arm must include
the listed tools and can include other native tools. The restricted
arms must match their tool lists exactly. Any mismatch, MCP server
or MCP tool stops the pilot and leaves the reserved slot unfinished.
Read keeps image and PDF access. Only text tasks count toward this pilot.
Order rotates by task. Each attempt gets fresh input and an exact output
check. The runner requires
[policy replay](hook-protocol.md#file-tools-and-bash) on the saved output
tree. An extra file, missing check or failed process fails the task. No model response
or command transcript goes into the results.

Each row and arm reports new input, cache reads and cache writes
separately. Input is their sum. Steps are
CLI turns. Time is elapsed milliseconds. Compare each arm's input total
with default tools. Review the individual failures as well as the totals.
The call cap allows one paired pass, short of the requested repetitions.
Treat even a 10% saving with no new failures as preliminary. Below 5%
or with two more failures, keep the tools. A missing protection rules
out rollout. No result changes settings.

### Codex worker trial

Preview with `node scripts/file-tools/trial.mjs --codex`. Add `--run`
once to start up to four workers. Use `--report` to read results offline.
The trial rotates three arms over the same tasks for three rounds.
It reserves separate slots in the sibling `codex` directory and uses
the same Git tree and policy replay checks.

Each attempt runs `codex exec --ephemeral --json` in a fresh workspace
with `gpt-6.3-astra`, medium effort and the workspace-write sandbox.
Use the official login. An empty Codex home had no login on the pilot
machine, so the runner uses the normal home with per-run overrides.
It disables hooks and memories, enables `skip_host_skill_discovery`
and sets `project_doc_max_bytes=0` across arms. It saves only task
labels, outcomes and counters. It never copies the login or worker files.

| Arm | Codex CLI 0.177.4 settings |
| --- | --- |
| default | Keep worker tool settings and enabled MCP servers. |
| no-mcp | Use `--ignore-user-config` to omit configured servers. Disable `apps` and `plugins` to exclude their tools. This also drops other user settings. |
| minimal | Start with no-mcp. Set `web_search="disabled"` and `skills.bundled.enabled=false`. Disable `view_image`, `image_generation`, `multi_agent`, `multi_agent_v2`, `sleep_tool` and `tool_suggest`. |

Use `--disable` for features and `-c` for settings. Check
`codex features list`, `codex debug models` and the
[configuration reference](https://developers.openai.com/codex/config-reference/)
when versions change. Keep `shell_tool` and `unified_exec` for file work.
No independent switch was found for plan updates or `apply_patch`.
The CLI lists `apply_patch_freeform` as removed. The JSON stream reports
actions, so it cannot verify the full list of tools offered.

Codex input already includes cached input. Steps count completed
actions and messages, excluding reasoning and startup notices.
Time is in seconds. For startup cost, compare identical one-response
prompts with no tool calls across arms. Divide the input difference by
120,000 for the estimated share of a worker turn. Require at least 7%
with no lost task. Below 3%, keep the current settings.
