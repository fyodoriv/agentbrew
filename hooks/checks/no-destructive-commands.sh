#!/bin/bash
# Bypass: HOOK_BYPASS_NO_DESTRUCTIVE_COMMANDS=1
set -euo pipefail

hook_dir="${BASH_SOURCE[0]%/*}"
[[ "${BASH_SOURCE[0]}" == */* ]] || hook_dir=.
hook_dir="$(CDPATH='' cd -- "${hook_dir:-/}" && pwd)"
if [ -d "$hook_dir/lib" ]; then lib="$hook_dir/lib"; else lib="$hook_dir/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$lib/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$lib/verdict.sh"

readonly HOOK_ID="no-destructive-commands"
if [ "${HOOK_BYPASS_NO_DESTRUCTIVE_COMMANDS:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_NO_DESTRUCTIVE_COMMANDS=1"
fi

input="$(read_hook_stdin)"
export HOOK_EVENT_NAME HOOK_TOOL_NAME
HOOK_EVENT_NAME="$(json_get "$input" '.hook_event_name')"
HOOK_TOOL_NAME="$(json_get "$input" '.tool_name')"
[ "$HOOK_TOOL_NAME" = Bash ] || verdict_bypass "$HOOK_ID" "tool is not Bash"

command_text="$(json_get "$input" '.tool_input.command')"
# Screen only for possible matches. Pass the original words to the lexer.
screen="${command_text//\'/}"
screen="${screen//\"/}"
screen="${screen//\\/}"
classify_scope=all
case "$screen" in
  *stash*drop*|*stash*clear*|*repo*delete*|*pr*merge*admin*|*rm*-[fRr]*|*rm*-[A-Za-z]*[fRr]*|*rm*--recursive*|*rm*--force*) ;;
  *npm*publish*) classify_scope=npm ;;
  *) verdict_allow "$HOOK_ID" "no guarded command to check" ;;
esac

if ! decision="$(printf '%s' "$command_text" | hook_python -S "$lib/destructive-command.py" "$classify_scope" 2>/dev/null)"; then
  verdict_block "$HOOK_ID" "The command could not be checked. Use a read-only command to inspect the target."
fi
case "$decision" in
  stash) verdict_block "$HOOK_ID" "Git stashes are shared across worktrees. Ask the owner before discarding one." ;;
  repo-delete) verdict_block "$HOOK_ID" "Repository deletion requires the owner." ;;
  admin-merge) verdict_block "$HOOK_ID" "Use an ordinary pull request merge after the required checks pass." ;;
  npm-publish) verdict_block "$HOOK_ID" "Use npm pack --dry-run to inspect the package. The owner publishes from a real terminal." ;;
  recursive-delete) verdict_block "$HOOK_ID" "Use a verified temporary or session scratch descendant for recursive forced deletion. Check the destination first." ;;
  allow) verdict_allow "$HOOK_ID" "no guarded operation detected" ;;
  *) verdict_block "$HOOK_ID" "The command could not be checked. Use a read-only command to inspect the target." ;;
esac
