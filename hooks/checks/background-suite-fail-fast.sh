#!/bin/bash
# agentbrew/hooks/checks/background-suite-fail-fast.sh
#
# **Hook**: background-suite-fail-fast
# **Event**: PreToolUse on Bash
# **Verdict**: block; raise the tool timeout for a background CI watcher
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
# `gh run watch` also reads GitHub every 3 seconds, which uses up the hourly limit that all agents
# share (#2830). So the hook also runs in Codex. Codex has no run_in_background, so only the CI-wait
# part applies there.
#
# Allowed: `pytest --maxfail=N`, `pytest -x`, `--bail`, `--fail-fast`, `--max-failures`, `bats --abort`
# (only in the same bats command, as other tools use --abort for other things), or an env var whose
# name has FAIL_FAST or STORM (a repo's own early stop), nextest's default, and every foreground run.
# Allowed CI reads: one-shot `gh pr checks`, `gh run view`, and the watcher itself.
# A background watcher whose limit (`timeout N` wrapper, --timeout, or else the watcher's default)
# is longer than the tool's background limit (tool_input.timeout, default 1800 s) would be stopped
# first. The hook raises tool_input.timeout to fit (`updatedInput`, no permission decision), and
# blocks a limit over the longest tool timeout (7200 s) and a limit from a variable or a command,
# which it cannot read.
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
# shellcheck source=../lib/test-suite.sh
source "$__HOOK_LIB_DIR/test-suite.sh"
# Include code passed to a launcher (for example, bash -c 'npm t').
if [[ "$CODE" == *-c* || "$CODE" == *eval* || "$CODE" == *'$('* || "$CODE" == *'`'* ]]; then
  nested="$(printf '%s\n' "$CMD" | _strip_text --nested | perl "$__HOOK_LIB_DIR/shell-code-only.pl" --suite)"
  CODE+=$'\n'"$nested"
fi

# The wait is `gh` in command position: `echo gh run watch` and `rg` only name it.
gh_flag_gap="([[:space:]]+$GH_GLOBAL_FLAGS_RE)*[[:space:]]+"
# Words that may come before the command: keywords, assignments, wrappers and their arguments.
before='[A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*|if|while|until|then|do|else|elif|!|\{|time|nohup|exec|sudo|caffeinate|eval|command|env|heavy-run|nice|timeout|xargs|(-u|-C)[[:space:]]+[^[:space:]]+|-[^[:space:]]+|[0-9.]+[smhd]?|""|'"''"'|\$[^[:space:]]*'
gh_cmd="^[[:space:]]*(($before)[[:space:]]+)*([^[:space:]]*/)?gh"
watch_enabled='(--watch)(=(1|t|T|true|True|TRUE))?'
waits="${gh_cmd}${gh_flag_gap}(run${gh_flag_gap}watch|pr${gh_flag_gap}checks([[:space:]]+[^[:space:]]+)*[[:space:]]+${watch_enabled})([[:space:]]|\$)"
found="$(tr ';&|()`' '\n' <<<"$CODE" | grep -E -- "$waits")" || found=""
if [ -n "$found" ] && grep -qvE '[[:space:]](--help|-h)([[:space:]]|$)' <<<"$found"; then
  verdict_block "$HOOK_ID" "this CI wait reads GitHub every few seconds and returns only when the whole run ends. Run: bash $WATCHER <run-id|pr-number> --repo OWNER/REPO (Claude Code: run_in_background: true, timeout 2700000 ms). It exits on the first failed job with its log and never cancels the run. After the fix, the same command with --rest in the background, with a background timeout at least as long as --timeout (default 2700 s), lists the other failures."
fi

[ "$(json_get "$INPUT" '.tool_input.run_in_background')" = "true" ] || verdict_allow "$HOOK_ID" "foreground"

readonly MAX_BACKGROUND_MS=7200000
RAISE_MS=""

