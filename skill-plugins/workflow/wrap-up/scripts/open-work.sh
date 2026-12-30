#!/bin/bash
# List the open work in each git checkout, one line per item. Read-only except
# for `git fetch`. The wrap-up skill, the repo checkups, and the pre-task check
# in the deployed agent instructions all call it.
#
# Usage: open-work.sh [REPO ...]     (default: the current repo)
#
# Environment:
#   OPEN_WORK_NO_FETCH=1   skip `git fetch`
#   OPEN_WORK_NO_GH=1      skip pull request lookups
#   OPEN_WORK_IGNORE_AUTHORS  extended regex of comment authors to skip
#                          (default: ^(github-actions|dependabot)(\[bot\])?$)
#   OPEN_WORK_IGNORE_BODIES   extended regex of comment bodies to skip
#                          (default: none)
#
# Kinds:
#   dirty      uncommitted or untracked files
#   do-not-stage  an uncommitted path that must never be committed: secrets,
#              keys, databases, or private/ data
#   worktree   another dirty checkout or a checkout with outstanding commits
#   stash      stashed changes
#   unpushed   commits on the current branch that no remote has
#   branch     a local branch with commits not on the default branch
#   pr         an open pull request by you (draft, checks, merge state)
#   reply      a comment or review body by someone else on your open pull
#              request, posted after your last reply (author and link only)
#   unknown    the script could not check; check by hand
#
# It prints paths, branch names and counts only, never file contents.
# Exit 0 when nothing is open, 1 when something is, 2 on bad input.
# Runs under macOS /bin/bash 3.2.

set -uo pipefail

NO_FETCH="${OPEN_WORK_NO_FETCH:-0}"
fetch_helper="$(dirname "$0")/fetch-repos.sh"
NO_GH="${OPEN_WORK_NO_GH:-0}"
open=0

say() {
  printf '  %-9s %s\n' "$1" "$2"
  open=1
}

