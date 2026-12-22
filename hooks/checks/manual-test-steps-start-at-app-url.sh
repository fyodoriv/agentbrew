#!/bin/bash
# agentbrew/hooks/checks/manual-test-steps-start-at-app-url.sh
#
# **Hook**: manual-test-steps-start-at-app-url
# **Event**: PreToolUse on Bash
# **Verdict**: block
# **Source rule**: shared-rules.md:700 "Manual Test Steps Start at the App URL (IRON LAW)"
#
# Check the first instruction in an app test plan. Accept HTTPS app URLs and
# HTTP loopback URLs for local testing.
#
# **Bypass**: `HOOK_BYPASS_MANUAL_TEST_STEPS_START_AT_APP_URL=1` for the
# legitimate cases where local-env setup IS step 1 (e.g. a new repo
# bootstrap PR).

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"
# shellcheck source=../lib/gh-pr-body-from-command.sh
source "$__HOOK_LIB_DIR/gh-pr-body-from-command.sh"

readonly HOOK_ID="manual-test-steps-start-at-app-url"

if [ "${HOOK_BYPASS_MANUAL_TEST_STEPS_START_AT_APP_URL:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_MANUAL_TEST_STEPS_START_AT_APP_URL=1"
fi

INPUT="$(read_hook_stdin)"
export HOOK_EVENT_NAME
HOOK_EVENT_NAME="$(json_get "$INPUT" '.hook_event_name')"
export HOOK_TOOL_NAME
HOOK_TOOL_NAME="$(json_get "$INPUT" '.tool_name')"

if [ "$HOOK_TOOL_NAME" != "Bash" ]; then
  verdict_bypass "$HOOK_ID" "tool $HOOK_TOOL_NAME is not Bash"
fi

COMMAND="$(json_get "$INPUT" '.tool_input.command')"
if [ -z "$COMMAND" ]; then
  verdict_bypass "$HOOK_ID" "no command"
fi

# Only fire on gh pr create / edit
if ! gh_in_command_position "$COMMAND" 'pr[[:space:]]+(create|edit)'; then
  verdict_bypass "$HOOK_ID" "not gh pr create/edit"
fi

REPO_DIR="$(json_get "$INPUT" '.cwd')"
if [ -z "$REPO_DIR" ] || [ ! -d "$REPO_DIR" ]; then
  REPO_DIR="$PWD"
fi
if ! BODY="$(gh_pr_body_or_file "$COMMAND" "$REPO_DIR")"; then
  verdict_bypass "$HOOK_ID" "no readable PR body"
fi

# The shared reader returns the full command for multiline inline bodies.
# Keep only the quoted body so titles and shell arguments cannot supply a URL.
if [ "$BODY" = "$COMMAND" ]; then
  BODY="$(perl -0777 -ne 'print $2 if /(?:^|[[:blank:]])--body(?:=|[[:blank:]]+)(["\x27])((?:\\.|(?!\1).)*)\1/s' <<<"$COMMAND")"
fi

# Scan the first nonblank instruction in the first test-plan section.
status=0
awk '
  BEGIN { result = 1 }
  /^[[:blank:]]*##?[[:blank:]]+/ {
    if (result == 2) exit
    heading = tolower($0)
    if (heading ~ /^[[:blank:]]*##[[:blank:]]+(manual test steps|test plan|how to test|testing|to verify|steps to reproduce)([[:space:]:]|$)/) result = 2
    next
  }
  result == 2 && /[^[:space:]]/ {
    line = tolower($0)
    if (line ~ /(^|[^[:alnum:]_])(https:\/\/[[:alnum:]][[:alnum:].-]*|http:\/\/(localhost|127\.0\.0\.1))(:[0-9]+)?([\/?#[:space:]>)`"]|$)/) result = 0
    exit
  }
  END { exit result }
' <<<"$BODY" || status=$?

if [ "$status" = "1" ]; then
  verdict_bypass "$HOOK_ID" "no manual-test-steps section detected"
fi

if [ "$status" != "0" ]; then
  verdict_block "$HOOK_ID" "Manual Test Steps Start at the App URL (IRON LAW): The first test-plan instruction needs an HTTPS app URL or an HTTP loopback URL.
Give reviewers the URL to open first. For example
  - https://staging.example.org/releases
  - http://localhost:3000 (local-only PRs)
Bypass: HOOK_BYPASS_MANUAL_TEST_STEPS_START_AT_APP_URL=1 (only for repo-bootstrap PRs where local setup IS step 1)."
fi

verdict_allow "$HOOK_ID" "manual test steps reference an app URL"
