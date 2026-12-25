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
#   ci-watch-fail-fast.sh [--repo OWNER/REPO] [--interval S] [--timeout S] [--no-checks-grace S] [--checks-settle S] [--rest] <run-id|pr-number|pr-url>
#   A number with 6 or more digits is a run ID; a shorter number or a PR URL is a PR.
#   Without --repo: GH_REPO, a recognized git origin, then gh repo view.
#   A new PR has no check runs for a while: "no checks reported" counts as
#   pending for --no-checks-grace seconds (default 600), then as a gh error.
#   After such a wait, green also needs --checks-settle seconds (default 60)
#   with no new check, because the first check can register before CI.
#   While GitHub gives the same answer, the pause doubles from --interval
#   (default 20) up to 120 seconds, or stays at a larger --interval (#2765).
#   At a used-up hourly limit the watcher waits for the reset.
#   PR mode on github.com also listens for check suite events (gh event
#   listen): while checks are pending, an event starts the next read at once,
#   and with the same answer the pause is 300 seconds (#2768). No event
#   shortens another pause.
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
    *) TARGET="$1"; shift ;;
  esac
done
[ -n "$TARGET" ] || usage
case "$INTERVAL$TIMEOUT$NO_CHECKS_GRACE$CHECKS_SETTLE" in *[!0-9]*) echo "ci-watch-fail-fast: --interval, --timeout, --no-checks-grace and --checks-settle take whole seconds" >&2; exit 3 ;; esac
# A leading zero is decimal: bash arithmetic would read 08 as a bad octal number.
INTERVAL=$((10#0$INTERVAL)) TIMEOUT=$((10#0$TIMEOUT))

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

# A TLS or network error will not heal on retry: stop at once and name it.
die_if_unreachable() { # gh-output
  local message cause
  message="$(sed -E "s@https?://[^[:space:]\"'<>]+@@g" <<<"$1")"
  cause="$(grep -i -m 1 -E 'x509:|tls:[[:space:]]|dial tcp([[:space:]:]|$)|certificate (signed by unknown authority|has expired)|(^|[[:space:]:])(no such host|could not resolve|connection refused|network is unreachable|i/o timeout)([[:space:][:punct:]]|$)' <<<"$message")" || return 0
  echo "ci-watch-fail-fast: gh cannot reach GitHub (TLS or network error): $cause" >&2
  echo "ci-watch-fail-fast: run this watcher outside the agent sandbox, where gh can verify GitHub's certificate." >&2
  exit 3
}

# One snapshot as TSV lines: name <TAB> state <TAB> job-id <TAB> link.
# Job states are pass | fail | pending | skip. Run mode adds a status row.
# The last column is the raw state, so a queued job that starts is a change.
# Use "-" for an empty column: read joins two tabs and shifts the next one.
snapshot() {
  if [ "$MODE" = run ]; then
    gh run view "$TARGET" --repo "$REPO" --json jobs,status,headSha,conclusion -q '
      (["run", "status", .status, ((.headSha | select(. != "")) // "-"), .conclusion] | @tsv),
      (.jobs[] |
      [.name,
       (if .status != "completed" then "pending"
        elif (.conclusion == "success") then "pass"
        elif (.conclusion == "skipped" or .conclusion == "neutral") then "skip"
        else "fail" end),
       (.databaseId|tostring), .url, .status] | @tsv)'
  else
    gh pr checks "$TARGET" --repo "$REPO" --json name,bucket,link,state -q '.[] |
      [.name,
       (if .bucket == "pass" then "pass" elif .bucket == "pending" then "pending"
        elif .bucket == "skipping" then "skip" else "fail" end),
       ((.link // "") | capture("/job/(?<id>[0-9]+)").id // "-"),
       ((.link | select(. != "")) // "-"), .state] | @tsv'
  fi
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
trap 'stop_listener; clear_watch; rm -f "$GH_ERR" ${EVENTS:+"$EVENTS"}' EXIT

START=$SECONDS

# Seconds until the used-up hourly limit resets; fails when quota is left.
# The limit read itself costs no quota.
seconds_to_reset() {
  local resource=core reset
  [ "$MODE" = run ] || resource=graphql
  reset="$(gh api rate_limit -q ".resources.$resource | select(.remaining == 0) | .reset" ${API_HOST:+--hostname "$API_HOST"} 2>/dev/null)" || return 1
  [[ "$reset" =~ ^[0-9]+$ ]] || return 1
  # One second more: a read at the reset second can still be refused.
  reset=$((reset - $(date +%s) + 1))
  [ "$reset" -gt 0 ] && echo "$reset"
}

# Keep throttled reads out of the ordinary error count. Each successful
# read starts the next one at GitHub's one-minute fallback again.
read_with_backoff() {
  local delay=60 wait_for remaining error retry_after reset_in note
  until GH_OUTPUT="$("$@" 2>"$GH_ERR")"; do
    error="$(cat "$GH_ERR")${GH_OUTPUT:+$'\n'$GH_OUTPUT}"
    die_if_unreachable "$error"
    # GraphQL (gh pr checks) names the hourly limit without an HTTP status.
    if ! grep -qiE 'API rate limit (already )?exceeded' <<<"$error" &&
       ! grep -qiE 'HTTP(/[0-9.]+)?[[:space:]]+429([^0-9]|$)' <<<"$error" &&
       ! { grep -qiE 'HTTP(/[0-9.]+)?[[:space:]]+403([^0-9]|$)' <<<"$error" &&
           grep -qiE 'rate[ -]?limit|retry-after:' <<<"$error"; }; then
      GH_OUTPUT="$error"
      return 1
    fi

    wait_for=$delay
    note=""
    if reset_in="$(seconds_to_reset)"; then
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
  local slug="$REPO" help
  [ "$MODE" = pr ] || return 0
  case "$slug" in
    github.com/*/*) slug="${slug#github.com/}" ;;
    */*/*) return 0 ;;
    *) [ "${GH_HOST:-github.com}" = github.com ] || return 0 ;;
  esac
  help="$(gh event listen --help 2>/dev/null)" && [[ "$help" == *--follow* ]] || return 0
  EVENTS="$(mktemp "${TMPDIR:-/tmp}/ci-watch-events.XXXXXX")" || { EVENTS=""; return 0; }
  # --timeout ends the listener also when the watcher is killed with no trap.
  gh event listen --resource "https://github.com/$slug/pull/$TARGET" \
    --event com.github.pull_request.check_suite.status.changed.v1 --follow \
    --timeout "$((TIMEOUT + 60))s" </dev/null >>"$EVENTS" 2>/dev/null &
  LISTENER=$!
}

# The pause of a pending read: up to $1 seconds, ended early by an event. If
# the listener dies, sleep on to the pause without events ($2 seconds).
WOKEN=0
pause_for() {
  local left="$1" normal="$2" slept=0 step
  WOKEN=0
  while [ -n "$LISTENER" ] && [ "$left" -gt 0 ]; do
    if [ -s "$EVENTS" ]; then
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
if [ "$MODE" = run ]; then
  read_with_backoff gh run view "$TARGET" --repo "$REPO" --json workflowName,headSha,attempt \
    -q '"workflow=\(.workflowName) head=\(.headSha) attempt=\(.attempt)"' || GH_OUTPUT=""
  RECEIPT="run=$TARGET $GH_OUTPUT"
  if [ "$REST" = 0 ] && [ "$REPO" = "$(origin_repo)" ]; then
    watch_dir="$(git rev-parse --absolute-git-dir 2>/dev/null)" || watch_dir=""
  fi
else
  read_with_backoff gh pr view "$TARGET" --repo "$REPO" --json headRefOid -q .headRefOid || GH_OUTPUT=""
  RECEIPT="pr=$TARGET head=$GH_OUTPUT"
fi
echo "ci-watch-fail-fast: repo=$REPO $RECEIPT mode=$([ "$REST" = 1 ] && echo rest || echo first-failure)"

ERRORS=0
LAST_ALL_PASS=""
WAITED=0 # 1 once a read found no checks at all
SEEN=$'\n'
GREW=0 # when the PR last listed a new check
PAUSE=$INTERVAL
MAX_PAUSE=$((INTERVAL > 120 ? INTERVAL : 120))
PREVIOUS=""
# With events, a slow poll every 5 minutes is enough while checks run.
EVENT_PAUSE=$((INTERVAL > 300 ? INTERVAL : 300))
start_listener
while :; do
  read_ok=1
  read_with_backoff snapshot || read_ok=0
  # gh fails on a PR that has no check run yet. That is a queue, not a fault.
  if [ "$read_ok" = 0 ] && [ "$MODE" = pr ] && [ $((SECONDS - START)) -lt "$NO_CHECKS_GRACE" ] &&
     [[ "$GH_OUTPUT" == *"no checks reported on the "* ]]; then
    ERRORS=0
    LAST_ALL_PASS=""
    WAITED=1
  elif [ "$read_ok" = 0 ]; then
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

    # No jobs yet is normal in the queue. Never signal a failure or
    # completion as pending, even while fetching the failed job's log.
    if [ -n "$watch_dir" ] && [ -z "$failed" ] && [[ "$run_head" =~ ^[0-9a-f]{40}$ ]] &&
       [[ "$run_status" =~ ^(requested|waiting|pending|queued|in_progress)$ ]]; then
      if [ -z "$watch_file" ]; then
        watch_file="$(mktemp "$watch_dir/agentbrew-ci-$run_head-$$.XXXXXX" 2>/dev/null)" || watch_file=""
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
        echo "All jobs finished. $(grep -c . <<<"$failed") failed:"
        while IFS=$'\t' read -r name job link; do
          [ -n "$name" ] && print_failure "$name" "$job" "$link"
        done <<<"$failed"
        [ "$CAPACITY" = 1 ] && echo "Each RUNNER CAPACITY job above needs a rerun, not a code fix."
        echo "Fold every failure above into one fix, then push once."
        exit 1
      fi
      # A PR can list only fast checks right after a push: require two
      # all-pass reads with the same check count before calling it green.
      if [ "$MODE" = run ] || { [ "$LAST_ALL_PASS" = "$total" ] &&
           { [ "$WAITED" = 0 ] || [ $((SECONDS - GREW)) -ge "$CHECKS_SETTLE" ]; }; }; then
        if [ "$MODE" = run ]; then
          wf="$(gh run view "$TARGET" --repo "$REPO" --json workflowName -q .workflowName 2>/dev/null)"
          echo "Run ${wf:-CI} ($TARGET) completed with 'success'"
        else
          echo "All $total checks on PR $TARGET passed."
        fi
        exit 0
      fi
      LAST_ALL_PASS="$total"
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
  # Only a pending state listens. The two all-pass reads of a green keep their
  # full pause: a check can register late.
  if [ -n "$LISTENER" ] && [ "$read_ok" = 1 ] && [ "$pending" -gt 0 ]; then
    [ "$UNCHANGED" = 0 ] || wait_for=$EVENT_PAUSE
    pause_for "$((wait_for < remaining ? wait_for : remaining))" "$((PAUSE < remaining ? PAUSE : remaining))"
  else
    sleep "$((wait_for < remaining ? wait_for : remaining))"
  fi
  # The read after an event can lag behind it: do not take it as unchanged.
  [ "$WOKEN" = 0 ] || PREVIOUS=""
done
