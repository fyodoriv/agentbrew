#!/usr/bin/env bash
# shellcheck disable=SC2016
# SC2016: awk and python programs are single-quoted on purpose.
# Measure hook false blocks before each M6 port (#1675).
#
# A hook in its report-only week does not block. hooks/lib/verdict.sh logs each
# call it would have blocked as a `would-block` row in the hook decision log.
# The owner or a judge then marks each row: `right` (the block was correct) or
# `wrong` (a false block).
#
#   hook-false-blocks.sh start <hook> [--days N]   start the hook's report-only week today (UTC; default 7 days).
#                                                  The hook blocks again by itself the day after it ends.
#   hook-false-blocks.sh list [--hook <hook>]      the would-block rows with no mark: id, time, hook, session, reason
#   hook-false-blocks.sh mark <id> right|wrong [--by owner|judge:<name>]
#   hook-false-blocks.sh report                    one line per hook with a week (the default command)
#   hook-false-blocks.sh ready <hook>              exit 0 and print the count when the hook's week has ended
#                                                  and every row of it has a mark: the M6 port may start
#   hook-false-blocks.sh count                     the gauge hook_false_blocks_7d: rows marked wrong in the last 7 days
#
# Only rows from a real agent session (with a sessionId) count, as in `agentbrew metrics`.
# Row reasons can hold commands and paths. They stay on this Mac: only the count is sent.
#
# Files (each can be moved for a test):
#   REVAMP_HOOK_LOG          ~/.cache/agentbrew/hook-decisions.jsonl, and its rotated hook-decisions.<date>.jsonl
#   REVAMP_HOOK_REPORT_ONLY  ~/.config/agentbrew/hook-report-only.tsv   hook, since, until (verdict.sh reads it)
#   REVAMP_HOOK_MARKS        ~/.local/state/revamp/hook-block-marks.tsv  id, hook, mark, by, date (the last line per id decides)
#
# Exit codes: 0 ok; 1 not ready, or nothing to do; 2 the evidence cannot be
# read (a missing or malformed file, a row with no mark for `count`): never
# reported as 0; 64 bad argument.
set -u -o pipefail
here="$(cd "$(dirname "$0")" && pwd)"
HOME_DIR="${REVAMP_HOME:-$HOME}"
LOG="${REVAMP_HOOK_LOG:-$HOME_DIR/.cache/agentbrew/hook-decisions.jsonl}"
WEEKS="${REVAMP_HOOK_REPORT_ONLY:-$HOME_DIR/.config/agentbrew/hook-report-only.tsv}"
MARKS="${REVAMP_HOOK_MARKS:-$HOME_DIR/.local/state/revamp/hook-block-marks.tsv}"
HOOK_MANIFEST="${REVAMP_HOOK_MANIFEST:-$here/../hooks/manifest.yaml}"
NOW="${REVAMP_NOW_EPOCH:-$(date +%s)}"
WEEKS_HEADER=$'hook\tsince\tuntil'
MARKS_HEADER=$'id\thook\tmark\tby\tdate'

die() { echo "hook-false-blocks.sh: $1" >&2; exit "${2:-2}"; }
# UTC day of an epoch: BSD date takes -r, GNU date takes -d @.
day_of() { date -u -r "$1" +%Y-%m-%d 2>/dev/null || date -u -d "@$1" +%Y-%m-%d; }
TODAY="$(day_of "$NOW")" || die "cannot read the date"

# The newest row per hook: hook, since, until. Fails on a missing or malformed file.
weeks() {
  [ -f "$WEEKS" ] && [ -r "$WEEKS" ] || return 1
  awk -F'\t' -v header="$WEEKS_HEADER" '
    function day(s) { return s ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/ }
    NR == 1 { if ($0 != header) { bad = 1; exit }; next }
    NF != 3 || $1 !~ /^[a-z0-9][a-z0-9-]*$/ || !day($2) || !day($3) || $3 < $2 { bad = 1; exit }
    { if (!($1 in since)) order[++n] = $1; since[$1] = $2; till[$1] = $3 }
    END { if (bad || NR == 0) exit 1; for (i = 1; i <= n; i++) print order[i] "\t" since[order[i]] "\t" till[order[i]] }' "$WEEKS"
}

# The newest mark per row id: id, mark. No file means no marks; a malformed file fails.
marks() {
  [ -e "$MARKS" ] || return 0
  [ -f "$MARKS" ] && [ -r "$MARKS" ] || return 1
  awk -F'\t' -v header="$MARKS_HEADER" '
    NR == 1 { if ($0 != header) { bad = 1; exit }; next }
    NF != 5 || ($3 != "right" && $3 != "wrong") { bad = 1; exit }
    { mark[$1] = $3 }
    END { if (bad || NR == 0) exit 1; for (id in mark) print id "\t" mark[id] }' "$MARKS"
}

