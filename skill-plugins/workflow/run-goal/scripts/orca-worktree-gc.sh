#!/usr/bin/env bash
# Remove finished Orca worktrees and trim build output from idle workers.
#
# A coordinator runs this on every pass and at goal end, so the owner never has
# to close finished workspaces. It is a dry run unless you pass --go.
#
# A worktree is removed only when ALL of these hold:
#   1. It is not the main worktree, not locked, and not the caller's own.
#   2. No agent in it is working or waiting (every agent state is "done").
#   3. No rebase, merge, cherry-pick, revert or bisect is in progress, and HEAD
#      is on a branch (a detached HEAD stays).
#   4. Every commit on HEAD is on origin, or HEAD is a pull request head.
#   5. Its only changes are the allowlisted lockfile (root path, status " M"),
#      plus rebuildable ignored files (node_modules anywhere; dist, build, caches
#      at the repo top level).
#      Any other ignored file, such as .env.local, keeps the worktree.
#   6. Neither its branch nor its HEAD is an open pull request.
#   7. With no pull request at all, it has been idle for --idle-hours (default 48).
#   8. No claude, codex, opencode or kimi process runs in it while Orca lists no
#      agent for it.
#
# Just before each removal it reads the agent list again and re-runs every check.
# After the removals, stop-leftover-processes.sh stops (or, in a dry run, lists)
# the processes left in deleted worker workspaces.
#
# It fails closed. When the agent list is unreadable, empty or truncated, or the
# open pull request list is unreadable or cut, or the all-state list is
# unreadable, or origin cannot be fetched, or an agent points at a worktree it
# cannot map, it removes nothing for that scope and exits 3. A cut all-state
# list only warns: a worktree with no pull request found in it is kept.
#
# Limits: a pull request in an upstream repo (a fork setup) is not seen. A
# session started outside a worktree without an agent is not seen either.
# A lockfile-only change is discarded, so do not use this on a lockfile edit
# you want to keep.
# Retained worker worktrees can lose only ignored build output. A worker
# that has been active in the last three hours is skipped. A live pass also
# prunes the shared uv cache at most once per day. A process whose parent has
# exited is printed as "orphan". After a day it no longer keeps a worktree.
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

# Real path of a directory, or the input when it does not exist.
realp() {
  (cd "$1" 2>/dev/null && pwd -P) || printf '%s' "$1"
}

