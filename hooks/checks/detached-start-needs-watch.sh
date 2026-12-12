#!/bin/bash
# agentbrew/hooks/checks/detached-start-needs-watch.sh
#
# **Hook**: detached-start-needs-watch
# **Event**: PreToolUse on Bash
# **Verdict**: block
# **Source rule**: shared-rules.md "Fast, safe iterations": every long or background start has a working watch.
#
# A process started with `nohup`, `setsid`, `disown` or a trailing `&` inside a foreground call
# leaves no watch: nothing tells the agent when it ends, or that it never started. On 2026-11-22
# one agent reported 9 background gift refills as running; a single-run lock had refused 8.
#
# Allowed: `run_in_background: true` (the harness reports the exit), a command that checks the
# child in the same call (`kill -0 $!`, `wait`, `pgrep`), and every command with no detach.
# Known limits (it catches mistakes, not evasion): a name built from variables ($x"up"), and a
# watch behind || or && or inside an unused function.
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

# Heredoc bodies and quoted strings are text, so drop them before the detach match: this
# keeps a PR body or commit message that mentions `nohup … &` from being blocked.
# The rest of a `<<EOF` line stays code; `<<<` is a here-string, not a heredoc.
# A quote opens only at a word start ("don't" is no quote).
TEXTLESS="$(perl -0777 -pe 's/(?<!<)<<(?!<)-?[ \t]*([\x27"]?)(\w+)\1([^\n]*\n)(?:.*?\n)??[ \t]*\2[ \t]*(?=\n|\z)/$3/sg; s/(?<![\w\\])\x27[^\x27]*\x27/Q/g; s/(?<![\w\\])"(?:\\.|[^"\\])*"/Q/g' <<<"$CMD")"
# Fail closed: drop text only when every command in the line is a known data-only command.
# Any other first word (a shell, an interpreter, a path, a quoted or $VAR name) may run the text as code.
# git and gh pass only with these subcommands: others (rebase -x, config alias, extension) run text.
SAFE_CMDS=" echo printf cat ls cd pwd tee mkdir touch cp mv rm head tail wc cut tr diff test [ true false basename dirname date sleep kill wait pgrep curl grep rg sort uniq jq sed "
# An interpreter reading its script from stdin (`python3 - <<'EOF'`) gets the heredoc as its own
# language, not shell, so an `&` there detaches nothing. `-c` and script paths stay code.
STDIN_INTERP=" python python3 node perl ruby "
SAFE_GIT=" commit add status log show diff push fetch pull switch checkout branch "
SAFE_GH=" pr issue run repo api "
text_is_data() {
  grep -qE '\$\(|`' <<<"$CMD" && return 1
  local seg word sub
  while IFS= read -r seg; do
    seg="${seg#"${seg%%[![:space:]]*}"}"
    [ -z "$seg" ] && continue
    # A VAR=value prefix can name a program (GIT_SSH_COMMAND, EDITOR), so it keeps the text as code.
    # A bare assignment (`X=1;`) runs nothing.
    if grep -qE '^[A-Za-z_][A-Za-z0-9_]*=' <<<"$seg"; then
      grep -qE '^[A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*$' <<<"$seg" && continue
      return 1
    fi
    word="${seg%%[[:space:]]*}"
    # sed's `e` command and `s///e` flag run the pattern space as shell code.
    [ "$word" = sed ] && grep -qE "/[gpIiMm0-9w]*e|(^|[0-9\$/;{[:space:]'\"])e([[:space:]'\";]|$)" <<<"$CMD" && return 1
    # git and gh options that may name a program (--upload-pack, --receive-pack, --exec and their
    # prefixes, -x, `--` to git).
    if [ "$word" = git ] || [ "$word" = gh ]; then
      grep -qE -- '[[:space:]]--(u|r|e)[[:alpha:]-]*|(^|[[:space:]])-[[:alpha:]]*x([=[:space:]]|$)|[[:space:]]--([[:space:]]|$)' <<<"$seg" && return 1
    fi
    # rg --pre runs a program on each file.
    [ "$word" = rg ] && grep -qE -- '(^|[[:space:]])--pre' <<<"$seg" && return 1
    sub="$(awk '{print $2}' <<<"$seg")"
    case "$word" in
      git) case "$SAFE_GIT" in *" $sub "*) ;; *) return 1 ;; esac ;;
      gh) case "$SAFE_GH" in *" $sub "*) ;; *) return 1 ;; esac ;;
      *) case "$SAFE_CMDS" in
           *" $word "*) ;;
           *) case "$STDIN_INTERP" in *" $word "*) [ "$sub" = - ] || return 1 ;; *) return 1 ;; esac ;;
         esac ;;
    esac
  done < <(sed -E 's/&&|\|\|/\n/g; s/[;&|(){}!]/\n/g' <<<"$TEXTLESS")
  return 0
}
# When another command is not data-only (`python3 - <<'EOF' … EOF; bash t.sh`), the stdin
# interpreter's heredoc body is still its own language, so drop that body alone. It must be a
# quoted tag (an unquoted one expands `$(…)` as shell) on `<interpreter> - <<'TAG'` at a command
# start (`sh -s python3 - <<'EOF'` feeds a shell). The rest of the line and all other text stay code.
INTERP_RE="$(sed -E 's/^ +| +$//g; s/ +/|/g' <<<"$STDIN_INTERP")"
CODE_CMD="$(INTERP_RE="$INTERP_RE" perl -0777 -pe 's/((?:^|[\n;&|({])[ \t]*(?:$ENV{INTERP_RE})[ \t]+-[ \t]*<<-?[ \t]*([\x27"])(\w+)\2[^\n]*\n)(?:.*?\n)??[ \t]*\3[ \t]*(?=\n|\z)/$1/sg' <<<"$CMD")"
if text_is_data; then CODE="$TEXTLESS"; DATA_ONLY=1; else CODE="$CODE_CMD"; DATA_ONLY=0; fi
# Drop `&&`, `2>&1`, `&>` and `>&` so only a real detaching `&` is left.
STRIPPED="$(sed -E 's/&&//g; s/[0-9]?>&[0-9]?//g; s/&>//g' <<<"$CODE")"
[ "$DATA_ONLY" = 0 ] && STRIPPED="$(tr -d "'\"\\\\" <<<"$STRIPPED")"
if ! grep -qE '(^|[^[:alnum:]_-])(nohup|setsid|disown|coproc)([^[:alnum:]_-]|$)|&' <<<"$STRIPPED"; then
  verdict_allow "$HOOK_ID" "no detach"
fi
# The watch must be a command of its own: a quoted, commented or argument 'wait' is not a watch.
# It must also come after the detach: a wait that runs before the child exists watches nothing.
AFTER="$(perl -0777 -ne 'print $1 if /(?:nohup|setsid|disown|coproc|&)(.*)\z/s' <<<"$STRIPPED")"
WATCH_CODE="$(sed -E 's/(^|[[:space:]])#.*$//; s/\|\|/;/g' <<<"$AFTER")"
if grep -qE '(^|[;&|])[[:space:]]*(wait|pgrep|kill[[:space:]]+-0)([[:space:]]|$|;)' <<<"$WATCH_CODE"; then
  verdict_allow "$HOOK_ID" "checks the child in the same call"
fi
verdict_block "$HOOK_ID" "this starts a detached process with no watch, so a refused or dead start looks like success. Do one of: (1) drop nohup/& and run the command with run_in_background: true, so the harness tells you when it exits; or (2) keep the detach and check it in the same call, e.g. \`cmd >\"\$LOG\" 2>&1 & pid=\$!; sleep 3; kill -0 \$pid && tail -5 \"\$LOG\"\`. Then confirm a pid, lock or log line before you report it as started."
