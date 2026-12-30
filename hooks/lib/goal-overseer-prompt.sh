#!/bin/bash
# agentbrew/hooks/lib/goal-overseer-prompt.sh
#
# Prints the exact prompt for the overseer of one judging round. The overseer
# is one more fresh-context Agent call, run after the judges on the same
# state. It checks each judge's report, corrects a score by at most 2 points
# with a reason, splits defects into blockers and follow-ups, and keeps the
# work moving. goal-judges-before-stop rebuilds this prompt from the
# transcript and counts the overseer only when the prompt matches byte for
# byte (outer whitespace aside), so the runner cannot trim or edit a judge's
# report before the overseer reads it.
#
# Usage:
#   bash goal-overseer-prompt.sh <contract path> <transcript path>
#   bash goal-overseer-prompt.sh <contract path> -   (J rows on stdin; the hook)
# A J row is: J <tab> <tool_use_id> <tab> <judge id> <tab> <state> <tab> <report, base64>
# goal-judge-verdicts.jq keeps one report per judge call. The latest call
# with a report for the current state supplies each judge's text.
# Judges are listed in the order of the contract's Judges: line. Each awk here
# reads all of its input: an awk that exits on the first match made the whole
# script exit 141 (SIGPIPE) with no output on a large transcript.
#
# Exit 2 with a message on stderr when goal-state.sh fails or a judge on the
# Judges: line has no report on the current state.

set -uo pipefail

if [ -z "${1:-}" ]; then
  echo "goal-overseer-prompt: usage: <contract path> <transcript path or ->" >&2
  exit 2
fi

LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
CONTRACT="${1:-}"
SRC="${2:-}"
JUDGE_DIR="${RUN_GOAL_JUDGE_DIR:-$HOME/.config/agentbrew/goal-judges}"
# The bar, as goal-judges-before-stop reads it: the promise heading follows it.
MIN="${RUN_GOAL_JUDGE_MIN:-8}"
case "$MIN" in "" | *[!0-9.]*) MIN=8 ;; esac
. "$LIB/stdin-json.sh"

TOKEN="${GOAL_STATE_TOKEN:-}"
[ -n "$TOKEN" ] || TOKEN="$(bash "$LIB/goal-state.sh" "$CONTRACT" "$JUDGE_DIR")" || exit 2
CONTRACT_SHA="${GOAL_CONTRACT_SHA:-}"
[ -n "$CONTRACT_SHA" ] || CONTRACT_SHA="$(bash "$LIB/goal-state.sh" --file-sha "$CONTRACT")" || exit 2
# One awk pass reads the Judges: and Judged paths: lines (issue #1410: a
# process per step made every Stop slow): the judge ids in lower case, a
# \036 line, then each judged path with ~ expanded as "- <path>".
LISTS="$(awk -v home="$HOME" '
  function items(v, paths,  n, a, i, x, out) { n = split(v, a, ","); out = ""
    for (i = 1; i <= n; i++) { x = a[i]; sub(/^[[:space:]`]+/, "", x); sub(/[[:space:]`]+$/, "", x)
      if (x == "") continue
      if (!paths) x = tolower(x)
      else { if (substr(x, 1, 1) == "~") x = home substr(x, 2); x = "- " x }
      out = out x "\n" }
    return out }
  !jd && match($0, /^[-*_ ]*Judges:[*_ ]*/) { j = items(substr($0, RLENGTH + 1), 0); jd = 1 }
  !pd && match($0, /^[-*_ ]*Judged paths:[*_ ]*/) { p = items(substr($0, RLENGTH + 1), 1); pd = 1 }
  END { printf "%s\036\n%s", j, p }' "$CONTRACT")"
JUDGES="${LISTS%%$'\036'*}"
JUDGES="${JUDGES%$'\n'}"
OWNER_FILE="${CONTRACT%.contract.md}.owner.md"
OWNER_TEXT="(no owner file; judge against the contract only)"
[ "$OWNER_FILE" != "$CONTRACT" ] && [ -f "$OWNER_FILE" ] && OWNER_TEXT="$(<"$OWNER_FILE")"
PATHS="${LISTS#*$'\036'}"
PATHS="${PATHS#$'\n'}"
# Use the judged paths the judge prompt froze (goal-judge-prompt.sh) plus any
# the contract added since, so a contract edited mid-goal cannot narrow what
# the overseer checks, and new evidence still reaches it.
PATHS_FILE="${CONTRACT%.contract.md}.paths"
if [ "$PATHS_FILE" != "$CONTRACT" ] && [ -s "$PATHS_FILE" ] && [ ! "$OWNER_FILE" -nt "$PATHS_FILE" ]; then
  PATHS="$(printf '%s\n%s\n' "$(<"$PATHS_FILE")" "$PATHS" | awk 'NF && !seen[$0]++')"
fi
# The same proven renames as the judges saw (issue #3222).
if [[ "$(<"$CONTRACT")" == *"Judged path moved:"* ]]; then
  PATHS="$(bash "$LIB/goal-state.sh" --moved "$CONTRACT" <<<"$PATHS")" || exit 2
  PATHS="$(sed 's/^/- /' <<<"$PATHS")"
fi

if [ "$SRC" = "-" ]; then
  JROWS="$(cat)"
elif [ -n "$SRC" ] && [ -f "$SRC" ]; then
  JROWS="$(hook_jq -L "$LIB" -R -r -n --argjson canon '{}' --arg lib "$LIB" --arg contract "$CONTRACT" --arg mode all \
    -f "$LIB/goal-judge-verdicts.jq" <"$SRC" 2>/dev/null | awk -F'\t' '$1=="J"')"
