#!/bin/bash
# agentbrew/hooks/checks/goal-retro-before-stop.sh
#
# **Hook**: goal-retro-before-stop
# **Event**: Stop
# **Verdict**: block (one reminder per state, at most three blocks until the retro passes)
# **Closeout**: a final Goal result also needs Accomplished:, Why useful:
# and Next task: lines (see "Closeout" below).
# **Source rule**: skill-plugins/workflow/run-goal/SKILL.md Phase 6 (live retros skipped run-goal 1 of 2 times)
#
# run-goal ends every goal with a retro that updates every skill used. Live
# unattended runs fixed the task skill but skipped run-goal itself in one of
# two runs, even with the skill text and the /goal context asking for it.
# This hook holds the end of a goal session until the retro file lists every
# skill used, each with its update.
#
# **Skills used**: every `Skill` tool call in the transcript, plus every Read
# of a `.../skills/<name>/SKILL.md` file. Both are early in a session, so the
# transcript's write lag does not hide them at stop time.
#
# **Retro file**: `<state dir>/<session_id>.retro.md`. Each skill used needs a
# line that names it and its update: a commit SHA, a PR or issue (`#123`,
# `/pull/` URL or `/issues/` URL), or `task` with the quoted error of a write
# that failed (`write failed: <error>`). An explicit ban needs an issue URL
# and `write not attempted: <rule>`. In a `TASKS.md` repo the citation is
# `task TASKS.md#<id>`, and the session folder's `TASKS.md` (or the one at its
# git root) must hold that id (issue 1441). A bare task id does not count: a live
# goal (2026-11-06) parked an approved retro update as a task from a stale
# memory note without trying the write. A line that reports no update before
# its first reference ("not updated", "no change", "no new edit",
# "did not", "already covers",
# "skipped", "duplicate") does not count, even if it cites an old commit:
# a live retro once passed with "no new edit ... commit 1fcff84".
#
# **Host-served skills**: the host app serves some skills (for example
# artifact-design from the Claude app) with no source on this Mac, so no
# update or write is possible. A line "<skill>: host-served, no source"
# passes only when no `<name>/SKILL.md` exists in any skills folder:
# `~/.*/skills`, `~/.config/*/skills`, the Claude app's skills folder,
# agentbrew's installed-skills, plugin skills under `~/.claude/plugins`, and
# the session folder's `.claude/skills` and `.agents/skills`. An owned slash
# command is a source too: `<name>.md` in `~/.*/commands`,
# `~/.config/*/commands`, the session folder's `.claude/commands`, or a
# plugin's `commands/` (ship-it is one), at any depth (`commands/team/
# deploy.md` counts for `team:deploy`); plugin symlinks are followed. So is any SKILL.md the session read
# that exists, wherever it is. A goal blocked three Stops on one such skill
# (2026-11-07).
#
# **State** (session-file scope, shared with goal-set-loads-run-goal and
# goal-contract-before-edit): the hook acts only while
# `<session_id>.contract.md` exists (a goal with a saved contract). It saves
# the block count and last checksum in `<session_id>.stopblocks`. Repeats
# warn and allow. Even if the files change on every Stop, the hook blocks
# at most three times per goal. A passing retro resets the count so a skill
# used later can open a new point. The hook never
# deletes the contract: a retro often passes mid-goal, and a later skill must
# still be listed. goal-set-loads-run-goal clears both files when this
# session sets a different goal or clears its goal.
#
# **Goal end** (issue #2120, as #1982 in goal-judges-before-stop): the host
# ends a native goal with a `goal_status` attachment whose `met` or `failed`
# is true. Skills first used after the last such row (after the latest
# `/goal`) belong to follow-up turns, not the goal, so they need no retro
# line. Skills used before the row still do.
#
# **Waiting on workers** (issue #305): a goal that runs background workers
# ends turns mid-goal while it waits for their notifications. The retro
# belongs at the end, so the hook allows (and does not count a block) while
# a background launch in the transcript has no `<tool-use-id>` completion
# notification yet. Match each launch result to its original tool call.
# Bash workers also need an explicit background request. The running list
# comes from the shared `lib/background-launches.jq`: notices count in
# `user`, `attachment` and `queue-operation` rows, a TaskStop ends a launch,
# and a launch older than RUN_GOAL_WAIT_MAX_AGE (default 7200 s) counts as
# finished (issue 1563).
#
# **Bypass**: `HOOK_BYPASS_GOAL_RETRO_BEFORE_STOP=1`
#
# **Configuration** (optional):
#   - RUN_GOAL_STATE_DIR: state folder. Default `$HOME/.cache/agentbrew/run-goal`.
#   - RUN_GOAL_SKILL_DIRS: colon-separated skills folders for the host-served
#     check. Replaces the default folders above.

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="goal-retro-before-stop"
readonly MAX_BLOCKS=3

