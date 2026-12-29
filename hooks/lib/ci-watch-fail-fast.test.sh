#!/bin/bash
# Test fixture for lib/ci-watch-fail-fast.sh with a fake gh on PATH.
# Run: bash ci-watch-fail-fast.test.sh
# CI_WATCH_CASE accepts a fixture name or shell pattern, e.g. 'prbatch*'.
set -uo pipefail
if [[ -n ${CI_WATCH_CASE+x} && ( -n ${CI:-} || -n ${GITHUB_ACTIONS:-} ) ]]; then
  echo "ci-watch-fail-fast: CI_WATCH_CASE is forbidden in CI" >&2
  exit 1
fi
SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/ci-watch-fail-fast.sh"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/ci-watch-test.XXXXXX")"
trap 'rm -rf "$ROOT"' EXIT
FAIL=0

mkdir -p "$ROOT/bin"
# The fake gh serves the next numbered snapshot on each jobs or checks read
# (the last one repeats), applies -q with jq like gh does, and logs each call.
cat >"$ROOT/bin/gh" <<'FAKE'
#!/bin/bash
# One line per call: a query has many lines. A case with its own clock also
# gets the time of each call.
[ ! -f "$FIX/now" ] || printf '%s\t%s\t%s\n' "$(cat "$FIX/now")" "$1" "${2:-}" >>"$FIX/call-times"
echo "${*//$'\n'/ }" >>"$FIX/calls"
# `gh event listen`: $FIX/listen holds "fail", "event" or "quiet". Without the
# file this gh has no such command. "limit": the account has no free place for a
# subscription.
case "$*" in
  "event listen --help") [ -f "$FIX/listen" ] && printf '      --follow\n      --subscription\n'; exit ;;
  "event subscription create "*)
    [ "$(cat "$FIX/listen")" != limit ] || { echo "HTTP 422: Subscription limit exceeded" >&2; exit 1; }
    echo sub_1; exit ;;
  "event subscription delete "*) exit ;;
  "event listen "*)
    echo $$ >"$FIX/listener.pid"
    case "$(cat "$FIX/listen")" in
      fail) echo "subscription limit reached" >&2; exit 1 ;;
      event) echo '{"type":"com.github.pull_request.check_suite.status.changed.v1"}' ;;
      # Another watcher of this PR reads first, after the event: its answer is
      # saved before this listener prints its line.
      shared-event)
        /bin/sleep 0.3
        printf '%s other\nverify\tfail\t22\t-\tFAILURE\n' "$(($(date +%s) + 2))" \
          >"$CI_WATCH_CACHE_DIR/ci-watch-shared/github.com/o/r/pr-1373-abc123.snap"
        echo '{"type":"com.github.pull_request.check_suite.status.changed.v1"}' ;;
    esac
    exec /bin/sleep 20 ;;
esac
# `gh api -i` prints the response headers first. $FIX/limits.json gives the
# reset of each limit as seconds from now.
headers() { # resource status
  local left=5000 reset=3600
  if [ -f "$FIX/limits.json" ]; then
    left="$(jq -r ".resources.$1.remaining // 5000" "$FIX/limits.json")"
    reset="$(jq -r ".resources.$1.reset // 3600" "$FIX/limits.json")"
  fi
  printf 'HTTP/2.0 %s\r\nX-Ratelimit-Remaining: %s\r\nX-Ratelimit-Reset: %s\r\n\r\n' \
    "$2" "$left" "$(($(date +%s) + reset))"
}
INCLUDE=""
if [ "$1 ${2:-}" = "api -i" ]; then
  INCLUDE=core; [ "$3" != graphql ] || INCLUDE=graphql
  set -- api "${@:3}"
fi
refuse() { # text
  [ -z "$INCLUDE" ] || headers "$INCLUDE" "403 Forbidden"
  echo "$1" >&2
  exit 1
}
case "$*" in
  "api graphql"*viewer*) headers graphql "200 OK"; exit ;;
  "api repos/o/r") headers core "200 OK"; exit ;;
esac
if [ -f "$FIX/error-1" ]; then
  n=$(($(cat "$FIX/attempt" 2>/dev/null || echo 0) + 1))
  echo "$n" >"$FIX/attempt"
  [ ! -s "$FIX/error-$n" ] || refuse "$(cat "$FIX/error-$n")"
fi
# FAKE_GH_FAIL makes every call fail with that stderr line (a TLS error, say).
[ -z "${FAKE_GH_FAIL:-}" ] || refuse "$FAKE_GH_FAIL"
# $FIX/snap-fail makes only the jobs or checks reads fail, with its text on stderr.
# $FIX/no-checks is how many check reads answer like a PR with no check run yet.
case "$*" in "pr checks"*)
  if [ -f "$FIX/no-checks" ]; then
    n=$(($(cat "$FIX/no-checks.n" 2>/dev/null || echo 0) + 1)); echo "$n" >"$FIX/no-checks.n"
    [ "$n" -gt "$(cat "$FIX/no-checks")" ] || { echo "no checks reported on the 'feat/connection-refused' branch" >&2; exit 1; }
  fi ;; esac
case "$*" in "run view"*"--json jobs"*|"api graphql"*nodes*|"pr checks"*)
  [ ! -f "$FIX/snap-fail" ] || refuse "$(cat "$FIX/snap-fail")" ;; esac
case "$*" in "run view"*"--json jobs"*)
  [ ! -f "$FIX/view-fail" ] || refuse "$(cat "$FIX/view-fail")" ;; esac
q=""; args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do [ "${args[$i]}" = "-q" ] && q="${args[$((i + 1))]}"; done
next() { # kind
  local n; n=$(($(cat "$FIX/$1.n" 2>/dev/null || echo 0) + 1)); echo "$n" >"$FIX/$1.n"
  [ -f "$FIX/$1-$n.json" ] || n=$(find "$FIX" -name "$1-*.json" | wc -l | tr -d ' ')
  cat "$FIX/$1-$n.json"
}
[ -z "$INCLUDE" ] || headers "$INCLUDE" "200 OK"
# The next jobs fixture as one run's GraphQL node.
node_of() { # run-id
  next jobs | jq -c --argjson id "$1" 'def up: (. // "") | ascii_upcase;
    {databaseId: $id, checkSuite: {status: (.status | up),
      conclusion: (.conclusion | if . == null or . == "" then null else up end),
      commit: {oid: (.headSha // "")}, checkRuns: {pageInfo: {hasNextPage: false},
      nodes: [.jobs[] | {name, status: (.status | up), conclusion: (.conclusion | up), databaseId, detailsUrl: .url}]}}}'
}
case "$*" in
  "api graphql"*"pullRequest(number:"*)
    for alias in $(grep -oE 'p[0-9]+:pullRequest' <<<"$*" | cut -d: -f1); do
      id="${alias#p}"
      if [ -f "$FIX/rollup-$id.json" ]; then
        jq -c --arg key "$alias" '{($key): .}' "$FIX/rollup-$id.json"
      else
        jq -nc --arg key "$alias" --argjson number "$id" '{($key): {
          number: $number, headRefOid: "abc123", commits: {nodes: [{commit: {oid: "abc123",
            statusCheckRollup: {contexts: {pageInfo: {hasNextPage: false}, nodes: [
              {__typename: "CheckRun", name: "verify", status: "QUEUED", conclusion: null}
            ]}}
          }}]}
        }}'
      fi
    done | jq -s '{data: {repository: (add // {})}}' | jq -r "$q" ;;
  "api graphql"*nodes*)
    [ ! -f "$FIX/hint" ] || cat "$FIX/hint" >&2
    [[ "$*" != *NODE_999* ]] || refuse "gh: Could not resolve to a node with the global id of 'NODE_999'"
    for id in $(grep -oE '"NODE_[0-9]+"' <<<"$*" | tr -dc '0-9\n'); do node_of "$id"; done |
      jq -s '{data: {nodes: .}}' | jq -r "$q" ;;
  "api repos/"*"/actions/runs/"*)
    [ ! -f "$FIX/hint" ] || cat "$FIX/hint" >&2
    id="${2##*/}"
    printf '{"node_id":"NODE_%s","name":"CI","head_sha":"abc123","run_attempt":1}' "$id" | jq -r "$q" ;;
  "api "*"/logs"*)
    if [ -f "$FIX/large-log" ]; then cat "$FIX/large-log"; exit; fi
    printf '2026-11-28T05:14:00.1Z \033[36;1mnpm run verify\033[0m\n2026-11-28T05:14:01.1Z  FAIL  src/a.test.ts > keeps it short\n2026-11-28T05:14:02.1Z AssertionError: expected 406 to be less than 400\n' ;;
  # One job's details and its check-run annotations, from per-job fixtures:
  # a failed job with steps and no annotations unless the case writes one.
  "api "*"/actions/jobs/"*)
    id="${2##*/}"
    if [ -f "$FIX/job-$id.json" ]; then cat "$FIX/job-$id.json"
    else echo '{"conclusion":"failure","steps":[{"name":"x"}],"run_id":1234567}'; fi | jq -r "$q" ;;
  "api "*"/check-runs/"*"/annotations"*)
    id="${2%/annotations}"; id="${id##*/}"
    [ -f "$FIX/annotations-$id.fail" ] && { echo "HTTP 403" >&2; exit 1; }
    if [ -f "$FIX/annotations-$id.json" ]; then cat "$FIX/annotations-$id.json"; else echo '[]'; fi | jq -r "$q" ;;
  "run view"*"--json jobs"*)
    if [ -f "$FIX/hint" ]; then cat "$FIX/hint" >&2; fi
    next jobs | jq -r "$q" ;;
  "run view"*)
    if [ -f "$FIX/hint" ]; then cat "$FIX/hint" >&2; fi
    echo '{"workflowName":"CI","headSha":"abc123","attempt":1}' | jq -r "$q" ;;
  "pr checks"*)
    if [ -f "$FIX/hint" ]; then cat "$FIX/hint" >&2; fi
    if [ -n "${FIX_READER:-}" ]; then
      touch "$FIX/$FIX_READER.started"
      for ((i = 0; i < 150; i++)); do
        [ ! -f "$FIX/$FIX_READER.release" ] || break
        /bin/sleep 0.05
      done
      [ -f "$FIX/$FIX_READER.release" ] || exit 1
    fi
    [ -f "$FIX/slow-reads" ] && /bin/sleep 0.5
    [ -f "$FIX/slow-once" ] && { rm "$FIX/slow-once"; /bin/sleep 2; }
    [ ! -f "$FIX/advance-head" ] || cp "$FIX/advance-head" "$FIX/head"
    next checks | jq -r "$q" ;;
  "repo view github.com/fork/project "*|"repo view github.example.com/fork/project "*)
    [ -f "$FIX/origin-repo-url" ] || exit 1
    cat "$FIX/origin-repo-url" ;;
  "repo view fork/project "*)
    [ -f "$FIX/default-repo-url" ] || exit 1
    cat "$FIX/default-repo-url" ;;
  "repo view"*) [ -f "$FIX/upstream-repo" ] || exit 1; cat "$FIX/upstream-repo" ;;
  "pr view"*)
    if [ -f "$FIX/hint" ]; then cat "$FIX/hint" >&2; fi
    echo "{\"headRefOid\":\"$(cat "$FIX/head" 2>/dev/null || echo abc123)\"}" | jq -r "$q" ;;
  *) echo "fake gh: unexpected $*" >&2; exit 1 ;;
