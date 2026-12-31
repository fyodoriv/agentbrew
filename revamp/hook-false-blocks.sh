#!/usr/bin/env bash
# shellcheck disable=SC2016
# SC2016: awk and python programs are single-quoted on purpose.
# Measure hook false blocks (#1675, #2696). Two kinds of week:
#
#   report-only  The hook does not block. hooks/lib/verdict.sh logs each call it
#                would have blocked as a `would-block` row in the hook decision log.
#   audit        The hook stays switched on. Its real refusals (`block` rows) are
#                the decisions. An audit week changes no setting and no hook.
#
# The owner or a judge marks a fixed random sample of 60 decisions of each week:
# `right` (the block was correct) or `wrong` (a false block). The judge marks a
# decision `not-judged:<reason>` when no single place in the chat matches it;
# the next decision of the same order takes its place in the sample.
#
#   hook-false-blocks.sh start <hook> [--days N]   start the hook's report-only week today (UTC; default 7 days).
#                                                  The hook blocks again by itself the day after it ends.
#   hook-false-blocks.sh audit <hook> [--days N]   start the hook's audit week today (UTC; default 7 days)
#   hook-false-blocks.sh sample <hook>             the sample of the hook's newest week: id, time, hook, session, mark, reason
#   hook-false-blocks.sh judge <hook> [--preview] [--limit N]
#                                                  after the week: a second model marks the sample, one decision at a
#                                                  time (revamp/hook-block-judge.py). Chat text goes only to
#                                                  the vendor that holds it. --preview shows the first decision as
#                                                  it would be sent (chat text on a terminal only), and sends nothing.
#   hook-false-blocks.sh list [--hook <hook>]      the would-block rows with no mark: id, time, hook, session, reason
#                                                  `sample` and `list` hide a reason with private text.
#   hook-false-blocks.sh mark <id> right|wrong [--by owner|judge:<name>]
#   hook-false-blocks.sh report                    one line per hook with a week (the default command)
#   hook-false-blocks.sh ready <hook>              exit 0 and print the count when the hook's week has ended
#                                                  and every decision of its sample has a mark
#   hook-false-blocks.sh count                     the gauge hook_false_blocks_7d: would-blocks marked wrong in the last 7 days
#
# Only rows from a real agent session (with a sessionId) count, as in `agentbrew metrics`.
# Row reasons can hold commands and paths. They stay on this Mac: only the count is sent.
#
# Files (each can be moved for a test):
#   REVAMP_HOOK_LOG          ~/.cache/agentbrew/hook-decisions.jsonl, its dated archives and numbered parts
#   REVAMP_HOOK_REPORT_ONLY  ~/.config/agentbrew/hook-report-only.tsv   hook, since, until (verdict.sh reads it)
#   REVAMP_HOOK_AUDIT        ~/.local/state/revamp/hook-audit-weeks.tsv  hook, since, until (no hook reads it)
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
AUDITS="${REVAMP_HOOK_AUDIT:-$HOME_DIR/.local/state/revamp/hook-audit-weeks.tsv}"
MARKS="${REVAMP_HOOK_MARKS:-$HOME_DIR/.local/state/revamp/hook-block-marks.tsv}"
HOOK_MANIFEST="${REVAMP_HOOK_MANIFEST:-$here/../hooks/manifest.yaml}"
NOW="${REVAMP_NOW_EPOCH:-$(date +%s)}"
WEEKS_HEADER=$'hook\tsince\tuntil'
MARKS_HEADER=$'id\thook\tmark\tby\tdate'
LOCK="$(dirname "$AUDITS")/hook-weeks.lock"
SAMPLE=60

die() { echo "hook-false-blocks.sh: $1" >&2; exit "${2:-2}"; }
# UTC day of an epoch: BSD date takes -r, GNU date takes -d @.
day_of() { date -u -r "$1" +%Y-%m-%d 2>/dev/null || date -u -d "@$1" +%Y-%m-%d; }
TODAY="$(day_of "$NOW")" || die "cannot read the date"

