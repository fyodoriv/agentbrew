#!/bin/bash
# agentbrew/hooks/checks/goal-judges-before-stop.sh
#
# **Hook**: goal-judges-before-stop
# **Event**: Stop
# **Verdict**: block (on a repeat or after five blocks it downgrades the claim and allows)
# **Source rule**: skill-plugins/workflow/run-goal/references/goal-judges.md (owner request 2026-11-22: a goal succeeds only with a 3-judge consensus of 8/10 or more)
#
# A goal may end as "met" only with a judge consensus. The hook is
# success-gated: while a goal contract exists, Stop is allowed only when each
# judge the contract names has exactly one verdict for the current state, each
# scored at least the minimum (default 8 of 10; with 3 or more judges one may
# sit RUN_GOAL_JUDGE_SLACK under it: the 8, 8, 7 bar), or when the retro says
# plainly that the goal is not met.
#
# **Not met**: the retro has a `Goal result` line and every such line
# starts with a whole not-met phrase (hyphens read as spaces): partly met,
# partially met, not met, not yet met, unmet, failed, abandoned, cancelled,
# stopped, in progress, blocked, impossible, or pending. After in progress,
# blocked, impossible, or pending, the rest of the line (outside parentheses
# and counts like "2 of 4 criteria met") must not say "met" ("blocked? no,
# met" is a claim). Mid-goal
# Stops (a question round, a wait) need `Goal result: in progress (<why>)`.
#
# **Claim**: anything else: no retro, no `Goal result` line, or a `Goal
# result` line (after list, heading, quote, bold, or number marks) in any
# other form ("met", "fully met", "done").
#
# **Contract**: `Judges: <id>, <id>, <id>` and `Judged paths: <path>, ...`.
# A native `/goal` needs a contract only with run-goal installed or a pending
# marker for this session. An existing contract always enters judging.
#
# **Scope** (issue #1403): every file an Edit, Write, MultiEdit, or
# NotebookEdit call changed during the current goal must sit under a
# judged path (`goal-state.sh --unjudged`); a changed file left out blocks,
# named in the message. Files outside a git work tree, ignored by git, gone,
# or in the state or judge folder are not part of the change. Bash changes
# have their own Git check (`goal-state.sh --bash-scope`, issue #2192).
# A recorded worktree can still block. Incidental Bash working directories
# give advisory paths because Git cannot attribute their edits to this goal.
#
# **Goal end** (issue #1982): the host ends a native goal with a
# `goal_status` attachment whose `met` or `failed` is true. After such a row
# (after the latest `/goal`), the hook judges the goal's final judged state
# (the State of the last judge prompt before the row), not the live one. So
# follow-up edits after a met goal do not block, and the retro stays met.
# When the host ends the goal while this hook's block counter is above zero
# (no consensus yet), the live state still counts.
#
# **Owner text**: the hook writes the `/goal` argument from the transcript,
# which the runner cannot edit, to `<session>.owner.md` before it builds the
# judge prompts, so an edited owner file only yields prompts that do not match.
#
# **State token**: `lib/goal-state.sh <contract>` hashes the contract, each
# judge's rubric (its file up to `## Calibration`), and the judged paths (git
# files tracked or untracked but not ignored, with trailing whitespace
# normalized). An edit to any of them by any tool changes it. A
# verdict counts only when its `State:` equals the token now. goal-state.sh
# also refuses a judge file below the rubric floor.
#
# **Prompt**: each judge call's prompt must equal the output of
# `lib/goal-judge-prompt.sh <contract> <id>` (outer whitespace aside), so the
# runner cannot add steering text. The prompt holds the rubric, so the judge
# never reads the runner-written calibration notes. Leave `subagent_type`
# out, or set it to `general-purpose`: a fork shares the runner's context and
# a custom agent type brings its own system prompt. A judge that got a
# SendMessage after launch does not count. An unofficial judge run (an
# Agent call without the header, or `claude -p`, `ollama run`, or a `codex
# exec` that is not an official Codex judge run (below) in Bash, whose result
# holds a filled-in verdict for a contract judge) uses up one round of
# the cap: practice runs would let the runner tune the work to the judges.
# A review that only quotes the template returns no verdict, so it is free.
#
# **Verdicts**: one block per judge subagent result (bold names allowed):
#
#     GOAL-JUDGE-VERDICT
#     Judge: <judge id>
#     Score: <0-10>/10
#     Cache: <judge dir>/<judge id>.md
#     State: <token>
#
# Only results of `Agent` or `Task` calls, their background notifications,
# and official Codex judge runs after the last `/goal <condition>` command
# count. An official Codex judge run is one foreground Bash call
# `codex exec [-m <model>] [-c model_reasoning_effort=<v>] [-s read-only]
# - 2>/dev/null <<'EOF'`, the exact prompt as the heredoc body, then `EOF`
# (the options allowed are listed in lib/goal-judge-verdicts.jq). It is
# checked like an Agent judge (exact prompt, State, one verdict, calibration
# line) and counts as model family `codex`; any other `codex exec` with a
# verdict is unofficial. A result with two or more
# blocks counts for none. Two verdicts from one judge for one state is a
# re-roll and fails. Judges and the overseer run only on allowed model families
# (`RUN_GOAL_JUDGE_ALLOWED_FAMILIES`, default `sonnet haiku codex`): an Opus or
# Fable judge blocks, to save tokens; Codex runs on the owner's separate
# Codex plan, so the owner's Codex judges count. Judges use at least `RUN_GOAL_JUDGE_MODELS` (2)
# families. When the runner's family is not cheap, a call with no `model`
# counts as the runner's and blocks; a cheap runner may share its family with
# judges, which still start with a fresh context. The overseer runs on a
# family no judge used when an allowed Agent family (not `codex`) is free;
# with judges on both `sonnet` and `haiku` none is, so it may share one.
# Its verdict needs a `Blockers: N` line; N above 0 blocks a pass, whatever
# the rulings.
# Each judge gets a review role (refuter, spec auditor, first-time user) that
# goal-judge-prompt.sh picks from the state token, so the runner cannot choose
# it. Every counted verdict is appended to `<state dir>/goal-judge-history.tsv`
# (date, tool_use id, session, judge, rubric, state, family, score), and the block message
# shows each judge's pass rate from it: a base rate for the 8/10 bar.
#
# **Rounds**: the judge prompts in the transcript freeze the judge set, each
# rubric hash, and the contract hash at the goal's first round; a goal gets
# `RUN_GOAL_JUDGE_ROUNDS` (2) distinct judged states. When the cap is used up
# below the bar, the block says to file each unmet finding as a task and write
# `Goal result: partly met (N tasks filed: <ids>)`, which ends the gate; it
# never asks the owner for another round. Only the latest round can
# pass: reverting the work to an earlier passing state after a failing round
# blocks. The state token ignores trailing spaces, line endings, and
# end-of-file blank lines, so such an edit is the same state and judging it
# again is a re-roll. Earlier failing scores still block when the code
# portion of the state matches, even if comments changed the full token.
#
# **Judge cache**: `RUN_GOAL_JUDGE_DIR` (default
# `~/.config/agentbrew/goal-judges`), one `<id>.md` per judge. Its
# `## Calibration` section needs a line with this session id, the token, and
# the score as `N/10`.
#
# **Background judges**: while a judge call is still running, the hook
# allows, at most 10 times per goal. Other background tasks do not excuse.
#
# **Give-up**: on a repeat or after five blocks it rewrites each claim line to
# `Goal result: partly met (judge consensus not reached: <reason>)` (and adds
# that line when the retro has none, creating the retro if needed), resets its
# counters, and allows, so a goal never reads as met without consensus.
#
# **Fails open** when: the bypass is set during an active goal, no goal is
# active (no `/goal`, or after `/goal clear`), the agent has no Stop hook
# (Codex), or the session id is unusable. Known limits, not closed: a
# lenient runner-written judge file (the rubric floor, the cap-below-bar and
# steering checks, and the field-standard rule limit it), a paraphrased
# practice run with no marker, steering phrased in words the steering
# check does not list, up to two rounds bought by small real edits, and
# a runner that edits the installed hook files. A block counter that
# cannot be written falls back to $TMPDIR, then gives up (partly met) at once,
# so the hook never blocks forever; a wait counter that cannot be written
# never excuses a met claim. The session caches in the state folder are
# runner-writable too: forging one is as deliberate as editing the hook.
#
# **Caches** (issue #1409): a Stop on a large transcript stays fast. Beside
# the contract, goal-state.sh keeps per-file hashes (`.statecache-*`) and
# passed rubric floors (`.floorcache`); this hook keeps the canonical judge
# prompts (`.canoncache`) and the jq rows (`.rowscache`, see parse() below).
# A passing panel (.panelcache) is reused only after its inputs match again.
#
# **Path to the bar** (issue #1404): a judge under the bar ends its report
# with a "Path to <min>:" section, a numbered fix list that the overseer
# holds it to next round (goal-judge-path.awk finds it). When a low score
# fails the round and its report has no section with a list item, the low
# score line says so and asks to re-run that judge, so the next fix list is
# not a guess.
#
# **Bypass**: `HOOK_BYPASS_GOAL_JUDGES_BEFORE_STOP=1`
#
# **Configuration** (optional):
#   - RUN_GOAL_STATE_DIR: state folder. Default `$HOME/.cache/agentbrew/run-goal`.
#   - RUN_GOAL_SKILL_DIR: same installed skill folder as goal-set-loads-run-goal.
#   - RUN_GOAL_JUDGE_DIR: judge cache. Default `$HOME/.config/agentbrew/goal-judges`.
#   - RUN_GOAL_JUDGE_MIN: lowest passing score. Default 8. The judge and
#     overseer prompts read it too ("Path to <min>:"), so set it for the
#     whole session, not for one command.
#   - RUN_GOAL_JUDGE_SLACK: points one judge may sit under the minimum while
#     every other judge meets it (3 or more judges). Default 1; 0 means every
#     judge meets the minimum.
#   - RUN_GOAL_JUDGE_FOCUSED: focused re-judges per goal (a state judged by
#     only some judges, after one judge fell under the bar). Default 4.
#   - RUN_GOAL_JUDGE_COUNT: judges needed. Default 3.
#   - RUN_GOAL_JUDGE_VENDORS: 2 requires one checked personal ChatGPT
#     judge plus Claude. Default 1 leaves the existing panel policy intact.
#   - RUN_GOAL_JUDGE_MODELS: different judge model families needed. Default 2.
#   - RUN_GOAL_JUDGE_ALLOWED_FAMILIES: model families a judge or the overseer
#     may run on, split by spaces or commas. Default `sonnet haiku codex`
#     (never the expensive Claude ones). An all-Codex panel is one family:
#     set RUN_GOAL_JUDGE_MODELS=1 for it, or mix in a Sonnet or Haiku judge.
#   - RUN_GOAL_JUDGE_ROUNDS: judging rounds allowed per contract. Default 2,
#     to save judge tokens. Only the owner sets it. The owner can also raise
#     it for one goal from chat: a message of their own,
#     after the /goal line, that starts with "approve round N" (cap N) or
#     "approve N more rounds" (cap +N). Whole harness blocks the app puts
#     before the owner's text (`<system-reminder>`, `<ide_opened_file>`, ...)
#     are dropped first, with their contents. Tool results, hook feedback,
#     meta and summary lines never count, so the runner cannot approve itself.

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="goal-judges-before-stop"
LIB_REAL="$(cd "$__HOOK_LIB_DIR" && pwd -P)"
# Five, not three like goal-retro-before-stop: each judging round needs the
# judges to run between two Stops.
readonly MAX_BLOCKS=5
readonly MAX_WAITS=10
# A retro line claims met when it starts with "Goal result" (after list,
# heading, quote, bold, and number marks) and its value is not a known
# not-met form. Unknown forms ("met", "fully met", "done") are claims, and so
# is a not-met or waiting form followed by a success word outside parentheses.
readonly CLAIM_AWK='function norm(l) { l = tolower(l); gsub(/[*_`]/, "", l); sub(/^[[:space:]#>0-9.)-]*/, "", l); return l }
function result(l) { return norm(l) ~ /^goal result([^a-z]|$)/ }
function claim(l,  r) { l = norm(l)
  if (l !~ /^goal result([^a-z]|$)/) return 0
  r = substr(l, 12); sub(/^[^a-z]*/, "", r)
  if (punctuated_incomplete(r)) return 0
  gsub(/-/, " ", r)
  if (r ~ /^(partly met|partially met|not met|not yet met|unmet|failed|abandoned|cancelled|canceled|stopped)([^a-z]|$)/) {
    sub(/^(partly met|partially met|not met|not yet met|unmet|failed|abandoned|cancelled|canceled|stopped)/, "", r)
    return rest(r) }
  if (r !~ /^(in progress|blocked|impossible|pending)([^a-z]|$)/) return 1
  sub(/^(in progress|blocked|impossible|pending)/, "", r)
  return rest(r) }