# Every would-block row of a real session: id, epoch, timestamp, hook, session, reason.
# The id is the first 12 hex digits of the row's sha256. A row that cannot be
# parsed fails the read: it could be a would-block.
rows() {
  local f files=()
  [ -f "$LOG" ] && [ -r "$LOG" ] || return 1
  for f in "$LOG" "${LOG%.jsonl}".*.jsonl; do
    [ -e "$f" ] || continue
    [ -r "$f" ] || return 1
    files+=("$f")
  done
  { grep -h -F '"would-block"' "${files[@]}"; [ $? -le 1 ]; } | python3 -I -c '
import calendar, hashlib, json, re, sys, time
for raw in sys.stdin.buffer:
    raw = raw.rstrip(b"\n")
    if not raw:
        continue
    try:
        row = json.loads(raw.decode("utf-8"))
    except ValueError:
        sys.exit(3)
    if not isinstance(row, dict) or row.get("decision") != "would-block" or not row.get("sessionId"):
        continue
    ts, hook = str(row.get("timestamp", "")), str(row.get("hookId", ""))
    try:
        epoch = calendar.timegm(time.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S"))
    except ValueError:
        sys.exit(3)
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", hook):
        sys.exit(3)
    clean = lambda s: " ".join(str(s).split())
    print("\t".join([hashlib.sha256(raw).hexdigest()[:12], str(epoch), ts[:19] + "Z", hook,
                     clean(row["sessionId"])[:64], clean(row.get("reason", ""))[:200]]))
'
}

# The first UTC day whose rows are all still there: rotation deletes a log
# file with no write for over 30 days (hooks/lib/log-decision.sh). An earlier
# week cannot be read, so it is never reported as 0.
oldest_kept() { day_of "$((NOW - 30 * 86400))"; }

# rows() with the mark of each row: id, epoch, timestamp, hook, session, mark, reason.
# mark is right, wrong or unmarked.
joined() {
  local r m
  r="$(rows)" || return 1
  m="$(marks)" || return 1
  awk -F'\t' -v OFS='\t' '
    NR == FNR { if (NF) mark[$1] = $2; next }
    NF { print $1, $2, $3, $4, $5, (($1 in mark) ? mark[$1] : "unmarked"), $6 }' <(printf '%s\n' "$m") <(printf '%s\n' "$r")
}

# One line per hook with a week: hook, since, until, state, would_blocks, right, wrong, unmarked.
# Only rows inside the hook's week count. state: planned, running or ended.
summary() {
  local w j
  w="$(weeks)" || return 1
  j="$(joined)" || return 1
  awk -F'\t' -v OFS='\t' -v today="$TODAY" '
    NR == FNR { if (NF) { d = substr($3, 1, 10); n[$4, d, $6]++; days[$4, d] = 1 }; next }
    NF {
      state = (today < $2) ? "planned" : (today > $3) ? "ended" : "running"
      r = 0; wr = 0; u = 0
      for (k in days) { split(k, p, SUBSEP); if (p[1] == $1 && p[2] >= $2 && p[2] <= $3) { r += n[k, "right"]; wr += n[k, "wrong"]; u += n[k, "unmarked"] } }
      print $1, $2, $3, state, r + wr + u, r, wr, u
    }' <(printf '%s\n' "$j") <(printf '%s\n' "$w")
}

cmd_count() {
  local w j
  w="$(weeks)" || return 2
  # No week has started: there is no evidence yet, which is not 0 false blocks.
  awk -F'\t' -v today="$TODAY" '$2 <= today { ok = 1 } END { exit !ok }' <<<"$w" || return 2
  j="$(joined)" || return 2
  awk -F'\t' -v cut="$((NOW - 7 * 86400))" -v now="$NOW" '
    NF && $2 >= cut && $2 <= now { if ($6 == "unmarked") bad = 1; if ($6 == "wrong") n++ }
    END { if (bad) exit 2; print n + 0 }' <<<"$j"
}

cmd_report() {
  local s oldest
  [ -e "$WEEKS" ] || { echo "no report-only week yet; start one: bash revamp/hook-false-blocks.sh start <hook>"; return 1; }
  s="$(summary)" || die "cannot read the report-only weeks, the hook log or the marks"
  oldest="$(oldest_kept)" || die "cannot read the date"
  printf 'hook\tsince\tuntil\tstate\twould_blocks\tright\twrong\tunmarked\tfalse_blocks\n'
  awk -F'\t' -v OFS='\t' -v oldest="$oldest" 'NF { print $0, (($2 < oldest) ? "not readable: log deleted" : ($4 == "ended" && $8 == 0) ? $7 : "not readable yet") }' <<<"$s"
}

cmd_ready() {
  local hook="${1:-}" s line state total wrong unmarked since till oldest
  [ -n "$hook" ] || die "ready needs a hook id" 64
  [ -e "$WEEKS" ] || { echo "$hook: no report-only week yet"; return 1; }
  s="$(summary)" || die "cannot read the report-only weeks, the hook log or the marks"
  line="$(awk -F'\t' -v h="$hook" '$1 == h' <<<"$s")"
  [ -n "$line" ] || { echo "$hook: no report-only week yet"; return 1; }
  IFS=$'\t' read -r _ since till state total _ wrong unmarked <<<"$line"
  oldest="$(oldest_kept)" || die "cannot read the date"
  [[ ! "$since" < "$oldest" ]] || die "$hook: its report-only week starts $since, before $oldest, so rotation may have deleted its rows; start a new week"
  [ "$state" = ended ] || { echo "$hook: its report-only week ($since to $till) has not ended"; return 1; }
  [ "$unmarked" = 0 ] || { echo "$hook: $unmarked of $total would-blocks have no mark; see: bash revamp/hook-false-blocks.sh list --hook $hook"; return 1; }
  echo "$hook: $wrong false blocks in $total would-blocks ($since to $till)"
}

cmd_list() {
  local hook="" j
  while [ $# -gt 0 ]; do
    case "$1" in
      --hook) hook="${2:-}"; shift ;;
      *) die "unknown argument $1" 64 ;;
    esac
    shift
  done
  j="$(joined)" || die "cannot read the hook log or the marks"
  awk -F'\t' -v OFS='\t' -v h="$hook" 'NF && $6 == "unmarked" && (h == "" || $4 == h) { print $1, $3, $4, $5, $7 }' <<<"$j"
}

