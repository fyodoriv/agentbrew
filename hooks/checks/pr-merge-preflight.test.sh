#!/bin/bash
set -euo pipefail

script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/pr-merge-preflight.sh"
scratch="$(mktemp -d)"
trap 'rm -r -- "$scratch"' EXIT
mkdir -p "$scratch/bin"
export PATH="$scratch/bin:$PATH" GH_FIXTURE_RECEIPT="$scratch/gh-args"
unset GH_HOST GH_REPO

cat > "$scratch/bin/gh" <<'MOCK'
#!/bin/bash
set -euo pipefail
printf '%s\n' "$@" >> "$GH_FIXTURE_RECEIPT"
if [ "$1" = api ]; then
  [ "${2:-}" = --hostname ] && [ "${3:-}" = github.com ] || exit 96
  case "$GH_FIXTURE_MODE" in
    no-ref) exit 1 ;;
  esac
  case "${4:-}" in
    repos/fixture/repo/git/ref/heads/main|repos/fixture/alternate/git/ref/heads/main) ref=main ;;
    repos/fixture/repo/git/ref/heads/feat%2Fcheckout) ref=feat/checkout ;;
    *) exit 95 ;;
  esac
  printf '{"ref":"refs/heads/%s","object":{"sha":"%s","type":"commit"}}' "$ref" "$GH_FIXTURE_BASE_SHA"
  exit 0
fi
[ "$1" = pr ] && [ "$2" = view ] || exit 97
case "$GH_FIXTURE_MODE" in
  unavailable) exit 1 ;;
esac
printf '%s' "$GH_FIXTURE_RESPONSE"
MOCK
chmod +x "$scratch/bin/gh"

head_sha=0123456789abcdef0123456789abcdef01234567
base_sha=1111111111111111111111111111111111111111
advanced_sha=2222222222222222222222222222222222222222
ready="$(jq -nc --arg head "$head_sha" --arg base "$base_sha" '{
  state: "OPEN", isDraft: false, mergeStateStatus: "CLEAN", headRefOid: $head,
  baseRefName: "main", baseRefOid: $base,
  number: 42, url: "https://github.com/fixture/repo/pull/42",
  statusCheckRollup: [
    {__typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS"},
    {__typename: "CheckRun", status: "COMPLETED", conclusion: "SKIPPED"},
    {__typename: "CheckRun", status: "COMPLETED", conclusion: "NEUTRAL"},
    {__typename: "StatusContext", state: "SUCCESS"}
  ]
}')"
explicit="gh pr merge 42 -R github.com/fixture/repo --squash --match-head-commit $head_sha"
url="gh pr merge https://github.com/fixture/alternate/pull/73 --squash --match-head-commit=$head_sha"

check() {
  local name="$1" expected="$2" reads="$3" command="$4" response="$5" mode="${6:-status}"
  local status=0 payload
  : > "$GH_FIXTURE_RECEIPT"
  payload="$(jq -nc --arg command "$command" \
    '{hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: {command: $command}}')"
  env -u BASH_ENV -u ENV DOTFILES_DIR="$scratch" \
    GH_FIXTURE_MODE="$mode" GH_FIXTURE_RESPONSE="$response" GH_FIXTURE_BASE_SHA="${7:-$base_sha}" bash "$script" \
    <<< "$payload" > "$scratch/output" 2>&1 || status=$?
  if [ "$status" -ne "$expected" ] || [ "$(grep -Fxc view "$GH_FIXTURE_RECEIPT" || true)" -ne "$reads" ]; then
    printf '%s: expected status %s and %s read(s), got status %s.\n' "$name" "$expected" "$reads" "$status" >&2
    exit 1
  fi
  if grep -Fxq merge "$GH_FIXTURE_RECEIPT"; then
    printf '%s: fixture must never invoke a merge.\n' "$name" >&2
    exit 1
  fi
  if grep -Fq SYNTHETIC_PRIVATE_STATUS "$scratch/output"; then
    printf '%s: fixture status details must stay private.\n' "$name" >&2
    exit 1
  fi
  if [ "$reads" -eq 0 ]; then
    [ ! -s "$GH_FIXTURE_RECEIPT" ]
  fi
  printf 'ok - %s\n' "$name"
}

HOOK_BYPASS_PR_MERGE_PREFLIGHT=1 check 'bypass skips GitHub' 0 0 "$explicit" "$ready"
check 'verified numbered request' 0 1 "$explicit" "$ready"
grep -Fxq 42 "$GH_FIXTURE_RECEIPT"
grep -Fxq github.com/fixture/repo "$GH_FIXTURE_RECEIPT"
check 'verified request with global repo flag' 0 1 \
  "gh -R github.com/fixture/repo pr merge 42 --squash --match-head-commit $head_sha" "$ready"