# One lock for both week files and the marks, held around check, creation and
# append. The kernel frees it when fd 9 closes, also after a kill.
lock() {
  mkdir -p "$(dirname "$LOCK")" || die "cannot open $LOCK"
  exec 9>>"$LOCK" || die "cannot open $LOCK"
  python3 -I -c 'import fcntl; fcntl.flock(9, fcntl.LOCK_EX)' || die "cannot lock $LOCK"
}
unlock() { exec 9>&-; }

# The newest row per hook of one weeks file: hook, since, until. Fails on a missing or malformed file.
weeks_of() {
  [ -f "$1" ] && [ -r "$1" ] || return 1
  awk -F'\t' -v header="$WEEKS_HEADER" '
    function day(s) { return s ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/ }
    NR == 1 { if ($0 != header) { bad = 1; exit }; next }
    NF != 3 || $1 !~ /^[a-z0-9][a-z0-9-]*$/ || !day($2) || !day($3) || $3 < $2 { bad = 1; exit }
    { if (!($1 in since)) order[++n] = $1; since[$1] = $2; till[$1] = $3 }
    END { if (bad || NR == 0) exit 1; for (i = 1; i <= n; i++) print order[i] "\t" since[order[i]] "\t" till[order[i]] }' "$1"
}

# The newest week per hook of both files: hook, since, until, kind (report-only or audit).
weeks() {
  local r="" a=""
  [ -e "$WEEKS" ] || [ -e "$AUDITS" ] || return 1
  if [ -e "$WEEKS" ]; then r="$(weeks_of "$WEEKS")" || return 1; fi
  if [ -e "$AUDITS" ]; then a="$(weeks_of "$AUDITS")" || return 1; fi
  { [ -z "$r" ] || awk '{ print $0 "\treport-only" }' <<<"$r"
    [ -z "$a" ] || awk '{ print $0 "\taudit" }' <<<"$a"
  } | awk -F'\t' '
    !($1 in since) { order[++n] = $1 }
    !($1 in since) || $2 > since[$1] { since[$1] = $2; line[$1] = $0 }
    END { for (i = 1; i <= n; i++) print line[order[i]] }'
}

# The newest mark per row id: id, mark. No file means no marks; a malformed file fails.
marks() {
  [ -e "$MARKS" ] || return 0
  [ -f "$MARKS" ] && [ -r "$MARKS" ] || return 1
  awk -F'\t' -v header="$MARKS_HEADER" '
    NR == 1 { if ($0 != header) { bad = 1; exit }; next }
    NF != 5 || ($3 != "right" && $3 != "wrong" && $3 !~ /^not-judged:[a-z0-9-]+$/) { bad = 1; exit }
    $4 == "owner" { own[$1] = 1 }  # a mark by the owner always wins
    $4 == "owner" || !($1 in own) { mark[$1] = $3 }
    END { if (bad || NR == 0) exit 1; for (id in mark) print id "\t" mark[id] }' "$MARKS"
}

