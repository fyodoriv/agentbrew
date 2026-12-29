#!/usr/bin/env bash

set -euo pipefail

repo_root="${1:-}"

if [[ -z "$repo_root" ]]; then
  repo_root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
fi

# Coverage gate: every hooks/checks/<id>.sh needs a sibling <id>.test.sh.
missing=()
if [[ -d "$repo_root/hooks/checks" ]]; then
  while IFS= read -r script; do
    [[ -n "$script" ]] || continue
    [[ -f "${script%.sh}.test.sh" ]] || missing+=("${script#"$repo_root"/}")
  done < <(/usr/bin/find "$repo_root/hooks/checks" -maxdepth 1 -type f -name '*.sh' ! -name '*.test.sh' | sort)
fi
if ((${#missing[@]} > 0)); then
  echo "Hook fixture coverage: these check scripts have no fixture test:" >&2
  for script in "${missing[@]}"; do
    echo "  ✗ $script (add ${script%.sh}.test.sh)" >&2
  done
  exit 1
fi

# Fixtures: every hooks/checks/*.test.sh, then every hooks/lib/*.test.sh (the
# shared hook libraries), so a library regression fails the same gate.
fixtures=""
for fixtures_dir in "$repo_root/hooks/checks" "$repo_root/hooks/lib"; do
  [[ -d "$fixtures_dir" ]] || continue
  found="$(/usr/bin/find "$fixtures_dir" -maxdepth 1 -type f -name '*.test.sh' | sort)"
  [[ -n "$found" ]] || continue
  fixtures="${fixtures:+$fixtures$'\n'}$found"
done

# HOOK_FIXTURE_FILTER=<text> runs only the fixture files whose name contains
# <text>, for a fast inner loop. The coverage gate above still checks all.
if [[ -n "${HOOK_FIXTURE_FILTER:-}" && -n "$fixtures" ]]; then
  fixtures="$(printf '%s\n' "$fixtures" | while IFS= read -r f; do
    case "$(basename "$f")" in *"$HOOK_FIXTURE_FILTER"*) printf '%s\n' "$f" ;; esac
  done)"
  if [[ -z "$fixtures" ]]; then
    echo "Hook fixture tests: no fixture name contains '$HOOK_FIXTURE_FILTER'" >&2
    exit 1
  fi
fi

if [[ -z "$fixtures" ]]; then
  echo "Hook fixture tests: no fixtures found"
  exit 0
fi

# Keep fixture decisions out of the real ~/.cache/agentbrew log.
fixture_log_dir="$(mktemp -d "${TMPDIR:-/tmp}/hook-fixtures.XXXXXX")"
trap 'rm -rf "$fixture_log_dir"' EXIT
export HOOK_DECISIONS_LOG="$fixture_log_dir/hook-decisions.jsonl"
# A report-only week on this machine must not turn a fixture block into a pass
# (HOOK_FIXTURES_HOST_ENV=1 keeps the real HOME).
export HOOK_REPORT_ONLY_FILE=/dev/null

# Run each fixture the way a stock Mac runs hooks: /bin/bash (3.2 on macOS),
# BSD tools from /usr/bin:/bin, Apple's /usr/bin/jq when present, and an empty
# HOME, so the owner's dotfiles, GNU tools, and newer jq cannot hide a bug.
# A shim dir puts that bash, node, and jq first on PATH. Set
# HOOK_FIXTURES_HOST_ENV=1 to run with your own shell environment instead.
fixture_bash="${HOOK_FIXTURE_BASH:-/bin/bash}"
[[ -x "$fixture_bash" ]] || fixture_bash="$(command -v bash)"
shim_dir="$fixture_log_dir/bin"
fixture_home="$fixture_log_dir/home"
mkdir -p "$shim_dir" "$fixture_home"
ln -s "$fixture_bash" "$shim_dir/bash"
node_bin="$(node -p 'process.execPath' 2>/dev/null || true)"
[[ -z "$node_bin" ]] || ln -s "$node_bin" "$shim_dir/node"
jq_bin="/usr/bin/jq"
[[ -x "$jq_bin" ]] || jq_bin="$(command -v jq || true)"
[[ -z "$jq_bin" ]] || ln -s "$jq_bin" "$shim_dir/jq"

# The caller may be reading the fixture list from stdin.
run_fixture() {
  if [[ "${HOOK_FIXTURES_HOST_ENV:-0}" == 1 ]]; then
    bash "$1" </dev/null
    return
  fi
  env -i HOME="$fixture_home" PATH="$shim_dir:/usr/bin:/bin:/usr/sbin:/sbin" \
    TMPDIR="${TMPDIR:-/tmp}" USER="${USER:-}" LANG="${LANG:-en_US.UTF-8}" \
    HOOK_DECISIONS_LOG="$HOOK_DECISIONS_LOG" "$fixture_bash" "$1" </dev/null
}

# HOOK_FIXTURES_NATIVE=<agentbrew-hook binary> runs the native parity check:
# each fixture runs from a scratch copy of the tree in which a shim stands in
# for every hook script. The shim (scripts/hook-native-parity.sh) gives each
# event to the binary's native front and to the hook script, and records any
# difference. The hooks/lib fixtures do not call a hook script, so this mode
# leaves them out. Docs: docs/hook-protocol.md "Native fronts".
native_state=""
if [[ -n "${HOOK_FIXTURES_NATIVE:-}" ]]; then
  native_bin="$(cd "$(dirname "$HOOK_FIXTURES_NATIVE")" && pwd)/$(basename "$HOOK_FIXTURES_NATIVE")"
  if [[ ! -x "$native_bin" ]]; then
    echo "Hook fixture tests: HOOK_FIXTURES_NATIVE is not a program: $HOOK_FIXTURES_NATIVE" >&2
    exit 1
  fi
  native_state="$fixture_log_dir/native-state"
  native_root="$fixture_log_dir/native-tree"
  mkdir -p "$native_state" "$native_root/hooks/checks"
  # The scratch tree links to the real one, except for hooks/checks.
  for entry in "$repo_root"/* "$repo_root"/.[!.]*; do
    [[ ! -e "$entry" || "${entry##*/}" == hooks ]] || ln -s "$entry" "$native_root/${entry##*/}"
  done
  for entry in "$repo_root"/hooks/*; do
    [[ "${entry##*/}" == checks ]] || ln -s "$entry" "$native_root/hooks/${entry##*/}"
  done
  for entry in "$repo_root"/hooks/checks/*; do
    name="${entry##*/}"
    case "$name" in
      *.test.sh) cp "$entry" "$native_root/hooks/checks/$name" ;;
      *.sh)
        # The shim is one line; the text of the hook script comes after it.
        # In its own place the shim never reaches that text. A fixture can
        # read the text, and a copy that a fixture puts in another folder
        # (a deployed layout) runs as the plain hook script from there.
        {
          # shellcheck disable=SC2016 # the shim expands these, not this script
          printf '#!/bin/bash\n[ ! "${BASH_SOURCE[0]}" -ef %q ] || exec "$BASH" %q %q %q %q "$@"\n' \
            "$native_root/hooks/checks/$name" \
            "$repo_root/scripts/hook-native-parity.sh" "$native_bin" "$entry" "$native_state"
          cat "$entry"
        } >"$native_root/hooks/checks/$name"
        chmod +x "$native_root/hooks/checks/$name"
        ;;
      *) ln -s "$entry" "$native_root/hooks/checks/$name" ;;
    esac
  done
  fixtures="$(printf '%s\n' "$fixtures" | while IFS= read -r f; do
    case "$f" in "$repo_root"/hooks/checks/*) printf '%s\n' "$native_root/hooks/checks/${f##*/}" ;; esac
  done)"
  if [[ -z "$fixtures" ]]; then
    echo "Hook fixture tests: no hooks/checks fixture to run against the native binary" >&2
    exit 1
  fi
