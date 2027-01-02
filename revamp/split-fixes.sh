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
#     per UTC day. Gateway errors or a truncated gh response trigger smaller
#     PR detail batches and a daily PR number check. Prints one line per split
#     fix in the last N days (default 7): the fix,
#     the PR it followed (the latest one; earlier ones as "also"), the hours
#     between the merges, and the shared files. The last line is the count.
#     H defaults to 8. gh lists at most 100 files per PR, so a longer list is
#     read again over REST, up to three lists at a time (#2665, #3324).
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

file_path_filter='
  def valid_paths:
    type == "array"
    and all(.[]; (.path | type == "string" and length > 0 and (split("/") | all(.[]; . != "" and . != "." and . != ".."))
      and index("\u0000") == null))
    and length == (unique_by(.path) | length);
'

list_prs() {
  gh pr list -R "$1" --state merged --search "merged:$2" --limit "$GH_LIMIT" \
    --json number,title,createdAt,mergedAt,files,changedFiles 2>"$tmp/err"
}

check_pr_page() {
  jq -se --argjson lim "$GH_LIMIT" 'length == 1 and (.[0] | type == "array" and length < $lim)' >/dev/null 2>&1 \
    || { echo "split-fixes.sh: the merged PR list of $1 for $2 is unreadable or may be cut off (limit $GH_LIMIT)" >&2; return 2; }
}

retryable_pr_list_error() {
  [[ "$1" =~ (^|[[:space:]])HTTP[[:space:]](502|504)([^0-9]|$) ||
     "$1" =~ ^[[:space:]]*unexpected\ end\ of\ JSON\ input[[:space:]]*$ ]]
}

