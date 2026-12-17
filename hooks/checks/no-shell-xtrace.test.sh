#!/bin/bash
# Test fixture for checks/no-shell-xtrace.sh. Run: bash no-shell-xtrace.test.sh
set -uo pipefail
SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/no-shell-xtrace.sh"
FAIL=0
check() { # label expected-exit command
  local input; input=$(jq -nc --arg c "$3" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$c}}')
  local got; echo "$input" | bash "$SCRIPT" >/dev/null 2>&1; got=$?
  if [ "$got" != "$2" ]; then echo "FAIL $1: expected $2, got $got"; FAIL=1; fi
}
# Blocked: every way to turn on shell tracing, which prints variable values (secrets too).
check "bash -x script blocked (the 2026-12-07 leak)" 2 "bash -x scratch/hogql.sh 'SELECT 1' 2>&1 | grep -v Bearer | tail -8"
check "sh -x blocked" 2 "sh -x ./deploy.sh"
check "zsh -x blocked" 2 "zsh -x run.zsh"
check "combined flags -ex blocked" 2 "bash -ex build.sh"
check "combined flags -xc blocked" 2 "bash -xc 'curl -H \"Authorization: Bearer \$K\" x'"
check "set -x blocked" 2 "K=\$(security find-generic-password -w); set -x; curl -H \"Bearer \$K\" x"
check "set -eux blocked" 2 "set -eux; ./run.sh"
check "set -o xtrace blocked" 2 "set -o xtrace; ./run.sh"
check "bash named tracing blocked" 2 "bash -o xtrace script.sh"
check "bash named tracing after flags blocked" 2 "bash -e -o xtrace script.sh"
check "set repeated named options blocked" 2 "set -o errexit -o xtrace"
check "set tracing after pipefail blocked" 2 "set -euo pipefail -x"
check "bash tracing after pipefail blocked" 2 "bash -euo pipefail -x ./s.sh"
check "combined named tracing blocked" 2 "set -eo xtrace; make"
check "script after named option blocked" 2 "bash -o pipefail -c 'set -x; make'"
check "shopt -os xtrace blocked" 2 "shopt -os xtrace; ./run.sh"
check "SHELLOPTS=xtrace blocked" 2 "SHELLOPTS=xtrace ./run.sh"
check "set -x inside bash -c string blocked" 2 "bash -c 'set -x; ./run.sh'"
check "after a heredoc blocked" 2 "cat > a <<EOF
x
EOF
bash -x a"
# Only the script after -c runs as code. Other words can mention tracing.
check "tracing in script blocked" 2 "bash -c 'set -x; make'"
check "tracing in second script blocked" 2 "sh -c 'true' && /bin/zsh -lc \"echo hi; set -o xtrace\""
check "tracing after escaped quotes blocked" 2 'bash -c "echo \"start\"; set -x"'
check "continued script blocked" 2 "bash -c \\
  'set -x; make'"
check "joined script fragments blocked" 2 "bash -c 'echo '\\''hi'\\''; set -x'"
check "commit after script ok" 0 "bash -c 'npm test' && git commit -m \"fix: drop set -x from ci script\""
check "search before script ok" 0 "rg -n \"set -x\" scripts/ | sh -c 'wc -l'"
check "message after login shell ok" 0 "zsh -lc 'agentbrew sync' && echo \"removed set -o xtrace\""
check "positional argument ok" 0 "sh -c 'echo \"\$1\"' sh 'set -x'"
check "quoted shell example ok" 0 "echo \"bash -c 'set -x'\""
check "heredoc after script ok" 0 "sh -c 'true' && cat <<EOF
set -x
EOF"
# Allowed.
check "plain bash ok" 0 "bash scripts/run.sh --dry-run"
check "bash -n syntax check ok" 0 "bash -n scripts/run.sh"
check "bash -lc ok" 0 "bash -lc 'echo hi'"
check "set +x turns tracing off ok" 0 "set +x; ./run.sh"
check "set -euo pipefail ok" 0 "set -euo pipefail; ./run.sh"
check "set pipefail alone ok" 0 "set -o pipefail"
check "disable named tracing ok" 0 "set +o xtrace"
check "script argument after named option ok" 0 "bash -o pipefail script.sh -x"
check "positional argument after named option ok" 0 "bash -o pipefail -c 'true' sh 'set -x'"
check "xargs -x is not a shell ok" 0 "ls | xargs -x echo"
check "tar -xzf ok" 0 "tar -xzf a.tgz"
check "quoted mention in a commit message ok" 0 "git commit -m \"docs: never use bash -x or set -x near secrets\""
check "heredoc body mention ok" 0 "cat > body.md <<'EOF'
Do not run bash -x on scripts that read keys.
EOF
gh pr edit 1 --body-file body.md"
check "file named fix-bash -x? no: path with -x suffix ok" 0 "./scripts/check-x.sh"
input=$(jq -nc '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:"bash -x a.sh"}}')
HOOK_BYPASS_NO_SHELL_XTRACE=1 bash "$SCRIPT" <<<"$input" >/dev/null 2>&1 || { echo "FAIL bypass: expected 0"; FAIL=1; }
input=$(jq -nc '{hook_event_name:"PreToolUse",tool_name:"Read",tool_input:{file_path:"x"}}')
bash "$SCRIPT" <<<"$input" >/dev/null 2>&1 || { echo "FAIL non-Bash tool: expected 0"; FAIL=1; }
[ "$FAIL" = 0 ] && echo "no-shell-xtrace: all ok"
exit "$FAIL"