if [ "${HOOK_BYPASS_GOAL_RETRO_BEFORE_STOP:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_GOAL_RETRO_BEFORE_STOP=1"
fi

INPUT="$(read_hook_stdin)"
SESSION_ID="$(json_get "$INPUT" '.session_id')"
case "$SESSION_ID" in
  "" | *[!A-Za-z0-9_-]*) verdict_allow "$HOOK_ID" "no usable session id" ;;
esac

STATE_DIR="${RUN_GOAL_STATE_DIR:-$HOME/.cache/agentbrew/run-goal}"
CONTRACT="$STATE_DIR/$SESSION_ID.contract.md"
RETRO="$STATE_DIR/$SESSION_ID.retro.md"
COUNTER="$STATE_DIR/$SESSION_ID.stopblocks"
if [ ! -f "$CONTRACT" ]; then
  verdict_allow "$HOOK_ID" "no active goal contract"
fi

# A clock deadline belongs to this session's contract. Only a future numeric
# epoch plus an explicit draft retro defers enforcement; malformed or expired
# deadlines retain the normal final-retro checks below.
CLOCK_EPOCH="$(sed -nE 's/^Clock wrap-up epoch: ([1-9][0-9]{9})$/\1/p' "$CONTRACT")"
case "$CLOCK_EPOCH" in
  "" | *[!0-9]*) ;;
  *)
    if [ "${#CLOCK_EPOCH}" -eq 10 ] && [ "$CLOCK_EPOCH" -gt "$(date +%s)" ] &&
      [ -f "$RETRO" ] && grep -qE '^Goal result: in progress \(clock goal, wrap-up at .+\)$' "$RETRO"; then
      verdict_allow "$HOOK_ID" "clock goal still running; final retro required at deadline $CLOCK_EPOCH"
    fi
    ;;
esac

# Never delete the contract here: a retro often passes mid-goal, and the
# contract is the goal's record for the rest of the run.


