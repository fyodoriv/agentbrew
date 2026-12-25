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
#     per UTC day, and prints one line per split fix whose merge is in the last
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

# One request per repo and UTC day: one request for all days gets HTTP 504 on a busy repo (#2655).
for r in "${GH_REPOS[@]}"; do
  t=$((from / 86400 * 86400))
  while [ "$t" -le "$STORY_NOW" ]; do
    day="$(date -u -r "$t" +%F 2>/dev/null || date -u -d "@$t" +%F)"
    page="$(gh pr list -R "$r" --state merged --search "merged:$day" --limit "$GH_LIMIT" \
      --json number,title,createdAt,mergedAt,files,changedFiles 2>"$tmp/err")" \
      || { echo "split-fixes.sh: cannot read merged PRs of $r for $day: $(tr '\n' ' ' <"$tmp/err")" >&2; exit 2; }
    jq -e --argjson lim "$GH_LIMIT" 'type == "array" and length < $lim' >/dev/null 2>&1 <<<"${page:-null}" \
      || { echo "split-fixes.sh: the merged PR list of $r for $day is unreadable or may be cut off (limit $GH_LIMIT)" >&2; exit 2; }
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
