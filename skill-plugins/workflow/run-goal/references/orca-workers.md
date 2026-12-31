# Orca workers for goals and tasks

Read this when a goal or a task runs inside Orca, a multi-agent IDE. Orca
workers are agents in their own worktrees that report back to you.

Contents: Pick the route first · Goals on the Orca route · Worker models · Stop lines · Start recipes ·
Fan-out lessons · Disagreement · Quota limits · Coordinator handoff ·
Finished worker chats · Ledger · Usage in the retro · Finished worktrees ·
Liveness, restarts, and other repos · Tasks (grind, watch-issues)

## Pick the route first

Pick the route once, at the start of execution, before any agent starts.
Check in this order:

1. **Session marker.** `ORCA_AGENT_SESSION_ID` is not set: native route.
   Make no Orca call.
2. **Opt-out.** The owner said "no workers", or their rules or the repo's
   `AGENTS.md` hold the line `orca_workers: off`: native route. This line is
   an instruction in a rules file, not an `agentbrew config` setting.
3. **Usable CLI.** The Orca CLI runs `orchestration worker-start --help`:
   Orca route. Else native route.

Set `orca` to the executable the `orchestration` skill resolved
(`ORCA_CLI_COMMAND` when it is set, for example `orca-dev` in a dev
checkout). Never replace it with a bare `orca`: on Linux that can be the
screen reader. Run the check from inside the target repo. It reads
`AGENTS.md` and `CLAUDE.md` at the repo root (`git rev-parse
--show-toplevel`) and in the current directory. It covers steps 1, 3, and
that part of step 2. You check the chat and the owner rules you loaded for
step 2 yourself.

```sh
# orca-route: prints "orca" or "native"
orca="${orca:-${ORCA_CLI_COMMAND:-}}"
root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
if [ -z "${ORCA_AGENT_SESSION_ID:-}" ] || [ -z "$orca" ]; then
  echo native
elif grep -qsxE '[[:space:]>*-]*`?orca_workers: off`?[[:space:]]*' \
  "$root/AGENTS.md" "$root/CLAUDE.md" AGENTS.md CLAUDE.md; then
  echo native
elif "$orca" orchestration worker-start --help >/dev/null 2>&1; then
  echo orca
else
  echo native
fi
```

- **Native route:** behavior is unchanged. Follow every bullet of
  [execution.md](execution.md) and [parallel-workers.md](parallel-workers.md).
- **Orca route:** skip the bullets marked "Outside Orca or opted out" there:
  native subagent spawns, review subagents, `SendMessage` fix rounds and
  resumes, self-review when a depth cap blocks, your own checkout for
  another repo, and the `stalled-agents.py` watch and its liveness rules.
  Use the `orchestration` skill's dispatch handles and mail instead (see
  Liveness, restarts, and other repos). The shared rules apply on both
  routes: the base commit, the heavy-run queue, the repo gate, fresh
  evidence, merges, and judges.

