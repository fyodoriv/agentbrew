#!/bin/bash
# Test fixture for checks/issue-work-machine-label.sh. Run: bash issue-work-machine-label.test.sh
# A stub gh and a scratch HOME: nothing reaches GitHub.
set -uo pipefail
SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/issue-work-machine-label.sh"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/work-label.XXXXXX")"
trap 'rm -rf "$ROOT"' EXIT
mkdir -p "$ROOT/bin" "$ROOT/corp/.config/chezmoi" "$ROOT/personal/.config/chezmoi"
printf 'data:\n    is_enterprise: true\n' >"$ROOT/corp/.config/chezmoi/chezmoi.yaml"
printf 'data:\n    is_enterprise: false\n' >"$ROOT/personal/.config/chezmoi/chezmoi.yaml"
cat >"$ROOT/bin/gh" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >>"$STUB_LOG"
case "$1 $2" in
  "api --hostname") [ "$3 $4" = "github.com user" ] && echo fyodoriv ;;
  # Seconds since creation: issues 100-199 are old.
  "issue view") case "$3" in */issues/1??) echo 99999 ;; *) echo 5 ;; esac ;;
  "issue edit") [ -e "$STUB_LABEL" ] || exit 1 ;;
  "label create") [ -z "${STUB_NO_CREATE:-}" ] || exit 1; : >"$STUB_LABEL" ;;
esac
STUB
chmod +x "$ROOT/bin/gh"
export STUB_LOG="$ROOT/calls" STUB_LABEL="$ROOT/label-exists"
unset BASH_ENV ENV XDG_CONFIG_HOME DOTFILES_DIR
FAIL=0
fail() { echo "FAIL $*"; FAIL=1; }
run() { # run <machine> <command> <stdout>
  : >"$STUB_LOG"
  jq -nc --arg c "$2" --arg o "$3" \
    '{hook_event_name:"PostToolUse",tool_name:"Bash",tool_input:{command:$c},tool_response:{stdout:$o,stderr:""}}' |
    HOME="$ROOT/$1" PATH="$ROOT/bin:$PATH" bash "$SCRIPT" >"$ROOT/out" 2>"$ROOT/err"
  RC=$?
}
url=https://github.com/fyodoriv/agentbrew/issues/7
edits() { grep -c "^issue edit $url --add-label from-work-machine$" "$STUB_LOG"; }

: >"$STUB_LABEL"
run corp 'gh issue create --repo fyodoriv/agentbrew --title t --body b' "$url"
{ [ "$RC" = 0 ] && [ "$(edits)" = 1 ]; } || fail "plain create on the work machine (rc=$RC)"
run corp 'gh issue create --title "t" --body "b" --label tasks.md --label priority/P2' "$url"
[ "$(edits)" = 1 ] || fail "the task skills' create"
run corp 'cd /x && GH_HOST=github.com gh -R fyodoriv/agentbrew issue new -t t -b b' "$url"
[ "$(edits)" = 1 ] || fail "create after cd, with -R"
run personal 'gh issue create --title t --body b' "$url"
[ ! -s "$STUB_LOG" ] || fail "personal machine calls no gh"
run corp 'gh issue create -R someone/tool --title t --body b' https://github.com/someone/tool/issues/3
if grep -q '^issue edit' "$STUB_LOG"; then fail "another owner's repo gets no label"; fi
run corp 'gh issue list --json url' "$url"
[ ! -s "$STUB_LOG" ] || fail "a list is not a create"

rm -f "$STUB_LABEL"
run corp 'gh issue create --title t --body b' "$url"
{ grep -q '^label create from-work-machine -R github.com/fyodoriv/agentbrew ' "$STUB_LOG" && [ "$(edits)" = 2 ] && [ "$RC" = 0 ]; } ||
  fail "a missing label is created, then added"
rm -f "$STUB_LABEL"
context() { jq -r '.hookSpecificOutput.additionalContext // empty' "$ROOT/out"; }
STUB_NO_CREATE=1 run corp 'gh issue create --title t --body b' "$url"
{ [ "$RC" = 0 ] && context | grep -q 'from-work-machine label not added; the issue is filed'; } ||
  fail "the agent sees that the label was not added"

: >"$STUB_LABEL"
base=https://github.com/fyodoriv/agentbrew/issues
labelled() { grep '^issue edit ' "$STUB_LOG" | sed -E 's#.*/issues/([0-9]+) .*#\1#' | sort -n | tr '\n' ' '; }
listed="$(for n in 101 102 103 104 105 106; do echo "$base/$n"; done)"
run corp 'gh issue list --json url -q ".[].url"; gh issue create -t x -b y' "$listed
$base/8"
[ "$(labelled)" = "8 " ] || fail "listed old issues get no label and the new one does: $(labelled)"
context | grep -q "more than 10 minutes ago: $base/101" || fail "a skipped old issue is named"

many="$(for n in 11 12 13 14 15 16 17; do echo "$base/$n"; done)"
run corp 'for t in a b c d e f g; do gh issue create -t "$t" -b y; done' "$many"
[ "$(labelled)" = "11 12 13 14 15 16 17 " ] || fail "every new issue of a loop is labelled: $(labelled)"

ISSUE_LABEL_BUDGET_SECONDS=0 run corp 'gh issue create -t x -b y' "$url"
context | grep -q "not checked (hook time limit).*$url" || fail "a URL past the time budget is named"

run corp 'url=$(gh issue create -t x -b y)' ''
context | grep -q 'printed no issue URL' || fail "a captured URL is not a silent drop"
run corp 'rg "gh issue create" docs' 'docs/a.md: text'
[ -z "$(context)" ] || fail "a search for the words stays quiet"

[ "$FAIL" = 0 ] && echo "issue-work-machine-label: all passed"
exit $FAIL
