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
  'diff --name-only HEAD') [ "$FIXTURE_DIFF" != fallback ] || exit 0; cat changed ;;
  'diff --name-only origin/main...HEAD') cat changed ;;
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
for diff in staged fallback; do
  for attempt in 1 2 3; do
    rc=0
    (cd "$repo" && env -u BASH_ENV -u ENV FIXTURE_DIFF="$diff" PATH="$repo/bin:$PATH" \
      bash "$DIR/cross-team-code-batch.sh" <<<"$input" >"$repo/out" 2>"$repo/err") || rc=$?
    if [ "$rc" -ne 0 ]; then
      FAIL=$((FAIL + 1))
      FAIL_DETAILS+=("cross-team $diff ($attempt): expected exit 0, got $rc")
    elif ! grep -Fq 'PR diff touches 2 teams' "$repo/err"; then
      FAIL=$((FAIL + 1))
      FAIL_DETAILS+=("cross-team $diff ($attempt): expected a two-team warning")
    else
      PASS=$((PASS + 1))
    fi
  done
done

# A large match set must still use the first ownership line for each file.
printf 'one.txt\ntwo.txt\n' >"$repo/changed"
printf 'one.txt @example/team-one\ntwo.txt @example/team-two\n' >"$repo/CODEOWNERS"
awk 'BEGIN { for (i = 1; i <= 25000; i++) printf "* @example/other-team-%04d #%080d\n", i, i }' >>"$repo/CODEOWNERS"
for attempt in 1 2 3; do
  rc=0
  (cd "$repo" && env -u BASH_ENV -u ENV FIXTURE_DIFF=staged PATH="$repo/bin:$PATH" \
    bash "$DIR/cross-team-code-batch.sh" <<<"$input" >"$repo/out" 2>"$repo/err") || rc=$?
  if [ "$rc" -ne 0 ]; then
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("cross-team CODEOWNERS ($attempt): expected exit 0, got $rc")
  elif ! grep -Fq 'PR diff touches 2 teams' "$repo/err" || grep -Fq 'other-team' "$repo/err"; then
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("cross-team CODEOWNERS ($attempt): expected the first two explicit ownership matches")
  else
    PASS=$((PASS + 1))
  fi
done

echo ""
echo "hook-large-input-pipefail: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do
    echo "  ✗ $detail"
  done
  exit 1
fi
exit 0
