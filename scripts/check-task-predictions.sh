#!/usr/bin/env bash
# Compare the checkout with the PR base, or the merge base for local changes.
set -euo pipefail

base="${1:?expected a base revision}"
if [[ ! -f TASKS.md ]]; then
  echo "No TASKS.md to check."
  exit 0
fi

# Only an absent path means an empty baseline. A failed Git read must stop the gate.
entry="$(git ls-tree --name-only "$base" -- TASKS.md)"
baseline=""
if [[ -n "$entry" ]]; then
  baseline="$(git show "$base:TASKS.md")"
fi
node skill-plugins/workflow/pre-register/scripts/check-preregistration.mjs \
  TASKS.md --baseline <(printf '%s\n' "$baseline")
