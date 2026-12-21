#!/bin/bash
# agentbrew/hooks/checks/doc-hygiene.sh
#
# **Hook**: doc-hygiene
# **Event**: PostToolUse on Write|Edit
# **Verdict**: warn
# **Source rule**: shared-rules.md "Timeless committed content (IRON LAW)"
#
# Warns after an edit to a `*.md` file when the text the edit ADDED holds:
#   - a relative link whose target file does not exist, or
#   - (skills, rules, AGENTS.md and CLAUDE.md only) a PR number, a branch
#     name, or a `## Status` heading.
#
# Only added text is checked. Links and lines that an Edit's old text already
# held stay silent, as does anything inside a fenced code block. External
# links, `#anchor` links and absolute paths are never checked.
#
# **Bypass**: `HOOK_BYPASS_DOC_HYGIENE=1`
# **Test**: `bash doc-hygiene.test.sh`

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="doc-hygiene"

if [ "${HOOK_BYPASS_DOC_HYGIENE:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_DOC_HYGIENE=1"
fi

INPUT="$(read_hook_stdin)"
export HOOK_EVENT_NAME
HOOK_EVENT_NAME="$(json_get "$INPUT" '.hook_event_name')"
export HOOK_TOOL_NAME
HOOK_TOOL_NAME="$(json_get "$INPUT" '.tool_name')"

if [ "$HOOK_TOOL_NAME" != "Write" ] && [ "$HOOK_TOOL_NAME" != "Edit" ]; then
  verdict_bypass "$HOOK_ID" "tool $HOOK_TOOL_NAME is not Write|Edit"
fi

FILE_PATH="$(json_get "$INPUT" '.tool_input.file_path')"
case "$FILE_PATH" in
  *.md) ;;
  *) verdict_bypass "$HOOK_ID" "not a markdown file" ;;
esac

if [ "$HOOK_TOOL_NAME" = "Write" ]; then
  added="$(json_get "$INPUT" '.tool_input.content')"
  removed=""
else
  added="$(json_get "$INPUT" '.tool_input.new_string')"
  removed="$(json_get "$INPUT" '.tool_input.old_string')"
fi
[ -n "$added" ] || verdict_bypass "$HOOK_ID" "no added text"

case "$FILE_PATH" in
  /*) ;;
  *)
    cwd="$(json_get "$INPUT" '.cwd')"
    FILE_PATH="${cwd:-$PWD}/$FILE_PATH"
    ;;
esac
file_dir="${FILE_PATH%/*}"

# Text outside fenced code blocks, one line per source line.
prose() {
  awk '/^[[:space:]]*(```|~~~)/ { fence = !fence; next } !fence { print }' <<<"$1"
}

added_prose="$(prose "$added")"
removed_prose="$(prose "$removed")"

findings=""
add_finding() { findings="${findings}${findings:+
}  - $1"; }

# Relative link targets: the part inside `](...)`.
link_targets() {
  awk '{
    line = $0
    while (match(line, /\]\([^)[:space:]]+/)) {
      print substr(line, RSTART + 2, RLENGTH - 2)
      line = substr(line, RSTART + RLENGTH)
    }
  }' <<<"$1"
}

old_links="$(link_targets "$removed_prose")"
while IFS= read -r target; do
  [ -n "$target" ] || continue
  if [ -n "$old_links" ] && grep -Fxq -- "$target" <<<"$old_links"; then continue; fi
  path="${target#<}"
  path="${path%>}"
  case "$path" in
    ""|"#"*|"/"*|"~"*|*"://"*|mailto:*|*"{"*|*"$"*|*"%"*) continue ;;
  esac
  path="${path%%#*}"
  path="${path%%\?*}"
  [ -n "$path" ] || continue
  if [ ! -e "$file_dir/$path" ]; then
    add_finding "link target does not exist: $target"
  fi
done <<<"$(link_targets "$added_prose")"

# Volatile content belongs in PR bodies, not in committed guidance.
base="${FILE_PATH##*/}"
case "$base" in
  SKILL.md|skill.md|AGENTS.md|CLAUDE.md|shared-rules.md) volatile=1 ;;
  *) case "$FILE_PATH" in */rules/*) volatile=1 ;; *) volatile=0 ;; esac ;;
esac

# Tokens (the part of a match that names the thing) in the added text that
# the old text did not already hold.
new_matches() {
  local pattern="$1" token="$2" found old
  found="$({ grep -Eoi -- "$pattern" <<<"$added_prose" | grep -Eo -- "$token" || true; })"
  [ -n "$found" ] || return 0
  old="$({ grep -Eoi -- "$pattern" <<<"$removed_prose" | grep -Eo -- "$token" || true; })"
  if [ -z "$old" ]; then printf '%s\n' "$found"; return 0; fi
  grep -Fvx -f <(printf '%s\n' "$old") <<<"$found" || true
}

if [ "$volatile" = 1 ]; then
  pr_pattern='(^|[^A-Za-z0-9&/])#[0-9]+([^A-Za-z0-9]|$)|(^|[^A-Za-z])(PR|pull request) ?#?[0-9]+|/pull/[0-9]+'
  branch_pattern='\bbranch(es)?[: ]+`?[A-Za-z0-9._-]+/[A-Za-z0-9._/-]+'
  status_pattern='^#{1,6}[[:space:]]+status[[:space:]]*$'
  if [ -n "$(new_matches "$pr_pattern" '[0-9]+')" ]; then
    add_finding "PR number added; track delivery in the PR body, not in committed guidance"
  fi
  if [ -n "$(new_matches "$status_pattern" '.+')" ]; then
    add_finding "## Status heading added; track delivery in the PR body"
  fi
  if [ -n "$(new_matches "$branch_pattern" '[A-Za-z0-9._-]+/[A-Za-z0-9._/-]+')" ]; then
    add_finding "branch name added; branch names go stale"
  fi
fi

if [ -z "$findings" ]; then
  verdict_allow "$HOOK_ID" "no doc hygiene findings"
fi

verdict_warn "$HOOK_ID" "${FILE_PATH##*/} edit adds content that goes stale or breaks:
$findings
Fix the link or remove the volatile text (shared-rules.md: Timeless committed content). Bypass: HOOK_BYPASS_DOC_HYGIENE=1."
