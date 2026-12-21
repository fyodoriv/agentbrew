#!/usr/bin/env bash
# Remove finished Orca worktrees that hold nothing unique.
#
# A coordinator runs this on every pass and at goal end, so the owner never has
# to close finished workspaces. It is a dry run unless you pass --go.
#
# A worktree is removed only when ALL of these hold:
#   1. It is not the main worktree, not locked, and not the caller's own.
#   2. No agent in it is working or waiting (every agent state is "done").
#   3. Every commit on HEAD is on a remote branch, or HEAD is a pull request head.
#   4. Its only uncommitted changes are allowlisted generated files.
#   5. Its branch has no open pull request.
#   6. With no pull request at all, it has been idle for --idle-hours (default 48).
#
# It fails closed. When it cannot read the agent list, the pull request list,
# or the remote refs, it removes nothing for the affected scope and exits 3.
#
# Output (tab separated): "would rm" lines in a dry run, "rm" lines with --go,
# "keep" lines with --verbose, and one summary line.
#
# Usage: orca-worktree-gc.sh --repo PATH [--repo PATH ...] [--go]
#          [--idle-hours N] [--allow-dirty NAME ...] [--agents-file FILE]
#          [--log FILE] [--verbose]
# Agents come from `$ORCA_CLI_COMMAND agent list --json`, or from --agents-file.
# Removal uses `$ORCA_CLI_COMMAND worktree rm` when that is set, else git.

set -uo pipefail

usage() {
  sed -n '/^# Usage:/,/^# Removal/p' "$0" | sed 's/^# \{0,1\}//' >&2
}

go=false
verbose=false
idle_hours=48
agents_file=""
log="${XDG_STATE_HOME:-$HOME/.local/state}/agentbrew/orca-worktree-gc.log"
repos=()
allow=("package-lock.json")
allow_set=false

while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo) [ "$#" -ge 2 ] || { usage; exit 2; }; repos+=("$2"); shift 2 ;;
    --go) go=true; shift ;;
    --verbose) verbose=true; shift ;;
    --idle-hours) [ "$#" -ge 2 ] || { usage; exit 2; }; idle_hours="$2"; shift 2 ;;
    --allow-dirty)
      [ "$#" -ge 2 ] || { usage; exit 2; }
      if ! $allow_set; then allow=(); allow_set=true; fi
      allow+=("$2"); shift 2 ;;
    --agents-file) [ "$#" -ge 2 ] || { usage; exit 2; }; agents_file="$2"; shift 2 ;;
    --log) [ "$#" -ge 2 ] || { usage; exit 2; }; log="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage; exit 2 ;;
  esac
done

[ "${#repos[@]}" -gt 0 ] || { echo "error: pass at least one --repo" >&2; usage; exit 2; }
case "$idle_hours" in ''|*[!0-9]*) echo "error: --idle-hours needs a whole number" >&2; exit 2 ;; esac
command -v jq >/dev/null 2>&1 || { echo "error: jq is required; removing nothing" >&2; exit 3; }

orca="${ORCA_CLI_COMMAND:-}"

# --- Agent list: fail closed ---
if [ -n "$agents_file" ]; then
  agents_raw=$(cat "$agents_file" 2>/dev/null) || agents_raw=""
elif [ -n "$orca" ] && [ -x "$orca" ]; then
  agents_raw=$("$orca" agent list --json 2>/dev/null) || agents_raw=""
else
  agents_raw=""
fi
agents=$(printf '%s' "$agents_raw" | jq -c '(.result.agents // .agents) | select(type == "array")' 2>/dev/null) || agents=""
if [ -z "$agents" ]; then
  echo "error: agent list unreadable; removing nothing" >&2
  exit 3
fi

now=$(date +%s)
caller=$(pwd -P)
errors=0
removable=0
removed=0
kept=0

say_keep() {
  kept=$((kept + 1))
  if $verbose; then printf 'keep\t%s\t%s\n' "$path" "$1"; fi
}

