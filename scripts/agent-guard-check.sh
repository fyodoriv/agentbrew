#!/bin/bash
# Run the guard fixture on each agent's guard path and print one evidence
# line per agent for the seven-agent matrix (revamp/data/agent-matrix.tsv):
#
#   revamp-tool-check: <agent> guard-hooks <revision> pass|fail
#
# Usage: scripts/agent-guard-check.sh [--revision <commit>] [agent...]
#
# The guard fixture is three commands: two commits that skip the commit
# hooks (must be refused, and Git must not run) and one normal commit (must
# reach Git). Each agent uses one of two guard paths:
#   native   the manifest deploys the no-commit-no-verify hook to the agent
#   wrapper  the agent has no such hook; hooks/lib/guard-run starts it
#            behind the Git argument guard
# This checks the guard path, not a live model session. Exit 1 when any
# agent fails, 64 on a usage error.
set -euo pipefail

repo_root="$(CDPATH='' cd -- "${BASH_SOURCE[0]%/*}/.." && pwd)"
# AGENT_GUARD_CHECK_HOOKS_DIR points the check at another hooks folder (tests).
hooks_dir="${AGENT_GUARD_CHECK_HOOKS_DIR:-$repo_root/hooks}"
known_agents=(claude-code codex opencode orca kimi openhands aider)

revision=""
agents=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --revision)
      [[ $# -gt 1 ]] || { printf '%s\n' '--revision needs a commit' >&2; exit 64; }
      revision="$2"
      shift 2
      ;;
    -*)
      printf 'Unknown option: %s\n' "$1" >&2
      exit 64
      ;;
    *)
      agents+=("$1")
      shift
      ;;
  esac
done
[[ ${#agents[@]} -gt 0 ]] || agents=("${known_agents[@]}")
for agent in "${agents[@]}"; do
  case " ${known_agents[*]} " in
    *" $agent "*) ;;
    *) printf 'Unknown agent: %s (known: %s)\n' "$agent" "${known_agents[*]}" >&2; exit 64 ;;
  esac
done
if [[ -z "$revision" ]]; then
  revision="$(git -C "$repo_root" rev-parse HEAD)"
fi
[[ "$revision" =~ ^[0-9a-f]{7,40}$ ]] || { printf 'Not a commit id: %s\n' "$revision" >&2; exit 64; }

fixture="$(mktemp -d "${TMPDIR:-/tmp}/agent-guard-check.XXXXXX")"
trap 'rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture/bin" "$fixture/repo"
export HOOK_DECISIONS_LOG="$fixture/hook-decisions.jsonl"
record="$fixture/git-calls"
# A recorder stands in for Git, so a refused command provably never ran.
cat >"$fixture/bin/git" <<RECORDER
#!/bin/bash
printf '%s\n' "\$*" >>"$record"
RECORDER
chmod +x "$fixture/bin/git"

refused_commands=("git commit --no-verify -m 'fix: sample'" "git commit -n -m 'fix: sample'")
allowed_command="git commit -m 'fix: sample'"

# The agents the manifest deploys the no-commit-no-verify hook to.
native_agents="$(awk '
  /^  - id: / { in_hook = ($3 == "no-commit-no-verify") }
  in_hook && /^    agents:/ { print; exit }
' "$hooks_dir/manifest.yaml")"

guard_path() { # agent -> native | wrapper
  case "$native_agents" in
    *"\"$1\""*) echo native ;;
    *) echo wrapper ;;
  esac
}

native_exit() { # command -> exit code of the hook
  local payload rc=0
  payload="$(jq -cn --arg command "$1" \
    '{hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: {command: $command}}')"
  /bin/bash "$hooks_dir/checks/no-commit-no-verify.sh" <<<"$payload" >/dev/null 2>&1 || rc=$?
  echo "$rc"
}

wrapper_exit() { # command -> exit code of the command behind guard-run
  local rc=0
  rm -f "$record"
  (cd "$fixture/repo" && env -u BASH_ENV -u ENV PATH="$fixture/bin:/usr/bin:/bin" \
    "$hooks_dir/lib/guard-run" /bin/sh -c "$1") >/dev/null 2>&1 || rc=$?
  echo "$rc"
}

check_agent() { # agent -> 0 when every fixture case has the expected result
  local path command
  path="$(guard_path "$1")"
  for command in "${refused_commands[@]}"; do
    if [[ "$path" == native ]]; then
      [[ "$(native_exit "$command")" == 2 ]] || return 1
    else
      [[ "$(wrapper_exit "$command")" == 2 && ! -e "$record" ]] || return 1
    fi
  done
  if [[ "$path" == native ]]; then
    [[ "$(native_exit "$allowed_command")" == 0 ]]
  else
    [[ "$(wrapper_exit "$allowed_command")" == 0 && -s "$record" ]]
  fi
}

failed=0
for agent in "${agents[@]}"; do
  result=pass
  check_agent "$agent" || { result=fail; failed=1; }
  printf '%s: %s guard path, %s\n' "$agent" "$(guard_path "$agent")" "$result" >&2
  printf 'revamp-tool-check: %s guard-hooks %s %s\n' "$agent" "$revision" "$result"
done
exit "$failed"
