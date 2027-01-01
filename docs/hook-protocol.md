# Hook protocol

Agentbrew hooks are deterministic guardrails generated from `hooks/manifest.yaml`
and deployed by `agentbrew sync` to every detected agent with a native hook
surface.

Git checks commit headers through the dotfiles `commit-msg` hook and commitlint.
It reads the first line of the message Git prepares. With repeated `-m`
options or a heredoc, the body cannot override the header. The same check
applies to `git commit -am`, `git -C <path> commit` and editor commits.
Run `bash -c 'source revamp/tests/helpers.bash && check_commit_msg_hook'`
to exercise the dotfiles hook in a scratch repository.

## Source of truth

| Source | Purpose |
|---|---|
| `hooks/manifest.yaml` | Canonical hook IDs, descriptions, event/matcher mapping, script path, tier, verdict, bypass variable, source rule, and target agents. |
| `hooks/checks/` | Deterministic shell checks. |
| `hooks/lib/` | Shared shell helpers for parsing hook stdin and emitting verdicts. |
| `~/.config/agentbrew/hooks-overlay/manifest.yaml` | Optional per-machine overlay. Matching IDs replace canonical hooks. Use `enabled`, `disabled` or `deploy_only` to select how each check runs. |

### Machine hook overlay

If deployment fails, sync keeps an enabled hook registered when its
installed path is a regular file or links to one. Sync warns and leaves
the installed script and any link unchanged.
If a link loops back on itself, sync skips that registration and finishes
the other hooks. Both sync and `status --fix` report the configuration
error and exit with failure. Fix the link and rerun `agentbrew sync --only hooks`.
If an enabled hook has no installed script, sync skips its registration,
continues with the other hooks and exits with an error. Restore the source
script and rerun `agentbrew sync --only hooks`.

If another gate runs a check, put its ID in `deploy_only` in the overlay.
Replace `sample` with an ID from the canonical manifest or an overlay hook.

```yaml
version: 1
deploy_only: [sample]
```

Run `agentbrew sync`. Sync installs and updates `sample.sh` in the hook
scripts directory and keeps it during pruning. It removes any previous
managed registration for that check and leaves it out of the dispatcher.
`agentbrew status` lists the configured IDs. In `--json` output, look for
`deployOnlyHooks`. Drift checks still compare the deployed script with its
source, even when no agent registers it.

**Blocking checks.** `agentbrew sync` and `agentbrew doctor` warn by ID
when `deploy_only` or `disabled` removes a blocking check from agent
registration. Each list gets one warning line. Verify that your gate runs
the check and enforces its result.

- Use `enabled` to register an opt-in hook.
- Use `disabled` to omit a canonical hook and its script. It takes precedence over `enabled`.
- Sync warns about unknown `deploy_only` IDs and skips them. Other hooks
  still update if a release retires or renames a hook.
- If an ID appears in
  `deploy_only` and either other list, remove it from the list you do not want.

The parser rejects malformed manifests during sync so a broken guardrail fails
before it can silently disappear from an agent. When the canonical manifest or
the overlay fails to load, or the canonical manifest cannot be found, hook sync
stops for that run: it keeps every deployed hook and script, and `agentbrew
sync` exits 1 with the manifest error. A missing overlay is fine.

Sync finds `hooks/` in this order: `AGENTBREW_REPO_ROOT`, then the nearest
ancestor of the running CLI that has an `agentbrew` `package.json` and
`hooks/manifest.yaml`, then the current directory. A clone matches at the repo
root. An `npm i -g agentbrew` install matches at the package root, because the
package ships `hooks/` (without the `.test.sh` fixtures) and `templates/rules/`
through the `files` list in `package.json`. The real-e2e scenario
`real-e2e/scenarios/us01-us21-npm-package-hooks.test.ts` packs the repo, installs the
tarball globally into a scratch prefix, and checks that the hook entries and
catalog `.mdc` rules match a clone. `scripts/install-e2e-if-needed.sh` runs it
when `package.json`, the manifest, or the template rules change.

## Manifest schema