fi

# HOOK_FIXTURES_DISPATCH=1 runs every hooks/checks fixture through the hook
# dispatcher (hooks/dispatch.sh): each check script gets a one-line prefix that
# hands its own run to the dispatcher with its id, so the fixture sees the exit
# code, stdout and stderr that the dispatcher gives. The hooks/lib fixtures do
# not call a check script, so this mode leaves them out. Docs:
# docs/hook-protocol.md "Hook dispatcher".
dispatch_root=""
if [[ "${HOOK_FIXTURES_DISPATCH:-0}" == 1 ]]; then
  dispatch_root="$fixture_log_dir/dispatch-tree"
  mkdir -p "$dispatch_root/hooks/checks"
  # The scratch tree links to the real one, except for hooks/checks.
  for entry in "$repo_root"/* "$repo_root"/.[!.]*; do
    [[ ! -e "$entry" || "${entry##*/}" == hooks ]] || ln -s "$entry" "$dispatch_root/${entry##*/}"
  done
  for entry in "$repo_root"/hooks/*; do
    [[ "${entry##*/}" == checks ]] || ln -s "$entry" "$dispatch_root/hooks/${entry##*/}"
  done
  # Checks with `isolate: true` never run through the dispatcher, so they run as they are.
  isolated="$(awk '$1 == "script:" { n = $2; sub(/.*\//, "", n) } $1 == "isolate:" && $2 == "true" { print n }' "$repo_root/hooks/manifest.yaml")"
  for entry in "$repo_root"/hooks/checks/*; do
    name="${entry##*/}"
    case "$name" in
      *.test.sh) cp "$entry" "$dispatch_root/hooks/checks/$name" ;;
      *.sh)
        if grep -qxF -- "$name" <<<"$isolated"; then
          cp "$entry" "$dispatch_root/hooks/checks/$name"
          continue
        fi
        # The dispatcher sources this file, so the prefix sees the flag and runs the text below it.
        # A fixture that copies the script elsewhere runs the copy as it is: the dispatcher
        # would run the original, not the copy.
        {
          # shellcheck disable=SC2016 # the prefix expands these, not this script
          printf '#!/bin/bash\n[ -n "${HOOK_FIXTURE_DISPATCHED:-}" ] || [ "$(cd "${BASH_SOURCE[0]%%/*}" 2>/dev/null && pwd -P)" != %q ] || HOOK_FIXTURE_DISPATCHED=1 exec "$BASH" %q %q "$@"\n' \
            "$(cd "$dispatch_root/hooks/checks" && pwd -P)" "$dispatch_root/hooks/dispatch.sh" "${name%.sh}"
          cat "$entry"
        } >"$dispatch_root/hooks/checks/$name"
        chmod +x "$dispatch_root/hooks/checks/$name"
        ;;
      *) ln -s "$entry" "$dispatch_root/hooks/checks/$name" ;;
    esac
  done
  fixtures="$(printf '%s\n' "$fixtures" | while IFS= read -r f; do
    case "$f" in "$repo_root"/hooks/checks/*) printf '%s\n' "$dispatch_root/hooks/checks/${f##*/}" ;; esac
  done)"
  if [[ -z "$fixtures" ]]; then
    echo "Hook fixture tests: no hooks/checks fixture to run through the dispatcher" >&2
    exit 1
  fi
