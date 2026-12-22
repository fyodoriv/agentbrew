#!/usr/bin/env bash
# The local merge check: run the full gate for one pull request on the
# owner's Mac and post the result as the `local-gate` commit status.
#
# 1. Reads the PR over the REST API. Refuses a closed PR and a PR from a
#    fork: fork code never runs on this machine.
# 2. Fetches the PR head, checks it is the head the API reported, and merges
#    the base branch into it in a scratch worktree.
# 3. Posts `pending`, installs dependencies (scripts/worktree-deps.sh), and
#    runs `npm run verify` through `heavy-run --no-pause` (the Mac-wide queue).
# 4. Posts `success` or `failure` on the tested head SHA, with the gate
#    summary as the description. A paused or stopped run posts `error`.
# 5. Reads the PR again. When the head moved during the run, the result stays
#    on the tested SHA only and the script exits 3: run it again for the new head.
# The scratch worktree is always removed. The gate log stays in the run folder.
# A stop signal removes it before the `error` post. A run killed with SIGKILL
# leaves it behind; the next run removes it (each run folder holds its pid).
# Run folders live under ${XDG_CACHE_HOME:-~/.cache}/agentbrew/local-gate.noindex,
# not under $TMPDIR: macOS deletes files older than 3 days there every day at
# 03:35, and the cloned node_modules keep their old dates (#2105). Each run
# removes run folders older than 14 days that hold no pid file.
#
# Usage: bash scripts/local-gate.sh <pr-number> [--repo owner/name]
#        bash scripts/local-gate.sh --checkout
# Exit: 0 passed, 1 gate failed, 2 refused or usage error, 3 head moved,
#       4 inconclusive after a pause.
# NO_CACHE=1 in the environment makes the gate run every step.
# Never prints the environment or a token: gh reads its own credentials.
# Runs under macOS /bin/bash 3.2.
set -euo pipefail

usage() {
  printf 'Usage: local-gate.sh <pr-number> [--repo owner/name]\n'
  printf '       local-gate.sh --checkout\n'
}

run_checkout_gate() (
  set +e
  # Keep gate output out of the scheduler's stderr, where pause notices appear
  # even while the gate's process tree is stopped.
  {
    heavy-run --no-pause /bin/sh -c 'exec npm run verify 2>&1' 2>&1 >&3 |
      awk '
        { print; fflush() }
        /^heavy-run: paused: / { paused = 1 }
        END { if (paused) exit 4 }
      ' >&2
    statuses=("${PIPESTATUS[@]}")
  } 3>&1

  case "${statuses[1]}" in
    4)
      echo "local-gate: inconclusive: heavy-run paused verify. Retry when the real-time app releases the queue." >&2
      exit 4
      ;;
    0)
      # Reserve 4 for a pause, even if the gate itself exits with that code.
      if [ "${statuses[0]}" != 4 ]; then exit "${statuses[0]}"; fi
      ;;
  esac
  exit 1
)

if [ "$#" = 1 ] && [ "$1" = --checkout ]; then
  run_checkout_gate
  exit 0
fi

pr=""
repo="fyodoriv/agentbrew"
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --repo) [ "$#" -ge 2 ] || { usage >&2; exit 2; }; repo="$2"; shift 2 ;;
    *) [ -z "$pr" ] || { usage >&2; exit 2; }; pr="$1"; shift ;;
  esac
done
[[ "$pr" =~ ^[0-9]+$ ]] || { usage >&2; exit 2; }
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "local-gate: bad --repo: $repo" >&2; exit 2; }

for tool in gh jq git heavy-run; do
  command -v "$tool" >/dev/null || { echo "local-gate: $tool not found; the local gate needs it" >&2; exit 2; }
done

context="local-gate"
root="$(git rev-parse --show-toplevel)"

pr_json() { gh api "repos/$repo/pulls/$pr"; }

info="$(pr_json)"
state="$(jq -r '.state // ""' <<<"$info")"
head_sha="$(jq -r '.head.sha // ""' <<<"$info")"
head_repo="$(jq -r '.head.repo.full_name // ""' <<<"$info")"
base_repo="$(jq -r '.base.repo.full_name // ""' <<<"$info")"
base_ref="$(jq -r '.base.ref // ""' <<<"$info")"

[ "$state" = open ] || { echo "local-gate: PR #$pr is not open ($state)" >&2; exit 2; }
if [ -z "$head_repo" ] || [ "$head_repo" != "$base_repo" ] || [ "$base_repo" != "$repo" ]; then
  echo "local-gate: refused: PR #$pr comes from a fork (${head_repo:-deleted}); fork code never runs here" >&2
  exit 2
fi
[[ "$head_sha" =~ ^[0-9a-f]{40}$ ]] || { echo "local-gate: PR #$pr has no head SHA" >&2; exit 2; }
[[ "$base_ref" =~ ^[A-Za-z0-9._/-]+$ ]] || { echo "local-gate: bad base branch: $base_ref" >&2; exit 2; }

# The commit status description holds at most 140 characters.
post_status() { # state description
  gh api --method POST "repos/$repo/statuses/$head_sha" \
    -f "state=$1" -f "context=$context" -f "description=${2:0:140}" >/dev/null
}

