#!/bin/bash
# Run synthetic PreToolUse payloads. The commands in them never execute.
set -uo pipefail
DIR="$(CDPATH='' cd -- "${BASH_SOURCE[0]%/*}" && pwd)"
SCRIPT="$DIR/banned-items.sh"
TABLE="$DIR/../lib/banned-items.tsv"
FAIL=0
IDS=()
scratch="$(mktemp -d)" || exit 1
trap 'rm -rf "$scratch"' EXIT
export HOOK_DECISIONS_LOG="$scratch/decisions.jsonl"
export HOOK_REPORT_ONLY_FILE="$scratch/report-only.tsv"
unset HOOK_BYPASS_BANNED_ITEMS

check() {
  local label="$1" expected="$2" raw="$3" output status=0
  output="$(bash "$SCRIPT" <<<"$raw" 2>&1)" || status=$?
  if [ "$status" -ne "$expected" ] ||
    { [ "$expected" -eq 2 ] && [[ "$output" != *"[$label]"* ]]; }; then
    printf 'FAIL %s: expected exit %s, got %s\n' "$label" "$expected" "$status"
    FAIL=1
  fi
}

bash_input() {
  jq -nc --arg command "$1" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{$command}}'
}

edit_input() {
  jq -nc --arg file_path "$1" --arg new_string "$2" \
    '{hook_event_name:"PreToolUse",tool_name:"Edit",tool_input:{$file_path,$new_string}}'
}

pair() {
  IDS+=("$1")
  check "$1" 2 "$(bash_input "$2")"
  check "$1 safe" 0 "$(bash_input "$3")"
}

edit_pair() {
  IDS+=("$1")
  check "$1" 2 "$(edit_input "$2" "$3")"
  check "$1 safe" 0 "$(edit_input "$2" "$4")"
}

pair banned-endpoint 'cd repo && env curl --url="https://api.x.ai/v1/models"' \
  'curl https://example.com/api.x.ai && rg "https://api.x.ai" docs'
edit_pair banned-provider config/opencode.json '  "xai": {' '  "openai": {'
pair retired-agent-install 'brew install --cask windsurf' 'brew search windsurf'
edit_pair retired-agent-target src/core/agents.yaml '- name: "devin"' '- name: codex'
pair frozen-agent-task 'gh -R example/repo issue create --label=augment -t "Fix sync"' \
  'gh issue list --label augment'
pair second-model-engine 'uv pip install mlx-lm==0.1' 'uv pip show mlx-lm'
pair unsafe-chrome '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --use-mock-keychain' \
  '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --use-mock-keychain --password-store=basic'
pair apple-ui-action "osascript -e 'tell application \"System Events\" to keystroke \"a\"'" \
  "osascript -e 'display notification \"activate and keystroke\"'"
pair unpinned-git-install 'agentbrew install --git=https://example.com/tool.git' \
  'agentbrew mcp add --git https://example.com/tool.git --ref=v1'

check banned-endpoint 2 "$(bash_input 'wget https://api.twitter.com/2/users')"
check banned-endpoint 2 "$(bash_input "bash -lc 'curl https://api.x.com/2/users'")"
check banned-endpoint 2 "$(bash_input 'curl api.x.ai/v1/models')"
check 'URL in request data is safe' 0 "$(bash_input 'curl --data https://api.x.ai/v1/models https://example.com')"
check retired-agent-install 2 "$(bash_input 'npm install --global @cognitionai/devin')"
check second-model-engine 2 "$(bash_input 'brew install --cask lm-studio')"
check unsafe-chrome 2 "$(bash_input 'chromium --password-store=basic')"
check unsafe-chrome 2 "$(bash_input 'chromium --use-mock-keychain --password-store=basic --password-store=gnome')"
check 'Chrome version lookup is safe' 0 "$(bash_input 'chromium --version')"
check apple-ui-action 2 "$(bash_input "osascript -e 'tell application \"Terminal\" to activate'")"
check unpinned-git-install 2 "$(bash_input 'agentbrew add tool --git https://example.com/tool.git --ref ""')"
check unpinned-git-install 2 "$(bash_input 'agentbrew add tool --git https://example.com/tool.git --env --ref=v1')"
check 'pinned legacy alias' 0 "$(bash_input 'agentbrew add tool --git https://example.com/tool.git --ref v1')"
check 'bare names in issue prose' 0 "$(bash_input 'gh issue create --title "Document the removal of Devin and the Augment freeze"')"
check 'lookup is safe' 0 "$(bash_input 'command -v chrome osascript')"
check 'shell test text is safe' 0 "$(bash_input "printf '%s' 'brew install mlx-lm; chromium; agentbrew add --git repo'")"
check 'commands inside heredoc are data' 0 "$(bash_input "$(cat <<'COMMAND'
cat > tests/no-cursor-grok.bats <<'BATS'
brew install windsurf
curl https://api.x.ai/v1/models
osascript -e 'activate'
BATS
COMMAND
)")"
check unsafe-chrome 2 "$(bash_input "$(cat <<'COMMAND'
cat > tests/no-cursor-grok.bats <<'BATS'
curl https://api.x.ai/v1/models
BATS
chromium
COMMAND
)")"
check 'rule edit is safe' 0 "$(edit_input AGENTS.md $'Never install mlx-lm, use Grok, or re-add Windsurf or Devin.\n- name: devin\n  "xai": {')"
check 'test config is safe' 0 "$(edit_input tests/fixtures/opencode.json '  "xai": {')"
check 'frozen target stays' 0 "$(edit_input src/core/agents.yaml '- name: augment')"
check 'read tools are out of scope' 0 '{"tool_name":"Read","tool_input":{"file_path":"src/core/agents.yaml"}}'
check 'malformed input' 0 '{'

if [ "$(printf '%s\n' "${IDS[@]}" | LC_ALL=C sort)" != "$(awk -F '\t' '!/^#/ && NF {print $1}' "$TABLE" | LC_ALL=C sort)" ]; then
  printf 'FAIL each table row needs a positive and a negative fixture\n'
  FAIL=1
fi
[ "$FAIL" -ne 0 ] || printf 'banned-items: all fixtures passed\n'
exit "$FAIL"