else
  echo "goal-overseer-prompt: pass a transcript path, or - with J rows on stdin" >&2; exit 2
fi

REPORTS=""
while IFS= read -r id; do
  [ -n "$id" ] || continue
  b64="$(printf '%s\n' "$JROWS" | awk -F'\t' -v j="$id" -v t="$TOKEN" '$1=="J" && $3==j && $4==t {v = $5} END {print v}')"
  [ -n "$b64" ] || { echo "goal-overseer-prompt: no report from $id on state $TOKEN; run every judge first" >&2; exit 2; }
  text="$(printf '%s' "$b64" | hook_jq -Rr '@base64d' 2>/dev/null)"
  REPORTS="$REPORTS
=== Judge $id ===
$text
"
done <<<"$JUDGES"
# Each judge's promise from its latest earlier report: the last "Path to
# <MIN>:" line and what follows it, bold items included, up to the verdict
# block (goal-judge-path.awk), so the overseer can hold the judge to it.
PROMISES=""
while IFS= read -r id; do
  [ -n "$id" ] || continue
  b64="$(printf '%s\n' "$JROWS" | awk -F'\t' -v j="$id" -v t="$TOKEN" '$1=="J" && $3==j && $4!=t {v = $5} END {print v}')"
  [ -n "$b64" ] || continue
  path="$(printf '%s' "$b64" | hook_jq -Rr '@base64d' 2>/dev/null | awk -v min="$MIN" -f "$LIB/goal-judge-path.awk")"
  [ -n "$path" ] && PROMISES="$PROMISES
=== Judge $id, earlier round ===
$path
"
done <<<"$JUDGES"
[ -n "$PROMISES" ] || PROMISES="
(none: no judge gave a Path to $MIN in an earlier round)
"
RULINGS="$(while IFS= read -r id; do [ -n "$id" ] && printf 'Ruling %s: <corrected score, 0 to 10>/10 - <one-line reason>\n' "$id"; done <<<"$JUDGES")"

cat <<EOF
GOAL-OVERSEER-PROMPT v1
Contract-SHA: $CONTRACT_SHA
State: $TOKEN

You are the overseer of one judging round. You did not judge the work. Your job is to keep the judging fair and the work moving at a reasonable pace.

Read the judge reports below, the owner request, the goal contract, and the raw files in the judged paths.

For each judge:
- Check each deduction. It stands only if the judge reproduced the defect, it is in scope of the owner request and the contract's Done when, and it is not about a step that can only happen after judging (merge, install, release).
- Check for misses: a defect you reproduce that the judge missed, and that its rubric covers.
- Correct the score by at most 2 points, up or down, with one reason. Lower it for a reproduced miss; raise it only for a deduction that fails the checks above, with a reason of 20 or more characters that names that deduction; keep it when the judge was right.

Pace:
- Split every defect into blockers (break a done-when criterion or the owner request) and follow-ups (any other improvement: file as tasks). A rule the owner set is never a blocker: that includes the pass rule, where one of three or more judges may sit one point under the bar. Give each blocker a severity: high when it lets a false result pass, loses a verdict, traps the agent with no exit, or leaves a done-when criterion unmet; low otherwise. Only a high-severity blocker caps a score; a deduction for a low blocker or a follow-up fails the scope check, so raise that score, and list those as tasks to file.
- List the high-severity blockers as a numbered list. The runner fixes all of them, each with a test, before the next round, so name each one precisely enough to test. Give their count on the Blockers: line of your verdict: any count above 0 stops the round from passing, whatever the scores.
- Name the smallest set of fixes that would get every judge to the bar, and flag any demand that is out of scope or would take more than one more round.
- Hold each judge to its earlier Path to $MIN (below). A deduction that is not in that promise stands only for a regression or for code that changed since; otherwise raise it. When the promised fixes are done and their checks pass, the judge's corrected score is at least $MIN unless you reproduce a regression.
- Check each judge's new Path to $MIN: every item must be specific and have a check. Write one merged Path to $MIN for the runner, so the next round is not a guess.

Rules:
- Run commands and reproduce what you rely on. Do not trust summaries or claims in the work, the contract, or the reports.
- Do not read the judge folder. Do not edit the judged paths. Scratch files go under \$TMPDIR; remove them.
- Budget: finish within 5 minutes and about 10 tool calls. Run every command as \`timeout 120 <command>\`; never start background jobs, monitors, or sleeps, and never wait for one. Rule from the reports and quick spot checks; do not re-run long suites.
- For suites over 2 minutes, use judge-evidence.md in the judged paths only when commit=<sha> matches git rev-parse HEAD. Check the command, exit code and last lines. If the file or commit is missing or the commit differs, run the smallest relevant check again. Mark anything it cannot establish unverified.
- On a Mac without timeout, use gtimeout 120 <command> or perl -e 'alarm 120; exec @ARGV or die' -- <command>.

Judged paths:
$PATHS

Owner request (verbatim from the /goal command):

$OWNER_TEXT

Goal contract (written by the runner; the After judging section and score targets are left out):

$(bash "$LIB/goal-judge-prompt.sh" --contract-text "$CONTRACT")

Earlier promises (each judge's latest "Path to $MIN:" from an earlier round, verbatim):
$PROMISES
Judge reports (verbatim, from the transcript):
$REPORTS
End your answer with this block, once, filled in, and nothing after it:

GOAL-OVERSEER-VERDICT
State: $TOKEN
Blockers: <number of high-severity blockers you listed; 0 when none>
$RULINGS
EOF
