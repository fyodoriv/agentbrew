#!/bin/bash
# Test fixture for lib/gh-pr-body-from-command.sh: gh_pr_body_file (#1960).
set -uo pipefail

lib_dir="$(cd "$(dirname "$0")" && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/gh-pr-body-file.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT
__HOOK_LIB_DIR="$lib_dir"
# shellcheck source=stdin-json.sh
source "$lib_dir/stdin-json.sh"
set +e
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
case_rc repo-attached "gh -Ro/r pr create --title t --body-file $scratch/b.md" 0
case_rc repo-short-equals "gh -R=o/r pr edit 12 --body-file $scratch/b.md" 0
case_rc repo-quoted "gh --repo 'o/r' pr create --body-file $scratch/b.md" 0
case_rc timeout "timeout 60 gh pr create --body-file $scratch/b.md" 0
case_rc time "time gh pr create --body-file $scratch/b.md" 0
case_rc env "env X=1 gh pr create --body-file $scratch/b.md" 0
case_rc if-condition "if gh pr create --body-file $scratch/b.md; then :; fi" 0
case_rc then-body "if true; then gh pr create --body-file $scratch/b.md; fi" 0
case_rc negated "! gh pr create --body-file $scratch/b.md" 0
case_rc exec "exec gh pr create --body-file $scratch/b.md" 0

# label, command, subcommand ERE, expected rc (0 = command position, 1 = not)
pos_rc() {
  local rc=0
  gh_in_command_position "$2" "$3" || rc=1
  if [ "$rc" = "$4" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$1: expected rc $4, got rc $rc")
  fi
}

pos_rc plain "gh pr create --body x" 'pr[[:space:]]+(create|edit)' 0
pos_rc short-repo "gh -R o/r pr create --body x" 'pr[[:space:]]+(create|edit)' 0
pos_rc long-repo "gh --repo o/r pr edit 12 --body x" 'pr[[:space:]]+(create|edit)' 0
pos_rc repo-equals "gh --repo=o/r pr create --body x" 'pr[[:space:]]+(create|edit)' 0
pos_rc repo-between "gh pr -R o/r create --body x" 'pr[[:space:]]+(create|edit)' 0
pos_rc repo-after-edit "gh pr edit --repo=o/r 12 --body x" 'pr[[:space:]]+(create|edit)' 0
pos_rc chained "cd repo && GH_HOST=github.com gh -R o/r pr create --body x" 'pr[[:space:]]+(create|edit)' 0
pos_rc issue "(gh --repo o/r issue create --body x)" '(pr|issue)[[:space:]]+(create|edit)' 0
pos_rc view "gh -R o/r pr view 12" 'pr[[:space:]]+(create|edit)' 1
pos_rc other-subcommand "gh -R o/r issue list" '(pr|issue)[[:space:]]+(create|edit)' 1
pos_rc echoed "echo 'gh -R o/r pr create --body x'" 'pr[[:space:]]+(create|edit)' 1
pos_rc heredoc-data $'cat > release.sh <<\'EOF\'\ngh -R o/r pr create --body x\nEOF' 'pr[[:space:]]+(create|edit)' 1
pos_rc heredoc-stdin $'gh -R o/r pr create --body-file - <<\'EOF\'\n## Summary\nEOF' 'pr[[:space:]]+(create|edit)' 0

edit_rc() {
  local rc=0
  gh_pr_edit_without_body "$2" || rc=1
  if [ "$rc" = "$3" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$1: expected rc $3, got rc $rc")
  fi
}
edit_rc flagged-no-body "gh -R o/r pr edit 12 --add-label bug" 0
edit_rc flagged-with-body "gh --repo=o/r pr edit 12 --body x" 1
edit_rc between-no-body "gh pr -R o/r edit 12 --add-label bug" 0
edit_rc between-with-body "gh pr --repo=o/r edit 12 --body x" 1

echo "gh-pr-body-from-command.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do echo "  ✗ $detail"; done
  exit 1
fi
