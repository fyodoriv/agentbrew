#!/usr/bin/env bash
# shellcheck disable=SC2016
# SC2016: jq programs and HogQL are single-quoted on purpose.
# Build the "Tooling revamp" PostHog dashboard from the gauge table in
# metrics.sh and the theories in METRICS.md, so tiles never drift from what is sent.
#
#   posthog-dashboard.sh tiles      print the tile definitions (JSON); posthog-tiles.json is this output
#   posthog-dashboard.sh apply      create or update the dashboard and every tile (idempotent, by tile name)
#   posthog-dashboard.sh check [--run rNNN]   run every tile's query and print rows per tile;
#                                   exit 4 on a failed or empty tile, a saved dashboard whose tiles
#                                   differ from these definitions, an unreadable agent-effort gauge,
#                                   or a run whose PostHog rows differ
#                                   from metrics.sh's local copy of that send (metrics-last-sent.jsonl)
#                                   or that came from a dirty or unknown suite revision
#
# apply and check need the owner's personal API key (phx_...), read from
# POSTHOG_PERSONAL_KEY or the Keychain (service agentbrew, account
# posthog_personal_key). The key is never printed. Project: REVAMP_POSTHOG_PROJECT (default 322071).
set -u
here="$(cd "$(dirname "$0")" && pwd)"
API="${REVAMP_POSTHOG_API:-https://eu.posthog.com}"
PROJECT="${REVAMP_POSTHOG_PROJECT:-322071}"
DASH_NAME="Tooling revamp"
TAG="revamp"
DAYS="${REVAMP_TILE_DAYS:-180}"

# Plain label of every gauge in metrics.sh, shown on tiles instead of the raw gauge name.
LABELS='stories_green|Stories green
undo_tags_on_origin|Repos with an undo tag on GitHub
eval_only_commits_28d|Eval-only commits, worst skill-week
goals_zero_skill_edits_28d|Goals with no skill edit, 28 days
upkeep_weeks_reported|Weeks with an upkeep report
net_upkeep_pct_of_baseline|Upkeep, % of the start level
prs_merged_14d|PRs merged, 14 days
prs_14d_closing_issue_pct|PRs that close an issue, %
prs_14d_reviewed_pct|PRs with the saved reviews, %
tasks_md_files_in_tooling|TASKS.md files left in tooling
open_task_issues|Open task issues
task_issues_missing_fields|Task issues missing a field
apps_with_npm_tasks_md|Apps still on the npm tasks.md
apps_on_issues|Apps with tasks in GitHub Issues
agentbrew_hook_brew_installed|Hook tool installed by brew (1 = yes)
npm_packages_deprecated|Old npm packages marked deprecated
claude_hook_commands|Claude hooks run by our scripts
claude_hook_commands_native|Claude hooks run natively
skills_missing_outside_claude|Skills missing in other agents
sync_delegates_left|Sync delegate files left
launchagents_installed|Background jobs (LaunchAgents) installed
ollama_launchagents_ours|Our Ollama background jobs
careerbrew_py_files|careerbrew Python files left
job_search_parity_pass|Job-search features at parity
upstream_contributions_merged|Fixes merged upstream
core_rows_old_path_left|Core rows left to move off the old path
plan_files_in_repos|Plan files kept in repos
plan_issues|Plans kept as issues
daily_report_age_h|Daily report age, hours
owner_minutes_week_4w|Your minutes a week, 4-week mean
agent_envs_passing|Agents with a recent pass
restore_rehearsal_age_days|Days since restore rehearsal
career_ops_pin_ok|career-ops pin includes the location fix (1 = yes)
worker_hosts_active|Hosts with a worker on plan tasks (of 3)
dashboard_gauges|Plan lines that read a dashboard or the board
usage_gaps_open|Open usage gaps
refused_calls_pct|Tool calls refused by a hook, %
queue_wait_p95_s|Heavy-run queue wait, 95th percentile, seconds
overload_samples_pct|Samples with the Mac overloaded, %
board_uses|Real uses of the message board
skill_gain_points|Skill gain, points (whole cases)
prs_merged_7d|PRs merged per week
pr_lead_time_median_h|PR lead time, median hours
main_ci_success_pct|Main-branch CI pass rate, %
change_fail_rate_7d_pct|DORA change fail rate, % (7 days)
main_breaks_7d|Separate main-branch breaks, 7 days
commits_7d_human|Commits per week
open_prs_older_7d|Open PRs older than a week
ci_runner_min_per_merge_7d|CI runner minutes per merged PR
agent_hours_per_merge_7d|Agent hours per merged PR
owner_decisions_open|Decisions waiting on you
owner_decisions_overdue|Decisions past their due date
upkeep_baseline_weeks|Baseline weeks before the first rule (of 8)
daily_report_late_7d|Missed daily report slots, 7 days
hook_false_blocks_7d|Hook false blocks, 7 days'
labels_json() { jq -R -s 'split("\n") | map(select(length > 0) | split("|") | {key: .[0], value: .[1]}) | from_entries' <<<"$LABELS"; }
LBL="$(labels_json)"

