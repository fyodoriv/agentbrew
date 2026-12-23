#!/bin/bash
# agentbrew/hooks/checks/code-no-timestamps.sh
#
# **Hook**: code-no-timestamps
# **Event**: PreToolUse on Write|Edit
# **Verdict**: block
# **Source rule**: no current rule text ("Code Has No Time Stamps"); this hook header states the rule
#
# Blocks Write|Edit operations that introduce a literal YYYY-MM-DD date
# comment into source-shaped files. The rule exists because timestamps
# in code drift the moment the code is reviewed / merged / rebased —
# they become noise that future readers have to filter through. The
# canonical replacement is a relative reference ("after the cleanup pass"
# or "during the 2026-Q2 refactor") or a ticket reference, both of
# which retain their meaning over time.
#
# **What gets blocked**:
#   - `// 2026-05-27 — added the foo`
#   - `# 2026-05-27: refactor` in shell / python
#   - `/* 2024-11-15 */` in JS / CSS / Java
#   - `* 2025-01-01` in JSDoc
#   - A date later in a comment: `// Last updated 2026-05-27`,
#     `//2026-05-27 quick fix`, `x = 1; // As of 2026-05-27 ...`
#
# **What does NOT get blocked**:
#   - Year-only references: `// 2026 refactor`
#   - Range references: `// 2024-Q1 through 2026-Q2`
#   - A date inside a word, path or URL: `// see https://x.example.com/2026-05-27/`,
#     `# release v2026-05-27`, `fetch("https://x.example.com/?day=2026-05-27")`
#   - Edits to non-source files (.md, .mdx, .rst, .txt, .yaml, .yml,
#     .json — these legitimately track dated context like CHANGELOG entries)
#   - Test and fixture files (`*.test.*`, `*.spec.*`, `*_test.*`, `*.bats`,
#     `test/`, `tests/`, `__tests__/`, `fixtures/`, `testdata/`): their
#     strings and pinned clocks often hold dates on purpose
#   - An Edit whose dated comment is already in `old_string`: only dates
#     the edit adds are flagged, so an unchanged dated line never blocks
#
# A date after a comment marker inside a string literal in source code
# still blocks: the regex has no sense of quoting.
#
# **Bypass**: `HOOK_BYPASS_CODE_NO_TIMESTAMPS=1` env var skips this hook
# (for the rare case where a date stamp IS the right move — e.g. a
# generated banner, a TODO tied to a deadline you want visible).
#
# **Test**: `bash code-no-timestamps.test.sh`

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Resolve lib/ — sibling in source layout (agentbrew/hooks/checks/foo.sh → ../lib/),
# subdir in deploy layout (~/.claude/codeassist/hooks-scripts/foo.sh → ./lib/).
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="code-no-timestamps"

# Honor explicit bypass
if [ "${HOOK_BYPASS_CODE_NO_TIMESTAMPS:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_CODE_NO_TIMESTAMPS=1"
fi

INPUT="$(read_hook_stdin)"
export HOOK_EVENT_NAME
HOOK_EVENT_NAME="$(json_get "$INPUT" '.hook_event_name')"
export HOOK_TOOL_NAME
HOOK_TOOL_NAME="$(json_get "$INPUT" '.tool_name')"

# Only fire on Write or Edit
if [ "$HOOK_TOOL_NAME" != "Write" ] && [ "$HOOK_TOOL_NAME" != "Edit" ]; then
  verdict_bypass "$HOOK_ID" "tool $HOOK_TOOL_NAME is not Write|Edit"
fi

# Skip files that legitimately track dates (docs, configs).
FILE_PATH="$(json_get "$INPUT" '.tool_input.file_path')"
case "$FILE_PATH" in
  *.md|*.markdown|*.mdx|*.rst|*.txt|*.yaml|*.yml|*.json|*.toml|*CHANGELOG*|*HISTORY*|*RELEASE*)
    verdict_bypass "$HOOK_ID" "file $FILE_PATH legitimately tracks dates"
    ;;
