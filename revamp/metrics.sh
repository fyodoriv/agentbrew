#!/usr/bin/env bash
# shellcheck disable=SC2016
# SC2016: jq programs and gh search strings are single-quoted on purpose.
# Turn a revamp acceptance run into PostHog events, so each end-state story
# (STORIES.md) has a number over time. METRICS.md says which theory each number tests.
#
#   metrics.sh [--dry-run] [--results FILE] [--out FILE]
#       Reads the run.sh result (default: last-run.tsv and its .receipt), collects
#       the gauges below, writes one JSON event per line to --out (default: a temp
#       file), and sends them to PostHog unless --dry-run or consent says no.
#       A dry run reuses each GitHub read of a run that made it under 10 minutes
#       ago (REVAMP_GH_CACHE_TTL seconds; 0 turns it off). A send always reads
#       GitHub again. A merged-PR read that GitHub's per-minute limit refuses
#       waits 60, 120, then 240 seconds and tries again (#2036).
#   metrics.sh due [--days N]
#       Prints when metrics were last sent and exits 1 when that is N days ago or
#       more (default 7), or never. Agents use it to suggest a new run.
#   metrics.sh prepare-runner-minutes REQUESTS
#       Manually prepare up to REQUESTS (1 to 200) job-page API reads.
#       This updates only the runner store and sends no metrics.
#   metrics.sh can-send
#       Exits 1 and prints why when a send is refused here (see "Sending needs").
#
# Events: one `revamp.story` per story (story, status) and one `revamp.gauge` per
# gauge (story, name, value, unit, direction, target, and success_met / pivot_met
# computed from the unrounded reading). A gauge whose evidence
# cannot be read is sent with readable=false and no value; it is never sent as 0.
# Privacy: every property is a number, a boolean, or a short token of
# [A-Za-z0-9_.:-]. Any other value drops the whole event and the run exits 5.
# Reasons from run.sh are never sent: they can hold paths and names.
#
# Sending needs all of: agentbrew telemetry consent "yes" (telemetry.json), no
# DO_NOT_TRACK=1 or AGENTBREW_TELEMETRY=0, no org sink policy file (corporate
# machines route telemetry elsewhere and never reach PostHog), and a phc_ key.
#
# Exit codes: 0 ok (sent, or not sent because consent says no: it says why),
# 2 no results file, 3 send failed, 5 a privacy check dropped an event.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
# The upkeep report (S03, S04, S21) ships in bin/. Appended, so a copy earlier
# on PATH (an install or a test stub) still wins.
export PATH="$PATH:$here/bin"
# shellcheck source=tests/helpers.bash
. "$here/tests/helpers.bash"

LOGDIR="${REVAMP_TELEMETRY_DIR:-$HOME_DIR/.local/share/agentbrew/logs}"
STATE_FILE="${AGENTBREW_TELEMETRY_STATE:-$LOGDIR/telemetry.json}"
SINK_FILE="${AGENTBREW_TELEMETRY_SINK_FILE:-$HOME_DIR/.config/agentbrew/telemetry-sink.json}"
KEY_FILE="${REVAMP_KEY_FILE:-$AGENTBREW/src/core/telemetry-default-key.txt}"
URL="${REVAMP_POSTHOG_URL:-https://eu.i.posthog.com/batch/}"
LAST_SYNC="${REVAMP_LAST_SYNC:-$HOME_DIR/.local/state/revamp/metrics-last-sync}"
LAST_SENT="${REVAMP_LAST_SENT:-$(dirname "$LAST_SYNC")/metrics-last-sent.jsonl}"
NOW_EPOCH="${REVAMP_NOW_EPOCH:-$(date +%s)}"
GH_TIMEOUT="${REVAMP_GH_TIMEOUT:-60}"
# GitHub reads kept between runs (file scope: one owner-only file per gh command
# line, replaced by each run that makes the read, deleted after a day). They hold PR
# and issue text, so they stay on this Mac.
GH_STORE="${REVAMP_GH_CACHE_DIR:-$HOME_DIR/.cache/revamp/gh}"
GH_TTL="${REVAMP_GH_CACHE_TTL:-600}"
# A TTL that is not a whole number of seconds keeps and reuses nothing.
[[ "$GH_TTL" =~ ^[0-9]+$ ]] || GH_TTL=0

# date from epoch: BSD date takes -r, GNU date takes -d @.
fmt_epoch() { date -u -r "$1" "$2" 2>/dev/null || date -u -d "@$1" "$2"; }
# A calendar day like 2026-02-30 or 2026-99-99 is malformed, not "not overdue".
valid_day() { is_day "$1"; }
days_ago() { fmt_epoch "$((NOW_EPOCH - $1 * 86400))" +%Y-%m-%d; }
count_lines() { awk 'NF' | wc -l | tr -d ' '; }
# GNU timeout is not on a stock Mac; without it the command runs unbounded.
to() {
  if command -v timeout >/dev/null 2>&1; then
    # Keep runner requests in the group that the command stops on cancellation.
    if [ "${runner_group:-0}" = 1 ]; then timeout --foreground "$GH_TIMEOUT" "$@"
    else timeout "$GH_TIMEOUT" "$@"; fi
  else
    "$@"
  fi
}
gh_store_write() { # file key; the output on stdin. A failed write only costs the next run its speed.
  local tmp
  (umask 077; mkdir -p "$GH_STORE") 2>/dev/null && tmp="$(mktemp "$GH_STORE/.new.XXXXXX" 2>/dev/null)" || return 0
  # Write beside the file, then rename: a run that stops half way leaves no cut-off read.
  if jq -Rsc --arg key "$2" --argjson now "$NOW_EPOCH" '{key: $key, fetched: $now, out: rtrimstr("\n")}' >"$tmp" 2>/dev/null; then
    mv -f "$tmp" "$1" 2>/dev/null || rm -f "$tmp"
  else
    rm -f "$tmp"
  fi
}
# One GitHub read. The whole gh command line is the key (repo, dates, limit and
# fields are all in it), so a kept read answers only the same question. Only a dry
# run reuses one (GH_REUSE, set in main), and only at an age from 0 up to the TTL: a
# read stamped in the future, or a file of another shape, is made again. A failed
# read is never kept. Callers still check each page for a cut-off list.
ghq() {
  local out key f="" IFS=$'\037'
  key="$*"
  if [ "$GH_TTL" -gt 0 ]; then
    f="$(printf '%s' "$key" | shasum -a 256 2>/dev/null | cut -d' ' -f1)"
    f="${f:+$GH_STORE/$f.json}"
  fi
  if [ -n "$f" ] && [ "${GH_REUSE:-0}" = 1 ] && [ -r "$f" ] \
    && out="$(jq -r -j -e --arg key "$key" --argjson now "$NOW_EPOCH" --argjson ttl "$GH_TTL" \
      'select(type == "object" and .key == $key and (.fetched | type) == "number" and (.out | type) == "string"
        and ($now - .fetched) >= 0 and ($now - .fetched) < $ttl) | .out' "$f" 2>/dev/null)"; then
    [ -z "${RUN_TMP:-}" ] || echo >>"$RUN_TMP/reused"
    printf '%s\n' "$out"
    return 0
  fi
  out="$(to gh "$@" 2>"${GH_ERR:-/dev/null}")" || return
  [ -z "$f" ] || gh_store_write "$f" "$key" <<<"$out"
  printf '%s\n' "$out"
}
# GitHub's per-minute (secondary) limit can refuse a read while the hourly budget
# still has thousands of points (#2036: about 6 minutes on 2026-12-13). ghq_patient
# is ghq that waits out such a refusal: one more try after each wait. Stop if the
# primary budget for the requested API is empty. Exit 2: GitHub's
# limit still refuses the read; exit 1: any other failure.
GH_RETRY_WAITS=(60 120 240)
ghq_patient() {
  local resource="$1" out i=0 err="${RUN_TMP:+$RUN_TMP/gh.err}"
  shift
  [ -n "$err" ] || { ghq "$@"; return; }
  while :; do
    out="$(GH_ERR="$err" ghq "$@")" && { printf '%s\n' "$out"; return 0; }
    grep -qi 'rate limit' "$err" 2>/dev/null || return 1
    [ "$i" -lt "${#GH_RETRY_WAITS[@]}" ] || return 2
    [ "$(to gh api rate_limit --jq ".resources.$resource.remaining" 2>/dev/null)" != 0 ] || return 2
    sleep "${GH_RETRY_WAITS[$i]}"
    i=$((i + 1))
  done
}

