#!/bin/bash
# agentbrew/hooks/lib/ci-watch-fail-fast.sh
#
# Watch a CI run or a PR's checks and report the FIRST failed job at once.
# It never cancels the run, so the other jobs keep going.
#
# The loop it supports:
#   1. Default mode: exit 1 on the first failed job, with its failed log lines.
#   2. Fix that failure locally (do not push yet).
#   3. `--rest` mode on the same target: wait for the remaining jobs, then
#      print every failure in one list. Fold them into the same fix, then push.
#
# Usage:
#   ci-watch-fail-fast.sh [--interval S] [--timeout S] OWNER/REPO#N ... (exit on change)
#   ci-watch-fail-fast.sh [--repo OWNER/REPO] [--interval S] [--timeout S] [--no-checks-grace S] [--checks-settle S] [--rest] <run-id|pr-number|pr-url>
#   A number with 6 or more digits is a run ID; a shorter number or a PR URL is a PR.
#   Without --repo: GH_REPO, a recognized git origin, then gh repo view.
#   A new PR has no check runs for a while: "no checks reported" counts as
#   pending for --no-checks-grace seconds (default 600), then as a gh error.
#   After an empty or single-check read, green needs --checks-settle seconds
#   (default 60) without a new check, because CI can register later.
#   While GitHub gives the same answer, the pause doubles from --interval
#   (default 20) up to 120 seconds, or stays at a larger --interval (#2765).
#   At a used-up hourly limit the watcher waits for the reset that the headers
#   of a refused call name (X-Ratelimit-Reset).
#   Watchers of one user share their reads (#2825), in the private folder
#   CI_WATCH_CACHE_DIR (default ~/.cache/agentbrew/ci-watch). A watcher takes a
#   saved answer that is younger than its pause and new to it. Runs of one
#   repository, or several watched PRs on GitHub.com, share one GraphQL read.
#   The folder holds job names,
#   states, IDs and links: no token and no log text.
#   PR mode on github.com also listens for check suite events (gh event
#   listen): while checks are pending, an event starts the next read at once,
#   and with the same answer the pause is 300 seconds (#2768). No event
#   shortens another pause.
#   The watcher deletes its subscription when it ends and no other live watcher
#   uses it, and asks for none for an hour after "limit exceeded" (#2827).
#
# Exit codes: 0 passed; 1 failed; 2 missing flag value; 3 usage or gh error; 124 timeout.
# A TLS or network error (as in an agent sandbox) exits 3 at once, with the cause.
# gh stderr (hints, warnings) is kept apart from the receipt and the job rows.
# With successful jobs, run mode prints "Run <workflow> (<id>) completed with 'success'",
# the same line `gh run watch --exit-status` prints, so verify-before-completion
# accepts it as hosted proof.
# A job cancelled with 0 steps whose annotation says no hosted runner acquired
# it prints "RUNNER CAPACITY: not a code failure; rerun with ..." in place of
# "FAILED" (still exit 1: the check is red until the rerun passes).
#
# Runs under macOS /bin/bash 3.2. Test: bash ci-watch-fail-fast.test.sh

set -uo pipefail

REPO=""
INTERVAL="${CI_WATCH_INTERVAL:-20}"
TIMEOUT=2700
NO_CHECKS_GRACE=600
CHECKS_SETTLE=60
REST=0
TARGET=""
targets=()
LOG_LINES=40

usage() { sed -n '13,20p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 3; }

while [ $# -gt 0 ]; do
  case "$1" in
    --repo|--interval|--timeout|--no-checks-grace|--checks-settle)
      [ "$#" -ge 2 ] || { echo "ci-watch-fail-fast: $1 needs a value" >&2; exit 2; }
      case "$1" in
        --repo) REPO="$2" ;;
        --interval) INTERVAL="$2" ;;
        --timeout) TIMEOUT="$2" ;;
        --no-checks-grace) NO_CHECKS_GRACE="$2" ;;
        --checks-settle) CHECKS_SETTLE="$2" ;;
      esac
      shift 2 ;;
    --repo=*) REPO="${1#--repo=}"; shift ;;
    --interval=*) INTERVAL="${1#--interval=}"; shift ;;
    --timeout=*) TIMEOUT="${1#--timeout=}"; shift ;;
    --no-checks-grace=*) NO_CHECKS_GRACE="${1#--no-checks-grace=}"; shift ;;
    --checks-settle=*) CHECKS_SETTLE="${1#--checks-settle=}"; shift ;;
    --rest) REST=1; shift ;;
    -h|--help) usage ;;
    -*) echo "ci-watch-fail-fast: unknown flag $1" >&2; usage ;;
    *) TARGET="$1"; targets+=("$1"); shift ;;
  esac
