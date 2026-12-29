#!/usr/bin/env bash
# One watch pass: list what needs work in each repo, and mark what was not handled yet.
# Usage: watch-pass.sh [--include-p3] [--limit K] [--state-dir DIR] [--wait SEC [--interval N]] [REPO_DIR...]
#        watch-pass.sh [--state-dir DIR] --done "<kind> <key>" [--done ...]
#   With no REPO_DIR, it reads one path per line from ~/.config/watch-issues/repos,
#   else it watches the current git repo.
# It prints up to K (default 5) items not handled yet. Explicit priorities appear
# first across all repos, from P0 to P3. Issues labelled "work-blocker" (filed from the work
# Mac, and they stop /work there) come before every ranked item. Next come issues labelled
# "from-work-machine" that the repo's owner filed, above P0. Unranked work keeps the PR, owner issue,
# task, and outside issue order, with a slot for an outside issue when room remains.
# Each line is
#   new<TAB><kind> <key><TAB><text>
# where "<kind> <key>" is the exact --done argument. Then "watch: N new (showing S), M handled".
# A PR key carries its state and head commit, so a PR that breaks again shows up as new.
# The pass leaves working files alone. --done only appends to the seen list.
# --wait SEC runs the pass every N seconds (--interval, default 300) until one shows a new
# item, then prints that pass; after SEC with nothing new it prints only the last line. Keep
# SEC under a tool's time limit (540 for a 10-minute limit); a Monitor can run it in a loop.
# Issues assigned to someone else, or with a label that starts with "blocked", are left out.
# Agent-filed issues (body holds "Written by an agent") wait for a "triaged" label from the
# owner's weekly triage; a "hold" line counts them. A "work-blocker" issue is never held:
# the owner's request for that label is the triage. A "from-work-machine" issue by the repo's
# owner is never held, and it is left out when anyone is assigned to it.
set -uo pipefail

include_p3=0
limit=5
wait_sec=0
interval=300
pass_args=()
state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/watch-issues"
repos=()
done_items=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --include-p3) include_p3=1; pass_args+=("$1"); shift ;;
    --limit) limit="${2:?--limit needs a number}"; pass_args+=("$1" "$2"); shift 2 ;;
    --state-dir) state_dir="${2:?--state-dir needs a folder}"; pass_args+=("$1" "$2"); shift 2 ;;
    --done) done_items+=("${2:?--done needs \"<kind> <key>\"}"); shift 2 ;;
    --wait) wait_sec="${2:?--wait needs seconds}"; shift 2 ;;
    --interval) interval="${2:?--interval needs seconds}"; shift 2 ;;
    -h|--help) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) repos+=("$1"); shift ;;
  esac
done

case "$wait_sec$interval" in *[!0-9]*) echo "watch: --wait and --interval take whole seconds" >&2; exit 1 ;; esac
if [ "$wait_sec" -gt 0 ] && [ "${#done_items[@]}" -eq 0 ]; then
  [ "$interval" -ge 1 ] || interval=1
  start="$(date +%s)"
  while :; do
    t0="$(date +%s)"
    out="$(bash "$0" ${pass_args[@]+"${pass_args[@]}"} ${repos[@]+"${repos[@]}"})" || { printf '%s\n' "$out"; exit 1; }
    if printf '%s\n' "$out" | grep -q '^new'; then printf '%s\n' "$out"; exit 0; fi
    # Stop before a sleep plus one more pass (as long as this one) would pass SEC.
    now="$(date +%s)"
    if [ $(( now - start + interval + now - t0 )) -gt "$wait_sec" ]; then
      printf '%s\n' "$out" | tail -n 1
      exit 0
    fi
    sleep "$interval"
  done
fi

export GIT_TERMINAL_PROMPT=0
mkdir -p "$state_dir"
seen="$state_dir/seen"
touch "$seen" 2>/dev/null || { echo "watch: cannot write $seen" >&2; exit 1; }

if [ "${#done_items[@]}" -gt 0 ]; then
  for item in "${done_items[@]}"; do
    tab="$(printf '\t')"
    case "$item" in
      *"$tab"*|*" ") ok=0 ;;
      "task "?*) ok=1 ;;
      *) ok=0
         printf '%s\n' "$item" | grep -qE '^issue [^ /]+/[^ /]+#[0-9]+$' && ok=1
         printf '%s\n' "$item" | grep -qE '^pr [^ /]+/[^ /]+#[0-9]+ (red|conflicting) [0-9a-f]{7}$' && ok=1 ;;
    esac
    if [ "$ok" -ne 1 ]; then
      echo "watch: not an item key: $item (use the second column of a pass line)" >&2; exit 1
    fi
    grep -qxF "$item" "$seen" || printf '%s\n' "$item" 2>/dev/null >>"$seen" || { echo "watch: cannot write $seen" >&2; exit 1; }
  done
  echo "watch: recorded ${#done_items[@]} handled item(s)"
  exit 0
