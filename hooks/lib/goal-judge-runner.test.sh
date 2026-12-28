#!/bin/bash
# Exercise the real scheduler with a broken group and a healthy sibling.
set -eu
suite="$(dirname "$0")/../checks/goal-judges-before-stop.test.sh"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/judge-runner.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
unset ONLY
sed '
  /^group_selection() {/a\
  echo first-line; echo last-line >&2; return 17
  /^group_notify() {/a\
  expect sibling 1 1; return 0
' "$suite" >"$tmp/broken"
if bash "$tmp/broken" selection notify >"$tmp/log" 2>&1; then
  cat "$tmp/log"
  echo "accepted broken group" >&2
  exit 1
fi
cat "$tmp/log"
grep -Fxq first-line "$tmp/log"
grep -Fxq last-line "$tmp/log"
grep -Fq 'FAIL: [selection]' "$tmp/log"
grep -Fq '1 passed, 1 failed' "$tmp/log"

sed 's/^group_selection()/missing_selection()/' "$suite" >"$tmp/missing"
if bash "$tmp/missing" --list >"$tmp/log" 2>&1; then
  echo "accepted missing group" >&2
  exit 1
fi
grep -Fq group_selection "$tmp/log"