esac
FAKE
cat >"$ROOT/bin/sleep" <<'FAKE'
#!/bin/bash
echo "$1" >>"$FIX/sleeps"
FAKE
cat >"$ROOT/bin/ssh" <<'FAKE'
#!/bin/bash
printf '%s\n' "$*" >>"$FIX/ssh-calls"
[ "$*" = "-G -- alias.example.com" ] && [ -f "$FIX/ssh-config" ] || exit 1
cat "$FIX/ssh-config"
FAKE
chmod +x "$ROOT/bin/gh" "$ROOT/bin/sleep" "$ROOT/bin/ssh"
cat >"$ROOT/bin/date" <<'FAKE'
#!/bin/bash
if [ -f "$FIX/now" ]; then cat "$FIX/now"; else exec /bin/date "$@"; fi
FAKE
chmod +x "$ROOT/bin/date"

job() { # name status conclusion id
  printf '{"name":"%s","status":"%s","conclusion":"%s","databaseId":%s,"url":"https://github.com/o/r/actions/runs/1234567/job/%s"}' "$1" "$2" "$3" "$4" "$4"
}
chk() { # name bucket id
  printf '{"name":"%s","bucket":"%s","link":"https://github.com/o/r/actions/runs/1234567/job/%s"}' "$1" "$2" "$3"
}

# REPO_ARGS and CWD let a case leave out --repo or run inside a git repo.
REPO_ARGS="--repo o/r"
CWD="$ROOT"
BASH_MODE=()
CLOCK_ENV=
run_case() { # label expected-exit want-text... -- args...
  local label="$1" want_exit="$2"; shift 2
  local wants=()
  while [ "$1" != "--" ]; do wants+=("$1"); shift; done; shift
  local out got
  # shellcheck disable=SC2086 # REPO_ARGS is empty or two words.
  out="$(cd "$CWD" && env -u BASH_ENV -u ENV -u GH_REPO -u GH_HOST ${CLOCK_ENV:+BASH_ENV="$CLOCK_ENV"} GIT_CONFIG_GLOBAL=/dev/null GH_CONFIG_DIR="$FIX/gh-config" FIX="$FIX" PATH="$ROOT/bin:$PATH" \
    bash ${BASH_MODE[@]+"${BASH_MODE[@]}"} "$SCRIPT" $REPO_ARGS --interval 0 "$@" 2>&1)"; got=$?
  [ "$got" = "$want_exit" ] || { echo "FAIL $label: expected exit $want_exit, got $got"; echo "$out"; FAIL=1; }
  # A want that starts with "!" is text the output must not contain.
  for w in "${wants[@]}"; do
    if [ "${w#!}" != "$w" ]; then
      ! grep -Fq -- "${w#!}" <<<"$out" || { echo "FAIL $label: output has: ${w#!}"; echo "$out"; FAIL=1; }
    else
      grep -Fq -- "$w" <<<"$out" || { echo "FAIL $label: output lacks: $w"; echo "$out"; FAIL=1; }
    fi
  done
  if grep -q 'cancel' "$FIX/calls" 2>/dev/null; then echo "FAIL $label: the watcher cancelled the run"; FAIL=1; fi
}
# Each case has its own shared folder, never the user's.
fresh() { FIX="$ROOT/$1"; mkdir -p "$FIX"; export CI_WATCH_CACHE_DIR="$FIX/cache"; }
matched=0
selected() {
  # The right side is a shell pattern. No filter means every case.
  [[ $1 == ${CI_WATCH_CASE-*} ]] || return 1
  matched=$((matched + 1))
  fresh "$1"
  if [ -n "${CI_WATCH_CASE+x}" ]; then echo "ci-watch-fail-fast: running $1"; fi
}

# Bound the process externally because a stuck parser never reaches --timeout.
if selected missing; then
  env -u BASH_ENV -u ENV FIX="$FIX" PATH="$ROOT/bin:$PATH" node - "$SCRIPT" <<'JS' || FAIL=1
const { spawnSync } = require("node:child_process");
for (const flag of ["--repo", "--interval", "--timeout", "--no-checks-grace", "--checks-settle"]) {
  const result = spawnSync("bash", [process.argv[2], "1234", flag], { encoding: "utf8", timeout: 1000 });
  if (result.status !== 2 || !result.stderr.includes(flag + " needs a value")) {
    console.error("FAIL", flag, "expected exit 2 and a missing value error, got", result.error?.code ?? result.status, result.stderr);
    process.exitCode = 1;
  }
}
JS
  [ ! -s "$FIX/calls" ] || { echo "FAIL missing value: called gh"; FAIL=1; }
fi

# 1. First failure: exits on the first failed job while another still runs.
if selected first; then
  echo "{\"status\":\"in_progress\",\"jobs\":[$(job A in_progress '' 11),$(job B in_progress '' 12)]}" >"$FIX/jobs-1.json"
  echo "{\"status\":\"in_progress\",\"jobs\":[$(job A completed failure 11),$(job B in_progress '' 12)]}" >"$FIX/jobs-2.json"
  run_case "first failure" 1 "run=1234567 workflow=CI head=abc123 attempt=1" "FAILED: A" \
    "AssertionError: expected 406 to be less than 400" "FAIL  src/a.test.ts" "1 job(s) still running" "--rest in the background" \
    "background timeout of at least 2700 s" -- 1234567
  [ "$(cat "$FIX/jobs.n")" = 2 ] || { echo "FAIL first failure: expected 2 job reads, got $(cat "$FIX/jobs.n")"; FAIL=1; }
fi

# A caller that enables errexit must still receive the watcher's exit 1.
# Use distinct lines so deduplication cannot shrink the input below a pipe buffer.
for style in strict broad; do
  for attempt in 1 2 3; do
    selected "large-$style-$attempt" || continue
    echo "{\"status\":\"in_progress\",\"jobs\":[$(job A completed failure 11),$(job B completed failure 12)]}" >"$FIX/jobs-1.json"
    prefix='AssertionError:'
    [ "$style" = strict ] || prefix='Error:'
    awk -v prefix="$prefix" 'BEGIN { for (i = 1; i <= 2500; i++) printf "%s synthetic receipt %04d %080d\n", prefix, i, i }' >"$FIX/large-log"
    BASH_MODE=(-e)
    run_case "large $style log ($attempt)" 1 "FAILED: A" "$prefix synthetic receipt 0040" \
      "!$prefix synthetic receipt 0041" "The run keeps going" -- 1234567
  done
done
BASH_MODE=()

# 2. --rest waits for every job, then lists all failures in one list.
if selected rest; then
  echo "{\"status\":\"in_progress\",\"jobs\":[$(job A completed failure 11),$(job B in_progress '' 12)]}" >"$FIX/jobs-1.json"
  echo "{\"status\":\"completed\",\"jobs\":[$(job A completed failure 11),$(job B completed timed_out 12),$(job C completed success 13)]}" >"$FIX/jobs-2.json"
  run_case "rest lists all" 1 "All jobs finished. 2 failed:" "FAILED: A" "FAILED: B" "one fix" -- --rest 1234567
fi

# 3. All green: exit 0 with the line verify-before-completion accepts.
# Other cases also use this snapshot.
fresh green
echo "{\"status\":\"completed\",\"jobs\":[$(job A completed success 11),$(job B completed skipped 12)]}" >"$FIX/jobs-1.json"
if selected green; then
  run_case "all pass" 0 "Run CI (1234567) completed with 'success'" -- 1234567
fi

# 4. PR mode: one early green read is not enough when a slower check registers later.
if selected pr; then
  echo "[$(chk lint pass 21)]" >"$FIX/checks-1.json"
  echo "[$(chk lint pass 21),$(chk verify pending 22)]" >"$FIX/checks-2.json"
  echo "[$(chk lint pass 21),$(chk verify fail 22)]" >"$FIX/checks-3.json"
  run_case "pr late check" 1 "pr=1373 head=abc123" "FAILED: verify" -- https://github.com/o/r/pull/1373
fi

# 5. PR mode green needs two equal all-pass reads.
# Other cases also use this snapshot.
fresh prgreen
echo "[$(chk lint pass 21),$(chk verify pass 22)]" >"$FIX/checks-1.json"
if selected prgreen; then
  run_case "pr green" 0 "All 2 checks on PR 1373 passed." -- 1373
  [ "$(cat "$FIX/checks.n")" = 2 ] || { echo "FAIL pr green: expected 2 reads, got $(cat "$FIX/checks.n")"; FAIL=1; }
fi