# Real path of the git common dir of a checkout; empty when it is not one.
common_dir() {
  local c
  c=$(git -C "$1" rev-parse --git-common-dir 2>/dev/null </dev/null) || return 0
  case "$c" in /*) ;; *) c="$1/$c" ;; esac
  (cd "$c" 2>/dev/null && pwd -P)
}

# --- Agent list: fail closed ---
# Sets `agents`: a JSON array of {state, updatedAt, r (real worktree path), c (git common dir)}.
# Fails on an unreadable, not-ok, truncated or empty list.
pathmap='{}'
agents=""
load_agents() {
  local raw norm missing tsv p top rp c
  if [ -n "$agents_file" ]; then
    raw=$(cat "$agents_file" 2>/dev/null </dev/null) || return 1
  elif [ -n "$orca" ] && [ -x "$orca" ]; then
    raw=$("$orca" agent list --json 2>/dev/null </dev/null) || return 1
  else
    return 1
  fi
  norm=$(printf '%s' "$raw" | jq -c '
    select(type == "object" and .ok != false and .truncated != true)
    | (.result // .) as $r
    | select($r.truncated != true)
    | $r.agents
    | select(type == "array" and length > 0)
    | select(all(.[]; (.worktreeId // "") | sub("^[^:]*::"; "") != ""))' 2>/dev/null) || return 1
  [ -n "$norm" ] || return 1

  missing=$(printf '%s' "$norm" | jq -r --argjson m "$pathmap" '
    .[] | ((.worktreeId // "") | sub("^[^:]*::"; "")) as $p
    | select($p != "" and ($m | has($p) | not)) | $p' 2>/dev/null | sort -u) || return 1
  tsv=""
  while IFS= read -r p <&3; do
    [ -n "$p" ] || continue
    rp=$p
    c=""
    if [ -d "$p" ]; then
      top=$(git -C "$p" rev-parse --show-toplevel 2>/dev/null </dev/null) || top=""
      rp=$(realp "${top:-$p}")
      c=$(common_dir "$p")
    fi
    tsv="$tsv$p	$rp	$c
"
  done 3<<EOF
$missing
EOF
  if [ -n "$tsv" ]; then
    pathmap=$(printf '%s' "$tsv" | jq -c -Rn --argjson m "$pathmap" '
      $m + ([inputs | select(length > 0) | split("\t") | {(.[0]): {r: .[1], c: .[2]}}] | add // {})') || return 1
  fi
  agents=$(printf '%s' "$norm" | jq -c --argjson m "$pathmap" '
    [ .[] | ((.worktreeId // "") | sub("^[^:]*::"; "")) as $p
      | {state: .state, updatedAt: (.updatedAt // 0), r: ($m[$p].r // $p), c: ($m[$p].c // "")} ]') || return 1
  [ -n "$agents" ]
}

if ! load_agents; then
  echo "error: agent list unreadable, empty or truncated; removing nothing" >&2
  exit 3
fi

now=$(date +%s)
caller=$(pwd -P)
workspace_root=$(realp "${ORCA_WORKSPACES_ROOT:-$HOME/orca/workspaces}")
[ "$workspace_root" != / ] || { echo "error: the Orca workspace root cannot be /" >&2; exit 2; }
skills_root=$(cd "$(dirname "${BASH_SOURCE[0]}")" && cd ../.. && pwd -P)
trim_script="$skills_root/wrap-up/scripts/trim-build-output.sh"
worker_idle_seconds=$((3 * 3600))
errors=0
removable=0
removed=0
kept=0
rc=""
known="[]"

# Read cwd and age separately: lsof supplies paths, ps supplies full commands
# and elapsed time. A cwd with unknown process details is treated as busy.
# ps also lists the live processes before and after lsof. One of this user's
# that lsof leaves out has an unknown folder, so the whole list is unreadable.
# Sets `process_dirs` rows: state, cwd, pid, agent|other, orphan 0|1, name.
list_live() {
  LC_ALL=C ps -axww -o pid= -o ppid= -o uid= -o stat= 2>/dev/null
}

load_activity() {
  local cwd cwds dir processes before after resolved status
  local heavy_state="${HEAVY_RUN_DIR:-$HOME/.local/state/heavy-run}"
  if ! before=$(list_live) ||
     ! cwds=$(lsof -a -u "$(id -u)" -d cwd -Fpn 2>/dev/null) ||
     ! processes=$(LC_ALL=C ps -axww -o pid= -o etime= -o command= 2>/dev/null) ||
     ! after=$(list_live) ||
     ! process_dirs=$(awk -v idle="$worker_idle_seconds" -v uid="$(id -u)" '
       FILENAME == "/dev/fd/3" || FILENAME == "/dev/fd/6" {
         if (NF < 4 || $1 !~ /^[0-9]+$/) { bad = 1; next }
         mine = ($3 == uid && $4 !~ /^Z/)
         if (FILENAME == "/dev/fd/3") { if (mine) live[$1] = 1; next }
         parent[$1] = $2
         if (mine && ($1 in live) && !($1 in listed)) bad = 1
         next
       }
       FILENAME == "/dev/fd/4" {
         if ($1 !~ /^[0-9]+$/ || $2 !~ /^([0-9]+-)?([0-9]+:)?[0-9]+:[0-9]+$/ || NF < 3) {
           bad = 1; next
         }
         n = split($2, time, "[-:]")
         age[$1] = time[n] + 60*time[n-1]
         if (n >= 3) age[$1] += 3600*time[n-2]
         if (n == 4) age[$1] += 86400*time[1]
         cmd = $3
         sub(/^.*\//, "", cmd)
         name[$1] = cmd
         # A parked agent or interactive shell may stay in an idle workspace
         # for days. Its build/test children still get their own rows.
         agent[$1] = cmd ~ /^(codex|claude|opencode|kimi)$/
         parked[$1] = agent[$1] ||
                      (cmd ~ /^-?(bash|zsh|fish|sh)$/ && (NF == 3 || (NF == 4 && $4 == "-l")))
         seen = 1
         next
       }
       /^p[0-9]+$/ {
         if (pid && !cwd) bad = 1
         pid = substr($0, 2); cwd = 0; listed[pid] = 1; next
       }
       /^fcwd$/ { next }
       /^n\// && pid {
         cwd = 1
         rows++; owner[rows] = pid; path[rows] = substr($0, 2)
         next
       }
       { bad = 1 }
       END {
         if (bad || !seen || !cwd) exit 1
         for (i = 1; i <= rows; i++) {
           p = owner[i]
           orphan = (parent[p] == 1)
           state = "busy"
           if (p in age) {
             if (age[p] >= idle && parked[p]) state = "parked"
             if (orphan && age[p] >= 86400) state = "ignored"
           }
           printf "%s\t%s\t%s\t%s\t%d\t%s\n", state, path[i], p, (agent[p] ? "agent" : "other"), orphan, ((p in name) ? name[p] : "unknown")
         }
       }
     ' /dev/fd/3 /dev/fd/4 /dev/fd/5 /dev/fd/6 3<<<"$before" 4<<<"$processes" 5<<<"$cwds" 6<<<"$after"); then
    echo "error: process list unreadable; removing nothing" >&2
    return 1
  fi
  queue_dirs=""
  command -v heavy-run >/dev/null 2>&1 || return 0
  # Some versions of --status report free slots even if opendir(queue) fails.
  for dir in "$heavy_state" "$heavy_state/queue" "$heavy_state/slots"; do
    if [ -e "$dir" ] && { [ ! -d "$dir" ] || [ ! -r "$dir" ] || [ ! -x "$dir" ]; }; then
      echo "error: heavy-run state unreadable; removing nothing" >&2
      return 1
    fi
  done
  if ! status=$(heavy-run --status 2>/dev/null) ||
     ! queue_dirs=$(awk '
       /^(free|busy|exclusive): / { header = 1 }
       /^busy: [0-9]+\// { split($2, count, "/"); want = count[1] + 0 }
       /^slot [0-9]+/ { slots++ }
       /^(slot [0-9]+|queue [0-9]+|exclusive:)/ {
         if (!match($0, / cwd=\/.* cmd=/)) { bad = 1; next }
         # A path or a command can hold " cmd=", so print every possible path.
         rest = substr($0, RSTART + 5)
         end = 0
         while ((i = index(substr(rest, end + 1), " cmd=")) > 0) {
           end += i
           print substr(rest, 1, end - 1)
         }
       }
       END { if (bad || !header || slots < want) exit 1 }
     ' <<<"$status" | while IFS= read -r cwd; do
       printf 'busy\t%s\n' "$cwd"
       resolved=$(realp "$cwd")
       if [ "$resolved" != "$cwd" ]; then printf 'busy\t%s\n' "$resolved"; fi
     done); then
    echo "error: heavy-run queue unreadable; removing nothing" >&2
    return 1
  fi
}

# The owner can also use regular workspaces under the Orca workspace root.
orca_workspace_path() {
  local relative
  case "$path" in "$workspace_root"/*/*) ;; *) return 1 ;; esac
  relative=${path#"$workspace_root"/}
  case "$relative" in */*/*) return 1 ;; esac
}

worker_path() {
  orca_workspace_path && [[ "${path##*/}" =~ ^(sprint|finish|fin[0-9]+|audit|review)-.+$ ]]
}

