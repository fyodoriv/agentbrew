#!/bin/bash
# shellcheck shell=bash
# agentbrew/hooks/lib/dispatch-shims.sh
#
# Sourced by hooks/dispatch.sh after it loaded the shared libs. It makes the
# checks that run in the dispatcher's subshells cheap, and changes no lib file:
# a lib file is pinned by hash in rust/agentbrew-hook/src/pins.rs, and any edit
# to it turns the native fronts off until a new binary ships.
#
# Three shims. Each is a function in the dispatcher process; a subshell
# inherits it, and a `bash <check>` child does not. So a check run alone never
# sees any of them.
#
#   source           A check's `source <dir>/lib/<lib>.sh` is a no-op for a lib
#                    the dispatcher already loaded (each load costs about 55 ms
#                    of CPU, from the endpoint-path bootstrap). Other files load.
#   json_get         Answers six common paths from one jq call that the dispatcher
#                    made for the event, when the input text is the same. Other
#                    paths and other input go to the lib's own json_get.
#   log_decision     Writes the decision row in bash when every field is printable
#                    ASCII, with the bytes jq would give. Anything else goes to
#                    the lib's own log_decision. HOOK_DISPATCH_FAST_LOG=0 turns
#                    this shim off (the lib test compares both paths).
#
# State lives in the dispatcher process (`__HOOK_JSON_CACHE_*`, not exported)
# and ends with it.

__DISPATCH_SHIMMED_LIBS=" stdin-json.sh verdict.sh log-decision.sh bootstrap-endpoint-path.sh "

source() {
  case "$1" in
    */lib/*.sh)
      case "$__DISPATCH_SHIMMED_LIBS" in
        *" ${1##*/} "*)
          # Loading the libs puts helper dirs on PATH (bootstrap-endpoint-path.sh). A check
          # that sourced them itself got that PATH here, after it saved its caller's PATH.
          [ -z "${__DISPATCH_LIB_PATH:-}" ] || PATH="$__DISPATCH_LIB_PATH"
          return 0
          ;;
      esac
      ;;
  esac
  # `source <file>` shows the file the caller's arguments. Inside this function they are
  # the file name, so drop it: a check that sources a lib at its top level has none.
  local __dispatch_file="$1"
  shift
  builtin source "$__dispatch_file" "$@"
}

# Keep the lib's own functions under another name, for every case a shim passes on.
__dispatch_keep() {
  local text
  text="$(declare -f "$1")" || return 0
  eval "__dispatch_lib_$text"
}
__dispatch_keep json_get
__dispatch_keep log_decision

# Fill the json_get cache for $1, the event text. The six fields come from one
# jq call. A field that is not a string stays out of the call, and json_get asks
# jq for it: the cache holds all six or none.
__dispatch_prime() {
  local assignments
  assignments="$(hook_jq -r '
    def s(name; v): if v == null then "\(name)=\("" | @sh)" elif (v | type) == "string" then "\(name)=\(v | @sh)" else empty end;
    s("__HOOK_JSON_CACHE_TOOL_NAME"; .tool_name),
    s("__HOOK_JSON_CACHE_EVENT"; .hook_event_name),
    s("__HOOK_JSON_CACHE_COMMAND"; .tool_input.command?),
    s("__HOOK_JSON_CACHE_FILE_PATH"; .tool_input.file_path?),
    s("__HOOK_JSON_CACHE_CWD"; .cwd),
    s("__HOOK_JSON_CACHE_CALL"; (.tool_use_id | if type == "string" and test("^[A-Za-z0-9_-]{1,256}\\z") then . else "" end)),
    s("__HOOK_JSON_CACHE_SESSION"; .session_id)' <<<"$1" 2>/dev/null)" || return 0
  eval "$assignments"
  [ "${__HOOK_JSON_CACHE_TOOL_NAME+x}${__HOOK_JSON_CACHE_EVENT+x}${__HOOK_JSON_CACHE_COMMAND+x}${__HOOK_JSON_CACHE_FILE_PATH+x}${__HOOK_JSON_CACHE_CWD+x}${__HOOK_JSON_CACHE_SESSION+x}" = xxxxxx ] || return 0
  __HOOK_JSON_CACHE_INPUT="$1"
}