# Paths that must never be committed (repo-relative).
risky() {
  case "$1" in
    .env.example | .env.sample | .env.template | */.env.example | */.env.sample | */.env.template) return 1 ;;
    .env | .env.* | */.env | */.env.*) return 0 ;;
    *.pem | *.key | *.p12 | *.pfx | *.kdbx | *id_rsa* | *id_ed25519*) return 0 ;;
    *.sqlite | *.sqlite3 | *.sqlite-wal | *.sqlite-shm | *.db) return 0 ;;
    *credentials* | *secret* | *.token) return 0 ;;
    private/* | */private/*) return 0 ;;
  esac
  return 1
}

# The risky paths among a checkout's uncommitted and untracked files.
risky_changes() {
  local line path changes
  changes="$(git -C "$1" status --porcelain --untracked-files=all 2>/dev/null)" ||
    { say unknown "git status failed in $1"; return; }
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    path="${line:3}"
    path="${path#\"}"
    path="${path%\"}"
    if risky "$path"; then say do-not-stage "$path${2:+ (in $2)}"; fi
  done <<<"$changes"
}

default_branch() {
  local ref
  ref="$(git -C "$1" symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null)" && {
    echo "${ref#origin/}"
    return
  }
  # No local origin/HEAD (common in fresh clones): ask the remote.
  if [ "$2" = ok ] && ref="$(bash "$fetch_helper" --remote-head "$1" | sed -n 's#^ref: refs/heads/\([^[:space:]]*\)[[:space:]]*HEAD$#\1#p')" && [ -n "$ref" ]; then
    echo "$ref"
    return
  fi
  for b in main master; do
    git -C "$1" rev-parse -q --verify "refs/remotes/origin/$b" >/dev/null && {
      echo "$b"
      return
    }
  done
  for b in main master; do
    if git -C "$1" rev-parse -q --verify "refs/heads/$b" >/dev/null; then
      echo "$b"
      return
    fi
  done
  git -C "$1" branch --show-current
}

requested() {
  local path
  for path in "${tops[@]}"; do
    [ "$path" -ef "$1" ] && return 0
  done
  return 1
}

check_repo() {
  local top="$1" base base_ref current n
  echo "$top"
  base="$(default_branch "$top" "$2")"
  current="$(git -C "$top" branch --show-current)" || say unknown "could not read current branch"

  if [ -n "$current" ]; then
    n="$(git -C "$top" status --porcelain | awk 'END {print NR}')" || say unknown "git status failed in $top"
    [ "$n" -gt 0 ] && say dirty "$n uncommitted or untracked file(s) on $current"
    [ "$n" -eq 0 ] || risky_changes "$top"
    if git -C "$top" rev-parse -q --verify "refs/remotes/origin/$current" >/dev/null; then
      n="$(git -C "$top" rev-list --count "origin/$current..$current")"
    else
      n="$(git -C "$top" rev-list --count "$current" --not --remotes)"
    fi || { say unknown "could not count unpushed commits on $current"; n=0; }
    [ "$n" -gt 0 ] && say unpushed "$n commit(s) on $current"
  fi

  # Check shared refs, worktrees and PRs once per repository in this invocation.
  if [ "${#tops[@]}" -gt 1 ]; then
    local common seen
    if common="$(git -C "$top" rev-parse --git-common-dir)"; then
      case "$common" in /*) ;; *) common="$top/$common" ;; esac
      for seen in "${checked[@]:-}"; do
        [ "$common" -ef "$seen" ] && return 0
      done
      checked+=("$common")
    else
      say unknown "could not identify shared repository"
    fi
  fi
  [ "$NO_FETCH" = 1 ] || [ "$2" = ok ] || say unknown "git fetch failed; results may be stale"
  [ -n "$base" ] || { say unknown "could not identify base branch"; return 0; }
  base_ref="origin/$base"
  git -C "$top" rev-parse -q --verify "refs/remotes/$base_ref" >/dev/null || base_ref="refs/heads/$base"
  n="$(git -C "$top" stash list | awk 'END {print NR}')" || say unknown "git stash list failed"
  [ "$n" -gt 0 ] && say stash "$n stash(es)"

  local b ahead merged fork pid back base_pids merged_heads=""
  # Patch ids of the base's recent commits: a squash merge is one of them.
  base_pids="$(git -C "$top" log -p --no-merges --format='commit %H' -n 1000 "$base_ref" 2>/dev/null | git -C "$top" patch-id --stable | cut -d' ' -f1)" ||
    say unknown "could not read history of $base"
  # Head commits of PRs merged into the base: a squash that carried a conflict fix matches no patch id.
  if [ "$NO_GH" != 1 ] && command -v gh >/dev/null 2>&1; then
    merged_heads="$(cd "$top" && gh pr list --state merged --base "$base" --limit 500 --json headRefOid --jq '.[].headRefOid' 2>/dev/null)" ||
      say unknown "gh pr list failed for merged pull requests"
  fi
  # shipped <branch>: true when the base already has the branch's change.
  # A squash-merged branch keeps its commits: it is shipped when its tip is a
  # merged PR's head, when its whole diff is one commit on the base that no
  # later commit reverts (still true after the base changes the same lines), or
  # when merging it would leave the base unchanged (needs git 2.38+).
  shipped() {
    local b="$1"
    if [ -n "$merged_heads" ] && grep -qx "$(git -C "$top" rev-parse "$b")" <<<"$merged_heads"; then
      return 0
    fi
    fork="$(git -C "$top" merge-base "$base_ref" "$b" 2>/dev/null)" || fork=""
    pid=""
    back=""
    if [ -n "$fork" ]; then
      pid="$(git -C "$top" diff "$fork" "$b" | git -C "$top" patch-id --stable | cut -d' ' -f1)"
      back="$(git -C "$top" diff "$b" "$fork" | git -C "$top" patch-id --stable | cut -d' ' -f1)"
    fi
    # More copies of the change than reverts of it: a revert of a revert counts as re-applied.
    if [ -n "$pid" ] && [ "$(grep -cx "$pid" <<<"$base_pids")" -gt "$(grep -cx "$back" <<<"$base_pids")" ]; then
      return 0
    fi
    merged="$(git -C "$top" merge-tree --write-tree "$base_ref" "$b" 2>/dev/null)" &&
      [ "$merged" = "$(git -C "$top" rev-parse "$base_ref^{tree}")" ]
  }
  # landed_pct <branch>: the share of the branch's added non-blank lines that
  # the base gained in the same files since the fork. A branch whose change reached the
  # base through other PRs matches no patch id; a high share says "look, then
  # delete it", not "continue it".
  landed_pct() {
    local fork
    fork="$(git -C "$top" merge-base "$base_ref" "$1" 2>/dev/null)" || return 1
    git -C "$top" diff --no-color -U0 "$fork" "$1" 2>/dev/null | awk -v top="$top" -v fork="$fork" -v base="$base_ref" '
      # q: one shell word in single quotes, so a file name never runs as code.
      function q(s,   out, i, c) {
        out = "\047"
        for (i = 1; i <= length(s); i++) { c = substr(s, i, 1); out = out (c == "\047" ? "\047\\\047\047" : c) }
        return out "\047"
      }
      function trim(s) { gsub(/^[ \t]+|[ \t]+$/, "", s); return s }
      function count(rev, f, into,   cmd, l) {
        cmd = (top == "" ? "git" : "git -C " q(top)) " show " q(rev ":" f) " 2>/dev/null"
        while ((cmd | getline l) > 0) { l = trim(l); if (l != "") into[f, l]++ }
        close(cmd)
      }
      /^\+\+\+ / { file = ($0 == "+++ /dev/null") ? "" : substr($0, 7); next }
      /^\+/ && file != "" { line = trim(substr($0, 2)); if (line != "") { n++; want[file, line]++; files[file] = 1 } }
      END {
        if (n == 0) exit
        # Only lines the base gained since the fork count, each once: a move or a reindent gained nothing.
        for (f in files) { count(fork, f, before); count(base, f, after) }
        for (k in want) { g = after[k] - before[k]; if (g > 0) hit += (want[k] < g ? want[k] : g) }
        printf "%d\n", (100 * hit) / n
      }
    '
  }
  local branches pct landed_min="${OPEN_WORK_LANDED_PCT:-90}"
  branches="$(git -C "$top" for-each-ref --format='%(refname:short)' refs/heads)" || say unknown "could not list branches"
  while IFS= read -r b; do
    [ -n "$b" ] && [ "$b" != "$base" ] || continue
    # Data and bot branches are not work: the git-native task log, Pages, dependency bots.
    case "$b" in tasks-claims | gh-pages | dependabot/* | renovate/*) continue ;; esac
    ahead="$(git -C "$top" rev-list --count "$base_ref..$b" 2>/dev/null)" ||
      { say unknown "could not count commits on $b"; continue; }
    [ "$ahead" -gt 0 ] || continue
    shipped "$b" && continue
    pct=""
    # Commits not yet on the branch's own upstream are new work: never call them landed.
    if ! git -C "$top" rev-parse -q --verify "refs/remotes/origin/$b" >/dev/null ||
      [ "$(git -C "$top" rev-list --count "origin/$b..$b")" -eq 0 ]; then
      pct="$(landed_pct "$b")"
    fi
    if [ -n "$pct" ] && [ "$pct" -ge "$landed_min" ]; then
      say branch "$b: $ahead commit(s) not on $base, likely landed ($pct% of its added lines are on $base): look, then delete it"
    else
      say branch "$b: $ahead commit(s) not on $base"
    fi
  done <<<"$branches"

  # Git lists the main checkout first, even when called from a linked one.
  local wt line wb dirty trees oid base_oid="" merged_refs=""
  trees="$(git -C "$top" worktree list --porcelain)" || say unknown "git worktree list failed"
  if [[ "$trees" == *$'\ndetached'* ]]; then
    base_oid="$(git -C "$top" rev-parse --verify "$base_ref")" || say unknown "could not resolve $base"
  fi
  # A squash can leave a review on an earlier commit of the merged PR.
  # Only local commit objects can be used as exclusions by rev-list.
  if [ -n "$merged_heads" ] && [ -n "$base_oid" ]; then
    merged_refs="$(git -C "$top" cat-file --batch-check <<<"$merged_heads" |
      awk '$2 == "commit" {print "^" $1}')" || say unknown "could not inspect merged commits"
  fi
  while IFS= read -r line; do
    case "$line" in
      "worktree "*) wt="${line#worktree }"; wb=""; oid="" ;;
      bare) wt="" ;;
      "HEAD "*) oid="${line#HEAD }" ;;
      "branch "*) wb="${line#branch refs/heads/}" ;;
      "")
        [ -n "${wt:-}" ] || continue
        # The per-checkout pass handles requested named branches.
        if [ -n "$wb" ] && requested "$wt"; then continue; fi
        dirty="$(git -C "$wt" status --porcelain 2>/dev/null | awk 'END {print NR}')" ||
          { say unknown "git status failed in $wt"; continue; }
        if [ -n "$wb" ]; then
          ahead="$(git -C "$wt" rev-list --count "$base_ref..HEAD")"
        elif [ -n "$oid" ] && [ "$oid" = "$base_oid" ]; then
          ahead=0
        else
          # A detached review may still be reachable from another remote.
          ahead="$(git -C "$wt" rev-list --count HEAD --not "$base_ref" --remotes --stdin <<<"$merged_refs")"
        fi || { say unknown "could not count commits in $wt"; ahead=0; }
        # A clean worktree of a shipped branch is not work; one with uncommitted files still is.
        if [ -n "$wb" ] && [ "$dirty" -eq 0 ] && [ "$ahead" -gt 0 ] && shipped "$wb"; then ahead=0; fi
        if [ "$ahead" -eq 0 ] && [ "$dirty" -gt 0 ] && requested "$wt"; then
          say dirty "$dirty uncommitted or untracked file(s) on detached HEAD"
          risky_changes "$wt"
        elif [ "$ahead" -gt 0 ] || [ "$dirty" -gt 0 ]; then
          say worktree "$wt [${wb:-detached}]: $ahead commit(s) not on $base, $dirty uncommitted file(s)"
          [ "$dirty" -eq 0 ] || risky_changes "$wt" "worktree ${wb:-detached}"
        fi
        ;;
    esac
  done <<<"$trees"$'\n'

  [ "$NO_GH" = 1 ] && return 0
  if ! command -v gh >/dev/null 2>&1; then
    say unknown "gh is not installed; pull requests not checked"
    return 0
  fi
  local prs
  if prs="$(cd "$top" && gh pr list --author @me --state open --limit 50 \
    --json number,title,headRefName,isDraft,mergeable,statusCheckRollup \
    --jq '.[] | [.number, (if .isDraft then "draft" else "ready" end), .headRefName, .mergeable,
      ([.statusCheckRollup[]? | (.conclusion // .state // "") |
        if . == "SUCCESS" or . == "NEUTRAL" or . == "SKIPPED" then "green"
        elif . == "" or . == "PENDING" or . == "IN_PROGRESS" or . == "QUEUED" then "pending"
        else "red" end] | if any(. == "red") then "red"
        elif any(. == "pending") then "pending"
        elif length == 0 then "no-checks" else "green" end), .title] | @tsv' 2>/dev/null)"; then
    local number state head mergeable checks title
    while IFS=$'\t' read -r number state head mergeable checks title; do
      [ -n "$number" ] || continue
      say pr "#$number $state, checks $checks, $(echo "$mergeable" | tr "[:upper:]" "[:lower:]") $head: $title"
    done <<<"$prs"
  else
    say unknown "gh pr list failed (no GitHub remote, or not signed in)"
  fi
  unanswered "$top"
}

# Comments and review bodies by others after the PR author's last comment or
# review. Prints the author and link, never the comment text.
unanswered() {
  local top="$1" json rows
  command -v jq >/dev/null 2>&1 || { say unknown "jq is not installed; unanswered comments not checked"; return 0; }
  json="$(cd "$top" && gh pr list --author @me --state open --limit 50 \
    --json number,author,comments,reviews 2>/dev/null)" || { say unknown "gh pr list failed; unanswered comments not checked"; return 0; }
  [ -n "$json" ] || return 0
  rows="$(printf '%s' "$json" | jq -r '.[] | .number as $n | .author.login as $me
    | ([.comments[]? | {who: .author.login, at: .createdAt, what: "comment", url: (.url // ""), body: (.body // "")}]
       + [.reviews[]? | select((.body // "") != "") | {who: .author.login, at: .submittedAt, what: "review", url: "", body: .body}]) as $all
    | ([$all[] | select(.who == $me) | .at] | max // "") as $last
    | $all[] | select(.who != $me and .at > $last)
    | [($n | tostring), .what, .who, .url, (.body | gsub("[\t\n\r]"; " "))] | join("\u001f")' 2>/dev/null)" \
    || { say unknown "could not read pull request comments"; return 0; }
  local ignore_authors="${OPEN_WORK_IGNORE_AUTHORS:-^(github-actions|dependabot)(\[bot\])?$}"
  local ignore_bodies="${OPEN_WORK_IGNORE_BODIES:-}"
  local number what who url body
  # Not a tab: read joins two tabs, so an empty link would take the body.
  while IFS=$'\037' read -r number what who url body; do
    [ -n "$number" ] || continue
    printf '%s' "$who" | grep -Eq -- "$ignore_authors" && continue
    [ -n "$ignore_bodies" ] && printf '%s' "$body" | grep -Eq -- "$ignore_bodies" && continue
    say reply "#$number $what by $who${url:+ $url}"
  done <<<"$rows"
}

[ "$#" -gt 0 ] || set -- .
rc=0
tops=()
checked=()
for repo in "$@"; do
  if top="$(git -C "$repo" rev-parse --show-toplevel 2>/dev/null)"; then
    if [ "${#tops[@]}" -eq 0 ] || ! requested "$top"; then tops+=("$top"); fi
  else
    echo "open-work: not a git checkout: $repo" >&2
    rc=2
  fi
done
[ "${#tops[@]}" -gt 0 ] || exit 2

# The helper reports in input order, including failed and timed-out fetches.
statuses=()
if [ "$NO_FETCH" != 1 ]; then
  while IFS= read -r line; do
    statuses+=("${line%% *}")
  done < <(bash "$fetch_helper" -- "${tops[@]}")
fi
for i in "${!tops[@]}"; do
  check_repo "${tops[i]}" "${statuses[i]:-fail}" || rc=2
done
[ "$rc" = 2 ] && exit 2
[ "$open" = 1 ] && exit 1
echo "  none"
exit 0
