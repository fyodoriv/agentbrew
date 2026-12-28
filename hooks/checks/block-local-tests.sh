#!/bin/bash
# agentbrew/hooks/checks/block-local-tests.sh
#
# **Hook**: block-local-tests
# **Event**: PreToolUse on Bash
# **Verdict**: block
# **Source rule**: docs/ci.md "The hosted full gate is the merge check"
#
# Blocks an ad hoc local test run inside an agentbrew checkout. A pull
# request's tests run on hosted CI (the merge check) or in the optional
# local gate.
# Blocked there: vitest, playwright test, node --test, npm/pnpm/yarn test,
# `run test*`, `run verify*`, `run check:oss`, `run checkup`,
# scripts/verify*.sh, scripts/checkup.sh and scripts/run-hook-fixtures.sh.
# Also when started by xargs, find -exec, npx, bunx, npm exec, pnpm dlx,
# `env`, `command`, `bash -c` or eval.
# Allowed: lint, typecheck, build, shellcheck, one hook's own .test.sh,
# `command -v X` (a lookup),
# `bash scripts/local-gate.sh <pr>` (it queues the full gate through heavy-run
# and posts the PR's `local-gate` status), and any command outside an
# agentbrew checkout. A checkout is a folder (or a parent of
# it) that holds both hooks/manifest.yaml and src/hooks/manifest.ts.
# The folders looked at: the session folder, each `cd` target, and the folder
# flags of the test command. A command that starts with its one `cd` into an
# existing folder runs there, so the session folder does not count.
# Opt-out: AGENTBREW_ALLOW_LOCAL_TESTS=1 (or HOOK_BYPASS_BLOCK_LOCAL_TESTS=1),
# exported before the agent starts. Setting it inside an agent command has no
# effect: the hook reads its own environment, not the command text.
# Test: bash block-local-tests.test.sh

set -euo pipefail

[ "${AGENTBREW_ALLOW_LOCAL_TESTS:-}" = 1 ] && exit 0
[ "${HOOK_BYPASS_BLOCK_LOCAL_TESTS:-}" = 1 ] && exit 0

input=$(cat)

# Fast exit: most commands hold no word that can start a test run.
case "$input" in
  *test*|*verify*|*check:oss*|*hook-fixtures*|*npm*|*yarn*|*jest*|*bats*|*checkup*) ;;
  *) exit 0 ;;
esac

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"

command="$(json_get "$input" '.tool_input.command' 2>/dev/null || true)"
[ -n "$command" ] || exit 0
cwd="$(json_get "$input" '.cwd' 2>/dev/null || true)"
[ -n "$cwd" ] || cwd="$PWD"

# shellcheck source=../lib/test-suite.sh
source "$__HOOK_LIB_DIR/test-suite.sh"

# A folder word of the command as an absolute path.
_absolute_dir() {
  local d="$1"
  # shellcheck disable=SC2016,SC2088  # the patterns match literal text
  case "$d" in
    "~") d="$HOME" ;;
    "~/"*) d="$HOME/${d#\~/}" ;;
    '$HOME') d="$HOME" ;;
    '$HOME/'*) d="$HOME/${d#\$HOME/}" ;;
  esac
  case "$d" in /*) ;; *) d="$cwd/$d" ;; esac
  printf '%s' "$d"
}

# True when dir (or a parent of it) is an agentbrew checkout.
_is_agentbrew_checkout() {
  local d
  d="$(_absolute_dir "$1")"
  while [ -n "$d" ] && [ "$d" != / ]; do
    if [ -f "$d/hooks/manifest.yaml" ] && [ -f "$d/src/hooks/manifest.ts" ]; then
      return 0
    fi
    d="${d%/*}"
  done
  return 1
}

# Read `${HOME}` as `$HOME`: the text and word rules below stop at braces.
braced='${HOME}'
plain='$HOME'
command="${command//"$braced"/$plain}"
stripped="$(printf '%s\n' "$command" | _strip_text)"

_has_test_run "$stripped" || exit 0

# The folders that the given flags name in a text.
_flag_targets() {
  printf '%s\n' "$2" \
    | FLAGS="$1" perl -ne 'while (/(?:^|[;&|(]\s*|\s)(?:$ENV{FLAGS})[ \t=]+([^\s;&|()]+)/g) { print "$1\n" }'
}

# Folders the test may run in.
dirs=("$cwd")
leading_cd=""

# A command that starts with `cd <existing folder>` and never changes folder
# again runs there. A lone `&` would run that `cd` in a subshell.
lead='^[[:space:]]*cd[[:blank:]]+([^[:space:];&|()<>]+)[[:blank:]]*(&&|;|'$'\n'')'
if [[ "$stripped" =~ $lead ]]; then
  target="$(_absolute_dir "${BASH_REMATCH[1]}")"
  lists="${stripped//&&/}"
  lists="${lists//>&/}"
  lists="${lists//<&/}"
  lists="${lists//&>/}"
  changes="$(printf '%s\n' "$stripped" | grep -owE 'cd|pushd|popd' | wc -l)"
  if [[ "$lists" != *'&'* ]] && [ "$changes" -eq 1 ] && real="$(CDPATH='' cd -- "$target" 2>/dev/null && pwd -P)"; then
    dirs=("$real")
    leading_cd=1
  fi
fi

# The leading `cd` is the only one, and its folder is already listed.
if [ -z "$leading_cd" ]; then
  while IFS= read -r d; do
    [ -n "$d" ] && dirs+=("$d")
  done < <(_flag_targets 'cd' "$stripped")
fi

folder_flags='-C|--prefix|--dir|--directory'
# Adds the folders of one test command; fails so that the scan goes on.
_add_flag_dirs() {
  local d
  while IFS= read -r d; do
    [ -n "$d" ] && dirs+=("$d")
  done < <(_flag_targets "$folder_flags" "$1")
  return 1
}
# A shell string runs where its launcher does, so then every flag counts.
if [[ "$stripped" == *'-c Q'* || "$stripped" == *'eval Q'* ]]; then
  _add_flag_dirs "$stripped" || true
else
  _has_test_run "$stripped" _add_flag_dirs || true
fi

for d in "${dirs[@]}"; do
  if _is_agentbrew_checkout "$d"; then
    # shellcheck source=../lib/verdict.sh
    source "$__HOOK_LIB_DIR/verdict.sh"
    verdict_block "block-local-tests" "BLOCKED: agentbrew tests run on hosted CI (the merge check), not ad hoc.
Run \`npm run lint\`, \`npm run typecheck\` or \`shellcheck <file>\` locally. Push the branch: hosted CI runs the full gate
on each pull request, and that run is the merge check:
  gh run list --repo fyodoriv/agentbrew --workflow CI --commit \"\$(git rev-parse HEAD)\"
  bash $__HOOK_LIB_DIR/ci-watch-fail-fast.sh <run-id> --repo fyodoriv/agentbrew   (ends on the first failed job; --rest lists the rest)
  gh run view <run-id> --log-failed
  gh pr checks <number> --repo fyodoriv/agentbrew   (one look, before merge)
Optional owner's second opinion, never needed to merge: the local gate queues the full gate through heavy-run
and posts the \`local-gate\` status (do not wrap it in heavy-run):
  bash scripts/local-gate.sh <pr-number>
Opt-out: export AGENTBREW_ALLOW_LOCAL_TESTS=1 before the agent starts. See docs/ci.md."
  fi
done
exit 0
