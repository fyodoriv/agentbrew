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
#   metrics.sh due [--days N]
#       Prints when metrics were last sent and exits 1 when that is N days ago or
#       more (default 7), or never. Agents use it to suggest a new run.
#
# Events: one `revamp.story` per story (story, status) and one `revamp.gauge` per
# gauge (story, name, value, unit, direction, target). A gauge whose evidence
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
# shellcheck source=tests/helpers.bash
. "$here/tests/helpers.bash"

LOGDIR="${REVAMP_TELEMETRY_DIR:-$HOME_DIR/.local/share/agentbrew/logs}"
STATE_FILE="${AGENTBREW_TELEMETRY_STATE:-$LOGDIR/telemetry.json}"
SINK_FILE="${AGENTBREW_TELEMETRY_SINK_FILE:-$HOME_DIR/.config/agentbrew/telemetry-sink.json}"
KEY_FILE="${REVAMP_KEY_FILE:-$AGENTBREW/src/core/telemetry-default-key.txt}"
URL="${REVAMP_POSTHOG_URL:-https://eu.i.posthog.com/batch/}"
LAST_SYNC="${REVAMP_LAST_SYNC:-$HOME_DIR/.local/state/revamp/metrics-last-sync}"
NOW_EPOCH="${REVAMP_NOW_EPOCH:-$(date +%s)}"
GH_TIMEOUT="${REVAMP_GH_TIMEOUT:-60}"

# date from epoch: BSD date takes -r, GNU date takes -d @.
fmt_epoch() { date -u -r "$1" "$2" 2>/dev/null || date -u -d "@$1" "$2"; }
days_ago() { fmt_epoch "$((NOW_EPOCH - $1 * 86400))" +%Y-%m-%d; }
count_lines() { awk 'NF' | wc -l | tr -d ' '; }
# GNU timeout is not on a stock Mac; without it the command runs unbounded.
to() { if command -v timeout >/dev/null 2>&1; then timeout "$GH_TIMEOUT" "$@"; else "$@"; fi; }
ghq() { to gh "$@" 2>/dev/null; }

# ---- gauges -------------------------------------------------------------
# Each g_<name> prints one number and returns 0, or returns non-zero when the
# evidence cannot be read. The table maps it to a story and a target.
# name|story|unit|direction|target   (direction: up = higher is better; story "all" = the whole suite)
GAUGES='stories_green|all|stories|up|23
undo_tags_on_origin|S01|repos|up|4
eval_only_commits_28d|S02|commits|down|1
goals_zero_skill_edits_28d|S02|goals|up|1
upkeep_weeks_reported|S03|weeks|up|12
net_upkeep_pct_of_baseline|S04|pct|down|25
prs_merged_14d|S05|prs|up|1
prs_14d_closing_issue_pct|S05|pct|up|100
prs_14d_two_judges_pct|S05|pct|up|100
tasks_md_files_in_tooling|S06|files|down|0
open_task_issues|S06|issues|down|0
task_issues_missing_fields|S06|issues|down|0
apps_with_npm_tasks_md|S07|apps|down|0
apps_on_issues|S07|apps|up|3
agentbrew_hook_brew_installed|S08|bool|up|1
npm_packages_deprecated|S09|packages|up|5
claude_hook_commands|S10|commands|down|0
claude_hook_commands_native|S10|commands|up|0
skills_missing_outside_claude|S11|skills|down|0
sync_delegates_left|S12|files|down|0
launchagents_installed|S13|plists|down|0
ollama_launchagents_ours|S14|plists|down|0
careerbrew_py_files|S15|files|down|0
job_search_parity_pass|S16|features|up|0
upstream_contributions_merged|S17|prs|up|4
core_rows_old_path_left|S18|rows|down|0
plan_files_in_repos|S19|files|down|0
plan_issues|S19|issues|up|2
daily_report_age_h|S20|hours|down|24
owner_minutes_week_4w|S21|minutes|down|230
agent_envs_passing|S22|agents|up|7
restore_rehearsal_age_days|S23|days|down|30
prs_merged_7d|health|prs|up|0
pr_lead_time_median_h|health|hours|down|24
main_ci_success_pct|health|pct|up|95
commits_7d_human|health|commits|down|0
open_prs_older_7d|health|prs|down|0
reverted_merges_14d_pct|health|pct|down|2
ci_minutes_per_merge_7d|health|minutes|down|0
owner_decisions_open|health|decisions|down|0'