# Match the whole result before any reasons or counts are removed.
function punctuated_incomplete(r) {
  return r ~ /^blocked on (pr|issue) #[0-9]+[[:space:].]*$/ ||
    r ~ /^blocked on (the )?[a-z0-9]+\047s (2fa code|approval)[[:space:].]*$/ ||
    r ~ /^not met:[[:space:]]*(owner|user) approval (needed|required)[[:space:].]*$/ ||
    r ~ /^partly met:[[:space:]]*criteria +[0-9]+ *- *[0-9]+ +(are +)?met[[:space:].]*$/ ||
    r ~ /^partly met;[[:space:]]*judges? scored [0-7](\.[0-9]+)? *\/ *10[[:space:].]*$/ }
# What may follow a not-met or waiting word: counts go first ("3/5 met",
# "3 of 5 criteria met"), then any success word left claims met ("blocked
# on 2FA and done"), then one "on|by|until|for <what>" tail may stay.
function all_met_count(text, standalone,  count, completed, total, tail, ending) {
  ending = "^ *(criteria|criterion|items?|steps?|parts?)? *(are |is )?met"
  ending = ending (standalone ? "[[:space:]]*[.!]?[[:space:]]*$" : "([^[:alnum:]_]|$)")
  while (match(text, /[0-9]+ *(of|\/) *[0-9]+/)) {
    if (standalone && substr(text, 1, RSTART - 1) !~ /^[[:space:]]*$/) return 0
    count = substr(text, RSTART, RLENGTH)
    tail = substr(text, RSTART + RLENGTH)
    completed = total = count
    sub(/ *(of|\/).*/, "", completed)
    sub(/.*(of|\/) */, "", total)
    if (completed + 0 == total + 0 && completed + 0 > 0 && tail ~ ending) return 1
    if (standalone) return 0
    text = tail
  }
  return 0
}
# A standalone completion statement or a full count inside a reason still claims success.
function bracketed_completion(text,  part, before, after) {
  while (match(text, /\([^()]*\)/)) {
    part = substr(text, RSTART + 1, RLENGTH - 2)
    before = substr(text, 1, RSTART - 1)
    after = substr(text, RSTART + RLENGTH)
    if (part ~ /^[[:space:]]*(all done|merged)[[:space:]]*[.!]?[[:space:]]*$/ ||
        all_met_count(part, 1)) return 1
    # An inner qualifier keeps the outer statement from matching on its own.
    text = before " ? " after
  }
  return 0
}
function rest(r,  n) {
  if (bracketed_completion(r)) return 1
  r = unparen(r)
  if (all_met_count(r, 0)) return 1
  n = "(criteria|criterion|items?|steps?|parts?)"
  gsub("(" n ")? *[0-9]+( *(,|and|&|or) *[0-9]+)* *((of|/) *[0-9]+ *)?(" n " *)?(are |is )?(not met|met|done|blocked|open|left)", "", r)
  gsub(/(the )?rest (is |are )?(blocked|open|left|pending|not met)|lowest( score)? [0-9.]+ *\/ *10/, "", r)
  gsub(/[0-9]+ (follow-up )?(tasks?|issues?) filed[: ]*((#[0-9]+|[a-z]+-[0-9]+)[ ,]*(and )?)*/, "", r)
  if (success(r)) return 1
  sub(/^[^a-z0-9]*(on|by|until|for) [a-z0-9 ._\/-]+$/, "", r)
  return extra(r) }
# Allow list: after a not-met or waiting form, only a bracketed reason, a
# count ("3/5 met", "criteria 1 and 2 met, 3 blocked") or, when waiting,
# "on|by|until|for <what>" may follow. Any other text reads as a claim:
# "partly met, ready to merge", "unmet; resolved".
# Strip bracketed reasons innermost first, so "(waiting on 1 judge(s); ...)"
# goes whole and an unclosed "(" keeps its text.
function unparen(r) { while (gsub(/\([^()]*\)/, "", r) > 0) ; return r }
function extra(r) { return r ~ /[a-z0-9]/ }
# After a not-met or waiting form, any success word or score still claims met:
# "partly met -> fully achieved", "failed to find a gap; done", "9/10".
function success(r) {
  return r ~ /(^|[^a-z])(met|achieved|accomplished|done|success|successful|succeeded|complete|completed|passed|delivered|shipped)([^a-z]|$)/ || r ~ /[0-9] *\/ *10/ }'

INPUT="$(read_hook_stdin)"
SESSION_ID="$(json_get "$INPUT" '.session_id')"
case "$SESSION_ID" in
  "" | *[!A-Za-z0-9_-]*) verdict_allow "$HOOK_ID" "no usable session id" ;;
esac

STATE_DIR="${RUN_GOAL_STATE_DIR:-$HOME/.cache/agentbrew/run-goal}"
JUDGE_DIR="${RUN_GOAL_JUDGE_DIR:-$HOME/.config/agentbrew/goal-judges}"
MIN="${RUN_GOAL_JUDGE_MIN:-8}"
NEED="${RUN_GOAL_JUDGE_COUNT:-3}"
MODELS="${RUN_GOAL_JUDGE_MODELS:-2}"
VENDORS="${RUN_GOAL_JUDGE_VENDORS:-1}"
ALLOWED=" $(printf '%s' "${RUN_GOAL_JUDGE_ALLOWED_FAMILIES:-sonnet haiku codex}" | tr -s ', \t\n' '    ' | sed 's/^ //; s/ $//') "
ROUNDS="${RUN_GOAL_JUDGE_ROUNDS:-2}"
FOCUSED="${RUN_GOAL_JUDGE_FOCUSED:-4}"
SLACK="${RUN_GOAL_JUDGE_SLACK:-1}"
case "$MIN" in "" | *[!0-9.]*) MIN=8 ;; esac
case "$NEED" in "" | *[!0-9]*) NEED=3 ;; esac
case "$MODELS" in "" | *[!0-9]*) MODELS=2 ;; esac
case "$ROUNDS" in "" | *[!0-9]*) ROUNDS=2 ;; esac
case "$FOCUSED" in "" | *[!0-9]*) FOCUSED=4 ;; esac
case "$SLACK" in "" | *[!0-9]*) SLACK=1 ;; esac
CONTRACT="$STATE_DIR/$SESSION_ID.contract.md"
RETRO="$STATE_DIR/$SESSION_ID.retro.md"
COUNTER="$STATE_DIR/$SESSION_ID.judgeblocks"
FALLBACK="${TMPDIR:-/tmp}/goal-judges-$(id -u).$SESSION_ID.judgeblocks"
WAITS="$STATE_DIR/$SESSION_ID.judgewaits"
OWNER="$STATE_DIR/$SESSION_ID.owner.md"
PROMPT_CMD="bash $LIB_REAL/goal-judge-prompt.sh $CONTRACT <judge id>"
OVERSEER_CMD="bash $LIB_REAL/goal-overseer-prompt.sh $CONTRACT <transcript path>"
trimws() { hook_jq -Rrs 'gsub("^\\s+|\\s+$"; "")' 2>/dev/null; }
HISTORY="$STATE_DIR/goal-judge-history.tsv"