# Apply each watcher's own limits before comparing the combined wait with the tool timeout.
if [[ "$CMD" == *ci-watch-fail-fast.sh* ]]; then
  watcher_default="$(awk -F= '/^TIMEOUT=[0-9]+$/ { print $2; exit }' "$WATCHER" 2>/dev/null)" || watcher_default=""
  [ -n "$watcher_default" ] || watcher_default=2700
  inner="$(perl "$__HOOK_LIB_DIR/shell-code-only.pl" --watcher-limit "$watcher_default" "${WATCHER##*/}" <<<"$CMD")" || inner=0
  limit_ms="$(json_get "$INPUT" '.tool_input.timeout')"
  case "$limit_ms" in '' | *[!0-9]*) limit_ms="${HOOK_BACKGROUND_LIMIT_MS:-1800000}" ;; esac
  if [ $((inner * 1000)) -gt "$limit_ms" ]; then
    # A limit from a variable or a command is unknown, so no timeout is known to fit it.
    RE_VARIABLE_LIMIT='timeout([[:blank:]]+((-s|--signal)[[:blank:]]+[^[:blank:]]+|-[^[:blank:]]+([[:blank:]]+[0-9]+[smhd]?)?))*([=]|[[:blank:]]+)["]?[0-9]*["]?[$`]'
    if [[ "$CMD" =~ $RE_VARIABLE_LIMIT ]] || [ $((inner * 1000)) -gt "$MAX_BACKGROUND_MS" ] || __verdict_report_only "$HOOK_ID"; then
      verdict_block "$HOOK_ID" "this background watcher may run $inner s, but the tool stops a background command after $((limit_ms / 1000)) s, so the wait ends before CI does. Run it again with the Bash tool timeout set to at least $((inner * 1000)) ms (the longest is $MAX_BACKGROUND_MS ms), with the watcher's --timeout as a plain number, or lower it."
    fi
    RAISE_MS=$((inner * 1000))
  fi
fi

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
  if grep -qE -- '(^|[[:space:]])-failfast(=true)?([[:space:]]|$)|--maxfail|--exitfirst|--bail|--fail-fast|--max-failures|[A-Z_]*(FAIL_FAST|STORM)[A-Z_]*=' <<<"$1"; then
    return 1
  fi
  # The resolved command has masked quotes and normalized whitespace.
  # Bats uses -x for tracing. Only pytest stops on that option.
  local options="${2%% -- *}"
  case "$options " in
    "pytest "*) [[ " $options " == *" -x "* ]] && return 1 ;;
    "bats "*) [[ " $options " == *" --abort "* ]] && return 1 ;;
  esac
  return 0
}

if ! _has_test_run "$CODE" _needs_limit; then
  if [ -n "$RAISE_MS" ] && RAISED="$(hook_jq -c --argjson ms "$RAISE_MS" '{hookSpecificOutput: {hookEventName: "PreToolUse",
      updatedInput: (.tool_input + {timeout: $ms}),
      additionalContext: "[hook background-suite-fail-fast] Raised this background timeout to \($ms) ms, so the tool does not stop the watcher before it ends."}}' <<<"$INPUT")"; then
    verdict_mutate "$HOOK_ID" "background timeout raised for the watcher" "$RAISED"
  fi
  [ -z "$RAISE_MS" ] || verdict_block "$HOOK_ID" "set the Bash tool timeout to at least $RAISE_MS ms for this watcher."
  verdict_allow "$HOOK_ID" "no suite without a fail-fast limit"
fi
verdict_block "$HOOK_ID" "a background test suite needs a fail-fast limit, or a broken setup fails every test for hours unseen — add --maxfail=50 (pytest), --bail=50 (vitest/jest), --abort (bats), -failfast (Go), --max-failures=1 (Playwright) or the repo's early-stop env var. If the suite has no limit, use hosted CI or run it in the foreground where permitted. On the first failure: fix it, then rerun the suite once with a higher limit to list the rest, and fold them into the same fix."
