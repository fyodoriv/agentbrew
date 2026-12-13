#!/usr/bin/env bash
# shellcheck disable=SC2016
# SC2016: the jq program is single-quoted on purpose.
# List split fixes for the daily report (rule N10, #1700). A split fix is a fix
# PR that was opened after an earlier PR in the same repo merged, merged at most
# 8 hours after it, and touched one of its files. That fix belongs in the
# original PR.
#
#   split-fixes.sh [--days N] [--hours H]
#     Reads the merged PRs of each revamp repo (REVAMP_GH_REPOS) and prints one
#     line per split fix whose merge is in the last N days (default 7): the fix,
#     the PR it followed (the latest one; earlier ones as "also"), the hours
#     between the merges, and the shared files. The last line is the count.
#     H defaults to 8.
#
# A fix PR has a conventional "fix" or "revert" title, or GitHub's "Revert ...".
# A PR opened before the earlier one merged is parallel work, not a fix of it.
#
# Exit codes: 0 no split fix, 1 one or more, 2 GitHub could not be read or a
# page of results may be cut off (never reported as 0), 64 bad argument.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=tests/helpers.bash
. "$here/tests/helpers.bash"

days=7 hours=8
while [ $# -gt 0 ]; do
  case "$1" in
    --days) days="${2:-}"; shift ;;
    --hours) hours="${2:-}"; shift ;;
    *) echo "split-fixes.sh: unknown argument $1" >&2; exit 64 ;;
  esac
  shift
done
[[ "$days" =~ ^[1-9][0-9]*$ && "$hours" =~ ^[1-9][0-9]*$ ]] || { echo "split-fixes.sh: --days and --hours take whole numbers above 0" >&2; exit 64; }

cut=$((STORY_NOW - days * 86400))
# Read back far enough to find the earlier PR of a fix that merged right at the cut.
since="$(date -u -r "$((cut - hours * 3600))" +%F 2>/dev/null || date -u -d "@$((cut - hours * 3600))" +%F)"

all='[]'
for r in "${GH_REPOS[@]}"; do
  page="$(gh pr list -R "$r" --state merged --search "merged:>=$since" --limit "$GH_LIMIT" \
    --json number,title,createdAt,mergedAt,files 2>/dev/null)" \
    || { echo "split-fixes.sh: cannot read merged PRs of $r" >&2; exit 2; }
  jq -e --argjson lim "$GH_LIMIT" 'type == "array" and length < $lim' >/dev/null 2>&1 <<<"$page" \
    || { echo "split-fixes.sh: the merged PR list of $r is unreadable or may be cut off (limit $GH_LIMIT)" >&2; exit 2; }
  all="$(printf '%s\n%s\n' "$all" "$page" | jq -c --arg r "$r" -s '.[0] + (.[1] | map(. + {repo: $r}))')" || exit 2
done

lines="$(jq -r --argjson cut "$cut" --argjson win "$((hours * 3600))" '
  def hours(s): s / 360 | floor / 10;
  [.[] | {repo, number, title, c: (.createdAt | fromdate), t: (.mergedAt | fromdate), files: [.files[]?.path]}]
  | group_by(.repo)[] as $p
  | $p | sort_by(.t)[] as $b
  | select($b.t >= $cut and ($b.title | test("^(fix|revert)(\\([^)]*\\))?!?:|^Revert "; "i")))
  | [$p[] | select(.number != $b.number and $b.c >= .t and $b.t - .t <= $win)
      | {number, t, shared: [.files[] | select(IN($b.files[]))]} | select(.shared | length > 0)]
  | sort_by(-.t) as $o
  | select($o | length > 0)
  | ($o | map(.shared[]) | unique) as $f
  | "\($b.repo) #\($b.number) followed #\($o[0].number) by \(hours($b.t - $o[0].t)) h"
    + (if ($o | length) > 1 then " (also #" + ($o[1:] | map(.number | tostring) | join(", #")) + ")" else "" end)
    + ": " + ($f[:5] | join(", ")) + (if ($f | length) > 5 then " and \(($f | length) - 5) more" else "" end)' <<<"$all")" || exit 2

n=0
[ -z "$lines" ] || { printf '%s\n' "$lines"; n="$(printf '%s\n' "$lines" | wc -l | tr -d ' ')"; }
echo "split fixes: $n in the last $days days (a fix PR within $hours h on the same files; rule N10, #1700)"
[ "$n" -eq 0 ]