TRANSCRIPT="$(json_get "$INPUT" '.transcript_path')"
[ -n "$TRANSCRIPT" ] && [ -f "$TRANSCRIPT" ] || TRANSCRIPT=""
if [ -n "$TRANSCRIPT" ] && { [ -f "$CONTRACT" ] || [ -f "$STATE_DIR/$SESSION_ID.pending" ]; }; then
  perl "$LIB_REAL/goal-transcript-state.pl" remember "$STATE_DIR" "$SESSION_ID" "$TRANSCRIPT" 2>/dev/null || true
fi
ROWS=""
VJQ="$__HOOK_LIB_DIR/goal-judge-verdicts.jq"
# Two reads per Stop: one grep selects the /goal lines (is a goal active,
# and the owner's words), so a session with no goal exits after that grep;
# then one full jq pass, or the rows cache below.
# Rows cache (issue #1409), session scope: <session>.rowscache keeps the rows
# of the last full jq pass, a hash of its inputs (the canonical prompts, the
# contract path and hash, and the parser), and the transcript size it read.
# The transcript only grows. The next Stop reuses the rows when the inputs
# match, the 4 KB before that size are unchanged, and the bytes added since
# hold no text the parse reads (judge or overseer prompts and verdicts, a
# /goal command, Bash, task notifications, SendMessage, agent ids, tool-use
# counts). It then reads only the T row (the runner's model) from the added
# bytes. Anything else parses the whole transcript again.
ROWS_CACHE="$STATE_DIR/$SESSION_ID.rowscache"
# Usage: <inputs> | perl -e "$ROWS_PL" check <cache> <transcript>: prints
#   the transcript size now and the inputs' hash, then on a hit (exit 0) the
#   cached size and the cached rows.
#   <rows> | perl -e "$ROWS_PL" save <cache> <transcript> <size> <hash>:
#   saves the rows, only when the transcript has a whole line at that size.
# shellcheck disable=SC2016 # a Perl program, not shell
readonly ROWS_PL='use strict; use Digest::SHA qw(sha256_hex);
my ($op, $cache, $tr, $at, $key) = @ARGV;
open(my $t, "<:raw", $tr) or exit 1; my $size = -s $t;
sub piece { my ($at, $n) = @_; my $b = ""; seek($t, $at, 0) && read($t, $b, $n); $b }
sub before { my $s = shift; my $n = $s < 4096 ? $s : 4096; sha256_hex(piece($s - $n, $n)) }
if ($op eq "save") {
  exit 1 unless defined $key && $key =~ /^[0-9a-f]{64}$/ && defined $at && $at =~ /^[0-9]+$/ &&
    $at <= $size && ($at == 0 || piece($at - 1, 1) eq "\n");
  my $rows = do { local $/; <STDIN> } // ""; my $tmp = "$cache.tmp.$$";
  open(my $w, ">", $tmp) or exit 1; print $w "$key\n$at\n", before($at), "\n", $rows;
  close($w) && rename($tmp, $cache) or do { unlink $tmp; exit 1 }; exit 0; }
$key = sha256_hex(do { local $/; <STDIN> } // ""); print "$size\n$key\n";
open(my $c, "<", $cache) or exit 1; chomp(my $k = <$c> // ""); chomp(my $s = <$c> // ""); chomp(my $b = <$c> // "");
exit 1 unless $k eq $key && $s =~ /^[0-9]+$/ && $s <= $size && before($s) eq $b;
exit 1 if piece($s, $size - $s) =~ m{GOAL-JUDGE|GOAL-OVERSEER|<command-name>/goal</command-name>|"Bash"|task-notification|SendMessage|agentId|Async agent launched|tool_uses|agent-usage-guard};
print "$s\n"; print while <$c>; exit 0;'
parse() {
  [ -n "$TRANSCRIPT" ] || return 0
  local out size key was t hit=1
  out="$({ printf '%s\n' "$1" "$LIB_REAL" "$CONTRACT" "$NOW_CONTRACT"; cat "$VJQ" "$LIB_REAL/goal-command.jq" 2>/dev/null; } |
    perl -e "$ROWS_PL" check "$ROWS_CACHE" "$TRANSCRIPT" 2>/dev/null)" || hit=0
  size="${out%%$'\n'*}"; out="${out#*$'\n'}"; key="${out%%$'\n'*}"
  case "$size" in "" | *[!0-9]*) return 0 ;; esac
  if [ "$hit" = 1 ]; then
    out="${out#*$'\n'}"; was="${out%%$'\n'*}"; ROWS="${out#*$'\n'}"
    [ "$size" -gt "$was" ] || return 0
    t="$(tail -c +"$((was + 1))" "$TRANSCRIPT" 2>/dev/null | head -c "$((size - was))" |
      hook_jq -L "$LIB_REAL" -R -r -n --argjson canon '{}' --arg lib "$LIB_REAL" --arg contract "$CONTRACT" --arg mode t -f "$VJQ" 2>/dev/null | cut -f2 || true)"
    [ -z "$t" ] || ROWS="$(printf '%s\n' "$ROWS" | awk -F'\t' -v t="$t" '$1 == "T" { $0 = "T\t" t } { print }')"
  else
    ROWS="$(head -c "$size" "$TRANSCRIPT" | hook_jq -L "$LIB_REAL" -R -r -n --argjson canon "$1" --arg lib "$LIB_REAL" \
      --arg contract "$CONTRACT" --arg contract_sha "$NOW_CONTRACT" --arg mode all -f "$VJQ" 2>/dev/null || true)"
  fi
  [ -z "$ROWS" ] || printf '%s\n' "$ROWS" | perl -e "$ROWS_PL" save "$ROWS_CACHE" "$TRANSCRIPT" "$size" "$key" 2>/dev/null || true
}
G_ACTIVE=0
G_ENDED=0
G_FINAL=""
G_ROW=""
GOAL_START_LINE=1
SEL=""
[ -z "$TRANSCRIPT" ] ||
  SEL="$(grep -nF -e '<command-name>/goal</command-name>' -e '"goal_status"' "$TRANSCRIPT" 2>/dev/null || true)"
# A host goal_status row that ends the goal: select the judge prompts too, so
# mode g can name the goal's final judged state.
case "$SEL" in *'"met":true'* | *'"failed":true'*)
  SEL="$(grep -nF -e '<command-name>/goal</command-name>' -e '"goal_status"' -e 'GOAL-JUDGE-PROMPT' -e 'agent-usage-guard' "$TRANSCRIPT" 2>/dev/null || true)" ;;
esac
if [ -n "$SEL" ]; then
  G_ROW="$(hook_jq -L "$LIB_REAL" -R -r -n --argjson canon '{}' --arg lib "$LIB_REAL" --arg contract "$CONTRACT" --arg mode g -f "$VJQ" <<<"$SEL" 2>/dev/null || true)"
  G_ACTIVE="$(printf '%s\n' "$G_ROW" | awk -F'\t' '$1=="G" && !d {print $2; d=1}')"
  G_ENDED="$(printf '%s\n' "$G_ROW" | awk -F'\t' '$1=="G" && !d {print $4; d=1}')"
  G_FINAL="$(printf '%s\n' "$G_ROW" | awk -F'\t' '$1=="G" && !d {print $5; d=1}')"
  GOAL_START_LINE="$(printf '%s\n' "$G_ROW" | awk -F'\t' '$1=="G" && !d {print $6; d=1}')"
fi
case "$G_FINAL" in *[!A-Za-z0-9_.-]*) G_FINAL="" ;; esac
case "$GOAL_START_LINE" in "" | *[!0-9]*) GOAL_START_LINE=1 ;; esac
SEL=""
# Match goal-set-loads-run-goal before writing any state for a native goal.
# An existing contract still gates even without a readable transcript.
if [ ! -f "$CONTRACT" ]; then
  [ "$G_ACTIVE" = 1 ] || verdict_allow "$HOOK_ID" "no active goal contract"
  SKILL_DIR="${RUN_GOAL_SKILL_DIR:-${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/run-goal}"
  [ -f "$STATE_DIR/$SESSION_ID.pending" ] || [ -f "$SKILL_DIR/SKILL.md" ] ||
    verdict_allow "$HOOK_ID" "run-goal skill not installed"
fi

# The owner text comes from the transcript. Rewrite the owner file when it
# differs (whitespace aside), so the runner's prompts and the hook's agree.
# The runner builds judge prompts while the retro still says in progress.
G_OWNER=""
[ -z "$G_ROW" ] ||
  G_OWNER="$(printf '%s\n' "$G_ROW" | awk -F'\t' '$1=="G" && !d {print $3; d=1}' | hook_jq -Rr '@base64d' 2>/dev/null || true)"
if [ "$G_ACTIVE" = 1 ] && [ -n "$G_OWNER" ]; then
  norm_ws() { tr -s '[:space:]' ' ' | sed -E 's/^ //; s/ $//'; }
  [ -f "$OWNER" ] && [ "$(norm_ws <"$OWNER")" = "$(printf '%s' "$G_OWNER" | norm_ws)" ] ||
    { mkdir -p "$STATE_DIR" && printf '%s\n' "$G_OWNER" >"$OWNER"; } 2>/dev/null || true
fi

if [ "${HOOK_BYPASS_GOAL_JUDGES_BEFORE_STOP:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_GOAL_JUDGES_BEFORE_STOP=1"
fi

# Success-gated: only an explicit not-met result skips judging. No retro, no
# result line, or any claim line all need a consensus.
if [ -f "$RETRO" ] &&
  awk "$CLAIM_AWK"' result($0) { r = 1 } claim($0) { c = 1 } END { exit !(r && !c) }' "$RETRO"; then
  verdict_allow "$HOOK_ID" "goal says it is not met"
fi

count() { local n=0; [ -f "$1" ] && n="$(cat "$1" 2>/dev/null || echo 0)"; n="${n%% *}"; case "$n" in "" | *[!0-9]*) n=0 ;; esac; echo "$n"; }