# ---- gauges -------------------------------------------------------------
# Each g_<name> prints one number and returns 0, or returns non-zero when the
# evidence cannot be read: a failed git or gh read, a missing repo or file, or a
# page of results that may be cut off. Then it is sent as unreadable, never as 0.
# A gauge that tests the same thing as a story calls the story's own helper.
# name|story|unit|direction|target|pivot  (direction: up = higher is better; story "all" = the whole suite)
# pivot: the stop line documented in METRICS.md. Every gauge has one; a test checks
# that both numbers match the gauge's METRICS.md row.
# Pass/pivot decisions are computed from the unrounded reading, never the display
# value, and sent as success_met / pivot_met.
GAUGES='stories_green|all|stories|up|29|1
undo_tags_on_origin|S01|repos|up|4|4
eval_only_commits_28d|S02|commits|down|1|3
goals_zero_skill_edits_28d|S02|goals|up|1|1
upkeep_weeks_reported|S03|weeks|up|12|1
upkeep_baseline_weeks|S03|weeks|up|8|8
net_upkeep_pct_of_baseline|S04|pct|down|25|60
prs_merged_14d|S05|prs|up|1|1
prs_14d_closing_issue_pct|S05|pct|up|100|90
prs_14d_reviewed_pct|S05|pct|up|100|90
tasks_md_files_in_tooling|S06|files|down|0|0
open_task_issues|S06|issues|down|363|404
task_issues_missing_fields|S06|issues|down|0|10
apps_with_npm_tasks_md|S07|apps|down|0|1
apps_on_issues|S07|apps|up|4|4
agentbrew_hook_brew_installed|S08|bool|up|1|1
npm_packages_deprecated|S09|packages|up|5|5
claude_hook_commands|S10|commands|down|69|75
claude_hook_commands_native|S10|commands|up|hook_total|35
skills_missing_outside_claude|S11|skills|down|0|10
sync_delegates_left|S12|files|down|0|3
launchagents_installed|S13|plists|down|41|46
ollama_launchagents_ours|S14|plists|down|0|1
careerbrew_py_files|S15|files|down|0|540
job_search_parity_pass|S16|features|up|25|25
upstream_contributions_merged|S17|prs|up|2|2
core_rows_old_path_left|S18|rows|down|0|13
plan_files_in_repos|S19|files|down|0|518
plan_issues|S19|issues|up|2|2
daily_report_age_h|S20|hours|down|16|24
daily_report_late_7d|S20|times|down|0|1
owner_minutes_week_4w|S21|minutes|down|230|270
agent_envs_passing|S22|agents|up|6|6
restore_rehearsal_age_days|S23|days|down|30|30
career_ops_pin_ok|S24|bool|up|1|1
worker_hosts_active|S25|hosts|up|3|2
dashboard_gauges|S26|lines|up|5|3
refused_calls_pct|S26|pct|down|1|2
queue_wait_p95_s|S26|seconds|down|300|600
overload_samples_pct|S26|pct|down|15|30
board_uses|S26|uses|up|10|3
usage_gaps_open|S27|gaps|down|0|9
skill_gain_points|S28|points|up|10|5
prs_merged_7d|health|prs|up|135|111
pr_lead_time_median_h|health|hours|down|24|48
main_ci_success_pct|health|pct|up|95|90
change_fail_rate_7d_pct|health|pct|down|5|10
main_breaks_7d|health|breaks|down|6|12
commits_7d_human|health|commits|down|133|223
open_prs_older_7d|health|prs|down|0|16
ci_runner_min_per_merge_7d|health|minutes|down|739|923
agent_hours_per_merge_7d|health|hours|down|baseline
owner_decisions_open|health|decisions|down|3|6
owner_decisions_overdue|health|decisions|down|0|0
hook_false_blocks_7d|health|blocks|down|0|0'

g_stories_green() { [ -r "$RESULTS" ] && awk -F'\t' 'NR > 1 && $2 == "green"' "$RESULTS" | count_lines; }
# S26 to S28 use the story helpers.
g_dashboard_gauges() { dashboard_gauge_lines; }
# One gap row's reading, by the same command and least volume as usage-gaps.sh, so
# the gauge and the gap agree. A failed command or too little data is unreadable.
gap_value() { # gap id
  local table="${REVAMP_GAPS_TABLE:-$here/data/usage-gaps.tsv}" min cmd out
  IFS=$'\t' read -r min cmd < <(awk -F'\t' -v id="$1" '$1 == id { print $4 "\t" $6 }' "$table" 2>/dev/null)
  [ -n "$cmd" ] || return 1
  out="$(cd "$here/.." && HOME="$HOME_DIR" to bash -c "set -o pipefail; $cmd" 2>/dev/null </dev/null)" || return 1
  [[ "$out" =~ ^\ *([0-9]+(\.[0-9]+)?)\ +([0-9]+)\ *$ ]] && [ "${BASH_REMATCH[3]}" -ge "$min" ] || return 1
  echo "${BASH_REMATCH[1]}"
}
g_refused_calls_pct() { gap_value G15; }
# A dashboard or board that does not answer leaves its gauge unreadable.
g_queue_wait_p95_s() { to dotfiles-mac-dashboard check >/dev/null 2>&1 && gap_value G01; }
g_overload_samples_pct() { to dotfiles-mac-dashboard check >/dev/null 2>&1 && gap_value G06; }
# `agent-board status` exits 0 when the board is off, so read the word.
board_on() { to agent-board status --json 2>/dev/null | jq -e '.status == "on"' >/dev/null 2>&1; }
g_board_uses() { board_on && gap_value G24; }
# usage-gaps.sh counts an unreadable gap as open, so a viewer or board that is
# down or stale would raise the count: the gauge is unreadable then.
viewer_fresh() { # the newest session in the viewer's archive is at most a day old, as the gap rows require
  [ "$(to sqlite3 -readonly -cmd '.timeout 20000' "file:$HOME_DIR/.agentsview/sessions.db?mode=ro" \
    "select julianday('now')-julianday(max(started_at))<=1 from sessions" 2>/dev/null)" = 1 ]
}
g_usage_gaps_open() {
  local out
  to dotfiles-mac-dashboard check >/dev/null 2>&1 || return 1 # the Mac dashboard and agentsview
  # A removed board (the S26 rule: a board-removed row) is not a board that is down.
  grep -q 'board-removed' "$DECISIONS" 2>/dev/null || board_on || return 1
  viewer_fresh || return 1
  out="$(bash "$GAPS_SCRIPT" 2>/dev/null)" || return 1
  awk '$1 == "open_gaps" { print $2; found = 1 } END { exit !found }' <<<"$out"
}
g_skill_gain_points() { skill_gain_points; }
g_undo_tags_on_origin() {
  local r n=0 ok=0
  for r in "${TOOL_REPOS[@]}"; do
    [ -d "$r/.git" ] || [ -f "$r/.git" ] || continue
    ok=1
    to git -C "$r" ls-remote --exit-code --tags origin refs/tags/pre-revamp-2026-12 >/dev/null 2>&1 && n=$((n + 1))
  done
  [ "$ok" = 1 ] && echo "$n"
}
# One decimal, rounded down, so a value just over a pivot line never reads as on it.
# Rounded gauges print two numbers: the display value and the full-precision value
# the pass/pivot decision fields are computed from.
dec1() { awk -v x="$1" 'BEGIN { printf "%.1f %s\n", int(x * 10) / 10, x }'; }
# gh page that may be cut off (as many items as asked for) -> fail.
# Two JSON arrays -> one. Read from stdin, not from an argument: a page list can pass
# the 1 MB argument limit (three repos of merged PRs with comments and checks do).
json_concat() { printf '%s\n%s\n' "$1" "$2" | jq -c -s '.[0] + .[1]'; }
not_full() { jq -e --argjson lim "$GH_LIMIT" 'type == "array" and length < $lim' >/dev/null <<<"$1"; }
g_eval_only_commits_28d() {
  need_repo "$AGENTBREW" 2>/dev/null || return 1
  eval_only_worst_week "$AGENTBREW" 2>/dev/null || return 1
}
g_goals_zero_skill_edits_28d() { clean_goals_28d; }
g_upkeep_weeks_reported() {
  local out
  out="$(upkeep_json 2>/dev/null)" || return 1
  [ -z "$(week_problems <<<"$out")" ] || return 1
  jq -e '[.weeks[] | select(.complete == true)] | length' <<<"$out"
}
g_upkeep_baseline_weeks() { upkeep_baseline_weeks; }
g_net_upkeep_pct_of_baseline() {
  # The same windows as story S04 (helpers upkeep_windows): an invalid report is unreadable.
  local nums base now
  nums="$(upkeep_windows 2>/dev/null)" || return 1
  IFS=$'\t' read -r _ _ _ _ base now _ <<<"$nums"
  awk -v b="$base" 'BEGIN { exit !(b > 0) }' || return 1
  dec1 "$(awk -v n="$now" -v b="$base" 'BEGIN { print n * 100 / b }')"
}
merged_prs_json() {
  local r out='[]' page cache="${RUN_TMP:+$RUN_TMP/merged-$1.json}"
  # Several gauges read the same list; one run reads it from GitHub once.
  if [ -n "$cache" ] && [ -s "$cache" ]; then cat "$cache"; return; fi
  # GitHub's limit refused this list after every wait: the later gauges of this run do not wait again.
  [ -z "$cache" ] || [ ! -e "$cache.refused" ] || return 1
  for r in "${GH_REPOS[@]}"; do
    page="$(ghq_patient graphql pr list -R "$r" --state merged --search "merged:>=$(days_ago "$1")" --limit "$GH_LIMIT" \
      --json "$MERGED_PR_FIELDS")" || { [ $? != 2 ] || [ -z "$cache" ] || : >"$cache.refused"; return 1; }
    not_full "$page" || return 1
    page="$(jq -c --arg repo "$r" 'map(. + {repo:$repo})' <<<"$page")" || return 1
    out="$(json_concat "$out" "$page")" || return 1
  done
  [ -z "$cache" ] || printf '%s' "$out" >"$cache"
  printf '%s' "$out"
}
merged_pr_count() {
  local repo since response count total=0 cache="${RUN_TMP:+$RUN_TMP/merged-$1.count}"
  local refused="${RUN_TMP:+$RUN_TMP/merge-search.refused}"
  if [ -n "$cache" ] && [ -s "$cache" ]; then cat "$cache"; return; fi
  # The Search budget covers both windows. Remember its refusal for this run.
  [ -z "$refused" ] || [ ! -e "$refused" ] || return 1
  since="$(days_ago "$1")" || return 1
  for repo in "${GH_REPOS[@]}"; do
    # Search caps the rows it returns. A complete response still has the full total.
    response="$(ghq_patient search api --method GET search/issues -f per_page=1 \
      -f "q=repo:$repo is:pr is:merged merged:>=$since" --jq '{incomplete_results,total_count}')" \
      || { [ $? != 2 ] || [ -z "$refused" ] || : >"$refused"; return 1; }
    count="$(jq -se '
      select(length == 1) | .[0]
      | select(.incomplete_results == false) | .total_count
      | select(type == "number" and . >= 0 and . <= 2147483647 and . == floor)
    ' <<<"$response")" || return 1
    total=$((total + count))
  done
  [ -z "$cache" ] || printf '%s\n' "$total" >"$cache"
  printf '%s\n' "$total"
}
g_prs_merged_14d() { merged_pr_count 14; }
g_prs_merged_7d() { merged_pr_count 7; }

