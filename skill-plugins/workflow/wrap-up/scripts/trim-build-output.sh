#!/bin/bash
# Delete the rebuildable build output in a finished linked git worktree:
# folders named node_modules, target or .venv that git ignores and does not
# track. The worktree, its commits and every other file stay. A resumed worker
# reruns the repo's setup to get them back.
#
# Usage: trim-build-output.sh [--dry-run] WORKTREE
#
# It keeps everything when:
#   - WORKTREE is not a linked worktree (the main checkout is never trimmed)
#   - heavy-run --status lists a running or queued run whose cwd is inside it
#   - heavy-run is on PATH but its status cannot be read
# The caller checks that the worktree's agent has ended. Symlinked folders are
# skipped: they point at another checkout's files.
#
# Prints "Trimmed <path>: <KiB> KiB in <n> folders", "Nothing to trim in
# <path>", "Keep <path>: <reason>" or "Error <path>: <reason>".
# Exit 0 when trimmed or nothing to trim, 1 when kept, 2 on failure.
# Runs under macOS /bin/bash 3.2.

set -uo pipefail

dry=0
if [ "${1:-}" = "--dry-run" ]; then
  dry=1
  shift
fi
[ $# -eq 1 ] || {
  echo "Usage: trim-build-output.sh [--dry-run] WORKTREE" >&2
  exit 2
}
wt=$1
keep() {
  printf 'Keep %s: %s\n' "$wt" "$*"
  exit 1
}
fail() {
  printf 'Error %s: %s\n' "$wt" "$*"
  exit 2
}

[ -d "$wt" ] || keep "not a folder"
logical=$(cd "$wt" && pwd -L) || keep "cannot enter the folder"
physical=$(cd "$wt" && pwd -P) || keep "cannot enter the folder"
[ -f "$physical/.git" ] || keep "not a linked worktree"
top=$(git -C "$physical" rev-parse --show-toplevel 2>/dev/null) || keep "not a git worktree"
[ "$(cd "$top" && pwd -P)" = "$physical" ] || keep "not the worktree root"
git_dir=$(cd "$physical" && cd "$(git rev-parse --git-dir)" && pwd -P) || keep "unknown git dir"
common_dir=$(cd "$physical" && cd "$(git rev-parse --git-common-dir)" && pwd -P) || keep "unknown git dir"
[ "$git_dir" != "$common_dir" ] || keep "main checkout"

# heavy-run prints "cwd=<path> cmd=..." for each running and queued run.
in_use() {
  local line cwd
  while IFS= read -r line; do
    case $line in *" cwd="*) ;; *) continue ;; esac
    cwd=${line#* cwd=}
    cwd=${cwd%% cmd=*}
    for root in "$logical" "$physical"; do
      case $cwd in "$root" | "$root"/*) return 0 ;; esac
    done
  done
  return 1
}
if command -v heavy-run >/dev/null 2>&1; then
  queue=$(heavy-run --status 2>/dev/null) || keep "heavy-run status unknown"
  if printf '%s\n' "$queue" | in_use; then keep "a heavy-run check uses it"; fi
fi

kib=0
count=0
entries=$(mktemp "${TMPDIR:-/tmp}/trim-build-output.XXXXXX") || fail "cannot create ignored file list"
trap 'rm -f -- "$entries"' EXIT
git -C "$physical" ls-files --others --ignored --exclude-standard --directory -z > "$entries" ||
  fail "ignored files unreadable"
while IFS= read -r -d '' entry; do
  entry=${entry%/}
  case ${entry##*/} in node_modules | target | .venv) ;; *) continue ;; esac
  dir="$physical/$entry"
  [ -d "$dir" ] && [ ! -L "$dir" ] || continue
  # ls-files can list a folder when only its contents are ignored.
  git -C "$physical" check-ignore -q -- "$entry" || continue
  # An ignore rule can match a directory with tracked descendants.
  tracked=$(git --literal-pathspecs -C "$physical" ls-files --cached -- "$entry") || fail "index unreadable"
  [ -z "$tracked" ] || continue
  size=$(du -sk "$dir" 2>/dev/null | awk '{print $1}')
  kib=$((kib + ${size:-0}))
  count=$((count + 1))
  if [ "$dry" = 1 ]; then
    printf 'Would remove %s\n' "$entry"
  else
    rm -rf -- "$dir" || fail "could not remove $entry"
  fi
done < "$entries"

if [ "$count" = 0 ]; then
  printf 'Nothing to trim in %s\n' "$wt"
  exit 0
fi
verb=Trimmed
[ "$dry" = 0 ] || verb="Would trim"
printf '%s %s: %s KiB in %s folders\n' "$verb" "$wt" "$kib" "$count"