PROBLEMS=""
SEP=$'\036'
add() { PROBLEMS="$PROBLEMS$SEP$1"; }
# Files this goal changed (issue #1403): each file_path or notebook_path of
# an Edit, Write, MultiEdit, or NotebookEdit call since the goal started,
# up to the host goal_status row that ended the goal when the hook judges
# the final state. One grep first, so jq reads only the lines with a path.
changed_files() {
  [ -n "$TRANSCRIPT" ] || return 0
  tail -n +"$GOAL_START_LINE" "$TRANSCRIPT" 2>/dev/null |
    awk -v ended="${ENDED_NOTE:+1}" 'ended && index($0, "\"goal_status\"") &&
      (index($0, "\"met\":true") || index($0, "\"failed\":true")) { exit } { print }' |
    grep -F -e '"file_path"' -e '"notebook_path"' |
    hook_jq -R -r '(try fromjson catch null) | select(type == "object" and .type == "assistant")
      | .message.content | if type == "array" then .[] else empty end
      | select(type == "object" and .type == "tool_use" and (.name | IN("Edit", "Write", "MultiEdit", "NotebookEdit")))
      | (.input.file_path // .input.notebook_path // empty) | strings' 2>/dev/null || true
}
# NL = the number of non-empty lines in $1, counted in this shell: a
# sed|wc|tr pipeline per count made every Stop slow (issue #1410).
nlines() { local l; NL=0; while IFS= read -r l; do [ -z "$l" ] || NL=$((NL + 1)); done <<<"$1"; }

if [ -f "$CONTRACT" ]; then
  JUDGES="$(sed -nE 's/^[-*_ ]*Judges:[*_ ]*(.*)$/\1/p' "$CONTRACT" | head -1 | tr ',' '\n' |
    sed -E 's/^[[:space:]`]+//; s/[[:space:]`]+$//' | sed '/^$/d' | tr '[:upper:]' '[:lower:]' | LC_ALL=C sort -u)"
else
  JUDGES=""
fi
nlines "$JUDGES"; NJ="$NL"
TOKEN=""
ENDED_NOTE=""
CANON="{}"
NOW_CONTRACT=""
RUBRIC_SHAS=""
# Prompt cache (issue #1409), session scope: <session>.canoncache keeps the
# contract hash, the rubric hashes, and the canonical judge prompts with a
# hash of every input goal-judge-prompt.sh reads: the scripts, the contract,
# the owner and paths files (with their mtimes, for its -nt test), each
# judge file, the judge folder, the state token, HOME, and the bar. The hash is taken
# after the prompts are built, so a hit also means the build would write no
# paths file.
CANON_KEY=""
CANON_CACHE="$STATE_DIR/$SESSION_ID.canoncache"
canon_key() {
  # shellcheck disable=SC2016 # a Perl program, not shell
  perl -MTime::HiRes=stat -e 'use strict; use Digest::SHA;
    my ($lib, $contract, $dir, $token, $min) = @ARGV; my $d = Digest::SHA->new(256);
    my $base = $contract; $base =~ s/\.contract\.md$//;
    for my $f ("$lib/goal-judge-prompt.sh", "$lib/goal-state.sh", $contract, "$base.owner.md", "$base.paths",
        map { chomp; "$dir/$_.md" } <STDIN>) {
      my @s = stat($f); my $c = "";
      if (@s && open(my $h, "<:raw", $f)) { local $/; $c = <$h> // ""; close $h }
      $d->add($f, "\0", (@s ? sprintf("%.6f", $s[9]) : "-"), "\0", length($c), "\0", $c, "\0") }
    $d->add($dir, "\0", $token, "\0", $ENV{HOME} // "", "\0", $min); print $d->hexdigest, "\n"' \
    "$LIB_REAL" "$CONTRACT" "$JUDGE_DIR" "$TOKEN" "$MIN" <<<"$JUDGES" 2>/dev/null || true
}
canon_cached() {
  local k="" nc="" cj="" l rs="" want
  [ -f "$CANON_CACHE" ] || return 1
  { IFS= read -r k; IFS= read -r nc; IFS= read -r cj
    while IFS= read -r l; do rs="$rs$l
"; done; } <"$CANON_CACHE" 2>/dev/null || return 1
  want="$(canon_key)"
  [ -n "$want" ] && [ "$k" = "$want" ] && [ -n "$cj" ] || return 1
  CANON_KEY="$want"; NOW_CONTRACT="$nc"; CANON="$cj"; RUBRIC_SHAS="$rs"
}
canon_save() {
  local k tmp="$CANON_CACHE.tmp.$$"
  k="$(canon_key)"; [ -n "$k" ] || return 0
  CANON_KEY="$k"
  { printf '%s\n%s\n%s\n%s' "$k" "$NOW_CONTRACT" "$CANON" "$RUBRIC_SHAS" >"$tmp" && mv -f "$tmp" "$CANON_CACHE"; } 2>/dev/null ||
    rm -f "$tmp" 2>/dev/null || true
}
if [ ! -f "$CONTRACT" ]; then
  add "the goal contract file is missing ($CONTRACT); save the contract there again, or write Goal result: partly met (<why>) in the retro"
elif [ "$NJ" -lt "$NEED" ]; then
  add "the contract names $NJ of $NEED judges (add a 'Judges: <id>, <id>, <id>' line before judging)"
elif ! TOKEN="$(RUN_GOAL_JUDGE_DIR="$JUDGE_DIR" bash "$__HOOK_LIB_DIR/goal-state.sh" "$CONTRACT" 2>&1)"; then
  TOKEN="${TOKEN#goal-state: }"
  # An empty message would add no problem and let the Stop pass.
  add "${TOKEN:-the state check failed with no message; run goal-state.sh on the contract}"
  TOKEN=""
else
  # The host ended the goal while no judges block was pending: judge the
  # goal's final judged state, so follow-up edits after the goal do not
  # block. A host end after a judges block keeps the live state (#1982).
  if [ "$G_ENDED" = 1 ] && [ -n "$G_FINAL" ] && [ "$(count "$COUNTER")" = 0 ] && [ "$(count "$FALLBACK")" = 0 ]; then
    TOKEN="$G_FINAL"
    ENDED_NOTE="goal ended (host goal_status); "
  fi
  # Scope (issue #1403): every file this goal changed must be judged.
  UNJUDGED="$(changed_files | RUN_GOAL_JUDGE_DIR="$JUDGE_DIR" bash "$__HOOK_LIB_DIR/goal-state.sh" --unjudged "$CONTRACT" 2>/dev/null || true)"
  if [ -n "$UNJUDGED" ]; then
    nlines "$UNJUDGED"; n="$NL"
    add "the contract's Judged paths: line leaves out $n file(s) this goal changed: $(printf '%s\n' "$UNJUDGED" | head -10 | paste -sd ' ' -)$([ "$n" -le 10 ] || printf ' (and %s more)' "$((n - 10))"); list each, or a folder above it, on the Judged paths: line before the first judging round (a contract change after it blocks); after a round, file the gap as a task and write Goal result: partly met (<why>)"
  fi
  if ! canon_cached; then
    NOW_CONTRACT="$(bash "$__HOOK_LIB_DIR/goal-state.sh" --file-sha "$CONTRACT" 2>/dev/null || true)"
    while IFS= read -r id; do
      rs="$(bash "$__HOOK_LIB_DIR/goal-state.sh" --rubric-sha "$JUDGE_DIR/$id.md" 2>/dev/null)" || continue
      RUBRIC_SHAS="$RUBRIC_SHAS$id $rs
"
      p="$(GOAL_STATE_TOKEN="$TOKEN" GOAL_CONTRACT_SHA="$NOW_CONTRACT" GOAL_RUBRIC_SHA="$rs" RUN_GOAL_JUDGE_MIN="$MIN" \
        bash "$__HOOK_LIB_DIR/goal-judge-prompt.sh" "$CONTRACT" "$id" "$JUDGE_DIR" 2>/dev/null)" || continue
      CANON="$(hook_jq -c --arg k "$id" --arg v "$p" '. + {($k): $v}' <<<"$CANON")"
    done <<<"$JUDGES"
    canon_save
  fi
fi

parse "$CANON"
# Count new blocker titles across completed panels in launch order. Each
# distinct contract judge must report on a state before it counts as a round.
# Keep this advisory on cache hits and alongside any existing block.
if [ -n "$TOKEN" ] && [[ $'\n'"$ROWS" == *$'\nD\t'* ]]; then
  # The judge list holds line breaks, which -v rejects in the one true awk
  # (macOS before 27), so it goes through the environment. These are warnings
  # only: a failing awk must not end the hook.
  report_notes="$(JUDGES_LIST="$JUDGES" awk -F'\t' -v contract="$NOW_CONTRACT" -v current="$TOKEN" -v count="$NJ" '
    BEGIN { split(ENVIRON["JUDGES_LIST"], ids, "\n"); for (i in ids) named[ids[i]] = 1 }
    $1 == "P" && ($3 in named) && $6 == contract && $5 != "" {
      calls[$2] = $3 FS $5
      if (!ordered[$5]++) states[++n] = $5
    }
    $1 == "V" && calls[$2] == ($3 FS $6) && $4 != "bad" && $4 + 0 <= 10 &&
      $9 == 1 && $10 == 0 && $11 == 1 && ($6 != current || $8 == 1) {
      if (!reported[$6, $3]++) {
        reports[$6]++
        accepted[$2] = $6
        judge[$2] = $3
      }
    }
    $1 == "D" && ($2 in accepted) {
      if (NF == 2 && accepted[$2] == current)
        print judge[$2] " reported no Blocker or Follow-up label"
      else if (NF == 3) blockers[accepted[$2], $3] = 1
    }
    END {
      for (i = 1; i <= n; i++) {
        state = states[i]
        if (reports[state] != count) continue
        fresh = 0
        for (entry in blockers) {
          split(entry, parts, SUBSEP)
          if (parts[1] == state && !seen[parts[2]]++) fresh = 1
        }
        streak = fresh ? streak + 1 : 0
      }
      if (streak >= 2) print streak " consecutive full rounds raised new blockers. Review the goal plan before another round"
    }' <<<"$ROWS")" || report_notes=""
  while IFS= read -r note; do
    [ -z "$note" ] || printf '[hook %s WARN] %s\n' "$HOOK_ID" "$note" >&2
  done <<<"$report_notes"
fi
# Git sees the effects of scripts and redirections without parsing commands.
# A host-ended goal uses its final judged state, never the live checkout.
SCOPE_NOTE=""
if [ -n "$TOKEN" ] && [ -z "$ENDED_NOTE" ] && [[ $'\n'"$ROWS" == *$'\nB\t'* ]]; then
  if ! omitted="$({ json_get "$INPUT" '.cwd'; printf '\n'; awk -F'\t' '$1=="B" {print $2}' <<<"$ROWS"; } |
    bash "$__HOOK_LIB_DIR/goal-state.sh" --bash-scope "$CONTRACT" "$JUDGE_DIR" 2>/dev/null)"; then
    add "cannot check Bash changes against Judged paths. Check the goal's Git worktrees and baseline"
  elif [ -n "$omitted" ]; then
    slow_scope=0
    blocking_paths=""
    advisory_paths=""
    while IFS= read -r scope_line; do
      case "$scope_line" in
        slow) slow_scope=1 ;;
        $'advisory\t'*) advisory_paths+=" ${scope_line#*$'\t'}" ;;
        *) blocking_paths+=" $scope_line" ;;
      esac
    done <<<"$omitted"
    if [ "$slow_scope" = 1 ]; then
      SCOPE_NOTE="Git scan exceeded 300 ms. Check omitted Bash paths:$blocking_paths"
    elif [ -n "$blocking_paths" ]; then
      add "the Judged paths line omits changes in Bash worktrees:$blocking_paths. Include the files or their parent directories before judging, or report the goal as partly met"
    fi
    if [ -n "$advisory_paths" ]; then
      SCOPE_NOTE+="${SCOPE_NOTE:+$'\n'}Git cannot attribute changes in these incidental Bash worktrees to this goal:$advisory_paths"
    fi
  fi
