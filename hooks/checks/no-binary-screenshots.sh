#!/bin/bash
# agentbrew/hooks/checks/no-binary-screenshots.sh
#
# **Hook**: no-binary-screenshots
# **Event**: PreToolUse on Bash
# **Verdict**: block
# **Source rule**: templates/AGENTS.md:370 "Never Commit Screenshots to Repos (IRON LAW)"
#                  + templates/AGENTS.md:396 "Don't Screenshot Test Output (IRON LAW)"
#
# Blocks `git add` of PNG/JPG/JPEG/GIF/WEBP/BMP files outside the
# `__storyshots__/` storybook visual-regression baseline directory.
# Binary screenshots committed to source control compound: 200 PNGs at
# 200KB each = 40MB of dead weight in every clone, forever. The
# canonical alternative is a transient file in /tmp + a link in the PR
# body (GitHub hosts the image once uploaded; the repo stays clean).
#
# **What gets blocked**:
#   - `git add foo.png`
#   - `git add screenshots/dashboard.jpg`
#   - `git add docs/error.gif`
#
# **What does NOT get blocked**:
#   - `git add **/__storyshots__/*.png` — storybook visual baselines
#   - `git add web/visual/__screenshots__/home-linux.png` and
#     `git add e2e/home.spec.ts-snapshots/home-linux.png` — Playwright
#     `toHaveScreenshot` baselines (approved visual-regression pictures)
#   - `git add docs/architecture.svg` — SVG is text, not a binary screenshot
#   - `git add public/favicon.png` — root-level brand assets (small + stable)
#   - `git add fixtures/test-image.png` — test data tied to a `.test.` neighbor
#
# **Bypass**: `HOOK_BYPASS_NO_BINARY_SCREENSHOTS=1` for legitimate brand
# assets / fixtures that aren't covered by the path heuristics above.

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="no-binary-screenshots"

if [ "${HOOK_BYPASS_NO_BINARY_SCREENSHOTS:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_NO_BINARY_SCREENSHOTS=1"
fi

INPUT="$(read_hook_stdin)"
# Read the fixed metadata and the (possibly multiline) command in one jq call.
FIELDS="$(json_get "$INPUT" '(.hook_event_name // ""), (.tool_name // ""), (.tool_input.command // "")')"
export HOOK_EVENT_NAME="${FIELDS%%$'\n'*}"
FIELDS="${FIELDS#*$'\n'}"
export HOOK_TOOL_NAME="${FIELDS%%$'\n'*}"
COMMAND="${FIELDS#*$'\n'}"

if [ "$HOOK_TOOL_NAME" != "Bash" ]; then
  verdict_bypass "$HOOK_ID" "tool $HOOK_TOOL_NAME is not Bash"
fi

if [ -z "$COMMAND" ]; then
  verdict_bypass "$HOOK_ID" "no command"
fi

if [[ "$COMMAND" != *git* || "$COMMAND" != *add* ]]; then
  verdict_bypass "$HOOK_ID" "not git add"
fi

CWD=""
if [[ "$INPUT" == *'"cwd"'* ]]; then
  CWD="$(json_get "$INPUT" '.cwd')"
fi
BLOCKED_FILES="$(hook_python -S "$__HOOK_LIB_DIR/git-staging.py" --screenshots "$CWD" <<<"$COMMAND")" ||
  verdict_block "$HOOK_ID" "Could not check Git arguments. Check the hook Python installation."

if [ -n "$BLOCKED_FILES" ]; then
  verdict_block "$HOOK_ID" "Binary screenshots committed to repo compound forever (200 PNGs × 200KB = 40MB in every clone). Blocked: $BLOCKED_FILES.
Canonical alternative: upload to GitHub via the PR body (drag-drop image into the body editor; GitHub hosts it). For visual-regression baselines, put them under \`__storyshots__/\`, \`__screenshots__/\` or a Playwright \`<spec>-snapshots/\` folder. Bypass: HOOK_BYPASS_NO_BINARY_SCREENSHOTS=1."
fi

verdict_allow "$HOOK_ID" "no prohibited screenshots"
