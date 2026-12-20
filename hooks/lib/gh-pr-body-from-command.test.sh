#!/bin/bash
# Test fixture for lib/gh-pr-body-from-command.sh: gh_pr_body_file (#1960).
set -uo pipefail

lib_dir="$(cd "$(dirname "$0")" && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/gh-pr-body-file.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT
# shellcheck source=gh-pr-body-from-command.sh
source "$lib_dir/gh-pr-body-from-command.sh"
printf 'body\n' >"$scratch/b.md"

PASS=0
FAIL=0
FAIL_DETAILS=()
# label, command, expected rc (0 = file found, 1 = none)
case_rc() {
  local out rc
  out="$(gh_pr_body_file "$2" "$scratch")"
  rc=$?
  if [ "$rc" = "$3" ] && { [ "$3" = 1 ] || [ "$out" = "$scratch/b.md" ]; }; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$1: expected rc $3, got rc $rc ($out)")
  fi
}

case_rc plain "gh pr create --title t --body-file $scratch/b.md" 0
case_rc repo-short "gh -R o/r pr create --title t --body-file $scratch/b.md" 0
case_rc repo-long "gh --repo o/r pr edit 12 -F $scratch/b.md" 0
case_rc repo-equals "gh --repo=o/r pr edit 12 -F $scratch/b.md" 0
case_rc repo-equals-body-file "gh --repo=o/r pr edit 12 --body-file=$scratch/b.md" 0
case_rc chained "gh -R o/r pr edit 12 --title docs && grep -F $scratch/b.md" 1
case_rc chained-plain "gh pr edit 12 --title docs && grep -F $scratch/b.md" 1
case_rc quoted-title "gh -R o/r pr edit 12 --title 'use -F $scratch/b.md here'" 1
case_rc not-pr "gh -R o/r issue create --body-file $scratch/b.md" 1

echo "gh-pr-body-from-command.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do echo "  ✗ $detail"; done
  exit 1
fi