g_stories_green() { [ -r "$RESULTS" ] && awk -F'\t' 'NR > 1 && $2 == "green"' "$RESULTS" | count_lines; }
g_undo_tags_on_origin() {
  local r n=0 ok=0
  for r in "${TOOL_REPOS[@]}"; do
    [ -d "$r/.git" ] || [ -f "$r/.git" ] || continue
    ok=1
    to git -C "$r" ls-remote --exit-code --tags origin refs/tags/pre-revamp-2026-12 >/dev/null 2>&1 && n=$((n + 1))
  done
  [ "$ok" = 1 ] && echo "$n"
}
g_eval_only_commits_28d() {
  # The worst skill-week: most eval-only commits to one skill in one ISO week (S02 allows 1).
  need_repo "$AGENTBREW" 2>/dev/null || return 1
  git -C "$AGENTBREW" log "$GIT_REF" --since="$(days_ago 28)" --date=format:%G-W%V --format='@%cd %H' --name-only 2>/dev/null | awk '
    function flush() { if (h != "" && all && files == 1) n[wk " " skill]++ }
    /^@/ { flush(); split(substr($0, 2), a, " "); wk = a[1]; h = a[2]; all = 1; files = 0; skill = ""; next }
    NF { files++; if ($0 ~ /evals\/evals\.json$/) { skill = $0; sub(/\/evals\/evals\.json$/, "", skill) } else all = 0 }
    END { flush(); m = 0; for (k in n) if (n[k] > m) m = n[k]; print m }' | {
    read -r m; echo "$m"; }
}
g_goals_zero_skill_edits_28d() {
  [ -r "$GOAL_LOG" ] || return 1
  jq -s --arg since "$(days_ago 28)" '[.[] | select((.date // .ended // "") >= $since and (.skill_edits // -1) == 0 and ((.result // "") | test("^met")))] | length' "$GOAL_LOG" 2>/dev/null
}
upkeep_json() { command -v upkeep-report >/dev/null 2>&1 && upkeep-report --json 2>/dev/null; }
g_upkeep_weeks_reported() { upkeep_json | jq -e '[.weeks[]? | select(.complete == true)] | length'; }
g_net_upkeep_pct_of_baseline() {
  # Baseline = the 8 weeks that end on or before first_rule_change (top level), as in
  # helpers WEEK_WINDOWS_JQ; current = the latest 4 weeks that start on or after it.
  upkeep_json | jq -e '
    def day: strptime("%Y-%m-%d") | mktime;
    (.first_rule_change | day) as $cut
    | (.weeks | map(select(.complete == true)) | sort_by(.start)) as $w
    | ([$w[] | select((.start | day) + 604800 <= $cut)] | .[-8:]) as $b
    | ([$w[] | select((.start | day) >= $cut)] | .[-4:]) as $c
    | (($b | map(.gross - .bot) | add) / 2) as $base
    | if ($b | length) == 8 and ($c | length) == 4 and $base > 0 then (($c | map(.gross - .bot) | add) * 100 / $base | floor) else error("no baseline") end'
}
merged_prs_json() {
  local r out='[]' page
  for r in "${GH_REPOS[@]}"; do
    page="$(ghq pr list -R "$r" --state merged --search "merged:>=$(days_ago "$1")" --limit 200 \
      --json number,body,createdAt,mergedAt,closingIssuesReferences)" || return 1
    out="$(jq -c --argjson a "$out" '$a + .' <<<"$page")" || return 1
  done
  printf '%s' "$out"
}
g_prs_merged_14d() { merged_prs_json 14 | jq -e 'length'; }
g_prs_merged_7d() { merged_prs_json 7 | jq -e 'length'; }
g_prs_14d_closing_issue_pct() {
  merged_prs_json 14 | jq -e 'if length == 0 then error("none") else ([.[] | select((.closingIssuesReferences | length) > 0)] | length) * 100 / length | floor end'
}
g_prs_14d_two_judges_pct() {
  merged_prs_json 14 | jq -e 'if length == 0 then error("none") else
    ([.[] | [(.body // "") | scan("Judge: *([A-Za-z0-9_.-]+)[^\\n]*?Score: *([0-9]+)/10") | select((.[1] | tonumber) >= 8) | .[0]] | unique | select(length >= 2)] | length) * 100 / length | floor end'
}
g_pr_lead_time_median_h() {
  merged_prs_json 14 | jq -e 'if length == 0 then error("none") else
    [.[] | ((.mergedAt | fromdate) - (.createdAt | fromdate)) / 3600] | sort | .[(length / 2 | floor)] | floor end'
}
g_tasks_md_files_in_tooling() {
  local r n=0
  for r in "${TOOL_REPOS[@]}"; do
    need_repo "$r" 2>/dev/null || return 1
    git -C "$r" ls-tree -r --name-only "$GIT_REF" 2>/dev/null | grep -qx 'TASKS.md' && n=$((n + 1))
  done
  echo "$n"
}
open_task_issues_json() {
  local r out='[]' page
  for r in "${GH_REPOS[@]}"; do
    page="$(ghq issue list -R "$r" --state open --label tasks.md --limit "$GH_LIMIT" --json body)" || return 1
    out="$(jq -c --argjson a "$out" '$a + .' <<<"$page")" || return 1
  done
  printf '%s' "$out"
}
g_open_task_issues() { open_task_issues_json | jq -e 'length'; }
g_task_issues_missing_fields() {
  open_task_issues_json | jq -e '[.[] | (.body // "") as $b
    | select(["Hypothesis", "Measurement", "Success", "Pivot", "Anchor"]
      | map(. as $f | $b | test("\\*{0,2}" + $f + ":?\\*{0,2}:? *\\S")) | all | not)] | length'
}
g_apps_with_npm_tasks_md() {
  local a n=0 seen=0
  for a in "${TASKS_APPS[@]}"; do
    [ -d "$APPS/$a" ] || continue
    seen=1
    grep -qE '"@tasks-md/|"tasks-md"' "$APPS/$a/package.json" 2>/dev/null && n=$((n + 1))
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
claude_hook_cmds() { jq -r '[.hooks // {} | .. | objects | select(has("command")) | .command] | .[]' "$HOME_DIR/.claude/settings.json" 2>/dev/null; }
g_claude_hook_commands() { [ -r "$HOME_DIR/.claude/settings.json" ] || return 1; claude_hook_cmds | count_lines; }
g_claude_hook_commands_native() { [ -r "$HOME_DIR/.claude/settings.json" ] || return 1; claude_hook_cmds | grep -c 'agentbrew-hook' || true; }
g_skills_missing_outside_claude() {
  local d s n=0
  [ -d "$HOME_DIR/.claude/skills" ] || return 1
  for s in "$HOME_DIR"/.claude/skills/*/; do
    s="$(basename "$s")"
    for d in .codex/skills .config/opencode/skills .agents/skills; do
      [ -e "$HOME_DIR/$d/$s" ] || { n=$((n + 1)); break; }
    done
  done
  echo "$n"
}
g_sync_delegates_left() {
  need_repo "$AGENTBREW" 2>/dev/null || return 1
  git -C "$AGENTBREW" ls-tree -r --name-only "$GIT_REF" -- src/sync 2>/dev/null | grep -cE -- '-delegate\.ts$' || true
}
g_launchagents_installed() { [ -d "$HOME_DIR/Library/LaunchAgents" ] || return 1; find "$HOME_DIR/Library/LaunchAgents" -maxdepth 1 -name '*.plist' | count_lines; }
g_ollama_launchagents_ours() {
  [ -d "$HOME_DIR/Library/LaunchAgents" ] || return 1
  find "$HOME_DIR/Library/LaunchAgents" -maxdepth 1 -iname '*ollama*.plist' ! -name 'com.electron.ollama*' | count_lines
}
g_careerbrew_py_files() { need_repo "$CAREERBREW" 2>/dev/null || return 1; git -C "$CAREERBREW" ls-tree -r --name-only "$GIT_REF" 2>/dev/null | grep -c '\.py$' || true; }
g_job_search_parity_pass() {
  local rec="${REVAMP_PARITY_RECORD:-$CAREERBREW/docs/job-search-parity.tsv}"
  [ -r "$rec" ] || { echo 0; return 0; }
  awk -F'\t' '$2 == "pass"' "$rec" | count_lines
}
g_upstream_contributions_merged() {
  local id repo rx m n=0
  [ -r "$CONTRIBUTIONS" ] || return 1
  while IFS=$'\t' read -r id repo rx; do
    [ "$id" = id ] && continue
    m="$(ghq pr list -R "$repo" --author fyodoriv --state merged --search "$rx in:title,body" --json number --jq length)" || return 1
    [ "${m:-0}" -gt 0 ] && n=$((n + 1))
  done <"$CONTRIBUTIONS"
  echo "$n"
}
g_core_rows_old_path_left() {
  [ -r "$MANIFEST" ] || return 1
  local n=0 id repo path kind
  while IFS=$'\t' read -r id _ repo path _ _ kind _; do
    [ "$id" = id ] || [ "$kind" != core ] || [ "$path" = - ] && continue
    [ -e "$APPS/$repo/$path" ] && n=$((n + 1))
  done <"$MANIFEST"
  echo "$n"
}
g_plan_files_in_repos() {
  local r n=0
  for r in "$AGENTBREW" "$DOTFILES"; do
    need_repo "$r" 2>/dev/null || return 1
    n=$((n + $(git -C "$r" ls-tree -r --name-only "$GIT_REF" -- docs/plans 2>/dev/null | count_lines)))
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
g_main_ci_success_pct() {
  local r out='[]' page
  for r in "${GH_REPOS[@]}"; do
    page="$(ghq run list -R "$r" --branch main --limit 20 --json conclusion,status)" || return 1
    out="$(jq -c --argjson a "$out" '$a + .' <<<"$page")" || return 1
  done
  jq -e '[.[] | select(.status == "completed" and (.conclusion == "success" or .conclusion == "failure"))]
    | if length == 0 then error("none") else (map(select(.conclusion == "success")) | length) * 100 / length | floor end' <<<"$out"
}
g_commits_7d_human() {
  local r n=0
  for r in "${TOOL_REPOS[@]}"; do
    need_repo "$r" 2>/dev/null || return 1
    n=$((n + $(git -C "$r" log "$GIT_REF" --since="$(days_ago 7)" --format='%an' 2>/dev/null | grep -vc '\[bot\]' || true)))
  done
  echo "$n"
}

g_apps_on_issues() {
  local a n=0 seen=0
  for a in "${TASKS_APPS[@]}"; do
    need_repo "$APPS/$a" 2>/dev/null || return 1
    seen=1
    git -C "$APPS/$a" ls-files --error-unmatch TASKS.md >/dev/null 2>&1 && continue
    [ "$(app_backend "$APPS/$a")" = github-issues ] && n=$((n + 1))
  done
  [ "$seen" = 1 ] && echo "$n"
}
g_daily_report_age_h() {
  [ -r "$DAILY_REPORT" ] || return 1
  local h; h="$(age_hours "$(jq -r '.published // ""' "$DAILY_REPORT" 2>/dev/null)")" || return 1
  [[ "$h" =~ ^[0-9]+$ ]] && echo "$h"
}
g_owner_minutes_week_4w() { owner_minutes_mean; }
g_agent_envs_passing() { [ -r "$AGENT_MATRIX" ] || return 1; agent_envs_passing; }
g_restore_rehearsal_age_days() { restore_rehearsal_age; }
g_open_prs_older_7d() {
  local r n=0 c
  for r in "${GH_REPOS[@]}"; do
    c="$(ghq pr list -R "$r" --state open --limit "$GH_LIMIT" --json createdAt \
      --jq "[.[] | select((.createdAt | fromdate) < $((NOW_EPOCH - 7 * 86400)))] | length")" || return 1
    n=$((n + c))
  done
  echo "$n"
}
g_reverted_merges_14d_pct() {
  # Revert commits on the default branch per merged PR, 14 days (DORA change failure proxy).
  local r n=0 m
  for r in "${TOOL_REPOS[@]}"; do
    need_repo "$r" 2>/dev/null || return 1
    git -C "$r" rev-parse --verify -q "$GIT_REF" >/dev/null || return 1
    n=$((n + $(git -C "$r" log "$GIT_REF" --since="$(days_ago 14)" --format='%s' 2>/dev/null | grep -c '^Revert ' || true)))
  done
  m="$(g_prs_merged_14d)" || return 1
  [ "${m:-0}" -gt 0 ] || return 1
  echo $((n * 100 / m))
}
g_ci_minutes_per_merge_7d() {
  # Wall minutes of every workflow run created in 7 days (retries included) per merged PR.
  local r out='[]' page m
  for r in "${GH_REPOS[@]}"; do
    page="$(ghq run list -R "$r" --created ">=$(days_ago 7)" --limit "$GH_LIMIT" --json startedAt,updatedAt,status)" || return 1
    out="$(jq -c --argjson a "$out" '$a + .' <<<"$page")" || return 1
  done
  m="$(g_prs_merged_7d)" || return 1
  [ "${m:-0}" -gt 0 ] || return 1
  jq -e --argjson m "$m" '[.[] | select(.status == "completed") | ((.updatedAt | fromdate) - (.startedAt | fromdate)) / 60]
    | if length == 0 then error("no completed runs") else add / $m | floor end' <<<"$out"
}
g_owner_decisions_open() {
  # Rows in decisions.tsv still waiting on the owner (source starts with "pending").
  [ -r "$DECISIONS" ] || return 1
  awk -F'\t' 'NR > 1 && $3 ~ /^pending/' "$DECISIONS" | count_lines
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
  if ! [[ "$last" =~ ^[0-9]+$ ]]; then echo "revamp metrics: never sent; run: bash revamp/run.sh && bash revamp/metrics.sh"; return 1; fi
  local age=$(((NOW_EPOCH - last) / 86400))
  echo "revamp metrics: last sent $(fmt_epoch "$last" '+%Y-%m-%d %H:%M UTC') ($age days ago)"
  [ "$age" -lt "$days" ] || { echo "due: run bash revamp/run.sh && bash revamp/metrics.sh, then read the dashboard"; return 1; }
}

main() {
  local dry=0 results="$here/last-run.tsv" out=""
  while [ $# -gt 0 ]; do
    case "$1" in
      due) shift; cmd_due "$@"; return ;;
      --dry-run) dry=1 ;;
      --results) results="$2"; shift ;;
      --out) out="$2"; shift ;;
      *) echo "metrics.sh: unknown argument $1" >&2; return 64 ;;
    esac
    shift
  done
  RESULTS="$results"
  [ -r "$results" ] || { echo "metrics.sh: no results file $results; run revamp/run.sh first" >&2; return 2; }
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
  local story status
  while IFS=$'\t' read -r story status _; do
    [ "$story" = story ] && continue
    jq -c --arg s "$story" --arg st "$status" '. + {event: "revamp.story"} | .properties += {story: $s, status: $st, green: ($st == "green")}' <<<"$base" >>"$raw"
  done <"$results"

  local name sid unit dir target v
  while IFS='|' read -r name sid unit dir target; do
    if v="$("g_$name" 2>/dev/null)" && [[ "$v" =~ ^-?[0-9]+(\.[0-9]+)?$ ]]; then
      jq -c --arg n "$name" --arg s "$sid" --arg u "$unit" --arg dr "$dir" --argjson t "$target" --argjson v "$v" \
        '. + {event: "revamp.gauge"} | .properties += {story: $s, name: $n, value: $v, unit: $u, direction: $dr, target: $t, readable: true}' <<<"$base" >>"$raw"
    else
      jq -c --arg n "$name" --arg s "$sid" --arg u "$unit" --arg dr "$dir" --argjson t "$target" \
        '. + {event: "revamp.gauge"} | .properties += {story: $s, name: $n, unit: $u, direction: $dr, target: $t, readable: false}' <<<"$base" >>"$raw"
    fi
  done <<<"${REVAMP_GAUGES:-$GAUGES}"

  jq -c "$PRIVACY_FILTER" "$raw" >"$out"
  local before after
  before="$(count_lines <"$raw")"; after="$(count_lines <"$out")"
  rm -f "$raw"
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
  echo "metrics.sh: sent $after events (HTTP 200); run_id $run_id"
}

[ "${REVAMP_METRICS_LIB:-0}" = 1 ] || main "$@"