fi
# An unofficial judge run (practice) uses up one round of the cap, so a
# false match costs a round, not the goal.
# One awk pass for the row counts and first values used below (issue #1410):
# unofficial runs (U), the running judges (first R), results with more than
# one verdict (M), and the runner's model family (first T). The last "."
# line keeps an empty value's line: $(...) cuts trailing newlines.
{ IFS= read -r UROWS; IFS= read -r RUNNING; IFS= read -r MROWS; IFS= read -r RUNNER; } <<<"$(printf '%s\n' "$ROWS" | awk -F'\t' '
  $1=="U" { u++ }
  $1=="M" { m++ }
  $1=="R" && !r { rv = $2; r = 1 }
  $1=="T" && !t { tv = $2; t = 1 }
  END { print u + 0; print rv; print m + 0; print tv; print "." }')"
case "$RUNNING" in "" | *[!0-9]*) RUNNING=0 ;; esac
if [ "$RUNNING" -gt 0 ]; then
  waits="$(count "$WAITS")"
  if [ "$waits" -lt "$MAX_WAITS" ]; then
    { echo $((waits + 1)) >"$WAITS"; } 2>/dev/null ||
      verdict_block "$HOOK_ID" "Next step: make $WAITS writable. The hook cannot count judge waits there, so a running judge cannot excuse this Stop."
    # Never let a met claim stand while judges run: rewrite it to in progress.
    if [ -f "$RETRO" ] && awk "$CLAIM_AWK"' claim($0) { c = 1 } END { exit !c }' "$RETRO"; then
      tmp="$RETRO.tmp.$$"
      awk -v n="$RUNNING" "$CLAIM_AWK"' claim($0) { print "Goal result: in progress (waiting on " n " judge(s); write the result again after the verdicts)"; next } { print }' \
        "$RETRO" >"$tmp" 2>/dev/null && mv "$tmp" "$RETRO" 2>/dev/null ||
        { rm -f "$tmp"; verdict_block "$HOOK_ID" "Next step: wait for the judges. The retro claims the goal is met while $RUNNING judge(s) still run, and the hook could not rewrite it; write Goal result: in progress (waiting on judges) in $RETRO."; }
    fi
    verdict_allow "$HOOK_ID" "goal still waiting on $RUNNING judge(s) running in the background"
  fi
fi

# Owner approvals of more rounds: only the owner's typed messages during
# this goal. One grep first, so a session with none runs no jq.
if [ -n "$TRANSCRIPT" ] && grep -qi 'approve' "$TRANSCRIPT" 2>/dev/null; then
  APPROVED="$(tail -n +"$GOAL_START_LINE" "$TRANSCRIPT" | grep -i 'approve' | hook_jq -R -r --argjson base "$ROUNDS" '
    (try fromjson catch null) | select(type == "object" and .type == "user")
    | select((.isMeta // false) == false and (.isCompactSummary // false) == false and .toolUseResult == null)
    | .message.content
    | if type == "string" then . elif type == "array" then
        (if any(.[]; .type == "tool_result") then "" else (map(select(.type == "text") | .text) | join(" ")) end)
      else "" end
    | ascii_downcase
    # The app may put whole harness blocks before the owner text (#1508).
    # Drop them with what they hold; an unclosed block stays and fails closed.
    | sub("^(\\s*(" + ([ "system-reminder", "user-prompt-submit-hook", "ide_opened_file", "ide_selection" ]
        | map("<" + . + ">[\\s\\S]*?</" + . + ">") | join("|")) + "))+"; "")
    | sub("^\\s+"; "")
    | (capture("^approve (judge )?rounds? (?<n>[0-9]+)") | (.n | tonumber)),
      (capture("^approve (?<n>[0-9]+) more (judge )?rounds?") | ($base + (.n | tonumber)))
  ' 2>/dev/null | sort -n | tail -1 || true)"
  case "$APPROVED" in "" | *[!0-9]*) ;; *) [ "$APPROVED" -gt "$ROUNDS" ] && ROUNDS="$APPROVED" ;; esac
fi

# A passing panel is deterministic once parse, the wait check and owner
# approvals have run. Validate it in one Perl process (#2177). CANON_KEY
# already covers the state, contract, owner, frozen paths, bar and whole
# judge files (including calibration). ROWS includes the runner, reports,
# rulings and earlier rounds. Bind the score too, so corruption misses.
PANEL_CACHE="$STATE_DIR/$SESSION_ID.panelcache"
panel_digest() {
  [ -n "$CANON_KEY" ] && [ -n "$ROWS" ] && [ -n "$1" ] || return 1
  # shellcheck disable=SC2016 # a Perl program, not shell
  perl -MDigest::SHA -e 'use strict;
    my $d = Digest::SHA->new(256);
    for my $file (splice @ARGV, 0, 4) {
      open my $fh, "<:raw", $file or exit 1;
      $d->addfile($fh); $d->add("\0");
    }
    $d->add(join("\0", @ARGV), "\0");
    $d->addfile(\*STDIN);
    print $d->hexdigest;' "${BASH_SOURCE[0]}" "$LIB_REAL/goal-overseer-prompt.sh" \
    "$LIB_REAL/goal-judge-path.awk" "$HISTORY" "$CANON_KEY" "$NOW_CONTRACT" "$JUDGES" \
    "$RUBRIC_SHAS" "$MODELS" "$VENDORS" "$ALLOWED" "$ROUNDS" "$FOCUSED" "$SLACK" "$1" <<<"$ROWS" 2>/dev/null
}
allow_consensus() {
  rm -f "$COUNTER" "$WAITS" "$FALLBACK" 2>/dev/null || true
  [ -z "$SCOPE_NOTE" ] || verdict_warn "$HOOK_ID" "$SCOPE_NOTE"
  verdict_allow "$HOOK_ID" "${ENDED_NOTE}judge consensus: $NJ judges, lowest $1/10, state $TOKEN"
}
if [ -z "$PROBLEMS" ] && [ "$RUNNING" = 0 ] && [ -f "$PANEL_CACHE" ] &&
  read -r key low <"$PANEL_CACHE" && [ -n "$key" ] &&
  want="$(panel_digest "$low")" && [ "$key" = "$want" ]; then
  allow_consensus "$low"
fi

# Rounds, frozen judge set, and frozen rubrics, from this goal's judge prompts.
PROWS="$(printf '%s\n' "$ROWS" | awk -F'\t' '$1=="P"')"
# A full round judges every judge; a state that judged fewer is a focused
# re-judge of the failing judge(s), counted against its own cap.
# Earlier scopes supply only full rounds on the same contract.
read -r NR_ROUNDS NR_FOCUSED <<<"$(printf '%s\n' "$ROWS" | JUDGES_LIST="$JUDGES" awk -F'\t' -v nj="${NJ:-0}" '
  BEGIN { n=split(ENVIRON["JUDGES_LIST"], ids, "\n"); for (i=1; i<=n; i++) named[ids[i]]=1 }
  $1 == "H" && $2 >= nj { full++ }
  $1 == "P" && ($3 in named) && !seen[$5 FS $3]++ { judges[$5]++ }
  END {
    for (state in judges) {
      if (judges[state] >= nj) full++
      else focused++
    }
    print full+0, focused+0
  }')"
[ "${NR_FOCUSED:-0}" -gt "$FOCUSED" ] &&
  add "this goal used $NR_FOCUSED focused re-judges (a state judged by only some judges); the cap is $FOCUSED (RUN_GOAL_JUDGE_FOCUSED); run a full round instead"
NR_ROUNDS=$((NR_ROUNDS + UROWS))
[ "$NR_ROUNDS" -gt "$ROUNDS" ] &&
  add "this goal used $NR_ROUNDS judging rounds ($UROWS of them unofficial: a judge call without the prompt header, or claude -p/codex exec/ollama run in Bash, whose result holds a verdict); the cap is $ROUNDS (more rounds farm for a lucky score and burn tokens); do not judge again or ask for more rounds: file one task per unmet judge finding (each overseer blocker and open Path to $MIN item) in the repo's task backend, after a duplicate search, each with Hypothesis, Measurement, Success, Pivot and Anchor, then write Goal result: partly met (N tasks filed: <ids>) in the retro and continue"