fi

# Give CPU-heavy checks and real deadlines the runner to themselves.
runs_alone() {
  case "${1##*/}" in
    goal-judges-before-stop.test.sh|ci-watch-fail-fast.test.sh|ci-watch-targets.test.sh|local-judge.test.sh|judge-*.test.sh|\
    a-pr-is-not-ready.test.sh|always-on-watch-stop.test.sh|chat-facts.test.sh|issue-assignee-claim.test.sh|\
    memory-sync-projects-session-end.test.sh|poll-loop-hint.test.sh|pr-merge-*.test.sh|reset-watch.test.sh|review-ask-event-runner.test.sh|\
    session-entry-context.test.sh|session-memory-profile.test.sh|tasks-md-lint-on-edit.test.sh|\
    updates-landed.test.sh|verify-before-completion.test.sh) return 0 ;;
    *) return 1 ;;
  esac
}

# These paths belong to one fixture, even when the worker runs another file.
run_isolated() {
  local dir="$fixture_log_dir/$1"
  local fixture_home="$dir/home" TMPDIR="$dir/tmp" HOOK_DECISIONS_LOG="$dir/decisions.jsonl"
  mkdir -p "$fixture_home" "$TMPDIR" || return 1
  run_fixture "$2"
}

fixture_worker() {
  local i
  for ((i = $1; i < ${#parallel[@]}; i += 2)); do
    if run_isolated "$i" "${parallel[i]}" >"$fixture_log_dir/$i.log" 2>&1; then
      touch "$fixture_log_dir/$i.ok"
    fi
  done
}

run_hosted() {
  local fixture rel i first second failed=0 alone=0
  local -a parallel=()
  while IFS= read -r fixture; do
    [[ -n "$fixture" ]] || continue
    if runs_alone "$fixture"; then
      rel="${fixture#"$repo_root"/}"
      echo "  → $rel"
      run_isolated "alone-$((++alone))" "$fixture"
      echo "  ✓ $rel"
    else
      parallel+=("$fixture")
    fi
  done <<<"$fixtures"

  # Reap both workers before cleanup. Replay output in discovery order and
  # require positive evidence for every file even if a worker exits early.
  fixture_worker 0 & first=$!
  fixture_worker 1 & second=$!
  wait "$first" || failed=1
  wait "$second" || failed=1
  for i in "${!parallel[@]}"; do
    rel="${parallel[i]#"$repo_root"/}"
    echo "  → $rel"
    cat "$fixture_log_dir/$i.log" || failed=1
    if [[ -f "$fixture_log_dir/$i.ok" ]]; then
      echo "  ✓ $rel"
    else
      echo "  ✗ $rel failed or did not finish" >&2
      failed=1
    fi
  done
  return "$failed"
}

# shellcheck disable=SC2016 # Ask the selected Bash for its version.
echo "Hook fixture tests ($("$fixture_bash" -c 'echo "bash $BASH_VERSION"')):"
if [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && ${RUNNER_OS:-} == Linux &&
      -z "$native_state$dispatch_root" && ${HOOK_FIXTURES_HOST_ENV:-0} != 1 ]]; then
  run_hosted
else
  while IFS= read -r fixture; do
    [[ -n "$fixture" ]] || continue
    rel="${fixture#"$repo_root"/}"
    [[ -z "$native_state" ]] || rel="${fixture#"$native_root"/} (native parity)"
    [[ -z "$dispatch_root" ]] || rel="${fixture#"$dispatch_root"/} (dispatcher)"
    echo "  → $rel"
    run_fixture "$fixture"
    echo "  ✓ $rel"
  done <<<"$fixtures"
fi

if [[ -n "$native_state" ]]; then
  events="$(wc -l <"$native_state/events" 2>/dev/null || echo 0)"
  decided="$(wc -l <"$native_state/decided" 2>/dev/null || echo 0)"
  differences=0
  for record in "$native_state"/mismatch.*; do
    [[ -f "$record" ]] || continue
    differences=$((differences + 1))
    echo "  ✗ the native front and the hook script differ:" >&2
    sed 's/^/      /' "$record" >&2
  done
  echo "Native parity: the binary decided $((decided)) of $((events)) hook calls; $differences differ from the hook script"
  if ((differences > 0)); then
    exit 1
  fi
  # A run in which no front answers proves nothing: the binary or its pins are wrong.
  if ((decided == 0)) && [[ -z "${HOOK_FIXTURE_FILTER:-}" ]]; then
    echo "Native parity: no hook call was decided natively" >&2
    exit 1
  fi
fi

echo "Hook fixture tests: all passed"
