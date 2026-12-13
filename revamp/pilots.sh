#!/usr/bin/env bash
# Pilot exits for M10 (X25, decision D7) and M13 (X23, decision D8). Each pilot
# closes on a dated keep or drop (see STORIES.md, "Pilot exits").
#
#   pilots.sh [status]
#     One line per pilot in data/pilots.tsv: closed, or why it is still open.
#     Exit 0 all closed, 1 one or more open, 2 evidence unreadable.
#   pilots.sh expire
#     Records the drop for each pilot decision that passed its due day with no
#     owner answer: answer "drop (no owner answer by DUE)", source "expired DUE".
#     The old tool stays. Exit 0, or 2 when the register cannot be read.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=tests/helpers.bash
. "$here/tests/helpers.bash"

[ -r "$PILOTS" ] && [ "$(head -1 "$PILOTS")" = "$PILOTS_HEADER" ] \
  || { echo "pilots.sh: pilot table missing or malformed: $PILOTS" >&2; exit 2; }

case "${1:-status}" in
  status)
    reds=0 incs=0
    while IFS=$'\t' read -r row _; do
      pilot_exit "$row" 2>&1
      case "$?" in 0) ;; 1) reds=$((reds + 1)) ;; *) incs=$((incs + 1)) ;; esac
    done < <(tail -n +2 "$PILOTS")
    # An open pilot outranks an unreadable one, as in a story.
    [ "$reds" -eq 0 ] || exit 1
    [ "$incs" -eq 0 ] || exit 2
    ;;
  expire)
    while IFS=$'\t' read -r _ _ dec _; do
      d="$(pilot_decision "$dec")" || { echo "pilots.sh: $d" >&2; exit 2; }
      case "$d" in overdue\ *) ;; *) continue ;; esac
      due="${d#overdue }"
      tmp="$(mktemp "${TMPDIR:-/tmp}/pilots.XXXXXX")" || exit 2
      awk -F'\t' -v OFS='\t' -v id="$dec" -v due="$due" \
        'NR > 1 && $1 == id { $2 = "drop (no owner answer by " due ")"; $3 = "expired " due } { print }' \
        "$DECISIONS" >"$tmp" && cat "$tmp" >"$DECISIONS"
      rc=$?; rm -f "$tmp"; [ "$rc" -eq 0 ] || exit 2
      echo "$dec: recorded drop (no owner answer by $due); the old tool stays"
    done < <(tail -n +2 "$PILOTS")
    ;;
  *) echo "pilots.sh: unknown argument $1" >&2; exit 64 ;;
esac
