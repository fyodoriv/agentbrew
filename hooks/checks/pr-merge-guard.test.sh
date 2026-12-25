#!/bin/bash
set -euo pipefail

script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/pr-merge-guard.sh"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/pr-merge-guard.XXXXXX")"
trap 'rm -r -- "$scratch"' EXIT
mkdir -p "$scratch/bin"
export PATH="$scratch/bin:$PATH" GH_FIXTURE_RECEIPT="$scratch/gh-args"
unset GH_HOST GH_REPO BASH_ENV ENV

cat > "$scratch/bin/gh" <<'MOCK'
#!/bin/bash
set -euo pipefail
printf '%s\n' "$*" >> "$GH_FIXTURE_RECEIPT"
[ "$1" = pr ] || exit 97
[ "${GH_FIXTURE_SLOW:-0}" = 0 ] || sleep 30
case "$2" in
  checks) printf '%s' "${GH_FIXTURE_CHECKS:-}" ;;
  view) printf '%s' "${GH_FIXTURE_COMMENTS:-}" ;;
  *) exit 98 ;;
esac
MOCK
chmod +x "$scratch/bin/gh"

use() { jq -nc --arg id "$1" --arg name "$2" --arg command "${3:-}" \
  '{type: "assistant", message: {content: [{type: "tool_use", id: $id, name: $name, input: {command: $command}}]}}'; }
done_row() { jq -nc --arg id "$1" --argjson error "${2:-false}" \
  '{type: "user", message: {content: [{type: "tool_result", tool_use_id: $id, is_error: $error}]}}'; }

{ use c1 Bash 'git add a && git commit -m x'; done_row c1; use r1 Agent; done_row r1; } > "$scratch/reviewed"
{ use r1 Agent; done_row r1; use c1 Bash 'git -C /x commit -m x'; done_row c1; } > "$scratch/stale"
{ use r1 Agent; use c1 Bash 'git commit -m x'; done_row r1; } > "$scratch/overlap"
{ use c1 Bash 'git commit -m x'; use r1 Agent; done_row r1 true; } > "$scratch/failed"
{ cat "$scratch/reviewed"; use g1 Bash 'grep -r "git commit" docs'; done_row g1; } > "$scratch/mention"

green='[{"name":"verify","bucket":"pass"},{"name":"optional","bucket":"skipping"}]'
pending='[{"name":"verify","bucket":"pending"}]'
red='[{"name":"lint","bucket":"pass"},{"name":"verify","bucket":"fail"}]'
skipped='[{"name":"verify","bucket":"skipping"}]'
now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
comment() { printf '{"comments":[{"createdAt":"%s","viewerDidAuthor":%s}]}' "$1" "$2"; }

check() {
  local name="$1" expected="$2" command="$3" transcript="${4:-reviewed}" status=0 payload
  : > "$GH_FIXTURE_RECEIPT"
  payload="$(jq -nc --arg command "$command" --arg path "$scratch/$transcript" --arg cwd "$scratch" \
    '{hook_event_name: "PreToolUse", tool_name: "Bash", cwd: $cwd, transcript_path: $path,
      tool_input: {command: $command}}')"
  DOTFILES_DIR="$scratch" bash "$script" <<< "$payload" > "$scratch/output" 2>&1 || status=$?
  if [ "$status" -ne "$expected" ]; then
    printf '%s: expected status %s, got %s.\n' "$name" "$expected" "$status" >&2
    cat "$scratch/output" >&2
    exit 1
  fi
  printf 'ok - %s\n' "$name"
}

merge='gh pr merge 42 -R o/r --squash'
export GH_FIXTURE_CHECKS="$green"
check 'green checks and a review allow' 0 "$merge"
grep -Fxq 'pr checks 42 --repo o/r --json name,bucket' "$GH_FIXTURE_RECEIPT"
check 'a mention of a commit is not a commit' 0 "$merge" mention
check 'a merge of the current branch' 0 'gh pr merge --squash'
check 'admin' 2 "$merge --admin"
check 'admin with a global repo flag in a chain' 2 'cd /tmp && gh -R o/r pr merge 42 --admin'
check 'auto' 2 "$merge --auto"
check 'API merge' 2 'gh api -X PUT repos/o/r/pulls/42/merge'
check 'variable target' 2 'gh pr merge "$PR" -R o/r'
check 'xargs target' 2 'echo 42 | xargs gh pr merge'
check 'commit before merge' 2 "git commit -m x && $merge"
check 'push before merge' 2 "git push; $merge"
check 'no review after the last commit' 2 "$merge" stale
check 'review started before the commit' 2 "$merge" overlap
check 'failed review' 2 "$merge" failed
check 'missing transcript' 2 "$merge" none
check 'merge inside a shell' 2 "bash -c '$merge --admin'"
GH_FIXTURE_CHECKS="$pending" check 'pending checks' 2 "$merge"
GH_FIXTURE_CHECKS="$pending" check 'checks read and merge chained' 2 "gh pr checks 42; $merge"
GH_FIXTURE_CHECKS="$red" check 'red checks' 2 "$merge"
GH_FIXTURE_CHECKS="$skipped" check 'only skipped checks' 2 "$merge"
GH_FIXTURE_CHECKS='[]' check 'no checks' 2 "$merge"
GH_FIXTURE_CHECKS='' check 'checks unreadable' 2 "$merge"
SECONDS=0
GH_FIXTURE_SLOW=1 check 'slow GitHub refuses a merge' 2 "$merge"
[ "$SECONDS" -lt 12 ]

check 'text about a merge' 0 "echo 'gh pr merge 42 --admin'"
check 'help' 0 'gh pr merge --help'

note='gh pr comment 42 -R o/r --body hi'
GH_FIXTURE_COMMENTS="$(comment "$now" true)" check 'repeat comment within 24 hours' 2 "$note"
GH_FIXTURE_COMMENTS="$(comment "$now" true)" check 'edit of the last comment' 0 "$note --edit-last"
GH_FIXTURE_COMMENTS="$(comment "$now" false)" check 'reply to another person' 0 "$note"
GH_FIXTURE_COMMENTS="$(comment 2020-01-01T00:00:00Z true)" check 'own comment older than a day' 0 "$note"
GH_FIXTURE_COMMENTS='{"comments":[]}' check 'first comment' 0 "$note"
GH_FIXTURE_COMMENTS='{"comments":[]}' check 'two comments in one command' 2 "$note && $note"
GH_FIXTURE_COMMENTS='' check 'unreadable comments allow' 0 "$note"
GH_FIXTURE_SLOW=1 check 'slow GitHub allows a comment' 0 "$note"

HOOK_BYPASS_PR_MERGE_GUARD=1 check 'bypass' 0 "$merge --admin"
