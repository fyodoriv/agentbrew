#!/bin/bash
# Fixture for hooks/lib/plain-language-prefilter.pl.
set -euo pipefail

__TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREFILTER="$__TEST_DIR/plain-language-prefilter.pl"

PASS=0
FAIL=0
expect_clean() {
  local name="$1" text="$2" out rc
  set +e
  out="$(printf '%s' "$text" | /usr/bin/perl "$PREFILTER" 2>&1)"
  rc=$?
  set -e
  if [ "$rc" -eq 1 ] && [ -z "$out" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    echo "FAIL: $name (expected clean exit 1, got rc=$rc out='$out')" >&2
  fi
}

expect_trigger() {
  local name="$1" text="$2" prefix="$3" out rc
  set +e
  out="$(printf '%s' "$text" | /usr/bin/perl "$PREFILTER" 2>&1)"
  rc=$?
  set -e
  case "$rc:$out" in
    0:"$prefix"*) PASS=$((PASS + 1)) ;;
    *)
      FAIL=$((FAIL + 1))
      echo "FAIL: $name (expected rc=0 '$prefix*', got rc=$rc out='$out')" >&2
      ;;
  esac
}

LONG_SENTENCE="The deployment pipeline finished running all of the integration tests across every supported agent configuration on the staging cluster before it finally reported the results to the team."

expect_clean "empty text" ""
expect_clean "short direct reply" "Fixed the bug in src/sync/hooks-sync.ts. All tests pass."
expect_clean "25-word sentence" "I updated the hook manifest and added fixtures for the local judge runner so every check runs on a stock Mac."
expect_clean "long command in backticks counts as one word" "Run \`npm run verify -- --some-flag --another-flag --third-flag --fourth-flag --fifth-flag --sixth-flag\` to check."
expect_clean "long fenced code block is ignored" "Here is the script:
\`\`\`bash
$LONG_SENTENCE $LONG_SENTENCE $LONG_SENTENCE
\`\`\`
It passed."
expect_clean "heading and table are ignored" "## Summary
| Column one | Column two |
| --- | --- |
| $LONG_SENTENCE | ok |

Done."
expect_clean "four-sentence paragraph" "One short sentence here. Two short sentence here. Three short sentence here. Four short sentence here."

expect_trigger "26+ word sentence" "$LONG_SENTENCE" "long-sentence:"
expect_trigger "five-sentence paragraph" "One short sentence here. Two short sentence here. Three short sentence here. Four short sentence here. Five short sentence here." "long-paragraph:5"

if [ "$FAIL" -gt 0 ]; then
  echo "plain-language-prefilter.test.sh: $FAIL failed, $PASS passed" >&2
  exit 1
fi
echo "plain-language-prefilter.test.sh: $PASS passed"
