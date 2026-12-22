#!/bin/bash
# Give the Python publication commands only the URL from S20's settings.
# shellcheck source=SCRIPTDIR/tests/helpers.bash
source "$(dirname "$0")/tests/helpers.bash" || exit 1
if [ -n "$REVAMP_SETTINGS_ERROR" ]; then
  echo "$REVAMP_SETTINGS_ERROR" >&2
  exit 1
fi
if [ -z "$DAILY_REPORT_URL" ]; then
  echo "Set REVAMP_DAILY_REPORT_URL in $REVAMP_SETTINGS or export it." >&2
  exit 1
fi
printf '%s' "$DAILY_REPORT_URL"
