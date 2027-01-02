#!/usr/bin/env bash
# shellcheck disable=SC2016
# SC2016: the jq program is single-quoted on purpose.
# List split fixes for the daily report (rule N10, #1700). A split fix is a fix
# PR that was opened after an earlier PR in the same repo merged, merged at most
# 8 hours after it, and touched one of its files. That fix belongs in the
# original PR.
#
#   split-fixes.sh [--days N] [--hours H]
#     Reads the merged PRs of each revamp repo (REVAMP_GH_REPOS), one request
#     per UTC day. HTTP 502 or 504 triggers smaller reads and a daily PR
#     number check. Prints one line per split fix whose merge is in the last
#     N days (default 7): the fix,
#     the PR it followed (the latest one; earlier ones as "also"), the hours
#     between the merges, and the shared files. The last line is the count.
#     H defaults to 8. gh lists at most 100 files per PR, so a longer list is
#     read again over REST (#2665).
#
# A fix PR has a conventional "fix" or "revert" title, or GitHub's "Revert ...".
# A PR opened before the earlier one merged is parallel work, not a fix of it.
#
# Exit codes: 0 no split fix, 1 one or more, 2 a day or the files of a PR could
# not be read, or a list may be cut off (never reported as 0; the message names
# the repo and the day or PR), 64 bad argument.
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
from=$((cut - hours * 3600))

tmp="$(mktemp -d "${TMPDIR:-/tmp}/split-fixes.XXXXXX")" || exit 2
trap 'rm -rf "$tmp"' EXIT
: >"$tmp/all"

list_prs() {
  gh pr list -R "$1" --state merged --search "merged:$2" --limit "$GH_LIMIT" \
    --json number,title,createdAt,mergedAt,files,changedFiles 2>"$tmp/err"
}

check_pr_page() {
  jq -se --argjson lim "$GH_LIMIT" 'length == 1 and (.[0] | type == "array" and length < $lim)' >/dev/null 2>&1 \
    || { echo "split-fixes.sh: the merged PR list of $1 for $2 is unreadable or may be cut off (limit $GH_LIMIT)" >&2; return 2; }
}

gateway_failure() {
  [[ "$1" =~ (^|[[:space:]])HTTP[[:space:]](502|504)([^0-9]|$) ]]
}

read_pr_window() {
  local repo="$1" day="$2" start_hour="$3" hours="$4"
  local first last window page error smaller hour
  # Search ranges include both endpoints. Each second belongs to one window.
  printf -v first '%sT%02d:00:00' "$day" "$start_hour"
  printf -v last '%sT%02d:59:59' "$day" "$((start_hour + hours - 1))"
  window="${first}+00:00..${last}+00:00"
  if page="$(list_prs "$repo" "$window")"; then
    check_pr_page "$repo" "$window" <<<"$page" || return 2
    jq -e --arg first "${first}Z" --arg last "${last}Z" '
      all(.[]; (.mergedAt | type == "string" and . >= $first and . <= $last))
    ' >/dev/null 2>&1 <<<"$page" \
      || { echo "split-fixes.sh: the merged PR list of $repo for $window has a timestamp outside the window" >&2; return 2; }
    printf '%s\n' "$page"
  else
    error="$(tr '\n' ' ' <"$tmp/err")"
    if [ "$hours" -le 1 ] || ! gateway_failure "$error"; then
      echo "split-fixes.sh: cannot read merged PRs of $repo for $window: $error" >&2
      return 2
    fi
    # A failed six-hour read splits into three-hour reads, then into one-hour reads.
    smaller=$((hours >= 6 ? 3 : 1))
    for ((hour = start_hour; hour < start_hour + hours; hour += smaller)); do
      read_pr_window "$repo" "$day" "$hour" "$smaller" || return 2
    done
  fi
}

read_day_windows() {
  local repo="$1" day="$2" search expected hour combined actual

  # REST search omits files and caps each search at 1,000 results (ten pages).
  search="$(gh api --method GET --paginate --slurp search/issues \
    -f "q=repo:$repo is:pr is:merged merged:$day" -f per_page=100 2>"$tmp/err")" \
    || { echo "split-fixes.sh: cannot read daily PR numbers of $repo for $day: $(tr '\n' ' ' <"$tmp/err")" >&2; return 2; }
  expected="$(jq -sce '
    select(length == 1) | .[0] | select(type == "array" and length > 0 and length <= 10)
    | .[0].total_count as $count
    | select(($count | type == "number" and . >= 0 and . <= 1000 and . == floor)
      and all(.[]; .incomplete_results == false and .total_count == $count and (.items | type == "array")))
    | [.[].items[].number]
    | select(length == $count and all(.[]; type == "number" and . > 0 and . == floor)
      and length == (unique | length))
    | sort
  ' 2>/dev/null <<<"$search")" \
    || { echo "split-fixes.sh: the daily PR search of $repo for $day is incomplete or unreadable" >&2; return 2; }

  : >"$tmp/windows" || return 2
  for hour in 0 6 12 18; do
    read_pr_window "$repo" "$day" "$hour" 6 >>"$tmp/windows" || return 2
  done

  combined="$(jq -cs 'add' "$tmp/windows")" || return 2
  jq -e '
    all(.[]; (.number | type == "number" and . > 0 and . == floor)
      and (.changedFiles | type == "number" and . >= 0 and . == floor)
      and (.files | type == "array" and all(.[]; (.path | type == "string"))))
  ' >/dev/null 2>&1 <<<"$combined" \
    || { echo "split-fixes.sh: the merged PR list of $repo for $day contains unreadable PR data" >&2; return 2; }
  jq -e 'length == (unique_by(.number) | length)' >/dev/null <<<"$combined" \
    || { echo "split-fixes.sh: the merged PR list of $repo for $day contains duplicate PR numbers" >&2; return 2; }
  actual="$(jq -c 'map(.number) | sort' <<<"$combined")" || return 2
  [ "$actual" = "$expected" ] \
    || { echo "split-fixes.sh: merged PR numbers differ for $repo on $day (expected $(jq length <<<"$expected") PRs, read $(jq length <<<"$actual"))" >&2; return 2; }
  printf '%s\n' "$combined"
}

