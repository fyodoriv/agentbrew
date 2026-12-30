#!/usr/bin/env bash
# Run the revamp acceptance checks. Writes one row per story to the output TSV
# (story, status, reason) and a receipt next to it (<out>.receipt) with the
# command, revision, times, bats exit code and TAP counts.
# Status is green, red or incomplete. A skipped test is incomplete, never green.
#
# Exit codes: 0 complete run (stories may be red), 2 bats missing,
# 3 truncated or empty TAP, 4 story ids differ from STORIES.md.
# 5 results replacement failed (previous run retained), 6 receipt failed
# (new results without a matching receipt).
set -u
here="$(cd "$(dirname "$0")" && pwd)"
# The upkeep report (S03, S04, S21) ships in bin/. Appended, so a copy earlier
# on PATH (an install or a test stub) still wins.
export PATH="$PATH:$here/bin"
out="${1:-$here/last-run.tsv}"
suite="${REVAMP_SUITE:-$here/tests/stories.bats}"

command -v bats >/dev/null 2>&1 || { echo "run.sh: bats is not installed; no verdicts written" >&2; exit 2; }

started="$(date '+%Y-%m-%d %H:%M:%S %Z')"
tap="$(bats --tap "$suite" 2>&1)"
bats_rc=$?
finished="$(date '+%Y-%m-%d %H:%M:%S %Z')"

tmp="$(mktemp)"
trap 'rm -f "$tmp" "$tmp.ids"' EXIT
printf 'story\tstatus\treason\n' >"$tmp"
printf '%s\n' "$tap" | awk '
  function emit() { if (id != "") print id "\t" st "\t" why }
  /^(not )?ok [0-9]+ / {
    emit()
    s = $0; sub(/^(not )?ok [0-9]+ /, "", s); id = substr(s, 1, index(s, " ") - 1); why = ""
    if ($0 ~ /^not ok/) st = "red"
    else if ($0 ~ / # [Ss][Kk][Ii][Pp]/) { st = "incomplete"; why = "skipped: " substr($0, index($0, "# skip") + 7) }
    else st = "green"
    next
  }
  /^# INCOMPLETE: / && st == "red" { st = "incomplete"; why = "incomplete: " substr($0, 15) }
  /^# RED: / && why == "" { why = substr($0, 8) }
  END { emit() }' >>"$tmp"

plan="$(printf '%s\n' "$tap" | sed -n 's/^1\.\.\([0-9][0-9]*\)$/\1/p' | head -1)"
results="$(($(wc -l <"$tmp") - 1))"
if [ -z "$plan" ] || [ "$plan" -eq 0 ] || [ "$results" -ne "$plan" ]; then
  echo "run.sh: TAP is truncated or empty (plan ${plan:-none}, results $results, bats exit $bats_rc); no verdicts written" >&2
  printf '%s\n' "$tap" | tail -5 >&2
  exit 3
fi

# The story ids in the results must equal the ids in STORIES.md, once each.
expected="$(sed -n 's/^| \(S[0-9][0-9]*\) |.*/\1/p' "$here/STORIES.md" | sort)"
got="$(tail -n +2 "$tmp" | cut -f1 | sort)"
if [ "$expected" != "$got" ]; then
  echo "run.sh: story ids differ from STORIES.md; no verdicts written" >&2
  diff <(printf '%s\n' "$expected") <(printf '%s\n' "$got") >&2
  exit 4
fi

if [ -d "$out" ] || ! mv "$tmp" "$out"; then
  echo "Cannot save results. Previous run retained." >&2
  exit 5
fi
green="$(grep -c $'\tgreen\t' "$out")"
red="$(grep -c $'\tred\t' "$out")"
inc="$(grep -c $'\tincomplete\t' "$out")"
if ! cat >"$out.receipt" <<EOF
command=bash revamp/run.sh $out
suite=$suite
revision=$(git -C "$here" rev-parse --short HEAD 2>/dev/null || echo unknown)$(git -C "$here" diff --quiet HEAD -- . 2>/dev/null || echo '+uncommitted')
started=$started
finished=$finished
bats_exit=$bats_rc
tap_plan=1..$plan
results=$results
green=$green
red=$red
incomplete=$inc
tsv_sha256=$(shasum -a 256 "$out" | cut -d' ' -f1)
EOF
then
  echo "Cannot save receipt." >&2
  exit 6
fi
column -t -s $'\t' "$out"
echo "green $green of $results (red $red, incomplete $inc); receipt $out.receipt"
