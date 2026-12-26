#!/bin/bash
# Fixture tests for pr-merge-review-record. gh is a stub; node runs the real rule.
set -euo pipefail

script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/pr-merge-review-record.sh"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/merge-record.XXXXXX")"
trap 'rm -r -- "$scratch"' EXIT
mkdir -p "$scratch/bin"
export PATH="$scratch/bin:$PATH" FIXTURE="$scratch" GIT_CONFIG_GLOBAL=/dev/null
unset GH_HOST GH_REPO

cat > "$scratch/bin/gh" <<'MOCK'
#!/bin/bash
set -euo pipefail
[ ! -e "$FIXTURE/slow" ] || sleep 30
[ ! -e "$FIXTURE/offline" ] || { echo 'error connecting to api.github.com' >&2; exit 1; }
case "$1 $2" in
  'pr view')
    case "$*" in
      *'--json url') cat "$FIXTURE/url" ;;
      *) cat "$FIXTURE/pr" ;;
    esac ;;
  'api --paginate') jq -r '.files[] | [.path, null] | @json' "$FIXTURE/pr" ;;
  *) echo "unexpected gh $*" >&2; exit 97 ;;
esac
MOCK
chmod +x "$scratch/bin/gh"

head_sha=0123456789abcdef0123456789abcdef01234567
git init -q "$scratch/guarded"
git init -q "$scratch/other"
git -C "$scratch/guarded" remote add origin git@github.com:fyodoriv/dotfiles.git
git -C "$scratch/other" remote add origin https://github.com/fixture/repo.git
printf '{"url":"https://github.com/fyodoriv/dotfiles/pull/42"}' > "$scratch/url"

# answer <review ids> <changed path> [jq filter]
answer() {
  jq -nc --arg head "$head_sha" --arg ids "$1" --arg path "$2" '{
    number: 42, title: "fix: thing", author: {login: "fyodoriv", is_bot: false},
    headRefOid: $head, headRefName: "fix/thing", isCrossRepository: false,
    closingIssuesReferences: [("agentbrew", "dotfiles") | {url: "https://github.com/fyodoriv/\(.)/issues/7"}],
    comments: [$ids | split(" ")[] | select(. != "") | {
      author: {login: "fyodoriv"},
      body: "PR-REVIEW v1\nHead: \($head)\nReviewer: model, fresh context\nReview id: \(.)\nVerdict: approve\n\nNo findings."
    }],
    files: [{path: $path}], changedFiles: 1,
    statusCheckRollup: [{conclusion: "SUCCESS"}]
  }' | jq -c "${3:-.}" > "$scratch/pr"
}

# check <name> <exit status> <command> [text in the output] [cwd]
check() {
  local status=0
  jq -nc --arg command "$3" --arg cwd "${5:-$scratch/other}" \
    '{hook_event_name: "PreToolUse", tool_name: "Bash", cwd: $cwd, tool_input: {command: $command}}' |
    env -u BASH_ENV -u ENV DOTFILES_DIR="$scratch" bash "$script" > "$scratch/output" 2>&1 || status=$?
  if [ "$status" -ne "$2" ] || { [ -n "${4:-}" ] && ! grep -Fq -- "$4" "$scratch/output"; }; then
    printf '%s: expected status %s with "%s", got %s:\n' "$1" "$2" "${4:-}" "$status" >&2
    cat "$scratch/output" >&2
    exit 1
  fi
  printf 'ok - %s\n' "$1"
}

repo=fyodoriv/agentbrew
merge="gh pr merge 42 -R $repo --squash --match-head-commit $head_sha"