# Every would-block row of a real session: id, epoch, timestamp, hook, session,
# reason, decision, rank, crowded, tool, place. Block rows too once an audit week exists.
# The id is the first 12 hex digits of the row's sha256 (an equal later row adds
# its number); the rank orders the
# random sample (fixed seed). crowded is 1 when another hook blocked or would
# have blocked in the same session and second. A wanted row that cannot be parsed
# fails the read: it could be a decision.
rows() {
  local wanted=would-block
  [ ! -e "$AUDITS" ] || wanted=would-block,block
  node "$here/../hooks/lib/hook-decision-log.mjs" "$LOG" | python3 -I -c '
import calendar, hashlib, json, re, sys, time
wanted = sys.argv[1].split(",")
needles = [b"\"would-block\"", b"\"block\""]
rows, acted, equal = [], {}, {}
for raw in sys.stdin.buffer:
    if not any(n in raw for n in needles):
        continue
    raw = raw.rstrip(b"\n")
    mine = any(("\"%s\"" % d).encode() in raw for d in wanted)
    try:
        row = json.loads(raw.decode("utf-8"))
    except ValueError:
        if mine:
            sys.exit(3)
        continue
    if not isinstance(row, dict) or row.get("decision") not in ("block", "would-block") or not row.get("sessionId"):
        continue
    ts, hook = str(row.get("timestamp", "")), str(row.get("hookId", ""))
    keep = row["decision"] in wanted
    try:
        epoch = calendar.timegm(time.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S"))
    except ValueError:
        if keep:
            sys.exit(3)
        continue
    clean = lambda s: " ".join(str(s).split())
    session = clean(row["sessionId"])[:64]
    acted.setdefault((session, epoch), set()).add(hook)
    if not keep:
        continue
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", hook):
        sys.exit(3)
    # Equal rows (whole seconds) are told apart by their place among the equal ones.
    # That place stays when the log rotates; the first keeps the plain id.
    equal[raw] = place = equal.get(raw, 0) + 1
    ident = hashlib.sha256(raw if place == 1 else raw + b"#%d" % place).hexdigest()[:12]
    place = row.get("placeId", "")
    if "placeId" in row and (not isinstance(place, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,256}", place)):
        place = "!"  # Invalid IDs must never select the time fallback.
    if place and row.get("event") == "Stop":
        place = "stop:" + place
    rows.append(((session, epoch), [ident, str(epoch), ts[:19] + "Z", hook, session,
                 clean(row.get("reason", "")), row["decision"],
                 hashlib.sha256(("1675:" + ident).encode()).hexdigest()[:16]],
                 clean(row.get("toolName", ""))[:80] or "-", place))
for key, fields, tool, place in rows:
    print("\t".join(fields + ["1" if len(acted[key]) > 1 else "0", tool, place]))
' "$wanted"
}

# The first UTC day whose rows are all still there: rotation deletes a log
# file with no write for over 30 days (hooks/lib/log-decision.sh). An earlier
# week cannot be read, so it is never reported as 0.
oldest_kept() { day_of "$((NOW - 30 * 86400 + 86399))"; }

# rows() with the mark of each row: id, epoch, timestamp, hook, session, mark,
# reason, decision, rank, crowded, tool, place. mark is right, wrong, unmarked or
# not-judged:<reason>.
joined() {
  local r m
  r="$(rows)" || return 1
  m="$(marks)" || return 1
  awk -F'\t' -v OFS='\t' '
    NR == FNR { if (NF) mark[$1] = $2; next }
    NF { print $1, $2, $3, $4, $5, (($1 in mark) ? mark[$1] : "unmarked"), $6, $7, $8, $9, $10, $11 }' <(printf '%s\n' "$m") <(printf '%s\n' "$r")
}

# The decisions of each week in sample order, each with its place in that week:
# place, then the joined() columns. The first $SAMPLE places are the sample. A
# not-judged decision gets place 0 when it stood in the sample (it was replaced).
placed() { # weeks, joined
  local sorted
  # Its own step: a failed sort must never look like a week with no decision.
  sorted="$(printf '%s\n' "$2" | LC_ALL=C sort -t $'\t' -k9,9)" || return 1
  awk -F'\t' -v OFS='\t' -v size="$SAMPLE" '
    NR == FNR { if (NF) { since[$1] = $2; till[$1] = $3; want[$1] = ($4 == "audit") ? "block" : "would-block" }; next }
    NF && ($4 in since) && $8 == want[$4] && !seen[$1]++ {
      d = substr($3, 1, 10); if (d < since[$4] || d > till[$4]) next
      if ($6 !~ /^not-judged:/) print ++n[$4], $0
      else print ((n[$4] < size) ? 0 : size + 1), $0
    }' <(printf '%s\n' "$1") <(printf '%s\n' "$sorted")
}

# One line per hook with a week: hook, since, until, state, decisions, right,
# wrong, unmarked, kind, sample, replaced. right, wrong and unmarked count the
# sample only. state: planned, running or ended.
summary() { # [week line already selected by judge]
  local w="${1:-}" j p
  if [ -z "$w" ]; then w="$(weeks)" || return 1; fi
  j="$(joined)" || return 1
  p="$(placed "$w" "$j")" || return 1
  awk -F'\t' -v OFS='\t' -v today="$TODAY" -v size="$SAMPLE" '
    NR == FNR { if (NF) { total[$5]++; if ($1 == 0) gone[$5]++; else if ($1 <= size) { s[$5]++; n[$5, $7]++ } }; next }
    NF {
      state = (today < $2) ? "planned" : (today > $3) ? "ended" : "running"
      print $1, $2, $3, state, total[$1] + 0, n[$1, "right"] + 0, n[$1, "wrong"] + 0, n[$1, "unmarked"] + 0, $4, s[$1] + 0, gone[$1] + 0
    }' <(printf '%s\n' "$p") <(printf '%s\n' "$w")
}

# The share of wrong blocks and its 95% range (Wilson score interval):
# share<TAB>range. "exact" when every decision is marked: nothing is estimated.
share() { # wrong right decisions
  awk -v w="$1" -v r="$2" -v total="$3" 'BEGIN {
    n = w + r; if (n == 0) { print "-\t-"; exit }
    p = w / n; z = 1.96; d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d; h = z * sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    if (n >= total) printf "%.0f%%\texact\n", 100 * p
    else printf "%.0f%%\t%.0f-%.0f%%\n", 100 * p, 100 * (c - h), 100 * (c + h) }'
}

cmd_count() {
  local w j
  w="$(weeks_of "$WEEKS")" || return 2
  # No week has started: there is no evidence yet, which is not 0 false blocks.
  awk -F'\t' -v today="$TODAY" '$2 <= today { ok = 1 } END { exit !ok }' <<<"$w" || return 2
  j="$(joined)" || return 2
  awk -F'\t' -v cut="$((NOW - 7 * 86400))" -v now="$NOW" '
    NF && $8 == "would-block" && $2 >= cut && $2 <= now { if ($6 != "right" && $6 != "wrong") bad = 1; if ($6 == "wrong") n++ }
    END { if (bad) exit 2; print n + 0 }' <<<"$j"
}

cmd_report() {
  local s oldest hook since till state total right wrong unmarked kind sample replaced false_blocks pct range
  [ -e "$WEEKS" ] || [ -e "$AUDITS" ] || { echo "no report-only or audit week yet; start one: bash revamp/hook-false-blocks.sh audit <hook>"; return 1; }
  s="$(summary)" || die "cannot read the weeks, the hook log or the marks"
  oldest="$(oldest_kept)" || die "cannot read the date"
  printf 'hook\tsince\tuntil\tstate\tdecisions\tright\twrong\tunmarked\tfalse_blocks\tkind\tsample\twrong_share\trange95\treplaced\n'
  while IFS=$'\t' read -r hook since till state total right wrong unmarked kind sample replaced; do
    [ -n "$hook" ] || continue
    false_blocks="not readable yet" pct=- range=-
    if [[ "$since" < "$oldest" ]]; then
      false_blocks="not readable: log deleted"
    elif [ "$state" = ended ] && [ "$total" = 0 ]; then
      false_blocks="no data"
    elif [ "$state" = ended ] && [ "$sample" = 0 ]; then
      false_blocks="not judged"
    elif [ "$state" = ended ] && [ "$unmarked" = 0 ]; then
      false_blocks="$wrong"
      IFS=$'\t' read -r pct range <<<"$(share "$wrong" "$right" "$total")"
    fi
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
      "$hook" "$since" "$till" "$state" "$total" "$right" "$wrong" "$unmarked" "$false_blocks" "$kind" "$sample" "$pct" "$range" "$replaced"
  done <<<"$s"
}

cmd_ready() {
  local hook="${1:-}" s line state total right wrong unmarked since till kind sample replaced oldest noun of pct range
  [ -n "$hook" ] || die "ready needs a hook id" 64
  [ -n "${2:-}" ] || [ -e "$WEEKS" ] || [ -e "$AUDITS" ] || { echo "$hook: no report-only or audit week yet"; return 1; }
  s="$(summary "${2:-}")" || die "cannot read the weeks, the hook log or the marks"
  line="$(awk -F'\t' -v h="$hook" '$1 == h' <<<"$s")"
  [ -n "$line" ] || { echo "$hook: no report-only or audit week yet"; return 1; }
  IFS=$'\t' read -r _ since till state total right wrong unmarked kind sample replaced <<<"$line"
  oldest="$(oldest_kept)" || die "cannot read the date"
  [[ ! "$since" < "$oldest" ]] || die "$hook: its $kind week starts $since, before $oldest, so rotation may have deleted its rows; start a new week"
  [ "$state" = ended ] || { echo "$hook: its $kind week ($since to $till) has not ended"; return 1; }
  noun=would-blocks; [ "$kind" = report-only ] || noun=blocks
  [ "$total" != 0 ] || { echo "$hook: no data: no $noun in its week ($since to $till)"; return 1; }
  [ "$sample" != 0 ] || { echo "$hook: none of $total $noun could be judged"; return 1; }
  of="$total $noun"; [ "$sample" = "$total" ] || of="$sample sampled $noun (of $total)"
  [ "$unmarked" = 0 ] || { echo "$hook: $unmarked of $of have no mark; see: bash revamp/hook-false-blocks.sh sample $hook"; return 1; }
  of="$total $noun"; [ "$sample" = "$total" ] || of="$sample sampled of $total $noun"
  IFS=$'\t' read -r pct range <<<"$(share "$wrong" "$right" "$total")"
  case "$range" in
    -) range="no decision to mark" ;;
    exact) range="wrong $pct, exact: every decision marked" ;;
    *) range="wrong $pct, 95% range $range" ;;
  esac
  [ "$replaced" = 0 ] || range="$range; $replaced not judged, replaced"
  echo "$hook: $wrong false blocks in $of ($since to $till); $kind week, $range"
}

