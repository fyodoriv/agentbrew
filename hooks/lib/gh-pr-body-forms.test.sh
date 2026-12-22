#!/bin/bash
# Shared PR body forms (#1959). Run directly for extraction, or source from a
# hook fixture for its verdicts.
body_forms() {
  local check="$1" body="$2" dir
  dir="$(mktemp -d)" || return 1
  printf '%s\n' "$body" > "$dir/body.md"
  local HOME="$dir" TMPDIR="$dir"
  export HOME TMPDIR
  "$check" 'gh pr create -F body.md'
  "$check" "gh pr edit 7 -b \"$body\""
  "$check" "gh pr create --body='$body'"
  "$check" 'gh pr create --body-file body.md'
  "$check" 'gh pr create --body-file=body.md'
  "$check" 'gh pr create --body-file "$TMPDIR/body.md"'
  "$check" 'gh pr edit 7 -F "$HOME/body.md"'
  "$check" 'gh pr create -F ~/body.md'
  "$check" "gh pr create --body-file - <<'END'
$body
END
echo done"
  rm -rf "$dir"
}

check_body_hook() {
  local rc=0
  jq -nc --arg cwd "$dir" --arg cmd "$1" \
    '{hook_event_name:"PreToolUse",tool_name:"Bash",cwd:$cwd,tool_input:{command:$cmd}}' |
    bash "$SCRIPT" >/dev/null 2>&1 || rc=$?
  assert_exit_code "$1" 2 "$rc"
}

if [[ "$0" != "${BASH_SOURCE[0]}" ]]; then return 0; fi
set -uo pipefail
__HOOK_LIB_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$__HOOK_LIB_DIR/stdin-json.sh"
source "$__HOOK_LIB_DIR/gh-pr-body-from-command.sh"

fail=0
check_text() {
  local actual
  if ! actual="$(gh_pr_body_or_file "$1" "$dir")" || [[ "$actual" != "$body" ]]; then
    echo "wrong body for $1" >&2
    fail=1
  fi
}
body_forms check_text $'## Summary\nIt works.'
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
body=$'## Summary\nIt works.'
printf '%s\n' "$body" > "$dir/with spaces.md"
check_text "gh pr create -F'with spaces.md'"
check_text "gh pr create -b'$body'"
check_text "grep -F x file && gh pr create --title 'example -F file' --body=\"$body\""
check_text "gh pr create -F - <<END
$body
END
echo '## Docs'"
if gh_pr_body_text 'gh pr create --body-file -' "$dir"; then exit 1; fi
if HOME="$dir" gh_pr_body_text "gh pr create -F '\$HOME/with spaces.md'" "$dir"; then exit 1; fi
(( fail == 0 )) || exit 1
echo "PR body extraction passed"