if [ -n "$PROWS" ]; then
  { IFS= read -r FIRST_STATE; IFS= read -r LAST_STATE; IFS= read -r FIRST_CONTRACT; } <<<"$(printf '%s\n' "$PROWS" |
    awk -F'\t' 'NR==1 { f = $5; c = $6 } { s = $5 } END { print f; print s; print c; print "." }')"
  [ -z "$TOKEN" ] || [ "$LAST_STATE" = "$TOKEN" ] ||
    add "the latest judging round was on state $LAST_STATE, not the current state $TOKEN; only the latest round counts, so judge all again"
  # The contract (with its Judges: line) freezes at the first round; a
  # partial first round may judge fewer, never other, judges.
  FIRST_SET="$(printf '%s\n' "$PROWS" | awk -F'\t' -v s="$FIRST_STATE" '$5==s{print $3}' | LC_ALL=C sort -u)"
  EXTRA="$(printf '%s\n' "$FIRST_SET" | { grep -vxF -f <(printf '%s\n' "$JUDGES") || true; } | tr '\n' ' ')"
  [ -z "${EXTRA// /}" ] ||
    add "the first round judged ${EXTRA}which the contract's Judges: line no longer names; keep the first panel"
  # No token means the state check failed and its own message is listed. The
  # current contract and rubric hashes are then unknown, not changed (#2493).
  [ -z "$TOKEN" ] || [ -z "$FIRST_CONTRACT" ] || [ "$FIRST_CONTRACT" = "$NOW_CONTRACT" ] ||
    add "the goal contract changed after the first round; judge against the contract you started with"
  while [ -n "$TOKEN" ] && IFS= read -r id; do
    [ -n "$id" ] && [ -f "$JUDGE_DIR/$id.md" ] || continue
    first="$(printf '%s\n' "$PROWS" | awk -F'\t' -v j="$id" '$3==j && !d {print $4; d=1}')"
    now=""
    while read -r j v _; do if [ "$j" = "$id" ]; then now="$v"; break; fi; done <<<"$RUBRIC_SHAS"
    [ -z "$first" ] || [ "$first" = "$now" ] ||
      add "$id's rubric changed after its first round; put rubric changes in ## Calibration and merge them at the next goal"
  done <<<"$JUDGES"
fi

# One row per tool_use id (a notification can appear in two row types).
VROWS="$(printf '%s\n' "$ROWS" | awk -F'\t' '$1=="V" && !seen[$2]++')"
[ "$MROWS" -gt 0 ] && add "$MROWS result(s) held more than one verdict block and count for none"

USED_FAMILIES=""
SCORES=""
# Count launches, not verdicts, on every state: a judge stopped before its
# verdict and launched again on one state is a re-roll, in any round.
RELAUNCHED=""
while IFS=' ' read -r j st k; do
  [ -n "$j" ] || continue
  add "$j was launched $k times on state $st (a stopped run still counts); change the work, then judge all again"
  [ "$st" = "$TOKEN" ] && RELAUNCHED="$RELAUNCHED $j"
done <<<"$(printf '%s\n' "$PROWS" | awk -F'\t' '$3 != "" { k = $3 " " $5; n[k]++ } END { for (k in n) if (n[k] > 1) print k, n[k] }')"
# A judge call whose Judge-Id is not on the contract's Judges: line is
# practice under another name.
ODD="$(printf '%s\n' "$PROWS" | awk -F'\t' '$3 != "" {print $3}' | LC_ALL=C sort -u | { grep -vxF -f <(printf '%s\n' "$JUDGES") || true; } | tr '\n' ' ')"
[ -z "${ODD// /}" ] || add "judge calls named ${ODD}which the contract's Judges: line does not list; judge only the contract's judges"
RUNNER_JUDGES=0
LOWEST=""
MISSING=""
HOSTED=0
CLAUDE=0
if [ -n "$TOKEN" ]; then
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    cache="$JUDGE_DIR/$id.md"
    mine="$(printf '%s\n' "$VROWS" | awk -F'\t' -v j="$id" -v t="$TOKEN" '$3==j && $6==t')"
    nlines "$mine"; n="$NL"
    case " $RELAUNCHED " in *" $id "*) continue ;; esac
    if [ "$n" -eq 0 ]; then
      MISSING="$MISSING $id"; continue
    elif [ "$n" -gt 1 ]; then
      add "$id was judged $n times on one state (a re-roll); change the work, then judge all again"; continue
    fi
    IFS=$'\t' read -r _ tid _ score vcache _ model ok typeok msg _ vendor <<<"$mine"
    case "$vendor:$model" in
      openai:codex) HOSTED=$((HOSTED + 1)) ;;
      agent:sonnet|agent:haiku|agent:opus|agent:fable) CLAUDE=$((CLAUDE + 1)) ;;
      *) [ "$VENDORS" != 2 ] || add "$id needs a Claude Agent or the checked personal ChatGPT script" ;;
    esac
    [ "${vcache/#\~/$HOME}" = "$cache" ] || add "$id cites cache $vcache, not $cache"
    [ "$ok" = 1 ] || add "$id's prompt is not the exact output of goal-judge-prompt.sh for this state"
    [ "$typeok" = 1 ] || add "$id ran as a fork or a custom agent type; leave subagent_type out, or set it to general-purpose"
    [ "$msg" = 1 ] && add "$id got a SendMessage after launch (a message can steer a judge); run it again with no messages"
    case "$score" in bad | "") add "$id's Score line is not N/10"; continue ;; esac
    if awk -v a="$score" 'BEGIN{exit !(a>10)}'; then add "$id score $score is out of range"; continue; fi
    SCORES="$SCORES$id $score $tid