TRANSCRIPT="$(json_get "$INPUT" '.transcript_path')"
SKILLS=""
# Goal end (see the header): count only skills used before the host's end row.
if [ -n "$TRANSCRIPT" ] && [ -f "$TRANSCRIPT" ]; then
  SKILLS="$(hook_jq -L "$__HOOK_LIB_DIR" -r -s '
    include "goal-command";
    length as $n
    | ([ range(0; $n) as $i | .[$i]
       | select((goal_args | ascii_downcase) | IN("clear", "stop", "off", "reset", "none", "cancel") | not)
       | $i ] | last // -1) as $start
    | ([ range(0; $n) as $i | .[$i]
         | select(.type == "attachment" and (.attachment | type) == "object" and .attachment.type == "goal_status"
                  and (.attachment.met == true or .attachment.failed == true))
         | select($i > $start) | $i ] | last // $n) as $end
    | [ .[0:$end][] | select(.type == "assistant") | .message.content[]? | select(.type == "tool_use")
      | if .name == "Skill" then (.input.skill // empty)
        elif .name == "Read" then ((.input.file_path // "") | (capture("/skills/(?<n>[A-Za-z0-9_:-]+)/SKILL\\.md$").n)? // empty)
        else empty end ]
    | map(sub("^[^:]+:"; "")) | unique | .[]' "$TRANSCRIPT" 2>/dev/null || true)"
fi
# Skills read from a SKILL.md that exists have a source on disk, even
# outside the searched folders: they can never be host-served.
READ_SKILLS=""
if [ -n "$TRANSCRIPT" ] && [ -f "$TRANSCRIPT" ]; then
  while IFS= read -r path; do
    [ -n "$path" ] && [ -f "$path" ] || continue
    path="${path%/SKILL.md}"
    READ_SKILLS="$READ_SKILLS ${path##*/} "
  done <<EOF_READS
$(hook_jq -r -s '
    [ .[] | select(.type == "assistant") | .message.content[]? | select(.type == "tool_use")
      | select(.name == "Read") | (.input.file_path // "")
      | select(test("/skills/[A-Za-z0-9_:-]+/SKILL\\.md$")) ] | unique | .[]' "$TRANSCRIPT" 2>/dev/null || true)
EOF_READS
fi
if [ -n "$TRANSCRIPT" ] && [ -f "$TRANSCRIPT" ]; then
  # Shared with goal-wait-needs-background (issue 1563): notices in
  # `attachment` and `queue-operation` rows finish a launch too.
  MAX_AGE="${RUN_GOAL_WAIT_MAX_AGE:-7200}"
  case "$MAX_AGE" in "" | *[!0-9]*) MAX_AGE=7200 ;; esac
  MAX_AGE=$((10#$MAX_AGE))
  RUNNING="$(hook_jq -r -s -L "$__HOOK_LIB_DIR" --argjson maxage "$MAX_AGE" '
    include "background-launches"; background_launches($maxage).running | length' "$TRANSCRIPT" 2>/dev/null || echo 0)"
  case "$RUNNING" in "" | *[!0-9]*) RUNNING=0 ;; esac
  if [ "$RUNNING" -gt 0 ]; then
    verdict_allow "$HOOK_ID" "goal still waiting on $RUNNING background task(s); retro runs at the end"
  fi
fi

if ! grep -Fxq run-goal <<<"$SKILLS"; then
  SKILLS+=$'\nrun-goal'
fi

SESSION_CWD="$(json_get "$INPUT" '.cwd')"
# Exit 0 when a local source exists for $1: a SKILL.md in any skills folder,
# a SKILL.md the session read, or an owned slash command (commands/<name>.md,
# also nested as commands/<sub>/<name>.md). Plugin symlinks are followed.
# Exit 0 when commands folder $1 holds $2.md at any depth: nested folders
# (commands/team/deploy.md) serve "team:deploy", counted as "deploy".
# find -L follows symlinks; it detects loops and skips them, and -maxdepth
# bounds the walk.
has_command_file() {
  [ -d "$1" ] || return 1
  [ -n "$(find -L "$1" -maxdepth 6 -type f -name "$2.md" -print -quit 2>/dev/null)" ]
}
has_local_skill() {
  local name="$1" dir
  case "$READ_SKILLS" in *" $name "*) return 0 ;; esac
  if [ -n "${RUN_GOAL_SKILL_DIRS:-}" ]; then
    local IFS=:
    for dir in $RUN_GOAL_SKILL_DIRS; do
      [ -n "$dir" ] && [ -f "$dir/$name/SKILL.md" ] && return 0
    done
    return 1
  fi
  for dir in "$HOME"/.*/skills "$HOME"/.config/*/skills \
    "$HOME/Library/Application Support/Claude/skills" \
    "$HOME/.config/agentbrew/installed-skills"; do
    [ -f "$dir/$name/SKILL.md" ] && return 0
  done
  for dir in "$HOME"/.*/commands "$HOME"/.config/*/commands; do
    has_command_file "$dir" "$name" && return 0
  done
  if [ -n "$SESSION_CWD" ]; then
    for dir in "$SESSION_CWD/.claude/skills" "$SESSION_CWD/.agents/skills"; do
      [ -f "$dir/$name/SKILL.md" ] && return 0
    done
    has_command_file "$SESSION_CWD/.claude/commands" "$name" && return 0
  fi
  [ -d "$HOME/.claude/plugins" ] &&
    [ -n "$(find -L "$HOME/.claude/plugins" -maxdepth 8 \( -path "*/skills/$name/SKILL.md" -o -path "*/commands/$name.md" \) -print -quit 2>/dev/null)" ] &&
    return 0
  return 1
}

# Exit 0 when the goal repo's TASKS.md holds the task id $1.
has_repo_task() {
  local root
  [ -n "$SESSION_CWD" ] || return 1
  root="$(git -C "$SESSION_CWD" rev-parse --show-toplevel 2>/dev/null || true)"
  # -q exits 0 on a match even when one of the two files is missing.
  grep -qsE "^[[:space:]]*- \*\*ID\*\*: $1[[:space:]]*$" \
    "$SESSION_CWD/TASKS.md" ${root:+"$root/TASKS.md"}
}

# **Met goal, no edit** (issue 1626): once the retro holds a final
# `Goal result: met` line (not "partly met"), a skill line may say
# "goal met, no edit". A goal that went as planned needs no skill commit.
GOAL_MET=0
if [ -f "$RETRO" ] && awk '{ l = tolower($0); gsub(/\*/, "", l) } l ~ /^[-[:space:]]*goal result:[[:space:]]*met([^a-z]|$)/ { f = 1 } END { exit !f }' "$RETRO"; then
  GOAL_MET=1
fi
# **Weekly batch** (issue 1626): a low-severity learning waits in one
# machine-local batch file, `<state dir>/retro-batch.md`, with lines
# `- YYYY-MM-DD <skill>: <change> (<source>)`. A skill line that says
# "weekly batch" counts only while that file holds an entry for the skill.
# The retro ships the whole batch as one PR per repo once a week.
BATCH="$STATE_DIR/retro-batch.md"

MISSING=""
for skill in $SKILLS; do
  [ -n "$skill" ] || continue
  ok=0
  if [ -f "$RETRO" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      # Match the whole label before looking for evidence in the update.
      line="${line#[-*] }"
      case "$line" in
        "$skill:"*|"\`$skill\`:"*) line="${line#*:}" ;;
        *) continue ;;
      esac
      # A rule can bar even the first attempt. Require a numbered issue or a
      # task in the repo's TASKS.md, and a reason. Never treat references in
      # the quoted rule as edits.
      if grep -qiE 'write not attempted:' <<<"$line"; then
        if grep -qiE '^ *task https://[^/[:space:]]+/[^/[:space:]]+/[^/[:space:]]+/issues/[0-9]+, *write not attempted: *[^[:space:]]' <<<"$line"; then
          ok=1
        elif [[ "$line" =~ ^\ *task\ TASKS\.md#([A-Za-z0-9_-]+),\ *[Ww]rite\ not\ attempted:\ *[^\ ] ]] &&
          has_repo_task "${BASH_REMATCH[1]}"; then
          ok=1
        fi
        continue
      fi
      # The quoted error after "write failed:" is the tool's text, not ours:
      # judge only the part before it for "no update" words and evidence.
      head=$(sed -E 's/[Ww][Rr][Ii][Tt][Ee] [Ff][Aa][Ii][Ll][Ee][Dd]:.*//' <<<"$line")
      if [ "$GOAL_MET" = 1 ] && grep -qiE 'goal met, no edit' <<<"$head"; then
        ok=1
        continue
      fi
      if grep -qiE 'weekly batch' <<<"$head" && [ -f "$BATCH" ] &&
        grep -qE "^- [0-9]{4}-[0-9]{2}-[0-9]{2} $skill:" "$BATCH"; then
        ok=1
        continue
      fi
      # A task citation ("task <id>") is not evidence by itself: its id may
      # hold a date or a number. Judge the rest of the line without it.
      rest=$(sed -E 's/(^|[^A-Za-z])[Tt][Aa][Ss][Kk] +[^ ,;]+/\1/g' <<<"$head")
      # After a reference, "did not" can describe the bug the update fixes.
      no_update='not updated|no change|no new|no edit|did not|already cover|skipped|duplicate'
      if refs=$(grep -oE '\b[0-9a-f]{7,40}\b|#[0-9]+|/pull/[0-9]+|/issues/[0-9]+' <<<"$rest"); then
        first=${refs%%$'\n'*}
        grep -qiE "$no_update" <<<"${rest%%"$first"*}" && continue
        ok=1
      elif grep -qiE "$no_update" <<<"$head"; then
        continue
      elif grep -qiE '(^|[^A-Za-z])host-served' <<<"$head" && ! has_local_skill "$skill"; then
        # No source on this Mac: nothing to update or write.
        ok=1
      elif [ "$rest" != "$head" ] && grep -qiE 'write failed: *[^ ]' <<<"$line"; then
        # A task is an update only with the error of a write that was tried.
        ok=1
      fi
    done <"$RETRO"
  fi
  [ "$ok" = 1 ] && continue
  MISSING="$MISSING $skill"
done

# Only the first value of each field in the latest result counts.
CLOSEOUT_MISSING=""
if [ -f "$RETRO" ]; then
  CLOSEOUT_MISSING="$(awk '
    function concrete(v, next_task,    explained, phrase, parts, n, i, words) {
      sub(/[[:space:].]+$/, "", v)
      explained = next_task && sub(/^none,[[:space:]]+because[[:space:]]+/, "", v)
      if (v ~ /^(<.*>|tbd|n\/a)([^[:alnum:]_]|$)/) return 0
      # These words can also start a complete sentence.
      phrase = v
      gsub(/[^[:alnum:]\/]+/, " ", phrase)
      sub(/ $/, "", phrase)
      if (phrase ~ /^(pending|none|nothing)( (yet|later|so far|for now|because|pending|none|nothing|tbd|n\/a))?$/) return 0
      n = split(v, parts, /[[:space:]]+/)
      for (i = 1; i <= n; i++) if (parts[i] ~ /[[:alnum:]]/) words++
      return words >= (explained ? 1 : 2)
    }
    {
      line = tolower($0)
      gsub(/\*/, "", line)
      sub(/^[-[:space:]]*/, "", line)
      if (line ~ /^goal result:/) {
        final = line !~ /^goal result:[[:space:]]*in progress/
        delete fields
      } else if (final && line ~ /^(accomplished|why useful|next task):/) {
        key = substr(line, 1, index(line, ":") - 1)
        sub(/^[^:]+:[[:space:]]*/, "", line)
        if (!(key in fields)) fields[key] = line
      }
    }
    END {
      if (!final) exit
      if (!concrete(fields["accomplished"])) printf " Accomplished:"
      if (!concrete(fields["why useful"])) printf " Why useful:"
      if (!concrete(fields["next task"], 1)) printf " Next task:"
    }' "$RETRO")"
fi

if [ -z "$MISSING" ] && [ -z "$CLOSEOUT_MISSING" ]; then
  rm -f "$COUNTER"
  verdict_allow "$HOOK_ID" "retro lists every skill used"
fi

# Older counters contain only the count. A missing checksum allows a
# fresh reminder only if this goal still has a block left.
blocks=0
previous=""
if [ -f "$COUNTER" ]; then
  read -r blocks previous <"$COUNTER" || true
  case "$blocks" in "" | *[!0-9]*) blocks=0 ;; esac
fi
if [ "$blocks" -ge "$MAX_BLOCKS" ]; then
  verdict_stop_give_up "$HOOK_ID" "gave up after $MAX_BLOCKS blocks; missing:$MISSING$CLOSEOUT_MISSING"
fi
state="$({
  cksum <"$CONTRACT"
  if [ -f "$BATCH" ] && [ -f "$RETRO" ] && grep -qi "weekly batch" "$RETRO"; then cksum <"$BATCH"; fi
  if [ -f "$RETRO" ]; then cksum <"$RETRO"; fi
  printf '%s\n' "$MISSING" "$CLOSEOUT_MISSING"
} | cksum)"
if [ "$previous" = "$state" ]; then
  verdict_stop_give_up "$HOOK_ID" "gave up after one reminder; missing:$MISSING$CLOSEOUT_MISSING"
fi
printf '%s %s\n' "$((blocks + 1))" "$state" >"$COUNTER"

if [ -z "$MISSING" ]; then
  first=${CLOSEOUT_MISSING# }
  verdict_block "$HOOK_ID" "The goal is finished, but its closeout is missing. Open the latest Goal result: in $RETRO. Replace the first ${first%%:*}: line with at least two words on that line, or add it if absent. Later duplicates do not count. Fill each missing field with the Write tool (pre-approved) and include the answers in your final reply. Still missing:$CLOSEOUT_MISSING"
fi
CLOSEOUT_NOTE=""
[ -n "$CLOSEOUT_MISSING" ] && CLOSEOUT_NOTE=" The closeout lines are missing too (run-goal Final report):$CLOSEOUT_MISSING"
first=${MISSING# }
verdict_block "$HOOK_ID" "Open $RETRO and update the Skills updated list with the Write tool (pre-approved). Start with - ${first%% *}: followed by its commit SHA or PR. Repeat for each missing skill. Only for Goal result: met, a skill needing no change can say goal met, no edit. For weekly batch, first record the low-severity change in $BATCH (- YYYY-MM-DD <skill>: <change>). Use host-served, no source only without a local SKILL.md. A task alone cannot replace an approved update. For a failed write use task <id>, write failed: <error>. If a rule forbids the write, use task <issue URL or TASKS.md#id>, write not attempted: <rule>. Never retry a forbidden write. Still missing:$MISSING.$CLOSEOUT_NOTE"
