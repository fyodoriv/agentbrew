#!/usr/bin/env bash
# shellcheck disable=SC2016
# SC2016: jq programs and HogQL are single-quoted on purpose.
# Build the "Tooling revamp" PostHog dashboard from the gauge table in
# metrics.sh and the theories in METRICS.md, so tiles never drift from what is sent.
#
#   posthog-dashboard.sh tiles      print the tile definitions (JSON); posthog-tiles.json is this output
#   posthog-dashboard.sh apply      create or update the dashboard and every tile (idempotent, by tile name)
#   posthog-dashboard.sh check      run every tile's query and print rows per tile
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

gauge_rows() { sed -n "/^GAUGES='/,/'\$/p" "$here/metrics.sh" | sed "s/^GAUGES='//; s/'\$//"; }

# METRICS.md theory rows as JSON: {S01: {theory, success, pivot}, ...}
theories() {
  awk -F' \\| ' '/^\| S[0-9]+ \|/ { s = $1; sub(/^\| /, "", s); gsub(/`/, "", $4); gsub(/`/, "", $5); sub(/ *\|$/, "", $5)
      printf "%s\t%s\t%s\t%s\n", s, $2, $4, $5 }' "$here/METRICS.md" \
    | jq -R -s 'split("\n") | map(select(length > 0) | split("\t") | {key: .[0], value: {theory: .[1], success: .[2], pivot: .[3]}}) | from_entries'
}
titles() {
  awk -F' \\| ' '/^\| S[0-9]+ \|/ { s = $1; sub(/^\| /, "", s); gsub(/`/, "", $2); print s "\t" $2 }' "$here/STORIES.md" \
    | jq -R -s 'split("\n") | map(select(length > 0) | split("\t") | {key: .[0], value: .[1]}) | from_entries'
}

trend() { # name custom series... -> InsightVizNode JSON; each series: gauge name
  jq -n --arg days "-${DAYS}d" --args '{kind: "InsightVizNode", source: {kind: "TrendsQuery", interval: "day",
    dateRange: {date_from: $days},
    series: [$ARGS.positional[] | {kind: "EventsNode", event: "revamp.gauge", custom_name: ., math: "max", math_property: "value",
      properties: [{key: "name", value: [.], operator: "exact", type: "event"}]}],
    trendsFilter: {display: "ActionsLineGraph", showValuesOnSeries: true}}}' "$@"
}
table() { # HogQL -> DataTableNode JSON
  jq -n --arg q "$1" '{kind: "DataTableNode", source: {kind: "HogQLQuery", query: $q}}'
}

cmd_tiles() {
  local th ti rows
  th="$(theories)"; ti="$(titles)"; rows="$(gauge_rows)"
  {
    jq -n --argjson q "$(trend stories_green)" '{name: "Revamp: stories green (of 19)", order: 0,
      description: "How many of the 19 end-state stories pass, per day (max of the day'"'"'s runs). Target 19. Source: revamp.gauge stories_green from revamp/metrics.sh.", query: $q}'
    jq -n --argjson q "$(table "SELECT properties.story AS story, argMax(properties.status, timestamp) AS status, max(timestamp) AS last_run, argMax(properties.suite_rev, timestamp) AS suite_rev FROM events WHERE event = 'revamp.story' AND timestamp > now() - INTERVAL $DAYS DAY GROUP BY story ORDER BY story")" \
      '{name: "Revamp: latest status per story", order: 1, description: "The latest run'"'"'s status of each story (green, red, incomplete). Reasons stay local in revamp/last-run.tsv.", query: $q}'
    jq -n --argjson q "$(table "SELECT properties.story AS story, properties.name AS gauge, argMax(properties.value, timestamp) AS latest, argMax(properties.target, timestamp) AS target, argMax(properties.direction, timestamp) AS better, argMax(properties.readable, timestamp) AS readable, max(timestamp) AS last_run FROM events WHERE event = 'revamp.gauge' AND timestamp > now() - INTERVAL $DAYS DAY GROUP BY story, gauge ORDER BY story, gauge")" \
      '{name: "Revamp: latest value per gauge", order: 2, description: "Latest value of every gauge with its target. better = up means higher is better. readable = false means the evidence could not be read on that run; no value is shown then, never 0.", query: $q}'
    local s i=3 names
    while read -r s; do
      # shellcheck disable=SC2207
      names=($(awk -F'|' -v s="$s" '$2 == s { print $1 }' <<<"$rows"))
      jq -n --arg s "$s" --argjson th "$th" --argjson ti "$ti" --argjson q "$(trend "${names[@]}")" --argjson o "$i" \
        '{name: ("Revamp " + $s + ": " + ($ti[$s] // $s)), order: $o, query: $q,
          description: ("Theory: we believe " + ($th[$s].theory // "?") + ". Success: " + ($th[$s].success // "?") + ". Pivot: " + ($th[$s].pivot // "?") + ". See revamp/METRICS.md.")}'
      i=$((i + 1))
    done < <(cut -d'|' -f2 <<<"$rows" | grep -E '^S[0-9]+$' | sort -u -V)
    local name unit dir target
    while IFS='|' read -r name s unit dir target; do
      [ "$s" = health ] || continue
      jq -n --arg n "$name" --arg u "$unit" --arg d "$dir" --arg t "$target" --argjson q "$(trend "$name")" --argjson o "$i" \
        '{name: ("Revamp health: " + $n), order: $o, query: $q,
          description: ("Repo health gauge, unit " + $u + ", " + (if $d == "up" then "higher" else "lower" end) + " is better, target " + $t + ". See revamp/METRICS.md, Repo health.")}'
      i=$((i + 1))
    done <<<"$rows"
  } | jq -s '{dashboard: "Tooling revamp", tag: "revamp", tiles: .}'
}