# 6. Hard timeout.
if selected slow; then
  echo "{\"status\":\"in_progress\",\"jobs\":[$(job A in_progress '' 11)]}" >"$FIX/jobs-1.json"
  run_case "timeout" 124 "timed out" -- --timeout 0 1234567
fi

# A pending run can have no jobs while gh prints a multi-line hint.
if selected backlog; then
  echo '{"status":"pending","jobs":[]}' >"$FIX/jobs-1.json"
  printf 'hint: waiting for jobs\nhint: try gh event listen\n' >"$FIX/hint"
  run_case "pending with hints" 124 "timed out" "!completed with 'success'" -- --timeout 0 1234567

  # Hints cannot supply a missing conclusion or a real job.
  echo '{"status":"completed","jobs":[]}' >"$FIX/jobs-1.json"
  run_case "empty with hints" 124 "timed out" "!completed with 'success'" -- --timeout 0 1234567
fi

# A zero timeout leaves only the first poll to report a terminal conclusion.
if selected startup; then
  echo '{"status":"completed","headSha":"","conclusion":"startup_failure","jobs":[]}' >"$FIX/jobs-1.json"
  run_case "startup failure" 1 "startup_failure" "!timed out" "!still running" -- --timeout 0 1234567
  run_case "startup failure rest" 1 "startup_failure" "!timed out" -- --rest --timeout 0 1234567
fi

if selected emptygreen; then
  echo '{"status":"completed","headSha":"abc123","conclusion":"success","jobs":[]}' >"$FIX/jobs-1.json"
  run_case "empty success" 0 "success" "no jobs" "!completed with 'success'" -- --timeout 0 1234567
fi

if selected queued; then
  echo '{"status":"queued","conclusion":null,"jobs":[]}' >"$FIX/jobs-1.json"
  echo '{"status":"completed","conclusion":"cancelled","jobs":[]}' >"$FIX/jobs-2.json"
  run_case "cancelled in queue" 1 "cancelled" "!timed out" -- --timeout 3 1234567
fi

# gh stderr is never read as a job row, even when a line has the row's shape
# (#2030): a PR with no checks yet waits instead of passing.
if selected prhint; then
  echo '[]' >"$FIX/checks-1.json"
  printf 'hint: waiting for checks\nhint\tpass\t\t\n' >"$FIX/hint"
  run_case "pr hints" 124 "pr=1373 head=abc123 mode=" "timed out" "!checks on PR" -- --timeout 1 1373
  printf 'hint\tpass\t\t\n' >"$FIX/hint"
  echo '{"status":"completed","jobs":[]}' >"$FIX/jobs-1.json"
  run_case "run row-shaped hint" 124 "run=1234567 workflow=CI head=abc123 attempt=1 mode=" "timed out" "!completed with 'success'" -- --timeout 0 1234567
fi

# A TLS error in the loop (stderr only) still stops at once with its cause.
if selected looptls; then
  echo '[]' >"$FIX/checks-1.json"
  echo 'Get "https://api.github.com/graphql": dial tcp: i/o timeout' >"$FIX/snap-fail"
  run_case "loop tls" 3 "cannot reach GitHub" "dial tcp" -- 1373
fi

# The first read is the receipt. Throttle the next three job reads.
if selected throttled; then
  touch "$FIX/error-1"
  for n in 2 3 4; do echo 'HTTP 403: API rate limit exceeded' >"$FIX/error-$n"; done
  cp "$ROOT/green/jobs-1.json" "$FIX/"
  run_case "three rate limits" 0 "Run CI (1234567) completed with 'success'" -- 1234567
  [ "$(paste -sd, "$FIX/sleeps")" = 60,120,240 ] || { echo "FAIL exponential waits"; FAIL=1; }
fi

if selected retryafter; then
  printf 'HTTP 429: Too Many Requests\r\nretry-after: 420\r\n' >"$FIX/error-1"
  echo 'HTTP 429' >"$FIX/error-3"
  echo "[$(chk lint fail 21)]" >"$FIX/checks-1.json"
  run_case "PR throttle" 1 "head=abc123" "FAILED: lint" -- 1373
  [ "$(paste -sd, "$FIX/sleeps")" = 420,60 ] || { echo "FAIL Retry-After or reset"; FAIL=1; }
fi

if selected forbidden; then
  echo 'HTTP 403: Resource not accessible' >"$FIX/snap-fail"
  run_case "permission denied" 3 "gh failed 3 times" -- 1234567
fi

if selected certificate_repo; then
  echo '[]' >"$FIX/checks-1.json"
  printf '%s\n' 'GET https://api.github.com/repos/o/certificate-service/pulls/1373: HTTP 502' >"$FIX/snap-fail"
  REPO_ARGS="--repo o/certificate-service" run_case "certificate in repo name" 3 \
    "gh failed 3 times" "!TLS or network error" -- 1373
  [ "$(grep -c '^pr checks ' "$FIX/calls")" = 3 ] || { echo "FAIL certificate repo: expected three snapshot attempts"; FAIL=1; }
fi

if selected limitedtimeout; then
  echo 'HTTP 429' >"$FIX/snap-fail"
  run_case "rate limit timeout" 124 "timed out" "rate limit" -- --timeout 0 1234567
fi

if selected capped; then
  for n in 1 2 3 4 5; do echo 'HTTP 429' >"$FIX/error-$n"; done
  cp "$ROOT/green/jobs-1.json" "$FIX/"
  run_case "capped backoff" 0 "completed with 'success'" -- 1234567
  [ "$(paste -sd, "$FIX/sleeps")" = 60,120,240,300,300 ] || { echo "FAIL backoff cap"; FAIL=1; }
fi

# GitHub may still add jobs after the visible ones pass.
if selected registering; then
  echo "{\"status\":\"in_progress\",\"jobs\":[$(job A completed success 11)]}" >"$FIX/jobs-1.json"
  run_case "run still active" 124 "timed out" "!completed with 'success'" -- --timeout 0 1234567
fi

# agentbrew#3164: the chat may end its turn only after the pending marker exists.
# The echo wrapper looks for the marker at the moment the line is printed.
head40=0123456789abcdef0123456789abcdef01234567
for kind in pending unwritable red finished; do
  selected "registered-$kind" || continue
  git init -q "$FIX/repo" && git -C "$FIX/repo" remote add origin https://github.com/o/r.git
  cat >"$FIX/env" <<'ENV'
echo() {
  case "$*" in "Watch registered"*) compgen -G "$FIX/repo/.git/agentbrew-ci-*" >/dev/null && builtin echo "marker exists" ;; esac
  builtin echo "$@"
}
ENV
  status=in_progress job_json="$(job A completed success 11)" want_exit=124
  lines=("!Watch registered")
  case "$kind" in
    pending) lines=("marker exists" "Watch registered for 0123456789ab.") ;;
    unwritable) printf '%s\n' 'mktemp() { case "$*" in *agentbrew-ci-*) return 1 ;; esac; command mktemp "$@"; }' >>"$FIX/env" ;;
    red) job_json="$(job A completed failure 11)" want_exit=1 ;;
    finished) status=completed want_exit=0 ;;
  esac
  echo "{\"status\":\"$status\",\"headSha\":\"$head40\",\"jobs\":[$job_json]}" >"$FIX/jobs-1.json"
  CLOCK_ENV="$FIX/env" CWD="$FIX/repo" run_case "registered $kind" "$want_exit" "${lines[@]}" -- --timeout 0 1234567
done

# 7. No --repo: the watcher reads the repo from the git origin, with no
#    network call (the fake gh fails `gh repo view`, as the sandbox does).
for origin in https://github.com/o/r.git git@github.com:o/r.git; do
  selected "origin-${origin%%:*}" || continue
  git init -q "$FIX/repo" && git -C "$FIX/repo" remote add origin "$origin"
  echo "{\"status\":\"completed\",\"jobs\":[$(job A completed success 11)]}" >"$FIX/jobs-1.json"
  REPO_ARGS="" CWD="$FIX/repo" run_case "origin $origin" 0 "repo=o/r run=1234567" "completed with 'success'" -- 1234567
done

for origin in ssh://git@alias.example.com/fork/project.git git@alias.example.com:fork/project.git; do
  selected "alias-${origin%%:*}" || continue
  git init -q "$FIX/repo" && git -C "$FIX/repo" remote add origin "$origin"
  git -C "$FIX/repo" remote add upstream https://github.com/other/project.git
  printf 'other/project\n' >"$FIX/upstream-repo"
  printf 'https://github.com/fork/project\n' >"$FIX/default-repo-url"
  expected_host=github.com
  expected_repo=fork/project
  if [[ $origin != ssh:* ]]; then
    expected_host=github.example.com
    expected_repo="$expected_host/fork/project"
  fi
  printf 'user git\nhostname %s\nport 22\n' "$expected_host" >"$FIX/ssh-config"
  printf 'https://%s/fork/project\n' "$expected_host" >"$FIX/origin-repo-url"
  cp "$ROOT/green/jobs-1.json" "$FIX/"
  BASH_MODE=(-e)
  REPO_ARGS="" CWD="$FIX/repo" run_case "SSH alias $origin" 0 "repo=$expected_repo run=1234567" -- 1234567
  BASH_MODE=()
  if ! grep -Fxq -- '-G -- alias.example.com' "$FIX/ssh-calls" ||
    ! grep -Fq "repo view $expected_host/fork/project " "$FIX/calls" ||
    ! grep -Fq "api -i repos/fork/project/actions/runs/1234567 " "$FIX/calls"; then
    echo "FAIL SSH alias: expected resolution of the named repo on the SSH host"; FAIL=1
  fi
done

if selected alias_lookup_failed; then
  git init -q "$FIX/repo" && git -C "$FIX/repo" remote add origin git@alias.example.com:fork/project.git
  git -C "$FIX/repo" remote add upstream https://github.com/other/project.git
  printf 'other/project\n' >"$FIX/upstream-repo"
  printf 'hostname github.example.com\n' >"$FIX/ssh-config"
  cp "$ROOT/green/jobs-1.json" "$FIX/"
  REPO_ARGS="" CWD="$FIX/repo" run_case "unresolved SSH repository" 3 "--repo OWNER/REPO" "!repo=other/project" -- 1234567
  if grep -q '^api -i ' "$FIX/calls"; then echo "FAIL unresolved SSH repository: watched a run"; FAIL=1; fi