merge_timestamp_range() { # repo; from and through as UTC midnight epochs; page size
  local repo="$1" from="$2" through="$3" size="$4"
  local start end query reply page count more got wanted cursor="" next total=-1 seen=0 middle left right
  local issued_cursors=$'\n'
  local refused="${RUN_TMP:+$RUN_TMP/merge-timestamps.refused}"
  start="$(fmt_epoch "$from" +%F)" && end="$(fmt_epoch "$through" +%F)" || return 1
  query='query($search: String!, $cursor: String) {
    search(query: $search, type: ISSUE, first: '"$size"', after: $cursor) {
      issueCount
      pageInfo { hasNextPage endCursor }
      nodes { ... on PullRequest { number createdAt mergedAt } }
    }
  }'
  while :; do
    local args=(api graphql -f "query=$query" -f "search=repo:$repo is:pr is:merged merged:$start..$end sort:created-asc")
    [ -z "$cursor" ] || args+=(-f "cursor=$cursor")
    reply="$(ghq_patient graphql "${args[@]}")" \
      || { [ $? != 2 ] || [ -z "$refused" ] || : >"$refused"; return 1; }
    page="$(jq -cse '
      def whole: type == "number" and . >= 0 and . <= 2147483647 and . == floor;
      def valid_cursor: type == "string" and length > 0
        and (explode | all(. >= 32 and (. < 127 or . > 159)));
      select(length == 1) | .[0] | select(type == "object" and ((has("errors") | not) or .errors == []))
      | .data.search | select((.issueCount | whole) and (.nodes | type == "array")
          and (.pageInfo.hasNextPage | type == "boolean")
          and (.pageInfo.endCursor == null or (.pageInfo.endCursor | valid_cursor)))
    ' <<<"$reply")" || return 1
    IFS=$'\t' read -r count more got < <(jq -r '[.issueCount, .pageInfo.hasNextPage, (.nodes | length)] | @tsv' <<<"$page") || return 1
    if [ "$seen" -eq 0 ]; then
      total="$count"
      # Search exposes at most 1,000 results. Even an apparent total of exactly
      # 1,000 can be capped. Split at midnight; no date belongs to both children.
      if [ "$total" -ge 1000 ]; then
        [ "$from" -lt "$through" ] || return 1
        middle=$(( ((from + through) / 2 / 86400) * 86400 ))
        left="$(merge_timestamp_range "$repo" "$from" "$middle" "$size")" || return 1
        right="$(merge_timestamp_range "$repo" "$((middle + 86400))" "$through" "$size")" || return 1
        printf '%s\n%s\n' "$left" "$right" | jq -cse --argjson total "$total" '
          add | select(if $total == 1000 then length >= $total else length == $total end)'
        return
      fi
    fi
    [ "$count" -eq "$total" ] || return 1

    wanted=$((total - seen))
    [ "$wanted" -le "$size" ] || wanted="$size"
    [ "$got" -eq "$wanted" ] || return 1
    seen=$((seen + got))
    if [ "$seen" -eq "$total" ]; then
      [ "$more" = false ] || return 1
    else
      [ "$more" = true ] || return 1
      next="$(jq -r '.pageInfo.endCursor // empty' <<<"$page")" || return 1
      # Validation above leaves newline as a safe separator within this range.
      [ -n "$next" ] && [[ "$issued_cursors" != *$'\n'"$next"$'\n'* ]] || return 1
      issued_cursors+="$next"$'\n'
    fi

    jq -ce --arg repo "$repo" --arg start "$start" --arg end "$end" '
      def utc: . as $stamp | (try (fromdateiso8601 | todateiso8601) catch null) == $stamp and type == "string";
      .nodes | select(all(.[];
        (.number | type == "number" and . > 0 and . <= 2147483647 and . == floor)
        and (.createdAt | utc) and (.mergedAt | utc) and .createdAt <= .mergedAt
        and (.mergedAt[:10] | . >= $start and . <= $end)))
      | map({$repo, number, createdAt, mergedAt})
    ' <<<"$page" || return 1
    [ "$more" = true ] || return 0
    cursor="$next"
  done
}

merged_pr_timestamps() {
  local repo pages through=$((NOW_EPOCH / 86400 * 86400)) size=100
  local refused="${RUN_TMP:+$RUN_TMP/merge-timestamps.refused}"
  # Both windows use the same GraphQL quota. Keep a refusal for this run.
  [ -z "$refused" ] || [ ! -e "$refused" ] || return 1
  [[ "$GH_LIMIT" =~ ^[1-9][0-9]{0,2}$ ]] && [ "$GH_LIMIT" -lt "$size" ] && size="$GH_LIMIT"
  pages="$(
    for repo in "${GH_REPOS[@]}"; do
      merge_timestamp_range "$repo" "$((through - $1 * 86400))" "$through" "$size" || exit 1
    done
  )" || return 1
  # Collect only after every range succeeds, and reject duplicates across pages.
  jq -cse 'add | select(type == "array" and length == (unique_by(.repo, .number) | length))' <<<"$pages"
}

# Both percentages come from one complete S05 judgment per repo and metrics run.
s05_percentages() {
  local active window since until repo rows all='[]'
  active="$(rollout_date judge_gate_active)" || return 1
  window="$(s05_window "$active")" || return 1
  IFS=$'\t' read -r since until <<<"$window"
  for repo in "${GH_REPOS[@]}"; do
    rows="$(s05_judge_merged "$repo" "$since" "$until")" || return 1
    all="$(json_concat "$all" "$rows")" || return 1
  done
  jq -er '[.[] | select(.bot or .notCounted | not)] as $prs
    | ($prs | length) as $n | select($n > 0)
    | [(["task", "review"][] as $part
        | ($prs | map(select(.[$part] == null)) | length) * 100 / $n)] | @tsv' <<<"$all"
}

