#!/bin/bash
# agentbrew/hooks/checks/background-suite-fail-fast.sh
#
# **Hook**: background-suite-fail-fast
# **Event**: PreToolUse on Bash
# **Verdict**: block
# **Source rule**: templates/AGENTS.md "Fast, safe iterations" — stuck or unwatched runs get a lasting fix
#
# A background test run reports only when it ends. A broken setup (a stale build, stale goldens)
# then fails every test for hours before anyone looks: one full suite ran 1h52m with 4847 failures
# from one cause. This hook blocks a backgrounded test suite that has no fail-fast limit.
#
# CI waits have the same flaw. `gh run watch` and `gh pr checks --watch` return only when the whole
# run ends, so the agent sees a failed job minutes late (17 failed agentbrew CI runs: median 84 s,
# p90 582 s; scripts/ci-first-failure-lag.sh). This hook blocks those waits, foreground or
# background, and names lib/ci-watch-fail-fast.sh: it exits on the first failed job with its log
# lines, keeps the run going, and its --rest mode lists every other failure for one combined fix.
#
# Allowed: `pytest --maxfail=N`, `pytest -x`, `--bail`, `--fail-fast`, `--max-failures`, `bats --abort`
# (only in the same bats command, as other tools use --abort for other things), or an env var whose
# name has FAIL_FAST or STORM (a repo's own early stop), nextest's default, and every foreground run.
# Allowed CI reads: one-shot `gh pr checks`, `gh run view`, and the watcher itself.
# Blocked: a background watcher whose limit (`timeout N` wrapper, --timeout, or else the watcher's
# default) is longer than the tool's background limit (tool_input.timeout, default 1800 s), as the
# tool stops it first.
# Bypass: HOOK_BYPASS_BACKGROUND_SUITE_FAIL_FAST=1.
# Test: bash background-suite-fail-fast.test.sh

set -euo pipefail
__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"
# shellcheck source=../lib/gh-pr-body-from-command.sh
source "$__HOOK_LIB_DIR/gh-pr-body-from-command.sh"

readonly HOOK_ID="background-suite-fail-fast"
if [ "${HOOK_BYPASS_BACKGROUND_SUITE_FAIL_FAST:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_BACKGROUND_SUITE_FAIL_FAST=1"
fi

INPUT="$(read_hook_stdin)"
[ "$(json_get "$INPUT" '.tool_name')" = "Bash" ] || verdict_bypass "$HOOK_ID" "not Bash"
CMD="$(json_get "$INPUT" '.tool_input.command')"

# A full-run CI wait, foreground or background, hides the first failed job until the last job ends.
WATCHER="$__HOOK_LIB_DIR/ci-watch-fail-fast.sh"
# Match shell code only, so a commit message or heredoc that names gh run watch is not a wait.
CODE="$(printf '%s' "$CMD" | perl "$__HOOK_LIB_DIR/shell-code-only.pl" --suite 2>/dev/null)" || CODE="$CMD"
gh_flag_gap="([[:space:]]+$GH_GLOBAL_FLAGS_RE)*[[:space:]]+"
pr_checks="pr${gh_flag_gap}checks([[:space:]]+[^;&|]*)?"
watch_enabled='(--watch)(=(1|t|T|true|True|TRUE))?'
if ! grep -qE 'ci-watch-fail-fast' <<<"$CODE" &&
  grep -qE "(^|[^[:alnum:]_-])gh([[:space:]]+run[[:space:]]+watch|${gh_flag_gap}${pr_checks}[[:space:]]${watch_enabled})([^[:alnum:]_=-]|$)" <<<"$CODE"; then
  verdict_block "$HOOK_ID" "this CI wait returns only when the whole run ends, so a failed job stays unseen for minutes. Use the fail-fast watcher (run_in_background: true, Bash tool timeout 2700000 ms for its default 2700 s limit): bash $WATCHER <run-id|pr-number> --repo OWNER/REPO. It exits on the first failed job with its log lines and never cancels the run. Fix that failure, then run the same command with --rest in the background, with a background timeout at least as long as the watcher's own limit (--timeout, default 2700 s): it waits for the other jobs and lists every failure, so one push fixes them all. It exits 0 only when every check passed."
fi

[ "$(json_get "$INPUT" '.tool_input.run_in_background')" = "true" ] || verdict_allow "$HOOK_ID" "foreground"

# A background watcher that may run longer than the tool lets a background command run is stopped
# before CI ends. Its limit is the `timeout N` wrapper or --timeout, else the watcher's own default
# (agentbrew#1791: the plain form ran past the tool's 1800 s default). A newline starts a command
# too, and `env`, VAR=value words, and `(` may come before it (agentbrew#1803).
RE_RUN='(^|&&|\|\||;|\()[[:space:]]*(env[[:space:]]+)?([[:alpha:]_][[:alnum:]_]*=[^[:space:]]*[[:space:]]+)*(timeout[[:space:]]+[0-9]+[smh]?[[:space:]]+)?(bash[[:space:]]+)?[^[:space:]]*ci-watch-fail-fast\.sh([[:space:];&|)]|$)'
RE_WRAP='(^|[^[:alnum:]_-])timeout[[:space:]]+([0-9]+)([smh]?)[[:space:]][^;&|]*ci-watch-fail-fast'
RE_FLAG='ci-watch-fail-fast[^;&|]*[[:space:]]--timeout[=[:space:]]+([0-9]+)'
watcher_code="${CODE//$'\n'/;}"
wrap=""; flag=""
if [[ "$watcher_code" =~ $RE_WRAP ]]; then
  wrap="${BASH_REMATCH[2]}"
  case "${BASH_REMATCH[3]}" in m) wrap=$((wrap * 60)) ;; h) wrap=$((wrap * 3600)) ;; esac