fi

if selected ssh_lookup_failed; then
  git init -q "$FIX/repo" && git -C "$FIX/repo" remote add origin git@alias.example.com:fork/project.git
  printf 'https://github.com/fork/project\n' >"$FIX/default-repo-url"
  cp "$ROOT/green/jobs-1.json" "$FIX/"
  REPO_ARGS="" CWD="$FIX/repo" run_case "unresolved SSH hostname" 3 "--repo OWNER/REPO" -- 1234567
  if [ -s "$FIX/calls" ]; then echo "FAIL unresolved SSH hostname: invoked gh"; FAIL=1; fi
fi

if selected enterprise; then
  git init -q "$FIX/repo" && git -C "$FIX/repo" remote add origin git@github.example.com:o/r.git
  mkdir -p "$FIX/gh-config"
  printf 'github.example.com:\n    git_protocol: ssh\n' >"$FIX/gh-config/hosts.yml"
  cp "$ROOT/green/jobs-1.json" "$FIX/"
  REPO_ARGS="" CWD="$FIX/repo" run_case "configured enterprise origin" 0 "repo=github.example.com/o/r" -- 1234567
  if grep -q '^repo view ' "$FIX/calls"; then echo "FAIL enterprise: queried gh repo view"; FAIL=1; fi
fi

# 8. No --repo and no origin: exit 3 with the exact command to re-run.
if selected norepo; then
  mkdir -p "$FIX/plain"
  REPO_ARGS="" CWD="$FIX/plain" run_case "no origin" 3 "--repo OWNER/REPO 1234567" -- 1234567
fi

# 9. A TLS error exits 3 at once with the cause named, even with a long interval.
if selected tls; then
  echo "{\"status\":\"in_progress\",\"jobs\":[$(job A in_progress '' 11)]}" >"$FIX/jobs-1.json"
  t0=$SECONDS
  FAKE_GH_FAIL='Post "https://api.github.com/graphql": tls: failed to verify certificate: x509: OSStatus -26276' \
    run_case "tls" 3 "cannot reach GitHub" "x509" "outside the agent sandbox" -- --interval 20 1234567
  [ $((SECONDS - t0)) -lt 10 ] || { echo "FAIL tls: took $((SECONDS - t0))s, want under 10s"; FAIL=1; }
  [ "$(grep -c . "$FIX/calls")" = 1 ] || { echo "FAIL tls: expected one call"; FAIL=1; }
fi

# 10. Runner capacity: cancelled, 0 steps, and the "not acquired by Runner"
#     annotation (runs 47372063215 and 47372139525) print RUNNER CAPACITY.
NOT_ACQUIRED='[{"message":"The job was not acquired by Runner of type hosted even after multiple attempts"}]'
if selected capacity; then
  echo "{\"status\":\"in_progress\",\"jobs\":[$(job A completed cancelled 11),$(job B in_progress '' 12)]}" >"$FIX/jobs-1.json"
  echo '{"conclusion":"cancelled","steps":[],"run_id":1234567}' >"$FIX/job-11.json"
  echo "$NOT_ACQUIRED" >"$FIX/annotations-11.json"
  run_case "runner capacity" 1 "RUNNER CAPACITY: not a code failure; rerun with gh run rerun 1234567 --failed" \
    "job: A" "No code fix is needed" "!FAILED: A" "!log not ready" "!Fix this failure" -- 1234567
fi

# 11. PR mode reads the job ID from the check link and names capacity too.
if selected prcapacity; then
  echo "[$(chk lint pass 21),$(chk macos fail 22)]" >"$FIX/checks-1.json"
  echo '{"conclusion":"cancelled","steps":[],"run_id":7654321}' >"$FIX/job-22.json"
  echo "$NOT_ACQUIRED" >"$FIX/annotations-22.json"
  run_case "pr runner capacity" 1 "RUNNER CAPACITY: not a code failure; rerun with gh run rerun 7654321 --failed" "!FAILED: macos" -- 1373
fi

# 12. A cancel with 0 steps and no annotation (concurrency, manual) stays FAILED.
if selected concurrency; then
  echo "{\"status\":\"completed\",\"jobs\":[$(job A completed cancelled 11)]}" >"$FIX/jobs-1.json"
  echo '{"conclusion":"cancelled","steps":[],"run_id":1234567}' >"$FIX/job-11.json"
  run_case "plain cancel" 1 "FAILED: A" "!RUNNER CAPACITY" -- 1234567
fi

# 13. Unreadable annotations fall back to "cancelled with 0 steps" as the signal.
if selected noannotations; then
  echo "{\"status\":\"completed\",\"jobs\":[$(job A completed cancelled 11)]}" >"$FIX/jobs-1.json"
  echo '{"conclusion":"cancelled","steps":[],"run_id":1234567}' >"$FIX/job-11.json"
  touch "$FIX/annotations-11.fail"
  run_case "annotations unreadable" 1 "RUNNER CAPACITY (likely): cancelled with 0 steps" "needs a rerun" "!FAILED: A" -- --rest 1234567
fi

# 14. A cancel after steps ran is a real failure: no annotation read.
if selected cancelsteps; then
  echo "{\"status\":\"completed\",\"jobs\":[$(job A completed cancelled 11)]}" >"$FIX/jobs-1.json"
  echo '{"conclusion":"cancelled","steps":[{"name":"x"}],"run_id":1234567}' >"$FIX/job-11.json"
  echo "$NOT_ACQUIRED" >"$FIX/annotations-11.json"
  run_case "cancel after steps" 1 "FAILED: A" "!RUNNER CAPACITY" -- 1234567
  grep -q annotations "$FIX/calls" && { echo "FAIL cancel after steps: read annotations for a job with steps"; FAIL=1; }
fi

# 15. A new PR has no check runs yet (#1603): wait, do not count a gh error.
if selected nochecks; then
  echo 4 >"$FIX/no-checks"
  echo "[$(chk verify pass 22)]" >"$FIX/checks-1.json"
  run_case "no checks yet" 0 "All 1 checks on PR 1373 passed." "!gh failed" -- --checks-settle 0 1373
fi

# 16. After the grace period, a PR that still has no checks exits 3 and says why.
if selected nochecksever; then
  echo 1000 >"$FIX/no-checks"
  run_case "no checks grace over" 3 "gh failed 3 times" "no checks reported" -- --no-checks-grace 0 1373
  [ "$(cat "$FIX/no-checks.n")" = 3 ] || { echo "FAIL no checks grace over: expected 3 reads"; FAIL=1; }
fi

# 17. After that wait, one small green check is not the set: CI registers later.
# Other cases also use this snapshot.
fresh latecheck
echo 3 >"$FIX/no-checks"
echo "[$(chk 'OSS Readiness' pass 21)]" >"$FIX/checks-1.json"
echo "[$(chk 'OSS Readiness' pass 21)]" >"$FIX/checks-2.json"
echo "[$(chk 'OSS Readiness' pass 21),$(chk CI fail 22)]" >"$FIX/checks-3.json"
if selected latecheck; then
  run_case "late CI after wait" 1 "FAILED: CI" "!checks on PR 1373 passed" -- 1373
fi

# 18. The settle wait stays inside --timeout.
if selected settletimeout; then
  echo 1 >"$FIX/no-checks"
  echo "[$(chk 'OSS Readiness' pass 21)]" >"$FIX/checks-1.json"
  run_case "settle timeout" 124 "timed out" "!checks on PR" -- --checks-settle=600 --timeout 1 1373
fi

# 19. Backoff and the hourly limit (#2765). This sleep advances the watcher's
#     SECONDS, so 30 unchanged minutes need no real waiting.
cat >"$ROOT/clock.sh" <<'CLOCK'
listener_up() {
  local i=0
  [ -f "$FIX/listen" ] || return 0
  while [ ! -s "$FIX/listener.pid" ] && [ "$i" -lt 100 ]; do command /bin/sleep 0.05; i=$((i + 1)); done
}
sleep() { listener_up; echo "$1" >>"$FIX/sleeps"; SECONDS=$((SECONDS + $1)); }
CLOCK
CLOCK_ENV="$ROOT/clock.sh"
slept() { paste -sd, "$FIX/sleeps"; }
total_slept() { awk '{ s += $1 } END { print s + 0 }' "$FIX/sleeps" 2>/dev/null || echo 0; }
# 20. The timeout must allow enough empty polls to exhaust the error budget
# if the watcher stops treating missing checks as pending.
if selected nocheckstimeout; then
  echo 1000 >"$FIX/no-checks"
  run_case "no checks timeout" 124 "timed out" -- --no-checks-grace=600 --interval 20 --timeout 120 1373
  [ "$(cat "$FIX/no-checks.n")" -ge 4 ] && [ "$(total_slept)" -gt 0 ] ||
    { echo "FAIL no checks timeout: expected a wait past three empty polls"; FAIL=1; }
fi

if selected earlycheck; then
  cp "$ROOT/latecheck"/checks-*.json "$FIX/"
  run_case "late CI without empty poll" 1 "FAILED: CI" "!checks on PR" -- --interval 20 1373
  [ "$(cat "$FIX/checks.n")" = 3 ] || { echo "FAIL late CI: expected exit on first red"; FAIL=1; }
fi

if selected lonegreen; then
  cp "$ROOT/latecheck/checks-1.json" "$FIX/"
  run_case "lone green settles" 0 "All 1 checks on PR" -- --interval 20 1373
  [ "$(slept)" = 20,40 ] || { echo "FAIL lone green: expected 60s, got $(slept)"; FAIL=1; }
fi

if selected complete; then
  cp "$ROOT/prgreen/checks-1.json" "$FIX/"
  echo "[$(chk verify pass 22),$(chk lint pass 21)]" >"$FIX/checks-2.json"
  run_case "complete list" 0 "All 2 checks on PR" -- --interval 20 1373
  echo "Complete PR time to green: $(total_slept)s"
  [ "$(slept)" = 20 ] || { echo "FAIL complete list: expected one 20s pause"; FAIL=1; }