s05_pct() { # task|review
  local cache="${RUN_TMP:+$RUN_TMP/s05-pct.tsv}" values task review
  # Gauge functions run in subshells. An empty file records a failed read so the
  # second gauge cannot retry the GitHub work or report a different verdict.
  [ -n "$cache" ] || return 1
  if [ ! -e "$cache" ]; then
    : >"$cache" || return 1
    values="$(s05_percentages)" || return 1
    printf '%s\n' "$values" >"$cache" || return 1
  fi
  IFS=$'\t' read -r task review <"$cache" || return 1
  case "$1" in
    task) dec1 "$task" ;;
    review) dec1 "$review" ;;
  esac
}
g_prs_14d_closing_issue_pct() { s05_pct task; }
g_prs_14d_reviewed_pct() { s05_pct review; }
g_pr_lead_time_median_h() {
  local prs v
  prs="$(merged_pr_timestamps 14)" || return 1
  v="$(jq -e 'if length == 0 then error("none") else
    [.[] | ((.mergedAt | fromdate) - (.createdAt | fromdate)) / 3600] | sort
    | if length % 2 == 1 then .[length / 2 | floor] else (.[length / 2 - 1] + .[length / 2]) / 2 end end' <<<"$prs")" || return 1
  dec1 "$v"
}
tree_files() { # repo [path] -> tracked file names at GIT_REF, or fails when git cannot read them
  local out
  out="$(git -C "$1" ls-tree -r --name-only "$GIT_REF" -- "${2:-.}" 2>/dev/null)" || return 1
  printf '%s\n' "$out"
}
g_tasks_md_files_in_tooling() {
  local r n=0 files
  for r in "${TOOL_REPOS[@]}"; do
    need_repo "$r" 2>/dev/null || return 1
    files="$(tree_files "$r")" || return 1
    grep -qx 'TASKS.md' <<<"$files" && n=$((n + 1))
  done
  echo "$n"
}
open_task_issues_json() {
  local r out='[]' page
  for r in "${GH_REPOS[@]}"; do
    page="$(ghq issue list -R "$r" --state open --label tasks.md --limit "$GH_LIMIT" --json number,body)" || return 1
    not_full "$page" || return 1
    # Annotate the repo, so issue numbers stay repo-qualified when pages merge.
    page="$(jq -c --arg r "$r" 'map(. + {repo: $r})' <<<"$page")" || return 1
    out="$(json_concat "$out" "$page")" || return 1
  done
  printf '%s' "$out"
}
g_open_task_issues() { open_task_issues_json | jq -e 'length'; }
# (open_task_issues_json fails on a page that may be cut off; see below.)
g_task_issues_missing_fields() {
  # The same field parser as story S06, so the gauge and the story agree.
  # The identity is "repo#number": the same number in two repos counts twice.
  local j
  j="$(open_task_issues_json)" || return 1
  jq -r "$FIELDS_JQ" <<<"$j" | cut -d' ' -f1 | sort -u | count_lines
}
# A pending app is still searchable. A broken migration invalidates both gauges.
app_migration_status() {
  task_file_migrated "$1" "$2" 2>/dev/null || return
  [ "$(app_backend "$2")" = github-issues ] || return 1
  verified_task_rows "$1" >/dev/null 2>&1 || return 2
}
g_apps_with_npm_tasks_md() {
  local a r rc n=0 seen=0
  for a in "${TASKS_APPS[@]}"; do
    [ -n "$RUN_TMP" ] || return 1
    r="$(task_app_snapshot "$a" "$RUN_TMP")" || return 1
    seen=1
    app_migration_status "$a" "$r" || [ "$?" = 1 ] || return 1
    rc=0
    app_uses_npm_tasks "$r" || rc=$?
    case "$rc" in
      0) n=$((n + 1)) ;;
      1) ;;
      *) return 1 ;;
    esac
  done
  [ "$seen" = 1 ] && echo "$n"
}
g_agentbrew_hook_brew_installed() {
  command -v brew >/dev/null 2>&1 || return 1
  brew list --formula fyodoriv/tap/agentbrew-hook >/dev/null 2>&1 && echo 1 || echo 0
}
g_npm_packages_deprecated() {
  local pair pkg n=0 d
  command -v npm >/dev/null 2>&1 || return 1
  for pair in "${NPM_TO_BREW[@]}"; do
    pkg="${pair%%=*}"
    d="$(to npm view "$pkg" deprecated 2>/dev/null)" || return 1
    [ -n "$d" ] && n=$((n + 1))
  done
  echo "$n"
}
g_claude_hook_commands() { local counts; counts="$(claude_hook_counts)" || return 1; cut -f1 <<<"$counts"; }
g_claude_hook_commands_native() { local counts; counts="$(claude_hook_counts)" || return 1; cut -f2 <<<"$counts"; }
# No eligible commands means no target, never a pass at zero.
t_hook_total() {
  local total
  total="$(g_claude_hook_commands)" && [ "$total" -gt 0 ] && echo "$total"
}
g_skills_missing_outside_claude() {
  [ -d "$HOME_DIR/.claude/skills" ] || return 1
  skills_missing_by_agent | cut -d: -f2- | sort -u | grep -c . || true
}
g_sync_delegates_left() {
  local files
  need_repo "$AGENTBREW" 2>/dev/null || return 1
  files="$(tree_files "$AGENTBREW" src/sync)" || return 1
  grep -cE -- '-delegate\.ts$' <<<"$files" || true
}
g_launchagents_installed() { [ -d "$HOME_DIR/Library/LaunchAgents" ] || return 1; find "$HOME_DIR/Library/LaunchAgents" -maxdepth 1 -name '*.plist' | count_lines; }
g_ollama_launchagents_ours() {
  [ -d "$HOME_DIR/Library/LaunchAgents" ] || return 1
  find "$HOME_DIR/Library/LaunchAgents" -maxdepth 1 -iname '*ollama*.plist' ! -name 'com.electron.ollama*' | count_lines
}
g_careerbrew_py_files() {
  local files
  need_repo "$CAREERBREW" 2>/dev/null || return 1
  files="$(tree_files "$CAREERBREW")" || return 1
  grep -c '\.py$' <<<"$files" || true
}
g_job_search_parity_pass() {
  local rec passes
  rec="$(job_search_parity_record)" || return 1
  passes="$(job_search_passes "$rec")" || return 1
  # Without an inventory the target stays unknown, but the record is still readable.
  if [ -r "$JOB_FEATURES" ]; then
    grep -Fix -f "$JOB_FEATURES" <<<"$passes" | grep -v '^[[:space:]]*#' | count_lines
  else
    count_lines <<<"$passes"
  fi
}
# S16 passes when every listed feature is at parity, so the target is the inventory size.
t_features_listed() {
  local n
  [ -r "$JOB_FEATURES" ] || return 1
  n="$(grep -v '^[[:space:]]*#' "$JOB_FEATURES" | count_lines)"
  [ "$n" -gt 0 ] && echo "$n"
}
g_upstream_contributions_merged() {
  local id repo rx page text n=0
  [ -r "$CONTRIBUTIONS" ] || return 1
  while IFS=$'\t' read -r id repo rx _; do # the later columns (changed path, declined proof) are for story S17
    [ "$id" = id ] && continue
    # GitHub search has no regex, so match the row's regex here, as contribution_state does.
    page="$(ghq pr list -R "$repo" --author fyodoriv --state merged --limit "$GH_LIMIT" --json number,title,body </dev/null)" || return 1
    not_full "$page" || return 1
    text="$(jq -r '.[] | (.title // "") + " " + (.body // "")' <<<"$page")" || return 1
    grep -qiE -- "$rx" <<<"$text"
    case "$?" in 0) n=$((n + 1)) ;; 1) ;; *) return 1 ;; esac # 2: a bad regex reads as unknown, not 0
  done <"$CONTRIBUTIONS"
  echo "$n"
}
g_core_rows_old_path_left() {
  [ -r "$MANIFEST" ] || return 1
  [ "$(head -1 "$MANIFEST")" = $'id\tverdict\trepo\tpath\tcheck\tupstream_pr\tkind\tfallback' ] || return 1
  local n=0 id repo path upstream kind why rc
  while IFS=$'\t' read -r id _ repo path _ upstream kind _; do
    [ "$id" = id ] || [ "$kind" != core ] || [ "$path" = - ] && continue
    # A repo that is not on this Mac cannot show that its old path is gone.
    [ -d "$APPS/$repo" ] || return 1
    [ -e "$APPS/$repo/$path" ] || continue
    if [ "$upstream" != - ]; then
      # Story S18's own rule: a row done by its fallback keeps its path on
      # purpose. A row the story cannot decide makes the gauge unreadable.
      why="$(set +u; row_eval "$id" </dev/null)"; rc=$?
      [ "$rc" -ne 2 ] || return 1
      [ "$rc" -eq 0 ] && done_by_fallback "$why" && continue
    fi
    n=$((n + 1))
  done <"$MANIFEST"
  echo "$n"
}
g_plan_files_in_repos() {
  local r n=0
  local files
  for r in "$AGENTBREW" "$DOTFILES"; do
    need_repo "$r" 2>/dev/null || return 1
    files="$(tree_files "$r" docs/plans)" || return 1
    n=$((n + $(count_lines <<<"$files")))
  done
  echo "$n"
}
g_plan_issues() {
  local r n=0 c
  for r in "${PLAN_REPOS[@]}"; do
    c="$(ghq issue list -R "$r" --label plan --state all --limit 200 --json number --jq length)" || return 1
    n=$((n + c))
  done
  echo "$n"
}
# The repo's own default branch: not every repo calls it main. Fails when unknown.
default_branch() {
  local head
  head="$(ghq repo view "$1" --json defaultBranchRef --jq .defaultBranchRef.name)" || return 1
  [ -n "$head" ] && printf '%s\n' "$head"
}
# Fails (unreadable) when a repo has no counted run there, so none is left out unseen.
g_main_ci_success_pct() {
  local r head out='[]' page
  for r in "${GH_REPOS[@]}"; do
    head="$(default_branch "$r")" || return 1
    page="$(ghq run list -R "$r" --branch "$head" --limit 20 --json conclusion,status)" || return 1
    page="$(jq -c 'map(select(.status == "completed" and ((.conclusion // "") | IN("skipped", "cancelled", "neutral") | not)))' <<<"$page")" || return 1
    [ "$page" != '[]' ] || return 1
    out="$(json_concat "$out" "$page")" || return 1
  done
  # Every finished run counts, timed_out and startup_failure included; only skipped,
  # cancelled (a newer push replaced it) and neutral runs are left out (above).
  local v
  v="$(jq -e '(map(select(.conclusion == "success")) | length) * 100 / length' <<<"$out")" || return 1
  dec1 "$v"
}
g_commits_7d_human() {
  local r n=0
  local log
  for r in "${TOOL_REPOS[@]}"; do
    need_repo "$r" 2>/dev/null || return 1
    log="$(git -C "$r" log "$GIT_REF" --since="$(days_ago 7)" --format='%an' 2>/dev/null)" || return 1
    n=$((n + $(grep -v '\[bot\]' <<<"$log" | count_lines)))
  done
  echo "$n"
}

