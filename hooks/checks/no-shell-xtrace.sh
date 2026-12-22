#!/bin/bash
# agentbrew/hooks/checks/no-shell-xtrace.sh
#
# **Hook**: no-shell-xtrace
# **Event**: PreToolUse on Bash
# **Verdict**: block
# **Source rule**: shared-rules.md "Verification + security": never expose secrets.
#
# Shell tracing (`bash -x`, `set -x`, `set -o xtrace`) prints every command with its
# variables expanded. A script that loads a key into a variable prints the key, and the
# trace lands in the transcript, where no later filter can take it back. On 2026-12-07 an
# agent debugged a PostHog query script with `bash -x ... | grep -v Bearer`; the filter
# missed the `K=<key>` line and a personal API key leaked into the session log.
#
# Blocked: a shell run with a flag set that holds x (-x, -ex, -xc), set -x and its combined
# forms, set -o xtrace, shopt -os xtrace, SHELLOPTS=...xtrace, and set -x inside a `sh -c`
# string. Allowed: set +x, bash -n, quoted or heredoc text that only mentions tracing.
# Known limits (it catches mistakes, not evasion): `set -x` written inside a script file.
# Bypass: HOOK_BYPASS_NO_SHELL_XTRACE=1 (a human only, for a script that reads no secret).
# Test: bash no-shell-xtrace.test.sh

set -euo pipefail
__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="no-shell-xtrace"
if [ "${HOOK_BYPASS_NO_SHELL_XTRACE:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_NO_SHELL_XTRACE=1"
fi

INPUT="$(read_hook_stdin)"
[ "$(json_get "$INPUT" '.tool_name')" = "Bash" ] || verdict_bypass "$HOOK_ID" "not Bash"
CMD="$(json_get "$INPUT" '.tool_input.command')"

# Strip heredocs first. Scan quotes in order so a shell example inside a
# message cannot introduce a script. Keep shell flags visible for the final scan.
if perl -0777 -ne '
  s/(?<!<)<<(?!<)-?[ \t]*([\x27"]?)(\w+)\1([^\n]*\n)(?:.*?\n)??[ \t]*\2[ \t]*(?=\n|\z)/$3/sg;
  # A trailing -o takes a name, including in groups like -euo pipefail.
  # Try the current flag before skipping it, so -o xtrace is visible.
  my $flags = qr/(?:-[A-Za-z]*o\s+\w+\s+|-[A-Za-z]+\s+)*?/;
  my $trace = qr/$flags-[A-Za-z]*(?:x[A-Za-z]*\b|o\s+xtrace\b)/;
  my $set_on = qr/(?<![\w-])set\s+$trace|(?<![\w-])shopt\b[^;\n|&]*\bxtrace\b|\bSHELLOPTS=\S*xtrace/;
  # A script name ending in .sh is not the shell command sh.
  my $shell = qr/(?<![\w.-])(?:ba|z|k|da)?sh\s+/;
  my $shell_c = qr/$shell$flags-[A-Za-z]*c[A-Za-z]*\s+(?:--\s+)?(?:\\\n[ \t]*)*/;
  my $quoted = qr/\x27[^\x27]*\x27|"(?:\\.|[^"\\])*"/s;
  my $word = qr/(?:$quoted|\\.|[^\s;&|()<>\x27"\\])+/s;
  s{($shell_c)($word)|(?<![\w\\])$quoted}{
    my ($prefix, $script) = ($1, $2);
    exit 0 if defined $prefix && $script =~ /$set_on/;
    ($prefix // "") . "Q"
  }ge;
  exit((/$set_on|$shell$trace/) ? 0 : 1)
' <<<"$CMD"; then
  :
else
  verdict_allow "$HOOK_ID" "no shell tracing"
fi
verdict_block "$HOOK_ID" "this turns on shell tracing (bash -x / set -x / xtrace), which prints every variable's value, secrets included, into the transcript; a later grep cannot take it back. Debug without values instead: print lengths (\${#VAR}), exit codes, or the response shape (jq 'keys', jq '.error'). A script that loads a key must read it inside a pipe (security find-generic-password -w | curl -H @- ...), never into a variable. If the script reads no secret at all, a human may set HOOK_BYPASS_NO_SHELL_XTRACE=1."