fi

if selected replaced; then
  cp "$ROOT/prgreen/checks-1.json" "$FIX/"
  echo "[$(chk lint pass 21),$(chk verify pass 23)]" >"$FIX/checks-2.json"
  echo "[$(chk lint pass 21),$(chk verify fail 23)]" >"$FIX/checks-3.json"
  run_case "replacement needs confirmation" 1 "FAILED: verify" "!checks on PR" -- --interval 20 1373
fi

# The watcher's SECONDS also counts real time, and it takes that off its pauses
# (#2786). So the total may be short by the real seconds of the run, 30 at most.
# It may never be long.
check_total() { # label want real-seconds-of-the-run
  local total short="$3"
  total="$(total_slept)"
  [ "$short" -le 30 ] || short=30
  [ "$total" -le "$2" ] && [ "$total" -ge $(($2 - short)) ] ||
    { echo "FAIL $1: slept ${total}s, want $(($2 - short)) to $2"; FAIL=1; }
}

if selected unchanged; then
  echo "{\"status\":\"queued\",\"jobs\":[$(job A queued '' 11)]}" >"$FIX/jobs-1.json"
  begin=$SECONDS
  run_case "30 unchanged minutes" 124 "timed out after 1800s" -- --interval 20 --timeout 1800 1234567
  reads="$(grep -c '^api -i graphql ' "$FIX/calls")"
  [ "$reads" -le 25 ] || { echo "FAIL unchanged: $reads reads, want at most 25"; FAIL=1; }
  [[ "$(slept)" == 20,40,80,120,120,* ]] || { echo "FAIL unchanged pauses: $(slept)"; FAIL=1; }
  check_total unchanged 1800 $((SECONDS - begin))
fi

if selected changed; then
  for n in 1 2 3; do echo "{\"status\":\"in_progress\",\"jobs\":[$(job A in_progress '' 11),$(job B in_progress '' 12)]}" >"$FIX/jobs-$n.json"; done
  for n in 4 5; do echo "{\"status\":\"in_progress\",\"jobs\":[$(job A completed success 11),$(job B in_progress '' 12)]}" >"$FIX/jobs-$n.json"; done
  echo "{\"status\":\"completed\",\"jobs\":[$(job A completed success 11),$(job B completed success 12)]}" >"$FIX/jobs-6.json"
  run_case "a job change resets the pause" 0 "completed with 'success'" -- --interval 20 1234567
  [ "$(slept)" = 20,40,80,20,40 ] || { echo "FAIL reset pauses: $(slept)"; FAIL=1; }
fi

if selected wide; then
  echo "{\"status\":\"in_progress\",\"jobs\":[$(job A in_progress '' 11)]}" >"$FIX/jobs-1.json"
  run_case "a larger interval stays" 124 "timed out" -- --interval 300 --timeout 700 1234567
  # The last pause is what is left of the time-out, less the real seconds (#2786).
  [[ "$(slept)" =~ ^300,300,(100|9[0-9])$ ]] || { echo "FAIL large interval pauses: $(slept)"; FAIL=1; }
fi

# The error text of REST (run mode) and of GraphQL (PR mode). Four in a row
# are more than the three errors that stop a watch.
for mode in run pr; do
  selected "hourly-$mode" || continue
  echo '{"resources":{"core":{"remaining":0,"reset":900},"graphql":{"remaining":0,"reset":600}}}' >"$FIX/limits.json"
  touch "$FIX/error-1"
  if [ "$mode" = run ]; then
    target=1234567 want=600 done_text="completed with 'success'"
    message='gh: API rate limit already exceeded for user ID 1.'
    cp "$ROOT/green/jobs-1.json" "$FIX/"
  else
    target=1373 want=600 done_text="All 1 checks on PR 1373 passed."
    message='GraphQL: API rate limit already exceeded for user ID 1.'
    echo "[$(chk lint pass 21)]" >"$FIX/checks-1.json"
  fi
  for n in 2 3 4 5; do echo "$message" >"$FIX/error-$n"; done
  run_case "hourly limit ($mode)" 0 "$done_text" "until the reset" "!gh failed" -- --interval 20 --timeout 6000 "$target"
  if [ "$mode" = pr ]; then
    [ "$(tail -n +5 "$FIX/sleeps" | paste -sd, -)" = 20,40 ] ||
      { echo "FAIL hourly PR: expected 60s after reset, got $(slept)"; FAIL=1; }
  fi
  awk -v want="$want" 'NR <= 4 && ($1 < want - 5 || $1 > want + 1) { bad = 1 } END { exit bad || NR < 4 }' "$FIX/sleeps" ||
    { echo "FAIL hourly ($mode): waits $(slept), want about ${want}s"; FAIL=1; }
done

# A limit that resets after --timeout ends the watch on time.
if selected hourlylate; then
  echo '{"resources":{"core":{"remaining":9,"reset":600},"graphql":{"remaining":0,"reset":900}}}' >"$FIX/limits.json"
  echo 'HTTP 403: API rate limit exceeded' >"$FIX/snap-fail"
  run_case "hourly limit past the time-out" 124 "timed out" -- --timeout 100 1234567
  [[ "$(slept)" =~ ^(100|9[0-9])$ ]] || { echo "FAIL hourly past time-out: $(slept)"; FAIL=1; }
fi

# A limit with quota left is a secondary limit: keep the short backoff.
if selected secondary; then
  echo '{"resources":{"core":{"remaining":4000,"reset":900},"graphql":{"remaining":4000,"reset":600}}}' >"$FIX/limits.json"
  touch "$FIX/error-1"
  echo 'HTTP 403: You have exceeded a secondary rate limit' >"$FIX/error-2"
  cp "$ROOT/green/jobs-1.json" "$FIX/"
  run_case "secondary limit" 0 "completed with 'success'" -- 1234567
  [ "$(slept)" = 60 ] || { echo "FAIL secondary limit: $(slept)"; FAIL=1; }
  # A queued job that starts is a change, though it is still pending (#2766).
fi
if selected started; then
  for n in 1 2 3; do echo "{\"status\":\"in_progress\",\"jobs\":[$(job A queued '' 11)]}" >"$FIX/jobs-$n.json"; done
  echo "{\"status\":\"in_progress\",\"jobs\":[$(job A in_progress '' 11)]}" >"$FIX/jobs-4.json"
  echo "{\"status\":\"completed\",\"jobs\":[$(job A completed success 11)]}" >"$FIX/jobs-5.json"
  run_case "a started job resets the pause" 0 "completed with 'success'" -- --interval 20 1234567
  [ "$(slept)" = 20,40,80,20 ] || { echo "FAIL started job pauses: $(slept)"; FAIL=1; }
fi

# A leading zero is decimal, not octal.
if selected leadingzero; then
  echo "{\"status\":\"queued\",\"jobs\":[$(job A queued '' 11)]}" >"$FIX/jobs-1.json"
  cp "$ROOT/green/jobs-1.json" "$FIX/jobs-2.json"
  run_case "leading zeros" 0 "completed with 'success'" "!value too great" -- --interval 08 --timeout 09 1234567
  [ "$(slept)" = 8 ] || { echo "FAIL leading zero pauses: $(slept)"; FAIL=1; }
fi

# A HOST/OWNER/REPO name reads the limit of its own host.
if selected hostlimit; then
  echo '{"resources":{"graphql":{"remaining":0,"reset":900}}}' >"$FIX/limits.json"
  touch "$FIX/error-1"
  echo 'HTTP 403: API rate limit exceeded' >"$FIX/error-2"
  cp "$ROOT/green/jobs-1.json" "$FIX/"
  REPO_ARGS="--repo github.example.com/o/r" run_case "limit of an enterprise host" 0 "until the reset" -- 1234567
  grep -q '^api -i graphql .*--hostname github.example.com$' "$FIX/calls" ||
    { echo "FAIL enterprise limit: no --hostname in the run read"; FAIL=1; }
  # An external status has no Actions job: its link stays the link (#2771).
fi
if selected external; then
  echo '[{"name":"ext","bucket":"fail","state":"FAILURE","link":"https://ci.example.com/build/7"}]' >"$FIX/checks-1.json"
  for rest in "" --rest; do
    run_case "external check $rest" 1 "FAILED: ext" "  https://ci.example.com/build/7" "(no job log: open the link)" \
      "!log not ready" -- $rest 1373
  done
  grep -q '/actions/jobs/' "$FIX/calls" && { echo "FAIL external check: asked for a job"; FAIL=1; }
fi

# A HOST/OWNER/REPO name reads a failed job from its own host (#2771).
if selected hostlog; then
  echo "{\"status\":\"completed\",\"jobs\":[$(job A completed cancelled 11)]}" >"$FIX/jobs-1.json"
  echo '{"conclusion":"cancelled","steps":[],"run_id":1234567}' >"$FIX/job-11.json"
  REPO_ARGS="--repo github.example.com/o/r" run_case "log of an enterprise job" 1 "FAILED: A" "AssertionError" -- 1234567
  for path in jobs/11 check-runs/11/annotations jobs/11/logs; do
    grep -q -- '--hostname github.example.com' <<<"$(grep -E "^api .*repos/o/r/(actions/)?$path( |\$)" "$FIX/calls")" ||
      { echo "FAIL enterprise job: $path not read from its host"; FAIL=1; }
  done
fi

# A queued check that starts is a change, though it is still pending (#2771).
if selected prstarted; then
  for n in 1 2 3; do echo '[{"name":"A","bucket":"pending","state":"QUEUED","link":""}]' >"$FIX/checks-$n.json"; done
  echo '[{"name":"A","bucket":"pending","state":"IN_PROGRESS","link":""}]' >"$FIX/checks-4.json"
  echo '[{"name":"A","bucket":"pass","state":"SUCCESS","link":""}]' >"$FIX/checks-5.json"
  CLOCK_ENV="$ROOT/clock.sh"
  run_case "a started check resets the pause" 0 "All 1 checks on PR 1373 passed." -- --interval 20 1373
  [ "$(slept)" = 20,40,80,20,20 ] || { echo "FAIL started check pauses: $(slept)"; FAIL=1; }
