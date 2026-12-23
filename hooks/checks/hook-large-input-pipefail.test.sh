#!/bin/bash
# Fixture: hooks must reach the right verdict when the checked content is
# larger than the OS pipe buffer (64 KB). Under `set -o pipefail`, an early
# `printf | grep -q` exit SIGPIPEs the writer (status 141) and the check
# looks like "no match"; `grep | head -1` can abort the script instead.
# Task: hooks-grep-pipefail-audit.

set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PASS=0
FAIL=0
FAIL_DETAILS=()

# run_case <label> <script> <file_path> <first_line> <repeat_violation 0|1> <expected_exit> [stderr_needle]
run_case() {
  local label="$1" script="$2" file_path="$3" first="$4" repeat="$5" expected="$6" needle="${7:-}"
  local body input out err rc
  body="$(mktemp)"
  if [ "$repeat" = "1" ]; then
    yes "$first" | head -c 300000 >"$body"
  else
    { printf '%s\n' "$first"; head -c 300000 /dev/zero | tr '\0' 'a'; } >"$body"
  fi
  # --rawfile, not --arg: Linux rejects one argument over 128 KB.
  input="$(jq -n --arg p "$file_path" --rawfile c "$body" \
    '{hook_event_name:"PostToolUse",tool_name:"Write",tool_input:{file_path:$p,content:$c}}')"
  rm -f "$body"
  err="$(mktemp)"
  out="$(printf '%s' "$input" | bash "$DIR/$script" 2>"$err")"
  rc=$?
  : "$out"
  if [ "$rc" != "$expected" ]; then
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$label: expected exit $expected, got $rc")
  elif [ -n "$needle" ] && ! grep -q "$needle" "$err"; then
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$label: stderr missing '$needle'")
  else
    PASS=$((PASS + 1))
  fi
  rm -f "$err"
}

for repeat in 0 1; do
  tag="first-line-only"
  [ "$repeat" = "1" ] && tag="every-line"
  run_case "code-no-timestamps ($tag)" code-no-timestamps.sh /repo/src/foo.ts '// 2026-05-27 dated' "$repeat" 2 "2026-05-27"
  run_case "selectors-pure ($tag)" selectors-pure.sh /repo/src/user.selector.ts 'export const s = () => Date.now();' "$repeat" 2 "Date.now"
  run_case "tests-adapt-to-production ($tag)" tests-adapt-to-production.sh /repo/src/foo.ts 'export const lookupForTest = () => 1;' "$repeat" 2 "lookupForTest"
  run_case "pending-internal-work ($tag)" pending-internal-work-needs-ticket.sh /repo/src/foo.ts '// TODO fix later' "$repeat" 0 "without a ticket"
  run_case "comment-adjacency ($tag)" comment-adjacency.sh /repo/src/foo.ts $'// documents foo\n\nexport const s = 1;' "$repeat" 0 "Comment Adjacency"
  run_case "comment-brevity-in-tests ($tag)" comment-brevity-in-tests.sh /repo/src/foo.test.ts $'// a\n// b\n// c\n// d\nit("works", () => {});' "$repeat" 0 "Comment Brevity"
done

# Keep Git state and CODEOWNERS local to the fixture.
repo="$(mktemp -d)"
trap 'rm -rf "$repo"' EXIT
mkdir -p "$repo/bin"
cat >"$repo/bin/git" <<'FAKE'
#!/bin/bash
case "$*" in
  'rev-parse --show-toplevel') pwd ;;
  'diff --name-only HEAD') cat changed ;;
  *) exit 64 ;;
