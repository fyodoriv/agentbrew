#!/bin/bash
# Test fixture for checks/no-git-add-all.sh
#
# Tests the hook by piping fixture JSON inputs to it and asserting the
# exit code. Run: `bash no-git-add-all.test.sh`
# (assumes you're in agentbrew/hooks/checks/).
#
set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/no-git-add-all.sh"
PASS=0
FAIL=0
FAIL_DETAILS=()

assert_exit_code() {
  local label="$1"
  local expected="$2"
  local actual="$3"
  if [ "$actual" = "$expected" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$label: expected exit $expected, got $actual")
  fi
}

check_command() {
  local expected="$1" command="$2" input
  input=$(jq -n --arg command "$command" --arg cwd "$PWD" --arg pad "${pad:-}" '{cwd:$cwd,scratchpad_dir:$pad,hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$command}}') || exit 1
  /bin/bash "$SCRIPT" <<<"$input" >/dev/null 2>&1
  assert_exit_code "$command" "$expected" "$?"
}

# Regressions from #1942.
check_command 2 'git commit -am "fix: x"'
check_command 2 'git commit -a -m "fix: x"'
check_command 2 'git commit --all -m x'
check_command 2 'git -C ../wt add -A'
check_command 2 'git add -v -A'
check_command 2 'git add -f .'
check_command 2 'git add -- .'
check_command 2 'git add ./'
check_command 2 'git add :/'
check_command 2 'git add .;git commit -m x'

check_command 2 'git add -A'
check_command 2 'git add .'
check_command 2 'git add --all'
check_command 2 'git add -u'
check_command 2 'git add -v --update'
check_command 2 'git add -fu'
check_command 2 'git add src/a.ts "./"'
check_command 2 'git -c user.name=Test -C "work tree" commit -va'
check_command 2 'git status && git add .&&git status'
check_command 2 $'git status\ngit commit -m x -a'
check_command 2 'GIT_EDITOR=true /usr/bin/git commit -amdata'
check_command 2 'git add .>/dev/null'
check_command 2 'git add -A # unmatched "'
check_command 2 $'git status # comment\ngit add -A'
check_command 2 'git --work-tree . --no-pager add --update'
check_command 2 'git commit -m "#1942" -a'
check_command 2 'git commit -m ";" -a'
check_command 2 'git add -- "#file" .'
check_command 2 $'git add \\\n  -A'

# Pathspec-limited flags (#1941).
check_command 0 'git add -A src/old-file.ts'
check_command 0 'git add -u hooks/checks/'
check_command 0 'git add --all docs/'
check_command 0 'git add --update -- src/a.ts'
check_command 0 'git add src/a.ts -A'
check_command 0 'git -C ../wt add -fu src/a.ts "my file.ts"'
check_command 0 'git add -A ./src/a.ts'
check_command 0 'git add -u "*.sh"'
check_command 2 'git add -A .'
check_command 2 'git add -u ./'
check_command 2 'git add --all :/'
check_command 2 'git add -A src/a.ts .'
check_command 2 'git add -A ./.'
check_command 2 'git add -A src/..'
check_command 2 'git add -A "*"'
check_command 2 'git add -A ":!src/a.ts"'
check_command 2 'git add -A -- :/'
check_command 2 'git add -A --pathspec-from-file=list.txt'
check_command 2 'git add -A --pathspec-from-file list.txt'
check_command 2 'git add -A -v'
check_command 2 'git add -A "$PWD"'
check_command 2 'git add -A $ROOT'
check_command 2 'git add -u "$(git rev-parse --show-toplevel)"'
check_command 2 'git add -A `git rev-parse --show-toplevel`'
check_command 2 'git add -A ~/repo'
check_command 2 'git add --all /absolute/path/of/the/repo'

check_command 0 'git add src/a.ts'
check_command 0 'git add -p'
check_command 0 'git -C ../wt add -f ./src/a.ts .gitignore'
check_command 0 'git add -- -A --update'
check_command 0 'git add "a file" && echo .'
check_command 0 'git commit -m x'
check_command 0 'git commit -m "git add .; git commit -a"'
check_command 0 'git commit -m -a'
check_command 0 'git commit -mdata'
check_command 0 'git commit --amend --author "A <a@example.com>"'
check_command 0 'git commit -- -a'
check_command 0 'echo git add -A'
check_command 0 'git add src/a.ts # use git add .'
check_command 0 'git add ./src/a.ts > .log'
check_command 0 'git commit -Sdata -m ok'
HOOK_BYPASS_NO_GIT_ADD_ALL=1 check_command 0 'git add -A'
check_command 0 'git status; git commit -m x && echo --all'
HOOK_BYPASS_NO_GIT_ADD_ALL=1 check_command 0 'git commit -am x'

/bin/bash "$SCRIPT" >/dev/null 2>&1 <<<'{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"command":"git add -A"}}'
assert_exit_code "non-Bash tool" 0 "$?"

# A scratch checkout must be both temporary and remote-less.
fixture="$(mktemp -d "${TMPDIR:-/tmp}/staging.XXXXXX")" || exit 1
trap 'rm -rf "$fixture"' EXIT
export TMPDIR="$fixture/tmp"
scratch="$TMPDIR/scratch repo"
outside="$fixture/elsewhere"
git init -q "$scratch" && git init -q "$outside" || exit 1
check_command 0 'gh issue create --title "git add -A"'
check_command 0 "git -C '$scratch' add -A"
check_command 0 "git -C '$scratch' add ."
check_command 0 "git -C '$scratch' add fixtures/"
check_command 2 "git -C '$scratch' commit -am test"
check_command 2 "git -C '$outside' add -A"
check_command 2 "git -C '$TMPDIR' add ."
session="$fixture/session/scratchpad"
git init -q "$session/repo" || exit 1
pad="$session" check_command 0 "git -C '$session/repo' add --all"
pad="$session" check_command 2 "git -C '$outside' add ."
git -C "$session/repo" remote add origin https://github.example.com/sample.git || exit 1
pad="$session" check_command 2 "git -C '$session/repo' add -A"
ln -s "$outside" "$TMPDIR/link" || exit 1
check_command 2 "git -C '$TMPDIR/link' add ."
check_command 2 "git -C '$scratch' add -u"
pushd "$scratch" >/dev/null || exit 1
check_command 0 'git add .'
check_command 2 "cd '$outside' && git add ."
check_command 2 "git --git-dir='$outside/.git' add ."
check_command 2 "git --git-dir '$outside/.git' add -A"
check_command 2 "git --work-tree='$outside' add -A"
popd >/dev/null || exit 1
git -C "$scratch" remote add origin https://github.example.com/sample.git || exit 1
check_command 2 "git -C '$scratch' add -A"
check_command 2 "git -C '$scratch' add ."

# Heredoc text that is only stored is data; text for a shell is still checked.
check_command 0 $'cat > notes.md <<\'EOF\'\ngit add -A\nEOF'
check_command 0 $'git commit -F - <<\'EOF\'\nfix: notes\n\ngit add -A\nEOF'
check_command 0 $'git commit -m "$(cat <<\'EOF\'\nfix: never chain "x; git add -A; y"\nEOF\n)"'
check_command 2 $'bash <<\'EOF\'\ngit add -A\nEOF'
check_command 2 $'cat <<EOF | bash\ngit add -A\nEOF'
check_command 2 $'cat <<EOF\n$(git add -A)\nEOF'
check_command 2 $'cat > notes.md <<\'EOF\'\ntext\nEOF\ngit add -A'

# Report
echo ""
echo "no-git-add-all.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do
    echo "  ✗ $detail"
  done
  exit 1
fi
exit 0
