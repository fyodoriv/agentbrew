#!/usr/bin/env bash
# Called by sprint.sh while it owns the sprint lock.
set -euo pipefail
worker=${1:?worker record}
path=$(cat "$worker/path")
repo=$(cat "$worker/repo")
issue=${worker##*-}
[[ ! -s $worker/task ]] || issue=$(cat "$worker/task")
instance=""
[[ ! -s $worker/instance ]] || instance=$(cat "$worker/instance")
selector="path:$path"
timer=$(command -v timeout || command -v gtimeout)
trim=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/../../wrap-up/scripts/trim-build-output.sh
ended_seen=0
# Without the run-goal skill, no ignored file counts as rebuildable.
# Not through the wrap-up folder: it can be missing when run-goal is not.
rules=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/../../run-goal/scripts/rebuildable.sh
rebuildable() { return 1; }
# shellcheck source=../../run-goal/scripts/rebuildable.sh
[[ ! -f $rules ]] || . "$rules"
# A kept worker whose agents have ended loses only its rebuildable build output.
keep() {
  printf 'Keep %s: %s\n' "$worker" "$*"
  if [[ $ended_seen == 1 ]] && ended; then
    if [[ -f $trim ]]; then bash "$trim" "$path" || true; else echo "Trim skipped: wrap-up skill not found"; fi
  fi
  exit 0
}
[[ -d $path && -f $path/.git ]] || keep "missing linked Git worktree"
repo_id=$(awk -F '\t' -v repo="$repo" -v issue="$issue" '$1==repo && $3==issue {print $2}' queue)
[[ -n $repo_id ]] || keep "missing sprint queue entry"
tree=$("$timer" 30 orca worktree show --worktree "$selector" --json) || keep "worktree state unknown"
jq -e --arg path "$path" --arg repo "$repo_id" --arg issue "$issue" --arg instance "$instance" '
  .ok == true and (.result.worktree | .path == $path and .repoId == $repo
  and .hostId == "local" and .isMainWorktree == false and
  (if ($issue|startswith("task-")) then $instance!="" and .instanceId==$instance and .linkedIssue==null
   else (.linkedIssue|tostring)==$issue end))
' <<< "$tree" >/dev/null || keep "worktree identity changed"

ended() {
  "$timer" 30 orca agent list --worktree "$selector" --json | jq -e '
    .ok == true and (.result | .truncated == false and (.agents|type) == "array"
    and all(.agents[]; .state == "done" or .state == "idle"))
  ' >/dev/null
}
ended || keep "worker busy or session state unknown"
ended_seen=1
branch=$(git -C "$path" branch --show-current) || keep "branch unknown"
[[ -n $branch && $branch != main ]] || keep "detached or main branch"
head=$(git -C "$path" rev-parse HEAD) || keep "HEAD unknown"
prs() {
  "$timer" 30 gh pr list --repo "$repo" --head "$branch" --state "$1" --limit 1 --json state,headRefOid,isCrossRepository
}
no_open_pr() { prs open | jq -e 'type=="array" and length==0' >/dev/null; }
no_open_pr || keep "open PR or unknown PR status"
history=$(prs all) || keep "PR history unknown"
closed=$(jq -er --arg head "$head" '
  if type!="array" then error("invalid PR list")
  elif length==0 then "none"
  elif (first | (.state=="MERGED" or .state=="CLOSED") and .isCrossRepository==false and .headRefOid==$head)
  then "closed" else "unknown" end' <<< "$history") || keep "PR history unknown"
case "$closed" in
  none)
    default_branch=$("$timer" 30 gh api "repos/$repo" --jq '.default_branch // empty') || keep "unknown default branch"
    [[ -n $default_branch ]] || keep "unknown default branch"
    [[ $branch != "$default_branch" ]] || keep "current branch is the default branch"
    ref=$(jq -nr --arg branch "$default_branch" '$branch|@uri') || keep "unknown default branch"
    default_head=$("$timer" 30 gh api "repos/$repo/commits/$ref" --jq '.sha // empty') || keep "unknown default branch commit"
    [[ -n $default_head ]] || keep "unknown default branch commit"
    git -C "$path" merge-base --is-ancestor "$head" "$default_head" || keep "commits ahead of the default branch or unknown default branch commit"
    ;;
  unknown) keep "PR head or state changed" ;;
esac
status() { git -C "$path" status --porcelain=v1 --untracked-files=all --ignore-submodules=none; }
# `status` hides ignored files, but removal deletes them too.
keep_ignored() {
  local list line
  list=$(git -C "$path" status --porcelain=v1 --untracked-files=normal --ignored=matching --ignore-submodules=none) || keep "worktree status unknown"
  while IFS= read -r line; do
    [[ $line != '!! '* ]] || rebuildable "${line:3}" || keep "ignored files present"
  done <<< "$list"
}
dirty=$(status) || keep "worktree status unknown"
if [[ -n $dirty ]]; then
  case "$closed:$dirty" in
    'closed: M package-lock.json'|'closed:M  package-lock.json'|'closed:MM package-lock.json') ;;
    *) keep "dirty worktree" ;;
  esac
fi
keep_ignored

# Repeat live guards immediately before changing files or stopping sessions.
ended || keep "agent state changed"
no_open_pr || keep "PR state changed"
[[ $(git -C "$path" branch --show-current) == "$branch" && $(git -C "$path" rev-parse HEAD) == "$head" ]] || keep "branch changed"
current=$(status) || keep "worktree status unknown"
[[ $current == "$dirty" ]] || keep "worktree changed"
keep_ignored
if [[ -n $dirty ]]; then
  git -C "$path" restore --source=HEAD --staged --worktree -- package-lock.json
fi
remaining=$(status)
[[ -z $remaining ]] || keep "worktree changed"
receipt=$("$timer" 30 orca worktree rm --worktree "$selector" --delete-branch --json)
outcome=$(jq -er 'select(.ok==true) | .result.branchDeleteOutcome // "unreported"' <<< "$receipt")
printf '%s\n' "$outcome" > "$worker/reaped"
printf 'Reaped %s (branch %s)\n' "$worker" "$outcome"