answer one src/status.ts
check 'normal change with one review' 0 "$merge"
answer one src/status.ts '.changedFiles = 2'
check 'short file list is unreadable' 2 "$merge" 'changed-file list is unreadable (expected 2, read 1)'
answer one src/status.ts
check 'quoted text is not a merge' 0 "echo '$merge' && git commit -m 'gh pr merge 1'"
check 'here-document body is not a merge' 0 "$(printf "cat <<'END' > note.md\ngh pr merge 1 -R %s\nEND" "$repo")"
check 'help' 0 'gh pr merge --help'
check 'redirected output' 0 "$merge 2>&1 > log.txt"
check 'full URL' 0 "gh pr merge https://github.com/$repo/pull/42 -sd --match-head-commit=$head_sha"
check 'no head names the head to add' 2 "gh pr merge 42 -R $repo --squash" "--match-head-commit $head_sha"
check 'another head' 2 "gh pr merge 42 -R $repo --match-head-commit ffffffffffffffffffffffffffffffffffffffff" 'is ready at'
check 'auto merge' 2 "$merge --auto" '--auto can merge'
check 'current branch of a guarded checkout' 2 'gh pr merge --squash' 'is ready at' "$scratch/guarded"
check 'cd into a guarded checkout' 2 "cd $scratch/guarded && gh pr merge 42 --squash" 'is ready at'
check 'other repository by name' 0 'gh pr merge 5 -R fixture/repo --squash'
check 'other repository by folder' 0 'gh pr merge --squash --delete-branch'
check 'variable number' 2 "for n in 1 2; do gh pr merge \$n -R $repo; done" 'not literal text'
check 'variable repository' 2 'gh pr merge 42 -R "$REPO"' 'not literal text'
check 'unknown folder' 2 'cd "$DIR" && gh pr merge 42' 'folder of this merge is unknown'
check 'API merge' 2 "gh api -X PUT repos/$repo/pulls/42/merge" 'through the API'
check 'API read of the merge state' 0 "gh api repos/$repo/pulls/42/merge"

answer '' src/status.ts
check 'no review record' 2 "$merge" 'no review of the merged head'
for wrapped in "GH_REPO=$repo gh pr merge 42" "bash -c '$merge'" "gh -R $repo pr merge 42" \
  "timeout 60 $merge" "cd /tmp; if $merge; then :; fi"; do
  check "wrapped merge: $wrapped" 2 "$wrapped" 'no review of the merged head'
done

answer one hooks/dispatch.sh
check 'risky change with one review' 2 "$merge" 'needs two reviews'
answer 'one two' hooks/dispatch.sh
check 'risky change with two reviews' 0 "$merge"

train='.title = "chore: merge train 2026-12-22-a" | .headRefName = "train/2026-12-22-a" | .closingIssuesReferences = []'
answer one src/status.ts "$train"
check 'merge train asks no issue' 0 "$merge"
answer one src/status.ts "$train | .isCrossRepository = true"
check 'train name on a fork asks an issue' 2 "$merge" 'closes no issue'
answer one src/status.ts "$train"
check 'each merge of a chain is judged' 2 "$merge && gh pr merge 43 -R $repo" 'is ready at'

# Command substitutions run, also inside double quotes. Single quotes and here-documents do not.
answer '' src/status.ts
for captured in "out=\"\$($merge 2>&1)\"; echo \"\$out\"" "echo \"\$($merge)\"" "echo \$($merge)" \
  "x=\`$merge\`" "echo \"\`$merge\`\""; do
  check "captured merge: $captured" 2 "$captured" 'no review of the merged head'
