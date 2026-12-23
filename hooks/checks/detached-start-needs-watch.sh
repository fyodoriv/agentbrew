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
# Known limits (it catches mistakes, not evasion): a name built from variables ($x"up"), and a
# watch behind || or && or inside an unused function, and a heredoc-written text file that is
# copied or renamed before a later command runs it.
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
# Keep apostrophes in words ("don't"), but recognize attached options like -F'&'.
# Mark double quotes that hide a substitution so we still inspect the original code.
# shellcheck disable=SC2016 # Perl code, not shell
TEXTLESS="$(perl -0777 -pe '
  s/(?<!<)<<(?!<)-?[ \t]*([\x27"]?)(\w+)\1([^\n]*\n)(?:.*?\n)??[ \t]*\2[ \t]*(?=\n|\z)/$3/sg;
  s{(?:(?<![\w\\])|(?<=\s-[a-zA-Z]))(\x27[^\x27]*\x27|"(?:\\.|[^"\\])*")}
   {substr($1, 0, 1) eq q{"} && $1 =~ /\$\(|`/ ? "Q_SUBST" : "Q"}ge;
' <<<"$CMD")"
# Heredocs need a known data-only command. Quoted arguments also allow ordinary programs.
# git and gh pass only with these subcommands: others (rebase -x, config alias, extension) run text.
SAFE_CMDS=" echo printf cat ls cd pwd tee mkdir touch cp mv rm head tail wc cut tr diff test [ true false basename dirname date sleep kill wait pgrep curl grep rg sort uniq jq sed "
# An interpreter reading its script from stdin (with or without `-`) gets the heredoc as its own
# language, not shell, so an `&` there detaches nothing. `-c` and script paths stay code.
STDIN_INTERP=" python python3 node perl ruby "
SAFE_GIT=" commit add status log show diff push fetch pull switch checkout branch "
SAFE_GH=" pr issue run repo api "
split_segs() { sed -E 's/&&|\|\|/\n/g; s/[;&|(){}!]/\n/g'; }
# For quoted arguments only, ordinary program names can take data. Keep code
# for shells, wrappers, dynamic command names and tools that run argument text.
# Never use this exception to decide whether a heredoc target can be executed.
ordinary_program() {
  # Wrappers can forward shell options, e.g. docker exec box sh -c '...'.
  [[ "$2" =~ [[:space:]](-[a-zA-Z]*c|--command|--eval)([[:space:]=]|$) ]] && return 1
  case "$1" in
    Q*|*[!a-zA-Z0-9_.-]*|.|*sh|eval|source|exec|command|builtin|env|sudo|su|doas|xargs) return 1 ;;
    tmux|screen|parallel|watch|find|timeout|nice|time|nohup|setsid|disown|coproc) return 1 ;;
    python*|node*|perl|ruby|php|lua|deno|bun|if|then|else|elif|while|until|do) return 1 ;;
    awk|gawk|mawk) grep -qE 'system[[:space:]]*\(|\|' <<<"$CMD" && return 1 ;;
  esac
  return 0
}
# One command of the line, with its text already dropped: 0 when it is data-only.
seg_is_data() {
  local seg="$1" word sub
  seg="${seg#"${seg%%[![:space:]]*}"}"
  [ -z "$seg" ] && return 0
  # A VAR=value prefix can name a program (GIT_SSH_COMMAND, EDITOR), so it keeps the text as code.
  # A bare assignment (`X=1;`) runs nothing.
  if grep -qE '^[A-Za-z_][A-Za-z0-9_]*=' <<<"$seg"; then
    grep -qE '^[A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*$' <<<"$seg" && return 0
    return 1
  fi
  word="${seg%%[[:space:]]*}"
  # sed's `e` command and `s///e` flag run the pattern space as shell code.
  [ "$word" = sed ] && grep -qE "/[gpIiMm0-9w]*e|(^|[0-9\$/;{[:space:]'\"])e([[:space:]'\";]|$)" <<<"$CMD" && return 1
  sub="$(awk '{print $2}' <<<"$seg")"
  # Git and gh repo clone can pass options that run a program. Other gh
  # commands use the same prefixes for data options like --repo and --raw-field.
  if [ "$word" = git ] || { [ "$word" = gh ] && [ "$sub" = repo ]; }; then
    grep -qE -- '[[:space:]]--(u|r|e)[[:alpha:]-]*|(^|[[:space:]])-[[:alpha:]]*x([=[:space:]]|$)|[[:space:]]--([[:space:]]|$)' <<<"$seg" && return 1
  fi
  # rg --pre runs a program on each file.
  [ "$word" = rg ] && grep -qE -- '(^|[[:space:]])--pre' <<<"$seg" && return 1
  case "$word" in
    git) case "$SAFE_GIT" in *" $sub "*) ;; *) return 1 ;; esac ;;
    gh) case "$SAFE_GH" in *" $sub "*) ;; *) return 1 ;; esac ;;
    *) case "$SAFE_CMDS" in
         *" $word "*) ;;
         *) case "$STDIN_INTERP" in
              *" $word "*) [ -z "$sub" ] || [ "$sub" = - ] || return 1 ;;
              *) [ "${2:-}" = arguments ] || return 1
                 ordinary_program "$word" "$seg" || return 1 ;;
            esac ;;
       esac ;;
  esac
  return 0
}
# A heredoc fed to `cat` that writes a text file (a PR body, a commit message) or stdout is data,
# even when another command in the call runs code (#1831). Its body is dropped when: the tag is
# quoted, or the body has no `$(` or backtick (it then only expands variables); the `cat` line has
# no pipe or substitution; every `>` target ends in .md, .markdown or .txt; and no command other
# than a data-only one names a target (`bash body.md` runs it). The rest of the line stays code.
# DOC_MODE=targets prints the targets of the bodies it would drop; DOC_MODE=drop drops them.
# shellcheck disable=SC2016 # Perl code, not shell
DOC_PERL='
my $re = qr~((?:^|[\n;&|({])[ \t]*cat((?:[ \t]+[^\s;&|<`()]+)*)[ \t]*<<-?[ \t]*([\x27"]?)(\w+)\3([^\n|`()]*)\n)(.*?\n)??[ \t]*\4[ \t]*(?=\n|\z)~s;
sub doc { my ($q, $redir, $body) = @_;
  return () if $q eq "" && $body =~ /\$\(|`/;
  my @t = map { s/[\x27"]//gr } ($redir =~ />>?[ \t]*([^\s>]+)/g);
  return () if grep { !/\.(?:md|markdown|txt)\z/ } @t;
  return (1, @t) }
if ($ENV{DOC_MODE} eq "targets") { while (/$re/g) { my (undef, @t) = doc($3, "$2 $5", $6 // ""); print "$_\n" for @t } }
else { s{$re}{my ($head, $all) = ($1, $&); (doc($3, "$2 $5", $6 // ""))[0] ? $head : $all}ge; print }'
DOCLESS="$CMD"
# Most calls hold no heredoc: skip the perl runs, since this hook runs on every Bash call.
case "$CMD" in *"<<"*)
  DOCLESS="$(DOC_MODE=drop perl -0777 -ne "$DOC_PERL" <<<"$CMD")"
  # A pipeline that names a target must be data-only in every part (`cat body.md | sh` runs it).
  while IFS= read -r target; do
    base="${target##*/}"
    while IFS= read -r pipeline; do
      case "$pipeline" in *"$base"*) ;; *) continue ;; esac
      while IFS= read -r seg; do
        seg_is_data "$seg" || { DOCLESS="$CMD"; break 3; }
      done < <(tr '|' '\n' <<<"$pipeline")
    done < <(tr -d "'\"" <<<"$DOCLESS" | sed -E 's/&&|\|\|/\n/g; s/[;&(){}!]/\n/g')
  done < <(DOC_MODE=targets perl -0777 -ne "$DOC_PERL" <<<"$CMD")
  ;;
esac
text_is_data() {
  local seg mode=strict
  # Single quotes make backticks literal. Double-quoted substitutions leave Q_SUBST.
  [[ "$TEXTLESS" == *'`'* || "$TEXTLESS" == *Q_SUBST* ]] && return 1
  # Visible substitutions are separate segments. Keep the strict heredoc
  # rules and inspect any expansions that the heredoc removal could hide.
  if [[ "$CMD" == *'<<'* ]]; then
    [[ "$DOCLESS" == *'$('* || "$DOCLESS" == *'`'* ]] && return 1
  elif [[ "$CMD" == *'&'* ]]; then
    mode=arguments
  fi
  while IFS= read -r seg; do
    seg_is_data "$seg" "$mode" || return 1
  done < <(split_segs <<<"$TEXTLESS")
  return 0
}
# When another command is not data-only (`python3 - <<'EOF' … EOF; bash t.sh`), the stdin
# interpreter's heredoc body is still its own language, so drop that body alone. It must be a
# quoted tag at a command start (`sh -s python3` still feeds a shell). Without an explicit
# dash, a word after the tag can name a script, so require a command boundary there.
INTERP_RE="$(sed -E 's/^ +| +$//g; s/ +/|/g' <<<"$STDIN_INTERP")"
CODE_CMD="$(INTERP_RE="$INTERP_RE" perl -0777 -pe '
  s~(
      (?:^|[\n;&|({])[ \t]*(?:$ENV{INTERP_RE})([ \t]+-)?[ \t]*
      <<-?[ \t]*([\x27"])(\w+)\3
      (?(2)[^\n]*|[ \t]*(?:[;&|)][^\n]*)?)\n
    )
    (?:.*?\n)??[ \t]*\4[ \t]*(?=\n|\z)
  ~$1~sgx;
' <<<"$DOCLESS")"
if text_is_data; then CODE="$TEXTLESS"; DATA_ONLY=1; else CODE="$CODE_CMD"; DATA_ONLY=0; fi
# Keep command boundaries at && and |&. A pipe after an odd number of
# backslashes is literal, so the following ampersand still starts a job.
normalize_ampersands() {
  sed -E 's/&&/;/g; s/((^|[^\\])(\\\\)*)[|]&/\1|/g; s/[0-9]?>&[0-9]?//g; s/&>//g'
}
STRIPPED="$(normalize_ampersands <<<"$CODE")"
[ "$DATA_ONLY" = 0 ] && STRIPPED="$(tr -d "'\"\\\\" <<<"$STRIPPED")"
# Locate the watch from the same match that proves a detach. An argument
# such as "rg nohup" must not make a wait before the real start count.
after_detach() {
  # shellcheck disable=SC2016 # Perl code, not shell
  perl -0777 -ne '
    my $path = qr~(?:[^\s;&|()]+/)?~;
    my $arg = qr~[^\s;&|()]+~;
    my $prefix = qr~
      [A-Za-z_]\w*=$arg? | \d*[<>]{1,2}\h*$arg | if|then|else|elif|while|until|do|! |
      $path(?:exec|time|builtin|eval|xargs|command(?:\h+(?:-p|--))?) |
      $path(?:sudo|env)(?:\h+(?:-[ugC]\h+$arg|-$arg))* |
      $path(?:ba|da|k|z)?sh(?:\h+(?:--\w+|-[oO]\h+$arg))*\h+-\w*c\w* |
      $path(?:ssh|timeout)\h+$arg
    ~x;
    if (m~& | (?:^|[;\n|({\x60])\h*(?:$prefix\h+)*$path
              (?:nohup|setsid|disown|coproc)(?=[\s;&|()<>]|\z)~x) {
      print substr($_, $+[0]);
    } else { exit 1 }
  '
}
if ! AFTER="$(after_detach <<<"$STRIPPED")"; then
  verdict_allow "$HOOK_ID" "no detach"
fi
# The watch must be a command of its own: a quoted, commented or argument 'wait' is not a watch.
# For a visible detach, ignore quoted arguments like `echo "sleep 3 && wait"`.
# Keep the inner command when the detach itself is quoted, as in `bash -c 'w & wait'`.
if [ "$CODE" != "$TEXTLESS" ]; then
  VISIBLE="$(normalize_ampersands <<<"$TEXTLESS")"
  if VISIBLE_AFTER="$(after_detach <<<"$VISIBLE")"; then AFTER="$VISIBLE_AFTER"; fi
fi
WATCH_CODE="$(sed -E 's/(^|[[:space:]])#.*$//; s/\|\|/;/g' <<<"$AFTER")"
if grep -qE '(^|[;&|])[[:space:]]*((if|while|until|then|do|!)[[:space:]]+)*(wait|pgrep|kill[[:space:]]+-0)([[:space:]]|$|;)' <<<"$WATCH_CODE"; then
  verdict_allow "$HOOK_ID" "checks the child in the same call"
fi
verdict_block "$HOOK_ID" "this starts a detached process with no watch, so a refused or dead start looks like success. Do one of: (1) drop nohup/& and run the command with run_in_background: true, so the harness tells you when it exits; or (2) keep the detach and check it in the same call, e.g. \`cmd >\"\$LOG\" 2>&1 & pid=\$!; sleep 3; kill -0 \$pid && tail -5 \"\$LOG\"\`. Then confirm a pid, lock or log line before you report it as started."