# One request per repo and UTC day on the fast path (#2655).
for r in "${GH_REPOS[@]}"; do
  t=$((from / 86400 * 86400))
  while [ "$t" -le "$STORY_NOW" ]; do
    day="$(date -u -r "$t" +%F 2>/dev/null || date -u -d "@$t" +%F)"
    if page="$(list_prs "$r" "$day")"; then
      check_pr_page "$r" "$day" <<<"$page" || exit 2
    else
      error="$(tr '\n' ' ' <"$tmp/err")"
      if gateway_failure "$error"; then
        page="$(read_day_windows "$r" "$day")" || exit 2
      else
        echo "split-fixes.sh: cannot read merged PRs of $r for $day: $error" >&2
        exit 2
      fi
    fi
    # gh stops a PR's file list at 100 with no error (#2665).
    long="$(jq -r '.[] | select(.changedFiles > (.files | length)) | .number' <<<"$page")" || exit 2
    for pr in $long; do
      gh api --paginate "repos/$r/pulls/$pr/files?per_page=100" --jq '.[] | {path: .filename}' >"$tmp/files" 2>"$tmp/err" \
        || { echo "split-fixes.sh: cannot read the files of $r #$pr: $(tr '\n' ' ' <"$tmp/err")" >&2; exit 2; }
      page="$(jq -c --argjson pr "$pr" --slurpfile f "$tmp/files" 'map(if .number == $pr then .files = $f else . end)' <<<"$page")" || exit 2
      # REST has its own limit (3000 files), so check that list too.
      jq -e --argjson pr "$pr" 'all(.[] | select(.number == $pr); (.files | length) >= .changedFiles)' >/dev/null <<<"$page" \
        || { echo "split-fixes.sh: the file list of $r #$pr is cut off ($(jq -s length "$tmp/files") files read)" >&2; exit 2; }
    done
    jq -c --arg r "$r" '.[] + {repo: $r}' <<<"$page" >>"$tmp/all" || exit 2
    t=$((t + 86400))
  done
done

lines="$(jq -rs --argjson cut "$cut" --argjson win "$((hours * 3600))" '
  def hours(s): s / 360 | floor / 10;
  [.[] | {repo, number, title, c: (.createdAt | fromdate), t: (.mergedAt | fromdate), files: [.files[]?.path]}]
  | group_by(.repo)[] as $p
  | if ($p | length) != ($p | unique_by(.number) | length)
    then error("split-fixes.sh: the merged PR list of \($p[0].repo) contains duplicate PR numbers")
    else . end
  | $p | sort_by(.t)[] as $b
  | select($b.t >= $cut and ($b.title | test("^(fix|revert)(\\([^)]*\\))?!?:|^Revert "; "i")))
  | [$p[] | select(.number != $b.number and $b.c >= .t and $b.t - .t <= $win)
      | {number, t, shared: [.files[] | select(IN($b.files[]))]} | select(.shared | length > 0)]
  | sort_by(-.t) as $o
  | select($o | length > 0)
  | ($o | map(.shared[]) | unique) as $f
  | "\($b.repo) #\($b.number) followed #\($o[0].number) by \(hours($b.t - $o[0].t)) h"
    + (if ($o | length) > 1 then " (also #" + ($o[1:] | map(.number | tostring) | join(", #")) + ")" else "" end)
    + ": " + ($f[:5] | join(", ")) + (if ($f | length) > 5 then " and \(($f | length) - 5) more" else "" end)' "$tmp/all")" || exit 2

n=0
[ -z "$lines" ] || { printf '%s\n' "$lines"; n="$(printf '%s\n' "$lines" | wc -l | tr -d ' ')"; }
echo "split fixes: $n in the last $days days (a fix PR within $hours h on the same files; rule N10, #1700)"
[ "$n" -eq 0 ]