done
check 'single-quoted substitution is text' 0 "echo '\$($merge)' '\`$merge\`'"
check 'escaped substitution is text' 0 "echo \"\\\$($merge)\""
body="$(printf 'gh pr create --body "$(cat <<%s\nsay " once\n%s\nEND\n)"' "'END'" "$merge")"
check 'quoted body in a here-document is text' 0 "$body"

check 'subshell cd does not move the merge' 2 "(cd $scratch/other && ls); gh pr merge 42 --squash" 'no review' "$scratch/guarded"
check 'cd inside a subshell holds for its merge' 0 "(cd $scratch/other && gh pr merge 1 --squash)" '' "$scratch/guarded"

check 'API path with one variable' 2 'gh api -X PUT "repos/$REPO/pulls/42/merge"' 'through the API'
check 'API path with two variables' 2 'gh api -X PUT "repos/$OWNER/$NAME/pulls/42/merge"' 'through the API'
check 'API path with a query' 2 "gh api -X put 'repos/$repo/pulls/42/merge?x=1'" 'through the API'
check 'SSH form of the repository' 2 "gh pr merge 42 -R git@github.com:$repo.git" 'no review'

check 'number loop in another repository' 0 'for n in 1 2; do gh pr merge $n --squash; done'
check 'brace loop in another repository' 0 'for n in {1..3}; do gh pr merge "${n}" --squash; done'
check 'number loop in a guarded checkout' 2 'for n in 1 2; do gh pr merge $n; done' 'not literal text' "$scratch/guarded"
check 'variable that may hold a URL' 2 'gh pr merge "$PR_URL" --squash' 'may hold a URL'
check 'loop over URLs' 2 "for u in https://github.com/$repo/pull/42; do gh pr merge \$u; done" 'may hold a URL'

check 'xargs hides the number' 2 'echo 7 | xargs gh pr merge --squash' 'xargs hides'
check 'unbalanced quote around a merge' 2 "gh pr merge 42 -R $repo -t \"open" 'could not be parsed'

# Shell words before a command do not hide it: wrappers, keywords and groups.
answer '' src/status.ts
for wrapped in "timeout 600 bash -c '$merge'" "nohup bash -c '$merge'" "if true; then bash -c '$merge'; fi" \
  "{ bash -c '$merge'; }" "eval '$merge'"; do
  check "wrapped shell: $wrapped" 2 "$wrapped" 'no review of the merged head'
done
for moved in "if true; then cd $scratch/guarded; gh pr merge 42; fi" "{ cd $scratch/guarded; gh pr merge 42; }" \
  "for i in 1; do cd $scratch/guarded; gh pr merge 42; done" "if cd $scratch/guarded; then gh pr merge 42; fi" \
  "export GH_REPO=$repo; gh pr merge 42" "{ export GH_REPO=$repo; gh pr merge 42; }"; do
  check "moved target: $moved" 2 "$moved" 'no review of the merged head'
done
check 'arithmetic shift is not a here-document' 2 "$(printf 'echo $((1<<2))\n%s' "$merge")" 'no review'
check 'http URL' 2 "gh pr merge http://github.com/$repo/pull/42" 'no review'

answer one src/status.ts
check 'API placeholders' 2 "gh api -X PUT 'repos/{owner}/{repo}/pulls/42/merge'" 'through the API' "$scratch/guarded"
check 'API method joined to -X' 2 "gh api -XPUT repos/$repo/pulls/42/merge" 'through the API'
check 'API method after =' 2 "gh api --method=PUT repos/$repo/pulls/42/merge" 'through the API'
check 'disable auto' 0 "gh pr merge 42 -R $repo --disable-auto"
check 'xargs in a named other repository' 0 'gh pr list -R fixture/repo | xargs -n1 gh pr merge -R fixture/repo --squash'

answer one src/status.ts
touch "$scratch/slow"
started=$SECONDS
check 'slow GitHub refuses before the hook limit' 2 "$merge" 'in time'
[ $((SECONDS - started)) -lt 14 ] || { echo 'slow GitHub took too long to refuse' >&2; exit 1; }
rm "$scratch/slow"
touch "$scratch/offline"
check 'GitHub cannot be read' 2 "$merge" 'could not be read from GitHub'
check 'GitHub cannot resolve the branch' 2 'gh pr merge' 'GitHub could not be read' "$scratch/guarded"
HOOK_BYPASS_PR_MERGE_REVIEW_RECORD=1 check 'bypass' 0 "$merge"
