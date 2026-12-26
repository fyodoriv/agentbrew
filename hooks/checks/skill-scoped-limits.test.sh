#!/bin/bash
# Exercise the deployed hook contract with synthetic PreToolUse events and JSONL.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export HOME="$TMP/home"
export XDG_CACHE_HOME="$TMP/cache"
export HOOK_REPORT_ONLY_FILE=/dev/null
unset HOOK_BYPASS_SKILL_SCOPED_LIMITS CLAUDE_CODE_ENTRYPOINT AGENTBREW_UNATTENDED CLAUDE_CONFIG_DIR CLAUDE_PROJECT_DIR
CWD="$TMP/repo/sub"
TRACE="$TMP/transcript.jsonl"
mkdir -p "$CWD" "$HOME/.claude/skills/review" "$HOME/.claude/skills/loop" "$HOME/.claude/skills/verify"
printf '%s\n' '---' 'name: review' 'limits: ["read-only"]' '---' > "$HOME/.claude/skills/review/SKILL.md"
printf '%s\n' '---' 'name: loop' 'limits: ["no-questions-when-unattended"]' '---' > "$HOME/.claude/skills/loop/SKILL.md"
printf '%s\n' '---' 'name: verify' 'limits: ["no-installs"]' '---' > "$HOME/.claude/skills/verify/SKILL.md"

skill() {
  jq -nc --arg skill "$1" --arg id "$2" '{type:"assistant",message:{content:[{type:"tool_use",name:"Skill",id:$id,input:{skill:$skill}}]}}' >> "$TRACE"
}

check() {
  local expected="$1" label="$2" tool="$3" cmd="${4:-}" bg="${5:-false}"
  local status=0 output
  output="$(jq -nc --arg tool "$tool" --arg cmd "$cmd" --arg cwd "$CWD" --arg trace "$TRACE" --argjson bg "$bg" \
    '{hook_event_name:"PreToolUse",tool_name:$tool,tool_use_id:"current",cwd:$cwd,transcript_path:$trace,tool_input:{command:$cmd,run_in_background:$bg}}' |
    bash "$DIR/skill-scoped-limits.sh" 2>&1)" || status=$?
  if [ "$status" != "$expected" ]; then
    printf 'FAIL %s (expected %s, got %s): %s\n' "$label" "$expected" "$status" "$output"
    exit 1
  fi
  case "$output" in
    *SYNTHETIC_VALUE*|*DEPLOY_TOKEN*) echo "FAIL $label (echoed a command or value)"; exit 1 ;;
  esac
  printf 'PASS %s\n' "$label"
}

check 0 'missing transcript allows edits' Edit
check 2 'foreground dev is blocked without a skill' Bash 'cd app && npm run dev'
check 0 'harness background allows dev' Bash 'npm run dev' true
check 0 'shell background allows dev' Bash 'npm run dev >dev.log 2>&1 &'
check 2 'foreground dev before another background command is blocked' Bash 'npm run dev && npm test & npm run dev'
check 2 'explicit watch flag is blocked in background' Bash 'npm test -- --watch' true
check 2 'quoted watch flag is still an argument' Bash 'npm test -- "--watch=true"'
check 0 'watch flag mentioned in example text is allowed' Bash 'echo "npm test -- --watch"'
check 0 'searching for the flag is allowed' Bash 'rg -- --watch'
check 0 'watch flag in a heredoc is allowed' Bash $'cat <<EOF\nnpm test --watch\nEOF'
check 2 'direct credential printing is blocked' Bash 'gh auth token'
check 0 'credential capture is allowed' Bash 'token=$(gh auth token)'
check 2 'secret expansion is blocked without echoing its name' Bash 'DEPLOY_TOKEN=SYNTHETIC_VALUE; printf "%s\n" "$DEPLOY_TOKEN"'
check 0 'literal name is allowed' Bash "echo '\$DEPLOY_TOKEN'"
check 0 'keyring access without password output is allowed' Bash 'security find-generic-password -s application'

skill review read
printf '%s\n' 'partial JSON' >> "$TRACE"
check 2 'read-only skill blocks Bash output' Bash 'echo hello > note.md'
check 2 'read-only skill blocks interpreter writes' Bash 'python3 change.py'
check 0 'read-only skill allows reading text' Bash 'cat note.md'
check 2 'read-only skill blocks Edit' Edit
check 2 'read-only skill blocks Write' Write
check 2 'read-only skill blocks notebook edits' NotebookEdit
check 0 'read-only skill allows a safe Bash command' Bash 'git status'
check 0 'read-only skill allows questions' AskUserQuestion
skill other failed
printf '%s\n' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"failed","is_error":true}]}}' >> "$TRACE"
check 2 'failed Skill leaves the prior limit active' Edit
skill other next
check 0 'switch to an ordinary skill clears the prior limit' Edit

skill loop loop
check 0 'interactive autonomous skill allows a question' AskUserQuestion
AGENTBREW_UNATTENDED=1 check 2 'unattended autonomous skill blocks a question' AskUserQuestion
CLAUDE_CODE_ENTRYPOINT=sdk-cli check 2 'headless Claude session blocks a question' AskUserQuestion
skill other other
AGENTBREW_UNATTENDED=1 check 0 'unattended ordinary skill allows a question' AskUserQuestion

skill verify verify
check 2 'no-installs skill blocks a chained npm install' Bash 'git status && npm ci'
check 0 'no-installs skill allows a test' Bash 'npm test'
skill other after-verify
check 0 'ordinary skill allows an install' Bash 'npm i'
# This path is a skill name in the synthetic transcript.
parent_path=../..
skill "$parent_path/review" traversal
check 0 'invalid skill path cannot inherit another skill limit' Edit
mkdir -p "$TMP/repo/.claude/skills/review"
printf '%s\n' '---' 'name: review' 'limits: []' '---' > "$TMP/repo/.claude/skills/review/SKILL.md"
skill review project
check 2 'user skill takes precedence over project skill' Edit
rm "$HOME/.claude/skills/review/SKILL.md"
check 0 'project skill without limits allows an edit' Edit
printf '%s\n' '---' 'name: review' 'disallowed-tools: Edit, Write' '---' > "$TMP/repo/.claude/skills/review/SKILL.md"
check 2 'reuses the native disallowed-tools list' Write
check 2 'Bash respects the native edit restriction' Bash 'echo change > note.md'
printf '%s\n' '---' 'name: review' 'limits: ["read-only"]' > "$TMP/repo/.claude/skills/review/SKILL.md"
check 0 'unterminated frontmatter is ignored' Edit
check 0 'reports only presence of a secret variable' Bash 'echo "${DEPLOY_TOKEN:+set}"'
check 2 'blocks echo of a credential command substitution' Bash 'echo "$(gh auth token)"'