g_apps_on_issues() {
  local a r n=0 seen=0
  for a in "${TASKS_APPS[@]}"; do
    [ -n "$RUN_TMP" ] || return 1
    r="$(task_app_snapshot "$a" "$RUN_TMP")" || return 1
    seen=1
    if app_migration_status "$a" "$r"; then
      n=$((n + 1))
    else
      [ "$?" = 1 ] || return 1
    fi
  done
  [ "$seen" = 1 ] && echo "$n"
}
g_daily_report_age_h() {
  # The same receipt checks as story S20; one decimal, so 16 h 59 min reads 16.9, over 16.
  local j age
  j="$(report_receipt 2>/dev/null)" || return 1
  age=$((STORY_NOW - $(jq -r '.published | fromdateiso8601' <<<"$j")))
  [ "$age" -ge 0 ] || return 1
  dec1 "$(awk -v a="$age" 'BEGIN { print a / 3600 }')"
}
g_daily_report_late_7d() {
  local j
  j="$(report_receipt 2>/dev/null)" || return 1
  # A receipt from the future cannot say how late the report was: unreadable, never 0.
  [ "$(jq -r '.published | fromdateiso8601' <<<"$j")" -le "$STORY_NOW" ] || return 1
  report_slots <<<"$j"
}
g_owner_minutes_week_4w() { owner_minutes_mean; }
g_agent_envs_passing() {
  [ -r "$AGENT_MATRIX" ] && [ "$(head -1 "$AGENT_MATRIX")" = $'env\tresult\tdate\trevision\tevidence' ] || return 1
  agent_envs_passing
}
g_restore_rehearsal_age_days() { restore_rehearsal_age; }
# 1 when the S24 pin check passes, 0 when it is red; unreadable (never 0) when gh failed.
g_career_ops_pin_ok() {
  local rc
  story_S24 >/dev/null 2>&1; rc=$?
  case "$rc" in 0) echo 1 ;; 1) echo 0 ;; *) return 1 ;; esac
}
# Hosts whose newest worker row is working or done within 2 days (S25). No receipt
# means no worker ran: 0. A receipt that cannot be read is unreadable, never 0.
g_worker_hosts_active() {
  local h n=0
  [ -e "$WORKERS" ] || { echo 0; return; }
  [ -r "$WORKERS" ] && [ "$(head -1 "$WORKERS")" = $'date\thost\ttask\tstate' ] || return 1
  for h in "${WORKER_HOSTS[@]}"; do [ -n "$(worker_problem "$h")" ] || n=$((n + 1)); done
  echo "$n"
}
g_open_prs_older_7d() {
  local r n=0 page
  for r in "${GH_REPOS[@]}"; do
    page="$(ghq pr list -R "$r" --state open --limit "$GH_LIMIT" --json createdAt)" || return 1
    not_full "$page" || return 1
    n=$((n + $(jq --argjson cut "$((NOW_EPOCH - 7 * 86400))" '[.[] | select((.createdAt | fromdate) < $cut)] | length' <<<"$page")))
  done
  echo "$n"
}
# The DORA change fail rate. A merge to a default branch stands for a deployment
# (these repos deploy nothing else), so each commit pushed there in 7 days is one.
# It failed when a check on it did, or when a later commit reverts it.
# Input: one repo's push runs. Output: one row per commit with a finished run
# (skipped, cancelled and neutral say nothing). A revert names its target only by
# title; when no earlier commit of the window has it, the revert counts instead.
MAIN_ROWS_JQ='def plain: sub(" \\(#[0-9]+\\)$"; "");
  def is_revert: test("^(Revert |revert(\\([^)]+\\))?!?:)");
  def target: plain
    | if startswith("Revert ") then ltrimstr("Revert ") | ltrimstr("\"") | rtrimstr("\"")
      else sub("^revert(\\([^)]+\\))?!?: *"; "") end | plain;
  [group_by(.headSha)[] | {sha: .[0].headSha, at: (map(.createdAt) | min), title: (.[0].displayTitle | plain),
      done: map(select(.status == "completed" and ((.conclusion // "") | IN("skipped", "cancelled", "neutral") | not)))}] as $commits
  | [$commits[] | . as $c | select($c.title | is_revert) | ($c.title | target) as $t
      | [$commits[] | select(.title == $t and .at < $c.at and (.done | length) > 0)] | sort_by(.at) | (last // $c) | .sha] as $reverted
  | $commits | map(select(.done | length > 0)
      | {repo: $r, at, broke: any(.done[]; .conclusion != "success"), reverted: (.sha | IN($reverted[]))})'
# The rows of every repo, kept for this run so both gauges read GitHub once.
# Fails (unreadable, never 0) when a repo cannot be read or has no finished push
# run on its default branch. One UTC day per read: GitHub lists at most 1,000.
main_commits() {
  local r d head page runs rows all='[]'
  [ -z "${RUN_TMP:-}" ] || [ ! -s "$RUN_TMP/main-commits.json" ] || { cat "$RUN_TMP/main-commits.json"; return; }
  for r in "${GH_REPOS[@]}"; do
    head="$(default_branch "$r")" || return 1
    runs='[]'
    for d in 7 6 5 4 3 2 1 0; do
      page="$(ghq run list -R "$r" --branch "$head" --event push --created "$(days_ago "$d")" --limit "$GH_LIMIT" \
        --json headSha,status,conclusion,createdAt,displayTitle)" || return 1
      not_full "$page" || return 1
      runs="$(json_concat "$runs" "$page")" || return 1
    done
    rows="$(jq -c --arg r "$r" "$MAIN_ROWS_JQ" <<<"$runs")" || return 1
    [ "$rows" != '[]' ] || return 1
    all="$(json_concat "$all" "$rows")" || return 1
  done
  [ -z "${RUN_TMP:-}" ] || printf '%s\n' "$all" >"$RUN_TMP/main-commits.json"
  printf '%s\n' "$all"
}
g_change_fail_rate_7d_pct() {
  local rows v
  rows="$(main_commits)" || return 1
  v="$(jq -e '(map(select(.broke or .reverted)) | length) * 100 / length' <<<"$rows")" || return 1
  dec1 "$v"
}
# Separate breaks: one break also marks each later commit until the fix lands, so
# count only the failed commits whose previous commit (same repo) passed.
g_main_breaks_7d() {
  local rows
  rows="$(main_commits)" || return 1
  jq -e 'group_by(.repo) | map(sort_by(.at) | map(.broke) as $b
    | [range($b | length) | select($b[.] and (. == 0 or ($b[. - 1] | not)))] | length) | add' <<<"$rows"
}
# CI runner minutes sum all completed jobs, including parallel jobs and retries.
# The owner-only store holds repo, run ID, attempt and total seconds.
RUNNER_STORE="${REVAMP_RUNNER_STORE:-$HOME_DIR/.cache/revamp/runner-minutes.tsv}"
RUNNER_RESERVE="${REVAMP_RUNNER_RESERVE:-1000}"
# Keep both the sum and its product by 10 exact in awk's integer range.
RUNNER_MAX_SECONDS=900719925474099
runner_core_left() {
  local left
  left="$(to gh api rate_limit --jq .resources.core.remaining 2>/dev/null)" || return 1
  [[ "$left" =~ ^(0|[1-9][0-9]{0,8})$ ]] || return 1
  printf '%s\n' "$left"
}
# The collector owns the budget and row count for one scan. A range either
# contributes all of its rows or fails the scan before any job read.
runner_range() {
  local repo="$1" from="$2" through="$3"
  local start end mid response count rows got expected seen=0 page=1 total before
  start="$(fmt_epoch "$from" +%Y-%m-%dT%H:%M:%SZ)" && end="$(fmt_epoch "$through" +%Y-%m-%dT%H:%M:%SZ)" || return 1
  while :; do
    [ "$list_calls" -gt 0 ] && [ "$budget" -gt 0 ] || return 1
    list_calls=$((list_calls - 1))
    budget=$((budget - 1))
    response="$(to gh api --method GET "repos/$repo/actions/runs" -f "created=$start..$end" \
      -f per_page=100 -f "page=$page" --jq '{total_count, workflow_runs:
        (.workflow_runs | if type == "array" then
          map({id, status, conclusion, run_attempt, created_at, event, name, path, head_sha, check_suite_id})
          else . end)}')" || return 1
    count="$(jq -se '
      select(length == 1) | .[0] | select(.workflow_runs | type == "array")
      | .total_count | select(type == "number" and . >= 0 and . <= 2147483647 and . == floor)
    ' <<<"$response")" || return 1
    [ "$page" -ne 1 ] || total="$count"
    [ "$count" -eq "$total" ] || return 1
    expected=$((total - seen))
    [ "$expected" -le 100 ] || expected=100
    rows="$(jq -er --arg repo "$repo" --arg start "$start" --arg end "$end" --argjson expected "$expected" '
      def positive: type == "number" and . > 0 and . <= 9007199254740991 and . == floor;
      def proof_identity($marker; $name):
        if (.path | type == "string" and test("^\\.github/workflows/[^/[:cntrl:]\\\\]+\\.ya?ml\\z"))
          and (.head_sha | type == "string" and test("^[0-9a-f]{40}\\z")) and (.check_suite_id | positive)
        then [.path, .head_sha, .check_suite_id] as $fields
          | if $name == null then ["\($marker):\(.head_sha):\(.check_suite_id):\(.path)"] + $fields
            else ["\($marker):\(($fields + [$name]) | @json)"] + $fields + [$name] end
        else ["-"] end;
      def empty_proof:
        if .status != "completed" then ["-"]
        elif .conclusion == "cancelled" then
          if .run_attempt == 1 then ["cancelled-v1"] else proof_identity("cancelled-retry-v2"; null) end
        elif .run_attempt == 1 and .conclusion == "failure" and .event == "push" and .name == .path
        then proof_identity("failed-v2"; null)
        elif .run_attempt == 1 and .conclusion == "startup_failure" and .event == "push"
          and (.name | type == "string" and test("[^[:space:]]") and (test("[[:cntrl:]]") | not))
        then proof_identity("startup-failure-v1"; .name)
        else ["-"] end;
      .workflow_runs | select(length == $expected and all(.[];
        (.id | positive)
        and (.created_at | . as $time | (try (fromdateiso8601 | todateiso8601) catch null) == $time
          and ($time | type) == "string" and $time >= $start and $time <= $end)
        and (.status | IN("completed", "queued", "in_progress", "requested", "waiting", "pending"))
        and (if .status == "completed" then (.run_attempt | positive) else true end)))
      | map(([$repo, .id, (if .status == "completed" then .run_attempt else 0 end)] + empty_proof)
          | @tsv) | join("\n")
    ' <<<"$response")" || return 1
    # An inclusive UTC range cannot distinguish runs created in the same second.
    if [ "$total" -ge 1000 ]; then
      [ "$from" -lt "$through" ] || return 1
      mid=$(((from + through) / 2))
      before="$listed"
      runner_range "$repo" "$from" "$mid" && runner_range "$repo" "$((mid + 1))" "$through" || return 1
      got=$((listed - before))
      case "$total" in
        1000|2500) [ "$got" -ge "$total" ] || return 1 ;;
        *) [ "$got" -eq "$total" ] || return 1 ;;
      esac
      awk -F'\t' -v before="$before" '
        NR == FNR { if (wanted[$2]++) duplicate = 1; next }
        FNR > before { delete wanted[$2] }
        END { if (duplicate) exit 1; for (id in wanted) exit 1 }
      ' <(printf '%s\n' "$rows") "$scratch/list"
      return
    fi
    [ -z "$rows" ] || printf '%s\n' "$rows" >>"$scratch/list" || return 1
    seen=$((seen + expected))
    listed=$((listed + expected))
    [ "$seen" -lt "$total" ] || return 0
    page=$((page + 1))
  done
}
runner_runs() {
  local repo day midnight=$((NOW_EPOCH / 86400 * 86400)) from
  # A scan covers the same eight UTC dates. Bound even an unusually busy scan.
  local list_calls=512 listed=0
  for repo in "${GH_REPOS[@]}"; do
    for day in 7 6 5 4 3 2 1 0; do
      from=$((midnight - day * 86400))
      runner_range "$repo" "$from" "$((from + 86399))" || return 1
    done
  done
}
# Every job page and empty-attempt evidence read spends one request from both limits.
runner_job_call() {
  if [ "$budget" -le 0 ] || [ "$job_calls" -le 0 ]; then
    job_limit_hit=1
    return 1
  fi
  budget=$((budget - 1))
  job_calls=$((job_calls - 1))
  job_reply="$(to gh api "$@" 2>/dev/null)"
}
runner_empty_list() {
  jq -se --arg field "$1" 'length == 1 and (.[0] | .total_count == 0 and .[$field] == [])' <<<"$job_reply" >/dev/null
}
runner_retry_list() {
  local field="$1" id="$2" suite_id="$3" head="$4"
  jq -se --arg field "$field" --argjson run "$id" --argjson suite "$suite_id" --arg head "$head" \
    --rawfile prior "$scratch/jobs" '
    def evidence: {id, status, conclusion, started_at, completed_at};
    def optional_timestamp:
      . == null or (type == "string" and (. as $time | (try (fromdateiso8601 | todateiso8601) catch null) == $time));
    ($prior | [split("\n")[] | select(length > 0) | (split("\t")[2] | fromjson)]) as $earlier
    | ($earlier | length) as $count
    | ($earlier | INDEX(.id)) as $by_id
    | select(length == 1 and $count <= 100 and ($by_id | length) == $count) | .[0]
    | .[$field] as $items
    | .total_count == $count and ($items | type == "array" and length == $count)
      and (if $field == "jobs" then all($items[];
        .run_id == $run and (.run_attempt == null or .run_attempt == $by_id[.id | tostring].attempt))
      else all($items[];
        .check_suite.id == $suite and .head_sha == $head and .app.slug == "github-actions"
        and (.conclusion | IN("action_required", "cancelled", "failure", "neutral", "skipped", "stale", "success", "timed_out"))
        and (.started_at | optional_timestamp) and (.completed_at | optional_timestamp))
      end)
      and ($items | map(evidence) | sort_by(.id)) == ($earlier | map(evidence) | sort_by(.id))
  ' <<<"$job_reply" >/dev/null
}
runner_verify_empty_attempt() { # Uses the listing evidence for this runner_read call.
  local endpoint="$1" id="$2" attempt="$3" conclusion suite suite_id head
  [ "$attempt" -eq "$latest_attempt" ] || return 1
  case "${empty_marker%%:*}" in
    cancelled-v1) conclusion=cancelled ;;
    cancelled-retry-v2)
      conclusion=cancelled
      # Prove the earlier jobs against complete lists that fit in one page each.
      awk -F'\t' '$2 > 0 { timed = 1 } END { exit !(timed && NR <= 100) }' "$scratch/jobs" || return 1 ;;
    failed-v2) conclusion=failure ;;
    startup-failure-v1) conclusion=startup_failure ;;
    *) return 1 ;;
  esac
  runner_empty_list jobs || return 1
  # Start the extra reads only if there is room for the whole proof.
  if [ "$budget" -lt 4 ] || [ "$job_calls" -lt 4 ]; then
    job_limit_hit=1
    return 1
  fi
  runner_job_call "$endpoint" || return 1
  suite="$(jq -ser --argjson id "$id" --argjson attempt "$attempt" --arg conclusion "$conclusion" --arg path "$listed_path" \
    --arg head "$listed_head" --argjson suite_id "${listed_suite:-null}" --arg name "$listed_name" '
    select(length == 1) | .[0]
    | select(.id == $id and .run_attempt == $attempt and .status == "completed" and .conclusion == $conclusion)
    | select($path == "" or (.path == $path and .head_sha == $head and .check_suite_id == $suite_id))
    | select($conclusion != "failure" or (.event == "push" and .name == $path))
    | select($conclusion != "startup_failure" or (.event == "push" and (.name | type == "string") and ([.name] | @tsv) == $name))
    | select(.check_suite_id | type == "number" and . > 0 and . <= 9007199254740991 and . == floor)
    | select(.head_sha | type == "string" and length == 40 and test("^[0-9a-f]+$"))
    | [.check_suite_id, .head_sha] | @tsv
  ' <<<"$job_reply")" || return 1
  IFS=$'\t' read -r suite_id head <<<"$suite"
  suite="${endpoint%/actions/runs/*}/check-suites/$suite_id"
  runner_job_call "$suite" || return 1
  jq -se --argjson id "$suite_id" --arg head "$head" --arg conclusion "$conclusion" 'length == 1 and (.[0]
    | .id == $id and .head_sha == $head and .app.slug == "github-actions"
    and .status == "completed" and .conclusion == $conclusion
    and .latest_check_runs_count == 0)' <<<"$job_reply" >/dev/null || return 1
  runner_job_call "$suite/check-runs?filter=all&per_page=100&page=1" || return 1
  if [ "$attempt" -gt 1 ]; then
    runner_retry_list check_runs "$id" "$suite_id" "$head" || return 1
    runner_job_call "$endpoint/jobs?filter=all&per_page=100&page=1" \
      && runner_retry_list jobs "$id" "$suite_id" "$head" || return 1
    verified_marker="$empty_marker"
  else
    runner_empty_list check_runs || return 1
    runner_job_call "$endpoint/jobs?filter=all&per_page=100&page=1" && runner_empty_list jobs
  fi
}
runner_attempt_jobs() {
  local endpoint="$1" id="$2" attempt="$3"
  local page=1 seen=0 total=-1 count expected job_reply rows
  while :; do
    runner_job_call "$endpoint/attempts/$attempt/jobs?per_page=100&page=$page" --jq \
      '{total_count, jobs: (.jobs | if type == "array" then
        map({id, run_id, run_attempt, status, conclusion, started_at, completed_at}) else . end)}' || return 1
    count="$(jq -se 'select(length == 1) | .[0] | .total_count
      | select(type == "number" and . >= 0 and . <= 2147483647 and . == floor)' <<<"$job_reply")" || return 1
    if [ "$count" -eq 0 ]; then
      [ "$total" -eq -1 ] && runner_verify_empty_attempt "$endpoint" "$id" "$attempt"
      return
    fi
    [ "$total" -ne -1 ] || total="$count"
    [ "$count" -eq "$total" ] || return 1
    expected=$((total - seen))
    [ "$expected" -le 100 ] || expected=100
    rows="$(jq -er --argjson expected "$expected" --argjson run "$id" --argjson attempt "$attempt" \
      --arg marker "${empty_marker%%:*}" '
      def timestamp: . as $time | fromdateiso8601 | select(todateiso8601 == $time);
      .jobs | select(type == "array" and length == $expected and all(.[];
        (.id | type == "number" and . > 0 and . <= 9007199254740991 and . == floor)
        and .run_id == $run and (.run_attempt == null or .run_attempt == $attempt)
        and .status == "completed" and (.conclusion | type == "string" and length > 0)))
      | map(. as $job | [.id, (if .conclusion == "skipped" then 0
        else (.completed_at | timestamp) - (.started_at | timestamp) end)]
        | select(length == 2 and .[1] >= 0) | @tsv
        | if $marker == "cancelled-retry-v2" then
            . + "\t" + ($job | {id, status, conclusion, started_at, completed_at, attempt: $attempt} | @json)
          else . end)
      | select(length == $expected) | join("\n")
    ' <<<"$job_reply")" || return 1
    printf '%s\n' "$rows" >>"$scratch/jobs" || return 1
    seen=$((seen + expected))
    [ "$seen" -lt "$total" ] || return 0
    page=$((page + 1))
  done
}
runner_read() { # Add a row after every attempt verifies.
  local repo="$1" id="$2" latest_attempt="$3" empty_marker="$4" n
  local listed_path="$5" listed_head="$6" listed_suite="$7" listed_name="$8" verified_marker=jobs-v2
  : >"$scratch/jobs" || return 1
  for ((n = 1; n <= latest_attempt; n++)); do
    runner_attempt_jobs "repos/$repo/actions/runs/$id" "$id" "$n" || return 1
  done
  if [ ! -s "$scratch/jobs" ]; then
    printf '%s\t%s\t%s\t0\t%s\n' "$repo" "$id" "$latest_attempt" "$empty_marker"
    return
  fi
  awk -F'\t' -v r="$repo" -v id="$id" -v a="$latest_attempt" -v max="$RUNNER_MAX_SECONDS" -v marker="$verified_marker" '
    seen[$1]++ { duplicate = 1 }
    { s += $2 }
    END { if (duplicate || s > max) exit 1; printf "%s\t%s\t%s\t%.0f\t%s\n", r, id, a, s, marker }' "$scratch/jobs"
}

