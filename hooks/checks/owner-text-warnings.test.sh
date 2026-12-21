#!/bin/bash
set -euo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/owner-text-warnings.sh"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/owner-text-warnings.XXXXXX")"
trap 'rm -rf -- "$SCRATCH"' EXIT
export HOOK_DECISIONS_LOG="$SCRATCH/decisions.jsonl"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git init -q "$SCRATCH"
cd "$SCRATCH"

failures=0
check() {
  local label="$1" expected="$2" input="$3" rc=0
  bash "$SCRIPT" <<<"$input" >out 2>err || rc=$?
  if [[ "$rc" != 0 ]]; then
    printf 'FAIL %s (expected exit 0, got %s)\n' "$label" "$rc"
  elif [[ "$expected" == silent && ! -s out && ! -s err ]]; then
    printf 'PASS %s\n' "$label"
    return
  elif [[ "$expected" == id && ! -s out ]] && grep -q 'WARN.*title' err; then
    printf 'PASS %s\n' "$label"
    return
  elif [[ "$expected" == scope || "$expected" == owner ]] &&
    grep -q 'WARN' err &&
    jq -e --arg marker "$expected" '
      .hookSpecificOutput.hookEventName == "PostToolUse"
      and (.hookSpecificOutput.additionalContext | contains($marker))
      and (has("decision") | not)' out >/dev/null; then
    printf 'PASS %s\n' "$label"
    return
  else
    printf 'FAIL %s (expected %s)\n' "$label" "$expected"
  fi
  failures=$((failures + 1))
}

stop() {
  jq -nc --arg message "$1" '{hook_event_name:"Stop", last_assistant_message:$message}'
}

edit() {
  jq -nc --arg path "$1" --arg new "$2" --arg old "${3:-}" '
    {hook_event_name:"PostToolUse", tool_name:"Edit",
     tool_input:{file_path:$path, new_string:$new, old_string:$old}}'
}

check 'bare issue warns' id "$(stop 'I updated #123.')"
check 'bare PR warns' id "$(stop 'PR 123 is ready.')"
check 'qualified issue still needs a title' id "$(stop 'See owner/repo#123.')"
check 'plain title is silent' silent "$(stop 'See #123 Fix the spinner.')"
check 'separated title is silent' silent "$(stop 'See PR 123 — Fix the spinner.')"
check 'titled Markdown link is silent' silent "$(stop 'See [#123 Fix the spinner](https://github.example.com/owner/repo/issues/123).')"
check 'title-only Markdown link is silent' silent "$(stop 'See [Fix the spinner](https://github.example.com/owner/repo/issues/123).')"
check 'numeric Markdown link still warns' id "$(stop 'See [#123](https://github.example.com/owner/repo/issues/123).')"
check 'title does not mask next bare ID' id "$(stop 'See #123 Fix the spinner and #456.')"
check 'code and quotes are silent' silent "$(stop $'\x60gh pr view 123\x60\n\n~~~bash\nPR 21\n~~~\n> Quoted #123\nhttps://example.com/page#123')"
check 'closing fence inside longer fence is ignored' silent "$(stop $'\x60\x60\x60\x60text\n\x60\x60\x60\n#123\n\x60\x60\x60\x60')"

printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"Earlier #456."}]}}' \
  '{"type":"assistant","message":{"content":[{"type":"text","text":"See PR 123."}]}}' \
  '{"type":"user","message":{"content":"Ignore this."}}' > transcript.jsonl
fallback="$(jq -nc --arg path "$PWD/transcript.jsonl" '{hook_event_name:"Stop", transcript_path:$path}')"
check 'transcript is used when the host omits the reply' id "$fallback"
check 'host reply takes priority over transcript' silent "$(jq '.last_assistant_message = "Done."' <<<"$fallback")"

check 'ambiguous identifier warns on edit' scope "$(edit doc.md 'Use globalState here.')"
check 'ambiguous phrase warns on edit' scope "$(edit doc.md 'This is global state.')"
check 'ambiguous singleton warns on edit' scope "$(edit server.ts 'class Singleton {}')"
check 'precise lifecycle scope is silent' silent "$(edit doc.md 'This uses browser-page scope.')"
check 'unchanged banned term is silent' silent "$(edit doc.md 'Avoid globalState.' 'Do not use globalState.')"
check 'whole term matching is silent inside another identifier' silent "$(edit server.ts 'const globalStateSnapshot = {};')"
check 'first owner can use both primitives' silent "$(edit owner.ts 'globalThis.cache = Symbol.for("key");')"
printf '%s\n' 'globalThis.cache = Symbol.for("key");' >owner.ts
git add -- owner.ts
check 'another access in the same owner is silent' silent "$(edit "$PWD/owner.ts" 'globalThis.other = {};')"
check 'second owner warns across primitives' owner "$(edit other.ts 'const key = Symbol.for("other");')"
check 'standalone runtime reference warns' owner "$(edit other.ts 'const registry = globalThis;')"
check 'prose mention is silent' silent "$(edit doc.md 'The owner owns globalThis and Symbol.for.')"
check 'source comment is silent' silent "$(edit other.ts '// The runtime binds globalThis.')"
check 'source string is silent' silent "$(edit other.ts 'const label = "globalThis";')"
check 'existing access in the edit is silent' silent "$(edit other.ts 'globalThis.other = 2;' 'globalThis.other = 1;')"
check 'Write checks new content' scope "$(jq -nc '{hook_event_name:"PostToolUse", tool_name:"Write", tool_input:{file_path:"doc.md", content:"Uses singleton."}}')"
HOOK_BYPASS_OWNER_TEXT_WARNINGS=1 check 'explicit bypass is silent' silent "$(stop 'See #123.')"
check 'bad JSON is silent' silent '{'

[[ "$failures" == 0 ]]