fi
if [[ "$watcher_code" =~ $RE_FLAG ]]; then flag="${BASH_REMATCH[1]}"; fi
if [ -n "$wrap$flag" ] || [[ "$watcher_code" =~ $RE_RUN ]]; then
  inner="$flag"
  [ -n "$inner" ] || inner="$(sed -n 's/^TIMEOUT=\([0-9][0-9]*\)$/\1/p' "$WATCHER" 2>/dev/null | head -n 1)"
  [ -n "$inner" ] || inner=2700
  if [ -n "$wrap" ] && [ "$wrap" -lt "$inner" ]; then inner="$wrap"; fi
  limit_ms="$(json_get "$INPUT" '.tool_input.timeout')"
  case "$limit_ms" in '' | *[!0-9]*) limit_ms="${HOOK_BACKGROUND_LIMIT_MS:-1800000}" ;; esac
  if [ $((inner * 1000)) -gt "$limit_ms" ]; then
    verdict_block "$HOOK_ID" "this background watcher may run $inner s, but the tool stops a background command after $((limit_ms / 1000)) s, so the wait ends before CI does. Run it again with the Bash tool timeout set to at least $((inner * 1000)) ms, or lower the watcher's --timeout."
  fi
fi

# shellcheck source=../lib/test-suite.sh
source "$__HOOK_LIB_DIR/test-suite.sh"
# A limit on a different command does not stop this suite.
_needs_limit() {
  # Nextest stops on the first failure unless a profile or option disables it.
  RE_NEXTEST='(^|[[:space:]/(])cargo[[:blank:]]+nextest([[:space:])]|$)'
  RE_OPT_OUT='[[:space:]](--no-fail-fast|--nff|--max-fail[=[:space:]]+all)([[:space:])]|$)'
  RE_PROFILE='(^|[[:space:](])(--profile[=[:space:]]|-P|NEXTEST_PROFILE=)'
  RE_LIMIT='[[:space:]](--fail-fast|--max-fail[=[:space:]]+[1-9][0-9]*(:wait|:immediate)?)([[:space:])]|$)'
  if [[ "$1" =~ $RE_NEXTEST ]]; then
    if [[ "$1" =~ $RE_OPT_OUT || ( "$1" =~ $RE_PROFILE && ! "$1" =~ $RE_LIMIT ) ]]; then
      verdict_block "$HOOK_ID" "cargo nextest stops on failure by default. Remove --no-fail-fast, --nff or --max-fail=all. With a profile, add --fail-fast or --max-fail=5. To run all tests, use the foreground."
    fi
    return 1
  fi
  if grep -qE -- '(^|[[:space:]])-failfast(=true)?([[:space:]]|$)|--maxfail|(^|[[:space:]])-x([[:space:]]|$)|--exitfirst|--bail|--fail-fast|--max-failures|[A-Z_]*(FAIL_FAST|STORM)[A-Z_]*=' <<<"$1"; then
    return 1
  fi
  if grep -qE -- '(^|[^[:alnum:]_-])bats([[:space:]]+[^;&|]*)?[[:space:]]--abort([[:space:]]|$)' <<<"$1"; then
    return 1
  fi
  return 0
}

# Include code passed to a launcher (for example, bash -c 'npm t').
if [[ "$CODE" == *-c* || "$CODE" == *eval* || "$CODE" == *'$('* || "$CODE" == *'`'* ]]; then
  nested="$(printf '%s\n' "$CMD" | _strip_text --nested | perl "$__HOOK_LIB_DIR/shell-code-only.pl" --suite)"
  CODE+=$'\n'"$nested"
fi
if ! _has_test_run "$CODE" _needs_limit; then
  verdict_allow "$HOOK_ID" "no suite without a fail-fast limit"
fi
verdict_block "$HOOK_ID" "a background test suite needs a fail-fast limit, or a broken setup fails every test for hours unseen — add --maxfail=50 (pytest), --bail=50 (vitest/jest), --abort (bats), -failfast (Go), --max-failures=1 (Playwright) or the repo's early-stop env var. If the suite has no limit, use hosted CI or run it in the foreground where permitted. On the first failure: fix it, then rerun the suite once with a higher limit to list the rest, and fold them into the same fix."