done
[ -n "$TARGET" ] || usage
case "$INTERVAL$TIMEOUT$NO_CHECKS_GRACE$CHECKS_SETTLE" in *[!0-9]*) echo "ci-watch-fail-fast: --interval, --timeout, --no-checks-grace and --checks-settle take whole seconds" >&2; exit 3 ;; esac
# A leading zero is decimal: bash arithmetic would read 08 as a bad octal number.
INTERVAL=$((10#0$INTERVAL)) TIMEOUT=$((10#0$TIMEOUT))

if [ "${#targets[@]}" -gt 1 ] || [[ "$TARGET" =~ ^[^/]+/[^/]+[[:space:]#] ]]; then
  lib="$(dirname "${BASH_SOURCE[0]}")"
  # shellcheck source=stdin-json.sh
  source "$lib/stdin-json.sh"
  hook_python -S "$lib/ci-watch-targets.py" "$INTERVAL" "$TIMEOUT" "${targets[@]}"
  exit $?
fi

MODE="pr"
if [[ "$TARGET" =~ ^[0-9]{6,}$ ]]; then MODE=run
elif [[ "$TARGET" =~ /pull/([0-9]+) ]]; then TARGET="${BASH_REMATCH[1]}"
elif ! [[ "$TARGET" =~ ^[0-9]+$ ]]; then echo "ci-watch-fail-fast: target must be a run ID, PR number or PR URL" >&2; exit 3
fi

# SSH can use a host alias that is not a GitHub API hostname.
origin_repo() {
  local url host repo config alias resolved
  url="$(git remote get-url origin 2>/dev/null)" || return 1
  url="${url%/}"
  url="${url%.git}"
  case "$url" in
    *://*) ;;
    # Bash 3.2 (macOS /bin/bash) keeps the backslash of ${url/:/\/}.
    *:*) url="ssh://${url%%:*}/${url#*:}" ;;
    *) return 1 ;;
  esac
  [[ "$url" =~ ^(https?|ssh|git)://([^/@[:space:]]+@)?([[:alnum:]_.-]+(:[0-9]+)?)/([^/[:space:]]+/[^/[:space:]]+)$ ]] || return 1
  host="${BASH_REMATCH[3]}"
  repo="${BASH_REMATCH[5]}"
  case "$url" in
    https://* | http://*) ;;
    *)
      case "$host" in
        github.com | *.github.com) ;;
        *)
          config="${GH_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/gh}/hosts.yml"
          if [ "$host" != "${GH_HOST:-}" ] &&
            ! awk -v prefix="$host:" 'index($0, prefix) == 1 { found = 1; exit } END { exit !found }' "$config" 2>/dev/null; then
            [ "${1:-}" = resolve ] || return 1
            alias="${host%%:*}"
            host="$(ssh -G -- "$alias" 2>/dev/null |
              awk '$1 == "hostname" && !found { hostname = $2; found = 1 } END { if (!found) exit 1; print hostname }')" ||
              return 2
            [[ "$host" =~ ^[[:alnum:]][[:alnum:].-]*$ && "$host" != "$alias" ]] || return 2
            resolved="$(gh repo view "$host/$repo" --json url -q .url 2>/dev/null)" || return 2
            [[ "$resolved" =~ ^https?://([[:alnum:].-]+(:[0-9]+)?)/([^/[:space:]]+/[^/[:space:]]+)/?$ ]] || return 2
            host="${BASH_REMATCH[1]}"
            repo="${BASH_REMATCH[3]}"
          fi
          ;;
      esac
      ;;
  esac
  case "$host" in
    github.com) printf '%s\n' "$repo" ;;
    *) printf '%s/%s\n' "$host" "$repo" ;;
  esac
}

if [ -z "$REPO" ]; then
  origin_status=0
  REPO="${GH_REPO:-$(origin_repo resolve)}" || { origin_status=$?; REPO=""; }
  if [ "$origin_status" = 1 ]; then
    REPO="$(gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null)" || REPO=""
  fi
  [ -n "$REPO" ] || {
    echo "ci-watch-fail-fast: could not resolve a GitHub repository. Re-run with --repo:" >&2
    echo "  bash $0 --repo OWNER/REPO $([ "$REST" = 1 ] && echo '--rest ')$TARGET" >&2
    exit 3
  }
fi

# gh api takes the host of a HOST/OWNER/REPO name apart from the path.
API_HOST="" API_REPO="$REPO"
[[ "$REPO" != */*/* ]] || { API_HOST="${REPO%%/*}"; API_REPO="${REPO#*/}"; }

now() { date +%s; }

# The shared folder of this repository's saved answers. Its owner is the user,
# its scope every watcher of this user on this machine. A watcher that cannot
# make it private reads GitHub itself. CI_WATCH_CACHE_DIR can be a folder with
# other files, so the watcher keeps to its own subfolder: only that one gets
# mode 700, and only the watcher's file names go, a day after their last write.
SHARE=""
SHARE_ROOT=""
open_share() {
  local root="${CI_WATCH_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/agentbrew/ci-watch}/ci-watch-shared" key
  key="${API_HOST:-${GH_HOST:-github.com}}/$API_REPO"
  [[ "$key" =~ ^[[:alnum:]_.:/-]+$ && "/$key/" != */../* ]] || return 0
  (umask 077 && mkdir -p "$root/$key") 2>/dev/null || return 0
  [ -O "$root" ] && [ ! -L "$root" ] && chmod 700 "$root" 2>/dev/null || return 0
  find "$root" -type f -mtime +0 \( -name 'run-*.snap' -o -name 'run-*.meta' -o -name 'run-*.want' \
    -o -name 'run-*.tmp' -o -name 'pr-*.snap' -o -name 'pr-*.page' -o -name 'pr-*.tmp' -o -name 'pr-*.listen.*' -o -name 'pr-*.want.*' \
    -o -name events-limit -o -name owner -o -name 'owner.*' \) -exec rm -f {} + 2>/dev/null
  SHARE="$root/$key"
  SHARE_ROOT="$root"
}
open_share

# A saved answer is one file: "<epoch> <id>", then the answer. The epoch is the
# start of its read. It is written aside and renamed, so a reader never sees
# half of it. A slow reader never replaces a newer answer.
save_answer() { # file epoch id answer
  local saved
  { read -r saved _ <"$1"; } 2>/dev/null
  [[ ! "${saved:-}" =~ ^[0-9]+$ ]] || [ "$saved" -le "$2" ] || return 0
  (umask 077 && printf '%s %s\n%s\n' "$2" "$3" "$4" >"$1.$3.tmp") 2>/dev/null &&
    mv -f "$1.$3.tmp" "$1" 2>/dev/null
}

# Print "#saved <id>" and the answer of a file that is younger than $2 seconds
# ("@T": read at the time T or later) and not the one this watcher read last ($3). $4 = 1 takes only an answer with
# work still pending: a new watch never ends on another watcher's old result.
take_answer() { # file max-age last-id need-pending
  local epoch id body age
  [ -f "$1" ] || return 1
  { read -r epoch id && body="$(cat)"; } <"$1" 2>/dev/null || return 1
  [[ "$epoch" =~ ^[0-9]+$ ]] || return 1
  [ "$id" != "$3" ] || return 1
  if [[ "$2" == @* ]]; then
    [ "$epoch" -ge "${2#@}" ] || return 1
  else
    age=$(($(now) - epoch))
    [ "$age" -ge 0 ] && [ "$age" -lt "$2" ] || return 1
  fi
  if [ "$4" = 1 ]; then
    if [ "$MODE" = run ]; then [[ "$body" != *$'run\tstatus\tcompleted\t'* ]] || return 1
    else [[ "$body" == *$'\tpending\t'* ]] || return 1
    fi
  fi
  printf '#saved %s\n%s\n' "$id" "$body"
}

take_snapshot() {
  take_answer "$file" "$age" "$last" "$pending" ||
    { [ -n "${unbound_file:-}" ] && take_answer "$unbound_file" "$age" "$last" 1; }
}

# Only the reader that removes this acquisition's mark can remove the directory.
release_read_lock() {
  rm "$1" 2>/dev/null && rmdir "$2" 2>/dev/null
}

# A check name can look like the marker, but a check row has tab-separated fields.
is_pr_change() {
  local pattern='^#pr-changed [[:alnum:]]+$'
  [[ "$1" =~ $pattern ]]
}

# Read GitHub for all watchers of one answer, or take what another one read.
# One reader holds the lock. A reader that died, or is older than one pause, is
# replaced. A failed read is never saved, and its lock is free for the backoff.
share_read() { # file lock max-age last-id need-pending fetch...
  local file="$1" lock="$2" age="$3" last="$4" pending="$5"
  local owner since stale=20 out status=0 tries=0 id stamp mark held
  shift 5
  id="$$.$RANDOM.$SECONDS"
  if [ -z "$SHARE" ]; then
    out="$("$@")" || { status=$?; printf '%s\n' "$out"; return "$status"; }
    printf '#saved %s\n%s\n' "$id" "$out"
    return 0
  fi
  mark="$lock/owner.$id"
  [[ "$age" == @* ]] || [ "$age" -le 20 ] || stale=$age
  while :; do
    take_snapshot && return 0
    if (umask 077 && mkdir "$lock" && printf '%s %s\n' "$$" "$(now)" >"$mark") 2>/dev/null; then break; fi
    [ -d "$lock" ] || { SHARE=""; share_read "$file" "$lock" "$age" "$last" "$pending" "$@"; return; }
    owner="" since=""
    for held in "$lock"/owner.* "$lock"/owner; do
      { read -r owner since <"$held"; } 2>/dev/null && break
    done
    tries=$((tries + 1))
    if [ -n "$since" ] && { ! kill -0 "$owner" 2>/dev/null || [ $(($(now) - since)) -ge "$stale" ]; }; then
      release_read_lock "$held" "$lock"
    elif [ -z "$since" ] && [ "$tries" -ge 10 ]; then
      rmdir "$lock" 2>/dev/null && continue
      SHARE=""
      share_read "$file" "$lock" "$age" "$last" "$pending" "$@"
      return
    fi
    /bin/sleep 0.2
  done
  # Another reader can have saved its answer just before it freed the lock.
  if ! take_snapshot; then
    stamp="$(now)"
    if out="$("$@")"; then
      if [ -f "$mark" ]; then
        if [ "${out%%$'\n'*}" = '#pr-unbound' ]; then
          # An individual read has no commit ID. Share only pending rows and
          # keep them separate from any answer tied to a verified head.
          if [[ "$out" == *$'\tpending\t'* && "$out" != *$'\tfail\t'* ]]; then
            save_answer "$unbound_file" "$stamp" "$id" "${out#*$'\n'}"
          fi
        elif ! is_pr_change "$out"; then
          save_answer "$file" "$stamp" "$id" "$out"
        fi
      fi
      printf '#saved %s\n%s\n' "$id" "$out"
    else
      status=$?
      printf '%s\n' "$out"
    fi
  fi
  release_read_lock "$mark" "$lock"
  return "$status"
}

# The body of a `gh api -i` answer: all after the first empty line.
body_of() { awk 'body { print; next } /^\r?$/ { body = 1 }' <<<"$1"; }

# A failed call keeps its headers on stdout: they name the limit's reset.
api_read() { # gh api arguments
  local out
  out="$(gh api -i "$@" ${API_HOST:+--hostname "$API_HOST"})" || { printf '%s\n' "$out"; return 1; }
  body_of "$out"
}

# The error text of a call, without the response headers of `gh api -i`: their
# names hold "RateLimit" on every answer. The status line and Retry-After stay.
without_headers() {
  awk 'tolower($0) ~ /^http\// { head = 1; print; next }
    head && /^\r?$/ { head = 0 }
    !head || tolower($0) ~ /^retry-after:/' <<<"$1"
}

# A TLS or network error will not heal on retry: stop at once and name it.
die_if_unreachable() { # gh-output
  local message cause
  message="$(sed -E "s@https?://[^[:space:]\"'<>]+@@g" <<<"$1")"
  cause="$(grep -i -m 1 -E 'x509:|tls:[[:space:]]|dial tcp([[:space:]:]|$)|certificate (signed by unknown authority|has expired)|(^|[[:space:]:])(no such host|could not resolve (host(name)?|proxy)|connection refused|network is unreachable|i/o timeout)([[:space:][:punct:]]|$)' <<<"$message")" || return 0
  echo "ci-watch-fail-fast: gh cannot reach GitHub (TLS or network error): $cause" >&2
  echo "ci-watch-fail-fast: run this watcher outside the agent sandbox, where gh can verify GitHub's certificate." >&2
  exit 3
}

# One snapshot as TSV lines: name <TAB> state <TAB> job-id <TAB> link.
# Job states are pass | fail | pending | skip. Run mode adds a status row.
# The last column is the raw state, so a queued job that starts is a change.
# Use "-" for an empty column: read joins two tabs and shifts the next one.
view_run() {
  gh run view "$TARGET" --repo "$REPO" --json jobs,status,headSha,conclusion -q '
    (["run", "status", .status, ((.headSha | select(. != "")) // "-"), .conclusion] | @tsv),
    (.jobs[] |
    [.name,
     (if .status != "completed" then "pending"
      elif (.conclusion == "success") then "pass"
      elif (.conclusion == "skipped" or .conclusion == "neutral") then "skip"
      else "fail" end),
     (.databaseId|tostring), .url, .status] | @tsv)'
}

# The same rows for many runs at once, each row behind its run ID.
# shellcheck disable=SC2016 # $r and $s are jq variables.
BATCH_ROWS='.data.nodes[] | select(.databaseId != null) | (.databaseId | tostring) as $r | .checkSuite as $s |
  ([$r, "run", "status", ($s.status | ascii_downcase), (($s.commit.oid | select(. != "")) // "-"),
    (($s.conclusion // "") | ascii_downcase)] | @tsv),
  (if $s.checkRuns.pageInfo.hasNextPage then ([$r, "!more"] | @tsv) else empty end),
  ($s.checkRuns.nodes[] |
    [$r, .name,
     (if .status != "COMPLETED" then "pending"
      elif .conclusion == "SUCCESS" then "pass"
      elif (.conclusion == "SKIPPED" or .conclusion == "NEUTRAL") then "skip"
      else "fail" end),
     (.databaseId | tostring), .detailsUrl, (.status | ascii_downcase)] | @tsv)'

rows_of() { awk -F '\t' -v run="$1" '$1 == run { sub(/^[^\t]*\t/, ""); print }' <<<"$2"; }

query_runs() { # quoted node IDs, comma separated
  api_read graphql -f query="query { nodes(ids: [$1]) { ... on WorkflowRun { databaseId checkSuite { status conclusion commit { oid } checkRuns(first: 100, filterBy: {checkType: LATEST}) { pageInfo { hasNextPage } nodes { name status conclusion databaseId detailsUrl } } } } } }" -q "$BATCH_ROWS"
}

limited() { # stdout of the failed call
  grep -qiE 'rate[ -]?limit|HTTP(/[0-9.]+)?[[:space:]]+429' <<<"$(without_headers "$1"$'\n'"$(cat "$GH_ERR")")"
}

# The node IDs without those that the error names. Their runs are forgotten
# until a watcher asks again. Without a name, only this watcher's run is left.
drop_nodes() { # quoted-ids error-text
  local bad node meta left="$1"
  bad="$(grep -oE "global id of '[[:alnum:]_=-]+'" <<<"$2" | cut -d "'" -f 2)"
  if [ -z "$bad" ]; then printf '"%s"' "$NODE"; return; fi
  for node in $bad; do
    [ "$node" != "$NODE" ] || continue
    left="${left//,\"$node\"/}"
    for meta in ${SHARE:+"$SHARE"/run-*.meta}; do
      [ "$(awk -F '\t' 'NR == 2 { print $1; exit }' "$meta" 2>/dev/null)" != "$node" ] || rm -f "$meta" "${meta%.meta}.want"
    done
  done
  printf '%s' "$left"
}

# One GraphQL query for this run and each run that another watcher of this
# repository asked for in the last 10 minutes. It saves their rows too. A run
# that the query cannot give in full is read alone with `gh run view`.
NODE=""
read_runs() {
  local ids="\"$NODE\"" want run since node out rows own count=1
  for want in ${SHARE:+"$SHARE"/run-*.want}; do
    [ -f "$want" ] || continue
    run="${want##*/run-}"; run="${run%.want}"
    [ "$run" != "$TARGET" ] && [ "$count" -lt 25 ] || continue
    { read -r since <"$want"; } 2>/dev/null || continue
    [[ "$since" =~ ^[0-9]+$ ]] && [ $(($(now) - since)) -lt 600 ] || continue
    node="$(awk -F '\t' 'NR == 2 { print $1; exit }' "$SHARE/run-$run.meta" 2>/dev/null)"
    [[ "$node" =~ ^[[:alnum:]_=-]+$ ]] || continue
    ids="$ids,\"$node\""
    count=$((count + 1))
  done
  if ! out="$(query_runs "$ids")"; then
    # A rate limit goes back to the backoff.
    limited "$out" && { printf '%s\n' "$out"; return 1; }
    # GitHub names a node it cannot read. That run leaves the batches, and the
    # query runs again without it. Any other fault asks for this run alone.
    ids="$(drop_nodes "$ids" "$out$(cat "$GH_ERR")")"
    if ! out="$(query_runs "$ids")"; then
      limited "$out" && { printf '%s\n' "$out"; return 1; }
      view_run
      return
    fi
  fi
  if [ -n "$SHARE" ]; then
    while read -r run; do
      [[ "$run" =~ ^[0-9]+$ ]] || continue
      rows="$(rows_of "$run" "$out")"
      if [[ "$rows" != *'!more'* ]] && [ -f "$mark" ]; then
        save_answer "$SHARE/run-$run.snap" "${stamp:-0}" "$$.$RANDOM.$run" "$rows"
      fi
    done <<<"$(awk -F '\t' -v own="$TARGET" '$1 != own && !seen[$1]++ { print $1 }' <<<"$out")"
  fi
  own="$(rows_of "$TARGET" "$out")"
  if [ -z "$own" ] || [[ "$own" == *'!more'* ]]; then view_run; return; fi
  printf '%s\n' "$own"
}

# The run's node ID, workflow name, head and attempt, in one call.
read_meta() {
  api_read "repos/$API_REPO/actions/runs/$TARGET" -q '[.node_id, .name, .head_sha, (.run_attempt | tostring)] | @tsv'
}

read_checks() {
  local rows
  rows="$(gh pr checks "$TARGET" --repo "$REPO" --json name,bucket,link,state -q '.[] |
    [.name,
     (if .bucket == "pass" then "pass" elif .bucket == "pending" then "pending"
      elif .bucket == "skipping" then "skip" else "fail" end),
     ((.link // "") | capture("/job/(?<id>[0-9]+)").id // "-"),
     ((.link | select(. != "")) // "-"), .state] | @tsv')" || { printf '%s\n' "$rows"; return 1; }
  printf '#pr-unbound\n%s\n' "$rows"
}

# One file per live PR watcher. Multiple watchers of one PR need one alias.
PR_WANT=""
register_pr() {
  [ -n "$SHARE" ] && [ "${API_HOST:-${GH_HOST:-github.com}}" = github.com ] || return 0
  [[ "$TARGET" =~ ^[1-9][0-9]{0,8}$ ]] || return 0
  PR_WANT="$SHARE/pr-$TARGET.want.$$"
  (umask 077 && printf '%s\n' "$PR_HEAD" >"$PR_WANT") 2>/dev/null || PR_WANT=""
}

pr_aliases() {
  local want pr pid head seen=" $TARGET " count=1 aliases="p$TARGET:pullRequest(number:$TARGET){...WatchedPR}"
  for want in "$SHARE"/pr-*.want.*; do
    [ -f "$want" ] || continue
    pr="${want##*/pr-}"; pid="${pr##*.}"; pr="${pr%.want.*}"
    [[ "$pr" =~ ^[1-9][0-9]{0,8}$ && "$pid" =~ ^[1-9][0-9]*$ ]] || continue
    kill -0 "$pid" 2>/dev/null || continue
    [[ "$seen" != *" $pr "* ]] || continue
    { read -r head <"$want"; } 2>/dev/null || head=""
    if [[ "$head" =~ ^[[:alnum:]]+$ ]] && [ -f "$SHARE/pr-$pr-$head.page" ]; then continue; fi
    seen="$seen$pr "
    aliases="$aliases p$pr:pullRequest(number:$pr){...WatchedPR}"
    count=$((count + 1))
    [ "$count" -lt 25 ] || break
  done
  [ "$count" -gt 1 ] || return 1
  printf '%s' "$aliases"
}

query_prs() {
  # shellcheck disable=SC2016 # These are GraphQL variables.
  api_read graphql -f owner="${API_REPO%/*}" -f name="${API_REPO#*/}" -f query='
    query($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) { '"$1"' }
    }
    fragment WatchedPR on PullRequest {
      number headRefOid
      commits(last: 1) {
        nodes { commit { oid statusCheckRollup {
          contexts(first: 100) {
            pageInfo { hasNextPage }
            nodes {
              __typename
              ... on StatusContext { context state targetUrl }
              ... on CheckRun {
                name status conclusion startedAt detailsUrl
                checkSuite { workflowRun { event workflow { name } } }
              }
            }
          }
        } } }
      }
    }' -q "$2"
}

read_prs() {
  local aliases filter out line pr head body current="" current_head="" rows="" own="" changed=""
  if [ -z "$PR_WANT" ] || [ -z "$SHARE" ] || [ -f "$SHARE/pr-$TARGET-$PR_HEAD.page" ] ||
     ! aliases="$(pr_aliases)" ||
     ! filter="$(cat "$(dirname "$0")/ci-watch-pr-rows.jq" 2>/dev/null)"; then
    read_checks
    return
  fi
  if ! out="$(query_prs "$aliases" "$filter")"; then
    limited "$out" && { printf '%s\n' "$out"; return 1; }
    die_if_unreachable "$out$(cat "$GH_ERR")"
    : >"$GH_ERR"
    read_checks
    return
  fi
  # All rows for one PR are contiguous. Publish peer results under the head
  # returned with the checks. An old watch never supplies its own cache key
  # for a peer or uses batched rows for a head it did not resolve.
  while IFS= read -r line; do
    pr="${line%%$'\t'*}"
    if [ "$pr" != "$current" ] && [ -n "$rows" ]; then
      if [ "$current" = "$TARGET" ]; then
        [ "$current_head" != "$PR_HEAD" ] || own="$rows"
      elif [ -f "$mark" ]; then
        save_answer "$SHARE/pr-$current-$current_head.snap" "${stamp:-0}" "$$.$RANDOM.$current" "$rows"
      fi
      rows=""
    fi
    [[ "$pr" =~ ^[1-9][0-9]{0,8}$ ]] || continue
    line="${line#*$'\t'}"; head="${line%%$'\t'*}"
    [[ "$head" =~ ^[[:alnum:]]+$ ]] || continue
    body="${line#*$'\t'}"
    if [ "$pr" = "$TARGET" ] && [ "$head" != "$PR_HEAD" ]; then changed="$head"; fi
    case "$body" in
      '!page')
        [ ! -f "$mark" ] || (umask 077 && : >"$SHARE/pr-$pr-$head.page") 2>/dev/null
        continue ;;
      '!head') continue ;;
    esac
    current="$pr"; current_head="$head"
    rows="${rows:+$rows$'\n'}$body"
  done <<<"$out"$'\nend'
  if [ -n "$changed" ]; then printf '#pr-changed %s\n' "$changed"; return 0; fi
  if [ -z "$own" ]; then read_checks; return; fi
  printf '%s\n' "$own"
}

# A saved answer counts while it is younger than the pause. After an event it
# counts when its read started after the event arrived. A pull request answer
# is saved for the head that this watch started on: a watch of a new head never
# takes the answer of an old one. Without a head, the watcher reads itself.
LAST_ID=""
WOKE_AT=""
CONFIRM_AFTER=""
PR_HEAD=""
snapshot() {
  local age="$PAUSE" first=0 unbound_file
  [ -n "$LAST_ID" ] || first=1
  [ -z "$WOKE_AT" ] || age="@$WOKE_AT"
  if [ "$MODE" = pr ]; then
    [ -z "$CONFIRM_AFTER" ] || age="@$CONFIRM_AFTER"
    [ -z "$PR_WANT" ] || touch "$PR_WANT" 2>/dev/null || PR_WANT=""
    [[ "$PR_HEAD" =~ ^[[:alnum:]]+$ ]] || SHARE=""
    unbound_file="$SHARE/pr-$TARGET-unbound.snap"
    share_read "$SHARE/pr-$TARGET-$PR_HEAD.snap" "$SHARE/prs.lock" "$age" "$LAST_ID" "$first" read_prs
  elif [ -z "$NODE" ]; then
    share_read "$SHARE/run-$TARGET.snap" "$SHARE/runs.lock" "$age" "$LAST_ID" "$first" view_run
  else
    # Renamed into place: a half-written file would drop the run from a batch.
    [ -z "$SHARE" ] || { (umask 077 && now >"$SHARE/run-$TARGET.$$.tmp") &&
      mv -f "$SHARE/run-$TARGET.$$.tmp" "$SHARE/run-$TARGET.want"; } 2>/dev/null
    share_read "$SHARE/run-$TARGET.snap" "$SHARE/runs.lock" "$age" "$LAST_ID" "$first" read_runs
  fi
}

read_pr_head() { gh pr view "$TARGET" --repo "$REPO" --json headRefOid -q .headRefOid; }

stop_changed_pr() {
  echo "ci-watch-fail-fast: PR $TARGET changed from $PR_HEAD to $1. Start a new watch." >&2
  exit 3
}

# A CLI fallback does not return a SHA. Before reporting a terminal result,
# check that its PR still points to the commit this watcher announced.
check_pr_head() {
  local head
  [ -n "$PR_HEAD" ] || return 0
  if ! head="$(read_pr_head)" || [[ ! "$head" =~ ^[[:alnum:]]+$ ]]; then
    echo "ci-watch-fail-fast: could not confirm the head of PR $TARGET" >&2
    exit 3
  fi
  [ "$head" = "$PR_HEAD" ] || stop_changed_pr "$head"
}

# A job that GitHub cancelled before any step ran, because no hosted runner
# took it, is not a code failure. Print the rerun line and return 0 when the
# job is cancelled with 0 steps and an annotation says no runner acquired it.
CAPACITY=0
runner_capacity() { # name job link
  local info conclusion steps run notes
  info="$(gh api "repos/$API_REPO/actions/jobs/$2" ${API_HOST:+--hostname "$API_HOST"} -q '[.conclusion, (.steps // [] | length), .run_id] | @tsv' 2>/dev/null)" || return 1
  IFS=$'\t' read -r conclusion steps run <<<"$info"
  [ "$conclusion" = cancelled ] && [ "$steps" = 0 ] || return 1
  # An empty list (a concurrency or manual cancel) stays FAILED; only an
  # unreadable list falls back to "cancelled with 0 steps" as the signal.
  if ! notes="$(gh api "repos/$API_REPO/check-runs/$2/annotations" ${API_HOST:+--hostname "$API_HOST"} -q '.[].message' 2>/dev/null)"; then
    echo "RUNNER CAPACITY (likely): cancelled with 0 steps, annotations unreadable; rerun with gh run rerun ${run:-<run-id>} --failed --repo $REPO"
  elif grep -qi 'not acquired by runner' <<<"$notes"; then
    echo "RUNNER CAPACITY: not a code failure; rerun with gh run rerun ${run:-<run-id>} --failed --repo $REPO"
  else
    return 1
  fi
  echo "  job: $1"
  [ -n "$3" ] && echo "  $3"
  CAPACITY=1
  return 0
}

# Print the failed log lines of one job, trimmed to the errors.
print_failure() {
  local name="$1" job="$2" link="$3" log hits
  [ "$job" != - ] || job=""
  [ "$link" != - ] || link=""
  [ -n "$job" ] && runner_capacity "$name" "$job" "$link" && return
  echo "FAILED: $name"
  [ -n "$link" ] && echo "  $link"
  if [ -z "$job" ]; then echo "  (no job log: open the link)"; return; fi
  # The jobs log endpoint works while the rest of the run goes on.
  log="$(gh api --allow-escape-sequences "repos/$API_REPO/actions/jobs/$job/logs" ${API_HOST:+--hostname "$API_HOST"} 2>/dev/null | tr -d '\033\r' |
    sed -E 's/\[[0-9;]*m//g; s/^[^0-9]*[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z //')" || log=""
  if [ -z "$log" ]; then echo "  (log not ready: gh run view --job $job --repo $REPO --log-failed)"; return; fi
  # Keep a bounded set of fallback lines while looking for strict errors.
  hits="$(awk -v limit="$LOG_LINES" '
    /##\[error\]|^ *FAIL |AssertionError|Traceback|^not ok|^ *× / && !seen_error[$0]++ {
      print
      if (++errors == limit) exit
    }
    !errors && fallback_count < limit && /Error:|FAIL|✗|[Ee]xpected|exit code [1-9]/ && !seen_fallback[$0]++ {
      fallback[++fallback_count] = $0
    }
    END {
      if (!errors) for (i = 1; i <= fallback_count; i++) print fallback[i]
    }
  ' <<<"$log")"
  [ -n "$hits" ] || hits="$(tail -n 30 <<<"$log")"
  while IFS= read -r l; do echo "  $l"; done <<<"$hits"
}

# gh stderr (hints, warnings) goes to its own file, never into the receipt
# or the job rows, so no stderr line can count as a job (#2030). It is read
# only when gh fails. Lifecycle: one file per watcher process, removed on exit.
GH_ERR="$(mktemp "${TMPDIR:-/tmp}/ci-watch-stderr.XXXXXX")" || { echo "ci-watch-fail-fast: mktemp failed" >&2; exit 3; }
# A queued run can outlive the host's record of its background launch.
# Only advertise a run of this origin. Keep concurrent watches independent.
watch_dir=""
watch_file=""
registered=0
clear_watch() {
  if [ -n "$watch_file" ]; then
    rm -f "$watch_file"
    watch_file=""
  fi
}
# `gh event listen` writes one line to EVENTS for each event. It only wakes
# the next read: events can be lost, so the slow poll stays.
EVENTS=""
LISTENER=""
stop_listener() {
  [ -n "$LISTENER" ] || return 0
  kill "$LISTENER" 2>/dev/null
  wait "$LISTENER" 2>/dev/null
  LISTENER=""
}
# An account holds a limited number of subscriptions (#2827). The watcher
# deletes its own when it ends, unless a live watcher of this user on this
# machine listens to the same pull request: each one leaves a file with its PID.
SUBSCRIPTION=""
USE_FILE=""
free_subscription() {
  local other
  [ -z "$USE_FILE" ] || rm -f "$USE_FILE"
  [ -n "$SUBSCRIPTION" ] || return 0
  if [ -n "$USE_FILE" ]; then
    for other in "${USE_FILE%.*}".*; do
      [ -e "$other" ] || continue
      ! kill -0 "${other##*.}" 2>/dev/null || return 0
      rm -f "$other"
    done
  fi
  GH_HOST=github.com gh event subscription delete "$SUBSCRIPTION" >/dev/null 2>&1
}
trap 'stop_listener; free_subscription; clear_watch; rm -f "$GH_ERR" ${EVENTS:+"$EVENTS"} ${PR_WANT:+"$PR_WANT"}' EXIT

START=$SECONDS

# The reset time of the used-up limit that these response headers name.
reset_in_headers() {
  awk '{ line = tolower($0); sub(/\r$/, "", line) }
    line ~ /^x-ratelimit-remaining:[[:space:]]*0$/ { empty = 1 }
    line ~ /^x-ratelimit-reset:[[:space:]]*[0-9]+$/ { sub(/.*:[[:space:]]*/, "", line); reset = line }
    END { if (!empty || reset == "") exit 1; print reset }' <<<"$1"
}

# Seconds until the used-up hourly limit resets; fails when quota is left. The
# headers of the refused call name it. `gh pr checks` and `gh run view` show no
# headers, so one more call on the same limit (refused too, at no cost) does.
# `gh api rate_limit` is not used: it can disagree with the refusals (#2825).
seconds_to_reset() { # text-of-the-refused-call
  local headers="$1" reset
  if ! grep -qi '^x-ratelimit-remaining:' <<<"$headers"; then
    if [ "$MODE" = run ]; then
      headers="$(gh api -i "repos/$API_REPO" ${API_HOST:+--hostname "$API_HOST"} 2>/dev/null)"
    else
      headers="$(gh api -i graphql -f query='query { viewer { login } }' ${API_HOST:+--hostname "$API_HOST"} 2>/dev/null)"
    fi
  fi
  reset="$(reset_in_headers "$headers")" || return 1
  # One second more: a read at the reset second can still be refused.
  reset=$((reset - $(now) + 1))
  [ "$reset" -gt 0 ] && echo "$reset"
}

# Keep throttled reads out of the ordinary error count. Each successful
# read starts the next one at GitHub's one-minute fallback again.
read_with_backoff() {
  local delay=60 wait_for remaining error text retry_after reset_in note
  until GH_OUTPUT="$("$@" 2>"$GH_ERR")"; do
    error="$(cat "$GH_ERR")${GH_OUTPUT:+$'\n'$GH_OUTPUT}"
    text="$(without_headers "$error")"
    die_if_unreachable "$text"
    # GraphQL (gh pr checks) names the hourly limit without an HTTP status.
    if ! grep -qiE 'API rate limit (already )?exceeded' <<<"$text" &&
       ! grep -qiE 'HTTP(/[0-9.]+)?[[:space:]]+429([^0-9]|$)' <<<"$text" &&
       ! { grep -qiE 'HTTP(/[0-9.]+)?[[:space:]]+403([^0-9]|$)' <<<"$text" &&
           grep -qiE 'rate[ -]?limit|retry-after:' <<<"$text"; }; then
      GH_OUTPUT="$text"
      return 1
    fi

    wait_for=$delay
    note=""
    if reset_in="$(seconds_to_reset "$error")"; then
      wait_for=$reset_in
      note=" until the reset of the hourly limit"
    fi
    retry_after="$(awk 'match(tolower($0), /retry-after:[[:space:]]*[0-9]+/) {
      value = substr($0, RSTART, RLENGTH); sub(/.*:/, "", value); print value + 0; exit
    }' <<<"$error")"
    if [ -n "$retry_after" ] && [ "$retry_after" -gt "$wait_for" ]; then wait_for=$retry_after; fi
    remaining=$((TIMEOUT - (SECONDS - START)))
    if [ "$remaining" -gt 0 ]; then
      [ "$wait_for" -le "$remaining" ] || wait_for=$remaining
      echo "ci-watch-fail-fast: GitHub rate limit, waiting ${wait_for}s$note" >&2
      sleep "$wait_for"
    fi
    if [ "$wait_for" -ge "$remaining" ] || [ $((SECONDS - START)) -ge "$TIMEOUT" ]; then
      echo "ci-watch-fail-fast: timed out after ${TIMEOUT}s waiting for GitHub rate limit" >&2
      exit 124
    fi
    [ -n "$note" ] || delay=$((delay * 2))
    [ "$delay" -le 300 ] || delay=300
  done
}

# Events exist only for a pull request on github.com, and only in a newer gh.
start_listener() {
  local slug="$REPO" help full
  [ "$MODE" = pr ] || return 0
  case "$slug" in
    github.com/*/*) slug="${slug#github.com/}" ;;
    */*/*) return 0 ;;
    *) [ "${GH_HOST:-github.com}" = github.com ] || return 0 ;;
  esac
  help="$(gh event listen --help 2>/dev/null)" && [[ "$help" == *--follow* && "$help" == *--subscription* ]] || return 0
  # After "limit exceeded", no watcher of this user asks again for an hour.
  if [ -n "$SHARE_ROOT" ]; then
    { read -r full <"$SHARE_ROOT/events-limit"; } 2>/dev/null
    [[ ! "${full:-}" =~ ^[0-9]+$ ]] || [ $(($(now) - full)) -ge 3600 ] || return 0
  fi
  # The file comes first, so a watcher that ends now keeps the subscription.
  if [ -n "$SHARE" ]; then
    USE_FILE="$SHARE/pr-$TARGET.listen.$$"
    (umask 077 && : >"$USE_FILE") 2>/dev/null || USE_FILE=""
  fi
  if ! SUBSCRIPTION="$(GH_HOST=github.com gh event subscription create \
    --resource "https://github.com/$slug/pull/$TARGET" \
    --event com.github.pull_request.check_suite.status.changed.v1 --json id --jq .id 2>"$GH_ERR")"; then
    SUBSCRIPTION=""
    if [ -n "$SHARE_ROOT" ] && grep -qi 'subscription limit' "$GH_ERR"; then
      (umask 077 && now >"$SHARE_ROOT/events-limit") 2>/dev/null
    fi
    echo "ci-watch-fail-fast: no event subscription; polling only" >&2
    return 0
  fi
  EVENTS="$(mktemp "${TMPDIR:-/tmp}/ci-watch-events.XXXXXX")" || { EVENTS=""; return 0; }
  # --timeout ends the listener also when the watcher is killed with no trap.
  GH_HOST=github.com gh event listen --subscription "$SUBSCRIPTION" --follow \
    --timeout "$((TIMEOUT + 60))s" </dev/null >>"$EVENTS" 2>/dev/null &
  LISTENER=$!
}

# The pause of a pending read: up to $1 seconds, ended early by an event. If
# the listener dies, sleep on to the pause without events ($2 seconds).
WOKEN=0
EVENT_AT=""
arrival_of() { # file: its last write, GNU or BSD stat
  stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || now
}
pause_for() {
  local left="$1" normal="$2" slept=0 step
  WOKEN=0
  while [ -n "$LISTENER" ] && [ "$left" -gt 0 ]; do
    if [ -s "$EVENTS" ]; then
      EVENT_AT="$(arrival_of "$EVENTS")"
      : >"$EVENTS"
      WOKEN=1
      return
    fi
    if ! kill -0 "$LISTENER" 2>/dev/null; then
      echo "ci-watch-fail-fast: the event listener ended; polling only" >&2
      LISTENER=""
      left=$((normal - slept))
      break
    fi
    step=$((left < 2 ? left : 2))
    sleep "$step"
    left=$((left - step))
    slept=$((slept + step))
  done
  [ "$left" -le 0 ] || sleep "$left"
}

# Receipt: the target this watcher actually resolved. It is also the
# preflight: a TLS or network error stops here, before the start line.
PAUSE=$INTERVAL
WORKFLOW=""
if [ "$MODE" = run ]; then
  RECEIPT="run=$TARGET "
  if read_with_backoff share_read "$SHARE/run-$TARGET.meta" "$SHARE/run-$TARGET.meta.lock" "$INTERVAL" "" 0 read_meta; then
    IFS=$'\t' read -r NODE WORKFLOW head_sha attempt <<<"$(sed 1d <<<"$GH_OUTPUT")"
    [[ "$NODE" =~ ^[[:alnum:]_=-]+$ ]] || NODE=""
    [ -z "$NODE" ] || RECEIPT="run=$TARGET workflow=$WORKFLOW head=$head_sha attempt=$attempt"
  fi
  if [ "$REST" = 0 ] && [ "$REPO" = "$(origin_repo)" ]; then
    watch_dir="$(git rev-parse --absolute-git-dir 2>/dev/null)" || watch_dir=""
  fi
else
  read_with_backoff read_pr_head || GH_OUTPUT=""
  PR_HEAD="$GH_OUTPUT"
  register_pr
  RECEIPT="pr=$TARGET head=$GH_OUTPUT"
fi
echo "ci-watch-fail-fast: repo=$REPO $RECEIPT mode=$([ "$REST" = 1 ] && echo rest || echo first-failure)"

ERRORS=0
LAST_ALL_PASS=""
NEEDS_SETTLE=0
SEEN=$'\n'
GREW=0 # when the PR last listed a new check
MAX_PAUSE=$((INTERVAL > 120 ? INTERVAL : 120))
PREVIOUS=""
# With events, a slow poll every 5 minutes is enough while checks run.
EVENT_PAUSE=$((INTERVAL > 300 ? INTERVAL : 300))
start_listener
while :; do
  read_ok=1
  unbound=0
  read_with_backoff snapshot || read_ok=0
  if [ "$read_ok" = 1 ]; then
    LAST_ID="${GH_OUTPUT%%$'\n'*}"
    LAST_ID="${LAST_ID#'#saved '}"
    if [[ "$GH_OUTPUT" == *$'\n'* ]]; then GH_OUTPUT="${GH_OUTPUT#*$'\n'}"; else GH_OUTPUT=""; fi
    if is_pr_change "$GH_OUTPUT"; then stop_changed_pr "${GH_OUTPUT#'#pr-changed '}"; fi
    if [ "${GH_OUTPUT%%$'\n'*}" = '#pr-unbound' ]; then
      unbound=1
      GH_OUTPUT="${GH_OUTPUT#'#pr-unbound'}"
      GH_OUTPUT="${GH_OUTPUT#$'\n'}"
    fi
    WOKE_AT=""
  fi
  # gh fails on a PR that has no check run yet. That is a queue, not a fault.
  if [ "$read_ok" = 0 ] && [ "$MODE" = pr ] && [ $((SECONDS - START)) -lt "$NO_CHECKS_GRACE" ] &&
     [[ "$GH_OUTPUT" == *"no checks reported on the "* ]]; then
    ERRORS=0
    LAST_ALL_PASS=""
    NEEDS_SETTLE=1
  elif [ "$read_ok" = 0 ]; then
    LAST_ALL_PASS=""
    ERRORS=$((ERRORS + 1))
    if [ "$ERRORS" -ge 3 ]; then echo "ci-watch-fail-fast: gh failed 3 times in a row: $GH_OUTPUT" >&2; exit 3; fi
  else
    ERRORS=0
    total=0; pending=0; failed=""; run_status=""; run_head=""; run_conclusion=""
    while IFS=$'\t' read -r name state job link conclusion; do
      [ -n "$name" ] || continue
      case "$state" in
        status) run_status="$job"; run_head="$link"; run_conclusion="$conclusion"; continue ;;
        pass|skip) ;;
        pending) pending=$((pending + 1)) ;;
        fail) failed="$failed$name"$'\t'"$job"$'\t'"$link"$'\n' ;;
        *) continue ;; # Count only the known states.
      esac
      total=$((total + 1))
      if [ "$MODE" = pr ] && [[ "$SEEN" != *$'\n'"$name/$job"$'\n'* ]]; then
        SEEN="$SEEN$name/$job"$'\n'
        GREW=$SECONDS
      fi
    done <<<"$GH_OUTPUT"

    if [ "$MODE" = pr ] && [ "$total" -le 1 ]; then NEEDS_SETTLE=1; fi

    # No jobs yet is normal in the queue. Never signal a failure or
    # completion as pending, even while fetching the failed job's log.
    if [ -n "$watch_dir" ] && [ -z "$failed" ] && [[ "$run_head" =~ ^[0-9a-f]{40}$ ]] &&
       [[ "$run_status" =~ ^(requested|waiting|pending|queued|in_progress)$ ]]; then
      if [ -z "$watch_file" ]; then
        watch_file="$(mktemp "$watch_dir/agentbrew-ci-$run_head-$$.XXXXXX" 2>/dev/null)" || watch_file=""
        # The Stop hook reads that file, so a chat may end its turn from here.
        if [ -n "$watch_file" ] && [ "$registered" = 0 ]; then
          registered=1
          echo "Watch registered for ${run_head:0:12}."
        fi
      fi
    else
      clear_watch
    fi

    # A workflow can end before creating jobs. Keep this distinct from
    # the success receipt that verifies jobs ran.
    if [ "$total" = 0 ] && [ "$run_status" = completed ] && [ -n "$run_conclusion" ]; then
      echo "Run $TARGET ended with '$run_conclusion' (no jobs)"
      [ "$run_conclusion" = success ] && exit 0
      exit 1
    fi

    if [ -n "$failed" ] && [ "$REST" = 0 ]; then
      [ "$unbound" = 0 ] || check_pr_head
      IFS=$'\t' read -r name job link <<<"$(head -n 1 <<<"$failed")"
      print_failure "$name" "$job" "$link"
      n=$(grep -c . <<<"$failed")
      [ "$n" -gt 1 ] && echo "($((n - 1)) more failed already; --rest lists them.)"
      if [ "$CAPACITY" = 1 ]; then
        echo "The run keeps going ($pending job(s) still running). No code fix is needed: rerun the job above once the run ends, then start a new watch."
        exit 1
      fi
      echo "The run keeps going ($pending job(s) still running). Fix this failure, then run the same command with --rest in the background, with a background timeout of at least $TIMEOUT s (this watcher's --timeout), to collect the other failures before you push."
      exit 1
    fi

    if [ "$total" -gt 0 ] && [ "$pending" = 0 ] &&
       { [ "$MODE" = pr ] || [ "$run_status" = completed ]; }; then
      if [ -n "$failed" ]; then
        [ "$unbound" = 0 ] || check_pr_head
        echo "All jobs finished. $(grep -c . <<<"$failed") failed:"
        while IFS=$'\t' read -r name job link; do
          [ -n "$name" ] && print_failure "$name" "$job" "$link"
        done <<<"$failed"
        [ "$CAPACITY" = 1 ] && echo "Each RUNNER CAPACITY job above needs a rerun, not a code fix."
        echo "Fold every failure above into one fix, then push once."
        exit 1
      fi
      # A replacement job can keep the count unchanged. Compare the full
      # rows in a stable order so a reordered response still confirms green.
      if [ "$MODE" = pr ]; then
        all_pass="$(LC_ALL=C sort <<<"$GH_OUTPUT")" || exit 3
      fi
      if [ "$MODE" = run ] || { [ "$LAST_ALL_PASS" = "$all_pass" ] &&
           { [ "$NEEDS_SETTLE" = 0 ] || [ $((SECONDS - GREW)) -ge "$CHECKS_SETTLE" ]; }; }; then
        if [ "$MODE" = run ]; then
          wf="$WORKFLOW"
        [ -n "$wf" ] || wf="$(gh run view "$TARGET" --repo "$REPO" --json workflowName -q .workflowName 2>/dev/null)"
          echo "Run ${wf:-CI} ($TARGET) completed with 'success'"
        else
          check_pr_head
          echo "All $total checks on PR $TARGET passed."
        fi
        exit 0
      fi
      LAST_ALL_PASS="$all_pass"
    else
      LAST_ALL_PASS=""
    fi
  fi
  remaining=$((TIMEOUT - (SECONDS - START)))
  if [ "$remaining" -le 0 ]; then
    echo "ci-watch-fail-fast: timed out after ${TIMEOUT}s; the run is still going. Re-read it, then start a new watch." >&2
    exit 124
  fi
  # Back off while the answer stays the same. A change or an error resets.
  if [ "$ERRORS" = 0 ] && [ "$GH_OUTPUT" = "$PREVIOUS" ]; then
    UNCHANGED=1
    PAUSE=$((PAUSE * 2))
    [ "$PAUSE" -le "$MAX_PAUSE" ] || PAUSE=$MAX_PAUSE
  else
    UNCHANGED=0
    PAUSE=$INTERVAL
    PREVIOUS="$GH_OUTPUT"
  fi
  wait_for=$PAUSE
  WOKEN=0
  CONFIRM_AFTER=""
  if [ -n "$LAST_ALL_PASS" ]; then
    if [ "$wait_for" -le "$remaining" ]; then
      # Round the cache cutoff up because file stamps have whole seconds.
      CONFIRM_AFTER=$(($(now) + wait_for + (wait_for > 0)))
    else
      LAST_ALL_PASS=""
    fi
  fi
  # Only a pending state listens. The two all-pass reads of a green keep their
  # full pause: a check can register late.
  if [ -n "$LISTENER" ] && [ "$read_ok" = 1 ] && [ "$pending" -gt 0 ]; then
    [ "$UNCHANGED" = 0 ] || wait_for=$EVENT_PAUSE
    # A missed event can leave just one read. Reserve a full confirmation
    # interval and up to five seconds for the first read.
    pending_budget=$remaining
    if [ "$remaining" -gt $((INTERVAL + 5)) ]; then
      pending_budget=$((remaining - INTERVAL - 5))
    fi
    pause_for "$((wait_for < pending_budget ? wait_for : pending_budget))" \
      "$((PAUSE < pending_budget ? PAUSE : pending_budget))"
  else
    sleep "$((wait_for < remaining ? wait_for : remaining))"
  fi
  # The read after an event can lag behind it: do not take it as unchanged.
  [ "$WOKEN" = 0 ] || { PREVIOUS=""; WOKE_AT="$EVENT_AT"; }
done
