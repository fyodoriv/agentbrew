#!/bin/bash
# Personal ChatGPT judge. The Stop hook accepts only the no-argument form.
set -euo pipefail
lib="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=./stdin-json.sh
source "$lib/stdin-json.sh"
# shellcheck disable=SC1091
source "$HOME/.config/oss-readiness/oss-readiness.env" 2>/dev/null || exit 2
export OSS_READINESS_INTERNAL_PATTERN
hook_python "$lib/goal-judge-hosted.py" "$@"