read_pr_batch() {
  local repo="$1" day="$2" can_split="$3"
  shift 3
  local declarations='' fields='' number query response error expected half
  local -a args batch
  batch=("$@")
  args=(-f "owner=${repo%%/*}" -f "name=${repo#*/}")
  for number in "$@"; do
    declarations+=", \$p${number}: Int!"
    fields+=" p${number}: pullRequest(number: \$p${number}) { ...Details }"
    args+=(-F "p${number}=$number")
  done
  query='query($owner: String!, $name: String!'"$declarations"') {
    repository(owner: $owner, name: $name) {'"$fields"' }
  }
  fragment Details on PullRequest {
    number title createdAt mergedAt changedFiles files(first: 100) { nodes { path } }
  }'
  if response="$(gh api graphql -f "query=$query" "${args[@]}" 2>"$tmp/err")"; then
    expected="$(jq -nc --args '$ARGS.positional | map(tonumber)' "$@")" || return 2
    jq -sce --arg day "$day" --argjson expected "$expected" "$file_path_filter"'
      select(length == 1) | .[0]
      | select((.errors // []) == [] and (.data.repository | type == "object"))
      | [.data.repository[]]
      | select(all(.[];
        (.number | type == "number")
        and (.title | type == "string")
        and (.createdAt | fromdate | type == "number")
        and (.mergedAt | startswith($day + "T") and (fromdate | type == "number"))
        and (.changedFiles | type == "number" and . >= 0 and . == floor)
        and (.files.nodes | valid_paths)
        and ((.files.nodes | length) <= .changedFiles)))
      | select((map(.number) | sort) == $expected)
      | map(.files = .files.nodes)
    ' 2>/dev/null <<<"$response" \
      || { echo "split-fixes.sh: PR batch of $repo for $day is incomplete or unreadable (#$1 and following)" >&2; return 2; }
  else
    error="$(tr '\n' ' ' <"$tmp/err")"
    if [ "$can_split" = 0 ] || [ "$#" -le 1 ] || ! retryable_pr_list_error "$error"; then
      echo "split-fixes.sh: cannot read PR batch of $repo for $day (#$1 and following): $error" >&2
      return 2
    fi
    half=$(($# / 2))
    read_pr_batch "$repo" "$day" 0 "${batch[@]:0:half}" || return 2
    read_pr_batch "$repo" "$day" 0 "${batch[@]:half}" || return 2
  fi
}

read_day_batches() {
  local repo="$1" day="$2" search expected numbers start
  local -a daily_ids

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
    | select(length == $count and all(.[]; type == "number" and . > 0 and . <= 2147483647 and . == floor)
      and length == (unique | length))
    | sort
  ' 2>/dev/null <<<"$search")" \
    || { echo "split-fixes.sh: the daily PR search of $repo for $day is incomplete or unreadable" >&2; return 2; }

  numbers="$(jq -r '.[]' <<<"$expected")" || return 2
  if [ -z "$numbers" ]; then
    printf '[]\n'
    return
  fi
  # Read validated numbers, one per line. Keep at most ten PRs in each query.
  IFS=$'\n' read -r -d '' -a daily_ids <<<"$numbers" || true
  : >"$tmp/batches" || return 2
  for ((start = 0; start < ${#daily_ids[@]}; start += 10)); do
    read_pr_batch "$repo" "$day" 1 "${daily_ids[@]:start:10}" >>"$tmp/batches" || return 2
  done
  jq -cs 'add' "$tmp/batches"
}

read_long_pr_files() {
  local repo="$1" pr="$2" expected="$3" result="$4"
  gh api --paginate "repos/$repo/pulls/$pr/files?per_page=100" --jq '.[] | {path: .filename}' >"$result.rows" 2>"$result.err" \
    || { echo "split-fixes.sh: cannot read the files of $repo #$pr: $(tr '\n' ' ' <"$result.err")" >&2; return 2; }
  # REST has its own limit (3000 files), so require the exact count here too.
  jq -sce --arg pr "$pr" --argjson expected "$expected" "$file_path_filter"'
    select(valid_paths and length == $expected) | {key: $pr, value: .}
  ' "$result.rows" >"$result.json" 2>/dev/null \
    || { echo "split-fixes.sh: the file list of $repo #$pr is cut off or invalid ($(jq -s length "$result.rows" 2>/dev/null) files read)" >&2; return 2; }
}

wait_for_file_reads() {
  local pid failed=0
  for pid in "$@"; do
    wait "$pid" || failed=2
  done
  return "$failed"
}

append_day_with_full_files() {
  local repo="$1" page="$2" long="$3" dir pr expected ordinal=0 pending=0
  local -a pids=()
  dir="$(mktemp -d "$tmp/long.XXXXXX")" || return 2
  printf '%s\n' "$page" >"$dir/page" || return 2

  while IFS=$'\t' read -r pr expected; do
    ordinal=$((ordinal + 1))
    read_long_pr_files "$repo" "$pr" "$expected" "$dir/pr-$ordinal" &
    pids+=("$!")
    pending=$((pending + 1))
    if [ "$pending" -eq 3 ]; then
      wait_for_file_reads "${pids[@]}" || return 2
      pids=()
      pending=0
    fi
  done <<<"$long"
  if [ "$pending" -gt 0 ]; then
    wait_for_file_reads "${pids[@]}" || return 2
  fi

  # Join the validated records once and keep the order of the daily list.
  jq -nc --arg r "$repo" '
    input as $page | ([inputs] | from_entries) as $files
    | $page[]
    | if .changedFiles > (.files | length)
      then .files = ($files[.number | tostring] // error("missing full file list"))
      else . end
    | . + {repo: $r}
  ' "$dir/page" "$dir"/pr-*.json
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
      if retryable_pr_list_error "$error"; then
        page="$(read_day_batches "$r" "$day")" || exit 2
      else
        echo "split-fixes.sh: cannot read merged PRs of $r for $day: $error" >&2
        exit 2
      fi
    fi
    # gh stops a PR's file list at 100 with no error (#2665).
    long="$(jq -r "$file_path_filter"'
      if all(.[]; (.number | type == "number" and . > 0 and . == floor)
        and (.changedFiles | type == "number" and . >= 0 and . == floor)
        and (.files | valid_paths) and ((.files | length) <= .changedFiles))
      then .[] | select(.changedFiles > (.files | length)) | [.number, .changedFiles] | @tsv
      else error("invalid file data") end
    ' 2>/dev/null <<<"$page")" \
      || { echo "split-fixes.sh: the merged PR list of $r for $day contains invalid file data" >&2; exit 2; }
    if [ -n "$long" ]; then
      append_day_with_full_files "$r" "$page" "$long" >>"$tmp/all" || exit 2
    else
      jq -c --arg r "$r" '.[] + {repo: $r}' <<<"$page" >>"$tmp/all" || exit 2
    fi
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