json_get() {
  if [ "${__HOOK_JSON_CACHE_INPUT+x}" = x ] && [ "$1" = "$__HOOK_JSON_CACHE_INPUT" ]; then
    case "$2" in
      .tool_name) printf '%s' "$__HOOK_JSON_CACHE_TOOL_NAME"; return 0 ;;
      .hook_event_name) printf '%s' "$__HOOK_JSON_CACHE_EVENT"; return 0 ;;
      .tool_input.command) printf '%s' "$__HOOK_JSON_CACHE_COMMAND"; return 0 ;;
      .tool_input.file_path) printf '%s' "$__HOOK_JSON_CACHE_FILE_PATH"; return 0 ;;
      .cwd) printf '%s' "$__HOOK_JSON_CACHE_CWD"; return 0 ;;
      .session_id) printf '%s' "$__HOOK_JSON_CACHE_SESSION"; return 0 ;;
    esac
  fi
  __dispatch_lib_json_get "$@"
}

# True when every argument is printable ASCII (space to ~).
__dispatch_plain() {
  local LC_ALL=C arg
  for arg in "$@"; do
    [[ "$arg" != *[![:print:]]* ]] || return 1
  done
}

# Backslash and quote are the only characters a plain string needs escaped.
__dispatch_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  printf '%s' "${s//\"/\\\"}"
}

log_decision() {
  local hook_id="$1" decision="$2" reason="${3:-}"
  local session_id="${HOOK_SESSION_ID:-}" place=""
  if [[ "$decision" == block || "$decision" == would-block ]]; then
    if [[ "${__HOOK_JSON_CACHE_EVENT:-}" == Stop || "${INPUT:-}" != "${__HOOK_JSON_CACHE_INPUT:-}" ]]; then
      __dispatch_lib_log_decision "$@"
      return
    fi
    place="${__HOOK_JSON_CACHE_CALL:-}"
  fi
  # The lib reads the session id from INPUT when HOOK_SESSION_ID is empty. The
  # dispatcher already did that for the event, so an empty id here is final.
  if [ "${__HOOK_JSON_CACHE_INPUT+x}" != x ] || [ "${HOOK_DISPATCH_FAST_LOG:-1}" = 0 ] ||
    ! [[ "${HOOK_LATENCY_MS:-0}" =~ ^[0-9]+$ ]] ||
    ! __dispatch_plain "$hook_id" "$decision" "$reason" "${HOOK_TOOL_NAME:-}" "${HOOK_EVENT_NAME:-}" "$session_id"; then
    __dispatch_lib_log_decision "$@"
    return
  fi
  ! __log_off || return 0
  __ensure_log_dir
  local timestamp row
  __prepare_log_append
  row="{\"timestamp\":\"$timestamp\",\"hookId\":\"$(__dispatch_escape "$hook_id")\",\"decision\":\"$(__dispatch_escape "$decision")\",\"reason\":\"$(__dispatch_escape "$reason")\""
  [ -z "${HOOK_TOOL_NAME:-}" ] || row="$row,\"toolName\":\"$(__dispatch_escape "$HOOK_TOOL_NAME")\""
  [ -z "${HOOK_EVENT_NAME:-}" ] || row="$row,\"event\":\"$(__dispatch_escape "$HOOK_EVENT_NAME")\""
  # jq prints the number: 007 becomes 7.
  [ -z "${HOOK_LATENCY_MS:-}" ] || row="$row,\"latencyMs\":$((10#$HOOK_LATENCY_MS))"
  [ -z "$session_id" ] || row="$row,\"sessionId\":\"$(__dispatch_escape "$session_id")\""
  [ -z "$place" ] || row="$row,\"placeId\":\"$place\""
  printf '%s\n' "$row}" 2>/dev/null >>"$__LOG_FILE" || true
}
