#!/bin/bash
# Count private-pattern matches without printing the diff or pattern.
# One revision checks both index and worktree. Two compare only those commits.
set -o pipefail
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "Usage: check-diff.sh BASE [HEAD]" >&2
  exit 2
fi
for ref in "$@"; do
  case "$ref" in -*) exit 2 ;; esac
done

unset OSS_READINESS_INTERNAL_PATTERN
# shellcheck disable=SC1091
source "$HOME/.config/oss-readiness/oss-readiness.env" >/dev/null 2>&1 || exit 2
[ -n "${OSS_READINESS_INTERNAL_PATTERN:-}" ] || exit 2

diff_for_scan() {
  if [ "$#" = 1 ]; then
    # An unstaged deletion can hide a staged addition in the net diff.
    git diff --no-ext-diff --no-textconv --cached "$1" -- || return 2
    git diff --no-ext-diff --no-textconv --
  else
    git diff --no-ext-diff --no-textconv "$@" --
  fi
}

# Normalize only grep's no-match status. A failed diff still fails the pipe.
count="$(diff_for_scan "$@" | {
  grep -aicE -f <(printf '%s\n' "$OSS_READINESS_INTERNAL_PATTERN") || [ "$?" = 1 ]
})" || exit 2
case "$count" in ''|*[!0-9]*) exit 2 ;; esac
printf '%s\n' "$count"
[ "$count" = 0 ]