# The joined() rows of the sample of one hook's newest week, or of the week given.
sample_of() { # hook [week line]
  local w="${2:-}" j
  if [ -z "$w" ]; then
    w="$(weeks)" || return 1
    w="$(awk -F'\t' -v h="$1" '$1 == h' <<<"$w")"
  fi
  [ -n "$w" ] || return 0
  j="$(joined)" || return 1
  placed "$w" "$j" | awk -F'\t' -v size="$SAMPLE" '$1 >= 1 && $1 <= size' | cut -f2-
}

# The owner's private-reference pattern; empty when there is none.
private_pattern() {
  local env="$HOME/.config/oss-readiness/oss-readiness.env"
  # shellcheck disable=SC1090
  [ ! -r "$env" ] || (source "$env" >/dev/null 2>&1 && printf '%s' "${OSS_READINESS_INTERNAL_PATTERN:-}")
}

# Print rows whose last column is a full logged reason. A reason with private
# text, or one that cannot be scanned, is hidden (hook-block-judge.py).
show_reasons() {
  python3 -I "$here/hook-block-judge.py" --reasons 3< <(private_pattern)
}

cmd_sample() {
  local hook="${1:-}" s
  [ -n "$hook" ] || die "sample needs a hook id" 64
  s="$(sample_of "$hook")" || die "cannot read the weeks, the hook log or the marks"
  [ -n "$s" ] || { echo "$hook: no decision in a week to sample" >&2; return 1; }
  awk -F'\t' -v OFS='\t' '{ print $1, $3, $4, $5, $6, $7 }' <<<"$s" | show_reasons || die "cannot show the reasons"
}

