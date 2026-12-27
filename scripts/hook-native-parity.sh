#!/bin/bash
# One hook call of the native parity run. `scripts/run-hook-fixtures.sh` with
# HOOK_FIXTURES_NATIVE set puts a small shim in the place of each hook script;
# the shim calls this file.
#
# Usage: hook-native-parity.sh <agentbrew-hook> <hook script> <state dir> [args]
#
# The binary's native front gets the event first. When the front steps aside
# (exit 75), the hook script runs as if this file was not here. When the front
# answers, the hook script runs too, and the two results must be the same:
# exit code, stdout, stderr, decision-log rows (the timestamp apart) and, for
# retry-failed-before-stop, the state folder. The
# caller always gets the result of the hook script.
#
# A fixture can empty PATH, so each tool has its full path. The files in the
# state folder have the process id in their names; the runner removes them.
# Docs: docs/hook-protocol.md "Native fronts".
set -u

binary="$1"
real="$2"
state="$3"
shift 3
id="${real##*/}"
id="${id%.sh}"
run="$state/$$"

/bin/cat >"$run.in" 2>/dev/null
: >"$run.nlog"
: >"$run.rlog"

# The front of retry-failed-before-stop writes the calls it reports, and the
# script must not read them. So the front gets a copy of that state folder.
xdg="${XDG_STATE_HOME:-${HOME:-}/.local/state}"
native_xdg="$xdg"
if [ "$id" = retry-failed-before-stop ]; then
  native_xdg="$run.state"
  /bin/mkdir -p "$native_xdg/agentbrew"
  [ ! -d "$xdg/agentbrew/$id" ] || /bin/cp -R "$xdg/agentbrew/$id" "$native_xdg/agentbrew/"
fi

(
  [ "$native_xdg" = "$xdg" ] || export XDG_STATE_HOME="$native_xdg"
  AGENTBREW_HOOK_NATIVE=only AGENTBREW_HOOK_SCRIPTS_DIR="${real%/*}" HOOK_DECISIONS_LOG="$run.nlog" \
    exec "$binary" run "$id" <"$run.in" >"$run.nout" 2>"$run.nerr"
)
native_code=$?
echo "$id" >>"$state/events"

if [ "$native_code" = 75 ]; then
  exec "$BASH" "$real" "$@" <"$run.in"
fi
echo "$id" >>"$state/decided"

HOOK_DECISIONS_LOG="$run.rlog" "$BASH" "$real" "$@" <"$run.in" >"$run.rout" 2>"$run.rerr"
real_code=$?

# The rows of a decision log without their timestamps.
rows() {
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    printf '%s\n' "${line#*\",}"
  done <"$1"
}

same=1
[ "$native_code" = "$real_code" ] || same=0
for stream in out err; do
  if [ -s "$run.n$stream" ] || [ -s "$run.r$stream" ]; then
    /usr/bin/cmp -s "$run.n$stream" "$run.r$stream" || same=0
  fi
done
[ "$(rows "$run.nlog")" = "$(rows "$run.rlog")" ] || same=0
if [ "$native_xdg" != "$xdg" ]; then
  # Both must leave the same state, or none.
  if [ -d "$xdg/agentbrew/$id" ] || [ -d "$native_xdg/agentbrew/$id" ]; then
    /usr/bin/diff -r "$xdg/agentbrew/$id" "$native_xdg/agentbrew/$id" >/dev/null 2>&1 || same=0
  fi
fi

if [ "$same" = 0 ]; then
  {
    echo "hook: $id"
    echo "event: $(<"$run.in")"
    for side in n r; do
      if [ "$side" = n ]; then echo "native: exit $native_code"; else echo "script: exit $real_code"; fi
      echo "  rows: $(rows "$run.${side}log")"
      echo "  stdout: $(<"$run.${side}out")"
      echo "  stderr: $(<"$run.${side}err")"
    done
  } >"$state/mismatch.$$.$RANDOM"
fi

# Give the caller what the hook script gave, its log rows included.
if [ -s "$run.rlog" ]; then
  log="${HOOK_DECISIONS_LOG:-${HOME:-}/.cache/agentbrew/hook-decisions.jsonl}"
  case "$log" in
    */*) [ -d "${log%/*}" ] || /bin/mkdir -p "${log%/*}" 2>/dev/null ;;
  esac
  /bin/cat "$run.rlog" >>"$log" 2>/dev/null
fi
[ ! -s "$run.rout" ] || /bin/cat "$run.rout"
[ ! -s "$run.rerr" ] || /bin/cat "$run.rerr" >&2
exit "$real_code"