To opt into early Codex reset notices, install `quota-sprint` and add
`reset-watch` to the machine overlay's `enabled` list. At Claude Code and
Codex session start it shows a cached announcement less than 24 hours old. When the cache
is missing or six hours old, it refreshes in the background for the next
session. This sends public GET requests to codex-resets.com. Account
readings stay local. Set `HOOK_BYPASS_RESET_WATCH=1` to skip it. Sessions with
`ORCA_WORKER_ID` or `AGENTBREW_WORKER` skip it. Ordinary Orca sessions,
including workers without a distinct marker, can receive the notice.
See [Announced early resets](../skill-plugins/workflow/quota-sprint/SKILL.md#announced-early-resets).

Sync enables `session-entry-context` by default for Claude Code and Codex.
It runs as a separate command so it has its own startup budget.
The hook runs the installed
`~/.config/agentbrew/scripts/load-project-context.sh` at the repository root.
It adds a document list and a reminder to use the configured memory tools.
When guide names link to the same file, only the first name in reading order appears.
Once the list is full, the helper counts remaining names without comparing files.
The agent performs recall through those tools. The interpreter
starts with an isolated environment before any modules load. This hook uses
Perl and skips the shared endpoint PATH bootstrap. The helper
gets a fixed system tool path, with an installed macOS toolchain Git preferred
over the system launcher, and a bounded lifetime. Missing helpers,
non-repositories, malformed events, and timed-out helpers produce no context.
The deadline is 0.75 seconds. Only test fixtures may lengthen it, with
`SESSION_ENTRY_CONTEXT_DEADLINE_SECONDS` (a number above 0 and up to 30; any
other value keeps 0.75). Fixtures check the output with a long deadline, so a
busy machine cannot fail them, and check the timeout cases separately.
The hook keeps the memory reminder and reading rules first. It adds complete
document entries until the next one would exceed 384 characters. Run the listed
helper for the full list. Output JSON stays within 2,048 bytes.

When the repo's rules are over Codex's `project_doc_max_bytes`, alone or with
`~/.codex/AGENTS.md`, one more line gives the size, the limit and the repair.
It does not count toward the 384 characters. It costs file size checks and one
read of `~/.codex/config.toml`
([repair steps](measure-context-budget.md#keep-repo-rules-under-the-codex-limit)).
The capture file belongs to one hook
invocation and is removed when the capture closes; no persistent state is kept.
Run `agentbrew sync` and start a new session. For Codex, review the hook in
`/hooks` and trust it before use. For agents without this hook, run
`bash ~/.config/agentbrew/scripts/load-project-context.sh` at the repo root.
To disable the hook, add `session-entry-context` under `disabled:` in the
machine overlay and sync again.

```yaml
version: 1
disabled:
  - optional-canonical-hook-id
enabled:
  - optional-opt-in-hook-id
hooks:
  - id: code-no-timestamps
    description: Reject timestamp comments in source code
    event: PreToolUse
    matcher: Write|Edit
    script: checks/code-no-timestamps.sh
    tier: deterministic
    verdict: block
    bypassEnvVar: HOOK_BYPASS_CODE_NO_TIMESTAMPS
    sourceRule: docs/shared-rules.md "Verification"
    agents: [claude-code]
```

Required fields per hook:

- `id`: stable kebab-case hook ID. Also names the deployed script copy.
- `description`: human-readable summary for review/debugging.
- `event`: one Claude Code lifecycle event name. A script that serves several
  events gets one entry per event, each with its own ID (the `perf-record`
  hooks do this).
- `script`: path relative to `hooks/`.
- `tier`: `deterministic` or `local-judge`. Local judges run only on selected events and warn on the result.
- An unknown `event`, `tier`, `verdict` or manifest `version` stops hook sync. The error names the CLI in use
  and the update step, because a CLI built before a new value was added cannot read it.
- `verdict`: `allow`, `block`, `warn`, or `mutate`. Use `allow` for a hook that only records or schedules work and never warns, such as `perf-record`.

Optional fields:

- `matcher`: agent-native matcher for the event.
- `bypassEnvVar` names the environment variable the script must check.
  If omitted, prefix the uppercase hook ID with `HOOK_BYPASS_` and replace
  hyphens with underscores. Set the default variable to `1` in the agent's
  environment to skip the hook. For example, `HOOK_BYPASS_PR_MERGE_PREFLIGHT=1`
  skips the GitHub lookup. For SessionStart hooks, set it before starting
  the session. Use `bypassEnvVar: none` for a hook that must always run
  when enabled, such as `no-commit-no-verify`.
- `sourceRule`: advisory rule that the hook enforces.
- `agents`: target agent names. Omit or use an empty list to deploy to every
  detected hook-capable target.
- `async`: set `true` to let Claude Code run the hook in the background, so
  the tool call does not wait for it. Use it only for hooks that record data
  and never block, such as `perf-record`.
- `isolate`: set `true` to keep the hook out of the [hook dispatcher](#hook-dispatcher).
  It runs as its own command in its own process. Use it for a script that
  reads `$0`, starts itself again, or must not share a process with other
  checks. `memory-sync-projects-session-end` does this. The ID `dispatch` is
  reserved for the dispatcher's own script.
  The memory sync hook creates a marker for each run. After 900 seconds,
  the next session end can reclaim the lock if it finds no live sync.
  If the process exists but `ps` cannot read its command, the hook keeps
  the lock. A separate guard folder serializes lock acquisition. The hook
  can remove a guard after 60 seconds to recover from a crash.

  **Limit for suspended processes.** The guard covers acquisition only.
  Two syncs can overlap in either of these cases.

  - A background worker pauses after checking its marker but before writing
    its process ID. If another hook reclaims the lock while the marker is
    empty, the worker can resume and recreate its marker in the new lock.
  - Two hooks see the same expired guard. One removes it and a new hook
    takes the guard. The other cleanup can then remove the new guard
    because it checks only the folder name at removal time.
- `defaultEnabled`: set `false` to make the hook opt-in. Its script still
  deploys, but sync wires it into agent hooks files only on machines whose
  overlay lists the ID under `enabled:`. The PreToolUse:Bash hooks and
  `context-budget-measure` ship this way.

State hooks (from `state.yaml` / Agentfile) and manifest hooks merge per hook,
not per group. Hooks that share an event and matcher land in one group, with
state hooks first. A manifest hook is dropped only when a state hook has the
same event, matcher, and command.

## Local chat draft checks

Enable the draft judges below for Bash and MCP. Recognized chat drafts
now skip the model judge. Local rules check wording, promises and status.
The hook checks literal `chat` and `slack` commands with `draft`, `draft save`,
`save-draft`, `send`, `post` or `reply` and `-m`, `--message` or `--text`.
On the `chat`, `slack` and `claude_ai_Slack` MCP servers, it checks tools such as
`send_message`, `slack_send_message_draft`, `save_draft`, `create_draft`,
`update_draft` and `draft_message`.
Other matched MCP calls can only warn.

A status report with a matching active work check or a missing required
mention blocks the call with exit 2. Timing advice, wording advice and
checker errors let the call proceed.
The caller sees the word or sentence to review. The decision log records
only a fixed reason. The shell limits below still apply.

The wording check skips fenced code. Split sentences over 25 words.
Explain capitalized abbreviations of at least
three letters on first use, as in “queue response time (QRT)”.
Replace jargon using [the glossary](../hooks/lib/draft-glossary.json).
An overlay can set `AGENTBREW_DRAFT_GLOSSARY` to a local JSON file path.
Use an object such as `{"move the needle":"make progress"}`.
Its literal terms extend or replace the defaults without regard to case.
Set a common short form to `null`, as in `{"API":null}`, to skip the explanation.

Give a promise a time or trigger in the same sentence. If the checker misses
a valid time, you can keep the draft as written.
For example, write “I'll post after the tests pass” or “We will update by Friday”.
The check recognizes first-person promises with “will” or “’ll”.
It accepts dates, times, durations such as “within two hours” and triggers
that start with “when”, “once”, “if” or “after”.

### Require a mention for a chat recipient

Set `AGENTBREW_DRAFT_MENTIONS` in the hook environment. It applies to
every draft in the session that inherits this setting.
List only people who must receive a notification. Use local values for names
and IDs. The CLI and MCP use the same tool keys.

```json
{"slack":{"format":"<@{id}>","notify":{"Sam":"u1"}}}
```

The judge holds “Sam, please review” until the draft includes `<@u1>`.
It matches whole names without regard to case. It ignores quoted lines,
code, links, addresses, package paths and tags when looking for names.
An invalid mention setting gives advice only after the status check.
A matching active work check still blocks the call.
Set a separate `chat` entry for another format such as `@[{id}]`. A tool without a format skips this check.

### Hold a status report while work runs

Set `AGENTBREW_DRAFT_CHECKS` to a JSON list in the hook environment.
It defaults to `[]`. Give each entry a literal topic and either a process ID
or an absolute path to a local JSON status file.

```json
[{"topic":"export","pid":12345},{"topic":"build","file":"/tmp/example-run.json"}]
```

Use a topic that identifies the work, such as a run number.
Have the job or watcher refresh its file before drafting.
For example, save the output of `gh run view RUN_ID --json status`.
The hook makes no network requests. It cannot detect stale snapshots.
Remove process IDs when jobs end to avoid reuse.

A statement such as “The build passed” waits while the matching run is
queued, waiting, requested, pending, running, open or `in_progress`.
Use `completed`, `success`, `failed`, `cancelled`, `closed` or `done` for a final state.
Missing or unknown states give a warning. Refresh the file before reporting.
A promise in the same sentence does not cancel the status check.
In a promise sentence, a clause after when, once, after or if is not a claim.
This applies only without a past word such as was, passed or merged.
For example, “The build passed and I will deploy after lunch” waits while
the build runs. “I will update the build” gets timing advice only.
Questions and reports about other topics pass this check.

## Local-model judges

Claude Code can use Ollama to check long Stop replies, questions from
`AskUserQuestion`, and GitHub posts. Short replies skip the
model. Edit calls and ordinary Bash commands skip it too. Draft checks cover
literal `gh pr comment`, `gh issue comment`, and `gh pr review` bodies and
supported MCP comments and reviews. If a compound Bash command
uses a relative body file, the hook skips it because the posting command can
run in a different directory. The draft hook reads one posting command at a
time and skips calls with multiple posts or shell syntax it cannot resolve.
Leading environment assignments and literal output redirects preserve the draft.
A Bash command with a post keyword but no posting command, such as `echo comment`,
logs `not a post-as-user command` in both the native front and the script.

The judges never send a closed code fence to the model. It holds quoted tool
output, which is data and must not steer the verdict. The model reads
`[quoted output omitted]` in its place. An unclosed fence stays as written.

Enable the hooks in `~/.config/agentbrew/hooks-overlay/manifest.yaml`. Add these
IDs to the existing `enabled:` list:

```yaml
enabled:
  - judge-plain-language-stop
  - judge-ask-full-context
  - judge-draft-as-user
  - judge-draft-as-user-mcp
```

On your Mac, follow the [Ollama local-only setup](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features).
Install `qwen3:4b` and run `agentbrew sync --only hooks`. The hooks connect to
`http://127.0.0.1:11434` by default. Set `AGENTBREW_JUDGE_OLLAMA_URL` for a
different loopback port and `AGENTBREW_JUDGE_MODEL` to select a local model.
See [Ollama structured outputs](https://docs.ollama.com/capabilities/structured-outputs)
and the [Claude Code hook reference](https://code.claude.com/docs/en/hooks).

Before sending judged text, the runner checks model metadata through Ollama's
`/api/show` endpoint. It skips remote models and models it cannot verify.
PreToolUse warnings add context to Claude. Stop warnings go to stderr.
Model warnings preserve exit status 0. The model check and verdict share a
3-second deadline. If either request fails, the hook lets the action continue. The
`judge-perf/YYYY-MM.jsonl` log under `${XDG_STATE_HOME:-$HOME/.local/state}/agentbrew`
records the model, outcome and latency in milliseconds. Set
`AGENTBREW_JUDGE_PERF_LOG=0` to turn it off.

Run `heavy-run node scripts/eval-local-judges.mjs` to replay synthetic
verdicts and check the hook wiring. Run the same command with
`--live --model qwen3:4b` to measure model accuracy, false alarms and
median latency per judge. Require at least 90% accuracy, at most 10% false
alarms and a median of at most 2 seconds. If accuracy is below 80%, try
`qwen3:8b`. If that also scores below 80%, keep the model hooks disabled
and use deterministic checks.

## Sync targets

`agentbrew sync` writes only to detected agents. The current Phase 0 targets are:

| Agent | Output path | Format |
|---|---|---|
| Claude Code | `~/.claude/settings.json` under the `hooks` key | Claude settings wrapper |

Agentbrew tracks managed hook keys per agent in `manifest.json` so stale managed
entries can be pruned without deleting user-authored hooks in another agent's
format.

Sync copies each hook script to `~/.claude/codeassist/hooks-scripts/<id>.sh`.
It runs `bash -n` on a script only when the deployed copy would change, so a
repeat sync starts no syntax-check process.
It lists the IDs it deployed in `.agentbrew-deployed-hooks.json`.
Pruning can remove a stale, listed script or a known retired verifier only
after sync reads the known settings files and finds no reference to it.
The scan includes agent hook files even for undetected agents, project
settings in the current directory and its parents, local Claude managed
settings and state hook commands. If a settings file cannot be read, sync
keeps every deployed script. Sync reports untracked scripts that have no known
reference and leaves them in place.

### Orca's hook entries

Orca (a multi-agent IDE) adds its own status hooks to
`~/.claude/settings.json` and `~/.codex/hooks.json`. Orca owns these
entries. Sync treats them as foreign (`src/sync/orca-hooks.ts`).

Sync recognizes the Codex wrapper marker `: orca-agent-hook-form=N;` and
the Claude wrapper when its shell branch runs
`/bin/sh "${HOME-}/.orca/agent-hooks/claude-hook.sh"`. It also recognizes a
direct script command under the current home folder's `.orca/agent-hooks/`
or `Library/Application Support/orca/`, or under
`Orca.app/Contents/Resources/`. Quoted script paths can contain spaces.

Sync keeps the existing Orca entries and their order. New managed groups
go at the end of an event. New handlers in a shared group go after an
Orca handler if adding them earlier would shift it.

- Replacing an earlier managed group or handler in place keeps Orca's
  index. Removing one can shift the index. Codex records hook trust by
  group and handler index, so a shifted entry can require approval again.
- With an older manifest that records keys but not hooks, sync keeps a
  person's hook that shares a key with an agentbrew hook already in the
  file. It removes such a sibling only when the sibling runs a script from
  the deploy folder.
- Ownership is decided once, Orca first, and the diff and the merge use the
  same decision. A desired hook with the same command as an Orca hook stays
  Orca's: sync keeps it with its fields (for example `timeout`) and adds no
  copy.
- Sync warns once when a script selected by a known Unix hook command
  is missing. The supported Codex wrapper checks its root script when
  both the pane key and `ORCA_AGENT_HOOK_ROOT` are set. It checks the home
  script when the root is unset and both the pane key and hook port are
  set. Sync skips script checks for unfamiliar wrappers and Windows
  `.cmd` scripts. Use `--verbose` to see paths skipped because sync
  could not confirm the active branch.
- When an Orca entry repeats in one event, sync keeps both copies and warns
  once per run. Home spelling and quotes do not make two copies different.
- Drift and doctor check only agentbrew's own hooks, so stale or repeated
  Orca entries never show there.

The scratch-home tests replay the standalone Orca groups in the Claude
and Codex fixtures. They cover a refresh in place and the addition of a
missing group. After the files converge, sync and its dry run report no
further changes.

## Runtime contract

The `no-destructive-commands` check reads each literal Bash command in
a chain, including commands after `&&`, `||`, `;`, `|`, and newlines.
It skips leading variable assignments and the wrappers `sudo`, `command`,
`env`, and `exec`. For example, it blocks `cd repo && git stash drop`
and allows `cd repo && git stash list`. Quoted separators, comments,
and here-document bodies do not start new commands.

It refuses `git stash drop`, `git stash clear`,
`gh repo delete`, and `gh pr merge` with the administrator option enabled.
Git shares stashes across linked worktrees. The check uses Python 3 to
read literal command words and arguments without executing them. Ordinary
merges and read-only GitHub operations stay available. The check does
not resolve shell expansions or interpret scripts passed as arguments.
The GitHub CLI check leaves commands with redirections alone.

Use `npm pack --dry-run` to inspect the package. The hook refuses a
direct `npm publish`, including when it has a dry-run option.
The owner publishes through the [documented release process](ci.md).
The npm check applies when `publish` immediately follows the executable.

The same opt-in check covers direct recursive forced deletion. It
checks each destination at observation time and allows verified
descendants of system temporary folders or the owned session scratch
folder. Roots, relative paths, links and other unverified operands refuse.
This checks the named operand path. The recursive traversal itself
still depends on the filesystem at execution time. The plain
temporary-variable form assumes the hook and Bash tool share the
same verified `TMPDIR`. An absolute path does not depend on that variable.

Add `no-destructive-commands` to `enabled:` in the hooks overlay and run
`agentbrew sync` to turn on the check.

`banned-items` is an opt-in Claude Code `PreToolUse` check. Add it to
`enabled:` in the hooks overlay and run `agentbrew sync`. Other agents can
run the same script with a compatible tool payload. It needs Bash and Python 3.

The [denylist](../hooks/lib/banned-items.tsv) ships with the hook helpers.
Each row gives the command or config scope, the match, and the fix. The check
covers literal installs, HTTP client destinations, scoped config entries,
new GitHub tasks explicitly scoped to the frozen agent by label or title
prefix, direct Chrome launches missing either keychain isolation flag,
inline AppleScript keyboard or activation commands, and git installs missing
`--ref`. It checks the incoming text on `Write` and `Edit` for the listed
config paths. It leaves prose, test fixtures, and shell here-document bodies
alone. It does not interpret script files, evaluate shell variables, or read
other files named in tool input.

The decision log records `banned-items`, the verdict, and the matching row
ID for a block. It omits the input command and file contents. Use the
[report-only setting](#report-only-week) to count would-block decisions before
enforcing the rule. `HOOK_BYPASS_BANNED_ITEMS=1` in the hook environment
bypasses this check.

`pr-merge-preflight` is an opt-in Claude Code check for a direct Bash
merge on github.com. Put the PR number first and use
`--repo github.com/OWNER/REPO`, or put its full HTTPS PR URL first.
Supply the full head commit with
`--match-head-commit`. The check reads GitHub once and stops the merge
when the head changed, the PR is unready, or the checks are incomplete.
One `2>&1` at the end of the command is accepted. A quoted heredoc that feeds
`git commit -F -` is the commit message, so a merge command in it is data.
The PR hooks recognize a repository flag before `pr` as well as after the
action. Merge preflight still requires an explicit `github.com` target and
the expected head SHA. CI polling with `pr checks --watch` remains blocked
when a repository flag precedes `pr`.

Add `pr-merge-preflight` to `enabled:` in the hooks overlay to include
it at the next sync. GitHub still enforces the repository's branch rules.

Hook scripts read the agent's hook payload from stdin as JSON. The common Claude
Code shape is:

```json
{
  "session_id": "abc123",
  "transcript_path": "/path/to/transcript.jsonl",
  "tool_name": "Edit",
  "tool_input": {
    "file_path": "/path/to/file",
    "old_string": "...",
    "new_string": "..."
  },
  "hook_event_name": "PreToolUse"
}
```

Scripts must tolerate missing fields and unknown extra fields because agent hook
schemas evolve independently.

A hook that reads the session file reads only rows of the type `user` and
`assistant` for messages. Claude Code also writes copies of messages as
`api-request-blob` rows, so a reader of every row counts one call twice. In jq,
`include "transcript-rows"` and use `blocks` or `turn_row`. Pass
`-L "$__HOOK_LIB_DIR"` to jq.

Use Bash parameter expansion for startup paths and `read_hook_stdin` for
the JSON payload. This saves external launches on hosts with slow process
startup. Run jq filters through `hook_jq` in `stdin-json.sh`. It uses
an executable `DOTFILES_JQ` when set and looks on PATH otherwise.
If neither is available after endpoint setup, the library prints installation
instructions to stderr. It reads the top-level event name with `hook_python`
only on this error path. It exits 2 for `PreToolUse` or an unreadable event.
Other events, including `Stop` and `UserPromptSubmit`, exit 0 with the same hint.
`npm run lint:security` checks production hook scripts for bare jq calls.
Run Python helpers through `hook_python` in `stdin-json.sh`.
It uses an explicit `HOOK_PYTHON` override first, then an installed macOS
developer toolchain, then Python on `PATH`. It passes `-I` in each case.
The task edit check uses system Python for executable filtering before it
accepts tools from `PATH`.
`json_get` in `stdin-json.sh` returns empty for a missing path or bad JSON,
so the hook allows the call. When `jq` exits 126 or higher (it did not start,
or memory pressure killed it), `json_get` runs it once more. Only a successful attempt returns output, so a
killed process cannot add a partial value to the retry. Without that
retry, a hook skips its check with no error. When both attempts fail this
way, `json_get` prints a `json_get ERROR` line to stderr and returns the
`jq` exit status, never a false empty value. `json_get_default` and
`json_has` pass that status on. To test this, override `hook_jq`
after you source `stdin-json.sh`. The endpoint bootstrap reuses absolute
executable paths in `DOTFILES_JQ`, `DOTFILES_FIND`, `DOTFILES_PYTHON3` and
`DOTFILES_PYTHON3_13`. The jq path must end in `/jq`.
When logging loads it again in the same shell,
it skips setup if PATH is unchanged and all those programs still exist.
An exported marker alone cannot skip setup.
The managed command hook default is 15 seconds. Codex SessionEnd and
Interrupt keep their three-second limit.

Hooks that check `gh pr` commands use `hooks/lib/gh-pr-body-from-command.sh`.
`gh_in_command_position` matches `gh pr create` only where a command starts
(line start, after `;`, `&`, `|`, `(`, or `$(`, with optional `VAR=value`
prefixes). Global flags such as `-R owner/repo`, `-Rowner/repo`, `-R=owner/repo`,
`--repo owner/repo`, `--repo=owner/repo`, and other `--flag[=value]` tokens may
sit between `gh` and `pr` (or `issue`), or between `pr` and its action;
`GH_GLOBAL_FLAGS_RE` matches them for command-position checks, `--body-file`
lookup, and the owner-review Stop hook. The shared temp guard uses the same
file argument lookup with a command-position check before it classifies the
path. The existing body lookup also finds wrapped calls such as `timeout 60 gh`
and `env X=1 gh`.
An `echo` or a Python string that mentions `gh pr create` does not match. Every
`gh-pr-*` hook reads the body through this file; do not copy a `--body-file`
parser into a hook. `gh_pr_body_file` finds a readable
`--body-file` or `-F` (quoted, unquoted, or `=`). It resolves `$TMPDIR/` and
`$HOME/` outside single quotes and `~/` in unquoted paths. `gh_pr_body_or_file` returns that
file, else the inline body with `\n` expanded. The inline body is `--body`,
`--body=TEXT`, `-b TEXT` or `-bTEXT`, read as one shell word, so a multi-line
value keeps its first line. `gh_pr_body_text` returns the file, else the raw
inline body. For a multi-line `--body`, both can fall back to the whole
command. Both prefer text from a preceding literal
`cat > body.md <<'EOF'` write to the named body file in the same shell
command. The write can put the output redirect after the heredoc redirect.
The hooks match quoted or unquoted literal paths and use the last matching
write before the PR call. They inspect the text without running `cat` or
writing the file.

The Docs and validation checks read body files and heredocs as written.
A Windows path such as `C:\config` leaves later headings intact. The checks
expand literal `\n` only when reading escaped inline body text.

The PR body hooks ignore commands and flags in heredoc text. For example,
writing a script with `cat > release.sh <<'EOF'` can include a line that
starts with `gh pr create`. When `gh pr create` or `gh pr edit` reads a
heredoc with `--body-file -`, the hooks check the supplied text as the PR
body. An example `--body "hi"` inside that text cannot replace it. The
`--body "$(cat <<'EOF' …)"` form also returns just the heredoc text.

For `--body "$(cat body.md)"`, read the file relative to the hook's working
directory. An absolute path also works. Read only a simple, literal path.
Never execute the command. If the file is unavailable or the double-quoted
body starts with another expansion such as `$BODY`, skip checks that need
the body. Keep checking the diff for required skill evals. Single quotes
preserve literal text, so `--body '$BODY'` still gets checked.

## Verdict contract

| Verdict | Exit / stdout / stderr |
|---|---|
| Allow | Exit `0` with empty stdout. |
| Warn | Exit `0`. Send the hint as context on supported events. Keep stderr for diagnostics. |
| Block | Exit `2` and print a concise, actionable explanation to stderr. |
| Mutate | Exit `0` with agent-supported rewrite JSON on stdout. Only use on events whose host supports mutation. |

The manifest `verdict` names what the script itself emits. A hook that only
detects text that another tool rewrites later declares `warn`, not `mutate`.
The attribution hooks work this way: the dotfiles `gh` wrapper and
`commit-msg` hook do the strip. The pre-tool commit hook checks the start of
each literal `-m` or `--message` value and still checks multiline messages.
The shared helper
`hooks/lib/strip-agent-attribution.sh` puts the agent footer before a
trailing git trailer block (`Task:`, `Signed-off-by:`), because git reads
trailers only from the last paragraph. To check trailers like `git log` does,
run `git interpret-trailers --parse --no-divider`: without the flag, git
stops at the footer's `---` line and misses them. `src/hooks/manifest.test.ts` checks that each
script can emit its declared verdict: `block` needs `verdict_block` or a
`"decision":"block"` line, `warn` needs `verdict_warn` or added context,
`mutate` needs `verdict_mutate`, and an `allow` script calls none of them.

Blocking messages must tell the agent exactly how to retry successfully. Do not
print secrets, full environment dumps, or unrelated transcript contents.

Claude Code hides stderr from the agent when a hook exits `0`.
Set `HOOK_EVENT_NAME` from the input before calling `verdict_warn`.
For `PreToolUse`, `PostToolUse`, `UserPromptSubmit` and `SessionStart`,
the helper also writes a JSON object like this to stdout:

```json
{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"[hook example WARN] Check the edit."}}
```

The event name must match the input. The warning leaves permission decisions
to the host. Keep stdout empty on `Stop` because
[adding context continues the turn](https://code.claude.com/docs/en/hooks#stop-decision-control).
For missing or unsupported events, or if JSON encoding fails, the warning
still reaches stderr and the helper attempts to log the decision.

## Stop block limit

A Stop block starts another turn. A hook that cannot be satisfied would do
that without end, so each hook below stops at three blocks for one open point.
The fourth Stop goes through. The person sees a `Stop limit reached`
warning (`systemMessage`), and the decision log gets a `warn` row that
starts with `gave up`. The hosted gate still stops a bad merge.

| Hook | One open point | What starts a new count |
|---|---|---|
| `verify-before-completion` | code edits with no passed check | a new code edit |
| `a-pr-is-not-ready` | one PR, one problem (failing, behind, conflicts), one head commit | a push, another problem or another PR |
| `goal-retro-before-stop` | an unfinished retro | a passing retro or a new goal |

`goal-retro-before-stop` reminds once for unchanged evidence. It warns
and allows on a repeat. Changes to the contract, retro or missing items
can trigger another reminder, up to three blocks per goal. A passing
retro clears the count so a skill used later can open a new point.

`verdict_stop_block` in `hooks/lib/verdict.sh` counts the blocks of the
first two hooks. It keeps one small file per chat and hook under
`~/.local/state/agentbrew/stop-limit` (`HOOK_STOP_LIMIT_DIR` overrides it)
and removes files older than 14 days. When it cannot write the file, it
blocks only the first Stop of a continuation. It reads the
`stop_hook_active` flag from the JSON payload, including formatted JSON. In these
two hooks, a [report-only week](#report-only-week) does not use up the
limit. `goal-retro-before-stop` keeps its own counter in the goal state
folder, and that counter also runs in a report-only week. A new Stop hook
that can block more than once should use the helper.

## Decision log

Each verdict helper calls `log_decision` in `hooks/lib/log-decision.sh`. It
appends one JSON line to `~/.cache/agentbrew/hook-decisions.jsonl`.

- The first write of a UTC day moves a log that starts on an earlier day to
  `hook-decisions.<today>.jsonl`. A size check at or above 90 MB moves the
  live log to `hook-decisions.<today>.<part>.jsonl`. The shell samples about
  one in 50 same-day writes, so the file can briefly exceed 90 MB. Each rotation
  deletes archives last written more than 30 days ago. Metrics, hook observation,
  and false-block reports open the live log before listing both archive forms.
  They reopen the live path after listing and stream each file identity once.
  Metrics applies its time window to each row. `hook-false-blocks.sh ready`
  exits `2` for a week that starts before the first fully retained UTC day.
- `HOOK_DECISIONS_LOG` overrides the log path.
  `scripts/run-hook-fixtures.sh` and `scripts/verify-changed.sh` point it
  at a temp file.
- Without it, a check run from a source checkout writes no row. So a fixture
  that you run directly cannot add fake chats. The logger knows a checkout by
  the `checks` folder beside `lib`; a deployed tree has none.
- A row gets `sessionId` from `HOOK_SESSION_ID`, or from `.session_id` in
  the hook's `INPUT` variable. Name the stdin variable `INPUT` in new hooks.
- A `block` or `would-block` row can include `placeId`. The successful
  `chat-facts` Stop row also records the place. Other allow rows skip lookup.
  Both [Claude Code](https://code.claude.com/docs/en/hooks)
  and [Codex](https://developers.openai.com/codex/hooks/) supply `tool_use_id`
  on tool events, including calls refused at the deadline. IDs use ASCII letters,
  digits, underscores and hyphens, up to 256 characters. The logger omits
  session IDs with control characters. Stop reads only the last 64 KiB and uses
  the last Claude tool result's `tool_use_id` or Codex call output's `call_id`.
  A new user message clears the previous result. Only the ID is copied.
  Missing files and incomplete records need no repair.
  See [how the judge uses the ID](../revamp/METRICS.md#hook-false-blocks).
- `agentbrew metrics` counts only rows with a `sessionId`. Rows from older
  hooks or fixture runs without one are skipped.
- A hook test that reads its rows must set `HOOK_DECISIONS_LOG`. The
  goal-wait fixture keeps its log beside its scratch state and clears
  the inherited `HOOK_SESSION_ID`. Its synthetic blocks stay out of
  chat counts even when a caller exports a log path.
- The log is best effort. A verdict helper prints its message before it
  writes the row. The logger creates missing parent directories on demand.
  If the path is unusable, the verdict keeps its original message and exit
  code. The failed append adds no shell error to stderr. `log_decision`
  itself returns `0`, so a hook that calls it directly under `set -e` keeps
  running.

## Report-only week

A hook can run for a set time without blocking, so its false blocks can be
counted before it is ported (agentbrew#1675).

- `verdict_block` reads `~/.config/agentbrew/hook-report-only.tsv`
  (`HOOK_REPORT_ONLY_FILE` overrides the path). Its columns are `hook`,
  `since` and `until`, tab-separated, with UTC days as `YYYY-MM-DD`.
- When the hook has a row and today is inside `since`..`until`, the helper
  logs the decision `would-block` and exits `0`. The call runs.
- A missing, unreadable or malformed file changes nothing: the hook blocks.
  The hook blocks again by itself the day after `until`.
- Only a block made through `verdict_block` can be report-only. A hook that
  prints its own `decision: "block"` JSON must first run
  `__verdict_report_only "$HOOK_ID" && verdict_block ...`, as
  `retry-failed-before-stop` and `perf-task-review` do.
  `hooks/lib/verdict.test.sh` fails a check script that does not.
- `scripts/run-hook-fixtures.sh` and `scripts/verify-changed.sh` set
  `HOOK_REPORT_ONLY_FILE=/dev/null`, so a week on your machine cannot turn a
  fixture block into a pass. A hook test you run directly should do the same.
- Start a week, mark its rows and read the counts with
  `revamp/hook-false-blocks.sh`; see `revamp/METRICS.md` "Hook false blocks".
  A hook in its week lets every call run, so start one for a hook that guards
  data or secrets only when the owner says yes.

## Skill names

When enabled, `skill-names-user-facing-verbs` blocks a Write or Edit that
sets the `name:` field in `SKILL.md` to a name containing the whole term
`workspace-bridge` or `domain-jargon`. For example, `workspace-bridge-mod`
is blocked and `configure-workspace` is allowed. Set
`SKILL_NAMES_JARGON_TERMS` to add terms separated by `|`. The defaults
still apply. The block message names the first matching term, even when the
name repeats flagged terms enough to fill a shell pipe.

## Skill-scoped limits

Enable `skill-scoped-limits` in the hook overlay and run `agentbrew sync`.
This Claude Code hook checks the last `Skill` tool call in the session
transcript. A new skill replaces the previous scope. A failed invocation
leaves the previous scope active. It reads the personal skill first, then
checks project and parent skill folders. Skill symlinks work as usual.

Use a JSON array on one line in YAML frontmatter:

```yaml
limits: ["read-only", "no-questions-when-unattended", "no-installs"]
```

- `read-only` blocks file editing tools. The hook also recognizes bare
  edit tool names in the single-line `disallowed-tools` list. Use that
  native field for Claude Code's own turn-scoped protection.
- `no-questions-when-unattended` blocks `AskUserQuestion` when a launcher
  sets `AGENTBREW_UNATTENDED=1` or Claude reports an SDK entrypoint.
- `no-installs` blocks common package-manager install commands.

Once enabled, the same hook checks Bash even with no active skill. It
blocks `--watch`, foreground `npm run dev`, and direct credential output
from commands such as `gh auth token`, `printenv`, and `echo "$API_KEY"`.
Use Bash's `run_in_background` for dev servers. The hook logs fixed
verdict reasons to `hook-decisions.jsonl` without copying command or
transcript text.

The scope heuristic covers plain local skills with a recorded `Skill`
tool call and an accessible `SKILL.md`. It does not infer slash-only,
plugin, managed, or cloud skill activations. Skill prose still applies
on agents without this transcript format. The shell checks catch direct
mistakes. Use agent permissions for enforcement across shell scripts,
MCP tools, or skills Claude Code loads from other locations. See the
[Claude Code skills reference](https://code.claude.com/docs/en/skills).

Run `bash hooks/checks/skill-scoped-limits.test.sh` for synthetic coverage.
For a live sample, compare `ev:"attempt"` rows from `perf-record` with
their completion rows using `sid` and `id`. For edit and question rows,
look up the preceding Skill row and known launch mode. Count completed
restricted calls separately from attempts that the hook blocked.

## Home-folder searches

`no-home-crawl` (PreToolUse on Bash, Grep, and Glob; opt-in) blocks a
recursive search whose root is too broad. It checks `rg`, `grep -r`/`-R`,
`ag`, `ug`/`ugrep`, `fd`, `find`, the Grep tool, and the Glob tool with a
`**` pattern. It blocks these roots: `$HOME`, `~/Library`,
`~/Library/Application Support`, and `/`.

- Root: the path argument (or `--search-path`/`--base-directory`), else the
  session `cwd`. An earlier `cd <dir> &&` or `pushd <dir> &&` moves it.
- Redirects such as `2>/dev/null`, `> out.txt`, and `2>&1` are not paths,
  so `rg foo 2>/dev/null` from `$HOME` still blocks.
- It sees through wrappers (`sudo -u`, `timeout`, `nice -n`, `stdbuf`,
  `caffeinate`, `env`) and checks `bash -c`/`zsh -lc` and `eval` strings.
- Why: a home-wide search runs for many minutes, and macOS Spotlight and
  the file-provider importers re-read every file it touches.
- Allowed: a narrower path (`~/.claude/projects/<project>`, `~/apps/<repo>`),
  a depth limit of 2 or less (`--max-depth 2`, `-d 2`, `-maxdepth 2`),
  `rg`/`grep` with no path after a pipe or an input redirect (`< file`,
  `<<< text`; they read stdin), a quoted `'~'`,
  and a Glob pattern without `**`.
- Not caught: roots built at run time, such as `"$(pwd)"` or `"$DIR"`. Only
  `$HOME`, `~`, `~user`, and `$USER` expand.
- Opt-out: prefix the command with `AGENTBREW_ALLOW_HOME_SEARCH=1`, or set
  it (or `HOOK_BYPASS_NO_HOME_CRAWL=1`) in the agent environment.
- It parses the command with `python3` only when a search tool name appears,
  and allows the call when `python3` is missing.
- Turn it on with `- no-home-crawl` under `enabled:` in
  `~/.config/agentbrew/hooks-overlay/manifest.yaml`.

## Next task: open work first

`next-task` ships from tasksmd/tasks.md, so agentbrew adds its pre-task step
from outside. When a prompt starts with `/next-task` (or "next task"),
`next-task-open-work-first` (UserPromptSubmit) runs the `wrap-up` skill's
`scripts/open-work.sh` on the session's `cwd`. When that lists open work
(your PRs, unmerged branches, uncommitted files), the hook adds the list to
the context with the order to continue it first, from a draft PR's
`## Pending` list. It skips `git fetch` to stay fast (`OPEN_WORK_NO_FETCH=0`
turns it back on). It stays silent for other prompts, for a repo with no open
work, and on machines without `wrap-up`. Installing `wrap-up` is the opt-in.

## Claim before an assignee claim

`next-task` and `task-ops` claim an issue with
`gh issue edit <N> --add-assignee @me`. All agents share one login, so that
does not stop a second session. `issue-assignee-claim` (PreToolUse on Bash,
Claude Code) runs the [`task-claim`](task-backend-contract.md#claim-a-task)
skill's claim before that command:

- A won claim lets the command run, and tells the agent its claim session.
- It blocks the command when another session holds the issue or the claim
  cannot run. It then releases the claims that the same command had taken.
- It reads only one plain command:
  `[cd <literal folder> &&] gh issue edit <numbers> --add-assignee @me`, then
  an optional pipe or redirect. It refuses a real assignee edit in any other
  shape (a chain, loop, subshell, substitution, `sh -c`, `sudo`, `xargs`).
  Quoted text, comments and here-document bodies are not edits.
  A prefix of `GH_REPO=` or `TASK_CLAIM_SESSION=` is plain.
- `--remove-assignee @me` releases the session's claim.
- A subagent claims as `<session>.<agent>`, so sibling subagents do not share
  one claim.
- It acts only in a repo whose task backend is `github-issues`, and only when
  `task-claim` is installed. The claim goes to the repo of the issue URL,
  `-R`/`--repo` or `GH_REPO`, else to `origin`. It needs push access there:
  where you can assign but not push, the command is blocked.
- If you claimed with `--session <id>`, prefix the command with
  `TASK_CLAIM_SESSION=<id>`.

The hook writes or releases the claim before the permission system approves
the `gh` command. So the claim stays for 240 minutes after a denial or a failed
`gh` call, and a denied `--remove-assignee` still releases it. End a claim that
you do not need from a checkout of that repo:

```sh
node ~/.claude/skills/task-claim/scripts/task-claim.mjs release <N> --session <id>
```

It does not see a `gh api` assignment. Turn it on with
`- issue-assignee-claim` under `enabled:` in
`~/.config/agentbrew/hooks-overlay/manifest.yaml`. Bypass once with
`HOOK_BYPASS_ISSUE_ASSIGNEE_CLAIM=1`.

## Goal setting

Claude Code's built-in `/goal <condition>` fires `UserPromptSubmit`, and the
`prompt` field holds the raw `/goal …` text. The hook
`goal-set-loads-run-goal` matches it and adds context that tells the agent to
load the `run-goal` skill. It stays silent for `/goal`, `/goal clear` and the
other clear aliases, and on machines where `run-goal` is not installed. So
installing the skill (`agentbrew install run-goal`) is the only opt-in step.
New to goals? The skill opens with a "Quick start" (see
`skill-plugins/workflow/run-goal/SKILL.md`).
The reminder stays below 1,000 bytes and refers to the configured run-goal
judge rules. It gives the default minimum of 8 and the default slack of one
point for one judge when at least three vote. Overrides still apply.
It names the contract and retro files and includes the skill
source for normal UUID sessions. IDs over 100 characters appear as
`<session_id>` and do not create session files.
Try the retro update first. If the write fails,
record the error and a task in a writable repo.
In real `claude -p` sessions, `/goal <condition>` made the agent call the
`run-goal` skill as its first tool in 3 of 3 runs. With
`HOOK_BYPASS_GOAL_SET_LOADS_RUN_GOAL=1`, and for `/goal clear`, it did not.

Skill text alone did not stop a one-line bugfix goal from editing before its
goal contract. So `goal-set-loads-run-goal` also writes a per-session marker
(`~/.cache/agentbrew/run-goal/<session_id>.pending`) and names a contract
file (`<session_id>.contract.md` in the same folder) in its context. The
agent saves its contract there with Write. `goal-contract-before-edit`
(PreToolUse on Write, Edit, MultiEdit, NotebookEdit) approves that one write
when it has "Done when", "Metric", and "Pivot", and blocks other file edits
until it exists. A valid contract file, `/goal clear`, or a marker older
than one day ends the block.
Repeating an active goal condition keeps the saved contract and frozen paths.
Stop also keeps earlier judge verdicts, edits, and round approvals in scope.
Setting a different condition or clearing the goal removes the saved contract
and frozen paths. Setting a goal after a clear command or a host end starts a
new judging scope even when the condition matches. Stop uses Claude Code's
transcript metadata to identify native commands. Pasted command tags leave
the goal and its judging scope in place.

A goal hook records the transcript path after it sees the owning transcript
on disk. When a new goal starts, the hook removes another session's goal
state only if it confirms the transcript is absent from the recorded project
folder and all its sibling project folders. A transcript moved to another
project keeps its goal state. An inaccessible, replaced, or changing directory,
or a missing ownership record keeps that session's state.

`goal-judges-before-stop` ignores a native `/goal` unless `run-goal` is
installed or the session has a `.pending` marker or a contract. Without
that opt-in, Stop writes no owner text, block counter, or retro.

With a contract, Stop requires judge consensus unless every
`Goal result` line in the retro (after list, heading, quote, or bold marks) says partly
met, not met, in progress, blocked, impossible, or pending. No retro, no
result line, or any other form is a claim. After that word, only a
bracketed reason, a count (`3/5 met`, `3 of 5 criteria met`), or one
`on|by|until|for <what>` tail may follow, and a success word in that tail
is a claim: `partly met, ready to merge` and `blocked on 2FA and done` are
claims. A count where every item is met (`5 of 5 met`) is also a
claim. An overseer ruling that raises a score needs a reason of 20 or
more characters. A missing usage note or zero tool calls blocks the
overseer report even when every score stays the same. The first judge
prompt saves `<session id>.paths` even without an owner file. Later prompts
can add paths. A newer owner file starts a fresh list. Every file an Edit, Write, MultiEdit, or NotebookEdit
call changed since this goal started must sit under a judged path
(`goal-state.sh --unjudged`); a changed file left out blocks, and the block
names it. Files outside a git work tree, ignored by git, gone, or in the
state or judge folder do not count. Bash changes have their own Git
check (below). Judge and overseer prompts show the selected paths once,
above the contract. If a contract edit drops a path, the judge prompt keeps
it and names the paths file on stderr. Each judge keeps one role for the
whole goal. A calibration line for the current state that states any
score other than the judge's verdict blocks. When only low scores are left,
the block's `Next step:` is the one-batch blocker fix. When the host ends
the goal with a `goal_status` row whose `met` or `failed` is true, the hook
judges the goal's last judged state, not the live one, so follow-up edits
after a met goal do not block and the retro stays met. If the hook was
still blocking when the host ended the goal, the live state counts. The hook blocks Stop until each judge on the
contract's `Judges:` line has exactly one `GOAL-JUDGE-VERDICT` block (Judge,
Score N/10, Cache, State) whose `State:` equals the token
`hooks/lib/goal-state.sh <contract>` prints now. The token hashes the
contract, each judge's rubric (its file up to `## Calibration`), and the
`Judged paths:` (each tracked and untracked file's path and content, with
LF line endings and trailing spaces and end-of-file blank lines cut), so any
other edit by any tool, a space inside a line included, makes the verdicts
stale, while a trailing-space edit or a commit keeps the state (judging it
again is a re-roll). If a judged path cannot be listed or a judged file
cannot be opened, Stop blocks and names the path or file. The state check
produces no token.

When a live goal uses Bash, Stop checks Git for changes outside the judged
paths. The `/goal` hook saves the starting checkout's HEAD and existing
changes in `<session id>.gitbase`. The first judge prompt records HEAD for
other judged worktrees. An omitted path in those recorded trees blocks a
success claim. Stop uses the checkout's HEAD reflog to skip commits brought
in by fast-forward pulls since the baseline. It still checks local commits,
staged changes and working-tree edits, including edits to pulled files.
When the reflog lacks the baseline, Stop compares with the saved HEAD.
Stop skips prior edits with the same content and executable mode even
after a file rewrite. It also skips ignored files, the state and judge
folders, and untracked files under `rust/target/` and `wt.noindex/`.
Tracked changes in those directories still count.

When Stop learns about a worktree only from a working directory, it compares
the live files to HEAD and lists changes as an advisory. Git cannot identify
which session wrote them. Edits recorded by the session's file tools still
need judged paths. Changes already committed in an incidental tree, changes
outside Git, and trees absent from the contract and working directories can
escape the Bash check. Use a separate worktree for concurrent work.

If the Git scan takes over 300 ms and a recorded index has at least 10,000
entries, Stop lists the omitted Bash paths in a warning or an existing block.

Changing a comment can make a verdict stale without fixing the work.
The Stop hook also compares the code in the current round with earlier
rounds of the same goal. If the code matches a failed round, the hook
reports its lowest score and blocks a claim of success. Fix the work
before spending another round. The same score limits and overseer
adjustments apply to both rounds.

Stop warns by judge name when a current report has no `Blocker:` or
`Follow-up:` line. Use `Blocker (high):` or `Blocker (low):` to include
severity, or write `No defects found.` on its own line for a clean report.
A full round has a verdict from every contract judge on one state. Stop
warns when two or more consecutive full rounds each introduce a blocker
title. Matching ignores case, whitespace, list markers, and severity. Use
the same title when a blocker carries over. The warnings leave score and
round limits in effect.

The `gs3-` token starts with a code hash and ends with the full state hash.
The code hash skips `//` and `/* … */` comments and unquoted whitespace in
C-like sources such as TypeScript and Rust. In shell and plain text it
skips `#` comments and blank lines, trims indentation and keeps spaces
between arguments. Markdown headings and shebangs still count. This is a
text comparison. It can misread multiline strings and significant indentation.
Older tokens have no code hash to compare.

If a rubric names a different kind of work from all the judged paths,
the prompt script warns on stderr. The warning stays out of the signed prompt.

Each judge call's prompt must equal the
output of `hooks/lib/goal-judge-prompt.sh <contract> <id>` (no added text)
and must leave `subagent_type` out or set it to `general-purpose` (no
fork, no custom agent type); the prompt embeds the rubric, so judges never read the
runner-written calibration notes. If the last `/goal` command set an
opted-in goal, a missing contract blocks a success claim. The hook rewrites
`<session>.owner.md` from that command, so the prompt carries the owner's
own words. A judge that got a SendMessage does not count. A Codex judge
counts as model family `codex` when it runs as one foreground Bash call whose
whole command is `codex exec [options] - 2>/dev/null <<'EOF'`, the exact
prompt as the heredoc body, then `EOF` (a quoted tag; the allowed options
are `-m`, `-s`, `-C`, `--color`, `-c model=`, `-c model_reasoning_effort=`,
`--skip-git-repo-check`, and `--ephemeral`). It is checked like an Agent
judge, and the same verdict logged twice in its output counts once. Any
unofficial judge run (an Agent call without the header, or `claude -p`, any
other `codex exec`, `ollama run`, `llm`, or an Ollama HTTP call in command
position in Bash, whose result holds a filled-in verdict for a contract
judge) uses one round. Reviews for unrelated judge IDs use no rounds.
The block message lists `Next step:`, the numbered problems, the honest
exit, and each judge's pass rate from `<state dir>/goal-judge-history.tsv`
(one line per counted verdict). Each judge prompt carries a review role
(refuter, spec auditor, or first-time user) picked from the state token and
the judge's place on the `Judges:` line. The history keeps every official
verdict of the goal, failing rounds included. `goal-state.sh` refuses a
contract that steers the judges or quotes earlier scores, and a rubric changed
after scored rounds whose `Rubric <sha>:` line cites none of their states. A
block counter that cannot be written falls back to `$TMPDIR`, then gives up
at once (partly met); a wait counter that cannot be written never excuses a
met claim. A give-up that cannot rewrite a met retro blocks instead of
allowing. The judge
set, rubric hashes, and the contract hash freeze at the goal's first round
(read from earlier judge prompts for this goal), only
the latest round can pass, and a goal gets `RUN_GOAL_JUDGE_ROUNDS` (2) full rounds (a state judged by only some judges is a focused re-judge, capped by `RUN_GOAL_JUDGE_FOCUSED` (4), and uses no full round); with 3 or more judges, one judge may score `RUN_GOAL_JUDGE_SLACK` (1) under the minimum when every other judge meets it; when the cap is used up below the bar, the block says to file each unmet finding as a task and write `Goal result: partly met (N tasks filed: <ids>)`, which the hook allows, and it never asks for another round; only the owner raises the cap, with the env var or for one goal by typing a message that starts with "approve round N" or "approve N more rounds" (whole harness blocks such as `<system-reminder>` before the typed text are dropped first; tool results, hook feedback and the runner's own text never count). Only `Agent`
or `Task` results and their background notifications (user, `attachment`,
or `queue-operation` rows) count. A result with two verdict blocks counts
for none; two launches of one judge on one state are a re-roll, even when
the first run was stopped before its verdict. A usage guard error tied to
the Agent or Task request means it never launched. Retry on the same state.
If only one family is allowed and the minimum is higher, the refusal names
both settings.

List file paths separated by commas after `Judged paths:`. Ticket ranges
such as `PROJ-101/102/103` need a key starting with at least two capital
letters. Earlier scores such as `7/7/5` and `R-7/7/5`
still block. The prompt warns on stderr when a rubric explicitly targets
a different kind of work (hooks, scripts or docs). The warning leaves the
prompt unchanged. Judges use the repo test wrapper and avoid piping tests
through `tail` so they can see the exit code.

The prompt drops contract lines
about judge scores and the contract's `## After judging` section, so a target
cannot anchor a judge and no judge scores a step that can only follow its
verdict. A plain criterion such as "At least 3 judges read the README" stays
in the prompt.

On the last allowed round, check `Next step` for missing verdicts.
Once all judges report, run the overseer. The round can still pass.
If the final scores fall short after the rulings, file the unmet findings as tasks.

The first judge prompt saves the paths even without an owner file. Both
prompts and the state token keep removed paths until the next goal.
Both prompts require `judge-evidence.md` to identify the tested commit.
Missing or stale evidence requires a fresh focused check.

The hook requires a positive tool count in the harness's final `<usage>`
note. An overseer report alone cannot establish the count.

After the judges, one overseer Agent call per state must run, on a
family other than the runner's, with the exact output of
`goal-overseer-prompt.sh` (it quotes each judge's report from the
transcript, and each judge's earlier "Path to <min>:" promise, where
`<min>` is `RUN_GOAL_JUDGE_MIN`). A judge whose own score fails the round
and whose report has no "Path to <min>:" section with a list item gets a
"re-run that judge" note on its score line. When one judge call repeats the same verdict, the prompt keeps
the copy with the most report text. The first verdict still sets the score.
To print the prompt, pass the contract path and either a transcript path or
`-` for report rows on stdin. Its `Ruling <judge>: N/10` lines set each
effective score,
clamped to 2 points from the judge's own; each ruling needs a one-line
reason, and the verdict's `State:` must be the current token. The verdict
also needs a `Blockers: N` line, the count of high-severity blockers the
overseer listed; N above 0 blocks a pass, even when every ruling meets the
bar. When an allowed Agent family (not `codex`, which cannot host the
overseer) is one no judge used, the overseer must run on such a family, so
it never shares a family with a judge it corrects. With judges on both
`sonnet` and `haiku` under the default allow-list no family is free, and
the overseer may share one: only the runner's family is then excluded. A second
overseer on one state is a re-roll. Judges and the overseer work to a
hard time limits stated in their prompts: a judge reports by minute 8 and the overseer by minute 5, every command runs under `timeout 120`, and neither starts or waits on background jobs. The state token also covers file modes and ignored files (an
ignored folder by name only). Each score
is 0-10 and at least `RUN_GOAL_JUDGE_MIN` (8); the cache must be
`<judge dir>/<id>.md`; judges and the overseer run only on cheap model families
(`RUN_GOAL_JUDGE_ALLOWED_FAMILIES`, default `sonnet haiku codex`; Opus or
Fable blocks), the judges use at least `RUN_GOAL_JUDGE_MODELS` (2) families, and
when the runner is not on a cheap family none runs the runner's own family
(a call with no `model` or `model: inherit` counts as the runner's); each
judge's `## Calibration` has a line with the session id, the token, and the
score. Judge files must meet a rubric floor (`Field:`, `Applies:`,
`Scale:`, three "capped at" lines, every cap below the passing bar, no line
that steers the judge, and a `Rubric <sha>: <defect>` calibration line for
the current rubric once the file has notes; after a scored round that line
must cite the state token of an earlier score line). Each Stop parses the
transcript once with jq (the `/goal` row comes from grep-selected lines).
Session-scope caches beside the contract keep a Stop fast on a large
transcript (issue #1409): `<session>.statecache-*` keeps each judged file's
normalized hash with its size, mtime, ctime, inode, and mode, so only edited
files are read again (a file written less than `RUN_GOAL_STATE_RACY` (2)
seconds before it was read is not cached); `<session>.floorcache` keeps the
judge files that met the rubric floor, keyed by their content, the score
history, and the bar; `<session>.canoncache` keeps the canonical judge
prompts, keyed by every file the prompt script reads; and
`<session>.rowscache` keeps the jq rows with the transcript size read. The
transcript only grows, so the next Stop reuses those rows when the 4 KB
before that size are unchanged and the new bytes hold no judge, overseer,
`/goal`, Bash, notification, SendMessage, agent-id, or tool-use text; it then
reads only the runner's model from them.

After consensus, `<session>.panelcache` stores the lowest score and a
digest. On the next Stop the hook still checks the live state, Bash
scope, waits and round approvals. One Perl process checks the digest against the prompt
key (including calibration), parsed rows, scoring settings, hook and
overseer sources, score history and saved score. A mismatch runs the
full panel checks again. Blocks are never cached. Delete the session
caches to force a fresh check.

To time a passing panel after filler turns, run
`heavy-run --exclusive bash hooks/checks/goal-judges-before-stop.test.sh --bench`.
The benchmark checks the consensus log for each timed Stop.

While a judge with its exact official prompt
runs in the background it allows up to 10 times and rewrites a met result
line to `in progress (waiting on N judge(s) ...)`; if it cannot rewrite it,
it blocks. The state token ignores `Goal result` lines in the session's own
retro, so this rewrite never changes the judged state. A failed counter write never turns a block into an allow. On the second Stop with unchanged judged state, problems and retro, or after five blocks, it rewrites the result to
`partly met (judge consensus not reached: ...)`, resets its counters, and
allows. `goal-contract-before-edit` pre-approves Write and Edit of judge
files and of `<session>.answer.md` while a contract exists.
An explicit completion count, `all done`, or `merged` as a standalone
bracketed reason keeps the judge check active. A reason that reports
one completed step and states what remains can still mark the goal incomplete.
Procedure: `skill-plugins/workflow/run-goal/references/goal-judges.md`.

`RUN_GOAL_JUDGE_VENDORS=2` requires a Claude panel with exactly one
[personal ChatGPT judge](../skill-plugins/workflow/run-goal/references/goal-judges.md#personal-chatgpt-judge-for-a-public-patch).
Stop checks the exact foreground call to the deployed `goal-judge-hosted.sh`
and its quoted prompt. Direct Codex calls and model names cannot establish
a second vendor. The vendor setting is part of the session panel cache key.
The default of 1 keeps ordinary panels unchanged.

**Mixed panel trial (#1408).** On an approved public diff, compare the
methodology judge's bias control score with the Claude-only baseline of
6/10. Aim for at least 8/10 and a hosted response in under five minutes.
Stop on any unauthorized send or a gap above three points on two goals.
See [Zheng et al. (2023)](https://arxiv.org/abs/2306.05685) on
self-enhancement bias.

`goal-wait-needs-background` (Stop) stops the chat loop while a goal waits on
CI. A native `/goal clear` or terminal goal status disables this wait check
until the next goal, even if the contract remains on disk. Side-chain status
updates do not end the main goal. A new goal resets the wait count and keeps
the session total. While the goal
is active and the contract file exists, it blocks a Stop whose last reply says it
waits on CI or checks ("waiting on CI", "checks are still queued") when no
background Bash or subagent launch is still running. It ignores negated phrases
such as "no checks are still running". A separate wait in the same reply
("no checks are pending, but CI is queued") still counts. Claude Code's native
`/goal` check holds off only while background work runs, so the block tells the
agent to start one bounded background `sleep` that never calls GitHub. It blocks
once per wait (`<session_id>.waitblocks`). A running background launch
clears the count for that wait. When the hook reads an old single-number
counter, it saves the launch count even when it allows the Stop. The next
launch starts a fresh wait and the old blocks still count toward the session
limit of six. A launch is finished when a task notice names it (in a `user`,
`attachment` or `queue-operation` row), when TaskStop, KillShell or KillBash stopped it, or
after `RUN_GOAL_WAIT_MAX_AGE` seconds (default 7200) with neither. Bypass: `HOOK_BYPASS_GOAL_WAIT_NEEDS_BACKGROUND=1`.

For closeout, `goal-retro-before-stop` reads only the latest `Goal result:`
section. An `in progress` result needs no closeout. Otherwise give
`Accomplished:`, `Why useful:` and `Next task:` at least two words each
on the label line. Labels ignore case, bold markers and list markers.
Replace the first matching field. A later duplicate cannot fix it.
Each word needs a letter or digit. Placeholders such as `TBD later` and
`none yet` fail. A sentence like `Nothing gets lost` passes. If there is
no next task, explain why, as in `Next task: none, because all checks passed`.
The hook names the first skill that still needs evidence or the first
incomplete field. Both checks share the same three-block limit.

`goal-retro-before-stop` (Stop) closes the goal. While the session's
contract file exists, it blocks Stop until `<session_id>.retro.md` has one
line per skill used (each `Skill` call, plus each `skills/<name>/SKILL.md`
read, plus `run-goal`) with a commit SHA, a PR, an issue, or `task`.
The hook ignores surrounding whitespace and letter case in `/goal` control
arguments such as `clear`. This works with stock macOS jq 1.7.
Start each line with the exact skill name and a colon, as in
`- review: PR #123`. A `review-pr:` entry or a mention of `review` in
another entry cannot satisfy `review`. The list marker (`-` or `*`) and
backticks around the skill name are optional.
PRs and issues can use `#123` or their numeric `/pull/123` and `/issues/123`
URLs. This checks evidence syntax, not remote existence. A skill the host
app serves (for example `artifact-design` from the Claude app) has no
source on the machine, so no update is possible. Its line
`<skill>: host-served, no source` passes only when no `<skill>/SKILL.md`
exists in any skills folder (`~/.*/skills`, `~/.config/*/skills`, the
Claude app's skills folder, agentbrew's installed skills, plugin skills
under `~/.claude/plugins`, and the session folder's `.claude/skills` and
`.agents/skills`; `RUN_GOAL_SKILL_DIRS` replaces this list). An owned
slash command is a source too: `<skill>.md` in `~/.*/commands`,
`~/.config/*/commands`, the session folder's `.claude/commands`, or a
plugin's `commands/` under `~/.claude/plugins` (for example `ship-it`).
Command folders are searched at any depth, so `commands/team/deploy.md`
counts for `team:deploy`. Symlinked plugin folders are followed. So
is any `SKILL.md` the session read that exists, wherever it is. Before this,
such a goal blocked three Stops and then gave up.

Put the reference before the description. The hook checks for phrases
like "did not" only before the first reference. For example,
`run-goal: PR #1890 adds the case where a judge did not report` counts.
`run-goal: did not update, PR #1890 already covers it` still blocks.
Two lines need no commit (issue
1626). Once the retro holds a final `Goal result: met` line (not "partly
met"), `<skill>: goal met, no edit` passes. `<skill>: weekly batch` passes
while the machine-local batch file `<state dir>/retro-batch.md` holds a
line `- YYYY-MM-DD <skill>: <change>`; the retro ships that batch as one PR
per repo once a week.

An explicit rule can prohibit even a first attempt. Cite
`run-goal: task https://github.com/example/project/issues/42, write not attempted: owner forbids edits`.
A `TASKS.md` repo cites `task TASKS.md#<id>` instead. The session folder's
`TASKS.md`, or the one at its git root, must hold that id.
For an actual refusal, cite the issue and `write failed: <guard error>`.
Never retry a prohibited operation. A bare task ID is insufficient.
The hook saves the block count and a checksum of the evidence.
It warns and allows on a repeat. It never deletes the contract: a
retro often passes mid-goal (an earlier version deleted it on the first
passing Stop, so a goal lost its contract four times in one run and a skill
used later was no longer checked). Starting a different goal or clearing
the goal removes that session's contract.
When the host ends a native goal with a `goal_status` row whose `met` or
`failed` is true (after the latest `/goal`), skills first used after that
row belong to follow-up turns and need no retro line (issue 2120). Skills
used before the row still do.
It also allows, without counting a block, while the goal waits on a worker.
The hook matches each successful launch result to its Agent, Task, or
explicitly backgrounded Bash call. The wait ends when a notification names
that call's `<tool-use-id>`. The judge hook can also link a resumed agent's
later `<task-id>`-only notice to an earlier notice for the same task.

An earlier version read the transcript instead. Claude Code writes the
transcript in batches, so a contract printed 6 to 8 seconds earlier was
often not on disk yet, and real contracts were blocked. A hook cannot wait
that long (the hook timeout is 5 s).

## Review record merge guard

`pr-merge-review-record` is an opt-in check for Claude Code and Codex only.
It does not cover every agent: Kimi gets no hook, and a merge through an MCP
tool is not a Bash call, so no agent's MCP merge is checked. OpenCode runs
Claude hooks through a plugin that lets the call run when a hook fails. It applies to
`fyodoriv/agentbrew`, `dotfiles`, `careerbrew` and `tasks.md`. Before an agent
runs `gh pr merge`, it runs `ready` from the
[S05 review rule](../revamp/STORIES.md#the-s05-review-rule). It refuses the
merge and names the missing part. It also refuses:

- a merge without `--match-head-commit` for the ready head (the message gives the SHA);
- `--auto`, which can merge a later head;
- `gh api -X PUT .../pulls/N/merge`;
- a pull request or repository held in a shell variable;
- any guarded merge when GitHub cannot be read within 10 seconds.

It also reads merges inside `$(...)` and backticks. In a folder of another
repository, with no `-R` or URL, a loop such as `for n in 1 2` passes because
the command binds `n` to digits only. A variable that may hold a URL, such as
`"$PR_URL"`, is refused there too: it could name a guarded pull request.

Add `pr-merge-review-record` to `enabled:` in the hooks overlay, then run
`agentbrew sync`. Sync deploys the rule and its risky-path list from
`hooks/lib/` with the script. A person can still merge by hand.
`HOOK_BYPASS_PR_MERGE_REVIEW_RECORD=1` in the agent's environment skips it.
It reads command text only. It does not see a merge inside a script file, a
here-document fed to a shell, `ssh`, `curl`, a command held in a variable, a
GraphQL mutation or a web click. It runs as its own process (`isolate: true`),
so the 10 second limit ends before the 15 second hook timeout.

## Pull request merge guard

`pr-merge-guard` is an opt-in Claude Code check. It runs before a Bash call
with `gh pr merge` or `gh pr comment`, in any repository.

It refuses a merge when one of these is true:

- it has `--admin` or `--auto`, or it is a `gh api -X PUT` merge, also with a variable in the path;
- `gh pr checks` does not report every check as passed or skipped, with at least one pass;
- no Agent tool call that started after the last `git commit` has finished without an error;
- the same command commits or pushes before it merges, or changes the branch
  before a merge without a number or URL;
- the command sets `GH_HOST`;
- the pull request is not literal text, or GitHub does not answer in 5 seconds;
- the transcript cannot be read in 6 seconds.

A merge fails closed. In a repository with no checks, the owner merges. A
background review counts when its completion notice is in the transcript.
A GraphQL merge is out of reach of this check.

It also refuses `gh pr comment` when your comment is the last one on the pull
request and is less than 24 hours old. Use `--edit-last` instead. It refuses a
second comment on the same pull request in one command. This check fails open:
when GitHub cannot be read, the comment runs. It does not read review threads.

The check sees an Agent call, not what the agent did. It does not read commits
made by a subagent. It reads command text only, like the
[review record merge guard](#review-record-merge-guard).
`pr-merge-preflight` and `pr-merge-review-record` add their own rules; each is
enabled on its own.

Add `pr-merge-guard` to `enabled:` in the hooks overlay, then run
`agentbrew sync`. `HOOK_BYPASS_PR_MERGE_GUARD=1` in the agent's environment
skips it.

## Stage files by name

Enable `no-git-add-all` to avoid staging another agent's edits in a shared
checkout. The Bash hook blocks `git add` with `-A`, `--all`, `-u`, `--update`,
or a path of `.`, `./`, or `:/`. It also blocks `git commit -a`, `-am`, and
`--all`. Git options such as `-C` can precede the subcommand.

A standalone `git add -A`, `git add --all`, `git add .` or `git add ./`
can stage a scratch checkout. Its root must be inside `$TMPDIR` (default
`/tmp`) or the session scratchpad. The hook checks the actual checkout,
including a literal `git -C` path. It requires an independent Git directory
and an empty remote list. Linked worktrees, compound commands and failed
lookups keep the usual restrictions.

A staging-all flag is allowed when every pathspec names a narrower target, such
as `git add -A src/old-file.ts` (stages a deletion) or `git add -u docs/`.
A bare flag, a whole-tree pathspec (`.`, `./`, `*`, `src/..`), a magic pathspec
(`:!x`) or `--pathspec-from-file` still blocks. So does a pathspec the hook
cannot read: one with `$` or a backtick, one that starts with `~`, or an
absolute path.

Use `git add -- src/a.ts` or `git add -p`, check `git diff --cached`, then
run `git commit -m "fix: handle empty input"`. The hook reads literal shell
arguments. It does not expand variables or resolve Git aliases.

## Keep commit hooks enabled

Enable `no-commit-no-verify` to block `git commit --no-verify` and `-n`,
including groups such as `-nm` and `-anm`. The Bash hook recognizes Git
options before `commit`, such as `git -C "$wt" commit`. It also blocks
commits that override `core.hooksPath` with `-c` or `--config-env`.

The hook checks literal arguments. It ignores flag text in commit messages
and paths after `--`. It does not expand variables or resolve Git aliases.

## Keep screenshots out of Git

Enable `no-binary-screenshots` to block PNG, JPEG, JPG, GIF, WebP and BMP
paths in each Bash `git add`, including chained commands and Git options
such as `-C` and `-c`. The hook allows favicons, fixtures, storyshots,
snapshots and Playwright `__screenshots__` baselines.

Quote paths that contain spaces. The hook treats each quoted path as one
argument. It ignores image names in commit messages and PR descriptions,
including examples in heredoc bodies. It still checks later `git add` commands.
Use a quoted delimiter such as `<<'BODY'` for literal text. With an unquoted
delimiter, the hook also checks simple command substitutions in the body.

The staging and commit-flag guards also treat stored heredoc text as data: text
for `cat`, a commit message read from standard input, or a message built with
`$(cat <<'BODY' …)`. They still check text that can reach a shell.

For directories and whole-tree adds, the hook uses `git ls-files` to check
modified and untracked paths without changing the index. It skips deletions,
respects ignore rules unless forced, and checks only tracked changes for
`--update`. If the query fails or times out, stage files by name.

Use literal paths. The hook reads the working tree before the command runs.
It cannot see files created earlier in the same command or resolve shell
variables, aliases or changes from `cd`. It does not apply supplied `-c`
settings or read path lists from files.

## Guard Git calls from scripts

Add `git-script-guard` to the machine overlay's `enabled:` list for
Claude Code Bash sessions. Preview with `agentbrew sync --dry-run`, run
`agentbrew sync`, then start a new session. The session adds the managed
Git wrapper to PATH. On a machine with Dotfiles, use a version that
keeps the [session guard first](https://github.com/fyodoriv/dotfiles/blob/feat/chezmoi/docs/agent-hooks.md).
The session also exports the exact managed guard path so the Dotfiles
Git wrapper can check the arguments when the Claude command hook rewrites
PATH. Dotfiles runs the allowed Git command.

The wrapper checks recognized destructive Git arguments, including calls
from a script. A branch creation or whole-tree operation needs a verified
linked checkout. The same check applies to a direct `git checkout` or
`git switch` with an existing local branch name that contains a slash.
This shorthand uses Git 2.43 or later to check whether the local
reference exists. It refuses a lookup error before forwarding the command.
When the local branch is absent, the wrapper requires a linked checkout
before Git can guess a branch from a remote-tracking reference. The file
shorthand stays available for a path that exists in the effective checkout.
Use `git checkout -- path` to select a file explicitly. Stashes are shared
across linked checkouts. Ordinary commands keep their arguments and use
the existing Git command on PATH.
The wrapper refuses a command-line replacement of the commit hook path.
The commit hooks and remote protections also apply.

The wrapper and the `no-force-push-protected` Bash hook check push
destinations against the exact branch names `main`, `master` and `develop`.
A feature branch such as `fix/main-docs` can still be pushed with `--force`.
The Bash hook evaluates each push command on its own, even when the shell
input also checks out `main` or mentions a push in a commit message.
For a plain `git push` with literal arguments, the Bash hook passes those
arguments directly to the wrapper in check-only mode. Quoted arguments,
shell syntax, and Git options before `push` use the shared tokenizer.
Both paths only check the destination.
The guards recognize `--force`, `--force-with-lease` and grouped flags such as `-uf`.
A leading `+` forces only that refspec. For example, `+HEAD:main` is
blocked, while `+main:topic` targets the feature branch. For a forced
push with no refspec or with a bare `HEAD`, the guard checks the current
branch in the checkout selected by `git -C`. If it cannot read the
branch, name the destination explicitly. This check assumes a same-name
push. It does not resolve custom remote mappings.

## Guard agents with no hook system

Kimi, OpenHands, aider and other agents may have no hook system, so no
command hook can stop them. Start such an agent through `guard-run`. It
puts the managed Git wrapper first on PATH for the agent and every child
process:

```sh
~/.claude/codeassist/hooks-scripts/lib/guard-run aider
```

`agentbrew sync` deploys `guard-run` with the other hook files. The agent
then gets the same refusals as the section above: a commit that skips the
commit hooks, a forced push to a protected branch, a stash removal, and a
whole-tree change in a shared checkout. `guard-run` fails closed: when the
wrapper file is missing, it starts nothing and exits 127.

A Git `pre-commit` hook cannot be this fallback. `git commit --no-verify`
skips it, and that is the first case to block. The wrapper reads the
arguments before Git runs.

Limits: the wrapper is a guard against accidental damage, not a security
boundary. An agent that replaces PATH or calls Git by its full path passes
it. Hooks that read tool input other than Git arguments (PR bodies, file
edits) have no fallback. The commit hooks and remote protections still apply.

Check every agent's guard path with the guard fixture (two commits that
skip the hooks, one normal commit):

```sh
bash scripts/agent-guard-check.sh
```

The guard fixture includes aider by default. [S22](../revamp/STORIES.md#required-agents)
requires only the agents listed there. Each passing agent gets a line in this format.
`revamp-tool-check: <agent> guard-hooks <revision> pass`. An agent that the
manifest gives the `no-commit-no-verify` hook is checked through that hook.
Every other agent is checked through `guard-run`. The check proves the guard
path, not a live model session. It exits 1 when any agent fails. Tests:
`src/hooks/agent-guard-check.test.ts`.

## Comment ratio

For a Write to an eligible source file with at least 20 nonblank lines,
`comment-proportionality` warns when the whole-number percentage of comment
lines exceeds 50%. With no comment lines, it logs `allow` at 0%.

## Test-only code in production

The optional `tests-adapt-to-production` hook checks Write and Edit content.
It skips test files, `__mocks__/`, `mocks/`, `fixtures/` and `*.stories.*`.
In production, `useMockApi` and `waitForTestRun` are ordinary names.
The hook blocks declarations such as `__testReset`, `lookupForTest` and
`resetForTesting`. It also blocks a direct, single-line
`if (process.env.NODE_ENV === 'test')` branch.

## Check task files after an edit

`tasks-md-lint-on-edit` is on by default. It checks a project's root
`TASKS.md` after Claude Code writes or edits it. It needs system Python and
`tasks-lint` installed in a tool directory outside the session and edited
projects. To turn it off on one machine, add it to the machine overlay's
`disabled:` list.

A valid file stays quiet. A validation error asks the agent to run
`tasks-lint --require-prereg TASKS.md` and fix the reported fields.
A missing tool or timeout appears in hook diagnostics. The check keeps task
text out of its output and logs. Use the project's commit check to enforce
the task rules at delivery.

`tasks-md-backend-guard` is on by default. In Claude Code it blocks Write and
Edit calls to `TASKS.md` when the repo declares `github-issues` or `jira` in
Agentfile `task_backend:`, `.agents/tasks.config.yaml` or `.tasksmd.json`.

In Claude Code and Codex it also checks `gh issue create` when `--label` or
`-l` includes `tasks.md`. It reads literal `--body` values and existing
`--body-file` paths. When a heredoc or expansion supplies the body, it checks
the text of the command. After changing directories in a command, use an absolute
body file path. If a field is missing or blank, the hook asks for `--body-file`
with the absolute path of an existing file that contains all five fields.
The native hook sends commands with non-ASCII text to the script, so a
localized title gets the same field checks. Other issue labels pass.
Both task checks use a Homebrew `jq` when the system
folders hold none. See the [task path regression](../hooks/checks/tasks-md-backend-guard.test.sh). Bypass once with
`HOOK_BYPASS_TASKS_MD_BACKEND_GUARD=1`.


## Edit the source, not the generated file

`generated-targets` is on by default. It blocks a Write or Edit that changes
what `agentbrew sync` generates, and the block message names the source file
and `agentbrew sync`.

- Rules files such as `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`. In a
  file that carries an `<!-- agentbrew:` marker, the hook protects the marked
  blocks. Sync keeps the text around them, so a change that leaves each block
  and its marker lines as they are passes. A file whose markers do not pair is
  blocked as a whole. A hand-written file with no marker stays editable. The list matches the
  `rulesFile:` entries in `src/core/agents.yaml`; the fixture checks it.
- Generated hook entries in `~/.claude/settings.json` and
  `~/.codex/hooks.json`. An Edit is blocked when its old or new text holds a
  generated hook command. A Write is blocked when it changes how many such
  commands the file holds. Edits to permissions, env or model pass, so the
  update-config skill keeps working.

The session sandbox can already deny some of these paths. The hook covers the
agents that run without that sandbox. Bypass once with
`HOOK_BYPASS_GENERATED_TARGETS=1`.

`doc-hygiene` is on by default. After a Write or Edit to a `*.md` file it
warns, once per edit, about text the edit added:

- a relative link whose target file or folder does not exist;
- in a skill, rule, `AGENTS.md` or `CLAUDE.md`: a PR number, a branch name or
  a `## Status` heading (shared-rules "Timeless committed content").

Links and lines that an Edit's old text already held stay silent, as do
external links, `#anchor` links, absolute paths and fenced code blocks. The
hook never blocks. Bypass with `HOOK_BYPASS_DOC_HYGIENE=1`.


## Watch background commands

`background-suite-fail-fast` ignores suite names and limits in quoted
descriptions, comments and heredoc bodies. A commit message that mentions
`pytest` does not start a suite. A test name such as `"renders -x flag"`
does not set a limit. Write the limit outside the test name.

Use `pytest -x` to stop at the first failure. In Bats, `-x` turns on tracing.
Use `bats --abort` instead. You can put `--abort` on a continued line or
after a quoted filter such as `bats --filter 'a|b' --abort x.bats` or
`bats --filter "a;b" --abort x.bats`.

`background-suite-fail-fast` allows a background `cargo nextest run` because
[nextest stops on the first failure by default](https://nexte.st/docs/configuration/reference/).
The hook reads the command only. If you select a profile with `--profile`,
`-P` or `NEXTEST_PROFILE`, add `--fail-fast` or a numeric `--max-fail`.
Profiles can disable the default. Run in the foreground to use
`--no-fail-fast`, its alias `--nff`, or `--max-fail=all`. Quoting a nextest option such as
`'--no-fail-fast'` still passes that option to nextest.

`detached-start-needs-watch` blocks a Bash command that detaches a process
without a watch. Run the command through the tool's `run_in_background: true`
option, or check the child in the same call after starting it. The hook
recognizes `wait`, `pgrep`, and `kill -0` after `&&` and in shell conditions
and loop bodies. For example, `worker & pid=$!; sleep 3 && kill -0 "$pid"`
checks that the child is still running. A condition can skip the watch.
The block message shows the Bash tool input for one job, including the
background field, and examples for parallel jobs and servers. The hook's
test checks each form in the message. If the watch ran too early or a
different shell would wait for the child, the refusal explains where to
put the wait. For a short job, use `worker & wait "$!"` in the same shell.
Run setup separately because the refusal stops the entire call.
Confirm a PID, lock, or log line before reporting that the child started.

In Bash and zsh, `|&` pipes both standard output and standard error to the
next command. The hook allows `npm run build |& tail -20`. Adding a trailing
`&` puts the pipeline in the background and requires a watch.

The hook reads the shell syntax with
[`detached-start.py`](../hooks/lib/detached-start.py). It never runs the
command. A real start is an `&`, `nohup`, `setsid`, `disown` or `coproc`
that the shell runs. That includes `bash -c`, `eval`, `ssh`, `trap`,
substitutions, and a heredoc or pipe that feeds a shell, also one that `su`,
`sudo -s` or `sudo -i` opens. It includes a script that the same call writes
and then runs. When the script name is a variable, a glob or a pipe, a text
file such as `body.md` counts only if the call can be seen to pick it.

A quoted `&` is also text for `git mv`, `git rm`, `git config user.name` or
`user.email`, and `git clone` of an `http(s)` URL. Other `git config` keys,
and `git clone` with `-u` or `--upload-pack`, stay blocked.

A quoted PR title and a heredoc written to a PR body file can contain
a prose ampersand. The hook accepts `--repo` or `-R` before or after
`pr create`. It still checks programs named by `git fetch --upload-pack`
or passed to Git after `gh repo clone ... --`.

Text stays text. An `&` can sit in a quoted argument, a URL, a regular
expression, a redirect such as `2>&1`, or a heredoc for a file or a
non-shell program. Searches such as `rg -n nohup` and lookups such as
`command -v setsid` need no watch. In `rg nohup; wait; setsid job`, the
`wait` comes too early to count.

The hook blocks when it cannot tell. Examples: a command that does not
parse, a quoted `&` sent to `tmux` or `find -exec`, `python3 -c` code that
holds `&` and can start a process, and `eval "$X"` next to a quoted `&`.
The message then says to write the text with the Write tool and pass the
file. It catches mistakes, not evasion: a custom wrapper that runs argument
text, and a start inside an interpreter's heredoc script, can get through.

`start-refused-caught` checks the output for signs that a launch failed,
such as "lock held" or "already running". A standalone read, printed
example or launcher help request can quote a refusal. A pipeline is exempt
only when every stage reads. Quoted search patterns can contain separators.
For example, `rg 'nohup|setsid' scripts/ship.sh | sort | uniq || true` is a read.
The hook still checks a launch before a filter or a trailing `|| true`. A launch after
a read still counts, as does a launcher passing `-- --help` to a child.
It skips standalone `gh run view`,
`gh run list`, `gh run watch` and `run test` scripts from npm, pnpm, Yarn
or Bun. Logs and test names can quote those messages. A command such as
`gh run list && npm run dev` still gets checked. A tool-activity record
(`{"kind":"tool","name":…,"state":"running"}`) is skipped: it shows a tool
call, not a start.

`issue-work-machine-label` is off by default and on by itself on a corporate
machine (manifest `enableOnCorporate`). After a `gh issue create` it adds `from-work-machine` to the new issue in a repo you own
([contract](../CONTRIBUTING.md#from-work-machine)). It reads the URL that `gh`
printed, and labels only an issue created in the last 10 minutes. It tells the
agent when it skips one, or when a create printed no URL. Bypass:
`HOOK_BYPASS_ISSUE_WORK_MACHINE_LABEL=1`.

### Foreground waits

`poll-loop-hint` moves a long foreground wait to the background. It returns
the same tool input with `run_in_background: true` and a `timeout` of the wait
plus 1800 seconds as `updatedInput`, with no permission decision, so the normal
permission check still runs. The same steps run. Wait for the completion notice before dependent work. `cd` and
`export` from that call do not carry over. A short local readiness check can
use a tool timeout of at most 60 seconds.

The hook refuses instead, and no step runs, when:

- the wait has no known end: an `until` or `while` loop, `sleep infinity`, or a
  sleep or loop count the command text does not show
- the wait plus the margin is over 7200000 ms, the longest tool timeout
- the command also runs a test suite or `ci-watch-fail-fast.sh`
- the host is OpenCode, whose shell cannot run a call in the background
- `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, or it cannot write the new input

### Background test suites

The opt-in `background-suite-fail-fast` hook requires a limit when a Bash
tool call sets `run_in_background: true` and runs a suite. It shares
[`test-suite.sh`](../hooks/lib/test-suite.sh) with
[`block-local-tests`](ci.md#ad-hoc-test-runs-hook-block-local-tests).
Both check the command a launcher starts, including `heavy-run --no-pause npm run verify`.
If you chain commands, set a limit on each suite. A flag on the first
command does not stop failures in the next one.

The hook adds the time limits of CI watchers that run in sequence. For
watchers in a pipeline or separate background jobs, it uses the longest
wait. The combined wait can exceed the background tool timeout. The
hook then raises `timeout` in the tool input (`updatedInput`). It blocks a
watcher limit over 7200 seconds, the longest tool timeout, and a limit from a
variable or a command, which it cannot read.

Use a limit the runner supports, such as `go test -failfast ./...`,
`npx playwright test --max-failures=1` or `bun test --bail`.
For a suite with no limit, use hosted CI or run in the foreground where
local tests are allowed. Agentbrew's `npm run verify` does not forward
a bail flag to Vitest. Use the [hosted gate](ci.md#the-hosted-full-gate-is-the-merge-check).

## Never trace a shell near a secret

`no-shell-xtrace` blocks a Bash command that turns on shell tracing:
`bash -x`, `sh -ex`, `set -x`, `set -o xtrace`, `shopt -os xtrace`, or
`SHELLOPTS=xtrace`. The hook follows named options in both shell and
`set` commands. It blocks `bash -o xtrace script.sh` and
`set -euo pipefail -x`. It allows `set -o pipefail` and `bash -o pipefail script.sh -x`.
In the latter command, the script receives `-x` as an argument.

Tracing prints each command with its variables filled in, so a script
that loads a key prints the key into the transcript. A filter after it cannot take the key back. Debug with
lengths, exit codes, or the response shape instead. Load a key inside a
pipe, never into a variable. Quoted or heredoc text that only mentions
tracing is allowed. For `sh -c` and variants such as `bash -lc`, the hook
checks the script argument for tracing. It blocks `bash -c 'set -x; make'`
and allows `bash -c 'make' && echo "removed set -x"`.
Bypass once with `HOOK_BYPASS_NO_SHELL_XTRACE=1`, and
only for a script that reads no secret.

## Check for a live watch before stop

`always-on-watch-stop` is an opt-in Claude Code Stop hook. It reminds a
configured watcher session once when the session would end with no live
watch. Enable it through the hook overlay's `enabled:` list. The hook
reads stamps written by the watcher session. It takes no action on the
watcher.

Set `ALWAYS_ON_DIR` to an absolute user-owned directory. Set
`ALWAYS_ON_PROJECTS` to a comma-separated list of project IDs. Keep the
directory and stamps free of group and other-user write permission.

An overlay can instead write `always-on-watch.json` in the user's
`.config/agentbrew` directory. The hook reads a regular, user-owned file
of at most 16 KiB with no group or other-user write permission.
A settings file that is a symbolic link is ignored.
Environment variables override the directory, project list and cron age
shown below, including empty values. The detector command is file-only.

```json
{
  "ALWAYS_ON_DIR": "/var/run/example-watch",
  "ALWAYS_ON_PROJECTS": "example-project,second-example",
  "ALWAYS_ON_CRON_MAX_AGE": 2100
}
```

The project stamp takes priority. Without a stamp, the hook can match
the last folder name in the Stop event's absolute `cwd` against the list
only if the file supplies the directory or project list. When both come
from the environment, a stamp is required even if the file sets the age.
To replace folder matching, add `"ALWAYS_ON_PROJECT_COMMAND": ["/opt/bin/watch-project"]`
to the file. Use an absolute executable and optional fixed arguments.
The hook appends the folder as one argument, without a shell. The detector
must print one listed ID and exit successfully within one second.
It receives no transcript or event on stdin. Failure allows Stop.

For each enrolled session, use its native session ID as the filename
prefix and these suffixes.

| File | What the writer records |
| --- | --- |
| `<session_id>.project` | One project ID from the configured list |
| `<session_id>.watch` | `pid=<number>` for an active watcher process, or `cron=<id>` after confirming the schedule exists |
| `<session_id>.wrapup` | A regular file when the owner wants to stop |

Write each stamp to a temporary file and rename it into place. Write a
new watch stamp after confirming the watch. A cron stamp remains
valid for `ALWAYS_ON_CRON_MAX_AGE` seconds. The default of 2100 allows
five minutes of delay on a 30-minute schedule. A PID
stamp checks for a process at that PID. Refresh it if the watcher restarts.

A wrap-up stamp, an explicit stop in the latest user text,
`ALWAYS_ON_STOP_GUARD=off`, or the native second Stop event allows the turn
to end. The hook allows the stop when the transcript or stamp identity
cannot be verified. It publishes no transcript or stamp contents.

### Watch several pull requests

Include open PRs from earlier session notes. Run the existing helper as
one background task with `ALWAYS_ON_DIR` set to the enrolled session's
stamp directory. The watcher uses Claude Code's `CLAUDE_CODE_SESSION_ID`
and falls back to `CLAUDE_SESSION_ID`.

```sh
bash hooks/lib/ci-watch-fail-fast.sh owner/repo#123 other/project#9
```

Use `hooks-scripts/lib/ci-watch-fail-fast.sh` after deployment. A quoted
zsh scalar such as `"owner/repo 123"` also works. Each read uses one
GraphQL request for all targets. Before printing `Baseline:`, the watcher
follows “Replaced by” or “Superseded by” references in a closed PR's
recent comments or body. It reads the new set together. Failed or
incomplete reads retry with a growing pause until `--timeout`. Quiet
reads also double the pause up to 120 seconds by default. A rate limit,
missing repository or PR, or TLS verification error stops the watch with exit 3.
The first change in PR state, head or aggregate check state ends the
watch. A red change exits 1. Other changes exit 0. Timeout exits 124.

Wait for the baseline before writing a final line such as
`Watching: owner/repo#124, other/project#9`. Use the resolved targets
or their full GitHub PR URLs. The normal guard switch, second Stop,
wrap-up stamp, live watch stamp and explicit stop request take priority.
Otherwise, for a line naming PRs, the enrolled Stop hook checks the
session's locked `<session_id>.pr-watch` file. A missing target or
an unlocked file triggers a reminder. Lines about people, threads or
documents keep the usual Stop behavior.

The receipt holds only target names. The process holds the lock until
exit. A second watcher cannot overwrite a live session receipt. The next
watch in that session can reuse the unlocked file.

See `hooks/checks/always-on-watch-stop.test.sh` and
`hooks/lib/ci-watch-targets.test.sh` for the covered cases. The watcher fixture sets
its own HOME and DOTFILES_DIR so endpoint wrappers cannot call GitHub.

## Check closeout before Stop

To enable this Claude Code hook, add `closeout-before-stop` to `enabled:` in
the hooks overlay and run `agentbrew sync`. It can share a Stop command
with other checks through the [hook dispatcher](#hook-dispatcher). Set
`HOOK_BYPASS_CLOSEOUT_BEFORE_STOP=1` to bypass it.

- **Status footer.** The hook reads the labels from dotfiles'
  `config/agentfile-owner-rules.yaml` and follows its reference to the installed
  owner workflow. Set `DOTFILES_DIR` for a checkout outside the default
  location. If the rules are unavailable, the footer check is skipped.
- **Rule and skill sync.** A successful Claude Code `Edit`, `MultiEdit` or
  `Write` to a skill or rule source needs a later successful
  `agentbrew sync` in the same turn. Run it as a standalone Bash command.
- **Long-run report.** When at least five minutes elapsed between the
  first tool call and the last assistant message in the turn, the hook looks
  for a successful [Artifact publish](https://code.claude.com/docs/en/agent-sdk/typescript#artifact).
  For private reports or hosts without the tool, use the
  [local HTML fallback](shared-rules.md#long-run-reports).

The hook combines missing steps in one reminder and remembers each reminder
once per session. A file under `${XDG_CACHE_HOME:-~/.cache}/agentbrew/closeout-before-stop/`
stores only the reminder IDs. It can be removed after the session ends.
The hook skips subagent turns and Stops with `stop_hook_active` set. It does
not copy transcript content into the decision log. Memory saves follow the
session-end workflow.

See the [Claude Code Stop reference](https://code.claude.com/docs/en/hooks#stop)
and the [closeout fixtures](../hooks/checks/closeout-before-stop.test.sh).

## Verify code edits before Stop

`verify-before-completion` requires a successful check after the last
code edit in the turn. It reads `file_path` for `Write`, `Edit` and
`MultiEdit`, and `notebook_path` for `NotebookEdit`. This includes
JavaScript and TypeScript modules (`.mjs`, `.cjs`, `.mts`, `.cts`) and
Jupyter notebooks (`.ipynb`). See the [path matcher](../hooks/lib/verification-results.jq)
for all supported extensions. Scratch files outside Git working trees
need no check. An edit whose result is an error (it failed, was rejected,
or a hook refused it) changed no file and needs no check.

## Local checks before Stop

After a code edit, `verify-before-completion` accepts a successful
foreground check that started after the last edit. A plain background check
also counts when the host reports completion with exit code 0 and both the
task ID and tool-use ID match its launch. The host must mark the user row
with `origin.kind` or the queued command attachment with `commandMode`
set to `task-notification`. Bare queue rows and queued chat messages give
no proof. Any later code edit invalidates
the check, even while it waits in a queue. A launch alone gives no proof.
A trailing `2>&1` preserves the exit status. The hook skips malformed
JSON lines. If the host is still writing the last line, earlier edits and
check results still count.

`known_checks` in [the parser](../hooks/lib/verification-results.jq) is the
one list of commands that count. It covers the usual test, lint and type
commands of JavaScript, Python, Go, Rust, Swift, Java, Kotlin, C#, Ruby,
PHP, Scala and C, and the stop message names them. Checks joined with `&&`
count when each part is on the list. A pipe, `;`, `||`, a single `&`, a
listing or dry-run flag, a fix flag or a flag that skips the tests does not
count.

For hook changes,
run `bash scripts/run-hook-fixtures.sh` or a single fixture such as
`bash hooks/checks/verify-before-completion.test.sh`.

A repo's declared gate counts too, when its call has a passing result:
`make lint` (the dotfiles gate), `make lint-full`, `make verify`, `make ci`,
`make test-all`, `make test-changed`, `npm run checkup`, and
`bash scripts/{verify,verify-changed,local-gate,checkup}.sh`. A call with no
result, or one that another hook refused, never counts: no result, no verified.

Other examples include `make test`, `make check`, `node --test`,
`python -m pytest` and `python -m unittest`. Both Python commands also
work with `python3`. Checks run through `heavy-run` count when their
results pass. `cargo clippy` counts with plain arguments and without
`--fix`. A failed check or a local check piped to `tail` does not count.

Both Python commands can have a path, such as
`.venv/bin/python -m pytest`. `uv run` can have its common flags before the
tool, such as `uv run --project sub pytest`. A flag that the
[parser](../hooks/lib/verification-results.jq) does not know gives no proof,
because it could hide what runs. A check can follow one `cd <folder> &&`
and `heavy-run`. A `;`, `||`, `&&` after it, pipe or second line gives no
proof, because it hides the exit code. A `--directory` or `--project`
folder of `uv run` must be in the repository of the edits. Options that only
list or cannot fail, such as `--collect-only`, `--show-files` and
`--exit-zero`, give no proof.

## Repository gates with no hosted CI

A repository with no hosted CI has no hosted run to show. There, its own
gate also counts:

- `scripts/gate.sh`, `scripts/ci.sh` or `scripts/test.sh`, tracked by Git.
- A `package.json` script named `gate` or `ci`, run with `npm run`,
  `pnpm run` or `yarn run`.
- `pnpm gate`, `pnpm verify`, `pnpm check`, `yarn gate` and `yarn verify`,
  when `package.json` has that script.
- `make gate`, with no arguments.

The other gates can have plain words as arguments, but no options. Names
such as `npm run check` or `pnpm test:all` count in every repository, so
they are not in this list.

The hook reads these facts, not the chat:

- Each counted edit is in the same repository as the gate.
- No config of another CI system is in the folder, in `HEAD` or in the
  `origin` default branch.
- GitHub workflows are in none of these places either. So deleting a
  workflow does not help. When they do exist, `gh` reads the
  [Actions permissions](https://docs.github.com/en/rest/actions/permissions)
  of each remote. All must report Actions as off. All these calls share a few
  seconds, well inside the hook's time limit.

When the hook cannot read that state, it blocks and says what it could not
read. Repeating the same local gate gives no new proof. For hosted CI,
use the run ID for the edited commit as described below.

When the transcript repeats a Bash call ID, the hook strips one leading
`cd <path> &&` from each copy and counts it as one call if each copy names
the same foreground check and no code edit separates the copies. Conflicting
calls or repeated results give no verification for that ID.

## Stop while hosted CI is pending

After pushing, start [the fail-fast watcher](ci.md#merge-rule) in the
edited worktree with the CI run ID. When GitHub reports a pending run
for the origin, even with no jobs yet, the watcher creates a temporary
marker in the worktree's Git directory. Its name includes the run's
head SHA and the watcher PID. No GitHub call runs in the Stop hook.

`verify-before-completion` allows the turn to end while the watcher
is live and the edited paths match that commit. Repeated Stops during
the same wait stay quiet. This records no successful check. A launch
message alone, a PR number or a `--rest` watch cannot establish that
the run for this head is pending.

The watcher removes its marker on failure, completion or exit. Stop
checks the process too, in case the watcher died without cleanup.
After the watch ends, read the run result. Without successful verification
the hook blocks again.

## Retry failed calls before stop

`retry-failed-before-stop` (Stop, opt-in) checks the current user turn
for unresolved tool failures. It uses Python 3 to read message rows backward
to the latest real prompt. A long run of attachments cannot hide an earlier
failure in that turn.
An explicit `is_error: true` counts for any tool.
Only MCP calls (`mcp__` prefix) also count connection errors reported in
text alone. A successful Bash search can return a log line that says
“timed out” without triggering a retry.
A task notice or a compaction summary does
not start a new turn; `verify-before-completion` uses the same rule, so
edits before such a row still need a check. A later success or explicit
user denial resolves an attempt when both calls have the same valid tool name and
structured input. Each failure needs a unique call and result ID. A
service or file permission error stays unresolved.
A refused call never ran, so it is not a failure. It also resolves no earlier
failure. A refusal is an error that starts with one of these texts:

- `PreToolUse:<tool> hook error:` (a hook)
- `Subagent spawn denied by a plugin:` (a plugin)
- `Permission for this action`, `this command` or `this tool use`, then
  `was denied` or `has been denied` (auto mode or a built-in check)
- `Permission to use <tool> has been denied`, also with `with command <command>`
  after the tool name (a permission rule)
- `File is in a directory that is denied by your permission settings.`, also
  inside `<tool_use_error>` (a deny rule on a path)
- `No such tool available` or `Tool call skipped:`, also after `Error:` or
  inside `<tool_use_error>` (the host never started the call)

A failed read is not reported, whatever its exit code. It changed nothing, so
there is nothing to retry. A read is the `Read`, `Grep` or `Glob` tool, or a
Bash command made only of read-only checks. Such checks are search, list,
compare and show commands (`grep`, `ls`, `diff`, `test`, `git show`,
`gh pr checks` and the like), also in a chain, pipe or loop. Any other part
keeps the failure reported. So do an output file, a command or process
substitution, a heredoc and a background `&`. The list is `probe_segment` in
`hooks/lib/retry-failed-before-stop.jq`.

`agentbrew-hook` gives the same block without the script. It reads the turn,
the refusals, the read-only commands and the reported call IDs itself
(`rust/agentbrew-hook/src/retry.rs`). The script stays for a machine without
the program, and for each case the program cannot read the same way. A change
to one list goes into both.

Without a
known user turn, the hook allows the stop. It shows validated tool names
and prompts the agent to
verify uncertain outcomes before repeating an authorized, safe action.
If the same tool and structured input failed earlier in this turn, the
reminder tells the agent to fix the cause or report the blocker. It compares
inputs in memory only. A fresh failed call still blocks. Expected nonzero
results can be explained without running the call again.
The reminder runs once for each failed call. `stop_hook_active` allows the
next stop, and later stops skip the calls already reported. A good result can
exit non-zero (`grep -c` with no match), and no retry of it can succeed. The
reported call IDs stay in `${XDG_STATE_HOME:-~/.local/state}/agentbrew/`.
Use `HOOK_BYPASS_RETRY_FAILED_BEFORE_STOP=1` to bypass this reminder.

## Ask the owner about owner-review PRs

With the native runner, Stop also checks for an unsubmitted review.
It pairs successful `gh api` and GitHub MCP review calls with their results
by tool ID. A `PENDING` result with a review ID or the MCP text
`pending pull request created` opens a reminder. Submitting or deleting the
review clears it when the transcript records the action. A completed
`AskUserQuestion` that names the PR after creation also clears it.
An answer of “no” counts, including when the question uses Markdown
emphasis such as `PR **#42**`. An answer about `#420` leaves PR 42 pending.
The Bash reader checks each simple command in order. It skips comments
and heredoc bodies. An incomplete quote or heredoc leaves the call out.
A submit or delete clears the reminder when the call succeeds and only
`&&` follows the command. It must also not depend on `||`. Before `||`,
`;`, a pipe or a new line, the output must show the ID of that review.
That ID counts only when the call has one `gh api` command.
An API creation needs a single JSON result that identifies the review.
Use `HOOK_BYPASS_OWNER_REVIEW_PR_NEEDS_ASK=1` to bypass this check.

The native `skill-scoped-limits` check (opt in) checks explicit targets in
`AskUserQuestion` before the question reaches the user. Probe a PR with
`gh pr view 42 --json state` or MCP `pull_request_read`. For a branch use
`git branch --list fix/demo`. Use the same user turn as the question.
Tool results and skill text do not start a new turn. A missing probe or a
confirmed gone target gives the agent a warning and lets the question through.
An empty local branch list cannot rule out a remote branch. Failed and
ambiguous probe results stay silent.
Use `HOOK_BYPASS_SKILL_SCOPED_LIMITS=1` to bypass the check.

For another read-only probe, run `scripts/record <kind> <target> -- <probe>`.
Use `pr`, `branch`, `draft` or `tab` and a single target token. For example,
`scripts/record pr 42 -- gh pr view 42 --json state --jq .state` prints
`live` or `gone`. Have the probe print a state or an empty result when
absent. A failed command exits without a verdict. The transcript records
the call and result. The hooks never execute a probe.

The warning repeats only when the turn, target or reason changes. Stop
blocks once for the same set of pending reviews across turns. Verify that
the review is still pending before asking. Each check creates an empty
marker under its state directory. When it writes a marker, it removes empty
`.asked` files older than a week. Missing session data, unreadable transcripts
and marker write failures leave the reminder silent. Script-only installs
retain the existing rules below.

`owner-review-pr-needs-ask` (Stop) finds each PR that the session created
or edited with `gh pr create` or `gh pr edit` when a title or body line starts
with an explicit marker such as `Needs owner review` or `Owner's review required`.
A heading, numbered list item, or bold marker also counts.
A sentence that quotes the rule does not mark a PR. Global flags such as
`gh -R owner/repo pr create` still count. The hook uses the shared body reader
for inline text, `-F`, `--body-file`, and `--body "$(cat body.md)"`. A literal
heredoc piped directly from `cat` to `gh pr edit -F -` also counts. A file
read at Stop must still be readable.
A PR that `gh pr view` reports as merged is skipped. Each other one must be
put to the owner before the
session stops: an `AskUserQuestion` call that names it (`#12` or
`/pull/12`), or, in an unattended run, the last message's "Needed from you"
line. Otherwise the hook blocks and names the PRs. The ask says what the PR
does, what privacy code it touches, the risk, and Approve / Reject options.
It also blocks when the last message leaves work waiting on the owner
("ready for review", "awaiting your approval", not negated), there is
something to merge, and there is no merge ask. There is something to merge
when the session ran, with success, `gh pr create`, `edit`, `ready` or `merge` or a
create-pull-request tool, or when the waiting line names a merge. A plan, a
form or another person's PR does not stop the turn. A merge ask is an `AskUserQuestion` or next-step (`wrap_up`) ask that names merge or
approval, or a "Needed from you" line. The block says to ask for merge
approval now with a one-tap answer and to merge on a yes once the hosted
checks are green (owner rule, 2026-11-30).
After three blocks in one session it allows, so nothing is trapped. Use
`HOOK_BYPASS_OWNER_REVIEW_PR_NEEDS_ASK=1` to bypass it.
Enable it in the hooks overlay `enabled:` list.

## Remind to draft the review ask

A review ask has two parts: the reviewers on the PR, and a chat message that
asks them. `review-ask-reminder` (PostToolUse on Bash, Claude Code) adds a
reminder after a plain `gh pr edit <n> --add-reviewer <login>` or
`--add-reviewer=<login>` call. The reminder says to check the request with
`gh pr view <n> --json reviewRequests`, then show the user a draft of the
chat ask. It never sends a message and never blocks.

The decision comes from `hooks/lib/review_ask_event.py`, which uses the
bounded classifier in `hooks/lib/pr-command-target.py`. It reminds only for
a `PostToolUse` event whose `tool_response.interrupted` is `false`. Claude
Code sends a failed call to `PostToolUseFailure`, which this hook does not
use ([hooks reference](https://code.claude.com/docs/en/hooks)). The reminder
still asks the agent to check the request, so an unknown result is never
reported as a success. Compound commands, shell expansions, quoted text,
other flags and other `gh` commands stay silent. A missing Python stays
silent. The reminder does not name the reviewer. MCP reviewer tools and a
chat-channel setting are not covered yet (#822).
Use `HOOK_BYPASS_REVIEW_ASK_REMINDER=1` to bypass it.
Enable it in the hooks overlay `enabled:` list.

## Manual test plan app URLs

The opt-in `manual-test-steps-start-at-app-url` hook checks pull request
bodies on `gh pr create` and `gh pr edit`, including readable body files.
Start the test-plan section with the URL the reviewer should open.
For example, write `1. Open https://staging.example.org/settings`.
The first nonblank instruction accepts HTTPS on any host. Local testing
can use HTTP on `localhost` or `127.0.0.1`. A link in a later step or
another section does not count.

## PR body files in a shared temp folder

The shell that writes a file can expand `$TMPDIR` to a different folder from
the shell that runs `gh`. An older file in the second folder can become the
public PR body, as happened in December 2026 (#2504).

`gh-pr-body-file-shared-tmp` (PreToolUse on Bash) checks `--body-file` and
`-F` on PR and issue writes, `--notes-file` and `-F` on release creation and
edits, and `--input` on `gh api`. It also checks inline PR and issue bodies
that read a file with `$(cat <path>)`. The long flags accept a separate value
or `=`. The API uses `-F` for typed fields.

The hook blocks `$TMPDIR` references, literal paths under the hook's temp
directory, `/tmp`, `/var/tmp`, and macOS `/var/folders/*/*/T` paths, including
their `/private` forms. A random-looking name still points into shared storage.
Use a literal absolute path in the session scratchpad. For a scratchpad inside
a temp root, the hook checks the literal session ID in its path.
The refusal shows the replacement argument for that operation without
repeating the rejected path. Keep the target and operation. Use
`--body-file` for PRs or issues, `--notes-file` for releases and `--input`
for API requests. The fixture writes its decisions to its own scratch log
so repeated test posts cannot count as chat blocks.

You can also create a fresh directory with `T=$(mktemp -d)`, write the file
with an output redirect, a pipe into `tee`, or a copy with `cp`, and pass
`"$T/body.md"` to `gh` in the same shell call. The write must name the file
that `gh` reads.
On macOS, use a template such as `mktemp -d "${TMPDIR:-/tmp}/post.XXXXXXXX"`
if the sandbox restricts the default temp folder.

The hook checks paths from the command text. It resolves simple assignments in
the same call and allows stdin, relative paths, and unresolved variables.
Use `HOOK_BYPASS_GH_PR_BODY_FILE_SHARED_TMP=1` to bypass it.
Enable it in the hooks overlay `enabled:` list.

## Owner text warnings

Add `owner-text-warnings-stop` and `owner-text-warnings` to `enabled:` in
`~/.config/agentbrew/hooks-overlay/manifest.yaml`, then run `agentbrew sync`.
These opt-in checks use Claude Code's final-reply and file-edit payloads.
On other agents, follow the written owner rules when you write a reply or edit a file.

- Stop checks the host's final reply, with the latest assistant text in the
  transcript as a fallback. Give the title after a reference, as in
  `#123 Fix the spinner`, or include it in the link label. The check skips
  code spans, code blocks, block quotes, and URL fragments. Stop warnings
  go to stderr and the hook decision log. They leave the reply in place.
- After Write or Edit, the check looks for added terms such as `globalState`,
  “global state”, or “singleton”. Use a name such as browser-page scope.
  When an edit adds detectable JavaScript or TypeScript access to
  `globalThis` or `Symbol.for`, the check looks for another module that
  already uses either primitive in the same Git worktree. Keep both in a
  single owner module and document its lifecycle and cleanup there.
  The check treats Write content as new and compares Edit replacements
  with their old text. It uses text patterns, so it can miss indirect access.

Set `HOOK_BYPASS_OWNER_TEXT_WARNINGS=1` to skip both checks for a session.
Run the synthetic checks with `bash hooks/checks/owner-text-warnings.test.sh`.

## Pending questions for the owner

When enabled in Claude Code, `async-human-comms-blocks` pauses unrelated tool
calls while `ask_human.md` has `status: PENDING` in any letter case. The block
notice points to the Read tool for opening the file. Claude Code can also use
`AskUserQuestion` to reach the owner. After the owner answers, set
`status: RESOLVED` and retry the blocked call.

## Cross-workspace publishing

The opt-in hook `no-cross-workspace-publish` blocks three commands before the
shell runs them: `gh pr create` to another repo, `gh repo fork`, and
`git push` to a remote that is not the pushed repo's `origin`. It also blocks
`gh pr create` and `git push` from a directory outside the workspace root
(`$CLAUDE_PROJECT_DIR`, else the payload `cwd`). Linked worktrees outside
that path count as part of the workspace if Git reports the same common
directory for both checkouts. An independent clone with the same `origin`
still needs approval. The hook checks the target in linked worktrees too.

The PR check reads `-R`, `--repo`, and `--repo=...` before or after
`pr create`. If the command repeats the repo option, the last value selects
the target. The fork check also recognizes flags before `repo fork`.
The native front sends potential publish commands to the Bash parser.

Git push checks include path-qualified Git commands and the `command` and
`env` prefixes. The hook reads Git's `-C`, `-c`, pager, `--git-dir`, and
`--work-tree` options before it checks the push. An explicit Git directory or
work tree outside the workspace also needs approval.

To publish after the user approves the target in the current session, set
`AGENT_PUBLIC_WRITE_APPROVAL` to a value that includes `repo=<owner/repo>`.
Set it in the agent's environment or as a prefix on the command. The dotfiles
`gh` wrapper reads the same variable and stays as the shell backstop. Repos
listed in `~/.config/agent-gh-allowlist.txt` pass `gh pr create` and
`git push` without approval. They do not pass `gh repo fork`.

The hook checks each publish in a command chain. If you approve a push to
`upstream`, a later push to another repo still needs its own approval or
allowlist entry. The hook blocks the whole chain before the shell runs it
if any publish fails its check.

Separators inside literal quotes stay in the same argument. For example,
you can mention `git push` after a semicolon in a commit message. A push
that follows the commit as a separate command still needs its own check.

### Machine publish settings

Enable `no-cross-workspace-publish` before using these settings. Both lists
default to empty. Leave `/etc/agentbrew/publish.conf` absent or empty for
the normal fast path. The native front checks file size without reading it.

An administrator creates the directory and file as root, with read access
for the hook and no write access for the agent account. Keep administrator
access separate from the agent. Blank lines and comments are optional.
Use one setting per line, for example

```text
issueOnly=git.example.com,example-owner
askFirst=example/project,code.example.com/team/tools
```

- `issueOnly` matches an exact host or owner. It allows reads, opening an
  issue and commenting on an issue. It blocks commits, pushes, PR changes,
  releases and other API writes. Approval cannot lift this restriction.
- `askFirst` matches `owner/repo` on github.com or a host-qualified
  repository path. The first write, including a commit, stops with a
  request for approval.
- To say yes, verify the repository and session ID against your agent
  session. Add the exact `approve=SESSION:HOST/OWNER/REPO` line to the
  administrator file and retry. Remove the line to revoke approval.
  A new session needs a new grant. Missing session IDs cannot use grants.
  `agentbrew config` shows the lists and omits grants.

Both rules check the named destination and the fetch and push URLs of all
checkout remotes. Git resolves URL rewrites and OpenSSH resolves SSH hosts.
Repository paths can include nested groups. For a short `owner/repo` name,
the hook follows the [GitHub CLI host order](https://github.com/cli/go-gh/blob/trunk/pkg/auth/auth.go).
It uses `GH_HOST`, then the sole configured host, then `github.com`.
Specify `owner/name` when creating a repository. The existing workspace
check still applies.

The Bash parser and Python policy cover Git commits and pushes and the
`gh pr`, `issue`, `release`, `repo` and `api` groups. They use repository
flags, `GH_REPO`, host selection and REST paths. Account operations such
as profile updates, notifications and gists are outside the repository
rules. Inline GraphQL queries are reads. A query supplied in a file counts
as a write. Mutations require a repository and follow the write rules.

The policy checks direct commands in loops, conditions, groups and
background jobs. Launcher wrappers and nested shells are outside its
coverage.

## Timing and safety

- Deterministic hooks should complete in under 2 seconds. The exception is
  `session-memory-profile`: it waits up to 2 s for a busy memory server.
- A blocking hook fixture should finish well within the deployed timeout.
  Set a shorter deadline in the fixture. Report a missing decision as a
  test failure. Measure the external commands you expect the hook to use
  with recording shims and set a launch budget for those commands.
  Keep a passing allow case and a passing block case.
  Use `src/hooks/runtime-startup.test.ts` for an example.
- Hooks must not call a model. A blocking hook that waits on an LLM stalls the tool loop.
- Scripts must not mutate the repository unless their manifest verdict is
  `mutate` and the target event supports mutation.
- Every deterministic hook must have at least one adjacent `.test.sh` fixture
  and be covered by `scripts/run-hook-fixtures.sh`. That script (part of
  `npm run verify`) fails and names the missing file when a
  `hooks/checks/<id>.sh` has no `<id>.test.sh`.
- The runner also runs every `hooks/lib/*.test.sh`, so a shared hook library
  keeps its fixture next to it. A failing library fixture fails the gate. The
  coverage rule above stays for `hooks/checks/` only.
- The runner runs each fixture the way a stock Mac runs hooks: `/bin/bash`
  (3.2 on macOS), `PATH` of only `/usr/bin:/bin` plus a shim dir with that
  bash, the real `node`, and `/usr/bin/jq` (Apple's jq 1.7) when present, an
  empty `HOME`, and no other environment. So GNU tools, a newer jq, or the
  owner's dotfiles cannot hide a bash 3.2 or BSD bug. `HOOK_FIXTURES_HOST_ENV=1`
  runs with your own shell instead; `HOOK_FIXTURE_BASH` picks another bash.
- Do not pass a value that can hold a line break to `awk -v`: the one true awk
  (macOS before 27) exits 2 on it. Pass it through the environment and read
  `ENVIRON`. `src/hooks/awk-v-lint.test.ts` reads every hook script and fails
  on the forms that it can prove (`scripts/lint-awk-v.mjs`). It does not follow
  a list that another file or a function argument brings in.
- Bash 3.2 traps that fixtures hit: a `case` pattern inside `"$(...)"` needs
  the leading `(` (`case "$x" in (*a*) ...`); a `{"a","b"}` JSON literal inside
  `"$(...)"` brace-expands, so build JSON with `jq -n --arg`; jq 1.7 cannot
  parse `capture(...)?.n`, write `(capture(...).n)?`. Under `set -u`, an
  empty array expansion `"${args[@]}"` is unbound and exits 1; write
  `${args[@]+"${args[@]}"}`, and add a fixture for the empty case. A test that sets `HOME`
  must first link the real `node` (`node -p process.execPath`) onto `PATH`,
  because Volta and asdf shims look for node under `HOME`.
- Match text in a fixture with a here-string, `grep -q -- "$needle" <<<"$text"`,
  not `printf '%s' "$text" | grep -q`. Under `set -o pipefail`, stock macOS
  `grep -q` exits at the first match, `printf` gets SIGPIPE, and the assert
  reads as "no match". Linux CI does not show it. `scripts/lint-security.sh`
  rejects the pipe form in `*.test.sh` files, with `-q` anywhere in the flags
  or as `--quiet`.
  - The race needs text over `PIPE_BUF` (512 bytes on macOS). The kernel then
    takes the text in more than one write, and `grep` can exit between them.
    Text of 512 bytes or less goes in one write and never fails.
  - This caused the missing stderr line in #2096 and #2143. The
    `tests-adapt-to-production` block message is 698 bytes, so the old assert
    failed in 10 of 10 runs. The `comment-proportionality` warning is
    383 bytes, so it failed only when the hook stderr got one more line. One
    150-byte line (such as bash 3.2's `fork: retry` warning when the Mac is
    out of processes) made the old assert fail in 279 of 300 runs. The
    here-string form failed 0 of 100 runs under load 50 to 230.
  - A POSIX `sh` library has no here-string. Count matches with `grep -c`
    instead: it reads all input, so the writer never gets SIGPIPE.
    `hooks/lib/strip-agent-attribution.sh` does this in
    `_agent_attr_text_matches` (#2220). A `# pipefail-ok` note does not make
    a `printf | grep -q` pipe safe: `printf` is the writer that gets SIGPIPE.
    Keep that file the same as the dotfiles copy.
- Cap matches inside `awk` instead of piping `awk` into `head` in a hook
  script. Under `set -o pipefail`, `head` exits once it has enough lines;
  when the remaining `awk` output passes the pipe buffer (16 KB on macOS,
  64 KB on Linux), `awk` gets SIGPIPE and the hook exits 141 (#1978). Print
  only what the warning uses (`if (!found) { print ...; found = 1 }`, or
  `shown < 3`) and let `awk` read all of stdin so the writer never gets
  SIGPIPE. Do not make `awk` exit early on a pipe either: that SIGPIPEs the
  writer (`goal-judge-claims.test.sh`). `scripts/lint-security.sh` rejects a
  multi-line `awk` program closed by `' | head`.
- Every bypass must be discoverable from the script header and the manifest's
  `bypassEnvVar`.
- PRs that change high-impact agent artifacts must include same-PR deterministic
  tests, behavioral evals, or `Agent artifact test exemption: <reason>` in the
  PR body. A new `run-goal/evals/cases/*.json` counts as a behavioral eval.
  `gh-pr-agent-artifacts-require-tests` enforces this for `gh pr
  create` and for edits that replace the body. This hook and
  `gh-pr-skill-requires-evals` skip body checks for label, title and
  reviewer edits. They still check edits with `--body`, `-b`,
  `--body-file` or `-F`, even when the file cannot be read.
- `gh-pr-skill-requires-evals` checks `skill-plugins/<plugin>/<skill>/SKILL.md`
  for every plugin, including `workflow`. It compares with `--base` or `-B`,
  the current branch's `gh-merge-base` on create, or the PR base from
  `gh pr view` on edit. It prefers the origin ref over the local branch.
  If the base is unavailable, it keeps the default branch check.
  For a chain like `cd folder && gh pr create --base parent`, the parser
  cannot select `parent`. Run `gh pr` separately from the target directory.
  New skills must include
  `evals/evals.json` in the same PR. Edits to existing skills without
  eval changes trigger a warning.

## Guard hook budget

Claude Code ignores a `PreToolUse` hook that passes its `timeout`, so the
guarded action runs. A unit test with no time limit does not show this. One
process start can cost 1 second or more on a busy managed Mac. A deny hook
must finish well inside its timeout:

- Keep the timeout at 15 seconds or more. Sync writes 15.
- Start as few processes as possible. Read the input with one `jq` call, not
  one per field. Do the rest in bash (`${var##*/}`, `[[ ]]`), and leave early
  when the call is not relevant.
- Keep the time in line with the size of the command. Never scan the whole
  text again for each line or character. In bash 3.2, `${var//x/}` on a 20 KB
  command takes far longer than the timeout; use `tr`.
- End every folder walk on a relative path too. A walk that stops only at `/`
  loops forever on `.`.

`src/hooks/guard-budget.test.ts` runs every `block` guard of the manifest with
relative paths, a compound command and a 20 KB command. Only recording shims are on `PATH`. A
guard fails when it gives no decision before its timeout, or starts more
processes than the budget. A few older guards have a higher number in
`OVER_BUDGET`: lower it when you can, and never add one. When a guard needs a
program that has no shim, add the program to `TOOLS`. The count leaves out a
program that a script calls by absolute path, or after it sets its own `PATH`.

A guard change counts as live only after `agentbrew sync` and a fresh
`claude -p --debug hooks` run show `finished with status 0` for the hook, not
`timed out`. In a [dispatcher](#hook-dispatcher) group, check the group's line.

## Check deployed hook scripts

Run `agentbrew hooks verify --agent claude-code --json` to check the
registered commands and their tracked script copies. A stale deployed script
gets its own drift entry with the hook ID. The check compares regular files
for active manifest entries that the deployment inventory tracks. It uses
the agent's exact managed hook IDs when available. Older records use the
managed event group and the deployment inventory. User-owned copies stay
untouched.

Run `agentbrew sync --only hooks` to refresh a tracked copy, then run verify
again. Registration drift remains a separate entry.

## Hook dispatcher

A Bash tool call used to start one hook process per check. Each process
started `bash`, loaded the shared libs (about 55 ms of CPU, mostly the
endpoint-path bootstrap) and read stdin again. The dispatcher runs every check
of one event and matcher in one process.

**Wiring.** For Claude Code, `agentbrew sync` writes one command per event,
matcher and timeout, in place of one per check:

```text
<agentbrew-hook> run-group <id> <id> ...
bash ~/.claude/codeassist/hooks-scripts/dispatch.sh [--front <agentbrew-hook>] <id> <id> ...
```

Sync writes the first form when the binary's `--help` lists `run-group` (see
[Native group runner](#native-group-runner)). Else it writes the second: an
older binary would reject `run-group`, and every check of the group would be
skipped.

The ids are the deployed check scripts, in manifest order, without repeats.
`dispatch.sh` and its helpers (`lib/dispatch-shims.sh`, `lib/dispatch-merge.jq`)
deploy with the checks. The group's timeout is the check timeout times the
number of checks, at most four times. The code is `src/hooks/dispatch.ts`.
Sync and `agentbrew hooks verify` both call it, so they expect the same form.

A hook stays its own command when it is alone in its group, has `async`, `if`,
`once` or `statusMessage`, has `isolate: true` in the manifest, or is not a
plain `bash <deploy folder>/<id>.sh` command. That includes the dotfiles
guards (`~/.config/dotfiles/hooks/<id>.sh`), which keep their own ordering and
interpreters. Codex keeps one command per check: each changed definition needs
a new trust review there.

**Setting.** `agentbrew config set hookDispatcher off` goes back to one command
per check on the next `agentbrew sync`. `AGENTBREW_HOOK_DISPATCH=0` or `1`
overrides the setting; the test suite sets it to `0`.

**Contract.** The dispatcher has no verdict of its own.

- It reads stdin once. Each check gets the same text, and runs in a subshell of
  the dispatcher, so its `exit`, `set`, variables and `cd` end with it.
- Checks run in the order of the arguments. The first check that exits 2 ends
  the run: its stderr and exit code 2 are the result, and no later check runs.
  The message is the check's own. After it, stderr carries the texts of the JSON
  that earlier checks printed: the agent reads no JSON on exit 2.
- Any other exit code is a non-blocking error, as before. Its stderr passes on
  and the run goes on. With no JSON to print, the first such code is the exit
  code. With JSON to print the exit code is 0, because the agent reads JSON
  only then.
- When one check prints JSON, it passes through unchanged. When several do,
  `lib/dispatch-merge.jq` merges them: texts (`reason`, `systemMessage`,
  `additionalContext`) join in order, a block decision wins, a permission
  decision takes the strictest value (`deny`, `ask`, `allow`), `continue: false`
  wins, and `updatedInput` merges in order.
- **Rewrite order.** A check that prints `updatedInput` changes `tool_input`
  for the checks after it. Rewrites apply in manifest order, and a later
  check sees the earlier rewrite.
- `HOOK_BYPASS_*` switches work as before; each check reads its own.
- A check starts with the `PATH` the dispatcher was given. Its own `source` of a
  lib applies the `PATH` the libs set up, as a lone `bash <check>` does, so a
  check that saves its caller's `PATH` first still sees the caller's.
- The event goes to each check from one temp file in `TMPDIR`, or in `/tmp`
  when `TMPDIR` is missing or cannot be written. The dispatcher removes it on
  exit, also on `TERM`, and calls `/bin/rm`, so a test `rm` on `PATH` never sees it.
  With no writable folder it exits 1 and runs no check.
- `--front <binary>`: the dispatcher first runs
  `AGENTBREW_HOOK_NATIVE=only <binary> run <id>` for each check. Exit 0 means
  a [native front](#native-fronts) answered, and the script does not start.
  Exit 75, 64 or 127 means no answer: the check runs in the dispatcher. Any
  other exit code is the check's own result (an older binary starts the
  script itself). Sync writes `--front` when the binary is on `PATH` at a
  path that needs no shell quoting.
- The libs and shims load on the first check that runs as a script. A run in
  which every check is answered by a front loads nothing.
- If the libs cannot load, each check runs as `bash <check>`, the old way.

**Shims.** `lib/dispatch-shims.sh` makes a check cheap inside a subshell, and
changes no lib file. A lib file is pinned by hash in
`rust/agentbrew-hook/src/pins.rs`, and an edit turns the native fronts off
until a new binary ships. The shims are functions in the dispatcher process.
A subshell inherits them; a `bash <check>` child does not, so a check run alone
never sees them. Keep apostrophes out of comments inside `$(...)` in
`dispatch.sh`: bash 3.2 misparses them.

- `source` does nothing for a lib the dispatcher loaded already.
- `json_get` answers `.tool_name`, `.hook_event_name`, `.tool_input.command`,
  `.tool_input.file_path`, `.cwd` and `.session_id` from one `jq` call, when the
  input text is the dispatcher's. Other paths and other text ask `jq`.
- `log_decision` writes the row in bash when every field is printable ASCII,
  with the bytes `jq` would give. It caches the tool call ID for the event.
  Stop refusals, Stop report rows, successful `chat-facts` rows and non-ASCII rows use the library.
  `HOOK_DISPATCH_FAST_LOG=0` turns this off.

**Tests.** `hooks/lib/dispatch.test.sh` covers the contract above.
`HOOK_FIXTURES_DISPATCH=1 bash scripts/run-hook-fixtures.sh` runs every
`hooks/checks/*.test.sh` through the dispatcher: each check script gets a
one-line prefix that hands its run to `dispatch.sh` with its id. The fixture
sees the exit code, stdout and stderr that the dispatcher gives. A check with
`isolate: true` runs as it is, and so does a copy of a script that a fixture
makes elsewhere (the dispatcher would run the original).

**Measure.** `bash scripts/hook-chain-bench.sh --runs 10 <id>...` times the
PreToolUse Bash chain on one `git status` event, once as one process per
check and once through the dispatcher, and prints the median CPU (user plus
system) of each.

**Known limits.** The dotfiles guards are separate commands, so a Bash call
still starts them beside the dispatcher. The dotfiles `block-local-tests`
and this repo's `block-local-tests` are two different scripts with one name
(each guards its own checkout); both run, because the dispatcher keys on the
script, not the name. A native `dispatch` verb in `agentbrew-hook` would run
all fronts in one process and start the dispatcher only for the rest.

## Native group runner

A dispatcher command starts `bash` for every tool call, also when a
[native front](#native-fronts) can answer each check. `agentbrew-hook
run-group <id>...` runs the group itself:

1. It reads the event once. It asks the front of each check, in order, in its
   own process. An allow or a bypass prints nothing and exits 0, so such a
   check needs nothing else. Its log row is the script's row. A check whose
   front would block counts as not answered here: the dispatcher asks the front
   again and merges what it prints.
2. When every check has an answer, it exits 0. No `bash` starts.
3. At the first check with no answer, it starts
   `bash <scripts folder>/dispatch.sh --front <itself> <the rest>` and passes
   the event on. It replaces itself with that `bash`, or stays as its parent
   when the command has a time limit ([Late hooks](#late-hooks)). So the
   order, the first block, the merged output and rewritten input stay the
   dispatcher's own.

A check after the first unanswered one is asked by the dispatcher, one process
each. `AGENTBREW_HOOK_NATIVE=0` and `=only` work as for `run`: `only` exits 75
when some check needs its script. With no `dispatch.sh` in the scripts folder
a group that needs a script exits 127.

The code is `rust/agentbrew-hook/src/group.rs`, and
`rust/agentbrew-hook/tests/group.rs` compares it with `dispatch.sh`.

## Late hooks

Claude Code ignores a hook that passes its time limit, and the tool call runs
with no check. So on `PreToolUse`, `run`, `run-group` and `run-dotfiles` end
before that limit.

- **Limit:** the `timeout` of the same command under `PreToolUse` in the user's
  `settings.json` (`CLAUDE_CONFIG_DIR`, else `~/.claude`). A command with no
  `timeout` has 600 s.
- **Deadline:** the limit minus 10 s, or minus a fifth of a shorter limit
  (50 s for 60 s, 12 s for 15 s).
- **At the deadline:** the runner stops the hook's process group. It copies the
  hook's output through itself, so a child that left the group cannot hold the
  agent's pipes open.
- **Guard:** exit 2. The message names the late check and says what to do. A
  group is a guard when one of its checks has `verdict: block`. A hook that the
  built-in manifest does not know, such as a dotfiles or overlay hook, counts
  as a guard. When `bash-hooks` times out, no step ran. Submit one step per
  call and check each result. Save a long inline script with the Write tool,
  then run it alone (`bash <script-file>`). If a short step still times out,
  preview a report with `agentbrew report --title 'slow guard' --body-file
  <file> --dry-run`.
- **Other hooks:** exit 0 and one line that names the late check.
- **Log:** one row with `decision` `block` or `warn` and a `reason` that starts
  with `late: `. `agentbrew metrics` counts these rows.

**No deadline**, so these run as before:

- Other events, such as `Stop`: a verdict that arrives before the agent's limit
  still counts there.
- `bash dispatch.sh` and `bash <script>.sh` without the native runner.
- Other agent hosts, such as Codex.
- A command in project or local settings, or an `async` one.
- A binary path that needs shell quotes.

With a deadline the runner stays as the parent of the script. `dispatch.sh`
writes the check it runs to the file in `AGENTBREW_HOOK_PROGRESS`. The code is
`rust/agentbrew-hook/src/deadline.rs`.

## Native entry point

`agentbrew-hook` is one native binary that runs a hook. Its source is
`rust/agentbrew-hook/`; it has no dependencies.

`agentbrew-hook lazy-mcp <command> [args...]` relays newline-delimited MCP
messages over stdio. On a cold start it saves successful initialization
and tool discovery results under `$XDG_CACHE_HOME/agentbrew/mcp` (default
`~/.cache/agentbrew/mcp`). Delete that directory to force fresh discovery.
Each requested protocol version has its own file for the exact command
and arguments, including the package version. If the cache is unavailable,
the starter runs the server without caching.
With `--npm-bin <name>` before the command, the starter resolves the pinned
package and launches its executable directly. If lookup fails or takes
more than 30 seconds, the starter uses the original command.

On a hit, the starter answers initialization, ping and tool discovery.
Notifications alone leave the server idle.
The first other request starts the server, replays initialization and
checks the tool list. A change triggers `notifications/tools/list_changed`.
On input closure, termination or loss of the client process, the starter
closes the server input and drains replies. After three seconds it sends
SIGTERM to the server group. After another second it sends SIGKILL if needed.
On termination or client loss during a server start, it sends SIGTERM at once.

`agentbrew-hook run <id>` first asks the hook's [native front](#native-fronts)
for a verdict. A front gives only the cheap allow and bypass verdicts, and
the block of `retry-failed-before-stop`. For
every other event the binary runs
`bash <scripts folder>/<id>.sh` in its own place, or as its parent when the
command has a time limit ([Late hooks](#late-hooks)). The script gets the same stdin, stdout,
stderr and environment as a direct `bash` call. So it reads the same hook
event and gives the same verdict.

`agentbrew-hook run-dotfiles <id>` runs the executable
`~/.config/dotfiles/hooks/<id>.sh`, in its own place or under a deadline. Its shebang selects the interpreter.
There is no shell wrapper. The script keeps its own path for helper lookups.
This command ignores the deploy folder and any native front with the same ID.
It requires an absolute `HOME` and the same ID format as `run`.

- **Scripts folder:** `AGENTBREW_HOOK_SCRIPTS_DIR` when set, else
  `~/.claude/codeassist/hooks-scripts`, where `agentbrew sync` deploys.
- **Hook ID:** letters, digits, `-` and `_`. A path is refused.
- **Exit codes:** the hook's own. The binary's own errors are 64 (wrong
  arguments) and 127 (no such script, or no `bash`). They are never 2, so
  they never block a tool call.
- **Version:** `--version` prints the version that the build stamped in.

**Sync writes the command.** When `agentbrew sync` finds `agentbrew-hook` on
`PATH`, it writes each Claude Code hook command for a deployed script as
`<full path of the binary> run <id>`, for example
`/opt/homebrew/bin/agentbrew-hook run no-git-add-all`. The full path lets the
hook run when Claude Code has a shorter `PATH` than your shell.

- **Dotfiles:** sync routes a direct `~/.config/dotfiles/hooks/<id>.sh`
  command (or its absolute path) through `run-dotfiles` only if the binary
  lists it in `--help`. With an older binary the script still runs directly.
  `agentbrew hooks verify` names the binary and suggests
  `brew upgrade agentbrew-hook` once. This note leaves the exit code and
  JSON output unchanged. It does not trigger scheduled repair.
- **No binary:** sync writes `bash <scripts folder>/<id>.sh`, as before. No
  hook is lost.
- **Binary installed or removed later:** `agentbrew hooks verify` reports each
  command in the other form as a missing hook. The next sync, or the scheduled
  repair, rewrites it in place. Your own hooks keep their position.
- **Codex:** keeps `bash` commands. A changed hook definition needs a new
  trust review there.
- **Other commands:** sync leaves wrappers, arguments and other script paths
  unchanged. Orca owns its entries and restores them at startup. Sync preserves
  them to prevent duplicates. [S10 and its gauges](../revamp/STORIES.md#s10-hook-ownership)
  exclude them.
- **`AGENTBREW_HOOK_BIN`:** names the binary to use instead of the `PATH`
  lookup. An empty value keeps `bash` commands. The test suite sets it empty,
  so a test never uses an installed binary. The scheduled repair does not see
  a value from your shell, so do not set it there.

The code is `src/hooks/native-entry.ts`. Sync and the drift check both call
it, so they always expect the same command form.

### Native fronts

`agentbrew-hook pins --check <dir>` prints affected hook IDs, one per
line, for a deployed scripts directory. Empty output on success means
the installed scripts with native support match. A changed shared library
affects each hook that uses it. The command runs no scripts.

Before deployment, sync passes the source hooks directory and
`id=source` arguments for the resolved manifest, including overlay paths.
A match skips Homebrew and Git. On drift, sync first checks that the
executable link resolves inside `<brew --cellar>/agentbrew-hook/<version>/`.
Sync resolves the Cellar too. Other installations get advice only.
If the local formula version is equal to or older than the installed
version, sync tries one fast-forward pull of `fyodoriv/tap` with a 20-second
limit. The pull asks no questions by default. A BatchMode option in the
SSH command itself takes precedence. On failure, sync warns and continues. On success,
it reads the formula again. Sync attempts `brew upgrade fyodoriv/tap/agentbrew-hook`
only for a newer binary-only formula. Sync disables
Homebrew cleanup, records the link target and verifies the program with
`--version` even on failure or timeout. If the program no longer runs,
sync restores the previous link and verifies it before continuing.
If recovery fails, sync stops with a reinstall command. Otherwise it
reports a recovery or checks the pins again.
If drift remains, the scripts still run and sync prints the count and
repair command. A binary without the check gets advice without a guessed
count. A checkout ahead of the release may need to wait for the next one.
`agentbrew doctor` checks deployed files. Neither doctor nor a sync preview
runs Homebrew for this check.

Most tool calls are harmless, and a hook script ends them on an early
`verdict_allow` or `verdict_bypass`: the tool is not Bash, the command has no
`git add`, the file is not a test file. A native front is that early part of
one hook, written in Rust (`rust/agentbrew-hook/src/fronts.rs`). The binary
answers such a call itself and starts no `bash`, `jq`, `perl` or `python`.

- **A front exits 0 and appends the same [decision-log](#decision-log) row as
  the script:** same keys, same order, same reason text. It never warns or
  changes a command. The [review and live probe reminders](#ask-the-owner-about-owner-review-prs)
  add native decisions for Stop and PreToolUse.
- **Any doubt goes to the script.** The front steps aside, and the script
  runs on the same event, when: the event can end in a warning, or in a block
  that the front does not give;
  the hook's `HOOK_BYPASS_*` switch is set; the event is not one JSON object;
  a value the hook reads is not a string, or holds text outside printable
  ASCII, tab and newline; or `HOOK_TOOL_NAME`, `HOOK_EVENT_NAME`,
  `HOOK_LATENCY_MS` or `HOOK_SESSION_ID` is set. Where a script tests a
  regular expression, the front tests a simpler condition that is true only
  when the expression cannot match.
- **Transcript scans.** `a-pr-is-not-ready`, `owner-review-pr-needs-ask`,
  `retry-failed-before-stop` and `verify-before-completion` read the session
  transcript. Their fronts scan it (`rust/agentbrew-hook/src/scan.rs`) and
  answer only when it holds nothing to check: no `pr` command in the session;
  no `gh pr create` or `edit`, and a last message with no "review" or
  "approval"; no failed tool call in this turn; no code edit in this turn.
  Each scan parses only some rows. A row that it parses and cannot read sends
  the event to the script:

  | Hook | Rows it parses |
  |---|---|
  | `a-pr-is-not-ready` | each row that may name `Bash`; the whole file must be UTF-8 |
  | `owner-review-pr-needs-ask` | every row |
  | `retry-failed-before-stop` | the rows of this turn that hold the bytes `"message"`, as its script |
  | `verify-before-completion` | the rows of this turn, and earlier rows with a text `message` |

  `retry-failed-before-stop` is more than a scan: see the next point.

  A transcript over 64 MB goes to the script.
- **A front is bound to the files it was checked against.**
  `rust/agentbrew-hook/src/pins.rs` holds a hash of each fronted hook script
  and of each `hooks/lib` file the script names. The front answers only when
  the deployed files have those hashes. After an overlay, an edit or a sync
  from another release, the script runs, as before this feature.
- **The script gets the event again.** A front reads stdin. When it steps
  aside, the binary puts the event in a nameless temp file (mode 600, removed
  before use) and starts the script with that file as stdin. It still
  replaces itself with `bash`, so no process stays between the agent and the
  script.
- **No `jq` needed.** A script fails with an error when `jq` is missing. A
  front answers without it. Such a machine sees the `jq` error on the first
  event that needs the script.
- **`AGENTBREW_HOOK_NATIVE=0`** turns every front off. `=only` never starts a
  script: an event that needs the script exits 75. The parity checks and the
  bench use `only`.
- **Some quiet paths are narrow.** `closeout-before-stop`,
  `judge-plain-language-stop` and `owner-text-warnings` read a transcript or
  prose. Their fronts answer only a plain case: a repeated or subagent Stop,
  an empty transcript, a short reply, or a reply with no number. Any other
  Stop goes to the script.
- **No front:** the `perf-record` hooks and the hooks that run once per
  session. The [benchmark](#benchmark) lists a hook without a front as `bash`.
  `perf-record` stays in bash because it matches redaction rules as POSIX
  regular expressions, and the crate has no dependency that can.
  The shared recorder starts jq once for ordinary calls. If the payload
  contains both `"Bash"` and `sleep`, or a JSON Unicode escape could hide
  either, it also uses jq to extract the Bash command for the Perl classifier.
  A Bash command without `sleep` gets `not-observed-v1`. Missing commands
  or unavailable classifiers keep `unknown-v1`.
- **Native retry block.** `retry-failed-before-stop` blocks often, and its
  script start was the slow part, so its front gives the block too. It prints
  the script's message and writes the script's state file. The parity checks
  compare both on every fixture, so it needs no
  [report-only week](#report-only-week) of its own. It leaves to the script: a
  hook in its report-only week, a number in a tool input that is not a whole
  number, and a command with text outside plain ASCII outside its quotes.
- **Other blocks stay in bash.** A new native block needs the same parity on
  fixtures that reach the block.

**When you change a hook script that has a front,** or a `hooks/lib` file
that such a script names, the Rust test
`each_reviewed_hash_is_the_hash_of_the_file_in_this_tree` fails and prints
the new hash. Read the hook's function in `fronts.rs`. Check that it still
gives the verdicts and reason texts of the script's early exits, and change
it when it does not. Then put the new hash into `pins.rs`. Until then the
front stays off for that hook; nothing breaks, the hook is only slower. To
add a front, write its function, add it to `FRONTS` and add its hashes.
The hash update stays a manual step on purpose: it is the moment when a person
or an agent compares the front with the new script.

These checks compare each front with its script:

- `rust/agentbrew-hook/tests/fronts.rs` runs each front and its script on the
  same events. Exit code, stdout, stderr and decision-log rows (the timestamp
  apart) must be the same. It also holds, per hook, commands and edits that
  can end in a block; the front must step aside for each, except the
  [one native block](#native-fronts), which must equal the script's.
- `HOOK_FIXTURES_NATIVE=<binary> bash scripts/run-hook-fixtures.sh` runs every
  `hooks/checks/*.test.sh` from a scratch tree in which
  `scripts/hook-native-parity.sh` stands in for each hook script. It gives
  each fixture event to the front and to the script, and fails on any
  difference. It prints how many calls the binary decided. A copy of a hook
  script that a fixture puts in another folder runs as the plain script, with
  no comparison.
- The unit tests in `fronts.rs` hold the reason texts and the cases that
  must reach the script.

The `Rust agentbrew-hook` workflow runs them on a pull request that changes
the crate, a hook script or a `hooks/lib` file.

**What this does not do yet.** The other slow paths (a real `git add`, a `gh pr`
body, a Stop with a transcript) still start `bash`. Porting block logic into
the binary needs each hook's false-block count first
([#1802](https://github.com/fyodoriv/agentbrew/issues/1802)), so it is a
later step, one hook at a time.

### Benchmark

`agentbrew-hook bench --fixtures --json` times every hook and prints the
median. Story S10 reads its `median_ms` and needs it under 10 ms.
S10 runs the bench with `--max-load 4`. It reports incomplete, not red or
green, when the bench exits 75 or when `load_1m_after` is above 4. So a
median taken on a busy machine never decides S10.

```bash
agentbrew-hook bench --fixtures --json | jq '.median_ms'
agentbrew-hook bench --fixtures --json | jq '.groups'
agentbrew-hook bench                      # a table, slowest hook first
```

- **Groups:** the bench also times each dispatcher group in
  `~/.claude/settings.json`, with the command as sync wrote it, on the fixture
  event of its event and matcher. `groups` has `event`, `matcher`, `checks`,
  `median_ms`, `min_ms`, `max_ms`, `exit`, `timed_out` and `native` (no `bash`
  started). `median_ms` at the top stays the per-hook median. A group on a
  once-per-session event, a command that needs shell quoting, or a
  `dispatch.sh` outside the scripts folder is not timed.

- **Hooks:** the entries of `hooks/manifest.yaml`, built into the binary.
  A hook whose script is not in the scripts folder is skipped.
- **Fixtures:** one harmless event per hook that fits its event and the
  first tool in its matcher (Bash runs `git status`, Write writes a small
  file). Hooks on `SessionStart`, `SessionEnd`, `PreCompact` and
  `Notification` are skipped: they run once per session and may start
  background work.
- **Timing:** each run starts `agentbrew-hook run <script>` and stops the
  clock when it exits. So a hook that starts `bash` is timed with that
  start, and a hook whose [native front](#native-fronts) answers is timed
  without it. One untimed run per hook warms the file cache.
- **Native or bash:** one more untimed run per hook, with
  `AGENTBREW_HOOK_NATIVE=only`, tells if the front answered the fixture. The
  table marks each hook `native` or `bash`. A front that is off (the
  deployed script differs from the one it was checked against) shows as
  `bash`. Run the bench with `AGENTBREW_HOOK_NATIVE=0` to time the scripts
  alone.
- **Median:** each hook's median over `--runs <n>` runs (default 5), then
  the median of those, so each hook weighs the same. The default 5 is the
  smallest count that repeats on an idle machine (see below).
- **Isolation:** hooks run in a scratch `HOME` and working folder, with a
  scratch `HOOK_DECISIONS_LOG`, so the bench never writes your logs.
- **Output:** JSON with `median_ms`, `hooks_timed`, `hooks_native`,
  `runs_per_fixture`, `load_1m_before`, `load_1m_after`, `groups`, `hooks`
  (slowest first: `id`, `event`, `tool`,
  `median_ms`, `min_ms`, `max_ms`, `exit`, `timed_out`, `native`) and
  `skipped` (`id`, `reason`). A run over 10 s is stopped and timed at 10 s.
  With no script to time, it exits 127.
- **Load average:** the bench reads the 1-minute load average when it
  starts and when it ends (`/proc/loadavg` on Linux, `sysctl vm.loadavg` on
  macOS). It prints both, or `null` when the system does not report it.
  `--max-load <n>` refuses to run, with exit 75 and a reason, when the load
  at the start is above `<n>` or cannot be read.

**Read a median as a fact only from a quiet machine.** On a busy machine two
runs in a row differed by 28% at 5 runs per fixture and by 52% at 15 runs
(load average 34 to 57). On an idle machine the default 5 runs is enough:
on a GitHub-hosted Linux runner (load 1.7 to 2.0), two runs in a row gave
0.51 and 0.51 ms at 5 runs, 0.51 and 0.50 ms at 10, and 0.50 and 0.50 ms
at 15 ([#2296](https://github.com/fyodoriv/agentbrew/issues/2296)). There
native fronts answered most timed hooks, so a machine where more hooks
start `bash` can need more runs. So time with a load guard, two runs
in a row:

```bash
for i in 1 2; do
  heavy-run --exclusive agentbrew-hook bench --fixtures --json --max-load 4 \
    | jq '{median_ms, load_1m_before, load_1m_after}'
done
```

If the two medians differ by more than 20%, or `load_1m_after` is above 4,
do not use the order to pick which hook to port first. Run again on a quieter
machine, or raise `--runs`.

Its tests run real hook scripts both ways and compare exit code, stdout,
stderr and, for a native front, the decision-log rows:

```bash
heavy-run cargo test --locked --offline --manifest-path rust/agentbrew-hook/Cargo.toml
```

The `Rust agentbrew-hook` workflow runs them on pull requests that change the
crate, a hook script or a `hooks/lib` file. It also runs the hook fixtures
against the binary ([Native fronts](#native-fronts)) and builds the Linux
and Apple silicon archives.

**Install.** Each release that the `Release on need` workflow makes carries
the binary, for macOS on Apple silicon and for Linux on x86-64. The first one
is the first release after `v0.3.4`.

```bash
brew install fyodoriv/tap/agentbrew-hook
agentbrew-hook --version   # prints the release version
```

Homebrew may refuse a formula from a tap that you have not trusted yet
([Tap-Trust](https://docs.brew.sh/Tap-Trust)). Then run
`brew trust --formula fyodoriv/tap/agentbrew-hook` and install again.

Two jobs of the release workflow ship it, after the GitHub Release exists:

- `agentbrew-hook binary` runs once per platform, and only when the release
  lacks an archive.
  `scripts/build-agentbrew-hook.sh <version> <rust-target> <out-dir>` builds
  the archive (`aarch64-apple-darwin` or `x86_64-unknown-linux-musl`) and
  checks the binary reports `<version>`. Both platforms build on Linux, so a
  release never waits for a hosted Mac runner. For the Mac file,
  `scripts/install-mac-cross-tools.sh` installs Zig and `cargo-zigbuild`,
  each pinned by version and SHA-256. Zig signs the file ad hoc. Linux cannot
  run it, so the script reads its version mark
  (`agentbrew-hook-version=<version>;`) and checks that the file holds a code
  signature. The
  [macOS nightly](ci.md#what-runs-where) checks the signature and runs a
  Linux-built file on a real Mac. The job attaches the archive to the
  release. It never replaces a complete archive, because the formula pins
  that file's SHA-256. It does replace a half-uploaded one.
- `agentbrew-hook Homebrew formula` downloads the published archives.
  `scripts/release-on-need.mjs hook-tap <version> <archives-dir>` hashes them
  and writes `Formula/agentbrew-hook.rb` to `fyodoriv/homebrew-tap`. The
  formula text comes from `scripts/agentbrew-hook-formula.mjs`. A missing
  platform archive or a tap error fails the job.

A failed upload or tap write is retried by a re-run of the failed jobs, or
by the next run on `main`: a run with no new release to make finishes the
newest release. `scripts/release-on-need.mjs tap-behind` tells whether the
tap still needs this agentbrew-hook version, so a push after a complete
release starts no formula job. A tap write never lowers the tap's version.
See the README "Releases" section.

## Adding a hook

1. Add or update the script under `hooks/checks/`.
2. Add an adjacent `.test.sh` fixture that proves the intended verdict.
3. Add the manifest entry with explicit `agents:` if the hook is not portable to
   every hook-capable target. A guard hook (`verdict: block` on `PreToolUse`) also meets the
   [guard hook budget](#guard-hook-budget).
4. Run:

   ```bash
   bash scripts/run-hook-fixtures.sh
   tsc --noEmit
   npm run test:all
   ```

   While you iterate on one hook, run only its fixture file:
   `HOOK_FIXTURE_FILTER=<hook-id> bash scripts/run-hook-fixtures.sh`.
   The filter matches part of the file name. Run the full set once at the end.
   A long fixture can split its cases into named groups that run in
   parallel, each in its own scratch folder. `goal-judges-before-stop.test.sh`
   does this: `--list` names its groups, `bash
   hooks/checks/goal-judges-before-stop.test.sh round9 codex` runs only those,
   and `GOAL_JUDGES_TEST_JOBS=<n>` caps how many groups run at once.
   To run the notification cases, use
   `ONLY=notify bash hooks/checks/goal-judges-before-stop.test.sh`.
   `ONLY` matches a literal part of each group name, including when you
   pass group names or `--list`. Each selected group uses the same setup
   and assertions as the full suite. A filter with no matches exits with
   status 2. Use `ONLY=notify bash hooks/checks/goal-judges-before-stop.test.sh
   --list` to see which groups match before running them. The `selection`
   group checks the filter in the hosted hook fixtures.
   The runner prints each start and finish. Read `group wall s (cpu):`
   for elapsed and CPU seconds per group. It replays failed groups' output
   in full. Missing functions, unlisted groups, duplicate selections and
   groups that return an error or report no checks fail the run.
   The slowest group sets the run time, so keep the groups about equal: split
   a group that grows at a `goal <session>` line, and list the slowest groups
   first. Each process start costs about 10 ms on a Mac with the dotfiles
   shims, so a fixture or hook that runs often should start few processes:
   one awk pass instead of a `sed | wc | tr` chain, and shell expansion for
   short strings.
   To read several awk values at once under `set -e`, end the awk output
   with a `.` line: `$(...)` cuts trailing newlines, so in
   `{ read -r a; read -r b; } <<<"$(awk ...)"` an empty last value makes
   the last `read` fail and exit the hook.

5. If the hook replaces an advisory rule, file or update the follow-up task that
   removes the now-deterministic prose rule after the hook has been stable.
6. If you changed a script that has a [native front](#native-fronts), or a
   `hooks/lib` file that such a script names, check the front and update its
   hash in `rust/agentbrew-hook/src/pins.rs`. The Rust test names each file
   and prints its new hash.

## PR readiness lookup

The Claude `a-pr-is-not-ready` Stop hook tracks the latest PR the session
created, marked ready, merged, or edited. It keeps that target across turns.
Running `gh pr view` leaves both the target and a pending creation alone.
A numbered `gh pr checks` can supply a missing target after creation.
It cannot replace a known target or trigger a status query on its own.

For `gh pr create`, the hook matches the Bash tool ID to its successful
result. It accepts a single GitHub.com PR URL as plain text or a text block.
The URL supplies the repository and number and must match any explicit
repository flag. A later action on a PR or a numbered
`gh pr checks` supersedes a pending creation result.

The hook uses Python's standard shell-word parser for simple commands.
Quoted body text is an opaque argument. Repository flags
must be real argument words. Supported flags are bounded to the known CLI
forms. Unknown flags, shell expansions, compound commands, missing Python,
or an unresolved target produce a warning without a guessed status query.
Comment-looking words and expansion-looking text are also conservative
warning cases, including ambiguous quoted forms.
A standalone literal echo, fixed-format print, commit message, or quoted
text heredoc leaves the prior target in place. The whole command must match.
An executable suffix, uncertain syntax, or expandable heredoc still follows
the conservative path.
A PR is red when a check run ends with `FAILURE`, `TIMED_OUT`,
`STARTUP_FAILURE` or `ACTION_REQUIRED`, or a commit status reports
`FAILURE` or `ERROR`. For a PR that is behind, the message names its real
base branch.
The status query has a 5-second limit. It uses `timeout`, then `gtimeout`.
On a Mac without coreutils, it uses a `perl` alarm, so a red PR still blocks.
If the query times out, the hook warns with the PR number and lets the
session stop after one lookup.
The selected target exists only for that hook invocation. Merged or closed
PRs pass the readiness check. This is a best-effort status guard, not proof
that a goal's delivery criteria are met.

## Codex hooks

Codex reads the wrapped `hooks` object in `~/.codex/hooks.json`. Sync preserves
user hook entries and top-level metadata. Managed hook ownership is recorded
per agent in agentbrew's manifest; removing a managed hook does not remove a
user hook that shares its event and matcher. An exact desired hook already
present on first sync is adopted once; unrelated commands stay in place.

The audited command-policy hooks with matcher `Bash` also target Codex. Codex
normalizes shell calls to `tool_name: "Bash"` and `tool_input.command`, which
these scripts already consume. `background-suite-fail-fast` runs in Codex for
its CI-wait refusal; its background-suite check needs `run_in_background`,
which Codex does not send. `poll-loop-hint` remains Claude-only because
it reads Claude's `run_in_background` argument. File-edit hooks remain
Claude-only: Codex sends patches in `tool_input.command`, not `file_path` and
`content`. Goal and transcript hooks also remain Claude-only; copying their
config would not enforce their checks in Codex.

For user-declared hooks, Codex sync accepts command handlers on supported
Codex events. It skips prompt handlers, unsupported events such as
`Notification` and `PostToolUseFailure`, and handlers that depend on `if`,
`once`, or `asyncRewake`. `SessionEnd` and `Interrupt` timeout values are
limited to the Codex maximum. A hook that targets only Claude stays there.
Codex skills do not gain Claude skill-frontmatter `allowed-tools`, `hooks`,
or `context: fork` behavior from this runtime hook support.

New or changed Codex hook definitions require review and trust through
`/hooks` before Codex runs them. Open `codex`, type `/hooks` and choose
"Review hooks". Only you can approve a hook.

`agentbrew doctor` asks Codex for the current folder's hooks. It lists the
filenames of enabled hooks that are neither trusted nor managed. This advice
does not change the exit code. In `doctor --json`, `codexHookApprovals.count`
is zero when none need review. A missing or incompatible Codex, an error or
a timeout gives a null count and a "not checked" reason.

Sync prints the warning only for a positive count. If the check fails, sync
keeps the general reminder. A dry run prints that reminder without asking Codex. The whole request to
`codex app-server` has a three-second limit. Agentbrew never changes the trust store.

Codex ties approvals to the file, event, group index and handler index.
Within a group, sync fills holes from the end, regardless of who owns the
hook. Only a surviving hook past the new end moves. An emptied group keeps
its place while a later group has hooks. Sync removes trailing empty groups
and puts a new group in the first empty slot before appending it.
See [official Codex hooks documentation](https://learn.chatgpt.com/docs/hooks).

Codex stores individual hook enable/disable preferences separately from the
generated hook definitions. Sync must preserve these preferences and existing
trust choices. Disable an incompatible legacy hook through Codex's native
hook settings; do not trust it only to remove a review warning.

## OpenCode hooks

OpenCode has no hooks file. When `~/.config/opencode` exists, `agentbrew sync`
asks the `opencode` command on PATH for its version. It installs the matching
V1 or V2 bridge at `~/.config/opencode/plugin/claude-hooks.js`. Sync keeps
existing bytes when the version is unavailable or unsupported. It also keeps
unowned files and user edits. The plugin runs the Claude Code hooks from
`settings.json` with the same stdin JSON and verdict rules. An absolute
`CLAUDE_CONFIG_DIR` selects the user settings folder. Project settings still
load from the project. `CLAUDE_HOOKS_SETTINGS` overrides the whole file list.
The event map and
limits are in
[support-matrix.md](support-matrix.md#opencode-boundaries). A hook can check
`CLAUDE_HOOKS_HOST=opencode` when it needs to act differently there. Tests:
`src/opencode-hooks/claude-hooks.test.ts`.


Keep the V1 template usable on its own. Sync appends the V2 adapter to it.
Test the installed CLI in a scratch home. A V2 server can return 503
before authenticated health, then admit sessions before the plugin appears
in its inventory. Wait for the plugin ID before testing SessionStart.

`opencode.json` rejects unknown keys. The bootstrap fixture at
`src/mcp/fixtures/opencode-config-schema.trimmed.json` pins its shape.
Refresh it from the [OpenCode schema](https://opencode.ai/config.json).

## Stale runtime warning

`agentbrew sync` deploys hooks from the manifest next to the CLI it runs.
A copy of agentbrew (for example under `~/.local/share/agentbrew-runtimes/`)
can be older than your source checkout. Sync warns about missing hook IDs.
For IDs in both manifests, it also checks the scripts in `hooks/checks/`.
It lists missing or different scripts, ignoring local edits to tracked
source scripts. A difference alone cannot tell which copy is newer.

Check that the listed source is a trusted checkout on current `main`.
Run the printed repair command (`cd '<source>' && npm run build && node dist/cli.js sync`).
Keep the shell quotes so spaces and apostrophes in the path survive.
To count warnings in saved sync output, run `grep -Fc '[stale-runtime]' sync.log`.
Each warning has one marker, even when several scripts differ.
It deploys the checkout's scripts to `~/.claude/codeassist/hooks-scripts/`.
Sync leaves identical files in place. For a changed check, dispatcher or
library file, it writes a temporary file beside the destination, sets its
permissions and renames it into place. A running hook can finish reading
the previous file.
When sync writes scheduled jobs from a runtime copy, it uses the stable
checkout's built CLI if available. Memory maintenance then reads hooks from
that checkout. Without a built checkout, jobs keep the original CLI.
Only the tool that created the copy should remove it.

Sync leaves the pinned runtime in place. Update your launcher before using
it again, or it can overwrite the repaired scripts.

Sync looks for the source in `AGENTBREW_SOURCE_REPO`, `$DOTFILES_REPOS_DIR/agentbrew`,
`~/apps/agentbrew`, and `~/apps/tooling/agentbrew`. Setting
`AGENTBREW_REPO_ROOT` turns the check off.
A git clone or worktree never warns: its branch may remove hooks on purpose.
Only git checkouts count as sources; the one whose manifest was committed last wins.
Uncommitted manifest edits in a source do not count until you commit them.
A source must be the top of its own checkout. If a source checkout cannot be read, sync stays quiet rather than fall back to an older one.

## File tools and Bash

The [file tools pilot](agent-perf.md#file-tools-pilot) runs only on
synthetic text. Normal sessions keep the existing shell and native hooks.
Bash does not emit Edit, Write, MultiEdit, NotebookEdit or Read events.
A check on the final file cannot stop an earlier write or undo a read.

### Protections a Bash-only session would lose today

| Live rule or owner | Gap when Bash does the same work |
| --- | --- |
| `generated-targets` | No early refusal for an edit to generated rules or settings |
| `goal-contract-before-edit` | A write can start before the goal contract exists |
| `code-no-timestamps`, `selectors-pure`, `skill-names-user-facing-verbs` | No pre-write rejection of dated comments, impure selectors or unsuitable skill names |
| `skill-scoped-limits`, workflow `analyze` | Shell limits still apply. File tool restrictions alone cannot enforce a read-only skill |
| `tasks-md-backend-guard`, `banned-items` | Shell command checks see literal text. They may miss dynamically produced content |
| `tasks-md-lint-on-edit`, `doc-hygiene` | No immediate task lint or Markdown feedback after an edit |
| `pending-internal-work-needs-ticket`, `owner-text-warnings` | No file warning about untracked work or unclear state ownership |
| `tests-adapt-to-production` | No post-edit check for test-only production code |
| `comment-adjacency`, `comment-brevity-in-tests`, `comment-proportionality` | No post-edit comment feedback |
| `verify-before-completion`, native transcript scan | A Bash check can verify work, but shell writes may not trigger the verification reminder |
| `closeout-before-stop`, `goal-retro-before-stop` | Shell edits may miss the sync reminder. Shell reads of skills may be absent from the retrospective |
| `async-human-comms-blocks`, templates and goal prompts | Bash can be blocked while waiting. Some steps require Read or Write explicitly |
| `src/sync/permission-patterns.ts`, drift checks, `agentbrew-manage-permissions` | File permissions do not confine shell reads and writes. The Mac pilot has normal worker access and uses only synthetic inputs |

The pilot stages all output in its disposable repository and saves a Git
tree. The runner lists that tree and reads its blob by tree ID. Only a
regular `sample.txt` with the exact expected bytes can pass. Other paths
fail, so checks for selectors, code, notebooks, settings and task queues
are outside the pilot. It has no active skill or goal.

The runner checks the session UUID and supplies its own empty skill
history in a private temporary directory. It calls the skill limit,
banned item and owner text evaluators with a clean environment. It
requires every evaluator to report success. A missing check fails the
attempt. No live decision log receives paths, session IDs or file text.
`perf-row.jq` keeps the actual tool labels. Existing commit and push
leak checks and project formatting remain separate.

Build live protections only if the pilot saves at least 10% of input
tokens. Before changing defaults, verify each gap above, including local
overlays and any post-edit formatters. No pilot result enables a default.
