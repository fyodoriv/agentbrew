#!/usr/bin/env bash
# Stop processes that still run in a deleted worker workspace.
#
# `orca worktree rm` can leave the worker's agent and its helpers running. Orca
# no longer lists the session, so nothing else stops them. It is a dry run
# unless you pass --go.
#
# A process is stopped only when ALL of these hold:
#   1. The current user owns it, and it is not this script or one of its parents.
#   2. Its working folder is inside <root>/<repo>/<name>, and <name> matches the
#      worker name pattern.
#   3. That workspace folder no longer exists.
#   4. Orca lists no session for that workspace.
#
# It sends TERM, never KILL. It fails closed: when the process folders or the
# agent list cannot be read, it stops nothing and exits 3.
#
# Usage: stop-leftover-processes.sh [--go] [--root DIR] [--pattern ERE]
#          [--agents-file FILE]
# The root defaults to `$ORCA_WORKSPACES_ROOT`, else ~/orca/workspaces.
# Agents come from `$ORCA_CLI_COMMAND agent list --json` (else `orca`), or from
# --agents-file.

set -uo pipefail

usage() {
  sed -n '/^# Usage:/,/^# --agents-file/p' "$0" | sed 's/^# \{0,1\}//' >&2
}

go=false
root="${ORCA_WORKSPACES_ROOT:-$HOME/orca/workspaces}"
pattern='^(sprint|finish|fin[0-9]+|audit|review)-'
agents_file=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --go) go=true; shift ;;
    --root) [ "$#" -ge 2 ] || { usage; exit 2; }; root="$2"; shift 2 ;;
    --pattern) [ "$#" -ge 2 ] || { usage; exit 2; }; pattern="$2"; shift 2 ;;
    --agents-file) [ "$#" -ge 2 ] || { usage; exit 2; }; agents_file="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage; exit 2 ;;
  esac
done

summary() {
  if $go; then
    printf 'processes\tstopped=%s\n' "$1"
  else
    printf 'processes\tstoppable=%s\n' "$1"
  fi
}

# Without the root there is no worker workspace. A missing root must not make
# every workspace look deleted.
if [ ! -d "$root" ]; then summary 0; exit 0; fi
root=${root%/}
real_root=$(cd "$root" 2>/dev/null && pwd -P) || { echo "error: $root is unreadable; stopping nothing" >&2; exit 3; }
[ -n "${real_root%/}" ] || { echo "error: the root cannot be /; stopping nothing" >&2; exit 2; }

use_proc=false
if readlink "/proc/$$/cwd" >/dev/null 2>&1; then use_proc=true; fi

# Print "pid<TAB>cwd" for each process of the current user.
list_cwds() {
  local dir cwd out
  if $use_proc; then
    for dir in /proc/[0-9]*; do
      [ -O "$dir" ] || continue
      cwd=$(readlink "$dir/cwd" 2>/dev/null) || continue
      printf '%s\t%s\n' "${dir#/proc/}" "${cwd% (deleted)}"
    done
    return 0
  fi
  command -v lsof >/dev/null 2>&1 || return 1
  # lsof can exit 1 and still list every process it can see.
  out=$(lsof -a -u "$(id -u)" -d cwd -Fpn 2>/dev/null)
  [ -n "$out" ] || return 1
  awk '/^p/ { pid = substr($0, 2) } /^n/ { print pid "\t" substr($0, 2) }' <<<"$out" |
    sed 's/ (deleted)$//'
}

cwd_of() {
  local cwd
  if $use_proc; then
    cwd=$(readlink "/proc/$1/cwd" 2>/dev/null) || return 1
  else
    cwd=$(lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')
  fi
  printf '%s' "${cwd% (deleted)}"
}

# Print the worker workspace that holds folder $1, only when it was deleted.
deleted_workspace() {
  local rest repo name
  case "$1" in "$real_root"/*/*) ;; *) return 1 ;; esac
  rest=${1#"$real_root"/}
  repo=${rest%%/*}
  rest=${rest#*/}
  name=${rest%%/*}
  [ -n "$repo" ] && [ -n "$name" ] || return 1
  grep -qE -- "$pattern" <<<"$name" || return 1
  [ ! -e "$real_root/$repo/$name" ] && [ ! -L "$real_root/$repo/$name" ] || return 1
  printf '%s' "$real_root/$repo/$name"
}

# This script, the subshells it starts and its parents are never candidates.
own=" $$ $PPID "
p=$PPID
while [ "$p" -gt 1 ] 2>/dev/null; do
  p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
  [ -n "$p" ] || break
  own="$own$p "
done

cwds=$(list_cwds) || { echo "error: process folders unreadable; stopping nothing" >&2; exit 3; }

found=""
while IFS=$'\t' read -r pid cwd; do
  [ -n "$pid" ] || continue
  case "$own" in *" $pid "*) continue ;; esac
  ws=$(deleted_workspace "$cwd") || continue
  found="$found$pid	$ws
"
done <<<"$cwds"

if [ -z "$found" ]; then summary 0; exit 0; fi

# Only now ask Orca: a pass with no leftover needs no agent list.
if [ -n "$agents_file" ]; then
  raw=$(cat "$agents_file" 2>/dev/null) || raw=""
else
  raw=$("${ORCA_CLI_COMMAND:-orca}" agent list --json 2>/dev/null </dev/null) || raw=""
fi
sessions=$(jq -r '
  select(type == "object" and .ok != false and .truncated != true)
  | (.result // .) | select(.truncated != true)
  | .agents | select(type == "array" and length > 0)
  | "ok", (.[] | (.worktreeId // "") | sub("^[^:]*::"; "") | select(. != ""))' <<<"$raw" 2>/dev/null) || sessions=""
case "$sessions" in
  ok*) ;;
  *) echo "error: agent list unreadable, empty or truncated; stopping nothing" >&2; exit 3 ;;
esac

has_session() {
  local ws=$1 path
  while IFS= read -r path; do
    case "$path" in "$root"/*) path="$real_root${path#"$root"}" ;; esac
    case "$path/" in "$ws"/*) return 0 ;; esac
  done <<<"$sessions"
  return 1
}

count=0
while IFS=$'\t' read -r pid ws; do
  [ -n "$pid" ] || continue
  has_session "$ws" && continue
  if ! $go; then
    count=$((count + 1))
    printf 'would stop\t%s\t%s\n' "$pid" "$ws"
    continue
  fi
  # A pid can be reused, so read its folder again just before the signal.
  again=$(cwd_of "$pid") || continue
  [ "$(deleted_workspace "$again")" = "$ws" ] || continue
  kill -TERM "$pid" 2>/dev/null || continue
  count=$((count + 1))
  printf 'stopped\t%s\t%s\n' "$pid" "$ws"
done <<<"$found"

summary "$count"
exit 0