esac

# Skip test and fixture files: dated strings and pinned clocks are data there.
case "$FILE_PATH" in
  *.test.*|*.spec.*|*_test.*|*/test_*|*.bats|*/test/*|*/tests/*|*/__tests__/*|*/fixtures/*|*/__fixtures__/*|*/testdata/*)
    verdict_bypass "$HOOK_ID" "file $FILE_PATH is a test or fixture"
    ;;
esac

# The content to check varies by tool:
#   Write: .tool_input.content (full file body)
#   Edit:  .tool_input.new_string (replacement text only)
CONTENT=""
if [ "$HOOK_TOOL_NAME" = "Write" ]; then
  CONTENT="$(json_get "$INPUT" '.tool_input.content')"
else
  CONTENT="$(json_get "$INPUT" '.tool_input.new_string')"
fi

if [ -z "$CONTENT" ]; then
  verdict_bypass "$HOOK_ID" "no content to check"
fi

# The check has two parts. Year range 2020-2099 avoids matching version
# strings like "2.0.1-rc1" or path segments like "v1-20".
#   1. A comment mark (`//`, `#`, `/*`, `*`), blanks, then a date.
#   2. A comment that starts a line or follows a blank (`*` only at the start
#      of a line, so `a * b` is not a comment), then a date anywhere later in
#      that line. The date must not continue a word, path or URL, so
#      `https://x/2026-05-27/` and `v2026-05-27` stay allowed.
DATE_REGEX='20[2-9][0-9]-[01][0-9]-[0-3][0-9]'
MARK_THEN_DATE="(//|#|/\\*|\\*)[[:space:]]+$DATE_REGEX"
COMMENT_START="(^[[:space:]]*\\*|(^|[[:space:]])(//|#|/\\*))"
DATE_IN_COMMENT="$COMMENT_START(.*[^[:alnum:]/._-])?$DATE_REGEX"
TIMESTAMP_REGEX="$MARK_THEN_DATE|$DATE_IN_COMMENT"

# The dates that follow a comment marker in the text on stdin, one per line.
dated_comment_dates() {
  { grep -oE "$TIMESTAMP_REGEX" || true; } | { grep -oE "$DATE_REGEX" || true; } | sort -u
}

NEW_DATES="$(dated_comment_dates <<<"$CONTENT")"

# An Edit flags only the dates it adds. A dated comment that is already in
# old_string is someone else's line, and the edit only keeps it.
if [ -n "$NEW_DATES" ] && [ "$HOOK_TOOL_NAME" = "Edit" ]; then
  OLD_DATES="$(dated_comment_dates <<<"$(json_get "$INPUT" '.tool_input.old_string')")"
  if [ -n "$OLD_DATES" ]; then
    NEW_DATES="$(comm -23 <(printf '%s\n' "$NEW_DATES") <(printf '%s\n' "$OLD_DATES"))"
    if [ -z "$NEW_DATES" ]; then
      verdict_allow "$HOOK_ID" "dated comments only in unchanged text"
    fi
  fi
fi

if [ -n "$NEW_DATES" ]; then
  # Extract the first matching line for the error message — agents
  # appreciate the specific offending text more than a generic rule cite.
  FIRST_DATE="$(head -n1 <<<"$NEW_DATES")"
  OFFENDING="$({ grep -nE "$TIMESTAMP_REGEX" <<<"$CONTENT" || true; } | { grep -F "$FIRST_DATE" || true; } | head -n1)"
  verdict_block "$HOOK_ID" "Code Has No Time Stamps (IRON LAW): found '$OFFENDING' in $FILE_PATH.
Timestamps in code drift the moment the code is reviewed/merged/rebased.
Use a relative reference ('during the 2026-Q2 refactor'), a ticket ID
('PROJ-123 cleanup'), or omit the date entirely. Bypass:
HOOK_BYPASS_CODE_NO_TIMESTAMPS=1 (use sparingly — generated banners only)."
fi

verdict_allow "$HOOK_ID" "no timestamps in content"