fi

if [ "${#repos[@]}" -eq 0 ]; then
  config="${WATCH_ISSUES_REPOS_FILE:-$HOME/.config/watch-issues/repos}"
  if [ -f "$config" ]; then
    while IFS= read -r line; do
      line="$(printf '%s' "$line" | sed -E 's/(^|[[:space:]])#.*$//; s/^[[:space:]]+//; s/[[:space:]]+$//')"
      [ -n "$line" ] && repos+=("${line/#\~/$HOME}")
    done <"$config"
  fi
  if [ "${#repos[@]}" -eq 0 ]; then
    repos+=("$(git rev-parse --show-toplevel 2>/dev/null || pwd)")
  fi
fi

new_count=0 open_count=0
incomplete=0
buckets=$'blocker\nwork\nP0\nP1\nP2\nP3\npr\nowner\ntask\noutside'
work="$(mktemp -d "${TMPDIR:-/tmp}/watch-pass.XXXXXX")"
trap 'rm -rf "$work"' EXIT
for b in $buckets; do : >"$work/$b"; done
emit() { # emit <bucket> <kind> <key> <text> <priority>
  local bucket="$1"
  case "${5:-}" in blocker|work|P0|P1|P2|P3) bucket="$5" ;; esac
  if grep -qxF "$2 $3" "$seen"; then
    open_count=$((open_count + 1))
  else
    printf 'new\t%s %s\t%s\n' "$2" "$3" "$4" >>"$work/$bucket"; new_count=$((new_count + 1))
  fi
}

# Ready task blocks as "<priority>\t<key>\t<title>". Skips P3 (unless asked), tasks
# claimed by an agent ("(@name)" title), tasks with a Blocked line, and tasks whose
# "Blocked by" IDs are still open in the file. A task without an ID is keyed by its title.
ready_tasks() {
  awk -v include_p3="$include_p3" '
    function flush() {
      if (title != "" && !blocked && !claimed && (include_p3 || prio != "P3")) {
        n++; keys[n] = (id != "" ? id : "title:" title); titles[n] = title; deps[n] = by
        priorities[n] = (prio ~ /^P[0-3]$/ ? prio : "unranked")
      }
      title = ""; id = ""; blocked = 0; claimed = 0; by = ""
    }
    /^## / { flush(); prio = $2; next }
    /^- \[ \] / { flush(); title = substr($0, 7); claimed = (title ~ /\(@[^)]*\)[[:space:]]*$/); next }
    /^  - \*\*ID\*\*:/ { id = $3; ids[id] = 1; next }
    /^  - \*\*Blocked\*\*:/ { blocked = 1; next }
    /^  - \*\*Blocked by\*\*:/ { by = $0; sub(/^  - \*\*Blocked by\*\*: */, "", by); next }
    END {
      flush()
      for (i = 1; i <= n; i++) {
        waiting = 0; m = split(deps[i], d, /[ ,]+/)
        for (j = 1; j <= m; j++) if (d[j] != "" && (d[j] in ids)) waiting = 1
        if (!waiting) printf "%s\t%s\t%s\n", priorities[i], keys[i], titles[i]
      }
    }'
}

me="$(gh api user --jq .login 2>/dev/null || true)"
# gh --jq takes no --arg; a GitHub login is letters, digits, and dashes only.
me_jq=""; printf '%s\n' "$me" | grep -qE '^[A-Za-z0-9-]+$' && me_jq="$me"
priority_query='def priority: ([.labels[]?.name | ascii_upcase | sub("^PRIORITY[:/][[:space:]]*"; "") | select(test("^P[0-3]$"))] | min) // "unranked";'
issue_query='def task: any(.labels[]?; .name | ascii_downcase == "tasks.md");'
scan_limit=1000

# The first line is the list size before the jq filter drops ineligible work.
scan_is_complete() {
  local count="${1%%$'\n'*}"
  case "$count" in ""|*[!0-9]*) return 1 ;; esac
  [ "$count" -lt "$scan_limit" ]
}

