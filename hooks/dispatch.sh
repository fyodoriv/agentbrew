#!/bin/bash
# agentbrew/hooks/dispatch.sh
#
# **Hook dispatcher**: runs every enabled check of one hook event and matcher in
# one process. `agentbrew sync` writes one command per event and matcher:
#
#   bash ~/.claude/codeassist/hooks-scripts/dispatch.sh [--front <agentbrew-hook>] <id>...
#
# Why: a Bash tool call used to start one hook process per check. Each one started
# bash, loaded the shared libs (about 55 ms of CPU) and read stdin again. The
# dispatcher reads stdin once, loads the libs once and runs each check in a subshell
# (a fork, not a new bash), so the checks keep their own `exit`, `set` and variables.
#
# Contract (docs/hook-protocol.md "Hook dispatcher"):
#   - Checks run in the order of the arguments (the manifest order).
#   - The first check that exits 2 ends the run: its stderr and exit 2 are the
#     result, and later checks do not run. The texts of earlier JSON answers follow
#     on stderr, because the agent reads no JSON on exit 2.
#   - Any other exit code is a non-blocking error, as before: its stderr is passed
#     on and the run goes on. With no JSON to print, the first such code is the exit
#     code; with JSON to print, the exit code is 0 (the agent reads JSON only then).
#   - Checks that print JSON are merged by lib/dispatch-merge.jq. One printed object
#     passes through unchanged.
#   - A check that prints `updatedInput` changes the tool input for the checks after it.
#   - `--front <binary>`: ask the native binary first (`AGENTBREW_HOOK_NATIVE=only`),
#     so a check it can answer starts no script at all. Exit 75 means "run the script".
#   - If the libs cannot load here, each check runs as `bash <check>`, the old way.
#   - HOOK_BYPASS_* switches work as before: each check reads its own.
#
# Output and exit code are the checks'. The dispatcher has no verdict of its own.

set -uo pipefail