runner_collect() { # Runs in the command worker or the gauge's command substitution.
  local prepare="$1" budget left job_calls scratch job_limit_hit=0
  local runner_group=1 stopped=0 store="$RUNNER_STORE"
  local count merges repo id attempt marker path head suite_id name need remaining failed=0
  umask 077
  [[ "$RUNNER_RESERVE" =~ ^(0|[1-9][0-9]{0,8})$ ]] || return 1
  # One process owns the store while listing, fetching and replacing rows. A
  # simultaneous reader fails before it spends quota or changes the store.
  mkdir -p "$(dirname "$RUNNER_STORE")" || return 1
  scratch="$RUNNER_STORE.lock"
  trap 'stopped=1' HUP INT TERM
  if ! (trap '' HUP INT TERM; mkdir "$scratch"); then
    trap - HUP INT TERM
    return 1
  fi
  trap 'rm -f "$RUNNER_STORE.lock/"{list,runs,todo,jobs,kept}; rmdir "$RUNNER_STORE.lock"' EXIT
  trap 'exit 1' HUP INT TERM
  [ "$stopped" = 0 ] || return 1
  left="$(runner_core_left)" || return 1
  budget=$((left - RUNNER_RESERVE))
  : >"$scratch/list" && runner_runs || return 1
  awk -F'\t' 'seen[$1 FS $2]++ { duplicate = 1 } $3 != 0 { print }
    END { exit duplicate }' "$scratch/list" >"$scratch/runs" || return 1
  [ -s "$scratch/runs" ] || return 1
  if [ "$prepare" -eq 0 ]; then
    merges="$(g_prs_merged_7d)" || return 1
    [ "${merges:-0}" -gt 0 ] || return 1
  fi
  [ -e "$store" ] || store=/dev/null
  # Empty retry and startup failure proof also need the same listed identity.
  awk -F'\t' -v max="$RUNNER_MAX_SECONDS" '
    NR == FNR { want[$1 FS $2 FS $3] = $4; next }
    { key = $1 FS $2 FS $3 }
    NF != 5 || !(key in want) { next }
    $4 !~ /^(0|[1-9][0-9]*)$/ || $4 > max { next }
    $5 == "jobs-v2" ||
    ($5 ~ /^cancelled-retry-v2:/ && $3 > 1 && $4 > 0 && $5 == want[key]) ||
    (($5 == "cancelled-v1" || $5 ~ /^(failed-v2|startup-failure-v1):/) && $3 == 1 && $4 == "0" && $5 == want[key]) { print; delete want[key] }
  ' "$scratch/runs" "$store" >"$scratch/kept" || return 1
  awk -F'\t' -v store="$scratch/kept" 'FILENAME == store { cached[$1 FS $2 FS $3] = 1; next }
    !(($1 FS $2 FS $3) in cached)' "$scratch/kept" "$scratch/runs" >"$scratch/todo" || return 1
  need="$(count_lines <"$scratch/todo")"
  remaining="$need"
  if [ "$need" -gt 0 ]; then
    left="$(runner_core_left)" || return 1
    [ "$budget" -le "$((left - RUNNER_RESERVE))" ] || budget=$((left - RUNNER_RESERVE))
    [ "$budget" -gt 0 ] || return 1
    # Start only if the budget covers at least one page per attempt.
    [ "$prepare" -gt 0 ] || awk -v budget="$budget" '$3 > budget - used { exit 1 } { used += $3 }' "$scratch/todo" || return 1
    job_calls="$budget"
    [ "$prepare" -eq 0 ] || job_calls="$prepare"
    while IFS=$'\t' read -r repo id attempt marker path head suite_id name; do
      [ "$attempt" -le "$budget" ] && [ "$attempt" -le "$job_calls" ] || break
      if ! runner_read "$repo" "$id" "$attempt" "$marker" "$path" "$head" "$suite_id" "$name" >>"$scratch/kept"; then
        [ "$job_limit_hit" = 1 ] || failed=1
        break
      fi
      remaining=$((remaining - 1))
    done <"$scratch/todo"
  fi
  # A failed pass can keep verified progress. Never replace the store with an empty result.
  if [ "$remaining" -eq 0 ] || [ -s "$scratch/kept" ]; then
    mv -f "$scratch/kept" "$RUNNER_STORE" || return 1
  fi
  if [ "$prepare" -gt 0 ]; then
    count=$((need - remaining))
    printf 'Runner minutes: prepared %s run(s), %s still missing.\n' "$count" "$remaining"
    if [ "$failed" = 1 ]; then
      echo 'Runner minutes: a job read failed.' >&2
      return 1
    fi
  else
    [ "$remaining" -eq 0 ] || return 1
    # The gauge compares s / denominator by multiplying each threshold by the denominator.
    awk -F'\t' -v m="$merges" -v max="$RUNNER_MAX_SECONDS" '{ s += $4 }
      END { if (s > max) exit 1; denominator = 60 * m;
        printf "%.1f %.0f %.0f\n", int(s * 10 / denominator) / 10, s, denominator }' "$RUNNER_STORE"
  fi
}
g_ci_runner_min_per_merge_7d() { runner_collect 0; }
cmd_prepare_runner_minutes() {
  if [ "$#" -ne 1 ] || ! [[ "$1" =~ ^[1-9][0-9]{0,2}$ ]] || [ "$1" -gt 200 ]; then
    echo "Usage: metrics.sh prepare-runner-minutes REQUESTS (1 to 200)" >&2
    return 64
  fi
  runner_collect "$1"
}
g_agent_hours_per_merge_7d() {
  local prs merges hours since=$((NOW_EPOCH - 7 * 86400))
  prs="$(merged_pr_timestamps 7)" || return 1
  merges="$(jq -er --argjson since "$since" --argjson now "$NOW_EPOCH" "$PERF_ROWS_JQ"'
    [.[] | (.mergedAt | utc_seconds) | select(. >= $since and . < $now)] | length | select(. > 0)' <<<"$prs")" || return 1
  hours="$(set -o pipefail; perf_rows | jq -en --argjson since "$since" --argjson now "$NOW_EPOCH" \
    --args "$PERF_ROWS_JQ"'
    ($ARGS.positional | map(split("/") | last)) as $repos
    | [perf_rows | select(.time < $now)] as $all
    | select(any($all[]; .time <= $since))
    | [$all[] | select(.time >= $since) | tool_time | select(.project | IN($repos[]))]
    | select(length > 0) | hours' "${GH_REPOS[@]}")" || return 1
  awk -v h="$hours" -v m="$merges" 'BEGIN { printf "%.3f %.12f\n", h / m, h / m }'
}