fi
CLOCK_ENV=

# 21. `gh event listen` wakes the next read (#2768); the slow poll stays.
# A tick of this clock takes a little real time, so the listener can run.
cat >"$ROOT/clock-real.sh" <<'CLOCK'
. "${BASH_SOURCE[0]%-real.sh}.sh"
sleep() { listener_up; echo "$1" >>"$FIX/sleeps"; SECONDS=$((SECONDS + $1)); command /bin/sleep 0.05; }
CLOCK
# The watcher deletes its subscription when it ends (#2827).
freed() { # label
  grep -Fxq 'event subscription delete sub_1' "$FIX/calls" || { echo "FAIL $1: the subscription stays"; FAIL=1; }
}
listener_gone() { # label
  [ -s "$FIX/listener.pid" ] || { echo "FAIL $1: no listener started"; FAIL=1; return; }
  ! kill -0 "$(cat "$FIX/listener.pid")" 2>/dev/null || { echo "FAIL $1: the listener outlived the watcher"; FAIL=1; }
}

CLOCK_ENV="$ROOT/clock.sh"
if selected shortdeadline; then
  echo quiet >"$FIX/listen"
  for n in 1 2; do echo "[$(chk verify pending 22)]" >"$FIX/checks-$n.json"; done
  echo "[$(chk verify pass 22)]" >"$FIX/checks-3.json"
  run_case "lost event near deadline" 0 "All 1 checks on PR 1373 passed." -- --interval 20 --timeout 180 1373
  reads="$(grep -c '^pr checks ' "$FIX/calls")"
  [ "$reads" -eq 4 ] || { echo "FAIL short deadline: expected two pending and two green reads, got $reads"; FAIL=1; }
fi

if selected listenquiet; then
  echo quiet >"$FIX/listen"
  touch "$FIX/slow-once" # one read takes 2 real seconds
  echo "[$(chk verify pending 22)]" >"$FIX/checks-1.json"
  begin=$SECONDS
  run_case "30 unchanged minutes with events" 124 "timed out after 1800s" -- --interval 20 --timeout 1800 1373
  reads="$(grep -c '^pr checks ' "$FIX/calls")"
  # One extra read near the deadline can still start a green confirmation.
  [ "$reads" -le 9 ] || { echo "FAIL events: $reads reads in 30 unchanged minutes, want at most 9"; FAIL=1; }
  check_total events 1800 $((SECONDS - begin))
  grep -Fq 'event subscription create --resource https://github.com/o/r/pull/1373 --event com.github.pull_request.check_suite.status.changed.v1' "$FIX/calls" ||
    { echo "FAIL events: wrong subscription call"; FAIL=1; }
  grep -Fq 'event listen --subscription sub_1 --follow' "$FIX/calls" || { echo "FAIL events: wrong listener call"; FAIL=1; }
  listener_gone "time-out"
  freed "time-out"
fi

CLOCK_ENV="$ROOT/clock-real.sh"
if selected listenwake; then
  echo event >"$FIX/listen"
  echo "[$(chk verify pending 22)]" >"$FIX/checks-1.json"
  echo "[$(chk verify fail 22)]" >"$FIX/checks-2.json"
  run_case "an event wakes the read" 1 "FAILED: verify" -- --interval 200 1373
  [ "$(total_slept)" -lt 200 ] || { echo "FAIL wake: waited $(total_slept)s for the second read"; FAIL=1; }
  listener_gone "red"
  freed "red"
fi

if selected listenfail; then
  echo fail >"$FIX/listen"
  for n in 1 2; do echo "[$(chk verify pending 22)]" >"$FIX/checks-$n.json"; done
  echo "[$(chk verify fail 22)]" >"$FIX/checks-3.json"
  run_case "a listener that fails" 1 "FAILED: verify" "polling only" -- --interval 20 1373
  [ "$(total_slept)" -le 60 ] || { echo "FAIL listener failure: waited $(total_slept)s, want the usual pauses"; FAIL=1; }
fi

# Green: an event never shortens the pause between the two all-pass reads.
if selected listengreen; then
  echo quiet >"$FIX/listen"
  for n in 1 2; do echo "[$(chk verify pending 22)]" >"$FIX/checks-$n.json"; done
  echo "[$(chk verify pass 22)]" >"$FIX/checks-3.json"
  CLOCK_ENV="$ROOT/clock.sh"
  begin=$SECONDS
  run_case "green with events" 0 "All 1 checks on PR 1373 passed." -- --interval 120 1373
  check_total green 540 $((SECONDS - begin)) # 120 + 300 + 120
  listener_gone "green"
fi

CLOCK_ENV="$ROOT/clock-real.sh"
if selected listendiesgreen; then
  echo fail >"$FIX/listen"
  touch "$FIX/slow-reads"
  echo "[$(chk lint pass 21),$(chk verify pass 22)]" >"$FIX/checks-1.json"
  run_case "a dead listener during the green confirm" 0 "All 2 checks on PR 1373 passed." -- --interval 20 1373
  [ "$(total_slept)" = 20 ] || { echo "FAIL dead listener: $(total_slept)s between the all-pass reads, want 20"; FAIL=1; }
fi

if selected listennoisygreen; then
  echo event >"$FIX/listen"
  touch "$FIX/slow-reads"
  echo "[$(chk lint pass 21),$(chk verify pass 22)]" >"$FIX/checks-1.json"
  run_case "an event during the green confirm" 0 "All 2 checks on PR 1373 passed." -- --interval 8 1373
  [ "$(total_slept)" = 8 ] || { echo "FAIL noisy listener: $(total_slept)s between the all-pass reads, want 8"; FAIL=1; }
  listener_gone "noisy green"
fi
CLOCK_ENV="$ROOT/clock.sh"

# No listener for another host, and none for a run number.
if selected listenenterprise; then
  echo quiet >"$FIX/listen"
  echo "[$(chk verify fail 22)]" >"$FIX/checks-1.json"
  REPO_ARGS="--repo github.example.com/o/r" run_case "no events on another host" 1 "FAILED: verify" -- 1373
  grep -q '^event ' "$FIX/calls" && { echo "FAIL other host: asked for events"; FAIL=1; }
fi
if selected listenrun; then
  echo quiet >"$FIX/listen"
  cp "$ROOT/green/jobs-1.json" "$FIX/"
  run_case "no events for a run" 0 "completed with 'success'" -- 1234567
  grep -q '^event ' "$FIX/calls" && { echo "FAIL run mode: asked for events"; FAIL=1; }
fi
CLOCK_ENV=

# A killed watcher takes its listener with it.
if selected listenkill; then
  echo quiet >"$FIX/listen"
  echo "[$(chk verify pending 22)]" >"$FIX/checks-1.json"
  env -u BASH_ENV -u ENV -u GH_REPO -u GH_HOST FIX="$FIX" PATH="$ROOT/bin:$PATH" BASH_ENV="$ROOT/clock-real.sh" \
    bash "$SCRIPT" --repo o/r --interval 20 1373 >"$FIX/out" 2>&1 &
  watcher=$!
  for _ in $(seq 100); do [ -s "$FIX/listener.pid" ] && break; /bin/sleep 0.1; done
  kill "$watcher"
  wait "$watcher" 2>/dev/null
  for _ in $(seq 20); do kill -0 "$(cat "$FIX/listener.pid")" 2>/dev/null || break; /bin/sleep 0.1; done
  listener_gone "kill"
  freed "kill"
fi
CLOCK_ENV=

# Another live watcher of the same pull request keeps the subscription.
if selected listenshared; then
  echo quiet >"$FIX/listen"
  echo "[$(chk verify fail 22)]" >"$FIX/checks-1.json"
  users="$CI_WATCH_CACHE_DIR/ci-watch-shared/github.com/o/r"
  mkdir -p "$users"
  : >"$users/pr-1373.listen.$$"
  : >"$users/pr-1373.listen.999999999" # its watcher died without a trap
  run_case "a shared subscription" 1 "FAILED: verify" -- 1373
  grep -q '^event subscription delete' "$FIX/calls" && { echo "FAIL shared: deleted a subscription in use"; FAIL=1; }
  rm "$users/pr-1373.listen.$$"
  run_case "the last watcher" 1 "FAILED: verify" -- 1373
  freed "last watcher"
fi

# After "limit exceeded", no watcher asks for a subscription for an hour.
if selected listenlimit; then
  echo limit >"$FIX/listen"
  echo "[$(chk verify fail 22)]" >"$FIX/checks-1.json"
  run_case "a full subscription limit" 1 "FAILED: verify" "no event subscription" -- 1373
  run_case "the next watcher" 1 "FAILED: verify" -- 1374
  asked="$(grep -c '^event subscription create' "$FIX/calls")"
  [ "$asked" = 1 ] || { echo "FAIL limit: $asked requests for a subscription, want 1"; FAIL=1; }
  grep -q '^event listen --subscription' "$FIX/calls" && { echo "FAIL limit: listened"; FAIL=1; }
  echo "$(($(date +%s) - 3601))" >"$CI_WATCH_CACHE_DIR/ci-watch-shared/events-limit"
  run_case "an hour later" 1 "FAILED: verify" -- 1373
  asked="$(grep -c '^event subscription create' "$FIX/calls")"
  [ "$asked" = 2 ] || { echo "FAIL limit: $asked requests after an hour, want 2"; FAIL=1; }
fi