worker_busy() {
  local activity cwd op rp stamp state rest
  rp=$(realp "$path")
  case "$caller/" in "$path"/*|"$rp"/*) echo "caller is inside it"; return ;; esac
  op=$(op_in_progress)
  if [ -n "$op" ]; then echo "git operation in progress ($op)"; return; fi
  if ! state=$(jq -r --arg p "$rp" --argjson cutoff "$(((now - worker_idle_seconds) * 1000))" '
    map(select(.r == $p))
    | if length == 0 then "absent"
      elif all(.[]; (.state == "done" or .state == "idle")
        and (.updatedAt | type == "number") and .updatedAt > 0 and .updatedAt <= $cutoff)
      then "idle"
      else "busy"
      end
  ' <<<"$agents") || [ "$state" = busy ]; then
    echo "agent working or recently active"
    return
  fi
  while IFS=$'\t' read -r activity cwd rest; do
    [ -n "$cwd" ] || continue
    [ "$activity" != ignored ] || continue
    if [ "$activity" = parked ] && [ "$state" = idle ]; then continue; fi
    case "$cwd/" in "$path"/*|"$rp"/*) echo "process or heavy-run check uses it"; return ;; esac
  done <<EOF
$process_dirs
$queue_dirs
EOF
  stamp=$(stat -c %Y "$rp" 2>/dev/null || stat -f %m "$rp" 2>/dev/null) || stamp=""
  case "$stamp" in ''|*[!0-9]*) echo "worktree mtime unreadable"; return ;; esac
  if [ "$stamp" -gt $((now - worker_idle_seconds)) ]; then echo "worktree recently changed"; fi
}

load_activity || exit 3

# Is an agent CLI, one that is not an old orphan, running in the worktree?
agent_process() {
  local activity cwd pid kind rest
  while IFS=$'\t' read -r activity cwd pid kind rest; do
    [ "$kind" = agent ] && [ "$activity" != ignored ] || continue
    case "$cwd/" in "$path"/*|"$1"/*) return 0 ;; esac
  done <<<"$process_dirs"
  return 1
}

name_orphans() {
  local activity cwd pid kind orphan name rp
  rp=$(realp "$path")
  while IFS=$'\t' read -r activity cwd pid kind orphan name; do
    [ "$orphan" = 1 ] || continue
    case "$cwd/" in "$path"/*|"$rp"/*) printf 'orphan\t%s\tpid %s %s\n' "$path" "$pid" "$name" ;; esac
  done <<<"$process_dirs"
}

say_keep() {
  kept=$((kept + 1))
  if $verbose; then printf 'keep\t%s\t%s\n' "$path" "$1"; fi
}

# Is $1 an allowlisted generated file at the repo root?
allowed_name() {
  local name
  for name in "${allow[@]}"; do [ "$name" = "$1" ] && return 0; done
  return 1
}

# Is $1 a whole line of $2? A here-string avoids the grep -q and pipefail race.
has_line() {
  [ -n "$1" ] && grep -qxF -- "$1" <<<"$2"
}

# Is an ignored entry rebuildable? node_modules, __pycache__ and a few files count
# at any depth. Build outputs and caches count at the repo top level only, so an
# ignored reports/out/ or data/build/ keeps the worktree.
rebuildable() {
  local p=${1%/} base
  base=${p##*/}
  case "$base" in
    node_modules|__pycache__|.DS_Store|*.pyc|*.tsbuildinfo) return 0 ;;
  esac
  case "$p" in */*) return 1 ;; esac
  case "$p" in
    target|dist|build|out|.next|.nuxt|.turbo|.cache|.parcel-cache|.vite|.vitest|coverage|\
    .venv|venv|.pytest_cache|.mypy_cache|.ruff_cache|.tox|.gradle) return 0 ;;
  esac
  return 1
}

# Print the name of a git operation in progress, or nothing.
op_in_progress() {
  local n p
  for n in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG sequencer; do
    p=$(git -C "$path" rev-parse --git-path "$n" 2>/dev/null </dev/null) || { echo "unreadable"; return; }
    case "$p" in /*) ;; *) p="$path/$p" ;; esac
    if [ -e "$p" ]; then echo "$n"; return; fi
  done
}

# Print a keep reason for a dirty tree, or nothing when only expendable files differ.
dirty_reason() {
  local entries status subs line code file
  if ! entries=$(git -C "$path" ls-files -v 2>/dev/null </dev/null); then echo "index unreadable"; return; fi
  if grep -qE '^[a-zS] ' <<<"$entries"; then echo "hidden index entries"; return; fi
  if ! status=$(git --no-optional-locks -C "$path" status --porcelain=v1 --untracked-files=normal \
      --ignored=matching --ignore-submodules=none 2>/dev/null </dev/null); then
    echo "status unreadable"; return
  fi
  subs=$(git -C "$path" submodule status 2>/dev/null </dev/null) || subs=""
  if grep -qE '^[+U]' <<<"$subs"; then echo "dirty submodule"; return; fi
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    code=${line:0:2}
    file=${line:3}
    case "$file" in
      *'"'*|*' -> '*) echo "uncommitted changes"; return ;;
    esac
    if [ "$code" = '!!' ]; then
      rebuildable "$file" || { echo "ignored files present"; return; }
      continue
    fi
    if [ "$code" != ' M' ] || ! allowed_name "$file"; then echo "uncommitted changes"; return; fi
  done <<EOF
$status
EOF
}

# Print the name of an agent whose worktree is in this repo but not in its worktree list.
unmapped_agent() {
  jq -r --arg c "$rc" --argjson k "$known" '
    .[] | select(.c == $c and .r != "" and (. as $a | $k | map(. == $a.r) | any | not)) | .r' \
    <<<"$agents" | head -1
}

# Print the outcome for one worktree: "keep<TAB>reason" or "rm<TAB>reason".
decide() {
  local info active last_agent rp unpushed reason op commit_ts last idle_s
  [ "$main" = true ] && { printf 'keep\tmain worktree\n'; return; }
  [ "$locked" = true ] && { printf 'keep\tlocked\n'; return; }
  [ -d "$path" ] || { printf 'keep\tcheckout missing\n'; return; }
  rp=$(realp "$path")
  case "$caller/" in "$path"/*|"$rp"/*) printf 'keep\tcaller is inside it\n'; return ;; esac

  info=$(jq -c --arg p "$rp" '
    [ .[] | select(.r == $p) ]
    | { active: ([ .[] | select(.state != "done") ] | length),
        last: ([ .[] | .updatedAt ] | max // 0) }' <<<"$agents" 2>/dev/null) || { printf 'keep\tagent list unreadable\n'; return; }
  active=$(jq -r '.active' <<<"$info")
  last_agent=$(jq -r '.last' <<<"$info")
  [ "$active" = 0 ] || { printf 'keep\tagent working or waiting\n'; return; }
  if ! jq -e --arg p "$rp" 'any(.[]; .r == $p)' <<<"$agents" >/dev/null && agent_process "$rp"; then
    printf 'keep\tagent process that Orca does not list\n'; return
  fi

  op=$(op_in_progress)
  [ -z "$op" ] || { printf 'keep\tgit operation in progress (%s)\n' "$op"; return; }
  [ -n "$branch" ] || { printf 'keep\tdetached HEAD\n'; return; }

  # Only origin counts as saved: fetch --prune origin makes those refs true.
  unpushed=$(git -C "$path" rev-list --count HEAD --not --remotes=origin 2>/dev/null </dev/null) || { printf 'keep\tcommits unreadable\n'; return; }
  if [ "$unpushed" != 0 ] && ! has_line "$head" "$pr_heads"; then
    printf 'keep\tunpushed commits\n'; return
  fi

  reason=$(dirty_reason)
  [ -z "$reason" ] || { printf 'keep\t%s\n' "$reason"; return; }

  if has_line "$branch" "$open_branches" || has_line "$head" "$open_heads"; then
    printf 'keep\topen PR\n'; return
  fi

  if has_line "$branch" "$all_branches" || has_line "$head" "$pr_heads"; then
    printf 'rm\tPR closed or merged, nothing unique\n'; return
  fi

  if [ "$all_cut" = true ]; then
    printf 'keep\tPR list cut, PR state unknown\n'; return
  fi

  commit_ts=$(git -C "$path" log -1 --format=%ct 2>/dev/null </dev/null) || { printf 'keep\tcommit time unreadable\n'; return; }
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
    "$orca" worktree rm --worktree "path:$path" --force >/dev/null 2>&1 </dev/null
  else
    git -C "$repo" worktree remove --force "$path" >/dev/null 2>&1 </dev/null
  fi
}

append_log() {
  mkdir -p "$(dirname "$log")" &&
    printf '%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$path" "$2" >> "$log"
}

trim_worker() {
  local result mode=""
  [ "$main" = false ] && [ "$locked" = false ] && [ -d "$path" ] || return 0
  name_orphans
  [ -z "$(worker_busy)" ] || return 0
  if $go; then
    if ! load_agents || [ -n "$(unmapped_agent)" ]; then
      echo "error: agent list unreadable or unmapped at trim; removing nothing further" >&2
      exit 3
    fi
    load_activity || exit 3
    [ -z "$(worker_busy)" ] || return 0
  else
    mode=--dry-run
  fi
  if ! result=$(bash "$trim_script" ${mode:+"$mode"} "$path" </dev/null); then
    echo "warning: could not trim $path: $result" >&2
    errors=1
    return
  fi
  case "$result" in
    "Nothing to trim "*) return ;;
    "Trimmed "*)
      if ! append_log trim "${result##*: }" 2>/dev/null; then
        echo "warning: trimmed $path but could not write $log" >&2
      fi
      ;;
  esac
  printf '%s\n' "$result"
}

act() { # $1 = outcome line from decide
  local verdict=${1%%$'\t'*} why=${1#*$'\t'} again
  if [ "$verdict" = keep ]; then
    say_keep "$why"
    if worker_path; then trim_worker; fi
    return
  fi
  if ! $go; then removable=$((removable + 1)); printf 'would rm\t%s\t%s\n' "$path" "$why"; return; fi

  # Read the world again just before the removal: agents, HEAD, and every check.
  if ! load_agents || [ -n "$(unmapped_agent)" ]; then
    echo "error: agent list unreadable or unmapped at removal; removing nothing further" >&2
    exit 3
  fi
  if [ "$(git -C "$path" rev-parse HEAD 2>/dev/null </dev/null || true)" != "$head" ]; then
    say_keep "HEAD changed during the check"; return
  fi
  load_activity || exit 3
  again=$(decide)
  if [ "${again%%$'\t'*}" != rm ]; then say_keep "changed before removal: ${again#*$'\t'}"; return; fi

  if remove_worktree; then
    removed=$((removed + 1))
    if ! append_log rm "$why" 2>/dev/null; then
      echo "warning: removed $path but could not write $log" >&2
    fi
    printf 'rm\t%s\t%s\n' "$path" "$why"
  else
    errors=1; say_keep "removal failed"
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

open_limit=500
all_limit=1000
all_cut=false

for repo in "${repos[@]}"; do
  if ! git -C "$repo" rev-parse --git-dir >/dev/null 2>&1; then
    echo "error: $repo is not a git repo; skipping it" >&2; errors=1; continue
  fi
  if ! slug=$(github_slug "$repo") || ! command -v gh >/dev/null 2>&1; then
    echo "error: $repo has no readable GitHub origin or gh is missing; skipping it" >&2; errors=1; continue
  fi
  if ! open_json=$(gh pr list --repo "$slug" --state open --limit "$open_limit" --json headRefName,headRefOid 2>/dev/null </dev/null) \
     || ! all_json=$(gh pr list --repo "$slug" --state all --limit "$all_limit" --json headRefName,headRefOid 2>/dev/null </dev/null) \
     || ! open_branches=$(jq -r 'if type == "array" then .[].headRefName else error("bad") end' <<<"$open_json" 2>/dev/null) \
     || ! open_heads=$(jq -r '.[].headRefOid' <<<"$open_json" 2>/dev/null) \
     || ! all_branches=$(jq -r 'if type == "array" then .[].headRefName else error("bad") end' <<<"$all_json" 2>/dev/null) \
     || ! pr_heads=$(jq -r '.[].headRefOid' <<<"$all_json" 2>/dev/null); then
    echo "error: PR list for $slug unreadable; removing nothing from $repo" >&2; errors=1; continue
  fi
  if [ "$(jq 'length' <<<"$open_json")" -ge "$open_limit" ]; then
    echo "error: $slug has $open_limit or more open PRs, so the list may be cut; removing nothing from $repo" >&2
    errors=1; continue
  fi
  # A cut all-state list only hides old PRs: it can keep more worktrees, never fewer.
  all_cut=false
  if [ "$(jq 'length' <<<"$all_json")" -ge "$all_limit" ]; then
    all_cut=true
    echo "warning: the PR list for $slug is cut at $all_limit; a worktree with no PR found is kept" >&2
  fi
  if ! git -C "$repo" fetch --quiet --prune origin 2>/dev/null </dev/null; then
    echo "error: fetch for $repo failed; remote refs may be stale; removing nothing from it" >&2
    errors=1; continue
  fi
  if ! listing=$(git -C "$repo" worktree list --porcelain 2>/dev/null </dev/null); then
    echo "error: worktree list for $repo unreadable" >&2; errors=1; continue
  fi

  rc=$(common_dir "$repo")
  known=$(sed -n 's/^worktree //p' <<<"$listing" | while IFS= read -r w; do printf '%s\n' "$(realp "$w")"; done | jq -R . | jq -sc .)
  unm=$(unmapped_agent)
  if [ -n "$unm" ]; then
    echo "error: an agent points at $unm, which is not a worktree of $repo; removing nothing from it" >&2
    errors=1; continue
  fi

  main=true
  path="" head="" branch="" locked=false
  # Read the list on fd 3 so no command in the loop can swallow it.
  while IFS= read -r line <&3; do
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
  done 3<<EOF
$listing

EOF
done

# Once per pass: a removed worker can leave its agent and helpers running.
leftover=("$(dirname "${BASH_SOURCE[0]}")/stop-leftover-processes.sh")
if $go; then leftover+=(--go); fi
if [ -n "$agents_file" ]; then leftover+=(--agents-file "$agents_file"); fi
bash "${leftover[@]}" || errors=1

# A nonblocking state lock lets parallel passes share one daily stamp.
# uv takes its own cache lock and gives up quickly if it is already held.
prune_uv_cache() {
  command -v uv >/dev/null 2>&1 || return 0
  local state="${XDG_STATE_HOME:-$HOME/.local/state}/agentbrew"
  mkdir -p "$state" && UV_LOCK_TIMEOUT=1 perl -MFcntl=:flock -e '
    open my $stamp, "+>>", $ARGV[0] or die "cannot open uv prune stamp: $!\n";
    flock($stamp, LOCK_EX | LOCK_NB) or exit 0;
    seek($stamp, 0, 0) or die "cannot read uv prune stamp: $!\n";
    my $last = <$stamp> // "";
    exit 0 if $last =~ /^\d+$/ && time - $last < 86400;
    if (system("uv", "cache", "prune") != 0) {
      print STDERR "uv cache prune deferred; the next pass will retry\n";
      exit 0;
    }
    truncate($stamp, 0) && seek($stamp, 0, 0) or die "cannot reset uv prune stamp: $!\n";
    print {$stamp} time, "\n" or die "cannot write uv prune stamp: $!\n";
    close $stamp or die "cannot close uv prune stamp: $!\n";
  ' "$state/uv-cache-prune.stamp"
}

if $go && [ "$errors" = 0 ]; then prune_uv_cache || errors=1; fi

if $go; then
  printf 'summary\tremoved=%s kept=%s errors=%s\n' "$removed" "$kept" "$errors"
else
  printf 'summary\tremovable=%s kept=%s errors=%s\n' "$removable" "$kept" "$errors"
fi
[ "$errors" = 0 ] || exit 3
exit 0