# Is $1 an allowlisted generated file name?
allowed_name() {
  local name
  for name in "${allow[@]}"; do [ "$name" = "$1" ] && return 0; done
  return 1
}

# Is $1 a whole line of $2? A here-string avoids the grep -q and pipefail race.
has_line() {
  [ -n "$1" ] && grep -qxF -- "$1" <<<"$2"
}

# Print a keep reason for a dirty tree, or nothing when only allowlisted files changed.
dirty_reason() {
  local entries status line file
  if ! entries=$(git -C "$path" ls-files -v 2>/dev/null); then echo "index unreadable"; return; fi
  if grep -qE '^[a-zS] ' <<<"$entries"; then echo "hidden index entries"; return; fi
  if ! status=$(git --no-optional-locks -C "$path" status --porcelain=v1 --untracked-files=normal 2>/dev/null); then
    echo "status unreadable"; return
  fi
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    file=${line:3}
    case "$file" in
      *'"'*|*' -> '*|*/) echo "uncommitted changes"; return ;;
    esac
    allowed_name "${file##*/}" || { echo "uncommitted changes"; return; }
  done <<EOF
$status
EOF
}

# Print the outcome for one worktree: "keep<TAB>reason" or "rm<TAB>reason".
decide() {
  local info active last_agent unpushed reason commit_ts last idle_s
  [ "$main" = true ] && { printf 'keep\tmain worktree\n'; return; }
  [ "$locked" = true ] && { printf 'keep\tlocked\n'; return; }
  [ -d "$path" ] || { printf 'keep\tcheckout missing\n'; return; }
  case "$caller/" in "$path"/*) printf 'keep\tcaller is inside it\n'; return ;; esac

  info=$(printf '%s' "$agents" | jq -c --arg p "$path" '
    [ .[] | select(((.worktreeId // "") | split("::") | last) == $p) ]
    | { active: ([ .[] | select(.state != "done") ] | length),
        last: ([ .[] | (.updatedAt // 0) ] | max // 0) }' 2>/dev/null) || { printf 'keep\tagent list unreadable\n'; return; }
  active=$(printf '%s' "$info" | jq -r '.active')
  last_agent=$(printf '%s' "$info" | jq -r '.last')
  [ "$active" = 0 ] || { printf 'keep\tagent working or waiting\n'; return; }

  unpushed=$(git -C "$path" rev-list --count HEAD --not --remotes 2>/dev/null) || { printf 'keep\tcommits unreadable\n'; return; }
  if [ "$unpushed" != 0 ] && ! has_line "$head" "$pr_heads"; then
    printf 'keep\tunpushed commits\n'; return
  fi

  reason=$(dirty_reason)
  [ -z "$reason" ] || { printf 'keep\t%s\n' "$reason"; return; }

  if [ -n "$branch" ] && has_line "$branch" "$open_branches"; then
    printf 'keep\topen PR\n'; return
  fi

  if { [ -n "$branch" ] && has_line "$branch" "$all_branches"; } || has_line "$head" "$pr_heads"; then
    printf 'rm\tPR closed or merged, nothing unique\n'; return
  fi

  commit_ts=$(git -C "$path" log -1 --format=%ct 2>/dev/null) || { printf 'keep\tcommit time unreadable\n'; return; }
  last=$commit_ts
  [ $((last_agent / 1000)) -le "$last" ] || last=$((last_agent / 1000))
  idle_s=$((now - last))
  if [ "$idle_s" -lt $((idle_hours * 3600)) ]; then
    printf 'keep\tno PR, idle %sh of %sh\n' $((idle_s / 3600)) "$idle_hours"; return
  fi
  printf 'rm\tno PR, idle %sh\n' $((idle_s / 3600))
}

remove_worktree() {
  if [ -n "$orca" ] && [ -x "$orca" ]; then
    "$orca" worktree rm --worktree "path:$path" --force >/dev/null 2>&1
  else
    git -C "$repo" worktree remove --force "$path" >/dev/null 2>&1
  fi
}

act() { # $1 = outcome line from decide
  local verdict=${1%%$'\t'*} why=${1#*$'\t'}
  if [ "$verdict" = keep ]; then say_keep "$why"; return; fi
  removable=$((removable + 1))
  if ! $go; then printf 'would rm\t%s\t%s\n' "$path" "$why"; return; fi
  if [ "$(git -C "$path" rev-parse HEAD 2>/dev/null || true)" != "$head" ]; then
    removable=$((removable - 1)); say_keep "HEAD changed during the check"; return
  fi
  if remove_worktree; then
    removed=$((removed + 1))
    mkdir -p "$(dirname "$log")" 2>/dev/null || true
    printf '%s\trm\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$path" "$why" >> "$log" 2>/dev/null || true
    printf 'rm\t%s\t%s\n' "$path" "$why"
  else
    removable=$((removable - 1)); errors=1; say_keep "removal failed"
  fi
}

github_slug() { # $1 = repo path
  local url
  url=$(git -C "$1" config --get remote.origin.url 2>/dev/null) || return 1
  case "$url" in
    https://github.com/*) url=${url#https://github.com/} ;;
    git@github.com:*) url=${url#git@github.com:} ;;
    ssh://git@github.com/*) url=${url#ssh://git@github.com/} ;;
    *) return 1 ;;
  esac
  url=${url%.git}
  case "$url" in */*/*|*/|/*|'') return 1 ;; esac
  printf '%s' "$url"
}

for repo in "${repos[@]}"; do
  if ! git -C "$repo" rev-parse --git-dir >/dev/null 2>&1; then
    echo "error: $repo is not a git repo; skipping it" >&2; errors=1; continue
  fi
  if ! slug=$(github_slug "$repo") || ! command -v gh >/dev/null 2>&1; then
    echo "error: $repo has no readable GitHub origin or gh is missing; skipping it" >&2; errors=1; continue
  fi
  if ! open_json=$(gh pr list --repo "$slug" --state open --limit 500 --json headRefName 2>/dev/null) \
     || ! all_json=$(gh pr list --repo "$slug" --state all --limit 1000 --json headRefName,headRefOid 2>/dev/null) \
     || ! open_branches=$(printf '%s' "$open_json" | jq -r 'if type == "array" then .[].headRefName else error("bad") end' 2>/dev/null) \
     || ! all_branches=$(printf '%s' "$all_json" | jq -r 'if type == "array" then .[].headRefName else error("bad") end' 2>/dev/null) \
     || ! pr_heads=$(printf '%s' "$all_json" | jq -r '.[].headRefOid' 2>/dev/null); then
    echo "error: PR list for $slug unreadable; removing nothing from $repo" >&2; errors=1; continue
  fi
  if [ "$(printf '%s' "$open_json" | jq 'length')" -ge 500 ]; then
    echo "error: $slug has 500 or more open PRs, so the list may be cut; removing nothing from $repo" >&2
    errors=1; continue
  fi
  if ! git -C "$repo" fetch --quiet --prune origin 2>/dev/null; then
    echo "error: fetch for $repo failed; remote refs may be stale; removing nothing from it" >&2
    errors=1; continue
  fi
  if ! listing=$(git -C "$repo" worktree list --porcelain 2>/dev/null); then
    echo "error: worktree list for $repo unreadable" >&2; errors=1; continue
  fi

  main=true
  path="" head="" branch="" locked=false
  while IFS= read -r line; do
    case "$line" in
      "worktree "*) path=${line#worktree } ;;
      "HEAD "*) head=${line#HEAD } ;;
      "branch "*) branch=${line#branch refs/heads/} ;;
      locked*) locked=true ;;
      "")
        if [ -n "$path" ]; then
          act "$(decide)"
          main=false
        fi
        path="" head="" branch="" locked=false
        ;;
    esac
  done <<EOF
$listing

EOF
done

if $go; then
  printf 'summary\tremoved=%s kept=%s errors=%s\n' "$removed" "$kept" "$errors"
else
  printf 'summary\tremovable=%s kept=%s errors=%s\n' "$removable" "$kept" "$errors"
fi
[ "$errors" = 0 ] || exit 3
exit 0