"
    case "$ALLOWED" in *" ${model:-?} "*) ;; *) add "$id ran on ${model:-an unknown model}, an expensive model; set its Agent model to a cheap one ($ALLOWED)" ;; esac
    case " $USED_FAMILIES " in *" $model "*) ;; *) USED_FAMILIES="$USED_FAMILIES $model" ;; esac
    case "$ALLOWED" in *" ${RUNNER:-?} "*) ;; *) [ -n "$RUNNER" ] && [ "$model" = "$RUNNER" ] && RUNNER_JUDGES=$((RUNNER_JUDGES + 1)) ;; esac
    awk -v s="$SESSION_ID" -v t="$TOKEN" -v sc="$score/10" \
      '/^## Calibration/{c=1} c && index($0, s) && index($0, t) && index($0, sc){f=1} END{exit !f}' "$cache" 2>/dev/null ||
      add "$id's ## Calibration section has no line with session $SESSION_ID, state $TOKEN, and $score/10"
    # The runner writes these notes: a line for this state may carry only the
    # verdict's score, so the record cannot show a score the judge never gave.
    awk -v s="$SESSION_ID" -v t="$TOKEN" -v sc="$score" \
      '/^## Calibration/{c=1; next} c && index($0, s) && index($0, t) { l = $0
        while (match(l, /[0-9]+(\.[0-9]+)? *\/ *10/)) { v = substr(l, RSTART, RLENGTH); sub(/ *\/.*/, "", v)
          if (v + 0 != sc + 0) bad = 1; l = substr(l, RSTART + RLENGTH) } } END { exit !bad }' "$cache" 2>/dev/null &&
      add "$id's calibration line for state $TOKEN states a score other than $score/10; keep only the verdict's score there"
  done <<<"$JUDGES"
  [ -n "$MISSING" ] && add "no verdict for the current state $TOKEN from:$MISSING"
  case "$VENDORS" in
    1) [ "$HOSTED" -eq 0 ] || add "the hosted judge requires RUN_GOAL_JUDGE_VENDORS=2" ;;
    2) [ "$HOSTED" -eq 1 ] && [ "$CLAUDE" -gt 0 ] ||
         add "use one personal ChatGPT judge via bash '$LIB_REAL/goal-judge-hosted.sh' and Claude for the rest" ;;
    *) add "RUN_GOAL_JUDGE_VENDORS must be 1 or 2" ;;
  esac
  NF=0
  for f in $USED_FAMILIES; do NF=$((NF + 1)); done
  # Count families only on a full panel: after a focused re-judge one judge
  # alone has one family, and the missing-verdict line already blocks.
  [ -n "$SCORES" ] && [ -z "$MISSING" ] && [ "$NF" -lt "$MODELS" ] &&
    add "judges used $NF model family(ies) ($USED_FAMILIES ); use at least $MODELS: give each judge a different cheap Agent model ($ALLOWED)"
  [ -n "$SCORES" ] && [ "$RUNNER_JUDGES" -gt 0 ] &&
    add "$RUNNER_JUDGES of $NJ judges ran on the runner's own model family ($RUNNER); set a different Agent model on each judge (no self-judging)"
  # The overseer: one fresh agent per state, after every judge. Its prompt is
  # rebuilt from the judges' own reports in the transcript, so the runner
  # cannot trim them. Its ruling (at most 2 points from the judge's score) is
  # the effective score; with no overseer the round cannot pass.
  OID=""
  if [ -z "$MISSING" ] && [ -n "$SCORES" ]; then
    OROWS="$(printf '%s\n' "$ROWS" | awk -F'\t' -v t="$TOKEN" '$1=="O" && $3==t')"
    nlines "$OROWS"; no="$NL"
    if [ "$no" -eq 0 ]; then
      add "no overseer ran on state $TOKEN; print its prompt with \`$OVERSEER_CMD\` and pass it unchanged as the prompt of one fresh Agent call on a cheap model ($ALLOWED)"
    elif [ "$no" -gt 1 ]; then
      add "the overseer was launched $no times on state $TOKEN (a re-roll); change the work, then judge all again"
    else
      IFS=$'\t' read -r _ OID _ omodel otype omsg otools oprompt <<<"$OROWS"
      [ "$otools" != 0 ] || add "the overseer has no verified tool calls in its final usage note; the report cannot count"
      canon_o="$(printf '%s\n' "$ROWS" | awk -F'\t' '$1=="J"' | GOAL_STATE_TOKEN="$TOKEN" GOAL_CONTRACT_SHA="$NOW_CONTRACT" \
        RUN_GOAL_JUDGE_DIR="$JUDGE_DIR" RUN_GOAL_JUDGE_MIN="$MIN" bash "$__HOOK_LIB_DIR/goal-overseer-prompt.sh" "$CONTRACT" - 2>/dev/null || true)"
      got="$(printf '%s' "$oprompt" | hook_jq -Rr '@base64d' 2>/dev/null || true)"
      [ -n "$canon_o" ] && [ "$(printf '%s' "$got" | trimws)" = "$(printf '%s' "$canon_o" | trimws)" ] ||
        add "the overseer's prompt is not the exact output of goal-overseer-prompt.sh for this state"
      [ "$otype" = 1 ] || add "the overseer ran as a fork or a custom agent type; leave subagent_type out, or set it to general-purpose"
      [ "$omsg" = 1 ] && add "the overseer got a SendMessage after launch (a message can steer it); change the work, then judge all again"
      read -r ostate oblockers <<<"$(printf '%s\n' "$ROWS" | awk -F'\t' -v o="$OID" '$1=="W" && $2==o && !d {print ($3 == "" ? "-" : $3), $4; d=1}')"
      [ "$ostate" = "-" ] && ostate=""
      [ "$ostate" = "$TOKEN" ] || add "the overseer's verdict says State: ${ostate:-none}, not $TOKEN"
      # Blockers: N counts the high-severity blockers the overseer listed. Any
      # open blocker stops a pass, even when every ruling meets the bar.
      case "${oblockers:--}" in
        -) add "the overseer's verdict has no Blockers: N line (N = the high-severity blockers it listed)" ;;
        0) ;;
        *) add "the overseer listed $oblockers high-severity blocker(s); fix each one with a test that fails first, then judge all again" ;;
      esac
      # Independence: when an allowed Agent family (codex cannot host the
      # overseer) is one no judge used, the overseer must run on such a family.
      FREE=""
      for f in $ALLOWED; do
        [ "$f" = codex ] && continue
        case " $USED_FAMILIES " in *" $f "*) ;; *) FREE="$FREE $f" ;; esac
      done
      [ -n "$FREE" ] && case " $USED_FAMILIES " in *" ${omodel:-?} "*)
        add "the overseer ran on $omodel, a family a judge used, while${FREE} is free; set its Agent model to a family no judge used" ;; esac
      case "$ALLOWED" in *" ${omodel:-?} "*) ;; *) add "the overseer ran on ${omodel:-an unknown model}, an expensive model; set its Agent model to a cheap one ($ALLOWED)" ;; esac
      case "$ALLOWED" in *" ${RUNNER:-?} "*) ;; *) [ -n "$RUNNER" ] && [ "$omodel" = "$RUNNER" ] &&
        add "the overseer ran on the runner's own model family ($RUNNER); set a different Agent model on it" ;; esac
    fi
  fi
  # Apply the same overseer limits and slack to earlier rounds. A later
  # passing panel cannot cancel a failure on the same code.
  score_round() {
    local state="$1" OID="$2" otools="$3" scores="$4"
    local LOWN=0 LOWS="" lowest="" id score tid eff ign r why msg promise
    while read -r id score tid; do
      [ -n "$id" ] || continue
      eff="$score"; ign=""
      if [ -n "$OID" ]; then
        read -r r why <<<"$(printf '%s\n' "$ROWS" | awk -F'\t' -v o="$OID" -v j="$id" '$1=="Q" && $2==o && $3==j && !d {print $4, $5; d=1}')"
        if [ -z "$r" ]; then
          add "the overseer gave no Ruling line for $id"
        elif [ "${why:-0}" = 0 ]; then
          add "the overseer's Ruling for $id has no reason; each ruling needs a one-line reason"
        elif [ "${why:-0}" -lt 20 ] && awk -v s="$score" -v r="$r" 'BEGIN{exit !(r>s)}'; then
          # A raise needs a real reason ("ok" lifted a 6 to 8): name the follow-up deduction.
          add "the overseer raised $id with a reason under 20 characters; name the follow-up deduction it lifts"
        elif [ "${otools:-}" = 0 ] && [ "$r" != "$score" ]; then
          # A ruling must rest on reproduced evidence: an overseer that ran no
          # tool calls cannot change a score, so the judge's score stands. No
          # block here: a second overseer on the same state is a re-roll.
          eff="$score"; ign=" (the overseer's change was not counted: it made no tool calls)"
        else
          eff="$(awk -v s="$score" -v r="$r" 'BEGIN { if (r > s + 2) r = s + 2; if (r < s - 2) r = s - 2; if (r < 0) r = 0; if (r > 10) r = 10; print r }')"
        fi
      fi
      if awk -v a="$eff" -v m="$MIN" 'BEGIN{exit !(a<m)}'; then
        if [ "$eff" = "$score" ]; then msg="$id scored $score/10$ign"; else msg="$id scored $eff/10 after the overseer (judge: $score/10)"; fi
        # The judge's own score was under the bar, so its report owes a Path
        # to MIN with at least one list item before the verdict block.
        if [ "$state" = "$TOKEN" ] && awk -v a="$score" -v m="$MIN" 'BEGIN{exit !(a<m)}'; then
          promise="$(printf '%s\n' "$ROWS" | awk -F'\t' -v t="$tid" '$1=="J" && $2==t {v = $5} END {print v}' |
            hook_jq -Rr '@base64d' 2>/dev/null | awk -v min="$MIN" -f "$__HOOK_LIB_DIR/goal-judge-path.awk" || true)"
          grep -qE '^[[:space:]>*_]*([0-9]+[.)]|[-+*][[:space:]])[^[:alnum:]]*[[:alnum:]]' <<<"${promise#*"Path to $MIN:"}" ||
            msg="$msg, and its report has no \"Path to $MIN:\" section with a fix list before the verdict block: re-run that judge on the changed work, or ask it in a follow-up what is missing to reach $MIN, so the fix list is not a guess"
        fi
        LOWN=$((LOWN + 1))
        awk -v a="$eff" -v m="$MIN" -v k="$SLACK" 'BEGIN{exit !(a<m-k)}' && LOWN=$((LOWN + 9))
        LOWS="$LOWS$SEP$msg"
      fi
      if [ -z "$lowest" ] || awk -v a="$eff" -v b="$lowest" 'BEGIN{exit !(a<b)}'; then lowest="$eff"; fi
    done <<<"$scores"
    # The 8, 8, 7 bar: with 3 or more judges, one judge may sit up to SLACK
    # points below the minimum when every other judge meets it.
    if [ "${LOWN:-0}" -gt 0 ] && ! { [ "$LOWN" = 1 ] && [ "${NJ:-0}" -ge 3 ] && [ "$SLACK" -gt 0 ]; }; then
      if [ "$state" = "$TOKEN" ]; then
        PROBLEMS="$PROBLEMS$LOWS"
      else
        add "earlier round $state failed with a low score of $lowest/10 on the same code; fix the work before judging again"
      fi
    fi
    if [ "$state" = "$TOKEN" ]; then LOWEST="$lowest"; fi
  }
  score_round "$TOKEN" "$OID" "${otools:-}" "$SCORES"
  # The gs3 prefix plus the first 16 hex digits identifies the code.
  # Only official verdicts in this goal qualify, as in the score history.
  while IFS= read -r prior; do
    [ -n "$prior" ] || continue
    past_scores="$(awk -F'\t' -v t="$prior" '$11==1 && $6==t && $4!="bad" {print $3, $4, $2}' <<<"$VROWS")"
    read -r past_oid past_tools <<<"$(awk -F'\t' -v t="$prior" '
      $1=="O" && $3==t {id=$2; tools=$7; n++}
      $1=="W" && $2==id && $3==t {valid=1}
      END {if (n==1 && valid) print id, tools}' <<<"$ROWS")"
    score_round "$prior" "$past_oid" "$past_tools" "$past_scores"
  done <<<"$(awk -F'\t' -v t="$TOKEN" '
    $11==1 && t ~ /^gs3-/ && $6!=t && substr($6,1,20)==substr(t,1,20) && !seen[$6]++ {print $6}' <<<"$VROWS")"
fi
PROBLEMS="${PROBLEMS#"$SEP"}"
PLAIN="${PROBLEMS//$SEP/; }"

# Score history: every official verdict of this goal, failing rounds and older
# states included, one line per tool_use id, so the pass rate is a fair base rate.
history_ok=1
while IFS=$'\t' read -r _ tid hj hs _ hst hm _; do
  [ -n "$tid" ] || continue
  grep -qF -- "	$tid	" "$HISTORY" 2>/dev/null && continue
  rs="$(printf '%s' "$RUBRIC_SHAS" | awk -v j="$hj" '$1==j && !d {print $2; d=1}')"
  { printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$(date +%F)" "$tid" "$SESSION_ID" "$hj" "$rs" "$hst" "$hm" "$hs" >>"$HISTORY"; } 2>/dev/null || history_ok=0
done <<<"$(awk -F'\t' '$1 == "V" && $11 == "1" && !seen[$2]++' <<<"$ROWS")"

if [ -z "$PROBLEMS" ]; then
  # Hash after the history append. A missing or edited history needs the
  # normal recording pass again. Cache failures never decide a verdict.
  if [ "$history_ok" = 1 ] && [ "$RUNNING" = 0 ] && key="$(panel_digest "$LOWEST")"; then
    tmp="$PANEL_CACHE.tmp.$$"
    { printf '%s %s\n' "$key" "$LOWEST" >"$tmp" && mv -f "$tmp" "$PANEL_CACHE"; } 2>/dev/null ||
      rm -f "$tmp" 2>/dev/null || true
  fi
  allow_consensus "$LOWEST"
fi

blocks="$(count "$COUNTER")"; b2="$(count "$FALLBACK")"; [ "$b2" -gt "$blocks" ] && blocks="$b2"
# Compare evidence, not the number of Stop events or chat replies.
# Keep the numeric prefix for the host-end check and the overall cap.
state="$({
  printf '%s\n' "$TOKEN" "$PLAIN" "$ROUNDS" "$RUNNING" "$G_ENDED" "$PROWS" "$VROWS"
  while IFS= read -r id; do
    # Bash 3.2 can close the command substitution at a case pattern.
    [[ -n "$id" && "$id" != *[!a-z0-9_-]* ]] || continue
    if [ -f "$JUDGE_DIR/$id.md" ]; then cksum <"$JUDGE_DIR/$id.md"; fi
  done <<<"$JUDGES"
  if [ -f "$CONTRACT" ]; then cksum <"$CONTRACT"; fi
  if [ -f "$RETRO" ]; then cksum <"$RETRO"; fi
} | cksum)"
repeat=0
if [ "$blocks" -gt 0 ] && grep -Fxq "$blocks $state" "$COUNTER" "$FALLBACK" 2>/dev/null; then
  repeat=1