gauge_rows() { sed -n "/^GAUGES='/,/'\$/p" "$here/metrics.sh" | sed "s/^GAUGES='//; s/'\$//"; }

# METRICS.md story rows (Story | Theory | Gauge | Baseline | Success | Pivot) as JSON:
# {S01: {theory, success, pivot, success_short, pivot_short}, ...}. A story with several
# gauges has one row per gauge and its theory on the first row; its cells join as
# "gauge cell; gauge cell". The short form keeps each cell up to its first colon (the
# number and when it applies), for a tile description over PostHog's 400 characters.
theories() {
  awk -F'|' '/^\| S[0-9]+ \|/ { for (i = 2; i <= 7; i++) { gsub(/`/, "", $i); gsub(/^ +| +$/, "", $i) }
      printf "%s\t%s\t%s\t%s\t%s\n", $2, $3, $4, $6, $7 }' "$here/METRICS.md" \
    | jq -R -s 'def short: sub(":.*$"; "");
      def cells(f): if length == 1 then .[0] | f else map((.gauge | split(" ")[0]) + " " + (. | f)) | join("; ") end;
      split("\n") | map(select(length > 0) | split("\t") | {s: .[0], theory: .[1], gauge: .[2], success: .[3], pivot: .[4]})
      | group_by(.s) | map({key: .[0].s, value: {theory: ([.[].theory | select(length > 0)][0] // "?"),
          success: cells(.success), pivot: cells(.pivot), success_short: cells(.success | short), pivot_short: cells(.pivot | short)}})
      | from_entries'
}
# story id, theories JSON -> the tile description: full cells, else short pivots, else short both.
story_description() {
  jq -r --arg s "$1" '.[$s] as $t | def d(su; pv): "Theory: we believe " + ($t.theory // "?") + ". Success: " + (su // "?") + ". Pivot: " + (pv // "?") + ". See revamp/METRICS.md.";
    [d($t.success; $t.pivot), d($t.success; $t.pivot_short), d($t.success_short; $t.pivot_short)] | (map(select(length <= 400))[0] // last)' <<<"$2"
}
# METRICS.md "Repo health" rows as JSON: {gauge: the written Success and Pivot rules}
health_rules() {
  awk -F' \\| ' '/^\| `[a-z0-9_]+` \|/ { n = $1; gsub(/[|` ]/, "", n); h = $4 ". Pivot: " $5; gsub(/`/, "", h); sub(/ *\|$/, "", h); print n "\t" h }' "$here/METRICS.md" \
    | jq -R -s 'split("\n") | map(select(length > 0) | split("\t") | {key: .[0], value: .[1]}) | from_entries'
}
titles() {
  awk -F' \\| ' '/^\| S[0-9]+ \|/ { s = $1; sub(/^\| /, "", s); gsub(/`/, "", $2); print s "\t" $2 }' "$here/STORIES.md" \
    | jq -R -s 'split("\n") | map(select(length > 0) | split("\t") | {key: .[0], value: .[1]}) | from_entries'
}

trend() { # gauge name... -> HogQL line chart, one column per gauge, one row per day.
  # A HogQL chart draws a real 0; PostHog's TrendsQuery shows "no matching events" for an all-zero series.
  # A day where a gauge was unreadable has no value (NULL), never 0.
  local cols
  cols="$(printf '%s\n' "$@" | jq -R -s -r 'split("\n") | map(select(length > 0) | "maxIf(toFloat(properties.value), properties.name = '"'"'" + . + "'"'"') AS " + .) | join(", ")')"
  jq -n --arg q "SELECT toDate(timestamp) AS day, $cols FROM events WHERE event = 'revamp.gauge' AND timestamp > now() - INTERVAL $DAYS DAY GROUP BY day ORDER BY day" --argjson lbl "$LBL" --args \
    '{kind: "DataVisualizationNode", source: {kind: "HogQLQuery", query: $q}, display: "ActionsLineGraph",
      chartSettings: {xAxis: {column: "day"}, yAxis: [$ARGS.positional[] | {column: ., settings: {formatting: {prefix: "", suffix: ""}, display: {label: ($lbl[.] // .)}}}]}}' "$@"
}
table() { # HogQL -> DataTableNode JSON
  jq -n --arg q "$1" '{kind: "DataTableNode", source: {kind: "HogQLQuery", query: $q}}'
}

cmd_tiles() {
  local th ti rows ns hr
  th="$(theories)"; ti="$(titles)"; rows="$(gauge_rows)"; hr="$(health_rules)"
  # The story count comes from STORIES.md, so the goal line, title and label always agree.
  ns="$(jq 'length' <<<"$ti")"
  {
    jq -n --argjson q "$(trend stories_green | jq --argjson n "$ns" '.chartSettings.goalLines = [{label: "Target: \($n)", value: $n}]')" --argjson n "$ns" '{name: "Revamp: stories green (of \($n))", order: 0,
      description: "How many of the \($n) end-state stories pass, per day (max of the day'"'"'s runs). Target \($n). Source: revamp.gauge stories_green from revamp/metrics.sh.", query: $q}'
    jq -n --argjson q "$(table "SELECT properties.story AS story, argMax(properties.status, timestamp) AS status, max(timestamp) AS last_run, argMax(properties.suite_rev, timestamp) AS suite_rev FROM events WHERE event = 'revamp.story' AND timestamp > now() - INTERVAL $DAYS DAY GROUP BY story ORDER BY story")" \
      '{name: "Revamp: latest status per story", order: 1, description: "The latest run'"'"'s status of each story (green, red, incomplete). Reasons stay local in revamp/last-run.tsv.", query: $q}'
    local names_arr labels_arr
    names_arr="$(jq -r '[keys_unsorted[] | "'"'"'" + . + "'"'"'"] | join(", ")' <<<"$LBL")"
    labels_arr="$(jq -r '[.[] | "'"'"'" + . + "'"'"'"] | join(", ")' <<<"$LBL")"
    jq -n --argjson q "$(table "SELECT properties.story AS story, transform(properties.name, [$names_arr], [$labels_arr], properties.name) AS gauge, if(argMax(properties.readable, timestamp) = 'true' OR argMax(properties.readable, timestamp) = '1', toString(argMax(properties.value, timestamp)), 'not readable yet') AS latest, argMax(properties.target, timestamp) AS target, if(argMax(properties.direction, timestamp) = 'up', 'higher', 'lower') AS better FROM events WHERE event = 'revamp.gauge' AND timestamp > now() - INTERVAL $DAYS DAY GROUP BY story, properties.name ORDER BY story, gauge")" \
      '{name: "Revamp: latest value per gauge", order: 2, description: "Latest value of every gauge, its numeric target, and whether higher or lower is better. \"not readable yet\" means the evidence could not be read on the last run; it is never shown as 0.", query: $q}'
    local s i=3 names query
    while read -r s; do
      # shellcheck disable=SC2207
      names=($(awk -F'|' -v s="$s" '$2 == s { print $1 }' <<<"$rows"))
      if [ "${#names[@]}" -gt 0 ]; then
        query="$(trend "${names[@]}")"
      else
        query="$(table "SELECT argMax(properties.status, timestamp) AS status, max(timestamp) AS last_run FROM events WHERE event = 'revamp.story' AND properties.story = '$s' AND timestamp > now() - INTERVAL $DAYS DAY")"
      fi
      jq -n --arg s "$s" --arg desc "$(story_description "$s" "$th")" --argjson ti "$ti" --argjson q "$query" --argjson o "$i" \
        '{name: ("Revamp " + $s + ": " + ($ti[$s] // $s)), order: $o, query: $q, description: $desc}'
      i=$((i + 1))
    done < <(jq -r 'keys[]' <<<"$ti")
    local name unit dir
    while IFS='|' read -r name s unit dir _; do
      [ "$s" = health ] || continue
      jq -n --arg n "$name" --argjson lbl "$LBL" --arg u "$unit" --arg d "$dir" --argjson hr "$hr" --argjson q "$(trend "$name")" --argjson o "$i" \
        '{name: ("Revamp health: " + ($lbl[$n] // $n)), order: $o, query: $q,
          description: ("Repo health gauge " + $n + ", unit " + $u + ", " + (if $d == "up" then "higher" else "lower" end) + " is better. Healthy: " + ($hr[$n] // "?") + ". See revamp/METRICS.md, Repo health.")}'
      i=$((i + 1))
    done <<<"$rows"
  } | jq -s '{dashboard: "Tooling revamp", tag: "revamp", tiles: .}'
}

# The key never sits in a shell variable or an argument, so a shell trace (bash -x) or a
# process list cannot show it: it flows from printenv or the Keychain through pipes only.
key_stream() {
  if [ -n "${POSTHOG_PERSONAL_KEY:+set}" ]; then printenv POSTHOG_PERSONAL_KEY
  else security find-generic-password -s agentbrew -a posthog_personal_key -w 2>/dev/null; fi
}
key_ok() {
  key_stream | grep -E '^phx_[A-Za-z0-9_]{20,}$' >/dev/null \
    || { echo "posthog-dashboard.sh: no personal key (phx_...) in POSTHOG_PERSONAL_KEY or the Keychain (service agentbrew, account posthog_personal_key)" >&2; return 1; }
}
api() { # method path [json-body]
  local m="$1" p="$2"; shift 2
  key_stream | sed 's/^/Authorization: Bearer /' \
    | curl -sS --max-time 120 -X "$m" -H @- -H 'Content-Type: application/json' \
      "$API/api/projects/$PROJECT$p" "$@"
}

cmd_apply() {
  key_ok || return 1
  local defs dash_id
  defs="$(cmd_tiles)"
  dash_id="$(api GET "/dashboards/?limit=200" | jq -r --arg n "$DASH_NAME" '[.results[]? | select(.name == $n and (.deleted | not))][0].id // empty')"
  if [ -z "$dash_id" ]; then
    dash_id="$(api POST /dashboards/ --data-binary "$(jq -nc --arg n "$DASH_NAME" --arg t "$TAG" '{name: $n, tags: [$t],
      description: "End-state stories of the tooling revamp and repo health. Sent by revamp/metrics.sh; theories in revamp/METRICS.md."}')" | jq -r '.id // empty')"
    [ -n "$dash_id" ] || { echo "posthog-dashboard.sh: could not create the dashboard" >&2; return 3; }
    echo "created dashboard $dash_id"
  else
    echo "dashboard $dash_id exists"
  fi
  local existing n body id resp extra del_fail=0
  # The insights list ignores a dashboards= filter, so match tiles by the dashboard ids each insight lists.
  existing="$(api GET "/insights/?limit=500&saved=true&search=Revamp" \
    | jq -c --argjson d "$dash_id" '[.results[]? | select((.deleted | not) and ((.dashboards // []) | index($d))) | {id, name}] | sort_by(.id)')"
  [ -n "$existing" ] || { echo "posthog-dashboard.sh: could not list the dashboard's tiles" >&2; return 3; }
  n="$(jq '.tiles | length' <<<"$defs")"
  for i in $(seq 0 $((n - 1))); do
    body="$(jq -c --argjson i "$i" --argjson d "$dash_id" --arg t "$TAG" '.tiles[$i] | {name, description, query, tags: [$t], dashboards: [$d], saved: true}' <<<"$defs")"
    # Keep the newest tile of this name; earlier copies (from an older, non-idempotent run) are deleted.
    id="$(jq -r --arg n "$(jq -r .name <<<"$body")" '[.[] | select(.name == $n)] | last | .id // empty' <<<"$existing")"
    for extra in $(jq -r --arg n "$(jq -r .name <<<"$body")" '[.[] | select(.name == $n)] | .[:-1][] | .id' <<<"$existing"); do
      if api PATCH "/insights/$extra/" --data-binary '{"deleted": true}' | jq -e '.id' >/dev/null; then echo "deleted duplicate tile $extra"
      else echo "posthog-dashboard.sh: could not delete duplicate tile $extra" >&2; del_fail=$((del_fail + 1)); fi
    done
    if [ -n "$id" ]; then resp="$(api PATCH "/insights/$id/" --data-binary "$body")"; else resp="$(api POST /insights/ --data-binary "$body")"; fi
    jq -e '.id' >/dev/null <<<"$resp" || { echo "posthog-dashboard.sh: tile failed: $(jq -r .name <<<"$body"): $(jq -c '{type, code, detail}' <<<"$resp" 2>/dev/null | cut -c1-300)" >&2; return 3; }
    echo "$( [ -n "$id" ] && echo updated || echo created ) tile $(jq -r .id <<<"$resp"): $(jq -r .name <<<"$body")"
  done
  # Tiles whose name is no longer defined (a renamed tile) are deleted, so the dashboard holds only current tiles.
  for extra in $(jq -r --argjson defs "$defs" '($defs.tiles | map(.name)) as $keep | .[] | select(.name as $n | $keep | index($n) | not) | .id' <<<"$existing"); do
    if api PATCH "/insights/$extra/" --data-binary '{"deleted": true}' | jq -e '.id' >/dev/null; then echo "deleted old tile $extra"
    else echo "posthog-dashboard.sh: could not delete old tile $extra" >&2; del_fail=$((del_fail + 1)); fi
  done
  echo "dashboard: $API/project/$PROJECT/dashboard/$dash_id"
  [ "$del_fail" -eq 0 ] || { echo "posthog-dashboard.sh: $del_fail stale tiles are still on the dashboard" >&2; return 3; }
}

# check [--run rNNN]: run every tile's query and print rows per tile. It exits 4 when a
# tile query fails or returns no rows, and when the run (default: the last send, from
# metrics.sh's sync file) is missing a story or a gauge that metrics.sh sends.
cmd_check() {
  key_ok || return 1
  local defs n q resp rows name run fail=0 want_g want_s
  local last_sync="${REVAMP_LAST_SYNC:-${REVAMP_HOME:-$HOME}/.local/state/revamp/metrics-last-sync}"
  run="${1:-r$(cat "$last_sync" 2>/dev/null)}"
  [[ "$run" =~ ^r[0-9]+$ ]] || { echo "posthog-dashboard.sh: no run to check (send with metrics.sh first, or pass --run rNNN)" >&2; return 4; }
  defs="$(cmd_tiles)"
  n="$(jq '.tiles | length' <<<"$defs")"
  for i in $(seq 0 $((n - 1))); do
    name="$(jq -r --argjson i "$i" '.tiles[$i].name' <<<"$defs")"
    q="$(jq -c --argjson i "$i" '{query: .tiles[$i].query.source}' <<<"$defs")"
    resp="$(api POST /query/ --data-binary "$q")"
    jq -e '(.results | type) == "array" and (.results | length) > 0' >/dev/null 2>&1 <<<"$resp" || fail=$((fail + 1))
    rows="$(jq -r 'if .results == null then "error: " + ((.detail // .error // "no results") | tostring | .[0:120])
      elif (.results | type) == "array" and (.results[0] | type) == "object" and (.results[0] | has("data"))
        then ([.results[] | .data | map(select(. != 0)) | length] | add | tostring) + " non-zero days, latest " + ([.results[] | (.data | last | tostring)] | join(","))
      else (.results | length | tostring) + " rows" + (if (.results | length) > 0 and (.columns[0] == "day") then ", latest " + (.results | last | map(if . == null then "not-readable-yet" else tostring end) | join(" ")) + (if (.results | length) == 1 then " (1 day so far: no trend yet)" else "" end) else "" end) end' <<<"$resp")"
    printf '%s\t%s\n' "$name" "$rows"
  done
  # The saved dashboard must hold exactly these tiles, with these queries.
  local dash_id saved diff
  dash_id="$(api GET "/dashboards/?limit=200" | jq -r --arg n "$DASH_NAME" '[.results[]? | select(.name == $n and (.deleted | not))][0].id // empty')"
  saved="$( [ -n "$dash_id" ] && api GET "/dashboards/$dash_id/" | jq -c '[.tiles[]? | .insight | select(. != null and (.deleted | not)) | {name, q: (.query.source.query // null)}] | sort_by(.name)' 2>/dev/null)"
  if [ -z "$saved" ]; then echo "saved dashboard: could not be read"; fail=$((fail + 1))
  else
    diff="$(jq -r --argjson want "$(jq -c '[.tiles[] | {name, q: (.query.source.query // null)}] | sort_by(.name)' <<<"$defs")" \
      '. as $got | ([$want[] | select(. as $w | $got | index([$w]) | not) | .name] | map("missing or changed: " + .)) + ([$got[] | select(. as $g | $want | index([$g]) | not) | .name] | map("extra or changed: " + .)) | .[]' <<<"$saved")"
    if [ -n "$diff" ]; then printf 'saved dashboard: %s\n' "$diff" | head -5; fail=$((fail + 1)); else echo "saved dashboard $dash_id: all $(jq length <<<"$saved") tiles match"; fi
  fi
  # The run itself: PostHog must hold exactly what metrics.sh sent in that run, from a clean revision.
  local sent="${REVAMP_LAST_SENT:-$(dirname "$last_sync")/metrics-last-sent.jsonl}" local_rows ph_rows rev miss
  # One text form for both sides: PostHog returns 6.0 for a sent 6, and jq 1.7+ keeps a number's text.
  local num='def num: tostring as $s | ($s | tonumber? | . + 0 | tostring) // $s;'
  local_rows="$(jq -c --arg r "$run" "$num"'select(.properties.run_id == $r) | .properties
    | if has("name") then [.name, (if .readable then (.value | num) else "unreadable" end)] else [.story, .status] end' "$sent" 2>/dev/null | sort)"
  if [ -z "$local_rows" ]; then echo "run $run: no local record of this send in $sent"; fail=$((fail + 1))
  else
    rev="$(jq -r --arg r "$run" 'select(.properties.run_id == $r) | .properties.suite_rev' "$sent" | sort -u)"
    [[ "$rev" =~ ^[0-9a-f]{7,12}$ ]] || { echo "run $run: suite revision '$(printf '%s' "$rev" | paste -sd, -)' is dirty or unknown; a run counts only from a clean commit"; fail=$((fail + 1)); }
    resp="$(api POST /query/ --data-binary "$(jq -nc --arg r "$run" '{query: {kind: "HogQLQuery", query: ("SELECT if(event = '"'"'revamp.gauge'"'"', properties.name, properties.story), properties.value, properties.readable, properties.status, properties.suite_rev FROM events WHERE event IN ('"'"'revamp.gauge'"'"', '"'"'revamp.story'"'"') AND properties.run_id = '"'"'" + $r + "'"'"' AND timestamp > now() - INTERVAL 30 DAY")}}')")"
    ph_rows="$(jq -c "$num"'.results[]? | if (.[3] // "") != "" then [.[0], .[3]]
      elif ((.[2] | tostring) == "true" or (.[2] | tostring) == "1") then [.[0], (if .[1] == null then "null" else (.[1] | num) end)]
      else [.[0], "unreadable"] end' <<<"$resp" 2>/dev/null | sort)"
    if grep -Fxq '["agent_hours_per_merge_7d","unreadable"]' <<<"$ph_rows"; then
      echo "run $run: agent_hours_per_merge_7d is unreadable"
      fail=$((fail + 1))
    fi
    miss="$(comm -3 <(printf '%s\n' "$local_rows") <(printf '%s\n' "$ph_rows") | head -5 | tr -d '\t' | paste -sd ' ' -)"
    # Every row in PostHog must carry the sent revision, so a dirty or foreign run cannot pass.
    local ph_rev
    ph_rev="$(jq -r '.results[]? | .[4] // "" | tostring' <<<"$resp" 2>/dev/null | sort -u)"
    [ -z "$ph_rows" ] || [ "$ph_rev" = "$rev" ] \
      || { echo "run $run: PostHog suite revision '$(printf '%s' "$ph_rev" | sed 's/^$/missing/' | paste -sd, -)' differs from the sent '$(printf '%s' "$rev" | paste -sd, -)'"; fail=$((fail + 1)); }
    want_g="$(gauge_rows | cut -d'|' -f1 | sort)"
    want_s="$(titles | jq -r 'keys[]' | sort)"
    local absent
    absent="$(comm -23 <(printf '%s\n%s\n' "$want_g" "$want_s" | sort) <(jq -r '.[0]' <<<"$local_rows" | sort) | paste -sd ' ' -)"
    [ -z "$absent" ] || { echo "run $run: missing in the send: $absent"; fail=$((fail + 1)); }
    if [ -n "$miss" ]; then echo "run $run: PostHog differs from what was sent: $miss"; fail=$((fail + 1))
    else echo "run $run: all $(wc -l <<<"$local_rows" | tr -d ' ') sent gauges and stories match PostHog"; fi
  fi
  [ "$fail" -eq 0 ] || { echo "posthog-dashboard.sh: check failed ($fail problems)" >&2; return 4; }
}

case "${1:-}" in
  tiles) cmd_tiles ;;
  apply) cmd_apply ;;
  check) shift; [ "${1:-}" = --run ] && shift; cmd_check "${1:-}" ;;
  *) echo "usage: posthog-dashboard.sh tiles|apply|check" >&2; exit 64 ;;
esac