# Read declarations only from regular blobs on the fetched default branch.
task_source() {
  local entries mode kind object path key value source="" rank best=6
  entries="$(git -C "$repo" ls-tree --full-tree "refs/remotes/origin/$def" -- \
    Agentfile.yaml Agentfile.yml Agentfile .agents/tasks.config.yaml .tasksmd.json)" || return 1
  while read -r mode kind object path; do
    [ -n "$path" ] || continue
    [ "$kind" = blob ] && [ "$mode" != 120000 ] || return 1
    key=task_backend
    case "$path" in
      Agentfile.yaml) rank=1 ;;
      Agentfile.yml) rank=2 ;;
      Agentfile) rank=3 ;;
      .agents/tasks.config.yaml) rank=4 ;;
      .tasksmd.json) rank=5; key=backend ;;
      *) return 1 ;;
    esac
    value="$(git -C "$repo" cat-file blob "$object" | yq -o=json '.' - |
      jq -ers --arg key "$key" '
        select(length == 1) | .[0] |
        if . == null or (has($key) | not) then ""
        elif .[$key] == "tasks-md" or .[$key] == "jira" then .[$key]
        elif .[$key] == "github-issues" then
          if has("repo") then .repo | select(test("^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+\\z")) | "github-issues:" + .
          else "github-issues" end
        else empty end')" || return 1
    [ -n "$value" ] || continue
    [ -z "$source" ] || [ "${source%%:*}" = "${value%%:*}" ] || return 1
    if [ "$rank" -lt "$best" ]; then source="$value"; best="$rank"; fi
  done <<<"$entries"
  printf '%s\n' "${source:-tasks-md}"
}

# Set the issue queue for this repository or emit its file tasks.
scan_tasks() {
  local def source task_entry mode kind object tasks task_scope priority key title
  def="$(git -C "$repo" ls-remote --symref origin HEAD 2>/dev/null |
    sed -nE 's#^ref: refs/heads/([^[:space:]]+)[[:space:]]+HEAD$#\1#p')" || def=""
  if [ -z "$def" ]; then
    echo "skip  $name: could not read the remote default branch (tasks not checked)"
    incomplete=1
  elif ! git -C "$repo" fetch --quiet origin "refs/heads/$def:refs/remotes/origin/$def" 2>/dev/null; then
    echo "skip  $name: git fetch failed (tasks not checked)"
    incomplete=1
  elif ! source="$(task_source 2>/dev/null)"; then
    echo "skip  $name: check task declarations, yq v4 and jq"
    incomplete=1
    return 1
  elif [ "$source" != tasks-md ]; then
    case "$source" in
      github-issues:*) queue="${source#*:}" ;;
      github-issues) queue="$slug"; [ -n "$queue" ] || incomplete=1 ;;
      jira) echo "skip  $name: check Jira tasks separately" ;;
    esac
  elif ! task_entry="$(git -C "$repo" ls-tree --full-tree "refs/remotes/origin/$def" -- TASKS.md 2>/dev/null)"; then
    echo "skip  $name: could not check the fetched task file"
    incomplete=1
  elif [ -n "$task_entry" ]; then
    read -r mode kind object _ <<<"$task_entry"
    if [ "$kind" != blob ] || [ "$mode" = 120000 ] ||
      ! tasks="$(git -C "$repo" cat-file blob "$object" 2>/dev/null)"; then
      echo "skip  $name: could not read the fetched task file"
      incomplete=1
    else
      task_scope="$slug"
      if [ -z "$task_scope" ]; then
        # Linked worktrees share the Git directory. Keep its path out of pass output.
        task_scope="$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir | git hash-object --stdin)" ||
          { echo "skip  $name: cannot identify the task repository"; incomplete=1; return 1; }
      fi
      while IFS="$(printf '\t')" read -r priority key title; do
        [ -n "$key" ] && emit task task "$task_scope/$key" "$title" "$priority"
      done < <(printf '%s\n' "$tasks" | ready_tasks)
    fi
  fi
  return 0
}