# With a fifth argument, an id that has a mark keeps it: status 1.
write_mark() { # id hook mark by [only-unmarked]
  local m
  lock
  m="$(marks)" || die "cannot read $MARKS"
  if [ -n "${5:-}" ] && awk -F'\t' -v id="$1" '$1 == id { f = 1 } END { exit !f }' <<<"$m"; then unlock; return 1; fi
  mkdir -p "$(dirname "$MARKS")" || die "cannot make the folder of $MARKS"
  [ -s "$MARKS" ] || printf '%s\n' "$MARKS_HEADER" >"$MARKS" || die "cannot write $MARKS"
  printf '%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$TODAY" >>"$MARKS" || die "cannot write $MARKS"
  unlock
}

cmd_judge() {
  local hook="${1:-}" preview="" limit="$SAMPLE" w till s todo pattern id verdict vendor left status out tried=" " calls=0
  [ -n "$hook" ] || die "judge needs a hook id" 64
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --preview) preview=1 ;;
      --limit) limit="${2:-}"; shift ;;
      *) die "unknown argument $1" 64 ;;
    esac
    shift
  done
  [[ "$limit" =~ ^[1-9][0-9]?$ ]] || die "--limit is 1 to 99" 64
  w="$(weeks)" || die "cannot read the weeks"
  # Read once: a week started during the run does not change what is judged.
  w="$(awk -F'\t' -v h="$hook" '$1 == h' <<<"$w")"
  till="$(cut -f3 <<<"$w")"
  [ -n "$till" ] || { echo "$hook: no report-only or audit week yet"; return 1; }
  # A running week still gets rows, so its sample is not final.
  [[ "$till" < "$TODAY" ]] || { echo "$hook: its week has not ended (until $till)"; return 1; }
  pattern="$(private_pattern)"
  [ -n "$pattern" ] || die "no private-reference pattern in ~/.config/oss-readiness/oss-readiness.env; nothing is sent without it"
  if [ -z "$preview" ]; then
    # One judge run at a time: two would pay for the same decisions.
    mkdir -p "$(dirname "$LOCK")" || die "cannot open the judge lock"
  exec 8>>"$(dirname "$LOCK")/hook-judge.lock" || die "cannot open the judge lock"
    python3 -I -c 'import fcntl; fcntl.flock(8, fcntl.LOCK_EX | fcntl.LOCK_NB)' 2>/dev/null \
      || die "another judge run is working; wait for it" 1
  fi
  # A decision marked not-judged lets the next one into the sample, so go again.
  while [ "$calls" -lt "$limit" ]; do
    s="$(sample_of "$hook" "$w")" || die "cannot read the weeks, the hook log or the marks"
    # id, epoch, hook, session, decision, crowded, tool, place, reason
    todo="$(awk -F'\t' -v OFS='\t' -v n="$((limit - calls))" -v tried="$tried" '
      $6 == "unmarked" && !index(tried, " " $1 " ") && c++ < n { print $1, $2, $4, $5, $8, $10, $11, $12, $7 }' <<<"$s")"
    [ -n "$todo" ] || break
    if [ -n "$preview" ]; then
      # The judge reads the pattern from fd 3, never from its command line.
      printf '%s\n' "$todo" | python3 -I "$here/hook-block-judge.py" --preview 3< <(printf '%s' "$pattern") \
        || die "cannot preview"
      return 0
    fi
    out="$(printf '%s\n' "$todo" | python3 -I "$here/hook-block-judge.py" 3< <(printf '%s' "$pattern") | {
      while IFS=$'\t' read -r id verdict vendor; do
        case "$verdict" in
          (right | wrong)
            if write_mark "$id" "$hook" "$verdict" "judge:$vendor" 1; then echo "$id: $verdict (by $vendor)"
            else echo "$id: already marked, kept"; fi ;;
          (not-judged:*) write_mark "$id" "$hook" "$verdict" judge:none 1; echo "$id: ${verdict/:/, }" ;;
          (*) echo "$id: no mark ($verdict)" ;;
        esac
      done
    })"
    status=$?
    [ -z "$out" ] || printf '%s\n' "$out"
    [ "$status" = 0 ] || die "the judge stopped; marks already written are kept"
    tried="$tried$(awk -F'\t' '{ printf "%s ", $1 }' <<<"$todo")"
    # Every other line stands for one model call: --limit is a limit of calls.
    calls=$((calls + $(grep -cvE 'not-judged, |held back|^$' <<<"$out")))
    grep -q 'not-judged, ' <<<"$out" || break
  done
  s="$(sample_of "$hook" "$w")" || die "cannot read the weeks, the hook log or the marks"
  # Every decision left out is an incomplete result, in the words of `ready`.
  [ -n "$s" ] || { cmd_ready "$hook" "$w"; return; }
  left="$(awk -F'\t' '$6 == "unmarked" { n++ } END { print n + 0 }' <<<"$s")"
  [ "$left" = 0 ] || { echo "$hook: $left of the sample have no mark; run judge again or: mark <id> right|wrong"; return 1; }
  echo "$hook: the whole sample has a mark"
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
  awk -F'\t' -v OFS='\t' -v h="$hook" 'NF && $8 == "would-block" && $6 == "unmarked" && (h == "" || $4 == h) { print $1, $3, $4, $5, $7 }' <<<"$j" \
    | show_reasons || die "cannot show the reasons"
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
  [ -n "$hook" ] || die "no decision row has the id '$id'" 1
  write_mark "$id" "$hook" "$mark" "$by"
  echo "$id ($hook): $mark, by $by"
}

