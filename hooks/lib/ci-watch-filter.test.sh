#!/bin/bash
# Exercise the local filter in a child. The parent suite always runs in full.
set -eu
suite="$(dirname "$0")/ci-watch-fail-fast.test.sh"

reject() {
  local expected="$1" output
  shift
  if output="$(env "$@" bash "$suite" 2>&1)"; then
    echo "FAIL expected rejection: $expected" >&2
    exit 1
  fi
  grep -Fq "$expected" <<<"$output" || { echo "$output"; exit 1; }
}
reject 'CI_WATCH_CASE is forbidden in CI' CI=true CI_WATCH_CASE=green
reject 'CI_WATCH_CASE is forbidden in CI' CI=true CI_WATCH_CASE=
reject 'no case matches: typo' -u CI -u GITHUB_ACTIONS CI_WATCH_CASE=typo

output="$(env -u CI -u GITHUB_ACTIONS CI_WATCH_CASE=prbatchpage bash "$suite")"
[ "$output" = 'ci-watch-fail-fast: running prbatchpage
ci-watch-fail-fast: all passed' ] || { echo "$output"; exit 1; }

output="$(env -u CI -u GITHUB_ACTIONS CI_WATCH_CASE='origin-*' bash "$suite")"
[ "$output" = 'ci-watch-fail-fast: running origin-https
ci-watch-fail-fast: running origin-git@github.com
ci-watch-fail-fast: all passed' ] || { echo "$output"; exit 1; }