fi
WROTE=0
{ echo "$((blocks + 1)) $state" >"$COUNTER"; } 2>/dev/null && WROTE=1
[ "$WROTE" = 1 ] || { { echo "$((blocks + 1)) $state" >"$FALLBACK"; } 2>/dev/null && WROTE=1; }
if [ "$repeat" = 1 ] || [ "$blocks" -ge "$MAX_BLOCKS" ] || [ "$WROTE" = 0 ]; then
  # Bounded: a counter that cannot be written ends the loop now, as a give-up.
  [ "$WROTE" = 0 ] && PLAIN="the block counter cannot be written ($COUNTER); $PLAIN"
  # No brackets in the reason: a cut inside one would leave text the claim
  # check reads as "met", and the downgraded line would block forever.
  reason="$(printf '%s' "$PLAIN" | tr -d '\n()' | cut -c1-300)"
  src="$RETRO"; [ -f "$src" ] || src=/dev/null
  # Rewrite in place from memory (no temp file), so a read-only state folder
  # or a missing $TMPDIR still gets the downgrade.
  new="$(awk -v r="$reason" "$CLAIM_AWK"' BEGIN { line = "Goal result: partly met (judge consensus not reached: " r ")" }
    claim($0) { print line; s = 1; next } result($0) { s = 1 } { print } END { if (!s) print line }' "$src")" &&
    { printf '%s\n' "$new" >"$RETRO"; } 2>/dev/null || true
  # Never allow while the retro still claims met: that would end as met.
  if [ -f "$RETRO" ] && awk "$CLAIM_AWK"' claim($0) { c = 1 } END { exit !c }' "$RETRO"; then
    verdict_block "$HOOK_ID" "Goal cannot end as met: the judge consensus was not reached after $blocks block(s), and the hook cannot downgrade the retro ($RETRO is not writable). Make it writable, or write Goal result: partly met (<why>) in it yourself. Problems: $PLAIN"
  fi
  rm -f "$COUNTER" "$WAITS" "$FALLBACK" 2>/dev/null || true
  verdict_allow "$HOOK_ID" "gave up after $blocks block(s); the goal is NOT met; retro downgraded to partly met: $PLAIN"
fi

NEXT="${PROBLEMS%%"$SEP"*}"
FIXES="fix every blocker the overseer listed in one batch, each with a test that fails first; file the follow-ups as tasks outside the judged paths before judging"
ITERATION_NOTE=""
# Only low scores left: the next step is the iteration rule, not the score.
ONLY_LOW=0
if ! grep -qvE ' scored [0-9.]+/10' <<<"$(printf '%s' "$PROBLEMS" | tr "$SEP" '\n' | sed '/^$/d')"; then
  ONLY_LOW=1
  NLOW="$(printf '%s' "$PROBLEMS" | tr "$SEP" '\n' | grep -cE ' scored [0-9.]+/10' || true)"
  # With no blocker listed, the low judges' Path to 8 items are the fix.
  if [ "$NLOW" = 1 ] && [ "${NR_FOCUSED:-0}" -lt "$FOCUSED" ]; then
    # One judge under the bar: a focused re-judge, not a full round (step 5).
    LOWID="${NEXT%% scored *}"; LOWID="${LOWID# }"
    NEXT="fix every blocker the overseer listed in one batch, plus $LOWID's open Path to $MIN items (with no blocker listed, those items are the whole fix), each with a test that fails first; file the follow-ups as tasks outside the judged paths before judging; then re-judge only $LOWID (focused re-judge; $NEXT)"
  else
    NEXT="fix every blocker the overseer listed in one batch, plus each low judge's open Path to $MIN items (with no blocker listed, those items are the whole fix), each with a test that fails first; file the follow-ups as tasks outside the judged paths before judging; then judge every judge again ($NEXT)"
  fi
fi
# A focused re-judge that failed: lead with that judge, not the judges that
# have not run on this state yet (judging them now spends a round on a failing state).
LOWLINE="$(printf '%s' "$PROBLEMS" | tr "$SEP" '\n' | grep -E ' scored [0-9.]+/10' | head -1 || true)"
if [ -n "$LOWLINE" ] && [ "${NEXT#no verdict for the current state}" != "$NEXT" ]; then
  LOWID="${LOWLINE%% scored *}"; LOWID="${LOWID# }"
  NEXT="focused re-judge: $LOWLINE; fix its blockers and its Path to $MIN items in one batch, each with a test that fails first, change the work, and re-judge only $LOWID; run the other judges and the overseer only after it reaches the bar"
elif [ -n "$LOWLINE" ] && [ "$ONLY_LOW" = 0 ] && [ "$NR_ROUNDS" -lt "$ROUNDS" ]; then
  ITERATION_NOTE="Before judging again: $FIXES."
fi
# Verdicts missing and none under the bar: name who to launch, not problem 1.
if [ -z "$LOWLINE" ] && [ -n "$MISSING" ] && [ "${NEXT#no verdict for the current state}" != "$NEXT" ]; then
  JUDGED=""
  while IFS= read -r id; do
    case " $MISSING " in *" $id "*) ;; *) [ -z "$id" ] || JUDGED="$JUDGED $id" ;; esac
  done <<<"$JUDGES"
  if [ -z "$JUDGED" ]; then
    NEXT="run the full round on state $TOKEN: launch each contract judge (${MISSING# }) once, as How to judge says, then the overseer"
  else
    NEXT="finish the round on state $TOKEN: launch only ${MISSING# } (${JUDGED# } already judged it; a second launch is a re-roll), then the overseer"
  fi
fi
# Launches count toward the cap before verdicts and rulings arrive. At the
# cap, finish that round first. An extra round already exceeds the limit.
if [ "$NR_ROUNDS" -gt "$ROUNDS" ] || { [ "$NR_ROUNDS" -eq "$ROUNDS" ] && [ "$ONLY_LOW" = 1 ]; }; then
  NEXT="no judging rounds left (cap $ROUNDS): file one task per unmet judge finding (each overseer blocker and open Path to $MIN item) in the repo's task backend, after a duplicate search, each with Hypothesis, Measurement, Success, Pivot and Anchor, then write Goal result: partly met (N tasks filed: <ids>) in the retro and continue"
fi
if [ "$MODELS" -gt 1 ] && [ "$(awk '{for (i=1;i<=NF;i++) if (!seen[$i]++) n++} END {print n+0}' <<<"$ALLOWED")" -eq 1 ]; then
  NEXT="RUN_GOAL_JUDGE_ALLOWED_FAMILIES permits only one family ($ALLOWED), but RUN_GOAL_JUDGE_MODELS=$MODELS requires more. Allow more families or set RUN_GOAL_JUDGE_MODELS=1 before launching judges."
fi
LIST="$(printf '%s' "$PROBLEMS" | tr "$SEP" '\n' | sed -E 's/^ +//; /^$/d' | awk '{ printf "  %d. %s\n", NR, $0 }')"
RATE=""
[ -f "$HISTORY" ] && RATE="$(awk -F'\t' -v m="$MIN" '{ n[$4]++; if ($8 + 0 >= m + 0) p[$4]++ }
  END { for (j in n) printf "%s %d/%d, ", j, p[j], n[j] }' "$HISTORY" 2>/dev/null | sed 's/, $//')"
if [ -f "$RETRO" ] && awk "$CLAIM_AWK"' claim($0) { c = 1 } END { exit !c }' "$RETRO"; then
  WHY="The retro claims the goal is met, but there is no judge consensus yet."
  awk "$CLAIM_AWK"' claim($0) && norm($0) ~ /^goal result[^a-z]*(partly|partially|not|unmet|failed|abandoned|cancelled|canceled|stopped|in progress|blocked|impossible|pending)/ { c = 1 } END { exit !c }' "$RETRO" &&
    WHY="The retro's Goal result line starts as not met, but text after it reads as a claim. Put the reason in brackets: Goal result: partly met (<why>)."
else
  WHY="No Goal result line says the goal is not met, so this Stop needs a judge consensus. Mid-goal (a question round, a wait), write Goal result: in progress (<why>) and stop again."
fi
BAR="Every effective score needs $MIN/10 or more"
[ "$SLACK" -gt 0 ] && [ "${NJ:-0}" -ge 3 ] &&
  BAR="$BAR, except that one judge may sit up to $SLACK point(s) under it while every other judge meets it"
CODEX_GUIDE="A Codex judge instead runs as one foreground Bash call: codex exec - 2>/dev/null <<'EOF', the prompt, then EOF."
if [ "$VENDORS" = 2 ]; then
  CODEX_GUIDE="For the personal ChatGPT judge, follow the public patch approval steps in the guide. Only after approval run bash '$LIB_REAL/goal-judge-hosted.sh' <<'EOF', the prompt, then EOF in the foreground."
fi
MSG="Goal cannot end as met yet (block $((blocks + 1)) of $MAX_BLOCKS).
Next step: $NEXT
Problems:
$LIST${SCOPE_NOTE:+
$SCOPE_NOTE}${ITERATION_NOTE:+
$ITERATION_NOTE}
Why: $WHY
How to judge: for each contract judge, print its prompt with \`$PROMPT_CMD\` and pass it unchanged as the prompt of one fresh-context Agent call (no subagent_type, or general-purpose), each on a cheap model ($ALLOWED), $MODELS families at least, never your own expensive one. $CODEX_GUIDE Then add a calibration line with session $SESSION_ID, the state, and the score to each judge's ## Calibration. When every judge has reported, print the overseer prompt with \`$OVERSEER_CMD\` and pass it unchanged to one more fresh Agent call, on a cheap model ($ALLOWED); it checks each judge and gives a Ruling per judge (at most 2 points from the judge's score). $BAR, within $ROUNDS rounds.
Honest exit: file each unmet finding as a task, then write Goal result: partly met (N tasks filed: <ids>) in $RETRO.${RATE:+
Pass rate so far (score >= $MIN): $RATE.}
Guide: run-goal references/goal-judges.md"
verdict_block "$HOOK_ID" "$MSG"