key() {
  local k="${POSTHOG_PERSONAL_KEY:-}"
  [ -n "$k" ] || k="$(security find-generic-password -s agentbrew -a posthog_personal_key -w 2>/dev/null)"
  [[ "$k" =~ ^phx_[A-Za-z0-9_]{20,}$ ]] || { echo "posthog-dashboard.sh: no personal key (phx_...) in POSTHOG_PERSONAL_KEY or the Keychain (service agentbrew, account posthog_personal_key)" >&2; return 1; }
  printf '%s' "$k"
}
api() { # method path [json-body]
  local m="$1" p="$2"; shift 2
  curl -sS --max-time 120 -X "$m" -H "Authorization: Bearer $K" -H 'Content-Type: application/json' \
    "$API/api/projects/$PROJECT$p" "$@"
}

cmd_apply() {
  K="$(key)" || return 1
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
  local existing n body id resp
  existing="$(api GET "/insights/?limit=500&saved=true&dashboards=$dash_id" | jq -c '[.results[]? | {id, name}]')"
  n="$(jq '.tiles | length' <<<"$defs")"
  for i in $(seq 0 $((n - 1))); do
    body="$(jq -c --argjson i "$i" --argjson d "$dash_id" --arg t "$TAG" '.tiles[$i] | {name, description, query, tags: [$t], dashboards: [$d], saved: true}' <<<"$defs")"
    id="$(jq -r --arg n "$(jq -r .name <<<"$body")" '[.[] | select(.name == $n)][0].id // empty' <<<"$existing")"
    if [ -n "$id" ]; then resp="$(api PATCH "/insights/$id/" --data-binary "$body")"; else resp="$(api POST /insights/ --data-binary "$body")"; fi
    jq -e '.id' >/dev/null <<<"$resp" || { echo "posthog-dashboard.sh: tile failed: $(jq -r .name <<<"$body"): $(jq -c '{type, code, detail}' <<<"$resp" 2>/dev/null | cut -c1-300)" >&2; return 3; }
    echo "$( [ -n "$id" ] && echo updated || echo created ) tile $(jq -r .id <<<"$resp"): $(jq -r .name <<<"$body")"
  done
  echo "dashboard: $API/project/$PROJECT/dashboard/$dash_id"
}

cmd_check() {
  K="$(key)" || return 1
  local defs n q resp rows name
  defs="$(cmd_tiles)"
  n="$(jq '.tiles | length' <<<"$defs")"
  for i in $(seq 0 $((n - 1))); do
    name="$(jq -r --argjson i "$i" '.tiles[$i].name' <<<"$defs")"
    q="$(jq -c --argjson i "$i" '{query: .tiles[$i].query.source}' <<<"$defs")"
    resp="$(api POST /query/ --data-binary "$q")"
    rows="$(jq -r 'if .results == null then "error: " + ((.detail // .error // "no results") | tostring | .[0:120])
      elif (.results | type) == "array" and (.results[0] | type) == "object" and (.results[0] | has("data"))
        then ([.results[] | .data | map(select(. != 0)) | length] | add | tostring) + " days with data, latest " + ([.results[] | (.data | last | tostring)] | join(","))
      else (.results | length | tostring) + " rows" end' <<<"$resp")"
    printf '%s\t%s\n' "$name" "$rows"
  done
}

case "${1:-}" in
  tiles) cmd_tiles ;;
  apply) cmd_apply ;;
  check) cmd_check ;;
  *) echo "usage: posthog-dashboard.sh tiles|apply|check" >&2; exit 64 ;;
esac