cmd_mark() {
  local id="${1:-}" mark="${2:-}" by=owner j hook
  [ $# -ge 2 ] || die "usage: mark <id> right|wrong [--by owner|judge:<name>]" 64
  shift 2
  while [ $# -gt 0 ]; do
    case "$1" in
      --by) by="${2:-}"; shift ;;
      *) die "unknown argument $1" 64 ;;
    esac
    shift
  done
  [ "$mark" = right ] || [ "$mark" = wrong ] || die "the mark is right or wrong, not '$mark'" 64
  [[ "$by" =~ ^(owner|judge:[A-Za-z0-9_.-]+)$ ]] || die "--by is owner or judge:<name>" 64
  j="$(joined)" || die "cannot read the hook log or the marks"
  hook="$(awk -F'\t' -v id="$id" '$1 == id { print $4; exit }' <<<"$j")"
  [ -n "$hook" ] || die "no would-block row has the id '$id'" 1
  mkdir -p "$(dirname "$MARKS")" || die "cannot make the folder of $MARKS"
  [ -s "$MARKS" ] || printf '%s\n' "$MARKS_HEADER" >"$MARKS" || die "cannot write $MARKS"
  printf '%s\t%s\t%s\t%s\t%s\n' "$id" "$hook" "$mark" "$by" "$TODAY" >>"$MARKS" || die "cannot write $MARKS"
  echo "$id ($hook): $mark, by $by"
}

cmd_start() {
  local hook="${1:-}" days=7 w="" till
  [ -n "$hook" ] || die "start needs a hook id" 64
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --days) days="${2:-}"; shift ;;
      *) die "unknown argument $1" 64 ;;
    esac
    shift
  done
  [[ "$hook" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "'$hook' is not a hook id" 64
  [[ "$days" =~ ^[1-9][0-9]?$ ]] && [ "$days" -le 31 ] || die "--days is 1 to 31" 64
  grep -Eq "^[[:space:]]+- id:[[:space:]]*[\"']?${hook}[\"']?[[:space:]]*\$" "$HOOK_MANIFEST" 2>/dev/null \
    || die "'$hook' is not in hooks/manifest.yaml" 64
  if [ -e "$WEEKS" ]; then
    w="$(weeks)" || die "$WEEKS is malformed; fix it first"
    till="$(awk -F'\t' -v h="$hook" '$1 == h { print $3 }' <<<"$w")"
    [ -z "$till" ] || [[ "$till" < "$TODAY" ]] || die "$hook already has a report-only week until $till" 1
  else
    mkdir -p "$(dirname "$WEEKS")" || die "cannot make the folder of $WEEKS"
    printf '%s\n' "$WEEKS_HEADER" >"$WEEKS" || die "cannot write $WEEKS"
  fi
  till="$(day_of "$((NOW + (days - 1) * 86400))")" || die "cannot read the date"
  printf '%s\t%s\t%s\n' "$hook" "$TODAY" "$till" >>"$WEEKS" || die "cannot write $WEEKS"
  echo "$hook: report-only from $TODAY to $till (UTC). It logs would-blocks and does not block; it blocks again the day after."
}

cmd="${1:-report}"
[ $# -eq 0 ] || shift
case "$cmd" in
  start) cmd_start "$@" ;;
  list) cmd_list "$@" ;;
  mark) cmd_mark "$@" ;;
  report) cmd_report ;;
  ready) cmd_ready "$@" ;;
  count) cmd_count ;;
  *) die "unknown command $cmd" 64 ;;
esac