__DISPATCH_SELF="${BASH_SOURCE[0]}"
__DISPATCH_DIR="${__DISPATCH_SELF%/*}"
[[ "$__DISPATCH_SELF" == */* ]] || __DISPATCH_DIR=.
__DISPATCH_DIR="$(CDPATH='' cd -- "${__DISPATCH_DIR:-/}" && pwd)"

__DISPATCH_FRONT=""
if [ "${1:-}" = "--front" ]; then
  __DISPATCH_FRONT="${2:-}"
  shift
  [ "$#" -eq 0 ] || shift
fi

IFS= read -r -d '' __DISPATCH_INPUT || true
# A check reads its input with $(...), which drops trailing newlines. The same
# text lets json_get answer from the cache (lib/dispatch-shims.sh).
while [[ "$__DISPATCH_INPUT" == *$'\n' ]]; do __DISPATCH_INPUT="${__DISPATCH_INPUT%$'\n'}"; done

# Scripts sit beside this file once deployed, and under checks/ in the repo.
__dispatch_script() {
  if [ -f "$__DISPATCH_DIR/$1.sh" ]; then
    printf '%s' "$__DISPATCH_DIR/$1.sh"
  elif [ -f "$__DISPATCH_DIR/checks/$1.sh" ]; then
    printf '%s' "$__DISPATCH_DIR/checks/$1.sh"
  else
    return 1
  fi
}

# Load the shared libs and the shims, once, before the first check that runs as a
# script. A run in which every check is answered by --front never pays for this.
__DISPATCH_READY=0
__DISPATCH_IN_PROCESS=0
__DISPATCH_SESSION="${HOOK_SESSION_ID:-}"
__DISPATCH_PATH_ORIG="$PATH"
__DISPATCH_LIB_PATH=""
__dispatch_init() {
  __DISPATCH_READY=1
  [ -f "$__DISPATCH_DIR/lib/stdin-json.sh" ] && [ -f "$__DISPATCH_DIR/lib/verdict.sh" ] || return 0
  # shellcheck source=lib/stdin-json.sh
  source "$__DISPATCH_DIR/lib/stdin-json.sh" && source "$__DISPATCH_DIR/lib/verdict.sh" || return 0
  __DISPATCH_IN_PROCESS=1
  # A check starts with the options of a fresh `bash <check>`; the libs set -euo pipefail.
  set +e +u +o pipefail
  # Shims (lib/dispatch-shims.sh) make a check cheap in a subshell. One jq call fills
  # the json_get cache and gives every logged row its session id.
  if [ -f "$__DISPATCH_DIR/lib/dispatch-shims.sh" ]; then
    # shellcheck source=lib/dispatch-shims.sh
    source "$__DISPATCH_DIR/lib/dispatch-shims.sh" || return 0
    __dispatch_prime "$__DISPATCH_INPUT"
    [ -n "$__DISPATCH_SESSION" ] || __DISPATCH_SESSION="${__HOOK_JSON_CACHE_SESSION:-}"
  fi
  __DISPATCH_LIB_PATH="$PATH"
}

# The event goes to each check from one file, not one here-string (a temp file each).
# TMPDIR may name a folder that does not exist or cannot be written (a hook test sets
# one on purpose), so the first writable folder of TMPDIR and /tmp is used.
__DISPATCH_OUTS=""
__DISPATCH_PRINTED=0
__DISPATCH_FAIL_RC=0
__DISPATCH_ERR=""
__DISPATCH_IN=""
# /bin/rm, not rm: a check's own PATH (a test puts a fake rm first) must not see this.
trap '/bin/rm -f "$__DISPATCH_ERR" "$__DISPATCH_IN"' EXIT
# A hook timeout sends TERM; exiting through the EXIT trap removes the staged files.
trap 'exit 143' TERM INT HUP
__dispatch_stage_input() { printf '%s\n' "$__DISPATCH_INPUT" >"$__DISPATCH_IN"; }
for __d in "${TMPDIR:-/tmp}" /tmp; do
  __DISPATCH_ERR="${__d%/}/agentbrew-dispatch.$$.err"
  __DISPATCH_IN="${__d%/}/agentbrew-dispatch.$$.in"
  if (umask 077; : >"$__DISPATCH_IN" && : >"$__DISPATCH_ERR") 2>/dev/null; then
    __DISPATCH_STAGED=1
    break
  fi
  __DISPATCH_STAGED=0
done
if [ "$__DISPATCH_STAGED" != 1 ]; then
  printf '[hook dispatch] no writable temp folder (TMPDIR or /tmp); no check ran\n' >&2
  exit 1
fi
__dispatch_stage_input

# Run one check. Sets __DISPATCH_RC, __DISPATCH_OUT and __DISPATCH_STDERR. The check
# starts with the PATH the caller gave; its own source of a lib applies the lib PATH
# (shims). No apostrophes in comments inside the subshell below: bash 3.2 misparses them.
__dispatch_run() {
  local script="$1"
  __DISPATCH_OUT=""
  if [ "$__DISPATCH_IN_PROCESS" = 1 ]; then
    __DISPATCH_OUT="$(
      (
        [ -z "$__DISPATCH_SESSION" ] || export HOOK_SESSION_ID="$__DISPATCH_SESSION"
        PATH="$__DISPATCH_PATH_ORIG"
        set --
        # shellcheck disable=SC1090
        source "$script"
      ) <"$__DISPATCH_IN" 2>"$__DISPATCH_ERR"
    )"
  else
    __DISPATCH_OUT="$(bash "$script" <"$__DISPATCH_IN" 2>"$__DISPATCH_ERR")"
  fi
  __DISPATCH_RC=$?
  __DISPATCH_STDERR="$(<"$__DISPATCH_ERR")"
}

# Ask the native binary about one check. 0: it answered (result in the same
# variables). 1: no answer; run the script. Exit 75 (needs the script), 64 and
# 127 (binary errors) mean no answer.
__dispatch_front() {
  [ -n "$__DISPATCH_FRONT" ] && [ -x "$__DISPATCH_FRONT" ] || return 1
  __DISPATCH_OUT="$(
    AGENTBREW_HOOK_NATIVE=only AGENTBREW_HOOK_SCRIPTS_DIR="${2%/*}" \
      "$__DISPATCH_FRONT" run "$1" <"$__DISPATCH_IN" 2>"$__DISPATCH_ERR"
  )"
  __DISPATCH_RC=$?
  __DISPATCH_STDERR="$(<"$__DISPATCH_ERR")"
  case "$__DISPATCH_RC" in 75 | 64 | 127) return 1 ;; esac
  return 0
}

# A block ends the run with exit 2, and the agent then reads stderr only. So the
# texts that earlier checks printed go there. A check may have saved "already
# reported", and would never say it again.
__dispatch_show_earlier() {
  local text
  [ -n "$__DISPATCH_OUTS" ] || return 0
  if [ "$__DISPATCH_IN_PROCESS" != 1 ] || ! text="$(hook_jq -r '[.reason?, .systemMessage?, .stopReason?,
    .hookSpecificOutput?.additionalContext?, .hookSpecificOutput?.permissionDecisionReason?]
    | .[] | select(type == "string" and . != "")' <<<"$__DISPATCH_OUTS" 2>/dev/null)"; then
    text="$__DISPATCH_OUTS"
  fi
  [ -z "$text" ] || printf '%s\n' "$text" >&2
}

# A check printed updatedInput: later checks see the new tool input.
__dispatch_apply_update() {
  [ "$__DISPATCH_IN_PROCESS" = 1 ] || return 0
  local updated
  updated="$(hook_jq -c '.hookSpecificOutput.updatedInput // .updatedInput // empty' <<<"$1" 2>/dev/null)" || return 0
  [ -n "$updated" ] || return 0
  updated="$(hook_jq -c --argjson u "$updated" '.tool_input = $u' <<<"$__DISPATCH_INPUT" 2>/dev/null)" || return 0
  [ -z "$updated" ] || { __DISPATCH_INPUT="$updated"; __dispatch_stage_input; }
}

for __id in "$@"; do
  if ! [[ "$__id" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]]; then
    printf '[hook dispatch] not a check id: %s\n' "$__id" >&2
    continue
  fi
  if ! __script="$(__dispatch_script "$__id")"; then
    printf '[hook dispatch] no script for check %s in %s\n' "$__id" "$__DISPATCH_DIR" >&2
    continue
  fi
  # The native runner names this check if it has to stop the group at its deadline.
  [ -z "${AGENTBREW_HOOK_PROGRESS:-}" ] || printf '%s' "$__id" >"$AGENTBREW_HOOK_PROGRESS"
  if ! __dispatch_front "$__id" "$__script"; then
    [ "$__DISPATCH_READY" = 1 ] || __dispatch_init
    __dispatch_run "$__script"
  fi
  [ -z "$__DISPATCH_STDERR" ] || printf '%s\n' "$__DISPATCH_STDERR" >&2
  if [ "$__DISPATCH_RC" -eq 2 ]; then
    __dispatch_show_earlier
    exit 2
  elif [ "$__DISPATCH_RC" -ne 0 ] && [ "$__DISPATCH_FAIL_RC" -eq 0 ]; then
    __DISPATCH_FAIL_RC="$__DISPATCH_RC"
  fi
  [ -n "$__DISPATCH_OUT" ] || continue
  __DISPATCH_OUTS="${__DISPATCH_OUTS:+$__DISPATCH_OUTS
}$__DISPATCH_OUT"
  __DISPATCH_PRINTED=$(($__DISPATCH_PRINTED + 1))
  case "$__DISPATCH_OUT" in *updatedInput*) __dispatch_apply_update "$__DISPATCH_OUT" ;; esac
done

if [ "$__DISPATCH_PRINTED" -eq 1 ]; then
  printf '%s\n' "$__DISPATCH_OUTS"
elif [ "$__DISPATCH_PRINTED" -gt 1 ]; then
  __merged=""
  if [ "$__DISPATCH_IN_PROCESS" = 1 ]; then
    __merged="$(hook_jq -s -c -f "$__DISPATCH_DIR/lib/dispatch-merge.jq" <<<"$__DISPATCH_OUTS" 2>/dev/null)" || __merged=""
  fi
  # Output that is not mergeable JSON goes through as the checks printed it.
  printf '%s\n' "${__merged:-$__DISPATCH_OUTS}"
fi
# A failed check is a non-blocking error, as before. With nothing to print, the
# first failure's code is the result, so the agent still sees the error. With
# output to print, exit 0 keeps that output: the agent reads it only on exit 0.
[ "$__DISPATCH_PRINTED" -eq 0 ] || exit 0
exit "$__DISPATCH_FAIL_RC"