scan_issues() {
  local slug="$1" filter="$2" owner issues held priority num who title whose
  shift 2
  # Only the repo owner's own from-work-machine issues rank there: the text becomes a prompt.
  owner="${slug%%/*}"
  grep -qE '^[A-Za-z0-9-]+$' <<<"$owner" || owner=""
  # Left out: issues assigned to someone else, and issues with a "blocked..." label.
  # An agent-filed issue without a "triaged" label prints as priority "hold" (issue 1626),
  # unless it has a "work-blocker" label, which prints as priority "blocker" (issue 2469).
  if issues="$(gh issue list -R "$slug" "$@" --state open --limit "$scan_limit" --json number,title,author,assignees,labels,body \
      --jq "$priority_query$issue_query"'length, (.[] | '"$filter"'
        | select('"$include_p3"' == 1 or (task | not) or priority != "P3")
        | select(((.assignees // []) | length) == 0 or ((.assignees // []) | any(.login == "'"$me_jq"'")))
        | select(((.labels // []) | any(.name | ascii_downcase | startswith("blocked"))) | not)
        | (((.labels // []) | any(.name | ascii_downcase == "from-work-machine"))
            and ((.author.login // "") | ascii_downcase) == ("'"$owner"'" | ascii_downcase)) as $work
        | (((.labels // []) | any(.name | ascii_downcase == "work-blocker"))) as $blocker
        | select($blocker or ($work | not) or ((.assignees // []) | length) == 0)
        | [(if $blocker then "blocker"
            elif $work then "work"
            elif ((.body // "") | test("Written by an agent"))
               and (((.labels // []) | any(.name | ascii_downcase == "triaged")) | not)
            then "hold" else priority end), .number, (.author.login // "unknown"), .title] | @tsv)' 2>/dev/null)" &&
      scan_is_complete "$issues"; then
    held=0
    while IFS="$(printf '\t')" read -r priority num who title; do
      [ -n "$num" ] || continue
      if [ "$priority" = hold ]; then held=$((held + 1)); continue; fi
      whose=outside; [ -n "$me" ] && [ "$who" = "$me" ] && whose=owner
      emit "$whose" issue "$slug#$num" "by $who ($whose): $title" "$priority"
    done <<<"${issues#*$'\n'}"
    [ "$held" -eq 0 ] || echo "hold  $name: $held agent-filed issue(s) wait for the weekly triaged label"
  else
    echo "skip  $name: GitHub issues unavailable or reached the $scan_limit-item scan limit"
    incomplete=1
  fi
}

for repo in "${repos[@]}"; do
  if ! git -C "$repo" rev-parse --git-dir >/dev/null 2>&1; then
    echo "skip  $repo: not a git checkout"; continue
  fi
  queue=""
  name="$(basename "$repo")"
  slug="$(git -C "$repo" config --get remote.origin.url 2>/dev/null |
    sed -nE 's#/*$##; s#\.git$##; s#.*github\.com[:/]+([^/]+/[^/]+)$#\1#p')"
  scan_tasks || continue
  [ -n "$slug$queue" ] || { echo "skip  $name: origin is not a GitHub repo (issues and PRs not checked)"; continue; }
  if [ -z "$me_jq" ]; then
    echo "skip  $name: could not read the signed-in GitHub login (assignees not checked)"
    incomplete=1
    continue
  fi
  if [ -n "$queue" ] && [ "$queue" != "$slug" ]; then
    scan_issues "$queue" "select(task)" --label tasks.md
    [ -n "$slug" ] && scan_issues "$slug" "select(task | not)"
  else
    scan_issues "$slug" "."
  fi
  [ -n "$slug" ] || continue

  # Your open PRs that need a fix. Drafts, PRs whose branch a worktree here has checked out,
  # and PRs updated in the last 30 minutes (another session may be on them) are left alone.
  busy="$(git -C "$repo" worktree list --porcelain 2>/dev/null | sed -n 's#^branch refs/heads/##p')"
  if prs="$(gh pr list -R "$slug" --author @me --state open --limit "$scan_limit" \
      --json number,title,headRefName,headRefOid,isDraft,mergeable,statusCheckRollup,updatedAt,labels \
      --jq "$priority_query"'length, (.[] | select(.isDraft | not)
          | select((now - (.updatedAt | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601)) > 1800)
          | [priority, .number, .headRefName, .headRefOid[0:7], .title,
          (if .mergeable == "CONFLICTING" then "conflicting"
           elif ([.statusCheckRollup[]? | (.conclusion // .state)]
                 | any(. == "FAILURE" or . == "ERROR" or . == "TIMED_OUT"
                       or . == "STARTUP_FAILURE" or . == "ACTION_REQUIRED")) then "red"
           else "" end)] | @tsv)' 2>/dev/null)" &&
      scan_is_complete "$prs"; then
    while IFS="$(printf '\t')" read -r priority num head sha title why; do
      [ -n "$num" ] && [ -n "$why" ] || continue
      printf '%s\n' "$busy" | grep -qxF "$head" && continue
      emit pr pr "$slug#$num $why $sha" "$title" "$priority"
    done <<<"${prs#*$'\n'}"
  else
    echo "skip  $name: GitHub PRs unavailable or reached the $scan_limit-item scan limit"
    incomplete=1
  fi
done

if [ "$incomplete" -ne 0 ]; then
  echo "watch: priority read incomplete (no work selected)"
  exit 1
fi

shown=0
show() { # show <bucket> <max total>
  while IFS= read -r line; do
    [ "$shown" -lt "$2" ] || break
    printf '%s\n' "$line"; shown=$((shown + 1))
  done <"$work/$1"
}
for b in blocker work P0 P1 P2 P3; do show "$b" "$limit"; done
# Keep a slot for an outside issue when two or more unranked slots remain.
reserve=0
[ -s "$work/outside" ] && [ $((limit - shown)) -ge 2 ] && reserve=1
for b in pr owner task; do show "$b" $((limit - reserve)); done
show outside "$limit"
echo "watch: $new_count new (showing $shown), $open_count handled"
exit 0
