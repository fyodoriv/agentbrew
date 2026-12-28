#!/bin/bash
# shellcheck shell=bash
# agentbrew/hooks/lib/stdin-json.sh
#
# Helpers for parsing the Claude Code hook stdin JSON.
#
# Claude Code passes hook input as JSON on stdin. Shape (per Anthropic spec):
#   { "session_id": "...",
#     "transcript_path": "...",
#     "hook_event_name": "PreToolUse" | "PostToolUse" | ...,
#     "tool_name": "Edit" | "Write" | "Bash" | "mcp__github__...",
#     "tool_input": { ... event-specific shape ... } }
#
# Common usage:
#   #!/bin/bash
#   source "$(dirname "$0")/../lib/stdin-json.sh"
#   INPUT=$(read_hook_stdin)
#   TOOL=$(json_get "$INPUT" '.tool_name')
#   FP=$(json_get "$INPUT" '.tool_input.file_path')
#
# Why bash + jq instead of node: hooks fire on every tool call; node startup
# (~80ms) compounds. jq is single-binary, sub-10ms cold start. The
# hot-path stays bash.
#
# Dependencies: jq via bootstrap-endpoint-path.sh (dotfiles/bin shim on sandbox PATH).

set -euo pipefail

__STDIN_JSON_LIB_DIR="${BASH_SOURCE[0]%/*}"
[[ "${BASH_SOURCE[0]}" == */* ]] || __STDIN_JSON_LIB_DIR=.
__STDIN_JSON_LIB_DIR="$(CDPATH='' cd -- "${__STDIN_JSON_LIB_DIR:-/}" && pwd)"
# shellcheck source=./bootstrap-endpoint-path.sh
source "$__STDIN_JSON_LIB_DIR/bootstrap-endpoint-path.sh"

hook_jq() {
  "$DOTFILES_JQ" "$@"
}

# Read the full stdin into a variable. Hook callers should source this and
# call read_hook_stdin at the top of their script.
read_hook_stdin() {
  local input=""
  IFS= read -r -d '' input || true
  printf '%s' "$input"
}

# Use a configured interpreter or an installed macOS toolchain before PATH.
hook_python() {
  local interpreter="${HOOK_PYTHON:-}"
  if [ -z "$interpreter" ]; then
    for interpreter in /Library/Developer/CommandLineTools/usr/bin/python3 \
      /Applications/Xcode.app/Contents/Developer/usr/bin/python3; do
      [ -x "$interpreter" ] && break
      interpreter=""
    done
  fi
  "${interpreter:-python3}" -I "$@"
}

# Only the missing-jq path needs another parser. The dispatcher already read stdin.
if [[ ! -f "${DOTFILES_JQ:-}" || ! -x "${DOTFILES_JQ:-}" ]]; then
  DOTFILES_JQ="$(type -P jq 2>/dev/null || true)"
  if [[ ! -f "$DOTFILES_JQ" || ! -x "$DOTFILES_JQ" ]]; then
    printf '%s\n' 'Agentbrew hooks require jq. Install it with brew install jq (macOS) or sudo apt install jq (Debian/Ubuntu).' >&2
    __hook_input="${__DISPATCH_INPUT-$(read_hook_stdin)}"
    if ! command -v python3 >/dev/null 2>&1 && [[ -x /usr/bin/python3 ]]; then
      HOOK_PYTHON="${HOOK_PYTHON:-/usr/bin/python3}"
    fi
    # Only a recognized non-tool event can pass. Ignore nested event names in tool inputs.
    if hook_python -c 'import json, sys
event = json.load(sys.stdin).get("hook_event_name")
sys.exit(0 if isinstance(event, str) and event and event != "PreToolUse" else 1)' <<<"$__hook_input" 2>/dev/null; then
      exit 0
    fi
    exit 2
  fi
fi

# Extract a value from the hook JSON via jq path expression.
# Returns the raw value (no quotes for strings). Returns empty string on
# missing path or invalid input — hooks should treat empty as "no match,
# allow" rather than failing.
# When jq cannot run or is killed on both attempts, it prints an error to
# stderr and returns jq's exit status. A false empty value would send the
# hook down its bypass path with no sign of the failure (#2095).
#
# Usage: json_get "$INPUT" '.tool_input.file_path'
json_get() {
  local input="$1"
  local path="$2"
  local _ output status=0
  for _ in 1 2; do
    # The marker keeps command substitution from stripping jq's newlines.
    if output="$(hook_jq -r "$path // empty" <<<"$input" 2>/dev/null && printf .)"; then
      printf '%s' "${output%.}"
      return 0
    else
      status=$?
    fi
    # Retry once if jq could not run or was killed (#1790).
    [ "$status" -ge 126 ] || return 0
  done
  printf '[hook-lib json_get ERROR] jq failed twice (exit %s) reading %s\n' \
    "$status" "$path" >&2
  return "$status"
}

# Extract a value from the hook JSON, defaulting to the second arg if
# missing. Useful when you want to branch on a value that should always
# have a fallback.
#
# Usage: json_get_default "$INPUT" '.tool_input.file_path' '/dev/null'
json_get_default() {
  local input="$1"
  local path="$2"
  local default="$3"
  local val
  val="$(json_get "$input" "$path")" || return
  if [ -z "$val" ]; then
    printf '%s' "$default"
  else
    printf '%s' "$val"
  fi
}

# Check whether a jq path resolves to a non-empty value. Useful for
# "should this hook even run" gates at the top of a script.
#
# Usage: if json_has "$INPUT" '.tool_input.command'; then ... fi
json_has() {
  local input="$1"
  local path="$2"
  local val
  val="$(json_get "$input" "$path")" || return
  [ -n "$val" ]
}