cmd_start() { # report-only|audit hook [--days N]
  local kind="$1" hook="${2:-}" days=7 w till file f other
  [ -n "$hook" ] || die "a week needs a hook id" 64
  shift 2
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
  # One week at a time per hook, of either kind. The lock makes check and append one step.
  lock
  for f in "$WEEKS" "$AUDITS"; do
    [ -e "$f" ] || continue
    w="$(weeks_of "$f")" || die "$f is malformed; fix it first"
    till="$(awk -F'\t' -v h="$hook" '$1 == h { print $3 }' <<<"$w")"
    other="a report-only week"; [ "$f" = "$WEEKS" ] || other="an audit week"
    [ -z "$till" ] || [[ "$till" < "$TODAY" ]] || die "$hook already has $other until $till" 1
  done
  file="$WEEKS"; [ "$kind" = report-only ] || file="$AUDITS"
  if [ ! -e "$file" ]; then
    mkdir -p "$(dirname "$file")" || die "cannot make the folder of $file"
    printf '%s\n' "$WEEKS_HEADER" >"$file" || die "cannot write $file"
  fi
  till="$(day_of "$((NOW + (days - 1) * 86400))")" || die "cannot read the date"
  printf '%s\t%s\t%s\n' "$hook" "$TODAY" "$till" >>"$file" || die "cannot write $file"
  if [ "$kind" = report-only ]; then
    echo "$hook: report-only from $TODAY to $till (UTC). It logs would-blocks and does not block; it blocks again the day after."
  else
    echo "$hook: audit week from $TODAY to $till (UTC). The hook stays on; its real refusals are the decisions."
  fi
}

cmd="${1:-report}"
[ $# -eq 0 ] || shift
case "$cmd" in
  start) cmd_start report-only "$@" ;;
  audit) cmd_start audit "$@" ;;
  sample) cmd_sample "$@" ;;
  judge) cmd_judge "$@" ;;
  list) cmd_list "$@" ;;
  mark) cmd_mark "$@" ;;
  report) cmd_report ;;
  ready) cmd_ready "${1:-}" ;;
  count) cmd_count ;;
  *) die "unknown command $cmd" 64 ;;
esac