check 'verified URL request' 0 1 "$url" "$(jq -c '.number = 73 | .url = "https://github.com/fixture/alternate/pull/73"' <<< "$ready")"
grep -Fxq 73 "$GH_FIXTURE_RECEIPT"
grep -Fxq github.com/fixture/alternate "$GH_FIXTURE_RECEIPT"
check 'unrelated text' 0 0 "printf '%s' '$explicit'" "$ready"
check 'issue search uses PR and merge as values' 0 0 'gh issue list --label pr --search merge' "$ready"
check 'issue search with global repo flag' 0 0 'gh -R fixture/repo issue list --label pr --search merge' "$ready"
# Merge text that is only data runs nothing (issue #1090).
check 'heredoc mention with an apostrophe' 0 0 $'cat > notes.md <<\'EOF\'\nit\'s later: gh pr merge 5\nEOF\ngit add notes.md' "$ready"
check 'unquoted heredoc mention' 0 0 $'cat > notes.md <<EOF\nrun gh pr merge 5 later\nEOF' "$ready"
check 'commit message from stdin' 0 0 $'git commit -F - <<\'EOF\'\ndocs: gh pr merge 5\nEOF' "$ready"
check 'commit message from a cat heredoc' 0 0 $'git commit -m "$(cat <<\'EOF\'\ndocs: gh pr merge 5\nEOF\n)" && git push' "$ready"
check 'apostrophe in a cat heredoc body' 2 0 $'echo "$(cat <<\'A\'\nit\'s\nA\n)"\ncat <<\'Z\'\n\'\n)"\ngh pr merge 5\nZ' "$ready"
check 'zsh reads no comment after a parenthesis' 2 0 'cd . (#x > x.md | gh pr merge 5' "$ready"
check 'heredoc inside backticks' 2 0 $'echo `cat <<\'A\'\n`\ngh pr merge 5\nA' "$ready"
check 'heredoc inside a substitution' 2 0 $'echo $(cat <<\'A\'\n)\ngh pr merge 5\nA' "$ready"
check 'comment mention' 0 0 'ls # gh pr merge 5' "$ready"
check 'real merge after a heredoc mention' 2 0 $'cat <<\'EOF\'\ngh pr merge 5\nEOF\ngh pr merge 5' "$ready"
check 'shell reads the heredoc' 2 0 $'bash <<\'EOF\'\ngh pr merge 5\nEOF' "$ready"
check 'heredoc piped to a shell' 2 0 $'cat <<\'EOF\' | sh\ngh pr merge 5\nEOF' "$ready"
check 'substitution in an unquoted heredoc' 2 0 $'cat <<EOF\n$(gh pr merge 5)\nEOF' "$ready"
check 'bit shift before a merge' 2 0 $'echo $((1<<n))\ngh pr merge 5' "$ready"
check 'unlisted shell reads the heredoc' 2 0 $'tcsh <<\'EOF\'\ngh pr merge 5\nEOF' "$ready"
check 'written script runs' 2 0 $'cat > x.sh <<\'EOF\'\ngh pr merge 5\nEOF\nchmod +x x.sh; env ./x.sh' "$ready"
check 'joined line hides a merge' 2 0 $'cat <<\'EOF\'\nfoo \\\nEOF\ngh pr merge 5' "$ready"
check 'comment lookalike before a merge' 2 0 'echo ${x:- #}; gh pr merge 5' "$ready"
check 'second here-document on the opener line' 2 0 $'cat <<\'A\' <<B\nB\nA\n$(gh pr merge 5)\nB' "$ready"
check 'comment inside backticks' 2 0 'echo `true #`; gh pr merge 5' "$ready"
check 'short form of push --exec' 2 0 $'cat > x.md <<\'EOF\'\ngh pr merge 5\nEOF\ngit push --exe=\'sh x.md\' ../r.git main' "$ready"
check 'mention with output to /dev/null' 0 0 'ls >/dev/null # gh pr merge 5' "$ready"
python3 -B - "${script%/checks/*}/lib/pr-command-target.py" <<'PYTHON'
import runpy, sys, time
mentions = runpy.run_path(sys.argv[1])["only_mentions_merge"]
commands = [(unit * 65536)[:65000] for unit in ("`", "( ", "$(", "cat <<a\n")]
for command in [*commands, "`" + " #" * 32500]:
    command += "\n# gh pr merge 5"
    start = time.monotonic()
    assert mentions(command) is False
    assert time.monotonic() - start < 1, repr(command[:20])
