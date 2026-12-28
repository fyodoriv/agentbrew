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
  input="$(jq -nc --arg cmd "$command" --arg cwd "$WORKSPACE" --arg sid "${SESSION:-sample}" \
    '{session_id:$sid,hook_event_name:"PreToolUse",tool_name:"Bash",cwd:$cwd,tool_input:{command:$cmd}}')"
  printf '%s' "$input" |
    env -u AGENT_PUBLIC_WRITE_APPROVAL -u CLAUDE_PROJECT_DIR -u GH_HOST -u GH_REPO \
      HOME="$EMPTY_HOME" GH_CONFIG_DIR="$TMP_ROOT/gh" \
      AGENT_GH_ALLOWLIST_FILE="$TMP_ROOT/no-allowlist.txt" "$@" bash "$SCRIPT" >/dev/null 2>"$TMP_ROOT/verdict" || rc=$?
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

# Only a scratch copy reads a fixture in place of administrator settings.
policy="$TMP_ROOT/publish.conf"
ln -s "$(dirname "$SCRIPT")/../lib" "$TMP_ROOT/lib"
sed "s|/etc/agentbrew/publish.conf|$policy|g" "$SCRIPT" > "$TMP_ROOT/guard.sh"
SCRIPT="$TMP_ROOT/guard.sh"
printf '%s\n' 'issueOnly=locked,git.example.com' 'askFirst=team/app,team/tools,code.example.com/team/app' > "$policy"
mkdir "$WORKSPACE/sub"
git -C "$WORKSPACE/sub" init -q
git -C "$WORKSPACE/sub" remote add origin git@github.com:locked/app.git
mkdir "$WORKSPACE/ask"
git -C "$WORKSPACE/ask" init -q
git -C "$WORKSPACE/ask" remote add origin https://github.com/team/app.git
mkdir "$WORKSPACE/fork" "$TMP_ROOT/bin"
git -C "$WORKSPACE/fork" init -q
git -C "$WORKSPACE/fork" remote add origin https://github.com/me/app.git
git -C "$WORKSPACE/fork" remote add upstream https://github.com/locked/app.git
printf '%s\n' '#!/bin/sh' 'for host do :; done' 'case "$host" in mirror.example.com) host=git.example.com ;; esac' \
  'echo "hostname $host"' > "$TMP_ROOT/bin/ssh"
chmod +x "$TMP_ROOT/bin/ssh"
export PATH="$TMP_ROOT/bin:$PATH"
cp "$policy" "$TMP_ROOT/initial"
printf '   \n  # Local settings\n' >> "$policy"
assert_exit_code "blank settings lines" 0 "$(run_hook 'git push origin topic')"
mv "$TMP_ROOT/initial" "$policy"

mkdir "$WORKSPACE/alternate" "$TMP_ROOT/plain" "$TMP_ROOT/gh"
git -C "$WORKSPACE/alternate" init -q
git -C "$WORKSPACE/alternate" remote add origin https://other.example.com/me/app.git
assert_exit_code "default host for a named repository" 2 \
  "$(run_hook 'cd alternate && gh pr comment 1 -R team/app')"
printf '%s\n' 'git.example.com:' '  git_protocol: https' > "$TMP_ROOT/gh/hosts.yml"
assert_exit_code "sole configured host" 2 "$(run_hook 'cd alternate && gh pr comment 1 -R me/app')"
assert_exit_code "explicit host takes precedence" 0 \
  "$(run_hook 'cd alternate && GH_HOST=github.com gh pr comment 1 -R me/app')"
assert_exit_code "qualified repository takes precedence" 0 \
  "$(run_hook 'cd alternate && gh pr comment 1 -R github.com/me/app')"
printf '%s\n' 'other.example.com:' '  git_protocol: https' >> "$TMP_ROOT/gh/hosts.yml"
assert_exit_code "multiple hosts use the public default" 2 \
  "$(run_hook 'cd alternate && gh issue create --repo team/app')"
assert_exit_code "repository creation needs a full name" 2 "$(run_hook 'cd ../plain && gh repo create sample')"
assert_exit_code "diagnostic asks for owner/name" 0 "$(grep -Fq 'owner/name' "$TMP_ROOT/verdict"; echo $?)"

for cmd in 'git status' 'git push origin topic' 'git commit -m "gh pr create -R locked/app"' \
  'gh api -X PUT notifications' 'gh api -X PATCH notifications/threads/1' 'gh api -X POST gists' \
  'cd sub && gh repo deploy-key list' 'cd sub && gh release verify-asset v1 asset' \
  'gh pr comment 1 --body "$(printf sample)" -R me/app' \
  $'gh issue create --body-file - -R me/app <<\'END\'\ngh pr create -R locked/app\nEND' \
  'gh api -X PATCH user -f name=example' 'gh api -X PUT /user/following/example' \
  'gh repo edit --description locked/app me/app' \
  'gh pr comment -b https://github.com/locked/app/pull/1 3' \
  'gh pr comment -b "note & gh pr create -R locked/app" 3' \
  'if gh pr view -R locked/app; then git status 2>&1; fi' \
  'for item in a b; do gh pr ls -R locked/app; done' \
  'gh pr ls -R locked/app' 'gh issue ls -R team/app' \
  'gh api graphql -f query="query Pulls { viewer { login } }"' \
  'cd fork && gh api graphql -f "query={ viewer { login } }"' \
  'cd fork && gh issue create' \
  'gh pr view -R locked/app' 'gh -R team/app pr list' 'gh issue create -R locked/app' \
  'gh issue comment 1 -R locked/app' 'gh pr comment 2 -R me/app' 'gh api repos/locked/app/pulls' \
  'gh api -X GET repos/team/app/issues -f state=open' 'gh api repos/locked/app/issues -f title=x' \
  'gh api repos/locked/app/issues/1/comments -f body=x' 'cd sub && git log'; do
  assert_exit_code "$cmd" 0 "$(run_hook "$cmd")"