# 22. Shared reads (#2825): 10 watchers on 5 runs, 30 unchanged minutes. Their
#     clock is one file. It moves to the earliest wake when all of them sleep.
mkdir -p "$ROOT/sim"
cat >"$ROOT/sim/date" <<'FAKE'
#!/bin/bash
cat "$FIX/now"
FAKE
chmod +x "$ROOT/sim/date"
cat >"$ROOT/sim.sh" <<'CLOCK'
sleep() {
  local at low file count wake now live
  read -r now <"$FIX/now"
  at=$((now + $1))
  echo "$at" >"$FIX/sleepers/$$.new" && mv "$FIX/sleepers/$$.new" "$FIX/sleepers/$$"
  while read -r now <"$FIX/now" && [ "$now" -lt "$at" ]; do
    count=0 low=""
    for file in "$FIX/sleepers"/*[0-9]; do
      { read -r wake <"$file"; } 2>/dev/null || continue
      count=$((count + 1))
      [ -n "$low" ] && [ "$low" -le "$wake" ] || low=$wake
    done
    read -r live <"$FIX/live"
    if [ "$count" -ge "$live" ] && [ -n "$low" ] && mkdir "$FIX/tick" 2>/dev/null; then
      read -r now <"$FIX/now"
      [ "$low" -le "$now" ] || { echo "$low" >"$FIX/now.new" && mv "$FIX/now.new" "$FIX/now"; }
      rmdir "$FIX/tick"
    fi
    command /bin/sleep 0.2
  done
  rm -f "$FIX/sleepers/$$"
  SECONDS=$((SECONDS + $1))
}
CLOCK
simulate_watches() { # target number prefix
  local prefix="$1" n running=10 pid got pids=()
  mkdir -p "$FIX/sleepers"
  echo 1000000 >"$FIX/now"
  echo 10 >"$FIX/live"
  for n in 0 1 2 3 4 5 6 7 8 9; do
    env -u BASH_ENV -u ENV -u GH_REPO -u GH_HOST FIX="$FIX" PATH="$ROOT/sim:$ROOT/bin:$PATH" BASH_ENV="$ROOT/sim.sh" \
      bash "$SCRIPT" --repo o/r --interval 20 --timeout 2000 "$prefix$((n % 5))" >"$FIX/out-$n" 2>&1 &
    pids+=($!)
  done
  # A watcher that ended no longer holds the clock.
  while [ "$running" -gt 0 ]; do
    running=0
    for pid in "${pids[@]}"; do ! kill -0 "$pid" 2>/dev/null || running=$((running + 1)); done
    echo "$running" >"$FIX/live.new" && mv "$FIX/live.new" "$FIX/live"
    /bin/sleep 0.1
  done
  for pid in "${pids[@]}"; do
    wait "$pid"; got=$?
    [ "$got" = 124 ] || { echo "FAIL shared: a watcher exited $got, want 124"; FAIL=1; }
  done
}
if selected shared; then
  echo "{\"status\":\"queued\",\"jobs\":[$(job A queued '' 11)]}" >"$FIX/jobs-1.json"
  simulate_watches 123456
  # Count the first 30 minutes only. Near its time-out each watcher makes its own
  # last pause, as long as the real seconds it took, so the ends are not alike.
  reads="$(awk '$1 <= 1001800 { n++ } END { print n + 0 }' "$FIX/call-times")"
  [ "$reads" -le 30 ] || { echo "FAIL shared: $reads calls for 10 watchers, want at most 30"; FAIL=1; }
  echo "shared: $reads calls for 10 watchers on 5 runs in 30 unchanged minutes"
  [ -z "$(find "$FIX/cache" -perm -040 -o -perm -004)" ] || { echo "FAIL shared: the folder is open to others"; FAIL=1; }
fi

if selected prvolume; then
  share="$FIX/cache/ci-watch-shared/github.com/o/r"
  mkdir -p "$share"
  echo "[$(chk verify pending 22)]" >"$FIX/checks-1.json"
  # Start the measurement with all PRs watched, as on a steady polling round.
  for pr in 1370 1371 1372 1373 1374; do touch "$share/pr-$pr.want.$$"; done
  simulate_watches 137
  # The steady-state budget covers recurring reads. Report the one-time head
  # lookups separately, as in the ten-PR cold-start comparison below.
  read -r reads heads <<<"$(awk '$1 <= 1001800 && $2 != "event" {
    if ($2 == "pr" && $3 == "view") heads++; else reads++
  } END { print reads + 0, heads + 0 }' "$FIX/call-times")"
  [ "$reads" -le 30 ] || { echo "FAIL PR volume: $reads polling calls for 10 watchers, want at most 30"; FAIL=1; }
  echo "PR volume: $reads polling calls and $heads startup head lookups for 10 watchers on 5 PRs in 30 unchanged minutes"
fi

# A dead reader does not block: its lock is taken over.
if selected deadreader; then
  mkdir -p "$FIX/cache/ci-watch-shared/github.com/o/r/runs.lock"
  echo "999999 $(date +%s)" >"$FIX/cache/ci-watch-shared/github.com/o/r/runs.lock/owner"
  cp "$ROOT/green/jobs-1.json" "$FIX/"
  run_case "dead reader" 0 "completed with 'success'" -- 1234567
fi

# A new watch never ends on the finished answer that an old watch saved.
if selected rerun; then
  echo "{\"status\":\"completed\",\"jobs\":[$(job A completed failure 11)]}" >"$FIX/jobs-1.json"
  run_case "old red" 1 "FAILED: A" -- --interval 600 1234567
  cp "$ROOT/green/jobs-1.json" "$FIX/jobs-2.json"
  run_case "a new watch reads a finished run again" 0 "completed with 'success'" -- --interval 600 1234567
fi

# A watch of a new head never takes the saved answer of the old one.
if selected headchange; then
  echo "[$(chk unit fail 22),$(chk lint pending 21)]" >"$FIX/checks-1.json"
  echo "[$(chk unit pending 32),$(chk lint pending 31)]" >"$FIX/checks-2.json"
  echo oldsha >"$FIX/head"
  run_case "old head is red" 1 "head=oldsha" "FAILED: unit" -- --interval 600 1373
  echo newsha >"$FIX/head"
  run_case "new head" 124 "head=newsha" "timed out" "!FAILED" -- --interval 600 --timeout 0 1373
fi

# A second watcher of the same head takes the saved pending answer.
if selected prshared; then
  echo "[$(chk verify pending 22)]" >"$FIX/checks-1.json"
  run_case "first PR watch" 124 "timed out" -- --interval 600 --timeout 0 1373
  run_case "second PR watch" 124 "timed out" -- --interval 600 --timeout 0 1373
  [ "$(grep -c '^pr checks ' "$FIX/calls")" = 1 ] || { echo "FAIL pr shared: want one checks read for two watches"; FAIL=1; }
fi

# One wave once these ten PR watches are registered. Count the first head
# lookup of each watcher as well as its checks reads. Help calls use no API.
if selected prbatch; then
  share="$FIX/cache/ci-watch-shared/github.com/o/r"
  mkdir -p "$share"
  echo "[$(chk verify pending 22)]" >"$FIX/checks-1.json"
  for pr in $(seq 1370 1379); do touch "$share/pr-$pr.want.$$"; done
  for pr in $(seq 1370 1379); do
    run_case "batched PR $pr" 124 "pr=$pr head=abc123" "timed out" -- --interval 120 --timeout 0 "$pr"
  done
  head_reads="$(grep -c '^pr view ' "$FIX/calls")"
  check_reads="$(grep -cE '^(pr checks |api -i graphql .*pullRequest\(number:)' "$FIX/calls")"
  echo "PR batch: $((head_reads + check_reads)) API calls for 10 PRs ($head_reads head lookups, $check_reads checks queries)"
  if [ "$head_reads" != 10 ] || [ "$check_reads" != 1 ] || grep -q '^pr checks ' "$FIX/calls"; then
    echo "FAIL PR batch: expected one GraphQL checks query for the 10 PRs"
    FAIL=1
  fi
fi

# Other cases also use this snapshot.
fresh prbatchred
share="$FIX/cache/ci-watch-shared/github.com/o/r"
mkdir -p "$share"
touch "$share/pr-1374.want.$$"
cat >"$FIX/rollup-1373.json" <<'JSON'
{"number":1373,"headRefOid":"abc123","commits":{"nodes":[{"commit":{"oid":"abc123","statusCheckRollup":{
  "contexts":{"pageInfo":{"hasNextPage":false},"nodes":[
    {"__typename":"CheckRun","name":"retry","status":"COMPLETED","conclusion":"FAILURE","startedAt":"2026-12-25T11:00:00Z"},
    {"__typename":"CheckRun","name":"retry","status":"COMPLETED","conclusion":"SUCCESS","startedAt":"2026-12-25T12:00:00Z"},
    {"__typename":"CheckRun","name":"build","status":"IN_PROGRESS","startedAt":"2026-12-25T12:01:00Z"},
    {"__typename":"StatusContext","context":"required-status","state":"FAILURE","targetUrl":"https://example.com/check"},
    {"__typename":"CheckRun","name":"optional","status":"COMPLETED","conclusion":"NEUTRAL"}
  ]}
}}}]}}
JSON
if selected prbatchred; then
  run_case "first failure in a batched PR" 1 "FAILED: required-status" "!FAILED: retry" "1 job(s) still running" -- 1373
  if [ "$(grep -c '^api -i graphql .*pullRequest(number:' "$FIX/calls")" != 1 ] || grep -q '^pr checks ' "$FIX/calls"; then
    echo "FAIL batched PR failure: the watcher did not use one batched read"; FAIL=1
  fi
fi

if selected prbatchname; then
  share="$FIX/cache/ci-watch-shared/github.com/o/r"
  mkdir -p "$share"
  touch "$share/pr-1374.want.$$"
  jq '.commits.nodes[0].commit.statusCheckRollup.contexts.nodes |= [.[0] | .name = "#pr-changed abc"]' \
    "$ROOT/prbatchred/rollup-1373.json" >"$FIX/rollup-1373.json"
  run_case "check named like a head change" 1 "FAILED: #pr-changed abc" "!Start a new watch" -- 1373
  [ -f "$share/pr-1373-abc123.snap" ] || { echo "FAIL check name: missing snapshot"; FAIL=1; }
fi

# An incomplete first page cannot give a green or hide a failure on page two.
# Other cases also use this snapshot.
fresh prbatchpage
share="$FIX/cache/ci-watch-shared/github.com/o/r"
mkdir -p "$share"
touch "$share/pr-1374.want.$$"
jq '.commits.nodes[0].commit.statusCheckRollup.contexts.pageInfo.hasNextPage = true' \
  "$ROOT/prbatchred/rollup-1373.json" >"$FIX/rollup-1373.json"
if selected prbatchpage; then
  echo "[$(chk page-two fail 22)]" >"$FIX/checks-1.json"
  run_case "batched PR with another page" 1 "FAILED: page-two" "!FAILED: required-status" -- 1373
  [ "$(grep -c '^pr checks ' "$FIX/calls")" = 1 ] || { echo "FAIL batched PR pagination: want one full read"; FAIL=1; }
fi

# A batch from a different head cannot be published as the requested head.
if selected prbatchhead; then
  share="$FIX/cache/ci-watch-shared/github.com/o/r"
  mkdir -p "$share"
  touch "$share/pr-1374.want.$$"
  jq '.headRefOid = "newhead" | .commits.nodes[0].commit.oid = "newhead"' \
    "$ROOT/prbatchred/rollup-1373.json" >"$FIX/rollup-1373.json"
  echo "[$(chk verify pending 22)]" >"$FIX/checks-1.json"
  run_case "batched PR with a changed head" 3 "PR 1373 changed from abc123 to newhead" "!checks on PR" -- --timeout 0 1373
  if [ -e "$share/pr-1373-abc123.snap" ] || grep -q '^pr checks ' "$FIX/calls"; then
    echo "FAIL batched PR head: the old watch read or saved new-head checks"; FAIL=1
  fi
fi

if selected prfallbackhead; then
  share="$FIX/cache/ci-watch-shared/github.com/o/r"
  echo newhead >"$FIX/advance-head"
  echo "[$(chk verify pass 22)]" >"$FIX/checks-1.json"
  CLOCK_ENV="$ROOT/clock.sh" run_case "head changes inside an individual checks read" 3 "PR 1373 changed from abc123 to newhead" "!checks on PR" -- --interval 20 1373
  [ "$(slept)" = 20,40 ] || { echo "FAIL individual PR head: expected 60s, got $(slept)"; FAIL=1; }
  [ ! -e "$share/pr-1373-abc123.snap" ] || { echo "FAIL individual PR head: saved under old head"; FAIL=1; }
fi

# A peer's second green read started inside the pause, before the late failure.
if selected prpeerlate; then
  share="$FIX/cache/ci-watch-shared/github.com/o/r"
  mkdir -p "$share"
  echo 1000000 >"$FIX/now"
  echo "[$(chk verify pass 22)]" >"$FIX/checks-1.json"
  echo "[$(chk verify pass 22),$(chk late-required fail 23)]" >"$FIX/checks-2.json"
  cat >"$FIX/clock" <<'CLOCK'
sleep() {
  printf '1000001 peer\nverify\tpass\t22\t-\tSUCCESS\n' \
    >"$CI_WATCH_CACHE_DIR/ci-watch-shared/github.com/o/r/pr-1373-abc123.snap"
  echo "$((1000000 + $1))" >"$FIX/now"
  SECONDS=$((SECONDS + $1))
}
CLOCK
  CLOCK_ENV="$FIX/clock"
  run_case "peer read inside the green pause" 1 "FAILED: late-required" "!checks on PR" -- --checks-settle 0 --interval 20 1373
  CLOCK_ENV=
  [ "$(cat "$FIX/checks.n")" = 2 ] || { echo "FAIL peer green: no confirming read after the pause"; FAIL=1; }
fi

# Discover all incomplete rollups in one batch. Later reads skip all ten heads.
if selected prmanypages; then
  share="$FIX/cache/ci-watch-shared/github.com/o/r"
  mkdir -p "$share"
  echo "[$(chk page-two pending 22)]" >"$FIX/checks-1.json"
  for pr in $(seq 1370 1379); do
    echo abc123 >"$share/pr-$pr.want.$$"
    jq --argjson number "$pr" '.number = $number' "$ROOT/prbatchpage/rollup-1373.json" >"$FIX/rollup-$pr.json"
  done
  for round in 1 2; do
    for pr in $(seq 1370 1379); do
      run_case "pagination round $round for PR $pr" 124 "timed out" -- --interval 0 --timeout 0 "$pr"
    done
  done
  [ "$(grep -c '^api -i graphql .*pullRequest(number:' "$FIX/calls")" = 1 ] &&
    [ "$(grep -c '^pr checks ' "$FIX/calls")" = 20 ] || {
      echo "FAIL pagination: expected only the discovery batch and 20 individual reads"; FAIL=1
    }
fi

# When the first read returns, a replacement is still inside its own read.
if selected slowlock; then
  share="$FIX/cache/ci-watch-shared/github.com/o/r"
  echo 1000000 >"$FIX/now"
  echo "[$(chk verify pending 22)]" >"$FIX/checks-1.json"
  wait_for_reader() {
    local i
    for ((i = 0; i < 100; i++)); do
      [ ! -f "$FIX/$1.started" ] || return 0
      /bin/sleep 0.05
    done
    echo "FAIL lock takeover: $1 did not start"; FAIL=1
  }
  start_held_reader() {
    env -u BASH_ENV -u ENV -u GH_REPO -u GH_HOST FIX_READER="$1" FIX="$FIX" PATH="$ROOT/bin:$PATH" \
      bash "$SCRIPT" --repo o/r --interval 20 --timeout 0 1373 >"$FIX/$1.output" 2>&1 &
    reader=$!
  }
  start_held_reader slow
  slow=$reader
  wait_for_reader slow
  echo 1000021 >"$FIX/now"
  start_held_reader replacement
  replacement=$reader
  wait_for_reader replacement
  touch "$FIX/slow.release"
  wait "$slow"; got=$?
  [ "$got" = 124 ] && [ -d "$share/prs.lock" ] || {
    echo "FAIL lock takeover: the old reader removed the replacement lock"; FAIL=1
  }
  touch "$FIX/replacement.release"
  wait "$replacement"; got=$?
  [ "$got" = 124 ] && [ ! -e "$share/prs.lock" ] || {
    echo "FAIL lock takeover: the replacement did not release its own lock"; FAIL=1
  }
fi

# A failed read is not saved.
if selected notsaved; then
  echo 'HTTP 502' >"$FIX/snap-fail"
  run_case "failed reads" 3 "gh failed 3 times" -- --interval 600 1373
  [ -z "$(find "$FIX/cache" -name '*.snap')" ] || { echo "FAIL not saved: a failed read was saved"; FAIL=1; }
fi

# After an event, the answer that another watcher read since then is enough.
CLOCK_ENV="$ROOT/clock-real.sh"
if selected sharedevent; then
  echo shared-event >"$FIX/listen"
  echo "[$(chk verify pending 22)]" >"$FIX/checks-1.json"
  run_case "an event and a shared read" 1 "FAILED: verify" -- --interval 200 1373
  [ "$(grep -c '^pr checks ' "$FIX/calls")" = 1 ] || { echo "FAIL shared event: the watcher read again"; FAIL=1; }
fi
CLOCK_ENV=

# One run that GitHub cannot read leaves the batch; the others stay in it.
if selected badnode; then
  share="$FIX/cache/ci-watch-shared/github.com/o/r"
  mkdir -p "$share"
  date +%s >"$share/run-9999999.want"
  printf '1 x\nNODE_999\tCI\tabc\t1\n' >"$share/run-9999999.meta"
  cp "$ROOT/green/jobs-1.json" "$FIX/"
  run_case "one bad node" 0 "completed with 'success'" -- 1234567
  grep -q '^run view .*--json jobs' "$FIX/calls" && { echo "FAIL bad node: fell back to gh run view"; FAIL=1; }
  [ ! -e "$share/run-9999999.want" ] || { echo "FAIL bad node: it stays in the batch"; FAIL=1; }
fi

# "Could not resolve to a node" is not a network error: the next fault counts.
if selected ownnode; then
  echo 'HTTP 502: Bad Gateway' >"$FIX/view-fail"
  run_case "own node unreadable and a 502" 3 "gh failed 3 times" "!cannot reach GitHub" -- 9999999
fi

if selected nohost; then
  echo 'curl: (6) Could not resolve host: api.github.com' >"$FIX/snap-fail"
  run_case "a host that does not resolve" 3 "cannot reach GitHub" -- 1373
fi

# A folder of the user keeps its files and its mode.
if selected foreign; then
  mkdir -p "$FIX/cache/docs" "$FIX/cache/ci-watch-shared"
  for file in "$FIX/cache/docs/notes.txt" "$FIX/cache/docs/run-1.snap" "$FIX/cache/ci-watch-shared/notes.txt" \
    "$FIX/cache/ci-watch-shared/run-1.snap"; do
    echo keep >"$file"
    touch -t 202001010000 "$file"
  done
  chmod 755 "$FIX/cache"
  cp "$ROOT/green/jobs-1.json" "$FIX/"
  run_case "a folder with other files" 0 "completed with 'success'" -- 1234567
  for file in docs/notes.txt docs/run-1.snap ci-watch-shared/notes.txt; do
    [ -f "$FIX/cache/$file" ] || { echo "FAIL foreign: $file was deleted"; FAIL=1; }
  done
  [ ! -e "$FIX/cache/ci-watch-shared/run-1.snap" ] || { echo "FAIL foreign: an old saved answer stays"; FAIL=1; }
  [ -n "$(find "$FIX/cache" -maxdepth 0 -perm -055)" ] || { echo "FAIL foreign: the mode of the folder changed"; FAIL=1; }
fi

if [ "$matched" = 0 ]; then
  echo "ci-watch-fail-fast: no case matches: ${CI_WATCH_CASE-}" >&2
  exit 1
fi
[ "$FAIL" = 0 ] && echo "ci-watch-fail-fast: all passed"
exit $FAIL
