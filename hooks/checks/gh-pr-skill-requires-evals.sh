#!/bin/bash

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=SCRIPTDIR/../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=SCRIPTDIR/../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"
# shellcheck source=SCRIPTDIR/../lib/gh-pr-body-from-command.sh
source "$__HOOK_LIB_DIR/gh-pr-body-from-command.sh"

readonly HOOK_ID="gh-pr-skill-requires-evals"

if [ "${HOOK_BYPASS_GH_PR_SKILL_REQUIRES_EVALS:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_GH_PR_SKILL_REQUIRES_EVALS=1"
fi

INPUT="$(read_hook_stdin)"
HOOK_TOOL_NAME="$(json_get "$INPUT" '.tool_name')"
if [ "$HOOK_TOOL_NAME" != "Bash" ]; then
  verdict_bypass "$HOOK_ID" "tool $HOOK_TOOL_NAME is not Bash"
fi

COMMAND="$(json_get "$INPUT" '.tool_input.command')"
if [ -z "$COMMAND" ]; then
  verdict_bypass "$HOOK_ID" "no command"
fi

if ! gh_in_command_position "$COMMAND" 'pr[[:space:]]+(create|edit)'; then
  verdict_bypass "$HOOK_ID" "not gh pr create/edit"
fi

REPO_DIR="$(json_get "$INPUT" '.cwd')"
if [ -z "$REPO_DIR" ]; then
  REPO_DIR="$(pwd -P)"
fi

# Parse arguments without evaluating the command. A quoted title or body
# that mentions --base must never change the diff.
pr_base() {
  hook_python -c '
import os, shlex, subprocess, sys

try:
    lexer = shlex.shlex(sys.stdin.read().replace("\\\n", ""), posix=True, punctuation_chars=True)
    lexer.whitespace_split = True
    lexer.commenters = ""
    words = list(lexer)
    if any(w and set(w) <= set(";&|()<>") for w in words):
        sys.exit(1)
    repo, target, action = [], [], ""
    args = iter(words)
    for word in args:
        flag, sep, value = word.partition("=")
        if flag in ("-R", "--repo"):
            repo = ["--repo", value if sep else next(args)]
        elif word.startswith("-R"):
            repo = ["--repo", word[2:]]
        elif not action:
            if word in ("create", "edit"):
                action = word
        elif flag in ("--base", "-B"):
            print(value if sep else next(args))
            sys.exit()
        elif word.startswith("-B"):
            print(word[2:])
            sys.exit()
        elif not sep and (flag in ("-b", "--body", "-F", "--body-file", "-t", "--title", "--attach",
                                   "-m", "--milestone") or flag.startswith(("--add-", "--remove-")) and
                          flag != "--remove-milestone"):
            next(args)
        elif action == "edit" and not word.startswith("-") and not target:
            target = [word]
    if action == "edit":
        result = subprocess.run(["gh", "pr", "view", *target, *repo, "--json", "baseRefName", "--jq", ".baseRefName"],
                                cwd=sys.argv[1], timeout=3, capture_output=True, text=True, check=True,
                                env={**os.environ, "GH_PROMPT_DISABLED": "1"})
        print(result.stdout.strip())
except (ValueError, StopIteration, OSError, subprocess.SubprocessError):
    sys.exit(1)
' "$REPO_DIR" <<<"$COMMAND"
}

resolve_base_ref() {
  local base ref
  base="$(pr_base 2>/dev/null || true)"
  if [ -z "$base" ] && gh_in_command_position "$COMMAND" 'pr[[:space:]]+create'; then
    base="$(git -C "$REPO_DIR" config --get "branch.$(git -C "$REPO_DIR" branch --show-current).gh-merge-base" || true)"
  fi
  if [ -n "$base" ] && git check-ref-format "refs/heads/$base"; then
    for ref in "refs/remotes/origin/$base" "refs/heads/$base"; do
      if git -C "$REPO_DIR" show-ref --verify --quiet "$ref"; then
        printf '%s' "$ref"
        return
      fi
    done
  fi
  if git -C "$REPO_DIR" rev-parse --verify -q origin/HEAD >/dev/null; then
    printf '%s' "origin/HEAD"
  elif git -C "$REPO_DIR" rev-parse --verify -q main >/dev/null; then
    printf '%s' "main"
  elif git -C "$REPO_DIR" rev-parse --verify -q HEAD~1 >/dev/null; then
    printf '%s' "HEAD~1"
  else
    return 1
  fi
}

skill_dir_for_path() {
  local path="$1"
  case "$path" in
    # Bash case wildcards span slashes. Skip templates nested inside skills.
    skill-plugins/*/*/*/SKILL.md) return 0 ;;
    .agents/skills/*/SKILL.md | .claude/skills/*/SKILL.md | skill-plugins/*/*/SKILL.md | skills/*/SKILL.md)
      printf '%s\n' "${path%/SKILL.md}"
      ;;
  esac
}

is_valid_evals_file() {
  local path="$1"
  [ -f "$REPO_DIR/$path" ] || return 1
  # shellcheck disable=SC2016 # jq variables, not shell ones
  hook_jq -e '
    def countChecks($name):
      (if (.[$name]? | type == "array") then [.[$name][]? | select(type == "string" and (gsub("^\\s+|\\s+$"; "") | length > 0))] | length else 0 end);
    (.evals | type == "array" and length >= 3) and
    all(.evals[];
      (.prompt | type == "string" and (gsub("^\\s+|\\s+$"; "") | length > 0)) and
      ((countChecks("expectations") >= 3) or (countChecks("assertions") >= 3))
    )
  ' "$REPO_DIR/$path" >/dev/null
}

has_skill_eval_sections() {
  local body="$1"
  grep -qiE '^##[[:space:]]+Skill eval results[[:space:]]*$' <<<"$body" &&
    grep -qiE '^##[[:space:]]+How to run these tests yourself[[:space:]]*$' <<<"$body"
}

path_changed_in_diff() {
  local path="$1"
  awk -F '\t' -v p="$path" '$NF == p { found = 1 } END { exit !found }' <<<"$DIFF_NAME_STATUS"
}

BASE_HINT=""
if [[ "$COMMAND" == *'&&'* ]]; then
  BASE_HINT=" A chain such as cd folder && gh pr create cannot select the PR base here. Run gh pr separately from the target directory."
fi
BASE_REF="$(resolve_base_ref || true)"
if [ -z "$BASE_REF" ]; then
  verdict_bypass "$HOOK_ID" "could not resolve git base ref"
fi

DIFF_NAME_STATUS="$(git -C "$REPO_DIR" diff --name-status "$BASE_REF"...HEAD -- 2>/dev/null || true)"
if [ -z "$DIFF_NAME_STATUS" ]; then
  verdict_bypass "$HOOK_ID" "no diff against $BASE_REF"
fi

ADDED_SKILL_DIRS=""
MODIFIED_SKILL_DIRS=""
while IFS= read -r line; do
  status="${line%%$'\t'*}"
  path="${line#*$'\t'}"
  path="${path##*$'\t'}"
  skill_dir="$(skill_dir_for_path "$path")"
  if [ -z "$skill_dir" ]; then
    continue
  fi
  case "$status" in
    A*) ADDED_SKILL_DIRS="${ADDED_SKILL_DIRS}${skill_dir}"$'\n' ;;
    M*) MODIFIED_SKILL_DIRS="${MODIFIED_SKILL_DIRS}${skill_dir}"$'\n' ;;
  esac
done <<<"$DIFF_NAME_STATUS"

ADDED_SKILL_DIRS="$(printf '%s' "$ADDED_SKILL_DIRS" | sed '/^$/d' | sort -u)"
MODIFIED_SKILL_DIRS="$(printf '%s' "$MODIFIED_SKILL_DIRS" | sed '/^$/d' | sort -u)"

if [ -z "$ADDED_SKILL_DIRS" ] && [ -z "$MODIFIED_SKILL_DIRS" ]; then
  verdict_bypass "$HOOK_ID" "no skill SKILL.md changes"
fi

if [ -n "$ADDED_SKILL_DIRS" ] && ! gh_pr_edit_without_body "$COMMAND"; then
  BODY_STATUS=0
  BODY_TEXT="$(gh_pr_body_text "$COMMAND" "$REPO_DIR")" || BODY_STATUS=$?
  # An unknown expansion skips only the headings. Still verify the eval files.
  if [ "$BODY_STATUS" != 2 ] && ! has_skill_eval_sections "$BODY_TEXT"; then
    verdict_block "$HOOK_ID" "No step ran. Fix the body file before retrying. Use skill-author to run evals. Add '## Skill eval results' and '## How to run these tests yourself'. Run only the PR step with --body-file after setup succeeds.${BASE_HINT}"
  fi
fi

while IFS= read -r skill_dir; do
  [ -n "$skill_dir" ] || continue
  evals_path="$skill_dir/evals/evals.json"
  if ! path_changed_in_diff "$evals_path"; then
    verdict_block "$HOOK_ID" "Skill PRs Must Ship Evals (IRON LAW): new skill '$skill_dir' must add '$evals_path' in the same PR. Use the skill-author skill, then include '## Skill eval results' and '## How to run these tests yourself' in the PR body.${BASE_HINT}"
  fi
  if ! is_valid_evals_file "$evals_path"; then
    verdict_block "$HOOK_ID" "Skill PRs Must Ship Evals (IRON LAW): '$evals_path' must contain ≥3 evals; each needs a non-empty prompt plus ≥3 non-empty expectations or assertions.${BASE_HINT}"
  fi
done <<<"$ADDED_SKILL_DIRS"

if [ -n "$MODIFIED_SKILL_DIRS" ]; then
  while IFS= read -r skill_dir; do
    [ -n "$skill_dir" ] || continue
    evals_path="$skill_dir/evals/evals.json"
    if ! path_changed_in_diff "$evals_path"; then
      HOOK_EVENT_NAME="$(json_get "$INPUT" '.hook_event_name' || true)"
      verdict_warn "$HOOK_ID" "Existing skill changed without adding a new evals/evals.json file. Consider updating evals and documenting results with skill-author.${BASE_HINT}"
    fi
  done <<<"$MODIFIED_SKILL_DIRS"
fi

verdict_allow "$HOOK_ID" "skill eval gate passed"