done
for cmd in 'gh pr create -R locked/app' 'gh -R locked/app pr merge 2' \
  'gh pr comment 1 --body "$(printf sample)" -R locked/app' \
  'gh issue create --title $(printf sample) --repo team/app' \
  'gh pr comment 1 --body "$(printf "%s" "$(printf sample)")" -R locked/app' \
  'printf "%s" "$(gh pr merge 2 -R locked/app)"' \
  $'gh pr comment 1 --body "$(cat <<END\nsample (text)\nEND\n)" --repo locked/app' \
  $'gh issue create --body-file - <<END -R team/app\nsample\nEND' \
  'cd sub && gh repo deploy-key add sample.pub' \
  'gh repo edit --description "sample project" locked/app' \
  'gh repo delete --yes locked/app' 'gh repo delete --yes https://github.com/locked/app' \
  'gh pr merge --squash --subject "sample" https://github.com/locked/app/pull/1' \
  'gh pr merge -r -R locked/app 2' 'gh pr review -c -b note https://github.com/locked/app/pull/1' \
  'gh issue edit 1 --add-label sample https://github.com/locked/app/issues/2' \
  'gh issue transfer 2 locked/app' \
  'gh pr comment --body=sample https://github.com/locked/app/pull/1' \
  'gh issue comment -b sample https://github.com/team/app/issues/2' \
  'gh pr close --comment sample -- https://github.com/locked/app/pull/1' \
  'for item in a b; do gh pr create -R locked/app; done' \
  'while gh pr merge 2 -R locked/app; do echo next; done' \
  'until true; do git -C sub commit -m test; done' \
  'if gh pr create -R locked/app; then echo done; fi' \
  'if true; then gh pr merge 2 -R locked/app; fi' \
  'if false; then true; else gh pr create -R locked/app; fi' \
  '{ gh pr create -R locked/app; }' '(gh pr create -R locked/app)' \
  'git status & gh pr create -R locked/app' \
  'if false; then true; elif gh pr create -R locked/app; then true; fi' \
  'cd sub && gh api graphql -F query=@document.graphql' \
  'gh pr -R locked/app close 1' 'export GH_REPO=team/app && gh pr comment 3' \
  'cd ask && gh issue create -R me/app' 'git -C ask commit -m test' \
  'gh api --method=PATCH /repos/locked/app/issues/1' \
  'GH_REPO=locked/app gh release create v1' 'gh api -X POST repos/locked/app/pulls' \
  'gh api repos/team/app/issues -f title=x' 'gh issue comment 2 --repo=team/app' \
  'cd sub && git commit -m test' 'git -C sub push origin topic' \
  'cd fork && gh pr create' 'git -C fork commit -m test' \
  'cd sub && gh api graphql -f query="mutation Update { updateIssue(input: {}) { clientMutationId } }"' \
  'GH_HOST=git.example.com gh pr create -R me/app' \
  'git push git@mirror.example.com:me/app.git' 'git push https://git.example.com/group/me/app.git' \
  'git push ssh://git@git.example.com/me/app.git' 'GH_REPO=team/app gh pr create' \
  'gh api --hostname git.example.com -X DELETE repos/me/app/releases/1'; do
  assert_exit_code "$cmd" 2 "$(run_hook "$cmd" AGENT_PUBLIC_WRITE_APPROVAL='repo=locked/app repo=team/app repo=me/app')"
done
git -C "$WORKSPACE/fork" remote remove upstream
git -C "$WORKSPACE/fork" remote set-url --add --push origin https://github.com/me/app.git
git -C "$WORKSPACE/fork" remote set-url --add --push origin https://github.com/locked/app.git
assert_exit_code "all push destinations" 2 "$(run_hook 'git -C fork push origin topic')"
assert_exit_code "checkout push destinations" 2 "$(run_hook 'cd fork && gh pr merge 2')"
assert_exit_code "agent text cannot grant approval" 2 \
  "$(run_hook 'echo approve=sample:team/app && gh pr comment 1 -R team/app')"
assert_exit_code "bypass cannot grant approval" 2 \
  "$(run_hook 'gh pr comment 1 -R team/app' HOOK_BYPASS_NO_CROSS_WORKSPACE_PUBLISH=1)"
printf '%s\n' 'approve=sample:team/app' >> "$policy"
assert_exit_code "approved checkout" 0 "$(run_hook 'git -C ask commit -m test')"
assert_exit_code "other repo" 2 "$(run_hook 'gh issue create -R team/tools')"
assert_exit_code "different host" 2 "$(run_hook 'gh issue create -R code.example.com/team/app')"
assert_exit_code "first approved write" 0 "$(run_hook 'gh pr comment 1 -R team/app')"
assert_exit_code "same session" 0 "$(run_hook 'GH_REPO=team/app gh issue create')"
assert_exit_code "issue-only still wins" 2 "$(run_hook 'cd ask && gh pr merge 2 -R locked/app')"
SESSION=next
assert_exit_code "other session" 2 "$(run_hook 'gh pr comment 1 -R team/app')"
printf '%s\n' 'invalid' > "$policy"
assert_exit_code "invalid policy" 2 "$(run_hook 'git push origin topic')"
assert_exit_code "diagnostic names policy file" 0 "$(grep -Fq "$policy" "$TMP_ROOT/verdict"; echo $?)"

echo ""
echo "no-cross-workspace-publish.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do
    echo "  ✗ $detail"
  done
  exit 1
fi
exit 0