PYTHON
printf '%s\n' 'ok - 64 KB of hard input is refused in under a second'
check 'missing head precondition' 2 0 'gh pr merge 42 -R github.com/fixture/repo --squash' "$ready"
check 'missing explicit repository' 2 0 "gh pr merge 42 --match-head-commit $head_sha" "$ready"
check 'unconfigured status host' 2 0 "gh pr merge https://github.example.com/fixture/repo/pull/42 --match-head-commit $head_sha" "$ready"
check 'unadmitted repository host' 2 0 "gh pr merge 42 -R github.example.com/fixture/repo --match-head-commit $head_sha" "$ready"
GH_HOST=github.example.com check 'ambient host cannot route unqualified repository' 2 0 \
  "gh pr merge 42 -R fixture/repo --match-head-commit $head_sha" "$ready"
check 'non-ready head' 2 1 "$explicit" "$(jq -c '.headRefOid |= ("f"*40)' <<< "$ready")"
check 'wrong response repository' 2 1 "$explicit" "$(jq -c '.url = "https://github.com/fixture/other/pull/42"' <<< "$ready")"
check 'pending check' 2 1 "$explicit" "$(jq -c '.statusCheckRollup[0] |= (.status = "IN_PROGRESS" | .conclusion = "")' <<< "$ready")"
check 'failed check' 2 1 "$explicit" "$(jq -c '.statusCheckRollup[0].conclusion = "FAILURE"' <<< "$ready")"
check 'pending legacy check' 2 1 "$explicit" "$(jq -c '.statusCheckRollup[3].state = "PENDING"' <<< "$ready")"
check 'behind' 2 1 "$explicit" "$(jq -c '.mergeStateStatus = "BEHIND"' <<< "$ready")"
check 'conflicting' 2 1 "$explicit" "$(jq -c '.mergeStateStatus = "DIRTY"' <<< "$ready")"
check 'draft' 2 1 "$explicit" "$(jq -c '.isDraft = true' <<< "$ready")"
check 'missing checks' 2 1 "$explicit" "$(jq -c '.statusCheckRollup = []' <<< "$ready")"
check 'malformed response' 2 1 "$explicit" '{SYNTHETIC_PRIVATE_STATUS'
check 'failed fetch' 2 1 "$explicit" '' unavailable

check 'base ref advanced beyond the passing PR snapshot' 2 1 "$explicit" "$ready" status "$advanced_sha"
check 'current base with a slash' 0 1 "$explicit" "$(jq -c '.baseRefName = "feat/checkout"' <<< "$ready")"
grep -Fxq repos/fixture/repo/git/ref/heads/feat%2Fcheckout "$GH_FIXTURE_RECEIPT"
check 'ref lookup unavailable' 2 1 "$explicit" "$ready" no-ref
check 'malformed live base' 2 1 "$explicit" "$ready" status bad-sha

# The shell controls above exercise the hook and its real gh argument routing.
# Isolate the clock and transport here so scheduler delay cannot change the verdict.
python3 -B - "$script" "$ready" "$head_sha" "$base_sha" <<'PYTHON'
import json
from pathlib import Path
import runpy
import subprocess
import sys
from unittest.mock import patch

helper = runpy.run_path(str(Path(sys.argv[1]).parent.parent / "lib" / "pr-command-target.py"))
info, head, base = sys.argv[2:]
args = (["42", "--repo", "github.com/fixture/repo"], "fixture/repo",
        "https://github.com/fixture/repo/pull/42", "42", head)

with patch.object(helper["time"], "monotonic", side_effect=[100, 100]), \
     patch.object(helper["subprocess"], "run", side_effect=subprocess.TimeoutExpired("gh", 5)) as gh:
    assert helper["read_merge_readiness"](*args) == "unavailable"
    assert [call.kwargs["timeout"] for call in gh.call_args_list] == [5]

def transport(command, *, timeout, **kwargs):
    if command[1:3] == ["pr", "view"]:
        return subprocess.CompletedProcess(command, 0, info.encode())
    assert command[1] == "api"
    if timeout < 3:
        raise subprocess.TimeoutExpired(command, timeout)
    ref = {"ref": "refs/heads/main", "object": {"sha": base, "type": "commit"}}
    return subprocess.CompletedProcess(command, 0, json.dumps(ref).encode())

with patch.object(helper["time"], "monotonic", side_effect=[100, 100, 103]), \
     patch.object(helper["subprocess"], "run", side_effect=transport) as gh:
    assert helper["read_merge_readiness"](*args) == "unavailable"
    assert [call.kwargs["timeout"] for call in gh.call_args_list] == [5, 2]
PYTHON
printf '%s\n' 'ok - first timeout and shared lookup deadline'
