#!/usr/bin/env bash
# Print one repository#issue field per gap. Never publish a partial inventory.
set -o pipefail
# shellcheck source=tests/helpers.bash
source "$(dirname "$0")/tests/helpers.bash"
gaps="$(list_task_gaps)" || exit 2
if [ -n "$gaps" ]; then printf '%s\n' "$gaps"; fi
