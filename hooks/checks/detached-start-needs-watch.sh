#!/bin/bash
# agentbrew/hooks/checks/detached-start-needs-watch.sh
#
# **Hook**: detached-start-needs-watch
# **Event**: PreToolUse on Bash
# **Verdict**: block
# **Source rule**: templates/AGENTS.md "Fast, safe iterations" — every long or background start has a working watch
#
# A process started with `nohup`, `setsid`, `disown` or a trailing `&` inside a foreground call
# leaves no watch: nothing tells the agent when it ends, or that it never started. On 2026-11-22
# one agent reported 9 background gift refills as running; a single-run lock had refused 8.
#
# Allowed: `run_in_background: true` (the harness reports the exit), a command that checks the
# child in the same call (`kill -0 $!`, `wait`, `pgrep`), and every command with no detach.
# lib/detached-start.py reads the shell syntax: an `&` in a quoted string, a regular
# expression, a URL, a redirect or a heredoc for a file or a non-shell program is text.
# `bash -c`, `eval`, `ssh`, substitutions and a heredoc fed to a shell are code. When it
# cannot tell, or cannot parse the command, the hook blocks.
# Known limits (it catches mistakes, not evasion): a name built from variables ($x"up"), a
# watch behind || or && or inside an unused function, and a start inside a program's own
# language (an interpreter's heredoc script).
# Bypass: HOOK_BYPASS_DETACHED_START_NEEDS_WATCH=1.
# Test: bash detached-start-needs-watch.test.sh

set -euo pipefail
__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="detached-start-needs-watch"
if [ "${HOOK_BYPASS_DETACHED_START_NEEDS_WATCH:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_DETACHED_START_NEEDS_WATCH=1"
fi

INPUT="$(read_hook_stdin)"
[ "$(json_get "$INPUT" '.tool_name')" = "Bash" ] || verdict_bypass "$HOOK_ID" "not Bash"
[ "$(json_get "$INPUT" '.tool_input.run_in_background')" = "true" ] && verdict_allow "$HOOK_ID" "harness tracks it"
CMD="$(json_get "$INPUT" '.tool_input.command')"

# Most calls hold no start at all: skip Python then. The native front
# (rust/agentbrew-hook/src/fronts.rs) makes the same test. `tr` removes the
# quotes: bash 3.2 needs far longer than the timeout for ${CMD//...} on 20 KB.
case "$CMD" in
  *'&'* | *'<<'*) ;;
  *)
    case "$(LC_ALL=C tr -d "'\"\\\\" <<<"$CMD")" in
      *nohup* | *setsid* | *disown* | *coproc*) ;;
      *) verdict_allow "$HOOK_ID" "no detach" ;;
    esac
    ;;
esac

RESULT="$(hook_python -S "$__HOOK_LIB_DIR/detached-start.py" <<<"$CMD" 2>/dev/null)" || RESULT=unreadable
case "$RESULT" in
  none) verdict_allow "$HOOK_ID" "no detach" ;;
  watched) verdict_allow "$HOOK_ID" "checks the child in the same call" ;;
  misplaced) WHY='the watch is too early or in another shell. For a short background job, put the wait after the launch in the same shell, immediately after &: wait "$!"' ;;
  detached) WHY="this starts a detached process with no watch, so a refused or dead start looks like success" ;;
  *) WHY="cannot tell whether a quoted \`&\` or \`nohup\` here runs as code. If it is only text, write it to a file with the Write tool and pass the file. If it is a start" ;;
esac
verdict_block "$HOOK_ID" "Nothing in this call ran: $WHY.
Run any setup separately first. For one job, remove nohup, setsid, disown, coproc and the final & from the shell command. Set run_in_background on the Bash tool itself.
Example Bash input: {\"command\":\"job >job.log 2>&1\",\"run_in_background\":true}
Replace job and job.log with your command and log file. For parallel jobs in one call, use \`a & b & wait\`. For a server this call uses, use \`cmd >log 2>&1 & pid=\$!; sleep 3; kill -0 \$pid && tail -5 log\`. Confirm a PID, lock or log line before reporting that the process started."