remove_worktree() { # path
  git -C "$root" worktree remove --force "$1" >/dev/null 2>&1 || rm -rf "$1"
  git -C "$root" worktree prune >/dev/null 2>&1 || true
}

# A run killed with SIGKILL runs no trap, so its worktree stays. Remove the
# worktrees of runs that are gone: a run folder whose pid is not alive.
# A worktree without a pid file is skipped: an older script may still use it.
sweep_stale_worktrees() {
  local path pid
  while IFS= read -r path; do
    case "$path" in */agentbrew-local-gate.*/worktree) ;; *) continue ;; esac
    pid="$(cat "${path%/worktree}/pid" 2>/dev/null || true)"
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    if kill -0 "$pid" 2>/dev/null || ps -p "$pid" >/dev/null 2>&1; then continue; fi
    remove_worktree "$path"
    rm -f "${path%/worktree}/pid"
    echo "local-gate: removed a stale worktree from a stopped run: $path"
  done < <(git -C "$root" worktree list --porcelain | sed -n 's/^worktree //p')
}
sweep_stale_worktrees

runs_root="${XDG_CACHE_HOME:-$HOME/.cache}/agentbrew/local-gate.noindex"
mkdir -p "$runs_root"

# Old run folders hold only a gate log. A folder with a pid file belongs to a
# live run or to a run killed with SIGKILL; the worktree sweep handles those.
prune_old_run_folders() {
  local dir
  while IFS= read -r dir; do
    [ ! -e "$dir/pid" ] || continue
    rm -rf "$dir"
  done < <(find "$runs_root" -mindepth 1 -maxdepth 1 -type d -name 'agentbrew-local-gate.*' -mtime +14)
}
prune_old_run_folders

run_dir="$(mktemp -d "$runs_root/agentbrew-local-gate.XXXXXX")"
echo "$$" >"$run_dir/pid"
wt="$run_dir/worktree"
log="$run_dir/gate.log"
posted=""
cleanup() {
  local rc=$?
  # Stopping a background task signals its whole process group, and a hard
  # kill can follow. Ignore further stop signals (the commands below inherit
  # that), and remove the worktree before the slow network call.
  trap '' INT TERM
  [ ! -d "$wt" ] || remove_worktree "$wt"
  rm -f "$run_dir/pid"
  if [ "$posted" = pending ]; then
    post_status error "Local gate stopped before it finished" || true
  fi
  echo "local-gate: log: $log"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

git -C "$root" fetch --quiet origin "refs/pull/$pr/head"
fetched="$(git -C "$root" rev-parse FETCH_HEAD)"
if [ "$fetched" != "$head_sha" ]; then
  echo "local-gate: the fetched head $fetched is not the API head $head_sha; run it again" >&2
  exit 3
fi
git -C "$root" fetch --quiet origin "+refs/heads/$base_ref:refs/remotes/origin/$base_ref"
git -C "$root" worktree add --quiet --detach "$wt" "$head_sha"

post_status pending "Running the full gate on the owner's Mac"
posted=pending
echo "local-gate: PR #$pr head ${head_sha:0:12} merged with origin/$base_ref"

# The merge commit stays in the scratch worktree; nothing is pushed.
if ! git -C "$wt" -c user.name=agentbrew-local-gate -c user.email=local-gate@example.invalid \
  merge --quiet --no-edit "origin/$base_ref" >>"$log" 2>&1; then
  post_status failure "Merge conflict with $base_ref; merge it into the branch"
  posted=final
  echo "local-gate: failed: merge conflict with $base_ref" >&2
  exit 1
fi

rc=0
(cd "$wt" && bash scripts/worktree-deps.sh) >>"$log" 2>&1 || rc=$?
if [ "$rc" != 0 ]; then
  post_status failure "Dependency install failed (rc=$rc) before the gate ran"
  posted=final
  echo "local-gate: failed: dependency install (rc=$rc)" >&2
  exit 1
fi

set +e
(cd "$wt" && run_checkout_gate) 2>&1 | tee -a "$log"
rc=${PIPESTATUS[0]}
set -e

if [ "$rc" = 0 ]; then
  summary="$(grep -E '^verify: passed' "$log" | tail -1 | sed -E 's/\. Timings:.*$//')"
  post_status success "Mac: ${summary:-verify: passed}"
  result=pass
  exit_code=0
elif [ "$rc" = 4 ]; then
  post_status error "Mac: verify inconclusive after heavy-run paused the gate; retry locally"
  result=inconclusive
  exit_code=4
else
  step="$(grep -E '^--- [A-Za-z0-9_-]+: FAILED' "$log" | tail -1 | sed -E 's/^--- ([A-Za-z0-9_-]+): FAILED.*$/\1/')"
  post_status failure "Mac: verify failed at ${step:-an unknown step} (rc=$rc)"
  result=fail
  exit_code=1
fi
posted=final
echo "local-gate: $result; posted $context on ${head_sha:0:12}"

now="$(pr_json | jq -r '.head.sha // ""')"
if [ "$now" != "$head_sha" ]; then
  echo "local-gate: the PR head moved to ${now:0:12} during the run; its status is not set. Run it again." >&2
  exit 3
fi
[ "$exit_code" = 0 ] || exit "$exit_code"