# Would-blocks marked wrong in 7 days, from each hook's report-only week (#1675).
# Unreadable (never 0) before the first week starts, or while a row has no mark.
g_hook_false_blocks_7d() { REVAMP_HOME="$HOME_DIR" REVAMP_NOW_EPOCH="$NOW_EPOCH" bash "$here/hook-false-blocks.sh" count; }
# decisions.tsv: id answer source due trigger. A pending row (source starts with
# "pending") waits on the owner; due is the date it must be answered by, or "on trigger"
# for a wait that only starts when its trigger happens (a pivot fires, a rollback needs a package).
decisions_ok() { [ -r "$DECISIONS" ] && [ "$(head -1 "$DECISIONS")" = $'id\tanswer\tsource\tdue\ttrigger' ]; }
decisions_rows_ok() {
  # Every register row is complete (5 fields). A truncated row is not evidence.
  decisions_ok || return 1
  awk -F'\t' 'NR > 1 && NF != 5 { bad = 1 } END { exit bad }' "$DECISIONS" || return 1
}
g_owner_decisions_open() {
  decisions_rows_ok || return 1
  awk -F'\t' 'NR > 1 && $3 ~ /^pending/' "$DECISIONS" | count_lines
}
g_owner_decisions_overdue() {
  decisions_rows_ok || return 1
  # A pending row without a calendar due date cannot be checked: unreadable, never 0.
  awk -F'\t' 'NR > 1 && $3 ~ /^pending/ && $4 !~ /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/ { bad = 1 } END { exit bad }' "$DECISIONS" || return 1
  # A due date that is not a real calendar day is malformed, never "not overdue".
  local src due
  while IFS=$'\t' read -r _ _ src due _; do
    case "$src" in pending*) ;; *) continue ;; esac
    [[ "$due" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || continue
    valid_day "$due" || return 1
  done <"$DECISIONS"
  awk -F'\t' -v t="$TODAY" 'NR > 1 && $3 ~ /^pending/ && $4 ~ /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/ && $4 < t' "$DECISIONS" | count_lines
}

# ---- events -------------------------------------------------------------
# Drop any event with a property that is not a number, a boolean or a short token.
PRIVACY_FILTER='def ok: (type == "number") or (type == "boolean") or (type == "null")
  or (type == "string" and test("^[A-Za-z0-9_.:$-]{1,64}$"));
  select([.event, .distinct_id, (.properties | to_entries[] | .key, .value)] | all(ok))'

consent_reason() {
  [ "${DO_NOT_TRACK:-}" = 1 ] && { echo "DO_NOT_TRACK=1"; return; }
  [ "${AGENTBREW_TELEMETRY:-}" = 0 ] && { echo "AGENTBREW_TELEMETRY=0"; return; }
  [ -e "$SINK_FILE" ] && { echo "a telemetry sink policy is set (org machine); revamp metrics go only to the owner's PostHog"; return; }
  [ "$(jq -r '.consent // "unset"' "$STATE_FILE" 2>/dev/null)" = yes ] || { echo "agentbrew telemetry consent is not yes"; return; }
  grep -qE '^phc_[A-Za-z0-9]{20,}$' "$KEY_FILE" 2>/dev/null || { echo "no PostHog project key"; return; }
}

cmd_due() {
  local days=7 last
  [ "${1:-}" = --days ] && days="$2"
  last="$(cat "$LAST_SYNC" 2>/dev/null)"
  if ! [[ "$last" =~ ^[0-9]+$ ]]; then echo "revamp metrics: never sent; run: heavy-run bash revamp/run.sh && bash revamp/metrics.sh"; return 1; fi
  local age=$(((NOW_EPOCH - last) / 86400))
  echo "revamp metrics: last sent $(fmt_epoch "$last" '+%Y-%m-%d %H:%M UTC') ($age days ago)"
  [ "$age" -lt "$days" ] || { echo "due: run heavy-run bash revamp/run.sh && bash revamp/metrics.sh, then read the dashboard"; return 1; }
}

cmd_can_send() {
  local why
  why="$(consent_reason)"
  [ -z "$why" ] || { echo "revamp metrics: not sent: $why"; return 1; }
}

main() {
  local dry=0 results="$here/last-run.tsv" out=""
  while [ $# -gt 0 ]; do
    case "$1" in
      due) shift; cmd_due "$@"; return ;;
      can-send) cmd_can_send; return ;;
      prepare-runner-minutes) shift; cmd_prepare_runner_minutes "$@"; return ;;
      --dry-run) dry=1 ;;
      --results) results="$2"; shift ;;
      --out) out="$2"; shift ;;
      *) echo "metrics.sh: unknown argument $1" >&2; return 64 ;;
    esac
    shift
  done
  RESULTS="$results"
  # Save today's app and prompt rows first: macOS keeps about 28 days of app
  # usage. A failed read keeps the saved rows and never stops the run (#2059).
  # A dry run writes nothing.
  [ "$dry" = 1 ] || "$here/bin/owner-time" snapshot >/dev/null 2>&1 \
    || echo "metrics.sh: owner-time snapshot could not read every source; owner minutes may be null" >&2
  [ -r "$results" ] || { echo "metrics.sh: no results file $results (a clean checkout has none); run heavy-run bash revamp/run.sh first" >&2; return 2; }
  # macOS mktemp with no template ignores $TMPDIR; name the folder and stop on failure.
  tmpf() { mktemp "${TMPDIR:-/tmp}/revamp-metrics.XXXXXX" 2>/dev/null || { echo "metrics.sh: cannot make a temp file in ${TMPDIR:-/tmp}" >&2; return 1; }; }
  if [ -z "$out" ]; then out="$(tmpf)" || return 1; fi
  local rev run_id distinct ts
  rev="$(sed -n 's/^revision=//p' "$results.receipt" 2>/dev/null | head -1)"
  rev="${rev/+uncommitted/-dirty}"
  [[ "$rev" =~ ^[0-9a-f]{7,12}(-dirty)?$ ]] || rev=unknown
  run_id="r$NOW_EPOCH"
  distinct="$(jq -r '.installId // empty' "$STATE_FILE" 2>/dev/null)"
  [[ "$distinct" =~ ^[A-Za-z0-9_.:-]{8,64}$ ]] || distinct="revamp-unknown"
  ts="$(fmt_epoch "$NOW_EPOCH" +%Y-%m-%dT%H:%M:%SZ)"
  local base
  base="$(jq -nc --arg d "$distinct" --arg ts "$ts" --arg run "$run_id" --arg rev "$rev" \
    '{distinct_id: $d, timestamp: $ts, properties: {run_id: $run, suite_rev: $rev, "$geoip_disable": true, "$process_person_profile": false}}')"

  local raw
  raw="$(tmpf)" || return 1
  RUN_TMP="$(mktemp -d "${TMPDIR:-/tmp}/revamp-prs.XXXXXX" 2>/dev/null)" || RUN_TMP=""
  trap 'rm -f "$raw"; [ -z "$RUN_TMP" ] || rm -rf "$RUN_TMP"; exit 1' HUP INT TERM
  # Only a dry run reuses a kept GitHub read. A send reads GitHub again, so the
  # numbers in PostHog are as new as their timestamp.
  GH_REUSE="$dry"
  local story status
  while IFS=$'\t' read -r story status _; do
    [ "$story" = story ] && continue
    jq -c --arg s "$story" --arg st "$status" '. + {event: "revamp.story"} | .properties += {story: $s, status: $st, green: ($st == "green")}' <<<"$base" >>"$raw"
  done <"$results"

  local name sid unit dir target pivot gout v precise denominator tj
  while IFS='|' read -r name sid unit dir target pivot; do
    pivot="${pivot:--}"
    # A label target becomes the number its t_<label> function reads. With no such
    # function, or when the read fails, the label itself is sent: never a 0.
    tj="$target"
    if ! [[ "$target" =~ ^-?[0-9]+(\.[0-9]+)?$ ]]; then
      tj="\"$target\""
      if declare -F "t_$target" >/dev/null && gout="$("t_$target" 2>/dev/null)" && [[ "$gout" =~ ^[0-9]+$ ]]; then tj="$gout"; fi
    fi
    if gout="$("g_$name" 2>/dev/null)"; then
      v="${gout%%[[:space:]]*}"
      precise="${gout#*[[:space:]]}"
      [ "$precise" = "$gout" ] && precise="$v"
      # An optional third field is the denominator of the exact reading.
      denominator=1
      if [[ "$precise" == *' '* ]]; then
        denominator="${precise#* }"
        precise="${precise%% *}"
      fi
      if [[ "$v" =~ ^-?[0-9]+(\.[0-9]+)?$ && "$precise" =~ ^-?[0-9]+(\.[0-9]+)?$ && "$denominator" =~ ^[1-9][0-9]*$ ]]; then
        # success_met / pivot_met use the unrounded reading: 25.09 reads 25.0
        # and still fails a 25 line. Down: pass at or under target, pivot fires
        # past it; up: pass at or over target, pivot fires under it.
        jq -c --arg n "$name" --arg s "$sid" --arg u "$unit" --arg dr "$dir" --argjson t "$tj" --argjson v "$v" --argjson precise "$precise" --argjson denominator "$denominator" --arg p "$pivot" \
          '. + {event: "revamp.gauge"} | .properties += {story: $s, name: $n, value: $v, unit: $u, direction: $dr, target: $t, readable: true}
          | (if ($t | type) == "number" then ($t * $denominator) as $line
              | .properties.success_met = (if $dr == "up" then $precise >= $line else $precise <= $line end) else . end)
          | (if $p == "-" then . else (($p | tonumber) * $denominator) as $line
              | .properties.pivot_met = (if $dr == "up" then $precise < $line else $precise > $line end) end)' <<<"$base" >>"$raw"
        continue
      fi
    fi
    jq -c --arg n "$name" --arg s "$sid" --arg u "$unit" --arg dr "$dir" --argjson t "$tj" \
      '. + {event: "revamp.gauge"} | .properties += {story: $s, name: $n, unit: $u, direction: $dr, target: $t, readable: false}' <<<"$base" >>"$raw"
  done <<<"${REVAMP_GAUGES:-$GAUGES}"

  jq -c "$PRIVACY_FILTER" "$raw" >"$out"
  local before after
  before="$(count_lines <"$raw")"; after="$(count_lines <"$out")"
  rm -f "$raw"
  local reused=0
  [ -z "$RUN_TMP" ] || { [ ! -e "$RUN_TMP/reused" ] || reused="$(wc -l <"$RUN_TMP/reused" | tr -d ' ')"; rm -rf "$RUN_TMP"; }
  trap 'exit 1' HUP INT TERM
  [ "$reused" = 0 ] || echo "metrics.sh: $reused GitHub reads reuse an answer under $GH_TTL s old; REVAMP_GH_CACHE_TTL=0 reads GitHub again"
  # Kept reads are named by their command line, which holds dates: drop day-old files.
  [ "$GH_TTL" = 0 ] || find "$GH_STORE" -type f -mmin +1440 -delete 2>/dev/null
  echo "metrics.sh: run $run_id, $after events ($(grep -c '"revamp.story"' "$out") stories, $(grep -c '"readable":true' "$out") readable gauges, $(grep -c '"readable":false' "$out") unreadable) in $out"
  if [ "$after" -ne "$before" ]; then
    echo "metrics.sh: privacy check dropped $((before - after)) event(s); nothing sent" >&2
    return 5
  fi
  [ "$dry" = 1 ] && { echo "metrics.sh: dry run, nothing sent"; return 0; }
  local why
  why="$(consent_reason)"
  [ -z "$why" ] || { echo "metrics.sh: not sent: $why"; return 0; }
  local code
  code="$(jq -sc --rawfile k "$KEY_FILE" '{api_key: ($k | rtrimstr("\n")), batch: .}' "$out" \
    | curl -sS -o /dev/null -w '%{http_code}' --max-time 30 -H 'Content-Type: application/json' --data-binary @- "$URL")" || code=000
  [ "$code" = 200 ] || { echo "metrics.sh: send failed (HTTP $code)" >&2; return 3; }
  mkdir -p "$(dirname "$LAST_SYNC")" && echo "$NOW_EPOCH" >"$LAST_SYNC"
  # posthog-dashboard.sh check compares PostHog with this copy of the send.
  cp "$out" "$LAST_SENT"
  echo "metrics.sh: sent $after events (HTTP 200); run_id $run_id"
}

stop_metrics() {
  local signal="$1" code="$2" child
  trap '' HUP INT TERM
  # TERM can arrive before the worker starts or before its PID is assigned.
  set +u
  child="${worker:-$!}"
  if [ -n "$child" ]; then
    kill -s "$signal" -- "-$child" 2>/dev/null || kill -s "$signal" "$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  exit "$code"
}
run_metrics_command() {
  local worker="" code=0
  trap 'stop_metrics HUP 129' HUP
  trap 'stop_metrics INT 130' INT
  trap 'stop_metrics TERM 143' TERM
  # Give the worker one process group so cancellation also reaches its in-flight reads.
  set -m
  (set +m; trap 'exit 1' HUP INT TERM; main "$@") <&0 &
  worker=$!
  set +m
  wait "$worker" || code=$?
  trap - HUP INT TERM
  return "$code"
}

[ "${REVAMP_METRICS_LIB:-0}" = 1 ] || run_metrics_command "$@"
