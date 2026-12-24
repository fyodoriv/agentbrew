#!/usr/bin/env bash
# Count the open usage gaps (story S27 in STORIES.md).
#
#   usage-gaps.sh    one line per gap (id, status, value, limit, volume, gap) and `open_gaps N`
#
# data/usage-gaps.tsv holds one row per gap: id, op (<= or >=), limit, min_volume,
# gap, command. The command runs in bash from the repo root and prints one line
# "<value> <volume>". A gap is closed only when the command works, the volume is
# at least min_volume and the value is inside the limit. A command that fails is
# tried once more, then the gap counts as open. A missing data source must fail
# the command: it must never read as 0.
#
# Output holds numbers, ids and the titles from the table only: never a command's
# own output, so no session text, id or path can leak. The viewer, the Mac
# dashboard and the board need localhost, so run it outside an agent sandbox.
#
# Exit codes: 0 counted (gaps may be open), 2 the table cannot be used.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
table="${REVAMP_GAPS_TABLE:-$here/data/usage-gaps.tsv}"
seconds="${REVAMP_GAP_TIMEOUT:-25}"

die() { echo "usage-gaps.sh: $*" >&2; exit 2; }
[ -r "$table" ] || die "cannot read the table $table"
[ "$(head -n 1 "$table")" = $'id\top\tlimit\tmin_volume\tgap\tcommand' ] || die "the table has another header: $table"
awk -F'\t' 'NR == 1 { next }
  NF != 6 || $1 !~ /^G[0-9][0-9]$/ || seen[$1]++ || ($2 != "<=" && $2 != ">=") || $3 !~ /^[0-9]+(\.[0-9]+)?$/ || $4 !~ /^[1-9][0-9]*$/ || $5 == "" || $6 == "" { print "line " NR; bad = 1; exit }
  END { exit bad || NR < 2 }' "$table" >&2 || die "bad or missing rows in $table"

export HOME="${REVAMP_HOME:-$HOME}"
cd "$here/.." || die "cannot enter the repo"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/usage-gaps.XXXXXX")" || die "cannot make a scratch folder"
trap 'rm -rf "$tmp"' EXIT
# GNU timeout is not on a stock Mac; without it a command runs unbounded.
limit_cmd="$(command -v timeout || command -v gtimeout || true)"

reading() { # command -> "value volume", or fails
  local out
  # pipefail: a failed read in the middle of a pipe fails the whole command.
  out="$(${limit_cmd:+"$limit_cmd" "$seconds"} bash -c "set -o pipefail; $1" 2>/dev/null </dev/null)" || return 1
  [[ "$out" != *$'\n'* && "$out" =~ ^\ *([0-9]+(\.[0-9]+)?)\ +([0-9]+)\ *$ ]] || return 1
  printf '%s %s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[3]}"
}

gap() { # id op limit min_volume title command -> one output line
  local got value="-" volume="-" status=open note="not readable"
  if got="$(reading "$6")" || got="$(reading "$6")"; then
    value="${got% *}" volume="${got#* }"
    if [ "$volume" -lt "$4" ]; then
      note="too little data"
    elif awk -v v="$value" -v l="$3" -v op="$2" 'BEGIN { exit !(op == "<=" ? v + 0 <= l + 0 : v + 0 >= l + 0) }'; then
      status=closed note=ok
    else
      note="over the limit"
      [ "$2" = "<=" ] || note="under the limit"
    fi
  fi
  printf '%s\t%s\t%s\t%s %s\tvolume %s of %s\t%s\t%s\n' "$1" "$status" "$value" "$2" "$3" "$volume" "$4" "$note" "$5"
}

ids=()
while IFS=$'\t' read -r id op limit min title command; do
  ids+=("$id")
  gap "$id" "$op" "$limit" "$min" "$title" "$command" >"$tmp/$id" &
done < <(tail -n +2 "$table")
wait

open=0
for id in "${ids[@]}"; do
  line="$(cat "$tmp/$id" 2>/dev/null)"
  [ -n "$line" ] || line="$id"$'\topen\t-\t-\t-\tnot readable\t-'
  printf '%s\n' "$line"
  [[ "$line" == "$id"$'\tclosed\t'* ]] || open=$((open + 1))
done
echo "open_gaps $open"