On the Orca route, take the first [usage reading](#usage-in-the-retro) now.

## Goals on the Orca route

- **Default on, for every goal.** Load the `orchestration` skill first.
  Intake, the contract, and the judges stay with you.
- **Parallel or code work:** each workstream runs in a writer worker.
- **Serial non-code goal** (for example, draft and verify one runbook): you
  may do the work yourself, but at least one Orca review worker reviews the
  result before you claim done.
- **Write and review split:** Claude writes and a Codex worker reviews, or
  Codex writes and a Claude worker reviews. The writer never reviews its
  own work.

## Worker models

Planners plan, review and merge. Implementers write code. Both pairs of model
and effort come from `agentbrew config`. Never write a model id in a brief or a
script: run this block before the first start. It is the one copy of the
lookup; other skills link here.

```sh
# orca-models: model_defaults=<quota-sprint source>/scripts/model-defaults.json, for missing keys only
unset plannerModel plannerEffort implementerModel implementerEffort implementerAgents
keys='["plannerModel","plannerEffort","implementerModel","implementerEffort","implementerAgents"]'
models="$(agentbrew config --json 2>/dev/null | jq -c --argjson k "$keys" \
  '[.settings[] | select(.key as $key | $k | index($key)) | {(.key): .value}] | add // {}' 2>/dev/null)"
[ -n "$models" ] || models='{}'
if ! printf '%s' "$models" | jq -e --argjson k "$keys" '$k - keys == []' >/dev/null; then
  if [ -r "${model_defaults:-}" ]; then
    models="$(jq -c --argjson set "$models" '. + $set' "$model_defaults")"
    echo "agentbrew config is missing or too old: using the default worker models"
  else
    echo "agentbrew config is missing or too old and there is no fallback file: start no worker"
  fi
fi
eval "$(printf '%s' "$models" | jq -r 'to_entries[] | "\(.key)=\(.value | @sh)"')"
```

`agentbrew config` needs no other file. With no value and no fallback file,
the recipes below stop before a start, so no worker gets an empty or a wrong
model.

`$implementerAgents` names the agents that write, in order. The model and
effort apply to `claude` only. Use the Codex writer block for `codex`.
For `kimi` or `codex`, drop `--model` and
`--effort`: each keeps the model from its own config. Goal judges are not
workers: they stay on cheap model families
([goal judges](goal-judges.md)).

## Stop lines

A job that hits a weekly limit is cut in the middle. So each worker start reads
the meter first, with the `quota-sprint` skill's readers. Define `stop_line` in
the same shell, and run it outside the agent sandbox.

```sh
# orca-stop-line
stop_lines="${stop_lines:-$HOME/.config/agentbrew/installed-skills/quota-sprint/scripts/stop_lines.py}"
worker_profile="${worker_profile:-$HOME/.config/agentbrew/installed-skills/run-goal/scripts/worker-profile}"
stop_line() { # agent brief [--reviewer] [--after-reset]
  if [ -r "$stop_lines" ]; then
    agent=$1 file=$2; shift 2
    python3 -B "$stop_lines" --agent "$agent" --brief "$file" "$@"
  else echo "quota-sprint is not installed: no stop line check"; fi
}
new_worker_tree() {
  worker_tree=new-child
  [ -x "$worker_profile" ] || return 0
  local receipt
  receipt=$("$orca" worktree create --environment local --parent-worktree current \
    --name "${worker_name:?choose a fresh worker name}" --json) || return
  worker_folder=$(jq -er 'select(.ok) | .result.worktree.path | strings | select(length > 0)' <<<"$receipt") || return
  "$worker_profile" on "$worker_folder" >&2 || return
  worker_tree="path:$worker_folder"
}
start_codex_review() {
  if [ ! -x "$worker_profile" ]; then
    "$orca" orchestration worker-start --environment local --worktree "path:$writer_worktree" \
      --agent codex --spec-file "$review_brief" --json
    return
  fi
  "$worker_profile" on "$writer_worktree" >&2 &&
    start_codex_terminal "$writer_worktree" "$review_brief"
}
start_codex_terminal() {
  local folder="$1" spec="$2" command receipt handle
  printf -v command 'exec %q codex %q' "$worker_profile" "$folder"
  receipt=$("$orca" terminal create --environment local --worktree "path:$folder" \
    --command "$command" --json) || return
  handle=$(jq -er 'select(.ok) | .result.terminal.handle | strings | select(length > 0)' <<<"$receipt") || return
  "$orca" terminal wait --environment local --terminal "$handle" --for tui-idle --timeout-ms 120000 >/dev/null &&
    "$orca" orchestration worker-start --environment local --terminal "$handle" --spec-file "$spec" --json
}
```

| Agent | No new worker | Running worker at 95% |
| --- | --- | --- |
| Codex, Kimi | at 90%, or with an unreadable meter | saves a handoff and ends |
| Claude | never | saves a handoff and goes on, up to 100% |

The lines apply to the weekly and monthly windows, not the Fable weekly one.

- Exit 3 means: start nothing for that agent. The output names another agent.
  Use it, or park the task when no agent has room.
- A running Codex or Kimi worker with an unreadable meter goes on, and the
  check tells it to save its work and check again outside the sandbox.
- A start sets `## Stop line` in the brief, and replaces an earlier one. It
  tells the worker to check its meter with `--running` and what a handoff is.
- For a review brief, add `--reviewer`: its handoff is a report, with no
  commit or push. Add it in the planner recipe too when that worker reviews.
- You reset a limit by hand and the check still refuses on an old or missing
  reading: add `--after-reset`. A current reading over the line still refuses.
- A sprint keeps its own [pacing](../../quota-sprint/SKILL.md#ai-distribution-of-work).

## Start recipes

### Small worker context

Run the blocks in Bash. Set `worker_name` for each new worktree. The installed
`scripts/worker-profile` runs after the quota check and before the first
agent starts. For a source checkout, set `worker_profile` to its absolute
path before the stop-line block. Older installs without the helper keep the
original launch route. Use only dedicated worker folders. If Git needs an
ignore rule for `.claude/settings.local.json`, the helper adds it to the
local Git `info/exclude`. The rule stays after restore. With worktree
config enabled, linked workers use a private copy of inherited ignore rules.
Otherwise the helper adds the line once to the shared Git directory's
`info/exclude` and prints a notice. This covers sibling worktrees on this
machine and leaves the parent config unchanged. Git never pushes the rule.

- `"$worker_profile" on "$worker_folder"` makes the Claude Code start
  context small. It sets these [settings](https://code.claude.com/docs/en/settings):
  - the [compaction window](https://code.claude.com/docs/en/env-vars) to 125,000;
  - no [claude.ai connectors](https://code.claude.com/docs/en/mcp);
  - `skillListingBudgetFraction: 0.003`, so skills show without long texts;
  - `permissions.deny` for tools that no worker used.
- Off: the Artifact tools, `AskUserQuestion`, the cron, plan mode, worktree
  and project tools, `NotebookEdit`, `PushNotification`, `RemoteTrigger`,
  `ReportFindings`, `SavePlugin`, `ScheduleWakeup`, `Workflow`, and the MCP
  servers `claude-artifacts` and `playwright`. Bash, Read, Edit, Write, Skill,
  Agent, SendMessage, ToolSearch, TaskStop, Monitor, WebFetch, WebSearch and
  the memory server stay on.
- A task that needs a browser tool, a published page, a question dialog or a
  connector takes a normal session, or `off` before the chat starts.
  Restart existing chats to pick up the settings.
- Context before the first step, measured on 29 December 2026 in one worktree:
  65.2k tokens without the profile, 52.6k without connectors, 39.4k with the
  deny list too, and 33.5k with the short skill list too. Measure it with
  `claude -p "/context" --model claude-sonnet-5-6` in the worker folder.
- `"$worker_profile" codex "$worker_folder"` launches Codex with
  `-c` to set `model_auto_compact_token_limit` to `100000` while the profile is on.
  [CLI overrides](https://developers.openai.com/codex/config-basic/) work
  in trusted and untrusted folders. Untrusted folders skip project config.
  The [threshold](https://developers.openai.com/codex/config-reference/)
  counts tokens. Orca's worker-start cannot pass this flag directly, so the
  reviewer attaches to the new terminal after Codex is idle. If a trust
  prompt blocks startup, report it. Never grant trust for the worker.
- The [worker trial](https://github.com/fyodoriv/agentbrew/issues/3297)
  measured 95th-percentile first inputs of 77,630 tokens for Claude and
  32,385 for Codex. The profile refuses limits below those inputs plus
  20,000 tokens for a long file. That leaves 27,370 and 47,615 tokens
  respectively. A resumed chat can start above this estimate.
  Keep these limits in dedicated workers only. Leave coordinator and
  owner settings alone.
- Check `"$worker_profile" status "$worker_folder"`. After the last worker
  in that folder exits, run `"$worker_profile" off "$worker_folder"` before
  cleanup. The undo record lives in that worktree's Git directory until
  restore. Repeated starts retain the original values. Other keys and deny
  entries survive. `status` prints `drift` when a managed value is gone, also
  in a folder that an older helper turned on. Run `on` again.

### Launch

Write each brief to a file outside every worktree a worker may remove.
A writer brief holds the task, the base commit, and the delivery rules.
It also says: start a test server on a free port, never on the app's own
port, and stop it before you report. One worker's server held the owner's
app port with made-up data for 5 hours.
Every recipe needs the `orca-stop-line` block ([Stop lines](#stop-lines)).
Every recipe with a model or effort needs the `orca-models` block
([Worker models](#worker-models)) in the same shell first. Without it, the
recipe stops with `no worker model`.

```sh
# orca-start-writer (run orca-models first)
stop_line claude "$brief" &&
new_worker_tree &&
"$orca" orchestration worker-start --environment local --worktree "$worker_tree" \
  --agent claude --model "${implementerModel:?no worker model}" --effort "${implementerEffort:?no worker effort}" \
  --spec-file "$brief" --json
```

For a Codex writer, start a fresh profiled terminal and send the brief
after the terminal reaches idle. This recipe requires the helper.

```sh
# orca-codex-writer
stop_line codex "$brief" &&
[ -x "$worker_profile" ] &&
new_worker_tree &&
start_codex_terminal "$worker_folder" "$brief"
```

The reviewer reads the writer's worktree and does not edit it. Its brief
names the PR number (or the worktree path) and the exact base and head SHAs
to diff (`git diff <base>..<head>`).

```sh
# orca-start-reviewer
stop_line codex "$review_brief" --reviewer && start_codex_review
```

A planning worker, or a Claude reviewer of another agent's code, takes the
planner pair:

```sh
# orca-start-planner (run orca-models first)
stop_line claude "$plan_brief" &&
new_worker_tree &&
"$orca" orchestration worker-start --environment local --worktree "$worker_tree" \
  --agent claude --model "${plannerModel:?no worker model}" --effort "${plannerEffort:?no worker effort}" \
  --spec-file "$plan_brief" --json
```

An implementer in a worktree of its own, outside a Run:

```sh
# orca-create-implementer (run orca-models first)
stop_line claude "$brief" &&
new_worker_tree &&
if [ "$worker_tree" = new-child ]; then
  launch=(worktree create --name "$worker_name")
else
  launch=(agent launch --environment local --worktree "$worker_tree")
fi &&
"$orca" "${launch[@]}" --agent claude \
  --model "${implementerModel:?no worker model}" --effort "${implementerEffort:?no worker effort}" \
  --prompt "$(cat "$brief")" --json
```

Use `orca-codex-writer` above for Codex. Changing only `--agent` skips
its compaction override. For another `--agent`, pass the same agent to `stop_line`.
Use the `orchestration` skill's placement rules for folders and other repos.

## Fan-out lessons

From a launch of 12 Codex research workers (2026-12-06). The Orca app owns
the `orca-cli` skill stub, so these lessons live here.

- **Try Orca calls in the sandbox first.** Run `worker-start`,
  `"$orca" worktree create`, and `"$orca" agent list` there: `agentbrew sync`
  allows the Orca socket. On `runtime_access_denied` (EPERM), run that call
  outside.
- **Match workers by worktree path, not name.** `"$orca" agent list --json`
  can return `null` names. Keep the worktree path from each `worker-start`
  result, and find each worker by that path.
- **One report file and one watcher.** Tell each research worker to write
  its report to `<worktree>/research/<name>.md` and to end the file with
  the line `DONE <name>`. Then wait with one bounded watcher over all those
  files (a deadline and a fail-fast exit), not one poll per worker. The
  `DONE` line proves that the report is complete; a file without it is
  still in progress. Orca's escalation still rules liveness (see Liveness,
  restarts, and other repos).

## Disagreement

Allow one fix round, then a fresh judge, then one owner ask. The fresh
judge is a new worker of either agent. Ask the owner only when the judge
cannot decide, and give both positions.

## Quota limits

When an agent reports a usage limit:

1. Stop dispatch to the limited agent. Log it: `python3 <run-goal source>/scripts/orca-ledger.py
   quota --agent <codex|claude> [--reset-at <ISO time from its message>]`.
2. List its accounts: `"$orca" account list --agent <codex|claude> --json`.
3. Each affected review gets exactly one live reviewer. Before you start a
   replacement, confirm with `worker-show` that the limited worker has
   stopped or settled. Then take the first branch that applies, and only
   that one:
   - **A second account the owner added:** run
     `"$orca" account select --agent <codex|claude> --account <id>`. This
     affects only new launches. Start one new review worker of the same
     agent on the same worktree and the same base and head. Do not also
     move the review to the other agent.
   - **No second account:** start one fresh review worker of the other
     agent. When that is the writer's own agent, this is a quota-only
     exception. The writer never reviews itself.
   - **No independent reviewer left:** park the review gate; do not merge.
4. Without a second account, park the limited agent's writing work with the
   reset time from the agent's own message, and schedule its resume. Log
   each parked task with `orca-ledger.py park --task <id> --agent <agent>
   [--reset-at <ISO time>]`, and each restart with `orca-ledger.py resume
   --task <id>`. While parked, the other agent and local models keep the
   unblocked work moving.

## One issue per worker chat

A worker chat that takes issue after issue gets long and compacts many times.
Each worker chat gets one issue. The review findings and red checks of that
issue go back to the same chat, until it has 4 compactions (see below). A new
issue goes to a new worker chat, also when the old one is idle and its context
looks useful.

Put this line in every worker chat brief. Leave it out of a native subagent
brief: a subagent would read the count of the coordinator.

> After each compaction, read your count with the coordinator-compactions command below. At 3 compactions, finish the step in hand, push, and report HANDOFF with what is left. If the command prints unknown, as on Kimi, add one line to the goal log after each compaction and count those lines.

Copy the command from `## Coordinator handoff` into the brief. When a worker
reports HANDOFF, start a fresh worker for what is left. The 12-hour age limit
there is for coordinators only.

A worker that waits for a review or a hosted run cannot report HANDOFF. So
count its compactions before you send its next message. For Claude, count the
lines with `"subtype":"compact_boundary"` in the newest `*.jsonl` that holds its
brief, in its folder under `~/.claude/projects`. The name of that folder is the
path of the workspace, with `-` for each character that is not a letter or a
digit. At 4 or more, do not send the message to that chat. Start a fresh chat in the
same folder with `orca agent launch --worktree path:<folder>` and the agent,
`--model`, `--effort` and stop line of the first launch. Its prompt holds the
first brief, the last words of the old chat and the new message, and says that
the branch and the pull request exist already.

Evidence: in the 14 days to 2026-12-27, sprint worker chats were most of the
chats with 5 or more compactions. Their median was 10 compactions, although
each launch named one issue.

## Coordinator handoff

A chat that runs for days compacts many times, and each compaction drops
detail. **Hand off after 3 compactions, but never before the chat is 12 hours
old.** Then start a fresh chat. This holds for every coordinator, on either
route. The age limit allows at most 2 handoffs a day. An owner who asks for a
handoff gets one at any age. Hand off earlier when the chat cannot continue, or
cannot rebuild its state from the contract and the state file.

The count alone was too eager. In two coordinator chats on 2026-12-24, one
compaction came about every 23 minutes, so a handoff came about every 80
minutes. Each one also makes the owner set the `/goal` again.

After each compaction, read the count and the age:

```sh
# coordinator-compactions: prints this chat's compactions and its age in hours
log=""
if [ -n "${CODEX_THREAD_ID:-}" ]; then
  log="$(find "${CODEX_HOME:-$HOME/.codex}/sessions" -name "rollout-*$CODEX_THREAD_ID.jsonl" 2>/dev/null | head -n 1)"
  mark='"type":"compacted"'
elif [ -n "${CLAUDE_CODE_SESSION_ID:-}" ]; then
  log="$(find "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects" -name "$CLAUDE_CODE_SESSION_ID.jsonl" 2>/dev/null | head -n 1)"
  mark='"subtype":"compact_boundary"'
fi
if [ -n "$log" ]; then
  count="$(grep -cF -- "$mark" "$log" || true)"
  age="$(grep -m 1 -oE '"timestamp":"[^"]+"' "$log" | head -n 1 | cut -d '"' -f 4 |
    jq -rR 'sub("\\.[0-9]+"; "") | (now - fromdateiso8601) / 3600 | floor' 2>/dev/null)"
  echo "compactions=$count age_hours=${age:-unknown}"
else echo unknown; fi
```

On `unknown`, add one line to the goal log after each compaction and count
those lines. When the age is `unknown`, alone or with the count, take it from
the time the chat started or took over.

### Keep the context small

A full context was about 316,000 tokens. The fixed start took about a quarter
of it. Output of `git diff`, `git show` and `git log` took about a sixth, and
other command output about as much. So a coordinator:

- **Reads no large worker patches.** Use `git diff --stat` and
  `git log --oneline -n 20`. A reviewer worker reads the diff and reports the
  findings. Still read the diff of your own edits and of small fix rounds, and
  run the leak check before a push.
- **Caps every command.** Ask for the fields you need (`gh ... --json` with
  `--jq`). Send long output to a file, then search it or read its last lines.
- **Searches long files.** Do not read a handoff detail file or a log whole.
- **Keeps a short state file** next to the goal contract. After a compaction,
  read that file and the contract, not the old handoffs.

### Hand off

With fewer than 3 compactions, or under 12 hours, carry on, unless the owner
asks or the chat meets the earlier-handoff case above. When a handoff is due,
start no new worker. Finish the step in hand. On the native route, subagents
belong to this chat: wait for every running subagent to report before you end.
Then:

1. Write the handoff with the `handoff` skill, and follow its coordinator
   list.
2. Start the fresh chat. Run the `orca-models`
   block first; for a Claude coordinator:
   `"$orca" agent launch --agent claude --model "${plannerModel:?no worker model}" --effort "${plannerEffort:?no worker effort}" --prompt "First run $orca orchestration run-use --id <run id>. Then read <handoff path> and continue as coordinator" --json`.
   A Codex coordinator passes `--agent codex` and no model or effort.
3. The fresh chat's first step, `run-use`, binds the Run to it.
4. Confirm with `"$orca" orchestration run-show --id <run id>` that the new
   chat coordinates the Run. Then stop your own watchers and schedules, and
   end: no dispatch, merge, or release from the old chat.

An active `/goal` stays with the old chat: ask the owner to set it again in
the new one.

With no Orca route, or when the launch fails, save the handoff and give the
owner its path and the one-line prompt for the fresh chat.

## Finished worker chats

Close each worker chat once it has reported **and** its work is saved. Saved
means: `git status --porcelain` in its worktree prints nothing, every commit
is on origin (`git log origin/<branch>..HEAD` prints nothing), and you have
read its report. A research or review worker is saved once you have read and
copied its report. Never commit or push a report only to close a chat. A
worker you still owe a fix round is not finished.

- **Saved:** a supervised worker:
  `"$orca" orchestration worker-release --dispatch <dispatch id>`. A worker
  started with `worktree create` or `agent launch`:
  `"$orca" terminal close --terminal <handle> --tab`.
- **Not saved, or owed a fix round:** keep it open. Orca releases a supervised worker by itself
  about 2 minutes after `worker_done`, so run
  `"$orca" orchestration worker-keep-open --dispatch <dispatch id>` as soon as
  you see either one. Ask a worker with unsaved code to commit and push, check
  again, then release it.
- Close only the chats of workers you started, never the owner's.

Closing a chat keeps its worktree; [Finished worktrees](#finished-worktrees)
removes that.

## Ledger

The Orca route records three numbers in a local file,
`~/.local/state/agentbrew/orca-goals.jsonl`. It holds ids, agents, routes,
and counts, never goal text, and it never leaves the machine. Use
`scripts/orca-ledger.py`:

- At the end of every goal, on either route:
  `orca-ledger.py goal --goal <short id> --route <orca|native> --duration-s N`.
- At wrap-up, count the goal's worktrees that nothing removed and no open PR
  or dirty tree keeps: `orca-ledger.py orphans --goal <short id> --count N`.
- `orca-ledger.py summary [--days 14]` prints the median goal time per
  route, the change in percent, orphaned worktrees, quota hits per agent,
  and the share of parked tasks that resumed.

## Usage in the retro

A goal on the Orca route reports each agent's quota use. Run this block when
you pick the route, and save its output next to the goal contract. Run it
again at the retro. Run it outside the agent sandbox.

```sh
# orca-usage: one line per agent window, with used percent and reset time (UTC)
"$orca" account list --json | jq -r '
  .result.rateLimits | {claude, codex, kimi} | to_entries[]
  | .key as $agent | (.value // {}) as $v
  | [$v | {session, weekly, monthly, fableWeekly} | to_entries[] | select(.value.usedPercent != null)] as $windows
  | if ($windows | length) == 0 then "\($agent): unreadable (\($v.status // "absent"))"
    else $windows[]
      | "\($agent) \(.key): used=\(.value.usedPercent)% resets=\(.value.resetsAt | if . then . / 1000 | floor | todate else "unknown" end) status=\($v.status)"
    end'
```

Put this table in the retro, one row per line of the output:

| Agent and window | Used before | Used after | Resets | Handoff command |
|---|---|---|---|---|

- **Handoff command:** the whole command that moved work off this agent, with
  its real ids. With no handoff, give the command you would run next, from
  [Quota limits](#quota-limits), and mark it `not run`.
- A changed reset time means the window reset. Write `reset`, not a difference.
- Write `unreadable` for a value that Orca does not give. A `status` other than
  `ok` means the number can be old: say so. Never estimate a number.

## Finished worktrees

The coordinator removes finished worktrees itself. It never asks the owner to
close workspaces or agent sessions. One Mac held 200 worktrees and 221 finished
sessions, and 139 of those worktrees held nothing unique: 114 showed as
changed only because npm had rewritten `package-lock.json`.

- **Run the script on every pass and at goal end.** Preview first, then remove:
  `bash <run-goal source>/scripts/orca-worktree-gc.sh --repo <repo> [--repo <repo> ...]`
  and again with `--go`. Pass every repo the goal touched. Run it outside the
  agent sandbox: it removes worktrees.
- **What it removes:** a worktree that is not a main worktree, has no working
  or waiting agent, has no rebase, merge or cherry-pick in progress, sits on a
  branch (a detached HEAD stays), has every commit on origin (or equal to a PR
  head), and has neither its branch nor its HEAD in an open PR. Its only
  changes are the root `package-lock.json` (status ` M`, so the lockfile edit is
  discarded) and rebuildable ignored files (`node_modules` at any depth; `dist`, `build`, caches at the repo top level). Any
  other ignored file, such as `.env.local`, keeps it. With no PR at all it must
  also be idle for 48 hours (`--idle-hours`). Just before each removal it reads
  the agent list again and repeats every check. A heavy-run job or independent
  process rooted inside the worktree keeps it. When every Orca agent recorded
  there is done, an interactive shell can close with the worktree. An agent
  process and its descendants can close only when the agent at the top of that
  process family is at least three hours old. Without an agent record, any
  process keeps the worktree. An unreadable activity check gets one retry. If
  it still fails, the worktree stays and the rest of the pass runs. After
  checking activity, the script checks the files again before removal.
- **Trim build output from retained workers.** Under the Orca workspace root,
  GC trims ignored, untracked `node_modules`, `.venv` and `target` directories
  from worktrees that Orca records as created for orchestration tasks. A legacy
  worker name also qualifies when the Orca record shows a CLI-created worktree
  with a startup agent. It uses the installed `wrap-up` skill's
  trimmer and keeps the worktree, commits, and edits.
  Only workers are eligible for this trim. The whole-worktree removal rules
  above still apply to owner workspaces.
  GC skips the trim during a Git operation, while an agent is working or
  waiting, or when an agent or the top folder changed in the past three hours.
  A build or test process, a process younger than three hours, or a heavy-run
  check in the worktree also prevents trimming.
  If heavy-run is absent, GC treats the queue as empty.
  If the process list or heavy-run queue cannot be read, GC warns once and
  skips the trim for the pass. The finished-worktree checks still run.
  An unreadable or empty Orca worktree list skips trims for that repo.
  Orca records with a newline in the path are ignored.
  A helper whose parent has exited (parent pid 1) is printed as an `orphan`
  line with its pid and name. After 24 hours the script **ignores** it: it no
  longer prevents trimming or removal. A detached agent process and its
  descendants are never ignored. A build that you detach on purpose and that
  runs longer than a day is ignored too.
  A process whose folder cannot be read counts for every path that its command
  names. If it is an agent, GC keeps everything.
  When Orca reports an idle or finished agent, old parked agents and
  interactive shells do not prevent trimming. A resumed worker runs the repo
  setup again to restore its build output.
- **Cache maintenance.** A `--go` pass also runs `uv cache prune` at most once
  per day when uv is installed. A protective `Keep` result from the trimmer
  still allows the prune. Unreadable file lists and index reads count as
  trim failures. If uv cannot take its cache lock, the next pass
  retries. See [uv cache safety](https://docs.astral.sh/uv/concepts/cache/#cache-safety).
- **It fails closed.** When the agent list is unreadable, empty or truncated or
  has a record with no worktree path, a PR list is unreadable, the open PR list is cut, origin cannot be fetched, or an agent points at a
  worktree it cannot map, it removes nothing for that scope and exits 3.
  Report that line. Do not remove by hand to get around it. A cut list of all
  PRs (more than 1000) only warns and keeps any worktree with no PR found.
- **Leftover processes:** `orca worktree rm` can leave a worker's agent and
  helpers running. The same script ends each pass with
  `scripts/stop-leftover-processes.sh`, which lists them in a dry run and stops
  them with `--go`. It stops only your own processes whose working folder is in
  a deleted `~/orca/workspaces/<repo>/<name>` folder, where `<name>` starts with
  `sprint-`, `finish-`, `fin<N>-`, `audit-` or `review-`, and Orca lists no
  session for it. It sends TERM, never KILL, and prints a count. An unreadable
  agent list stops nothing. Run it alone for only this step; `--root` and
  `--pattern` change the folder and the names. If it ever stops a live session,
  run it without `--go` and report it.
- **Never ask the owner to close workspaces or sessions.** When load is high,
  list the top CPU processes (`ps -Ao pcpu,pid,command -r | head`), name the
  real cause (usually running builds and tests), and report what you did.
  Closing finished sessions did not lower the load in the 2026-12-21 check.
- **A worker restores generated lockfile changes before it reports done:**
  `git checkout -- package-lock.json` when it did not mean to change it.
- Its log is `~/.local/state/agentbrew/orca-worktree-gc.log`. Each `trim` row
  records the worktree and the estimated KiB it reclaimed. The goal check:
  `bash <run-goal source>/scripts/orca-worktree-gc.sh --repo <repo> | grep -c '^would rm'`
  prints 5 or fewer after a pass.

## Liveness, restarts, and other repos

- **Another repo:** let `worker-start` place the worker, with the
  `orchestration` skill's placement rules (for example `--worktree
  new-top-level --repo id:<repoId> --name <name>`). Do not create the
  checkout yourself.
- **Liveness:** follow Orca's escalation, not a transcript silence script.
  An `escalation` with `stopReason` means the worker stopped without
  `worker_done`. For `lost`, inspect `worker-show` first: the agent may
  still run. For `exited`, the exit is confirmed: retry it with
  `--retry-of` or report it.
- **Power before a long run:** a Mac that sleeps kills every worker. One
  overnight run died when the laptop slept on battery. Before you start
  workers that run past the screen lock, check `pmset -g batt`. On battery,
  ask the owner to plug in, or keep the Mac awake for the run with
  `caffeinate -i -w <watcher pid>`.
- **Never restart a running worker:** a watchdog timeout, a missing pid, or
  a worker with no live run and no PR is not proof of a stall on this route.
  Read the dispatch with `worker-show` first. Stop, retry, or relaunch only
  on a verified stop (`exited`); a worker Orca still shows as running keeps
  running.
- **Never retry on `unverifiable`:** that liveness does not authorize mail
  or a retry. Report the uncertainty instead.
- **After a session restart:** re-measure from `origin` and list each
  worktree's state, as on the native route. Then read each dispatch's state
  with `worker-show` before you resume anything.

## Tasks (grind, watch-issues)

One shared rule for `grind` and `watch-issues`. Apply it per task, at the
implementation step, before any worker or subagent starts:

1. Pick the route as above: session marker first, then both opt-outs, then
   the CLI.
2. **Native route:** unchanged. Subagents follow the skill's own rules.
3. **Orca route:** use Orca workers when the task has 2 or more independent
   parts, or needs a cross-agent review. A required cross-agent review wins
   over size: a single-file task that needs one gets one Orca review worker.
   Any other small single-file task stays inline.
4. Read-only exploration subagents stay allowed on both routes.

Coverage: only `grind` and `watch-issues` carry this rule. `next-task`
(tasks.md repo) and `ship-it` (dotfiles) do not yet.

Cost: a worker start takes about 10 s and a fresh context. A goal pays it
back with parallel work and a review that does not share the writer's
context.
