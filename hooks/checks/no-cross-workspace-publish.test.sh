#!/bin/bash
# Test fixture for checks/no-cross-workspace-publish.sh
#
# Hook contract: PreToolUse on Bash, verdict BLOCK (exit 2) for
# `gh pr create --repo <other>`, `gh repo fork`, and `git push` to a remote
# outside the workspace, unless AGENT_PUBLIC_WRITE_APPROVAL names the target
# (`repo=<owner/repo>`). The same commands inside the workspace pass.
# Bypass var: HOOK_BYPASS_NO_CROSS_WORKSPACE_PUBLISH=1.

set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/no-cross-workspace-publish.sh"
PASS=0
FAIL=0
FAIL_DETAILS=()

assert_exit_code() {
  local label="$1"
  local expected="$2"
  local actual="$3"
  if [ "$actual" = "$expected" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$label: expected exit $expected, got $actual")
  fi
}

unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE
export GIT_CONFIG_GLOBAL=/dev/null
TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

# Workspace with distinct publish targets.
WORKSPACE="$TMP_ROOT/workspace"
mkdir -p "$WORKSPACE"
git -C "$WORKSPACE" init -q -b main
git -C "$WORKSPACE" remote add origin https://github.com/me/app.git
git -C "$WORKSPACE" remote add upstream git@github.com:other/app.git
git -C "$WORKSPACE" remote add third https://github.com/third/app.git
# A linked checkout outside the workspace path.
git -C "$WORKSPACE" -c user.name=Test -c user.email=test@example.com \
  commit -q --allow-empty -m initial || exit 1
git -C "$WORKSPACE" worktree add -q -b feat ../linked || exit 1
# An independent repo with the same origin must still be outside.
OUTSIDE="$TMP_ROOT/outside"
mkdir -p "$OUTSIDE"
git -C "$OUTSIDE" init -q -b main
git -C "$OUTSIDE" remote add origin https://github.com/me/app.git
EMPTY_HOME="$TMP_ROOT/home"
mkdir -p "$EMPTY_HOME"

# run_hook COMMAND [ENV...]: prints the hook's exit code.
run_hook() {
  local command="$1"
  shift
  local input rc=0
  input="$(jq -nc --arg cmd "$command" --arg cwd "$WORKSPACE" \
    '{hook_event_name:"PreToolUse",tool_name:"Bash",cwd:$cwd,tool_input:{command:$cmd}}')"
  printf '%s' "$input" |
    env -u AGENT_PUBLIC_WRITE_APPROVAL -u CLAUDE_PROJECT_DIR HOME="$EMPTY_HOME" \
      AGENT_GH_ALLOWLIST_FILE="$TMP_ROOT/no-allowlist.txt" "$@" bash "$SCRIPT" >/dev/null 2>&1 || rc=$?
  echo "$rc"
}

# gh pr create
assert_exit_code "gh pr create in the workspace passes" 0 "$(run_hook 'gh pr create --title x --body y')"
assert_exit_code "gh pr create --repo of the workspace passes" 0 "$(run_hook 'gh pr create --repo me/app --title x')"
assert_exit_code "gh pr create --repo other blocks" 2 "$(run_hook 'gh pr create --repo other/app --title x')"
assert_exit_code "gh pr create -R other blocks" 2 "$(run_hook 'gh pr create -R other/app --title x')"
assert_exit_code "leading gh -R other blocks" 2 "$(run_hook 'gh -R other/app pr create --title x')"
assert_exit_code "leading gh --repo other blocks" 2 "$(run_hook 'gh --repo other/app pr create --title x')"
assert_exit_code "leading gh --repo=other blocks" 2 "$(run_hook 'gh --repo=other/app pr create --title x')"
assert_exit_code "leading gh -R workspace passes" 0 "$(run_hook 'gh -R me/app pr create --title x')"
assert_exit_code "quoted leading repo uses the approval target" 0 \
  "$(run_hook 'gh --repo="other/app" pr create --title x' AGENT_PUBLIC_WRITE_APPROVAL='repo=other/app')"
assert_exit_code "another leading gh option and attached -R are recognized" 2 \
  "$(run_hook 'gh --help=false -Rother/app pr create --title x')"
assert_exit_code "last gh repo option selects the target" 2 \
  "$(run_hook 'gh -R me/app pr create --repo=other/app --title x')"
assert_exit_code "PR title text does not replace the leading repo" 2 \
  "$(run_hook 'gh -R other/app pr create --title "--repo=me/app"')"
assert_exit_code "gh pr create --repo=other after cd && env prefix blocks" 2 \
  "$(run_hook 'cd . && GH_HOST=github.com gh pr create --repo=other/app --title x')"
assert_exit_code "gh pr create --repo other with approval passes" 0 \
  "$(run_hook 'gh pr create --repo other/app --title x' AGENT_PUBLIC_WRITE_APPROVAL='repo=other/app base=main')"
assert_exit_code "gh pr create --repo other with an inline approval prefix passes" 0 \
  "$(run_hook 'AGENT_PUBLIC_WRITE_APPROVAL="repo=other/app" gh pr create --repo other/app --title x')"
assert_exit_code "approval for another repo still blocks" 2 \
  "$(run_hook 'gh pr create --repo other/app --title x' AGENT_PUBLIC_WRITE_APPROVAL='repo=other/else')"
printf 'other/app # trusted\n' >"$TMP_ROOT/allowlist.txt"
assert_exit_code "gh pr create --repo other on the allowlist passes" 0 \
  "$(run_hook 'gh pr create --repo other/app --title x' AGENT_GH_ALLOWLIST_FILE="$TMP_ROOT/allowlist.txt")"
assert_exit_code "linked worktree PR passes" 0 "$(run_hook 'cd ../linked && gh pr create --repo me/app')"
assert_exit_code "gh pr create from a repo outside the workspace blocks" 2 \
  "$(run_hook "cd $OUTSIDE && gh pr create --title x")"
assert_exit_code "approved PR outside the workspace uses its implicit target" 0 \
  "$(run_hook "cd $OUTSIDE && gh pr create --title x" AGENT_PUBLIC_WRITE_APPROVAL='repo=me/app')"

# gh repo fork
assert_exit_code "gh repo fork blocks" 2 "$(run_hook 'gh repo fork other/app --clone=false')"
assert_exit_code "gh repo fork with a leading gh option blocks" 2 \
  "$(run_hook 'gh --help=false repo fork other/app --clone=false')"
assert_exit_code "gh repo fork with approval passes" 0 \
  "$(run_hook 'gh repo fork other/app' AGENT_PUBLIC_WRITE_APPROVAL='repo=other/app')"

# git push
assert_exit_code "git push origin passes" 0 "$(run_hook 'git push origin feat/x')"
assert_exit_code "git push with no remote passes" 0 "$(run_hook 'git push')"
assert_exit_code "git push -u origin HEAD passes" 0 "$(run_hook 'git push -u origin HEAD')"
assert_exit_code "git push to another repo's remote blocks" 2 "$(run_hook 'git push upstream feat/x')"
assert_exit_code "git push to another repo's URL blocks" 2 \
  "$(run_hook 'git push https://github.com/other/app.git HEAD:main')"
assert_exit_code "git push to the workspace URL passes" 0 \
  "$(run_hook 'git push git@github.com:me/app.git HEAD')"
assert_exit_code "linked worktree origin passes" 0 \
  "$(run_hook 'git -C ../linked push origin feat' CLAUDE_PROJECT_DIR="$WORKSPACE")"
assert_exit_code "linked worktree upstream blocks" 2 "$(run_hook 'git -C ../linked push upstream feat')"
assert_exit_code "independent repo with matching origin blocks" 2 "$(run_hook "git -C $OUTSIDE push origin main")"
assert_exit_code "inherited Git directory cannot turn another repo into a linked checkout" 2 \
  "$(run_hook "git -C $OUTSIDE push origin main" GIT_DIR="$WORKSPACE/.git")"
assert_exit_code "outside a Git repository blocks" 2 "$(run_hook 'git -C .. push origin feat')"
assert_exit_code "cd outside && git push blocks" 2 "$(run_hook "cd $OUTSIDE && git push")"
assert_exit_code "git push to another repo with approval passes" 0 \
  "$(run_hook 'git push upstream feat/x' AGENT_PUBLIC_WRITE_APPROVAL='repo=other/app')"
assert_exit_code "approved push does not authorize a later target" 2 \
  "$(run_hook 'AGENT_PUBLIC_WRITE_APPROVAL=repo=other/app git push upstream feat && git push third feat')"
assert_exit_code "allowlisted push does not authorize a later target" 2 \
  "$(run_hook 'git push upstream feat && git push third feat' AGENT_GH_ALLOWLIST_FILE="$TMP_ROOT/allowlist.txt")"
assert_exit_code "independently permitted pushes pass together" 0 \
  "$(run_hook 'git push upstream feat && git push origin feat' AGENT_PUBLIC_WRITE_APPROVAL='repo=other/app')"
assert_exit_code "CLAUDE_PROJECT_DIR widens the workspace" 0 \
  "$(run_hook "cd $OUTSIDE && git push" CLAUDE_PROJECT_DIR="$TMP_ROOT")"

# Global Git options and command wrappers.
assert_exit_code "git -c push to upstream blocks" 2 \
  "$(run_hook 'git -c push.default=current push upstream')"
assert_exit_code "git --no-pager push to upstream blocks" 2 \
  "$(run_hook 'git --no-pager push upstream feat')"
assert_exit_code "command git push to upstream blocks" 2 \
  "$(run_hook 'command git push upstream feat')"
assert_exit_code "path-qualified git push to upstream blocks" 2 \
  "$(run_hook '/usr/bin/git push upstream feat')"
assert_exit_code "env, config, pager and linked worktree options compose" 2 \
  "$(run_hook 'command env GIT_TERMINAL_PROMPT=0 git --no-pager -C ../linked -c push.default=current push upstream')"
assert_exit_code "quoted config value stays one argument" 2 \
  "$(run_hook "git -c 'user.name=Example Name' push upstream feat")"
assert_exit_code "quoted override of the origin push URL is checked" 2 \
  "$(run_hook 'git -c remote.origin.pushurl="https://github.com/other/app.git" push origin feat')"
assert_exit_code "wrapped push to origin passes" 0 \
  "$(run_hook 'command env GIT_TERMINAL_PROMPT=0 /usr/bin/git --no-pager push origin feat')"
assert_exit_code "explicit git dir and work tree use the workspace origin" 0 \
  "$(run_hook 'git --git-dir=.git --work-tree=. push origin feat')"
assert_exit_code "explicit git dir and work tree still check the remote" 2 \
  "$(run_hook 'git --git-dir=.git --work-tree=. push upstream feat')"
mkdir -p "$WORKSPACE/work tree"
assert_exit_code "explicit work tree with a space passes" 0 \
  "$(run_hook 'git --git-dir .git --work-tree="work tree" push origin feat')"
assert_exit_code "explicit work tree with a space still checks the remote" 2 \
  "$(run_hook 'git --git-dir .git --work-tree="work tree" push upstream feat')"
assert_exit_code "explicit git dir outside the workspace blocks" 2 \
  "$(run_hook "git --git-dir=$OUTSIDE/.git push origin feat")"
assert_exit_code "explicit work tree outside the workspace blocks" 2 \
  "$(run_hook "git --git-dir=.git --work-tree=$OUTSIDE push origin feat")"
assert_exit_code "config-selected implicit push remote is checked" 2 \
  "$(run_hook 'git -c remote.pushDefault=upstream push')"
assert_exit_code "inline approval after env applies to its push" 0 \
  "$(run_hook 'env AGENT_PUBLIC_WRITE_APPROVAL="repo=other/app" git -c push.default=current push upstream')"
assert_exit_code "wrapped non-push command with push as an argument passes" 0 \
  "$(run_hook 'command git -c push.default=current log --grep=push upstream')"

# Not publishing
assert_exit_code "echoed mention passes" 0 "$(run_hook "echo 'gh repo fork other/app'")"
assert_exit_code "double-quoted commit message passes" 0 \
  "$(run_hook 'git commit -m "docs: then; git push upstream main"')"
assert_exit_code "single-quoted publish example passes" 0 \
  "$(run_hook "git commit -m 'docs: examples (git push upstream main) || gh repo fork other/app'")"
assert_exit_code "multiline quoted publish example passes" 0 \
  "$(run_hook $'git commit -m "docs: examples\ngit push upstream main\nmore text"')"
assert_exit_code "real push after a quoted example blocks" 2 \
  "$(run_hook 'git commit -m "docs: then; git push origin main" && git push upstream main')"
assert_exit_code "real push in a double-quoted substitution blocks" 2 \
  "$(run_hook 'printf "%s" "$(git push upstream main)"')"
assert_exit_code "gh pr view passes" 0 "$(run_hook 'gh pr view 3 --repo other/app')"
assert_exit_code "gh pr view with a leading repo passes" 0 "$(run_hook 'gh -R other/app pr view 3')"
assert_exit_code "git status passes" 0 "$(run_hook 'git status')"
NON_BASH='{"hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"x"}}'
assert_exit_code "non-Bash tool passes" 0 "$(printf '%s' "$NON_BASH" | bash "$SCRIPT" >/dev/null 2>&1; echo $?)"
assert_exit_code "bypass env var passes" 0 \
  "$(run_hook 'gh repo fork other/app' HOOK_BYPASS_NO_CROSS_WORKSPACE_PUBLISH=1)"

echo ""
echo "no-cross-workspace-publish.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do
    echo "  ✗ $detail"
  done
  exit 1
fi
exit 0
