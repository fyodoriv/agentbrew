#!/bin/bash
set -euo pipefail

lib_dir="$(cd "$(dirname "$0")" && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/log-decision.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT
export HOOK_REPORT_ONLY_FILE=/dev/null
mkdir "$scratch/bin"
ln -s "$(command -v date)" "$scratch/bin/date"
ln -s "$(command -v mkdir)" "$scratch/bin/mkdir"
# A regular file in place of a parent directory also fails when run as root.
touch "$scratch/file"
jq_bin="$(command -v jq)"

run_verdict() (
  export HOOK_DECISIONS_LOG="$1"
  source "$lib_dir/verdict.sh"
  if [ "$2" = printf ]; then
    unset DOTFILES_JQ
    PATH="$scratch/bin"
  else
    DOTFILES_JQ="$jq_bin"
  fi
  "verdict_$3" fixture-verdict "Fixture message."
)

for writer in jq printf; do
  rc=0
  stderr="$(run_verdict "$scratch/file/nested/log.jsonl" "$writer" block 2>&1 >/dev/null)" || rc=$?
  if [ "$rc" -ne 2 ] || [ "$stderr" != "[hook fixture-verdict] Fixture message." ]; then
    printf 'FAIL (%s, failed append): expected exit 2 and only the block message, got exit %s and stderr:\n%s\n' "$writer" "$rc" "$stderr" >&2
    exit 1
  fi

  log="$scratch/$writer/nested/log.jsonl"
  run_verdict "$log" "$writer" allow 2>"$scratch/stderr"
  test ! -s "$scratch/stderr"
  "$jq_bin" -es 'length == 1 and .[0].hookId == "fixture-verdict" and .[0].decision == "allow"' "$log" >/dev/null
  printf 'PASS (%s): failed append preserves block verdict, fresh directory records allow\n' "$writer"
done
