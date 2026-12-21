#!/bin/bash
set -euo pipefail

repo=fyodoriv/agentbrew
created="${CREATED:->=${SINCE:-2026-11-25}}"
workflow_runs() {
  gh run list --repo "github.com/$repo" --workflow "$1" --limit 50 \
    --created "$created" --json databaseId --jq '.[].databaseId'
}

runs="$(workflow_runs 'macOS nightly')"
# Before macOS moved to the nightly workflow, CI ran the verification job.
# Include that history for explicit windows without scanning Linux CI by default.
if [ -n "${CREATED:-}" ]; then
  legacy_runs="$(workflow_runs CI)"
  runs+=$'\n'"$legacy_runs"
fi
missing=0

while IFS= read -r run; do
  [ -n "$run" ] || continue
  base="repos/$repo/actions/runs/$run"
  attempts="$(gh api "$base/jobs?filter=all&per_page=100" --hostname github.com --paginate --jq '
    .jobs[]
    | select(.name == "verify (macos-latest)" and .started_at and .completed_at)
    | select(((.completed_at | fromdate) - (.started_at | fromdate)) > 2400)
    | .run_attempt')"
  [ -n "$attempts" ] || continue

  artifacts="$(gh api "$base/artifacts?per_page=100" --hostname github.com --paginate --jq '
    .artifacts[].name')"
  while IFS= read -r attempt; do
    if ! grep -Fxq "gate-log-macos-latest-attempt-$attempt" <<< "$artifacts"; then
      missing=$((missing + 1))
      break
    fi
  done <<< "$attempts"
done <<< "$runs"

printf '%s\n' "$missing"
