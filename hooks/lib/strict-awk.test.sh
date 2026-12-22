#!/usr/bin/env bash
# The fixture runner puts a strict awk on PATH: a line break in an `awk -v`
# value fails the run, even when the hook ignores the awk exit status (#2513).
set -uo pipefail

runner="$(cd "$(dirname "$0")/../.." && pwd)/scripts/run-hook-fixtures.sh"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/strict-awk.XXXXXX")"
trap 'rm -rf "$ROOT"' EXIT
pass=0 fail=0

check() { # name, command...
  local name="$1"
  shift
  if "$@"; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL: $name"; printf '%s\n' "$out"; fi
}

tree() { # dir, awk call of the fake hook
  mkdir -p "$ROOT/$1/hooks/checks"
  printf '#!/bin/bash\nlist="$(printf '\''a\\nb'\'')"\n%s 2>/dev/null || true\n' "$2" >"$ROOT/$1/hooks/checks/fake.sh"
  printf '#!/bin/bash\nbash "${0%%.test.sh}.sh"\n' >"$ROOT/$1/hooks/checks/fake.test.sh"
}

tree spaced 'awk -v list="$list" '\''BEGIN { print list }'\'''
out="$(bash "$runner" "$ROOT/spaced" 2>&1)"
rc=$?
check "a multi-line -v value fails the run" [ "$rc" -ne 0 ]
check "the report names the variable and the fixture" grep -q 'fake\.test\.sh: awk -v list=' <<<"$out"

tree attached 'awk -F: -vlist="$list" '\''BEGIN { print list }'\'''
out="$(bash "$runner" "$ROOT/attached" 2>&1)"
rc=$?
check "an attached -vname=value fails the run" [ "$rc" -ne 0 ]

tree safe 'LIST="$list" awk -v n=1 '\''BEGIN { print ENVIRON["LIST"] n }'\'' >/dev/null'
out="$(bash "$runner" "$ROOT/safe" 2>&1)"
rc=$?
check "ENVIRON and one-line -v values pass" [ "$rc" -eq 0 ]

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
