#!/usr/bin/env bash
# Run the revamp acceptance checks and write one row per story to
# revamp/last-run.tsv (story, status, reason). Read-only toward everything else.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
out="${1:-$here/last-run.tsv}"
tap="$(bats --tap "$here/tests" 2>&1)"
printf 'story\tstatus\treason\n' >"$out"
printf '%s\n' "$tap" | awk -F'\t' '
  /^(not )?ok [0-9]+ / {
    if (id != "") print id "\t" st "\t" why
    st = ($1 ~ /^not ok/) ? "red" : (($0 ~ /# skip/) ? "skip" : "green")
    s = $0; sub(/^(not )?ok [0-9]+ /, "", s); id = substr(s, 1, index(s, " ") - 1); why = ""
    next
  }
  /^# RED: / && why == "" { why = substr($0, 8) }
  END { if (id != "") print id "\t" st "\t" why }' >>"$out"
column -t -s $'\t' "$out"
green="$(grep -c $'\tgreen\t' "$out")"; total="$(($(wc -l <"$out") - 1))"
echo "green $green of $total"
