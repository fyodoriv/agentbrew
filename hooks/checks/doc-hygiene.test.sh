#!/bin/bash
# Fixture test for doc-hygiene.sh. Run: bash doc-hygiene.test.sh
set -euo pipefail

script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/doc-hygiene.sh"
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
jq_bin="$(command -v jq)"
mkdir -p "$fixture/docs" "$fixture/skills/demo"
printf '# Exists\n' > "$fixture/docs/exists.md"

fails=0
# run_case label payload expected_exit [required_text] [forbidden_text]
run_case() {
  local label="$1" payload="$2" expected="$3" message="${4:-}" absent="${5:-}" rc=0 output
  output=$(env -u HOOK_BYPASS_DOC_HYGIENE HOOK_DECISIONS_LOG="$fixture/decisions.jsonl" \
    /bin/bash "$script" <<<"$payload" 2>&1) || rc=$?
  if [[ "$rc" != "$expected" ]]; then
    printf 'FAIL %s: expected exit %s, got %s: %s\n' "$label" "$expected" "$rc" "$output" >&2
    fails=$((fails + 1)); return
  fi
  if [[ -n "$message" && "$output" != *"$message"* ]]; then
    printf 'FAIL %s: missing %s in: %s\n' "$label" "$message" "$output" >&2
    fails=$((fails + 1)); return
  fi
  if [[ -n "$absent" && "$output" == *"$absent"* ]]; then
    printf 'FAIL %s: unexpected %s in: %s\n' "$label" "$absent" "$output" >&2
    fails=$((fails + 1)); return
  fi
  printf 'ok   %s: exit %s\n' "$label" "$rc"
}

edit() { "$jq_bin" -nc --arg f "$1" --arg o "$2" --arg n "$3" '{hook_event_name:"PostToolUse",tool_name:"Edit",tool_input:{file_path:$f,old_string:$o,new_string:$n}}'; }
write() { "$jq_bin" -nc --arg f "$1" --arg c "$2" '{hook_event_name:"PostToolUse",tool_name:"Write",tool_input:{file_path:$f,content:$c}}'; }

doc="$fixture/docs/guide.md"
skill="$fixture/skills/demo/SKILL.md"

# Links.
run_case "Existing folder is silent" "$(edit "$doc" 'x' 'See [skills](../skills/).')" 0 "" "WARN"
run_case "Missing folder warns" "$(edit "$doc" 'x' 'See [gone](../missing/).')" 0 "link target does not exist: ../missing/"
run_case "Broken relative link warns" "$(edit "$doc" 'x' 'See [gone](missing.md).')" 0 "link target does not exist: missing.md"
run_case "Valid relative link is silent" "$(edit "$doc" 'x' 'See [ok](exists.md).')" 0 "" "WARN"
run_case "Link with valid anchor is silent" "$(edit "$doc" 'x' 'See [ok](exists.md#top).')" 0 "" "WARN"
run_case "Broken link with anchor warns once" "$(edit "$doc" 'x' 'See [no](nope.md#top).')" 0 "nope.md#top"
run_case "External link is silent" "$(edit "$doc" 'x' 'See [web](https://example.com/a).')" 0 "" "WARN"
run_case "Anchor-only link is silent" "$(edit "$doc" 'x' 'See [here](#section).')" 0 "" "WARN"
run_case "Absolute link is silent" "$(edit "$doc" 'x' 'See [root](/docs/a.md).')" 0 "" "WARN"
run_case "Link the edit kept is silent" "$(edit "$doc" 'See [gone](missing.md).' 'See [gone](missing.md) now.')" 0 "" "WARN"
run_case "Link in a code fence is silent" "$(write "$doc" $'```md\n[x](missing.md)\n```\n')" 0 "" "WARN"
run_case "Write with a broken link warns" "$(write "$doc" $'# Doc\n[x](missing.md)\n')" 0 "missing.md"

# Volatile content in skills, rules and AGENTS.md.
run_case "PR number in SKILL.md warns" "$(edit "$skill" 'x' 'Fixed in #123 last week.')" 0 "PR number added"
run_case "PR word in SKILL.md warns" "$(edit "$skill" 'x' 'Landed in PR 456.')" 0 "PR number added"
run_case "Status heading in AGENTS.md warns" "$(edit "$fixture/AGENTS.md" 'x' $'## Status\n| a | b |')" 0 "Status heading"
run_case "Branch name in a rule warns" "$(edit "$fixture/rules/a.md" 'x' 'Work lives on branch fix/the-thing.')" 0 "branch name added"
run_case "Issue-free SKILL.md edit is silent" "$(edit "$skill" 'x' 'Run the check, then report.')" 0 "" "WARN"
run_case "PR number kept from old text is silent" "$(edit "$skill" 'Fixed in #123.' 'Fixed in #123 earlier.')" 0 "" "WARN"
run_case "PR number in plain docs is silent" "$(edit "$doc" 'x' 'Fixed in #123.')" 0 "" "WARN"
run_case "Heading anchor is not a PR number" "$(edit "$skill" 'x' 'See [a](#section-1) and C#2 notes.')" 0 "" "PR number"
run_case "PR number in a code fence is silent" "$(write "$skill" $'---\nname: demo\n---\n```\nfixed in #123\n```\n')" 0 "" "WARN"

# Scope.
run_case "Non-markdown file" "$(edit "$fixture/a.ts" 'x' 'fixed in #123 [x](missing.md)')" 0 "" "WARN"
run_case "Read-only tool" '{"hook_event_name":"PostToolUse","tool_name":"Read","tool_input":{"file_path":"a.md"}}' 0 "" "WARN"

# Bypass.
rc=0
out=$(HOOK_BYPASS_DOC_HYGIENE=1 HOOK_DECISIONS_LOG="$fixture/decisions.jsonl" /bin/bash "$script" <<<"$(edit "$skill" x 'fixed in #123')" 2>&1) || rc=$?
if [[ "$rc" != 0 || "$out" == *WARN* ]]; then printf 'FAIL bypass: exit %s: %s\n' "$rc" "$out" >&2; fails=$((fails + 1)); else printf 'ok   bypass env var\n'; fi

[[ "$fails" == 0 ]] || { printf '%s case(s) failed\n' "$fails" >&2; exit 1; }
