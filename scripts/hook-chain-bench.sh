#!/usr/bin/env bash
# Time a hook chain on one sample PreToolUse Bash event (`git status`): once as
# one process per check (the old wiring), once through the hook dispatcher.
# Prints the median CPU (user plus system) and median wall time of each, over
# --runs runs. Method and contract: docs/hook-protocol.md "Hook dispatcher".
#
# Usage: bash scripts/hook-chain-bench.sh [--runs N] [--front <agentbrew-hook>] <check-id>...
#   --runs N      runs per form (default 10)
#   --front BIN   ask this agentbrew-hook binary first, as sync does when the
#                 binary is on PATH (both forms use it: per check as
#                 `BIN run <id>`, and as the dispatcher's --front)
#
# The checks run from hooks/checks of this repo. Decision rows go to a scratch
# log, never to ~/.cache/agentbrew.
set -euo pipefail

runs=10
front=""
ids=()
while (($#)); do
  case "$1" in
    --runs) runs="${2:?--runs takes a number}"; shift 2 ;;
    --front) front="${2:?--front takes a binary}"; shift 2 ;;
    -*) echo "hook-chain-bench: unknown flag $1" >&2; exit 64 ;;
    *) ids+=("$1"); shift ;;
  esac
done
if ((${#ids[@]} == 0)); then
  echo "usage: hook-chain-bench.sh [--runs N] [--front BIN] <check-id>..." >&2
  exit 64
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/hook-chain-bench.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT
export HOOK_DECISIONS_LOG="$scratch/decisions.jsonl"
export HOOK_REPORT_ONLY_FILE=/dev/null

# The deployed layout: dispatch.sh, the check scripts and lib/ in one folder.
deploy="$scratch/deploy"
mkdir -p "$deploy/lib"
cp "$root"/hooks/checks/*.sh "$deploy/"
cp "$root"/hooks/dispatch.sh "$deploy/"
cp "$root"/hooks/lib/* "$deploy/lib/" 2>/dev/null || true
event='{"session_id":"bench","hook_event_name":"PreToolUse","tool_name":"Bash","cwd":"/tmp","tool_input":{"command":"git status"}}'
printf '%s' "$event" >"$scratch/event.json"

per_check() {
  local id
  for id in "${ids[@]}"; do
    if [[ -n "$front" ]]; then
      AGENTBREW_HOOK_SCRIPTS_DIR="$deploy" "$front" run "$id" <"$scratch/event.json" >/dev/null 2>&1 || true
    else
      bash "$deploy/$id.sh" <"$scratch/event.json" >/dev/null 2>&1 || true
    fi
  done
}

dispatched() {
  if [[ -n "$front" ]]; then
    bash "$deploy/dispatch.sh" --front "$front" "${ids[@]}" <"$scratch/event.json" >/dev/null 2>&1 || true
  else
    bash "$deploy/dispatch.sh" "${ids[@]}" <"$scratch/event.json" >/dev/null 2>&1 || true
  fi
}

# Print "<median cpu ms> <median wall ms>" for the function named in $1.
measure() {
  local fn="$1" i
  local rows="$scratch/rows.$fn"
  : >"$rows"
  TIMEFORMAT="%R %U %S"
  for ((i = 0; i < runs; i++)); do
    { time "$fn"; } 2>&1 | awk '{ printf "%d %d\n", ($2 + $3) * 1000 + 0.5, $1 * 1000 + 0.5 }' >>"$rows"
  done
  local cpu wall
  cpu="$(cut -d' ' -f1 "$rows" | sort -n | awk '{ v[NR] = $1 } END { print v[int((NR + 1) / 2)] }')"
  wall="$(cut -d' ' -f2 "$rows" | sort -n | awk '{ v[NR] = $1 } END { print v[int((NR + 1) / 2)] }')"
  printf '%s %s\n' "$cpu" "$wall"
}

echo "hook chain: ${#ids[@]} checks, $runs runs each${front:+, front $front}"
read -r cpu_a wall_a <<<"$(measure per_check)"
read -r cpu_b wall_b <<<"$(measure dispatched)"
printf 'one process per check: median cpu %s ms, wall %s ms\n' "$cpu_a" "$wall_a"
printf 'one dispatcher:        median cpu %s ms, wall %s ms\n' "$cpu_b" "$wall_b"