esac
FAKE
chmod +x "$repo/bin/git"
awk 'BEGIN {
  print "one.txt"; print "two.txt"
  for (i = 1; i <= 25000; i++) printf "src/file-%04d-%080d.txt\n", i, i
}' >"$repo/changed"
printf 'one.txt @example/team-one\ntwo.txt @example/team-two\n* @example/team-two\n' >"$repo/CODEOWNERS"
input='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"gh pr create --title \"fixture\""}}'
check_cross_team() {
  local label="$1" fixture_repo="$2" rc=0
  shift 2
  (cd "$fixture_repo" && env -u BASH_ENV -u ENV "$@" \
    bash "$DIR/cross-team-code-batch.sh" <<<"$input" >"$repo/out" 2>"$repo/err") || rc=$?
  if [ "$rc" -ne 0 ]; then
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("cross-team $label: expected exit 0, got $rc")
  elif ! grep -Fq 'PR diff touches 2 teams' "$repo/err" || grep -Fq 'other-team' "$repo/err"; then
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("cross-team $label: expected a warning about the two fixture teams")
  else
    PASS=$((PASS + 1))
  fi
}
for attempt in 1 2 3; do check_cross_team "staged ($attempt)" "$repo" PATH="$repo/bin:$PATH"; done

# Build a real clean checkout whose upstream has enough deleted paths to fill
# Git's output pipe. Trees avoid writing thousands of files to the worktree.
fallback_repo="$repo/fallback"
mkdir -p "$fallback_repo" || exit 1
fallback_git() {
  env GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$fallback_repo" \
    -c user.name=Fixture -c user.email=fixture@example.com -c commit.gpgsign=false "$@"
}
fallback_git init -q -b main || exit 1
blob="$(fallback_git hash-object -w --stdin </dev/null)" || exit 1
large_tree="$(awk -v blob="$blob" '{ sub("^src/", "zz_"); printf "100644 blob %s\t%s\n", blob, $0 }' "$repo/changed" | fallback_git mktree)" || exit 1
empty_tree="$(fallback_git mktree </dev/null)" || exit 1
base="$(fallback_git commit-tree "$large_tree" -m "fixture upstream")" || exit 1
head="$(fallback_git commit-tree "$empty_tree" -p "$base" -m "fixture removes paths")" || exit 1
fallback_git update-ref refs/remotes/origin/main "$base" || exit 1
fallback_git update-ref HEAD "$head" || exit 1
cp "$repo/CODEOWNERS" "$fallback_repo/CODEOWNERS" || exit 1
fallback_git diff --quiet HEAD || exit 1
fallback_git diff --name-only origin/main...HEAD >"$repo/fallback-diff" || exit 1
[ "$(wc -c <"$repo/fallback-diff")" -gt 1048576 ] || exit 1

# The hook's fallback can still warn after a broken pipe. Check that Git finished
# the fallback diff successfully as well as checking the warning.
trace="$repo/git-trace.jsonl"
for attempt in 1 2 3; do
  : >"$trace"
  check_cross_team "fallback ($attempt)" "$fallback_repo" \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TRACE2_EVENT="$trace"
  if ! jq -es '
    any(group_by(.sid)[];
      any(.[]; .event == "start" and .argv[1:] == ["diff", "--name-only", "origin/main...HEAD"])
      and any(.[]; .event == "exit" and .code == 0))
  ' "$trace" >/dev/null; then
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("cross-team fallback ($attempt): Git did not finish the fallback diff")
  fi
done

# A large match set must still use the first ownership line for each file.
printf 'one.txt\ntwo.txt\n' >"$repo/changed"
printf 'one.txt @example/team-one\ntwo.txt @example/team-two\n' >"$repo/CODEOWNERS"
awk 'BEGIN { for (i = 1; i <= 25000; i++) printf "* @example/other-team-%04d #%080d\n", i, i }' >>"$repo/CODEOWNERS"
for attempt in 1 2 3; do check_cross_team "CODEOWNERS ($attempt)" "$repo" PATH="$repo/bin:$PATH"; done

echo ""
echo "hook-large-input-pipefail: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do
    echo "  ✗ $detail"
  done
  exit 1
fi
exit 0
