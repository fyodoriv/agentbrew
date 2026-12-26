#!/bin/bash
set -euo pipefail

lib_dir="$(cd "$(dirname "$0")" && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/log-decision.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT
export HOOK_REPORT_ONLY_FILE=/dev/null
mkdir "$scratch/bin"
ln -s "$(command -v date)" "$scratch/bin/date"
for tool in mkdir ln rm find perl; do ln -s "$(command -v "$tool")" "$scratch/bin/$tool"; done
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

# A file from yesterday moves once, also when two hooks write at the same time.
today="$(date -u +%Y-%m-%d)"
for writer in jq printf; do
  dir="$scratch/rotate-$writer"
  log="$dir/hook-decisions.jsonl"
  mkdir "$dir"
  for _ in 1 2 3 4 5; do
    rm -f "${dir:?}"/*
    printf '{"timestamp":"2000-01-01T10:00:00.000Z","hookId":"old"}\n' >"$log"
    echo keep >"$dir/hook-decisions.2000-01-02.jsonl"
    echo gone >"$dir/hook-decisions.1999-12-01.jsonl"
    touch -t 199912010000 "$dir/hook-decisions.1999-12-01.jsonl"
    run_verdict "$log" "$writer" allow 2>"$scratch/stderr.1" &
    first_pid=$!
    run_verdict "$log" "$writer" allow 2>"$scratch/stderr.2" &
    second_pid=$!
    wait "$first_pid"
    wait "$second_pid"
    test ! -s "$scratch/stderr.1"
    test ! -s "$scratch/stderr.2"
    test ! -e "$dir/hook-decisions.1999-12-01.jsonl"
    test -e "$dir/hook-decisions.2000-01-02.jsonl"
    # No row is lost, and the old row is in the rotated file only.
    test "$(cat "$log" "$dir/hook-decisions.$today.jsonl" | wc -l | tr -d ' ')" = 3
    grep -q '"old"' "$dir/hook-decisions.$today.jsonl"
    if grep -q '"old"' "$log"; then exit 1; fi
  done
  cp "$dir/hook-decisions.$today.jsonl" "$scratch/rotated.before"
  run_verdict "$log" "$writer" allow
  cmp "$scratch/rotated.before" "$dir/hook-decisions.$today.jsonl"
  printf 'PASS (%s): a file from yesterday rotates once\n' "$writer"
done

# Only dated files are deleted, also when the log folder is a symlink.
mkdir "$scratch/real-dir"
ln -s "$scratch/real-dir" "$scratch/linked-dir"
log="$scratch/linked-dir/hook-decisions.jsonl"
printf '{"timestamp":"2000-01-01T10:00:00.000Z","hookId":"old"}\n' >"$log"
for name in 1999-12-01 backup-old; do
  echo old >"$scratch/real-dir/hook-decisions.$name.jsonl"
  touch -t 199912010000 "$scratch/real-dir/hook-decisions.$name.jsonl"
done
perl -e '
  for my $offset (60, -60) {
    my $part = $offset > 0 ? 1 : 2;
    my $path = "$ARGV[0].$part.jsonl";
    open my $file, ">", $path or die $!;
    my $mtime = time - 30 * 86400 + $offset;
    utime $mtime, $mtime, $path or die $!;
  }
' "$scratch/real-dir/hook-decisions.1999-12-02"
run_verdict "$log" jq allow
test -e "$scratch/real-dir/hook-decisions.1999-12-02.1.jsonl"
test ! -e "$scratch/real-dir/hook-decisions.1999-12-02.2.jsonl"
test ! -e "$scratch/real-dir/hook-decisions.1999-12-01.jsonl"
test -e "$scratch/real-dir/hook-decisions.backup-old.jsonl"
printf 'PASS: a symlinked log folder is pruned, an undated file stays\n'

# Two same-day rotations preserve the previous parts and both concurrent appends.
log="$scratch/hook-decisions.jsonl"
export HOOK_DECISIONS_TEST_CHECK_SIZE=1
for part in 1 2; do
  printf '{"timestamp":"%sT10:00:00.000Z","hookId":"part-%s"}\n' "$today" "$part" >"$log"
  perl -e 'truncate $ARGV[0], 90_000_000 or die $!' "$log"
  run_verdict "$log" jq allow &
  first_pid=$!
  run_verdict "$log" printf allow &
  second_pid=$!
  wait "$first_pid"
  wait "$second_pid"
  "$jq_bin" -es 'length == 2' "$log" >/dev/null
  head -n 1 "$scratch/hook-decisions.$today.$part.jsonl" | grep -q "part-$part"
done
head -n 1 "$scratch/hook-decisions.$today.1.jsonl" | grep -q 'part-1'
printf 'PASS: same-day rotations preserve both parts and both writers\n'
