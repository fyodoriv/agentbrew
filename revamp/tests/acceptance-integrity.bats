#!/usr/bin/env bats
# Negative and positive controls for the acceptance suite.
# Each test runs the REAL story function (story_SNN from helpers.bash), the
# real replace-list rows, run.sh and dashboard_stories.py against fixtures:
# stub commands first on PATH and small git repos under $BATS_TEST_TMPDIR.
# Exit status of a story: 0 green, 1 red, 2 incomplete.
# Run: heavy-run bats --jobs 4 --no-parallelize-across-files revamp/tests/acceptance-integrity.bats
# Tests run in parallel, so each test keeps all of its state under $T. Never
# write to a path that another test can also write to.

REAL_DIR="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"

setup() {
  T="$BATS_TEST_TMPDIR"
  unset BASH_ENV ENV
  local jq_bin rg_bin cz_bin py_bin node_bin restic_bin
  jq_bin="$(PATH=/opt/homebrew/bin:/usr/local/bin:$PATH command -v jq)"
  rg_bin="$(command -v rg)"; cz_bin="$(command -v chezmoi || true)"; py_bin="$(command -v python3)"; node_bin="$(node -p process.execPath)"
  restic_bin="$(type -P restic || true)"
  mkdir -p "$T/bin" "$T/sys" "$T/home/Library/LaunchAgents" "$T/home/.config" "$T/apps/tooling" "$T/launchd/loaded"
  ln -s "$jq_bin" "$T/sys/jq"; ln -s "$rg_bin" "$T/sys/rg"; ln -s "$py_bin" "$T/sys/python3"; ln -s "$node_bin" "$T/sys/node"
  [ -z "$cz_bin" ] || ln -s "$cz_bin" "$T/sys/chezmoi"
  [ -z "$restic_bin" ] || ln -s "$restic_bin" "$T/sys/restic"
  export PATH="$T/bin:$T/sys:/usr/bin:/bin:/usr/sbin:/sbin"
  export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
  : >"$GIT_CONFIG_GLOBAL"
  export GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture@example.com
  export GIT_COMMITTER_NAME=fixture GIT_COMMITTER_EMAIL=fixture@example.com
  export REVAMP_APPS="$T/apps" REVAMP_HOME="$T/home" REVAMP_REF=HEAD
  export REVAMP_CAREERBREW="$T/apps/careerbrew" REVAMP_SETTINGS="$T/home/.config/revamp/settings.env"
  export REVAMP_APP_GH_OWNER=fixture REVAMP_GH_REPOS="fixture/one" REVAMP_TASKS_APPS="app1"
  export REVAMP_MANIFEST="$T/manifest.tsv" REVAMP_DECISIONS="$T/decisions.tsv"
  export REVAMP_LAUNCHD_SNAPSHOT="$T/launchd-before-M7.tsv" REVAMP_DEFAULTS_JSON="$T/defaults.json"
  export REVAMP_LABEL_MAP="$T/label-map.tsv" REVAMP_BREW_PROFILES="$T/brew-profiles.tsv"
  export REVAMP_JOB_FEATURES="$T/job-features.txt" REVAMP_TODAY=2026-11-04
  export REVAMP_GOAL_LOG="$T/goal-retros.jsonl" REVAMP_PLAN_REPOS="fixture/one"
  export REVAMP_MEMORY_SERVICE_SRC="$T/mms" REVAMP_GH_PIN="$T/gh-pin.txt"
  export REVAMP_DAILY_REPORT_START=2026-12-06 REVAMP_DAILY_REPORT_TZ=UTC
  export REVAMP_DAILY_REPORT_URL=https://claude.ai/artifact/AbCdEf123
  export REVAMP_DAILY_REPORT_READER="$T/bin/read-report"
  stub read-report <<'SH'
[ "$1" = "https://claude.ai/artifact/AbCdEf123" ] && cat "$FIX/page.json"
SH
  export REVAMP_DAILY_REPORT="$T/daily.json" REVAMP_AGENT_MATRIX="$T/agents.tsv"
  export REVAMP_BACKUP_DIR="$T/home/.local/state/revamp/backups"
  export REVAMP_RESTORE_RECEIPT="$T/restore.tsv" REVAMP_TASK_MIGRATION="$T/task-migration.tsv"
  export REVAMP_ROLLOUT="$T/rollout.tsv" REVAMP_LAUNCHD_RESTORE_RECEIPT="$T/launchd-restore.tsv"
  export REVAMP_LOCAL_TASK_MIGRATION="$T/local.tsv"
  export REVAMP_WORKERS="$T/workers.tsv" REVAMP_PERF_DIR="$T/perf" REVAMP_UPKEEP_HISTORY="$T/upkeep-history.tsv"
  printf 'change\tdate\nfirst_rule_change\t2026-10-05\njudge_gate_active\t2026-10-01T12:00:00Z\n' >"$REVAMP_ROLLOUT"
  export FIX="$T"
  mkdir -p "$T/launchd/args" "$T/launchd/denied"
  cp "$REAL_DIR/replacements.tsv" "$REVAMP_MANIFEST"
  cp "$REAL_DIR/decisions.tsv" "$REVAMP_DECISIONS"
  # shellcheck source=helpers.bash
  source "$REAL_DIR/tests/helpers.bash"
  STORY_NOW=1796650000 # 2026-12-07 13:26:40 UTC, for the S20-S23 receipt ages
  for r in tooling/agentbrew tooling/dotfiles tooling/tasks.md careerbrew; do mkrepo "$T/apps/$r"; done
  stub_launchctl
}

# ------------------------------------------------------------------ fixtures

stub() { # name; body on stdin
  { echo '#!/bin/bash'; cat; } >"$T/bin/$1"; chmod +x "$T/bin/$1"
}

mkrepo() { # path [file...]: a repo with one commit and a bare origin
  mkdir -p "$1"; git -C "$1" init -q -b main
  echo seed >"$1/README.md"; git -C "$1" add -A; git -C "$1" commit -qm seed
  git init -q --bare "$1.origin.git"; git -C "$1" remote add origin "$1.origin.git"
  git -C "$1" push -q origin main
}

commit_files() { # repo file...: create and commit files
  local r="$1" f; shift
  for f in "$@"; do mkdir -p "$(dirname "$r/$f")"; echo "$f $RANDOM" >"$r/$f"; done
  git -C "$r" add -A; git -C "$r" commit -qm "add $*"
}

tag_all() {
  local r
  for r in tooling/agentbrew tooling/dotfiles tooling/tasks.md careerbrew; do
    git -C "$T/apps/$r" tag pre-revamp-2026-12; git -C "$T/apps/$r" push -q origin pre-revamp-2026-12
  done
}

set_upstream() { # id=value ...: replace the upstream_pr cell of fixture manifest rows
  local pair
  for pair in "$@"; do
    awk -F'\t' -v OFS='\t' -v id="${pair%%=*}" -v v="${pair#*=}" '$1 == id { $6 = v } { print }' \
      "$REVAMP_MANIFEST" >"$T/m.tmp" && mv "$T/m.tmp" "$REVAMP_MANIFEST"
  done
}

# Shared head of every gh stub that serves merged PRs from $FIX/gh-prs.json.
# Like GitHub, a PR list that asks for commits fails on the 500,000-node limit
# (#1779).
read -r -d '' GH_PRS_STUB <<'EOF' || true
case " $* " in " pr list "*" --json "*commits*)
  echo "GraphQL: By the time this query traverses to the authors connection, it is requesting up to 1,000,000 possible nodes which exceeds the maximum limit of 500,000." >&2
  exit 1 ;;
esac
fixture_pr_count() {
  jq -c '{incomplete_results:false, total_count:length}' "$FIX/gh-prs.json"
}
EOF
stub_gh_prs() { stub gh < <(printf '%s\n' "$GH_PRS_STUB"; cat); } # body on stdin, after the shared head

stub_gh() { # pr list, issue list and pr view read fixture files; GH_FAIL=1 fails
  # pr-states lines: <url> <STATE> <title words...>
  # pr-created lines: <url> <createdAt> (default 2026-12-01T00:00:00Z; none = no createdAt)
  stub_gh_prs <<'EOF'
[ -z "$GH_FAIL" ] || { echo "error connecting to api.github.com" >&2; exit 1; }
case "$1 $2" in
  "pr list") day="$(printf '%s\n' "$@" | sed -n 's/^merged:\([0-9-]*\)$/\1/p')"
    # an exact-day search gets only the PRs merged on that day
    if [ -z "$day" ]; then cat "$FIX/gh-prs.json"; else
      printf '%s\n' "$day" >>"$FIX/gh-days"
      [ "$day" != "${GH_FAIL_DAY:-none}" ] || { echo "${GH_DAY_ERROR:-HTTP 504: 504 Gateway Timeout}" >&2; exit 1; }
      [ "$day" != "${GH_TRUNCATED_DAY:-none}" ] || { printf '[\n'; exit 0; }
      jq -c --arg d "$day" 'map(select(.mergedAt | startswith($d)))' "$FIX/gh-prs.json" 2>/dev/null || cat "$FIX/gh-prs.json"
    fi ;;
  "api --method")
    [ "$3 $4 $5 $6" = 'GET --paginate --slurp search/issues' ] || exit 1
    query="$(printf '%s\n' "$@" | sed -n 's/^q=//p')"
    printf '%s\n' "$query" >>"$FIX/gh-counts"
    [ -z "$GH_FAIL_COUNT" ] || { echo "HTTP 403: API rate limit exceeded" >&2; exit 1; }
    if [ -n "$GH_COUNT_BODY" ]; then echo "$GH_COUNT_BODY"; exit; fi
    jq -c --arg day "${query##*merged:}" '
      map(select(.mergedAt | startswith($day)) | {number}) as $items
      | [{incomplete_results: false, total_count: ($items | length), items: $items}]
    ' "$FIX/gh-prs.json" ;;
  "api graphql")
    case " $* " in
      *"fragment Details on PullRequest"*)
        ids="$(printf '%s\n' "$@" | sed -n 's/^p[0-9]*=//p' | jq -Rsc 'split("\n") | map(select(length > 0) | tonumber)')"
        printf '%s\n' "$ids" >>"$FIX/gh-batches"
        [ -z "$GH_FAIL_BATCH" ] || { echo "$GH_FAIL_BATCH" >&2; exit 1; }
        if [ -n "$GH_SPLIT_ERROR" ] && [ "$(jq length <<<"$ids")" -gt 5 ]; then
          echo "$GH_SPLIT_ERROR" >&2
          exit 1
        fi
        jq -c --argjson ids "$ids" --arg mode "$GH_BATCH_MODE" '
          map(select(.number as $n | $ids | index($n)))
          | map({key: "p" + (.number | tostring), value: (.files = {nodes: .files})})
          | from_entries
          | if $mode == "short" then del(.p2)
            elif $mode == "duplicate" then .p2 = .p3
            elif $mode == "wrong_number" then .p2.number = 99
            elif $mode == "outside" then .p2.mergedAt = "2026-12-08T00:00:00Z"
            elif $mode == "malformed" then .p2.files.nodes = null
            elif $mode == "duplicate_paths" then .p2.files.nodes += .p2.files.nodes | .p2.changedFiles = 2
            else . end
          | {data: {repository: .}}
          | if $mode == "errors" then .errors = [{message: "partial response"}] else . end
        ' "$FIX/gh-prs.json"
        exit ;;
    esac
    range="$(printf '%s\n' "$@" | sed -n 's/^filter=.*merged://p')"
    cursor="$(printf '%s\n' "$@" | sed -n 's/^endCursor=//p')"
    since="${range%%..*}"; since="${since#>=}"
    printf '%s\n' "$since" >>"$FIX/gh-search"
    printf '%s %s\n' "$range" "$cursor" >>"$FIX/gh-pages"
    [ "$GH_SEARCH_CASE" != api-failure ] || { echo "HTTP 502: Bad Gateway" >&2; exit 1; }
    jq -c --arg since "$since" --arg until "${range##*..}" --arg cursor "$cursor" \
      --argjson gap "${GH_SEARCH_PARTIAL:-0}" --arg mode "$GH_SEARCH_CASE" '
      map(select(.mergedAt >= $since and .mergedAt <= $until) | {number, headRefOid, mergedAt}) as $rows
      | ($rows | length) as $n
      | (if $cursor == "" then 0 elif $cursor == "A" then 100 elif $cursor == "B" then 200 else $cursor | tonumber end) as $start
      | ($start + 100) as $end
      | {data: {search: {
          issueCount: ([$n, 1000] | min) + $gap,
          nodes: $rows[$start:$end],
          pageInfo: {hasNextPage: ($end < $n), endCursor: ($end | tostring)}
        }}}
      | if $mode == "cycle" then .data.search.pageInfo.endCursor = (if $cursor == "A" then "B" else "A" end)
        elif $mode == "newline" then .data.search.pageInfo.endCursor += "\n"
        elif $mode == "missing-cursor" then .data.search.pageInfo.endCursor = null
        elif $mode == "errors" then .errors = [{message: "partial response"}]
        elif $mode == "lost-split-row" and $n >= 1000 then .data.search.nodes[0].number = 9999
        elif $mode == "duplicate" and $start > 0 then .data.search.nodes[0] = $rows[0]
        elif $mode == "short" and $start > 0 then .data.search.nodes |= .[:-1]
        elif $mode == "count" and $start > 0 then .data.search.issueCount -= 1
        elif $mode == "outside" then .data.search.nodes[0].mergedAt = "2000-01-01T00:00:00Z"
        else . end
    ' "$FIX/gh-prs.json" ;;
  "api --paginate") case "$3" in
      */pulls/*/files*) n="${3#*/pulls/}"; n="${n%%/*}"
        if [ -n "$GH_REST_DELAY" ]; then
          printf 'start %s\n' "$n" >>"$FIX/gh-files-events"
          trap 'printf "end %s\n" "$n" >>"$FIX/gh-files-events"' EXIT
          if [ "$n" = 1 ]; then sleep "${GH_FIRST_REST_DELAY:-$GH_REST_DELAY}"; else sleep "$GH_REST_DELAY"; fi
        fi
        # $FIX/rest-<number>.json is the REST answer; the caller's --jq runs on it
        [ -r "$FIX/rest-$n.json" ] || { echo "HTTP 502: Bad Gateway" >&2; exit 1; }
        jq -cr "$5" "$FIX/rest-$n.json" ;;
      *) cat "$FIX/gh-rest-files" 2>/dev/null || : ;;
    esac ;;
  "issue list") case " $* " in
      *" --label plan "*) cat "$FIX/gh-plan.json" 2>/dev/null || echo '[{"number":1}]' ;;
      *" --label tasks.md --state all "*) cat "$FIX/gh-task-issues.json" 2>/dev/null || echo '[{"number":12,"comments":[{"author":{"login":"fixture"},"body":"Requested: https://github.com/fixture/one/pull/7"}]}]' ;;
      *) cat "$FIX/gh-issues.json" ;;
    esac ;;
  "pr view")
    case " $* " in
      *"headRefOid,headRefName,isCrossRepository,"*|*"headRefOid,files,changedFiles")
        printf '%s\n' "$3" >>"$FIX/gh-views"
        if [ -n "$GH_FAST_HEAD" ]; then
          printf '{"number":%s,"headRefOid":"%s","author":{"is_bot":false},"closingIssuesReferences":[{"url":"https://github.com/fixture/one/issues/12"}],"statusCheckRollup":[{"conclusion":"SUCCESS"}],"comments":[{"author":{"login":"fixture"},"body":"PR-REVIEW v1\\nHead: %s\\nReviewer: model, fresh context\\nReview id: a\\nVerdict: approve"},{"author":{"login":"fixture"},"body":"PR-REVIEW v1\\nHead: %s\\nReviewer: model, fresh context\\nReview id: b\\nVerdict: approve"}]}\n' "$3" "$GH_FAST_HEAD" "$GH_FAST_HEAD" "$GH_FAST_HEAD"
          exit
        fi
        jq -ec --argjson number "$3" 'first(.[] | select(.number == $number))' "$FIX/gh-prs.json"
        exit ;;
    esac
    line="$(awk -v u="$3" '$1 == u' "$FIX/pr-states")"
    c="$(awk -v u="$3" '$1 == u { print $2 }' "$FIX/pr-created" 2>/dev/null)"
    # pr-files lines: <url> <changed path>; with no line the PR changes one source file
    files="$(awk -v u="$3" '$1 == u { print $2 }' "$FIX/pr-files" 2>/dev/null)"
    set -- $line
    jq -n --arg s "${2:-OPEN}" --arg t "${*:3}" --arg c "${c:-2026-12-01T00:00:00Z}" --arg f "${files:-src/fixture.rs}" \
      '{state: $s, title: $t, body: "", files: ($f | split("\n") | map({path: .}))} + (if $c == "none" then {} else {createdAt: $c} end)' ;;
  *) exit 1 ;;
esac
EOF
}

stub_launchctl() { # state in $T/launchd: loaded/<label>, args/<label> (one per line), denied/<label>, disabled,
  # print/<label> (fields `print` shows), kick/<label> (what `kickstart` runs)
  : >"$T/launchd/disabled"
  stub launchctl <<'EOF'
l="${2##*/}"
case "$1" in
  print) [ ! -e "$FIX/launchd/denied/$l" ] || { echo "Operation not permitted" >&2; exit 77; }
         [ -e "$FIX/launchd/loaded/$l" ] || { echo "Could not find service \"$l\"" >&2; exit 113; }
         echo "$l = {"
         if [ -r "$FIX/launchd/print/$l" ]; then cat "$FIX/launchd/print/$l"; else echo "	state = running"; fi
         if [ -r "$FIX/launchd/args/$l" ]; then
           echo "	arguments = {"; sed 's/^/		/' "$FIX/launchd/args/$l"; echo "	}"
         fi
         echo "}" ;;
  print-disabled) echo "disabled services = {"; cat "$FIX/launchd/disabled"; echo "}" ;;
  bootout) rm -f "$FIX/launchd/loaded/$l" ;;
  kickstart) [ -x "$FIX/launchd/kick/$l" ] || { echo "Could not kickstart \"$l\"" >&2; exit 1; }; "$FIX/launchd/kick/$l" ;;
  *) exit 1 ;;
esac
EOF
}

plist_job() { # path label watchpath arg...
  local p="$1" label="$2" wp="$3"; shift 3
  { printf '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n'
    printf '<key>Label</key><string>%s</string>\n<key>ProgramArguments</key><array>' "$label"
    printf '<string>%s</string>' "$@"
    printf '</array>\n'
    [ -z "$wp" ] || printf '<key>WatchPaths</key><array><string>%s</string></array>\n' "$wp"
    printf '%s\n' "${PLIST_EXTRA:-}"
    printf '</dict></plist>\n'; } >"$p"
}

HOURLY='<key>StartInterval</key><integer>3600</integer>'
sched_plist() { # arg...: git's scheduler plist with these arguments; PLIST_EXTRA sets the trigger (default hourly)
  PLIST_EXTRA="${PLIST_EXTRA-$HOURLY}" plist_job "$T/home/Library/LaunchAgents/org.git-scm.git.hourly.plist" org.git-scm.git.hourly "" "$@"
}

plist_with_watchpaths() { # path
  plist_job "$1" com.dotfiles.pmset-drift-watch /Library/Preferences/com.apple.PowerManagement.plist /bin/echo drift
}

load_job() { # label arg...: loaded, with these live arguments
  local l="$1"; shift
  touch "$T/launchd/loaded/$l"; printf '%s\n' "$@" >"$T/launchd/args/$l"
}

# Upkeep report with dated ISO weeks. First rule change 2026-10-05 (a Monday).
# 8 baseline weeks from 2026-08-10, then 4 current weeks from 2026-10-05;
# REVAMP_TODAY 2026-11-04 makes the last week 2 days old.
# Args: baseline gross per week, then 4 current "gross bot revamp" triples.
upkeep_fixture() {
  local b="$1"; shift
  local weeks="" i start label g bo rv
  for i in 0 1 2 3 4 5 6 7 8 9 10 11; do
    start="$(date -j -v+"$((i * 7))"d -f %F "${FIXTURE_START:-2026-08-10}" +%F)"
    label="$(date -j -f %F "$start" +%G-W%V)"
    if [ "$i" -lt 8 ]; then g="$b" bo=0 rv=0; else g="$1" bo="$2" rv="$3"; shift 3; fi
    weeks="$weeks{\"week\":\"$label\",\"start\":\"$start\",\"gross\":$g,\"bot\":$bo,\"revamp\":$rv,\"self_made\":$((g - bo - rv)),\"complete\":true},"
  done
  echo "{\"first_rule_change\":\"2026-10-05\",\"weeks\":[${weeks%,}]}" >"$T/upkeep.json"
  stub upkeep-report <<<'cat "$FIX/upkeep.json"'
}

upkeep_edit() { jq "$1" "$T/upkeep.json" >"$T/u2" && mv "$T/u2" "$T/upkeep.json"; }

# Moves the first rule change in both the report and the locked rollout.tsv.
move_cutoff() { upkeep_edit ".first_rule_change = \"$1\""; printf 'change\tdate\nfirst_rule_change\t%s\njudge_gate_active\t2026-10-01T12:00:00Z\n' "$1" >"$REVAMP_ROLLOUT"; }

# defaults stub over $T/defaults.db: "host domain key type value" (host any|current).
stub_defaults() {
  stub defaults <<'EOF'
db="$FIX/defaults.db"; h=any
[ "$1" = -currentHost ] && { h=current; shift; }
row() { awk -v h="$h" -v d="$1" -v k="$2" '$1 == h && $2 == d && $3 == k' "$db"; }
# defaults-read-denied and defaults-write-denied hold "domain key" lines the stub refuses.
denied() { grep -qxF "$2 $3" "$FIX/defaults-$1-denied" 2>/dev/null; }
gone() { echo "The domain/default pair of ($1, $2) does not exist" >&2; exit 1; }
case "$1" in
  read | read-type) ! denied read "$2" "$3" || { echo "Could not read domain $2: Operation not permitted" >&2; exit 1; }
    r="$(row "$2" "$3")"; [ -n "$r" ] || gone "$2" "$3"
    if [ "$1" = read ]; then cut -d' ' -f5- <<<"$r"; else echo "Type is $(cut -d' ' -f4 <<<"$r")"; fi ;;
  write) ! denied write "$2" "$3" || { echo "Could not write domain $2" >&2; exit 1; }
         case "$4" in -bool) t=boolean; [ "$5" = true ] && v=1 || v=0 ;; -int) t=integer v="$5" ;;
           -float) t=float v="$5" ;; "("*) t=array v="$4" ;; "{"*) t=dictionary v="$4" ;; *) t=string v="${5:-$4}" ;; esac
         awk -v h="$h" -v d="$2" -v k="$3" '!($1 == h && $2 == d && $3 == k)' "$db" >"$db.t"
         echo "$h $2 $3 $t $v" >>"$db.t"; mv "$db.t" "$db" ;;
  delete) awk -v h="$h" -v d="$2" -v k="$3" '!($1 == h && $2 == d && $3 == k)' "$db" >"$db.t"; mv "$db.t" "$db" ;;
  *) exit 1 ;;
esac
EOF
}

stub_defaults_keep_deletes() { # a defaults whose delete reports success and removes nothing
  mv "$T/bin/defaults" "$T/bin/defaults.real"
  stub defaults <<'EOF'
for a in "$@"; do [ "$a" != delete ] || exit 0; done
exec "$FIX/bin/defaults.real" "$@"
EOF
}

defaults_good() {
  echo '[{"domain":"com.apple.dock","key":"tilesize","type":"int","value":36},
         {"domain":"com.apple.dock","key":"autohide","type":"bool","value":true},
         {"domain":"com.apple.dock","key":"magnification-scale","type":"float","value":0.5},
         {"domain":"com.apple.finder","key":"NewWindowTargetPath","type":"string","value":"file://$HOME/","expand_vars":true},
         {"domain":"com.apple.screensaver","key":"idleTime","type":"int","value":0,"currenthost":true}]' >"$REVAMP_DEFAULTS_JSON"
  printf '%s\n' 'any com.apple.dock autohide boolean 1' 'any com.apple.dock tilesize integer 36' \
    'any com.apple.dock magnification-scale float 0.5' "any com.apple.finder NewWindowTargetPath string file://$T/home/" \
    'current com.apple.screensaver idleTime integer 0' >"$T/defaults.db"
  # The three folder tiles bin/setup-dock adds today.
  printf 'any com.apple.dock persistent-others array ( { "_CFURLString" = "file:///Applications/"; }, { "_CFURLString" = "file://%s/apps/"; }, { "_CFURLString" = "file://%s/Downloads/"; } )\n' "$T/home" "$T/home" >>"$T/defaults.db"
  stub_defaults
  # The re-apply entry point: applies every managed key again only when the macOS
  # major version changed, and leaves out the keys in the owner's skip list.
  # The upgrade probe skips the first key, tilesize, leaving every value type in scope.
  mkdir -p "$T/apps/tooling/dotfiles/bin"
  cat >"$T/apps/tooling/dotfiles/bin/dotfiles-defaults-reapply" <<'EOF'
#!/bin/bash
mode="$(cat "$FIX/reapply-mode" 2>/dev/null)"
if [ "$mode" = normalized-home ]; then HOME="$(python3 -c 'from pathlib import Path; print(Path.home())')"; fi
m="$(sw_vers -productVersion)"; m="${m%%.*}"; f="$HOME/.defaults-major"
[ "$(cat "$f" 2>/dev/null)" = "$m" ] && exit 0
jq -r --arg home "$HOME" '.[] | [.domain, .key, .type,
    (if .expand_vars then (.value | tostring | gsub("\\$HOME"; $home)) else (.value | tostring) end),
    (if .currenthost then "current" else "any" end)] | @tsv' "$REVAMP_DEFAULTS_JSON" |
while IFS=$'\t' read -r d k ty v h; do
  [ "$mode" = ignores-skip ] || ! grep -qxF "$d $k" "${DOTFILES_MACOS_DEFAULTS_SKIP:-/dev/null}" 2>/dev/null || continue
  [ "$mode" != one-key ] || [ "$k" = autohide ] || continue
  case "$mode:$ty" in
    wrong-bool:bool) v=false ;;
    wrong-int:int) v=1 ;;
    wrong-float:float) v=0.6 ;;
    wrong-string:string) v=file:///wrong/ ;;
  esac
  [ "$mode" != all-strings ] || ty=string
  if [ "$h" = current ] && [ "$mode" != no-host ]; then defaults -currentHost write "$d" "$k" "-$ty" "$v"
  else defaults write "$d" "$k" "-$ty" "$v"; fi
done
[ "$mode" = stale-record ] && [ -e "$f" ] || echo "$m" >"$f"
EOF
  chmod +x "$T/apps/tooling/dotfiles/bin/dotfiles-defaults-reapply"
}

stub_topgrade() { # mode: good | version-only
  echo "$1" >"$T/topgrade-mode"
  stub topgrade <<'EOF'
[ "$1" = --version ] && { echo "topgrade 18.0.0"; exit 0; }
args="$*"
# Like topgrade 18, refuse a flag it does not know (#2136: --skip-notify).
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run|-n|--yes|-y) shift ;;
    --only|--notify-end) shift 2 ;;
    *) echo "error: unexpected argument '$1' found" >&2; exit 2 ;;
  esac
done
[ "$(cat "$FIX/topgrade-mode")" = good ] || exit 0
case "$args" in
  *"--only mas"*) ex=" $(grep -oE '[0-9]{6,}' "$HOME/.config/topgrade.toml" | tr '\n' ' ') " out=""
    for id in $(mas outdated | awk '{ print $1 }'); do case "$ex" in *" $id "*) ;; *) out="$out $id" ;; esac; done
    echo "Dry running: $(command -v mas) upgrade$out" ;;
  *"--only brew_formula"*) echo "Dry running: /opt/homebrew/bin/brew upgrade --formula -y" ;;
esac
EOF
}

stub_brew_bundle() {
  stub brew <<'EOF'
case "$1" in
  --prefix) echo "$FIX/brew" ;;
  bundle) f="${4#--file=}"; [ -r "$f" ] || exit 1; sed -n 's/^brew "\(.*\)"$/\1/p' "$f" ;;
  *) exit 1 ;;
esac
EOF
}

doctor_fixture() { # mode: verify | comment
  local f="$T/apps/tooling/dotfiles/bin/dotfiles-doctor"
  mkdir -p "$(dirname "$f")"
  if [ "$1" = verify ]; then
    printf '#!/bin/bash\nif chezmoi verify >/dev/null 2>&1; then echo "{\\"status\\":\\"ok\\"}"; else echo "{\\"status\\":\\"fail\\"}"; exit 1; fi\n' >"$f"
  else
    printf '#!/bin/bash\n# managed files: chezmoi verify\necho "{\\"status\\":\\"ok\\"}"\n' >"$f"
  fi
  chmod +x "$f"
}

mas_script() { # mode: working | comment -> dotfiles-mas-upgrade
  local f="$T/apps/tooling/dotfiles/bin/dotfiles-mas-upgrade"
  mkdir -p "$(dirname "$f")"
  if [ "$1" = working ]; then
    printf '#!/bin/bash\nskip=" 497799835 ${DOTFILES_MAS_SKIP_IDS-310633997} "\nfor id in $("$MAS_BIN" outdated | awk %s); do\n  case "$skip" in *" $id "*) continue ;; esac\n  "$MAS_BIN" upgrade "$id"\ndone\n' "'{ print \$1 }'" >"$f"
  else
    printf '#!/bin/bash\n# skips 497799835 and 310633997\n' >"$f"
  fi
  chmod +x "$f"
}

mac_good() { # every Mac row of S13 done, with upstream PRs merged
  local d="$T/apps/tooling/dotfiles" la="$T/home/Library/LaunchAgents" r git_bin
  commit_files "$d" Brewfile.core dot_config/topgrade.toml.tmpl
  printf 'brew "git"\nbrew "jq"\n' >"$d/Brewfile.core"; git -C "$d" commit -qam brewfile
  printf 'profile\tpackage\ncore\tgit\ncore\tjq\n' >"$REVAMP_BREW_PROFILES"
  stub_brew_bundle
  doctor_fixture verify
  # X01: the four repos registered, git's own scheduler loaded and runnable.
  for r in tooling/agentbrew tooling/dotfiles tooling/tasks.md careerbrew; do
    git config --global --add maintenance.repo "$T/apps/$r"
  done
  git_bin="$(command -v git)"
  sched_plist "$git_bin" for-each-repo --config=maintenance.repo maintenance run --schedule=hourly
  load_job org.git-scm.git.hourly "$git_bin" for-each-repo --config=maintenance.repo maintenance run --schedule=hourly
  # X08: label map old -> new; the new jobs keep paths, arguments and disabled state.
  printf 'old_label\tnew_label\twatch_paths\tprogram_arguments\n' >"$REVAMP_LABEL_MAP"
  printf 'com.dotfiles.pmset-drift-watch\tdev.mise.pmset-drift-watch\t/Library/Preferences/com.apple.PowerManagement.plist\t/bin/bash ~/bin/drift-watch\n' >>"$REVAMP_LABEL_MAP"
  printf 'com.dotfiles.mcp-memory\tdev.mise.mcp-memory\t/tmp/x\t/bin/true\n' >>"$REVAMP_LABEL_MAP"
  printf 'com.dotfiles.pmset-drift-watch\tpresent\tloaded\tdefault\t["/bin/bash","%s/bin/drift-watch"]\t["/bin/bash","%s/bin/drift-watch"]\n' "$T/home" "$T/home" >"$REVAMP_LAUNCHD_SNAPSHOT"
  printf 'com.dotfiles.mcp-memory\tabsent\tunloaded\tdisabled\t-\t-\n' >>"$REVAMP_LAUNCHD_SNAPSHOT"
  plist_job "$la/dev.mise.pmset-drift-watch.plist" dev.mise.pmset-drift-watch \
    /Library/Preferences/com.apple.PowerManagement.plist /bin/bash "$T/home/bin/drift-watch"
  load_job dev.mise.pmset-drift-watch /bin/bash "$T/home/bin/drift-watch"
  # The disabled job keeps its definition on disk and is never started.
  plist_job "$la/dev.mise.mcp-memory.plist" dev.mise.mcp-memory /tmp/x /bin/true
  printf '\t"dev.mise.mcp-memory" => disabled\n' >"$T/launchd/disabled"
  stub mise <<<'echo "mise 2026.12.4"'
  stub_topgrade good
  defaults_good
  printf '[mas]\nexclude = [497799835, 310633997]\n' >"$T/home/.config/topgrade.toml"
  set_upstream X08=https://github.com/jdx/mise/pull/1 X14=https://github.com/topgrade-rs/topgrade/pull/2
  printf '%s\n' 'https://github.com/jdx/mise/pull/1 MERGED feat: launchd watch_paths for tasks' \
    'https://github.com/topgrade-rs/topgrade/pull/2 MERGED feat(mas): exclude apps by id' >"$T/pr-states"
  stub_gh
}

ollama_good() {
  stub curl <<<'echo "{\"version\":\"0.40.19\"}"'
  echo 1067 >"$T/listeners"
  stub lsof <<<'cat "$FIX/listeners"'
  stub ps <<'EOF'
pid="${*: -1}"
case "$*" in
  *ppid=*) [ "$pid" = 2000 ] && echo " 1" || echo " 910" ;;
  *) case "$pid" in
       910) echo "/Applications/Ollama.app/Contents/MacOS/Ollama" ;;
       2000 | 1) echo "/usr/local/bin/ollama" ;;
       *) echo "/Applications/Ollama.app/Contents/Resources/ollama" ;;
     esac ;;
esac
EOF
}

# A tasks-md whose check-issue rejects a missing or blank field (mode smart),
# or accepts anything (mode lax). lint always passes.
stub_tasks_md() {
  echo "${1:-smart}" >"$T/tasks-md-mode"
  mkdir -p "$T/apps/tooling/tasks.md/.github/ISSUE_TEMPLATE"
  printf 'name: Task\nbody: []\n' >"$T/apps/tooling/tasks.md/.github/ISSUE_TEMPLATE/task.yml"
  stub tasks-md <<'EOF'
[ "$1" = check-issue ] || exit 0
[ "$(cat "$FIX/tasks-md-mode")" = smart ] || exit 0
for f in Hypothesis Measurement Success Pivot Anchor; do
  awk -v f="$f" '$0 == "### " f { getline; getline; if ($0 != "" && $0 != "_No response_") ok = 1 } END { exit !ok }' "$2" || exit 1
done
EOF
}

# agentbrew: sync (the X07 writer) and memory doctor.
stub_agentbrew() { # sync mode: good | fail | empty | clobber | rule-only
  echo "${1:-good}" >"$T/agentbrew-mode"
  stub agentbrew <<'EOF'
case "$1" in
  sync) m="$(cat "$FIX/agentbrew-mode")"
    c="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
    case "$m" in fail) exit 1 ;; empty) exit 0 ;; clobber) : >"$c/CLAUDE.md" ;; esac
    cat "$HOME/.config/agentbrew/shared-rules.md" >>"$c/CLAUDE.md"
    [ "$m" = rule-only ] && exit 0
    mkdir -p "$c/commands"; cp "$HOME/.config/agentbrew/commands/revamp-fixture.md" "$c/commands/" ;;
  memory) [ -z "$MEMDOC_FAIL" ] ;;
  *) exit 1 ;;
esac
EOF
}

mms_fixture() { # mode: good | broken-import
  local f="$REVAMP_MEMORY_SERVICE_SRC/scripts/installation/install_macos_service.py"
  mkdir -p "$(dirname "$f")"
  if [ "$1" = good ]; then
    printf 'import sys\nprint("usage: install_macos_service.py [--help]")\n' >"$f"
  else
    printf 'from scripts.installation.service_utils_gone import x\n' >"$f"
  fi
}

# gitleaks: working (flags a ghp_ token only), always-fail, never-fail.
stub_gitleaks() {
  echo "$1" >"$T/gitleaks-mode"
  mkdir -p "$T/apps/tooling/dotfiles/lib"
  printf 'title = "fixture"\n' >"$T/apps/tooling/dotfiles/.gitleaks.toml"
  echo '#!/bin/bash' >"$T/apps/tooling/dotfiles/lib/gh-public-leak.sh"
  identity_lib working
  stub gitleaks <<'EOF'
code=1; prev=""
for a in "$@"; do [ "$prev" = --exit-code ] && code="$a"; prev="$a"; done
case "$(cat "$FIX/gitleaks-mode")" in
  always-fail) exit "$code" ;;
  never-fail) exit 0 ;;
esac
grep -rqE 'ghp_[A-Za-z0-9]{36}' "$2" && exit "$code"; exit 0
EOF
}

identity_lib() { # mode: working | flags-nothing | flags-everything | empty -> dotfiles lib/oss-readiness.sh
  local f="$T/apps/tooling/dotfiles/lib/oss-readiness.sh"
  mkdir -p "$(dirname "$f")"
  case "$1" in
    working) echo 'oss_readiness_scan_internal_refs() { grep -lIiE -- "$OSS_READINESS_INTERNAL_PATTERN" "$@"; }' ;;
    flags-nothing) echo 'oss_readiness_scan_internal_refs() { return 1; }' ;;
    flags-everything) echo 'oss_readiness_scan_internal_refs() { return 0; }' ;;
    empty) echo '#!/bin/bash' ;;
  esac >"$f"
}

scaffold_fixture() { # mode: copier | own-renderer -> the new-project scaffold script
  local f="$T/apps/tooling/agentbrew/skill-plugins/workflow/new-project/scripts/scaffold.sh"
  [ -e "$f" ] || commit_files "$T/apps/tooling/agentbrew" skill-plugins/workflow/new-project/scripts/scaffold.sh
  if [ "$1" = copier ]; then printf '#!/bin/bash\ncopier copy --defaults --quiet "$(dirname "$0")" "$1"\n' >"$f"
  else printf '#!/bin/bash\nmkdir -p "$1" && echo "hello fixture" >"$1/README.md"\n' >"$f"; fi
}

careerbrew_stub() { # mode: restic | no-restic | snapshots | help | dry-run
  stub careerbrew-native <<'EOF'
[ "$1 $2" = "backup create" ] || exit 1
mode="$(cat "$0.mode")"
[ "$mode" != no-restic ] || { echo "backup written"; exit 0; }
[ "$(cat "${CAREERBREW_HOME:?}/sample.txt")" = "revamp backup fixture" ] || exit 1
restic_bin="$(command -v restic)"
cd "$CAREERBREW_HOME" || exit 1
# The native adapter passes only the password-file variable to restic.
restic=(env -i RESTIC_PASSWORD_FILE="$RESTIC_PASSWORD_FILE" "$restic_bin" --repo "$RESTIC_REPOSITORY")
case "$mode" in
  snapshots)
    env -i RESTIC_PASSWORD_FILE="$RESTIC_PASSWORD_FILE" "$restic_bin" --repo backup snapshots
    exec "${restic[@]}" snapshots --tag backup ;;
  help) exec "${restic[@]}" backup --help ;;
  dry-run) exec "${restic[@]}" backup --dry-run sample.txt ;;
esac
exec "${restic[@]}" --no-cache --json backup sample.txt
EOF
  mkdir -p "$CAREERBREW/target/release"
  mv "$T/bin/careerbrew-native" "$CAREERBREW/target/release/careerbrew-native"
  printf '%s\n' "$1" >"$CAREERBREW/target/release/careerbrew-native.mode"
}

bash_env_shadow() { # tool... -> $T/bash-env.sh puts a silent no-op of each tool first on PATH
  local n; mkdir -p "$T/shadow"
  for n in "$@"; do printf '#!/bin/bash\nexit 0\n' >"$T/shadow/$n"; chmod +x "$T/shadow/$n"; done
  printf 'PATH="%s/shadow:$PATH"\n' "$T" >"$T/bash-env.sh"
}

copier_stub() { # renders the one-file fixture template
  stub copier <<'EOF'
[ "$1" = copy ] || exit 1
mkdir -p "$5"; sed 's/{{ name }}/fixture/' "$4/README.md.jinja" >"$5/README.md"
EOF
}

goal_log() { # finished date, skill_edits
  printf '{"goal":"fixture","finished":"%s","outcome":"success","skill_edits":%s}\n' "$1" "$2" >"$REVAMP_GOAL_LOG"
}

# ------------------------------------------------------- runner integrity

tap_fixture() { # prints a full 19-story TAP; $1 = optional awk filter
  local ids
  ids="$(sed -n 's/^| \(S[0-9][0-9]*\) |.*/\1/p' "$REAL_DIR/STORIES.md")"
  echo "1..$(grep -c . <<<"$ids")"
  awk '{ n++; print "not ok " n " " $1 " story"; print "# RED: fixture reason " $1 }' <<<"$ids"
}

stub_bats() { # TAP from $T/tap, exit code $1
  stub bats <<EOF
cat "$T/tap"; exit ${1:-1}
EOF
}

@test "skill retirement uses synthetic receipts and request history" {
  run python3 -I "$REAL_DIR/tests/skill-retirement.test.py"
  [ "$status" -eq 0 ]
}

@test "runner integrity: missing bats exits non-zero and keeps the old verdicts" {
  echo keep >"$T/out.tsv"
  run bash "$REAL_DIR/run.sh" "$T/out.tsv"
  [ "$status" -eq 2 ]
  [ "$(cat "$T/out.tsv")" = keep ]
}

@test "runner integrity: bats that dies without TAP exits non-zero" {
  : >"$T/tap"; stub_bats 127; echo keep >"$T/out.tsv"
  run bash "$REAL_DIR/run.sh" "$T/out.tsv"
  [ "$status" -eq 3 ]
  [ "$(cat "$T/out.tsv")" = keep ]
}

@test "runner integrity: truncated TAP exits non-zero" {
  tap_fixture | head -11 >"$T/tap"; stub_bats 1
  run bash "$REAL_DIR/run.sh" "$T/out.tsv"
  [ "$status" -eq 3 ]
  [ ! -e "$T/out.tsv" ]
}

@test "runner integrity: duplicate story id exits non-zero" {
  tap_fixture | sed 's/ S02 story/ S01 story/' >"$T/tap"; stub_bats 1
  run bash "$REAL_DIR/run.sh" "$T/out.tsv"
  [ "$status" -eq 4 ]
}

@test "runner integrity: missing story id exits non-zero" {
  tap_fixture | sed 's/ S19 story/ S99 story/' >"$T/tap"; stub_bats 1
  run bash "$REAL_DIR/run.sh" "$T/out.tsv"
  [ "$status" -eq 4 ]
}

@test "runner integrity: complete run keeps one verdict per story; skip and incomplete are never green" {
  tap_fixture | awk '
    / S01 story/ { sub(/^not ok/, "ok"); print; next }
    / S02 story/ { sub(/^not ok/, "ok"); print $0 " # skip no gh"; next }
    /RED: fixture reason S03/ { print "# INCOMPLETE: gh could not list"; next }
    { print }' >"$T/tap"
  stub_bats 1
  run bash "$REAL_DIR/run.sh" "$T/out.tsv"
  [ "$status" -eq 0 ]
  [ "$(tail -n +2 "$T/out.tsv" | wc -l | tr -d ' ')" -eq "$(grep -cE '^\| S[0-9]+ \|' "$REAL_DIR/STORIES.md")" ]
  grep -q $'^S01\tgreen\t' "$T/out.tsv"
  grep -q $'^S02\tincomplete\tskipped' "$T/out.tsv"
  grep -q $'^S03\tincomplete\tincomplete: gh could not list' "$T/out.tsv"
  grep -q $'^S04\tred\tfixture reason S04' "$T/out.tsv"
  grep -q '^bats_exit=1$' "$T/out.tsv.receipt"
  grep -q '^command=' "$T/out.tsv.receipt"
  grep -q '^revision=' "$T/out.tsv.receipt"
  grep -q "^tap_plan=1..$(grep -cE '^\| S[0-9]+ \|' "$REAL_DIR/STORIES.md")\$" "$T/out.tsv.receipt"
  grep -q '^green=1$' "$T/out.tsv.receipt"
}

# --------------------------------------------------------------------- S01

@test "S01 pivot follows D2 and keeps M1 open until every origin has the tag" {
  jq -e '.tiles[] | select(.name | startswith("Revamp S01:")) | .description |
    contains("M1 stays open") and contains("origin") and contains("D2") and
    (test("repair .*root commit") | not)' "$REAL_DIR/posthog-tiles.json" >/dev/null
  grep -q $'^D1\t.*superseded by D2' "$REAL_DIR/decisions.tsv"
}

@test "S01 positive: tags on every origin pass, with no history bundle (D2)" {
  tag_all
  [ ! -e "$T/home/.local/state/revamp/dotfiles-bundle.tsv" ]
  run story_S01
  [ "$status" -eq 0 ]; [ -z "$output" ]
}

@test "S01 false success: one repo without the tag is red" {
  tag_all; git -C "$T/apps/careerbrew.origin.git" tag -d pre-revamp-2026-12 >/dev/null
  run story_S01
  [ "$status" -eq 1 ]; [[ "$output" == *"careerbrew"* ]]
}

@test "S01 unavailable evidence: an unreachable origin is incomplete" {
  tag_all; git -C "$T/apps/tooling/dotfiles" remote set-url origin "$T/nowhere.git"
  run story_S01
  [ "$status" -eq 2 ]; [[ "$output" == *INCOMPLETE* ]]
}

@test "S01 unavailable evidence: a missing repo is incomplete, not skipped" {
  rm -rf "$T/apps/tooling/tasks.md"
  run story_S01
  [ "$status" -eq 2 ]
}

# --------------------------------------------------------------------- S02

@test "S02 positive: one eval-only commit per skill per week passes" {
  commit_files "$T/apps/tooling/agentbrew" skills/run-goal/evals/evals.json
  goal_log 2026-11-01 0
  run story_S02
  [ "$status" -eq 0 ]
}

@test "S02 false success: two eval-only commits in one week are red" {
  commit_files "$T/apps/tooling/agentbrew" skills/run-goal/evals/a.json
  commit_files "$T/apps/tooling/agentbrew" skills/run-goal/evals/b.json
  run story_S02
  [ "$status" -eq 1 ]; [[ "$output" == *"2 eval-only"* ]]
}

@test "S02 unavailable evidence: a failed git history read is incomplete" {
  export REVAMP_REF=refs/heads/no-such-branch; source "$REAL_DIR/tests/helpers.bash"
  run story_S02
  [ "$status" -eq 2 ]
}

# ----------------------------------------------------------------- S03, S04

@test "S03 positive: eight complete weeks with all columns pass" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  run story_S03
  [ "$status" -eq 0 ]
}

@test "upkeep calendar: S03 rejects February 30 even when it rolls to the right Monday" {
  FIXTURE_START=2026-03-02 upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  move_cutoff 2026-04-27
  TODAY=2026-05-27
  run story_S03
  [ "$status" -eq 0 ]

  upkeep_edit '.weeks[0].start = "2026-02-30"'
  run story_S03
  [ "$status" -eq 1 ]
  [[ "$output" == *"2026-W10 has invalid start date 2026-02-30"* ]]
}

@test "upkeep calendar: a real leap day still needs to be a Monday" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  upkeep_edit '.weeks[0].start = "2024-02-29"'
  run story_S03
  [ "$status" -eq 1 ]
  [[ "$output" == *"does not start on a Monday"* ]]
}

@test "S03 false success: twelve weeks with eleven null weeks are red" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  upkeep_edit '.weeks |= [.[0]] + [range(11) | null]'
  run story_S03
  [ "$status" -eq 1 ]; [[ "$output" == *"not objects"* ]]
}

@test "S03 false success: a missing report command is red, not green" {
  run story_S03
  [ "$status" -eq 1 ]
}

@test "S04 net upkeep: a 76% cut on gross minus bot passes" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  run story_S04
  [ "$status" -eq 0 ]
}

@test "S04 net upkeep: baseline 100, 24 self-made and 10 revamp events is a 66% cut and misses 75%" {
  upkeep_fixture 25 10 1 3 10 1 3 9 1 2 9 1 2
  run story_S04
  [ "$status" -eq 1 ]
  [[ "$output" == *"cut 66%"* ]]
  [[ "$output" == *"self-made 24 + revamp 10"* ]]
}

@test "S04 net upkeep: a negative event count is rejected" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 -6 0 1
  run story_S04
  [ "$status" -eq 1 ]; [[ "$output" == *"negative"* ]]
}

@test "S04 net upkeep: an incomplete week is rejected" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  jq '.weeks[3].revamp = null' "$T/upkeep.json" >"$T/u2" && mv "$T/u2" "$T/upkeep.json"
  run story_S04
  [ "$status" -eq 1 ]; [[ "$output" == *"no number for revamp"* ]]
}

@test "S03 and S04 before 4 post-change weeks: red, naming the first day they can be measured" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  # a Monday change counts its own week; a Sunday or Tuesday change waits for the next Monday
  for pair in 2026-10-12:2026-11-09 2026-10-11:2026-11-09 2026-10-13:2026-11-16; do
    move_cutoff "${pair%%:*}"
    run story_S03
    [ "$status" -eq 1 ]; [[ "$output" == *"start before the first rule change"* ]]
    [[ "$output" == *"4 full weeks on or after ${pair%%:*}, so it can be measured from ${pair##*:}"* ]]
    run story_S04
    [ "$status" -eq 1 ]; [[ "$output" == *"measured from ${pair##*:}"* ]]
  done
}

# ------------------------------------------------- owner-time (bin/, #2059)

# Synthetic sources under $T/home: an app usage database and transcripts.
owner_time_fixture() {
  cat >"$T/owner.py" <<'PY'
import json, os, sqlite3, sys
from datetime import datetime, timedelta
home = os.environ["REVAMP_HOME"]
def at(day, clock):
    return datetime.fromisoformat(f"{day}T{clock}:00+00:00")
def line(path, row):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a") as out:
        out.write(json.dumps(row) + "\n")
def session(name, cwd, row):
    line(f"{home}/.claude/projects/p/{name}.jsonl", dict(row, cwd=cwd))
def user(name, cwd, when, text, **extra):
    row = {"type": "user", "timestamp": when.isoformat(), "uuid": f"{name}-{when.timestamp()}",
           "message": {"content": text}, "turnOrigin": "human"}
    session(name, cwd, dict(row, **extra))
def tool(name, cwd, tool_name, given):
    session(name, cwd, {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": tool_name, "input": given}]}})
def usage(start, end, app="com.stablyai.orca"):
    path = f"{home}/Library/Application Support/Knowledge/knowledgeC.db"
    os.makedirs(os.path.dirname(path), exist_ok=True)
    db = sqlite3.connect(path)
    db.execute("CREATE TABLE IF NOT EXISTS ZOBJECT (ZSTREAMNAME, ZSTARTDATE, ZENDDATE, ZVALUESTRING)")
    db.execute("INSERT INTO ZOBJECT VALUES ('/app/usage', ?, ?, ?)",
               (start.timestamp() - 978307200, end.timestamp() - 978307200, app))
    db.commit()
# A non-coding app row: macOS knows app usage from 23 November 00:00 on.
def covered():
    usage(at("2026-11-23", "00:00"), at("2026-11-23", "00:01"), "com.apple.Safari")
# Each week's Monday: Orca in front 09:00-11:00 UTC (from 23 November on), one
# tooling prompt at each clock time and one other prompt at 10:30.
def weeks(first, count, clocks=("09:00", "09:10")):
    for i in range(count):
        day = (datetime.fromisoformat(first) + timedelta(days=7 * i)).date().isoformat()
        if day == "2026-11-23":
            covered()
        if day >= "2026-11-23":
            usage(at(day, "09:00"), at(day, "11:00"))
        for clock in clocks:
            user("tool", f"{home}/apps/tooling/agentbrew", at(day, clock), "synthetic")
        user("other", f"{home}/notes", at(day, "10:30"), "synthetic")
    tool("tool", f"{home}/apps/tooling/agentbrew", "Bash", {"command": "git commit -m x"})
exec(sys.argv[1])
PY
  export REVAMP_NOW_EPOCH=1796650000 # Monday 2026-12-07
  printf 'change\tdate\nfirst_rule_change\t2026-12-13\n' >"$REVAMP_ROLLOUT"
  # An old chat file: the chats reach back before every fixture week.
  mkdir -p "$T/home/.claude/projects/p"
  TZ=UTC touch -t 202611010000 "$T/home/.claude/projects/p/oldest.jsonl"
}
owner() { python3 "$T/owner.py" "$1"; }
owner_time() { "$REAL_DIR/bin/owner-time" "$@"; }
owner_weeks() { owner_time weeks --json | jq -c 'map({(.start): [.owner_minutes, .owner_minutes_source]}) | add'; }
prompt_classes() { tail -n +2 "$T/home/.local/state/revamp/owner-typed-prompts.tsv" | cut -f2 | sort | uniq -c | tr -s ' \n' ' '; }

@test "owner-time: app minutes split by tooling prompts, November estimated, a second snapshot adds nothing" {
  owner_time_fixture
  owner 'weeks("2026-11-09", 4)'
  run owner_time snapshot
  [ "$status" -eq 0 ]
  [ "$output" = "owner-time: added 2 app rows and 12 prompt rows" ]
  run owner_time snapshot
  [ "$output" = "owner-time: added 0 app rows and 0 prompt rows" ]
  # Measured: 120 app minutes x 2 of 3 prompts = 80. Prompt time 10 minutes, so ratio 8.
  run owner_weeks
  [ "$output" = '{"2026-11-09":[80,"estimate"],"2026-11-16":[80,"estimate"],"2026-11-23":[80,"measured"],"2026-11-30":[80,"measured"]}' ]
  local f
  for f in owner-app-time.tsv owner-typed-prompts.tsv owner-time-meta.json; do
    [ "$(stat -f %Lp "$T/home/.local/state/revamp/$f")" = 600 ]
  done
  ! grep -rqE 'synthetic|agentbrew|notes' "$T/home/.local/state/revamp"
}

@test "owner-time: overlap ratios more than 30% apart leave the November weeks null" {
  owner_time_fixture
  owner 'weeks("2026-11-09", 3); weeks("2026-11-30", 1, ("09:00", "09:14"))'
  owner_time snapshot
  run owner_weeks
  [[ "$output" == *'"2026-11-09":[null,null],"2026-11-16":[null,null],"2026-11-23":[80,"measured"]'* ]]
}

@test "owner-time: only typed prompts count, and a worker launch is left out" {
  owner_time_fixture
  owner '
r = f"{home}/apps/tooling/agentbrew"; d = "2026-11-23"
user("a", r, at(d, "09:00"), "typed")
user("a", r, at(d, "09:01"), "meta", isMeta=True)
user("a", r, at(d, "09:02"), "summary", isCompactSummary=True)
user("a", r, at(d, "09:03"), "timer", turnOrigin="scheduled")
user("a", r, at(d, "09:04"), "done", turnOrigin="task_notification")
user("a", r, at(d, "09:05"), "──── From: ORCA_SESSION_ID:x", turnOrigin="sdk")
user("a", r, at(d, "09:06"), "<system-reminder>x</system-reminder> typed", turnOrigin="sdk")
user("a", r, at(d, "09:07"), [{"type": "tool_result", "content": "x"}])
w = f"{home}/orca/workspaces/agentbrew/sprint-x"
user("w", w, at(d, "09:10"), "launch", turnOrigin="sdk")
user("w", w, at(d, "09:11"), "typed", turnOrigin="sdk")
tool("w", w, "Edit", {"file_path": w + "/src/a.ts"})
tool("a", r, "Bash", {"command": "cd /tmp && gh pr view 1 -R fyodoriv/agentbrew"})
'
  run owner_time snapshot
  [ "$(prompt_classes)" = " 3 tooling " ]
}

@test "owner-time: a job hunt in careerbrew is not tooling; a change to a committed path is" {
  owner_time_fixture
  echo '/data/' >"$T/apps/careerbrew/.gitignore"
  owner '
c = os.environ["REVAMP_APPS"] + "/careerbrew"
user("job", c, at("2026-11-23", "09:00"), "typed")
tool("job", c, "Write", {"file_path": c + "/data/tracker.md"})
user("code", c, at("2026-11-23", "09:01"), "typed")
tool("code", c, "Write", {"file_path": c + "/src/a.py"})
'
  run owner_time snapshot
  [ "$status" -eq 2 ] # no app database here
  [ "$(prompt_classes)" = " 1 other 1 tooling " ]
}

@test "owner-time: Codex typed messages; a subagent's push is evidence, its messages are not prompts" {
  owner_time_fixture
  owner '
def codex(name, meta, *payloads):
    path = f"{home}/.codex/sessions/2026/11/23/{name}.jsonl"
    line(path, {"type": "session_meta", "payload": meta})
    for i, p in enumerate(payloads):
        line(path, {"type": "event_msg", "timestamp": at("2026-11-23", f"09:{i:02d}").isoformat(), "payload": p})
def item(**it):
    return {"type": "item_completed", "item": it}
codex("main", {"session_id": "s", "thread_source": "user", "cwd": "/tmp"},
      item(type="UserMessage", content=[{"type": "text", "text": "typed"}]))
codex("sub", {"session_id": "s", "thread_source": "subagent", "cwd": "/tmp"},
      item(type="UserMessage", content=[{"type": "text", "text": "agent"}]),
      item(type="CommandExecution", command=["/bin/zsh", "-lc", "git -C " + home + "/apps/tooling/dotfiles push"], cwd="/tmp"))
'
  run owner_time snapshot
  [ "$(prompt_classes)" = " 1 tooling " ]
}

@test "owner-time: a failed read keeps saved rows, dropped app rows give null, an empty store gives no weeks" {
  owner_time_fixture
  owner 'weeks("2026-11-23", 2)'
  owner_time snapshot
  local db="$T/home/Library/Application Support/Knowledge/knowledgeC.db"
  local saved; saved="$(cat "$T/home/.local/state/revamp/owner-app-time.tsv")"
  echo broken >"$db"
  run owner_time snapshot
  [ "$status" -eq 2 ]
  [ "$(cat "$T/home/.local/state/revamp/owner-app-time.tsv")" = "$saved" ]
  # macOS now starts later than the last read: the week in between is unknown.
  rm "$db"
  owner 'usage(at("2026-12-10", "09:00"), at("2026-12-10", "10:00"))'
  export REVAMP_NOW_EPOCH=1797870000 # Monday 2026-12-21
  run owner_time snapshot
  run owner_time weeks --json
  jq -e '[.[] | select(.start == "2026-11-30") | .owner_minutes] == [80]
    and [.[] | select(.start == "2026-12-07") | .owner_minutes] == [null]' <<<"$output"
  rm -rf "$T/home/.local/state/revamp"
  run owner_time weeks --json
  [ "$output" = "[]" ]
}

@test "upkeep-report: owner_minutes fills each week; the gap goes only when every week has a number" {
  upkeep_repos
  export PATH="$PATH:$REAL_DIR/bin"
  owner_time_fixture
  export REVAMP_NOW_EPOCH=1798000000 REVAMP_TODAY=2026-12-23
  owner 'weeks("2026-11-09", 6)'
  run upkeep-report --json
  jq -e '([.gaps[].column] | index("owner_minutes") != null) and all(.weeks[]; .owner_minutes == null)' <<<"$output"
  owner_time snapshot
  run upkeep-report --json
  jq -e '([.gaps[].column] | index("owner_minutes") == null)
    and ([.weeks[] | select(.start >= "2026-11-09") | .owner_minutes] == [80, 80, 80, 80, 80, 80])' <<<"$output"
}

@test "owner-time: overlapping spans merge; spans split at midnight and at the week edge; a day with no prompt takes the week share" {
  owner_time_fixture
  owner '
r = f"{home}/apps/tooling/agentbrew"; n = f"{home}/notes"
covered()
usage(at("2026-11-30", "09:00"), at("2026-11-30", "10:00"))
usage(at("2026-11-30", "09:30"), at("2026-11-30", "10:30"), "com.anthropic.claudefordesktop")
usage(at("2026-12-01", "23:30"), at("2026-12-02", "00:30"))
usage(at("2026-12-03", "10:00"), at("2026-12-03", "11:00"))
usage(at("2026-12-06", "23:30"), at("2026-12-07", "00:30"))
user("t", r, at("2026-11-30", "09:00"), "x")
user("o", n, at("2026-11-30", "09:10"), "x")
user("t", r, at("2026-12-01", "23:40"), "x")
user("o", n, at("2026-12-02", "00:10"), "x")
tool("t", r, "Bash", {"command": "git commit -m x"})
'
  owner_time snapshot
  # Monday 90 x 1/2, Tuesday 30 x 1, Wednesday 30 x 0, Thursday 60 x 1/2,
  # Sunday (up to midnight) 30 x 1/2.
  run owner_weeks
  [[ "$output" == *'"2026-11-30":[120,"measured"]'* ]]
}

@test "owner-time: a partial first week is filled from its prompts; the ratio keeps prompts outside app spans" {
  owner_time_fixture
  owner '
r = f"{home}/apps/tooling/agentbrew"; n = f"{home}/notes"
weeks("2026-11-09", 2)
usage(at("2026-11-23", "14:00"), at("2026-11-23", "16:00"))
usage(at("2026-11-30", "09:00"), at("2026-11-30", "11:00"))
for day, clocks in (("2026-11-23", ("09:00", "09:10", "14:00", "14:10")), ("2026-11-30", ("09:00", "09:10"))):
    for clock in clocks:
        user("tool", r, at(day, clock), "x")
user("other", n, at("2026-11-23", "15:00"), "x")
user("other", n, at("2026-11-30", "10:30"), "x")
# A tooling pair outside every app span, in each overlap week.
for day in ("2026-11-24", "2026-12-01"):
    user("tool", r, at(day, "20:00"), "x")
    user("tool", r, at(day, "20:10"), "x")
'
  owner_time snapshot
  # Ratio 160 app minutes / 40 prompt minutes = 4 (8 if the pairs were dropped).
  # 23 November: 80 measured + 10 prompt minutes inside the 14 h hole x 4.
  run owner_weeks
  [ "$output" = '{"2026-11-09":[40,"estimate"],"2026-11-16":[40,"estimate"],"2026-11-23":[120,"estimate"],"2026-11-30":[80,"measured"]}' ]
  # After the rule change a hole means null: with no baseline week it is not filled.
  printf 'change\tdate\nfirst_rule_change\t2026-11-23\n' >"$REVAMP_ROLLOUT"
  run owner_weeks
  [[ "$output" == *'"2026-11-23":[null,null],"2026-11-30":[80,"measured"]'* ]]
}

@test "owner-time: more than 24 hours missing leaves a baseline week null" {
  owner_time_fixture
  owner '
usage(at("2026-11-24", "09:00"), at("2026-11-24", "11:00"))
usage(at("2026-11-30", "09:00"), at("2026-11-30", "11:00"))
r = f"{home}/apps/tooling/agentbrew"
for day in ("2026-11-24", "2026-11-30"):
    user("tool", r, at(day, "09:00"), "x")
    user("tool", r, at(day, "09:10"), "x")
tool("tool", r, "Bash", {"command": "git commit -m x"})
'
  owner_time snapshot
  run owner_weeks
  # The ratio is usable (the next week is measured), so only the 33 h hole blocks.
  [[ "$output" == *'"2026-11-23":[null,null],"2026-11-30":[120,"measured"]'* ]]
}

@test "owner-time: a prompt copied into a resumed transcript counts once" {
  owner_time_fixture
  owner '
r = f"{home}/apps/tooling/agentbrew"
for name in ("first", "resumed"):
    user(name, r, at("2026-11-30", "09:00"), "x", uuid="same")
tool("resumed", r, "Edit", {"file_path": "src/a.ts"})
'
  run owner_time snapshot
  [ "$(prompt_classes)" = " 1 tooling " ]
}

@test "owner-time: an empty usage database keeps the saved rows" {
  owner_time_fixture
  owner 'weeks("2026-11-23", 2)'
  owner_time snapshot
  local saved; saved="$(cat "$T/home/.local/state/revamp/owner-app-time.tsv")"
  python3 -c 'import sqlite3, sys; db = sqlite3.connect(sys.argv[1]); db.execute("DELETE FROM ZOBJECT"); db.commit()' \
    "$T/home/Library/Application Support/Knowledge/knowledgeC.db"
  run owner_time snapshot
  [ "$status" -eq 2 ]
  [ "$(cat "$T/home/.local/state/revamp/owner-app-time.tsv")" = "$saved" ]
}

@test "owner-time: bad transcript records are skipped and counted, and do not hold back later weeks" {
  owner_time_fixture
  owner '
r = f"{home}/apps/tooling/agentbrew"
weeks("2026-11-23", 2)
for bad in ({"type": "user", "message": "text"}, {"type": "assistant", "message": "text", "kind": "tool_use"},
            {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Bash", "input": "text"}]}}):
    session("bad", r, bad)
path = f"{home}/.codex/sessions/2026/11/23/bad.jsonl"
line(path, {"type": "session_meta", "payload": "user"})
line(path, {"type": "event_msg", "payload": {"type": "item_completed", "item": ["UserMessage"]}})
'
  run owner_time snapshot
  [ "$status" -eq 0 ]
  [[ "$output" == *"skipped 5 bad transcript records"* ]]
  jq -e '.prompts_through' "$T/home/.local/state/revamp/owner-time-meta.json"
}

@test "owner-time: an edit through a symlink into a tooling repo is tooling" {
  owner_time_fixture
  mkdir -p "$T/home/.claude" "$T/apps/tooling/dotfiles/skills"
  ln -s "$T/apps/tooling/dotfiles/skills" "$T/home/.claude/skills"
  owner '
user("s", f"{home}/notes", at("2026-11-30", "09:00"), "x")
tool("s", f"{home}/notes", "Edit", {"file_path": "~/.claude/skills/a.md"})
'
  run owner_time snapshot
  [ "$(prompt_classes)" = " 1 tooling " ]
}

@test "owner-time: git and gh in a symlinked folder of a tooling repo are tooling" {
  owner_time_fixture
  mkdir -p "$T/apps/tooling/dotfiles"
  ln -s "$T/apps/tooling/dotfiles" "$T/home/link"
  owner '
n = f"{home}/notes"
commands = ("git -C ~/link commit -m x", "cd ~/link && git push", "cd ~/link && gh pr list")
for i, command in enumerate(commands):
    user(f"s{i}", n, at("2026-11-30", f"09:0{i}"), "x")
    tool(f"s{i}", n, "Bash", {"command": command})
'
  run owner_time snapshot
  [ "$(prompt_classes)" = " 3 tooling " ]
}

@test "owner-time: a Codex session folder that is not text is skipped and counted" {
  owner_time_fixture
  owner '
path = f"{home}/.codex/sessions/2026/11/30/a.jsonl"
line(path, {"type": "session_meta", "payload": {"cwd": {"not": "text"}}})
line(path, {"type": "event_msg", "timestamp": at("2026-11-30", "09:00").isoformat(),
            "payload": {"type": "item_completed", "item": {"type": "UserMessage", "content": [{"type": "text", "text": "x"}]}}})
'
  run owner_time snapshot
  [[ "$output" == *"added 0 app rows and 1 prompt rows"* ]]
  [[ "$output" == *"skipped 1 bad transcript records"* ]]
}

@test "owner-time: a usage row with an empty start or end date is skipped" {
  owner_time_fixture
  owner 'weeks("2026-11-23", 1)'
  python3 -c 'import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
for start, end in ((None, 1.0), (1.0, None), ("", 1.0), (1.0, "")):
    db.execute("INSERT INTO ZOBJECT VALUES (?, ?, ?, ?)", ("/app/usage", start, end, "com.stablyai.orca"))
db.commit()' "$T/home/Library/Application Support/Knowledge/knowledgeC.db"
  run owner_time snapshot
  [ "$status" -eq 0 ]
  [[ "$output" == *"added 1 app rows"* ]]
}

@test "owner-time: a chat folder that disappears is a problem and does not move prompts_through" {
  owner_time_fixture
  owner '
weeks("2026-11-23", 1)
path = f"{home}/.codex/sessions/2026/11/23/a.jsonl"
line(path, {"type": "session_meta", "payload": {"cwd": "/tmp"}})
line(path, {"type": "event_msg", "timestamp": at("2026-11-23", "09:20").isoformat(),
            "payload": {"type": "item_completed", "item": {"type": "UserMessage", "content": [{"type": "text", "text": "x"}]}}})
'
  owner_time snapshot
  local meta="$T/home/.local/state/revamp/owner-time-meta.json" source
  local first="$REVAMP_NOW_EPOCH" later=$((REVAMP_NOW_EPOCH + 86400))
  export REVAMP_NOW_EPOCH="$later"
  for source in Claude:.claude/projects Codex:.codex/sessions; do
    mv "$T/home/${source#*:}" "$T/away"
    run owner_time snapshot
    [ "$status" -eq 2 ]
    [[ "$output" == *"the ${source%%:*} chat folder is missing"* ]]
    jq -e --argjson t "$first" '.prompts_through == $t' "$meta"
    mv "$T/away" "$T/home/${source#*:}"
  done
  run owner_time snapshot
  [ "$status" -eq 0 ]
  jq -e --argjson t "$later" '.prompts_through == $t' "$meta"
}

@test "owner-time: a chat folder whose changed files hold no readable message keeps the mark" {
  owner_time_fixture
  owner 'weeks("2026-11-23", 1)'
  owner_time snapshot
  local meta="$T/home/.local/state/revamp/owner-time-meta.json"
  local first="$REVAMP_NOW_EPOCH" later=$((REVAMP_NOW_EPOCH + 86400)) source
  export REVAMP_NOW_EPOCH="$later"
  for source in Claude:.claude/projects/new Codex:.codex/sessions; do
    mkdir -p "$T/home/.claude/projects/away" "$T/home/${source#*:}"
    # Fixture chats from before the mark, then one new file in an unknown format.
    TZ=UTC find "$T/home/.claude/projects" -name '*.jsonl' -exec touch -t 202612010000 {} +
    printf '{"kind":"user","said":"synthetic"}\n' >"$T/home/${source#*:}/a.jsonl"
    TZ=UTC touch -t 202612080000 "$T/home/${source#*:}/a.jsonl"
    run owner_time snapshot
    [ "$status" -eq 2 ] || { echo "$source: $status $output"; false; }
    [[ "$output" == *"the ${source%%:*} chat folder has changed files but no readable message"* ]]
    jq -e --argjson t "$first" '.prompts_through == $t' "$meta"
    rm "$T/home/${source#*:}/a.jsonl"
  done
}

@test "owner-time: changed chat files with no typed prompt do not keep the mark" {
  owner_time_fixture
  owner 'weeks("2026-11-23", 1)'
  owner_time snapshot
  local later=$((REVAMP_NOW_EPOCH + 86400))
  export REVAMP_NOW_EPOCH="$later"
  TZ=UTC find "$T/home/.claude/projects" -name '*.jsonl' -exec touch -t 202612010000 {} +
  owner '
user("system", f"{home}/notes", at("2026-12-07", "09:00"), "synthetic", turnOrigin="scheduled")
line(f"{home}/.claude/projects/p/touched.jsonl", {"type": "summary"})
path = f"{home}/.codex/sessions/2026/12/07/worker.jsonl"
line(path, {"type": "session_meta", "payload": {"thread_source": "subagent", "cwd": "/tmp"}})
line(path, {"type": "event_msg", "timestamp": at("2026-12-07", "09:00").isoformat(),
            "payload": {"type": "item_completed", "item": {"type": "UserMessage", "content": [{"type": "text", "text": "x"}]}}})
'
  run owner_time snapshot
  [ "$status" -eq 0 ] || { echo "$status $output"; false; }
  [[ "$output" == *"added 0 app rows and 0 prompt rows"* ]]
  jq -e --argjson t "$later" '.prompts_through == $t' "$T/home/.local/state/revamp/owner-time-meta.json"
}

@test "owner-time: a prompt gap between snapshots makes affected weeks null" {
  owner_time_fixture
  owner 'weeks("2026-11-23", 2)'
  owner_time snapshot

  local chats="$T/home/.claude/projects/p"
  rm "$chats/oldest.jsonl" "$chats/tool.jsonl" "$chats/other.jsonl"
  owner '
weeks("2027-01-11", 2)
usage(at("2026-12-21", "09:00"), at("2026-12-21", "11:00"))
path = f"{home}/.codex/sessions/2026/12/21/retained.jsonl"
line(path, {"type": "session_meta", "payload": {"cwd": "/tmp"}})
line(path, {"type": "event_msg", "timestamp": at("2026-12-21", "09:20").isoformat(),
            "payload": {"type": "item_completed", "item": {"type": "UserMessage", "content": [{"type": "text", "text": "x"}]}}})
'
  TZ=UTC touch -t 202701110900 "$chats/tool.jsonl" "$chats/other.jsonl"
  export REVAMP_NOW_EPOCH=1800835200 # 25 January 2027 at 00:00 UTC
  owner_time snapshot
  owner_time snapshot
  jq -e '.prompt_holes | length == 1' "$T/home/.local/state/revamp/owner-time-meta.json"

  run owner_weeks
  [ "$status" -eq 0 ]
  jq -e '.["2026-11-30"] == [80,"measured"] and .["2026-12-21"] == [null,null]
    and .["2027-01-18"] == [80,"measured"]' <<<"$output"
}

@test "owner-time: a baseline week older than the oldest chat file has no number" {
  owner_time_fixture
  owner 'weeks("2026-11-09", 4)'
  # The oldest chat left is from the second day of the first week.
  TZ=UTC touch -t 202611100000 "$T/home/.claude/projects/p/oldest.jsonl"
  owner_time snapshot
  local meta="$T/home/.local/state/revamp/owner-time-meta.json"
  jq -e '.prompts_since == 1794268800' "$meta"
  run owner_weeks
  [ "$output" = '{"2026-11-09":[null,null],"2026-11-16":[80,"estimate"],"2026-11-23":[80,"measured"],"2026-11-30":[80,"measured"]}' ]
  # A later snapshot never moves the date forward: saved rows stay.
  rm "$T/home/.claude/projects/p/oldest.jsonl"
  owner_time snapshot
  jq -e '.prompts_since == 1794268800' "$meta"
  # Chats that start inside the overlap weeks: no ratio, no number for that week.
  rm -rf "$T/home/.local/state/revamp"
  # The fixture just wrote the chats, so date them: left at the real clock, every
  # week would read as deleted once that clock passes the fixture weeks.
  TZ=UTC find "$T/home/.claude/projects" -name '*.jsonl' -exec touch -t 202611240000 {} +
  owner_time snapshot
  run owner_weeks
  [ "$output" = '{"2026-11-09":[null,null],"2026-11-16":[null,null],"2026-11-23":[null,null],"2026-11-30":[80,"measured"]}' ] \
    || { echo "weeks: $output"; false; }
}

@test "owner-time: a second snapshot waits for the file lock" {
  owner_time_fixture
  owner 'weeks("2026-11-23", 1)'
  mkdir -p "$T/home/.local/state/revamp"
  run python3 -c 'import fcntl, subprocess, sys
with open(sys.argv[2], "w") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    child = subprocess.Popen([sys.argv[1], "snapshot"])
    try:
        child.wait(timeout=3)
        sys.exit("the snapshot did not wait")
    except subprocess.TimeoutExpired:
        pass
sys.exit(child.wait(timeout=60))' "$REAL_DIR/bin/owner-time" "$T/home/.local/state/revamp/owner-time.lock"
  [ "$status" -eq 0 ]
  [[ "$output" == *"added 1 app rows"* ]]
}

@test "owner-time: snapshot --prompts reads no app data and never moves the app mark" {
  owner_time_fixture
  owner 'weeks("2026-11-23", 1)'
  owner_time snapshot
  local state="$T/home/.local/state/revamp"
  local first="$REVAMP_NOW_EPOCH" later=$((REVAMP_NOW_EPOCH + 86400)) app_meta
  app_meta="$(jq -cS '{app_through, app_since, holes}' "$state/owner-time-meta.json")"
  # Neither the app database nor the saved app rows can be read.
  echo broken >"$T/home/Library/Application Support/Knowledge/knowledgeC.db"
  echo damaged >"$state/owner-app-time.tsv"
  export REVAMP_NOW_EPOCH="$later"
  run owner_time snapshot --prompts
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == "owner-time: added "*" prompt rows" ]]
  jq -e --argjson t "$later" --argjson old "$first" '.prompts_through == $t and .app_through == $old' \
    "$state/owner-time-meta.json"
  [ "$(jq -cS '{app_through, app_since, holes}' "$state/owner-time-meta.json")" = "$app_meta" ]
  [ "$(cat "$state/owner-app-time.tsv")" = damaged ]
}

@test "owner-time: a first snapshot --prompts makes no app store and no app mark" {
  owner_time_fixture
  owner 'weeks("2026-11-23", 1)'
  rm -rf "$T/home/Library/Application Support/Knowledge"
  run owner_time snapshot --prompts
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  local state="$T/home/.local/state/revamp"
  [ ! -e "$state/owner-app-time.tsv" ]
  [ -s "$state/owner-typed-prompts.tsv" ]
  jq -e '.prompts_through and (has("app_through") | not) and (has("app_since") | not)' "$state/owner-time-meta.json"
}

@test "owner-time: a failed snapshot --prompts keeps both marks" {
  owner_time_fixture
  owner 'weeks("2026-11-23", 1)'
  owner_time snapshot
  local meta="$T/home/.local/state/revamp/owner-time-meta.json" saved
  saved="$(jq -cS '{prompts_through, app_through}' "$meta")"
  export REVAMP_NOW_EPOCH=$((REVAMP_NOW_EPOCH + 86400))
  mv "$T/home/.claude/projects" "$T/away"
  run owner_time snapshot --prompts
  [ "$status" -eq 2 ]
  [[ "$output" == *"the Claude chat folder is missing"* ]]
  [ "$(jq -cS '{prompts_through, app_through}' "$meta")" = "$saved" ]
}

@test "owner-time: snapshot --prompts waits for the same file lock" {
  owner_time_fixture
  owner 'weeks("2026-11-23", 1)'
  mkdir -p "$T/home/.local/state/revamp"
  run python3 -c 'import fcntl, subprocess, sys
with open(sys.argv[2], "w") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    child = subprocess.Popen([sys.argv[1], "snapshot", "--prompts"])
    try:
        child.wait(timeout=3)
        sys.exit("the snapshot did not wait")
    except subprocess.TimeoutExpired:
        pass
sys.exit(child.wait(timeout=60))' "$REAL_DIR/bin/owner-time" "$T/home/.local/state/revamp/owner-time.lock"
  [ "$status" -eq 0 ]
  [[ "$output" == *"prompt rows"* ]]
}

# ------------------------------------------------- upkeep-report (bin/, #1627)

dated_repo() { # path root-date: a fresh repo whose only commit is dated root-date
  rm -rf "$1" "$1.origin.git"; mkdir -p "$1"; git -C "$1" init -q -b main
  GIT_AUTHOR_DATE="$2T12:00:00Z" GIT_COMMITTER_DATE="$2T12:00:00Z" git -C "$1" commit -q --allow-empty -m "feat: start"
}
dated_commit() { # repo date subject [author]: an empty commit on that UTC day
  local who="${4:-fixture}"
  GIT_AUTHOR_NAME="$who" GIT_COMMITTER_NAME="$who" GIT_AUTHOR_DATE="$2T12:00:00Z" GIT_COMMITTER_DATE="$2T12:00:00Z" \
    git -C "$1" commit -q --allow-empty -m "$3"
}
# The four repos start 2026-08-01. The 8 baseline weeks (2026-08-10 to 2026-09-28)
# each get 4 fix commits in agentbrew; the 4 current weeks (2026-10-05 to 2026-10-26)
# each get a fix(revamp), a bot chore, a feat and a docs commit. Cutoff 2026-10-05,
# today 2026-11-04 (from setup).
upkeep_repos() {
  local r i d
  for r in tooling/agentbrew tooling/dotfiles tooling/tasks.md careerbrew; do dated_repo "$T/apps/$r" 2026-08-01; done
  for i in 0 1 2 3 4 5 6 7; do
    d="$(date -j -v+"$((i * 7 + 2))"d -f %F 2026-08-10 +%F)"
    dated_commit "$T/apps/tooling/agentbrew" "$d" "fix: baseline one"
    dated_commit "$T/apps/tooling/agentbrew" "$d" "fix(cli)!: baseline two"
    dated_commit "$T/apps/tooling/dotfiles" "$d" "chore: baseline three"
    dated_commit "$T/apps/careerbrew" "$d" "chore(deps): baseline four"
  done
  for i in 0 1 2 3; do
    d="$(date -j -v+"$((i * 7 + 1))"d -f %F 2026-10-05 +%F)"
    dated_commit "$T/apps/tooling/agentbrew" "$d" "fix(revamp): current"
    dated_commit "$T/apps/tooling/dotfiles" "$d" "chore: bump pins" "github-actions[bot]"
    dated_commit "$T/apps/tooling/tasks.md" "$d" "feat: not upkeep"
    dated_commit "$T/apps/careerbrew" "$d" "docs: not upkeep"
  done
}

# A clock fixed at 2026-12-14 00:30 UTC: Monday in UTC, still Sunday in Toronto.
pin_clock() {
  local real; real="$(command -v date)"
  stub date <<EOF
case "\$*" in
  "+%F" | "-u +%F")
    if "$real" -r 0 >/dev/null 2>&1; then exec "$real" -r 1797208200 "\$@"; else exec "$real" -d @1797208200 "\$@"; fi ;;
esac
exec "$real" "\$@"
EOF
}

@test "upkeep calendar: the default day is the UTC day in Toronto and in UTC" {
  upkeep_repos
  pin_clock
  unset REVAMP_TODAY
  export PATH="$PATH:$REAL_DIR/bin"
  [ "$(TZ=America/Toronto date +%F)" = 2026-12-13 ]
  local zone
  for zone in America/Toronto UTC; do
    TZ="$zone" run upkeep-report --json
    [ "$status" -eq 0 ]
    jq -e '.today == "2026-12-14" and .weeks[-1].start == "2026-12-07"' <<<"$output"
  done
}

@test "upkeep calendar: upkeep-report rejects an impossible REVAMP_TODAY" {
  REVAMP_TODAY=2026-02-30 run "$REAL_DIR/bin/upkeep-report" --json
  [ "$status" -eq 64 ]
  [[ "$output" == *"today is not a date: 2026-02-30"* ]]
}

@test "upkeep calendar: upkeep-report accepts leap day" {
  REVAMP_TODAY=2024-02-29 run "$REAL_DIR/bin/upkeep-report" --json
  [ "$status" -eq 0 ]
  jq -e '.today == "2024-02-29"' <<<"$output"
}

@test "upkeep-report: dated git history gives the report S03 and S04 read, and both pass" {
  upkeep_repos
  export PATH="$PATH:$REAL_DIR/bin"
  run upkeep-report --json
  [ "$status" -eq 0 ]
  jq -e '.first_rule_change == "2026-10-05" and (.weeks | length) == 12
    and .weeks[0].week == "2026-W33" and .weeks[0].start == "2026-08-10" and .weeks[-1].start == "2026-10-26"
    and all(.weeks[]; .complete == true and .self_made == .gross - .bot - .revamp)
    and .weeks[0].gross == 4 and .weeks[0].repos.agentbrew.gross == 2 and .weeks[0].repos.careerbrew.gross == 1
    and .weeks[-1] == (.weeks[-1] | .gross = 2 | .bot = 1 | .revamp = 1 | .self_made = 0)
    and .baseline.weeks == 8 and .baseline.net_per_4w == 16 and .baseline.self_made_per_4w == 16
    and .last_4w == {weeks: 4, gross: 8, bot: 4, revamp: 4, self_made: 0, net: 4}
    and ([.gaps[].column] | index("owner_minutes") != null)
    and ([.gaps[] | select(.column == "owner_jobs") | .reason] | first | test("cannot verify explicit owner requests.*#1633"))
    and ([.gaps[] | select(.column == "ci_runner_minutes") | .reason] | first | test("public repos bill no"))
    and all(.weeks[]; .owner_jobs == null and .ci_runner_minutes == null)' <<<"$output"
  run story_S03; [ "$status" -eq 0 ]
  run story_S04; [ "$status" -eq 0 ]
}

@test "upkeep-report: a re-rooted repo starts the report at its first full week, named as a gap" {
  upkeep_repos
  dated_repo "$T/apps/careerbrew" 2026-09-15
  export PATH="$PATH:$REAL_DIR/bin"
  run upkeep-report --json
  [ "$status" -eq 0 ]
  jq -e '.weeks[0].start == "2026-09-21" and (.weeks | length) == 6
    and ([.gaps[] | select(.column == "weeks") | .reason] | first | test("careerbrew starts 2026-09-15"))' <<<"$output"
  run story_S03
  [ "$status" -eq 1 ]; [[ "$output" == *"baseline needs 8"* ]]
  [[ "$output" == *"weeks gap: no full history before 2026-09-21: careerbrew starts 2026-09-15"* ]]
}

@test "upkeep-report: the history file back-fills a re-rooted repo and never counts a commit twice" {
  upkeep_repos
  # The old history: the same baseline commits plus one dated after the public root.
  mv "$T/apps/careerbrew" "$T/careerbrew-old.git"
  dated_commit "$T/careerbrew-old.git" 2026-10-06 "fix: already in the public history"
  dated_repo "$T/apps/careerbrew" 2026-10-02
  dated_commit "$T/apps/careerbrew" 2026-10-06 "fix: public"
  printf 'repo\tgit_dir\tref\ncareerbrew\t%s\tmain\n' "$T/careerbrew-old.git" >"$T/history.tsv"
  export PATH="$PATH:$REAL_DIR/bin" REVAMP_UPKEEP_HISTORY="$T/history.tsv"
  run upkeep-report --json
  [ "$status" -eq 0 ]
  jq -e '(.weeks | length) == 12 and .weeks[0].repos.careerbrew.gross == 1
    and ([.weeks[] | select(.start == "2026-10-05") | .repos.careerbrew.gross] == [1])
    and ([.gaps[].column] | index("weeks") == null)' <<<"$output"
  printf 'repo\tpath\n' >"$T/history.tsv"
  run upkeep-report --json
  [ "$status" -eq 2 ]; [[ "$output" == *"needs the header"* ]]
}

@test "upkeep-report: agent hours are main-thread tool time; a week before the log starts is null" {
  upkeep_repos
  mkdir -p "$T/perf"
  # Three 20-minute main-thread calls count (1 h). A 30-minute call is human wait;
  # a subagent call and another project do not count.
  { for h in 10 11 12; do printf '{"project":"agentbrew","ts":"2026-10-14T%s:00:00Z","sid":"s","tool":"Bash","ms":1200000,"ok":true,"agent":null}\n' "$h"; done
    printf '{"project":"agentbrew","ts":"2026-10-14T13:00:00Z","sid":"s","tool":"Bash","ms":1800000,"ok":true,"agent":null}\n'
    printf '{"project":"agentbrew","ts":"2026-10-14T14:00:00Z","sid":"s","tool":"Bash","ms":1200000,"ok":true,"agent":"Explore"}\n'
    printf '{"project":"other","ts":"2026-10-14T15:00:00Z","sid":"s","tool":"Bash","ms":1200000,"ok":true,"agent":null}\n'
    printf '{"project":"dotfiles","ts":"2026-10-20T12:00:00Z","sid":"s","tool":"Read","ms":5400000,"ok":true,"agent":null}\n'
    printf '{"project":"dotfiles","ts":"2026-10-20T12:30:00Z","sid":"s","ev":"turn"}\n'
  } >"$T/perf/2026-10.jsonl"
  export PATH="$PATH:$REAL_DIR/bin" REVAMP_PERF_DIR="$T/perf"
  run upkeep-report --json
  [ "$status" -eq 0 ]
  jq -e '[.weeks[] | select(.start == "2026-10-12") | .agent_hours, .repos.agentbrew.agent_hours] == [null, null]
    and [.weeks[] | select(.start == "2026-10-19") | .agent_hours, .repos.agentbrew.agent_hours, .repos.dotfiles.agent_hours] == [0, 0, 0]
    and .weeks[0].agent_hours == null' <<<"$output"
  printf '{"project":"agentbrew","ts":"2026-10-05T00:00:00Z","sid":"s","ev":"turn"}\n' >>"$T/perf/2026-10.jsonl"
  run upkeep-report --json
  jq -e '[.weeks[] | select(.start == "2026-10-12") | .agent_hours, .repos.agentbrew.agent_hours] == [1, 1]' <<<"$output"
}

@test "upkeep-report: agent hours per merge covers eight baseline weeks and the next week" {
  upkeep_repos
  export REVAMP_GH_REPOS="fixture/agentbrew fixture/dotfiles fixture/tasks.md fixture/careerbrew"
  stub gh <<'SH'
[ "$1 $2" = "api graphql" ] || exit 1
[[ "$4" == *'repo:fixture/agentbrew is:pr is:merged merged:2026-08-10..2026-08-16'* ]] || exit 1
[[ "$4" == *'repo:fixture/tasks.md is:pr is:merged merged:2026-10-26..2026-11-01'* ]] || exit 1
cat "$FIX/counts.json"
SH
  mkdir -p "$T/perf"
  jq -n '{data: ([range(4) as $repo | range(12) as $week |
      {key: "r\($repo)w\($week)", value: {issueCount: (if $week == 0 and $repo == 0 then 11 elif $week < 9 then $repo + 1 else 0 end)}}] | from_entries)}' >"$T/counts.json"
  for i in {0..11}; do
    day="$(date -j -v+"$((i * 7))"d -f %F 2026-08-10 +%F)"
    jq -nc --arg day "$day" '{ts: ($day + "T00:00:00Z"), ev: "turn"},
      (range(9) | {ts: ($day + "T01:00:00Z"), project:"agentbrew", ms:1200000})' >>"$T/perf/${day:0:7}.jsonl"
  done

  run "$REAL_DIR/bin/upkeep-report" --json
  [ "$status" -eq 0 ]
  jq -e '.baseline.weeks == 8 and .baseline.agent_hours_per_merge == (24 / 90)
    and (.weeks[0] | .merged_prs == 20 and .agent_hours_per_merge == 0.15 and .repos.agentbrew.agent_hours_per_merge == (3 / 11))
    and (.weeks[1:9] | length == 8 and all(.[]; .agent_hours == 3 and .merged_prs == 10 and .agent_hours_per_merge == 0.3
      and .repos.agentbrew.agent_hours_per_merge == 3))
    and (.weeks[9:] | all(.[]; .merged_prs == 0 and .agent_hours_per_merge == null))' <<<"$output"

  jq -e '.weeks[2].repos.dotfiles | .merged_prs == 2 and .agent_hours_per_merge == null' <<<"$output"

  # A week with a turn and merged PRs has no effort evidence without tool rows.
  jq -c 'select(.ts[:10] != "2026-08-24" or has("ev"))' "$T/perf/2026-08.jsonl" >"$T/perf-filtered"
  mv "$T/perf-filtered" "$T/perf/2026-08.jsonl"
  run "$REAL_DIR/bin/upkeep-report" --json
  [ "$status" -eq 0 ]
  jq -e '.baseline.agent_hours_per_merge == null and
    (.weeks[2] | .merged_prs == 10 and .agent_hours_per_merge == null)' <<<"$output"
  run "$REAL_DIR/bin/upkeep-report"
  [ "$status" -eq 0 ]
  [[ "$(awk '/2026-08-24/ && /W35/' <<<"$output")" == *"not measured"* ]]

  jq 'del(.data.r0w0) | .data.r0w1.issueCount = -1' "$T/counts.json" >"$T/incomplete.json"
  mv "$T/incomplete.json" "$T/counts.json"
  run "$REAL_DIR/bin/upkeep-report" --json
  [ "$status" -eq 0 ]
  jq -e '(.weeks[:2] | all(.[]; .agent_hours == 3 and .merged_prs == null and .agent_hours_per_merge == null))
    and .baseline.agent_hours_per_merge == null and ([.gaps[].column] | index("merged_prs") != null)' <<<"$output"

  rm "$T/perf/"*.jsonl
  run "$REAL_DIR/bin/upkeep-report" --json
  [ "$status" -eq 0 ]
  jq -e '.weeks[2] | .agent_hours == null and .merged_prs == 10 and .agent_hours_per_merge == null' <<<"$output"
}

dated_file_commit() { # repo date subject path [author]: a commit on that UTC day that adds one file
  local who="${5:-fixture}"
  mkdir -p "$(dirname "$1/$4")"; echo "$2 $3" >>"$1/$4"; git -C "$1" add "$4"
  GIT_AUTHOR_NAME="$who" GIT_COMMITTER_NAME="$who" GIT_AUTHOR_DATE="$2T12:00:00Z" GIT_COMMITTER_DATE="$2T12:00:00Z" \
    git -C "$1" commit -q -m "$3"
}
# Eight weeks since the 2026-10-05 change: 2026-10-12 to 2026-11-30, today 2026-12-07.
sync_time_rows() { # kind minutes: one row a week for those 8 weeks
  local d
  for d in 2026-10-13 2026-10-20 2026-10-27 2026-11-03 2026-11-10 2026-11-17 2026-11-24 2026-12-01; do printf '%s\t%s\t%s\n' "$d" "$1" "$2"; done
}
# Most callers pipe rows in, so this runs in a subshell and cannot export: each
# test that uses it sets REVAMP_SYNC_ENGINE_TIME="$T/sync-time.tsv" itself.
sync_time_receipt() { { printf 'date\tkind\tminutes\n'; cat; } >"$T/sync-time.tsv"; }

@test "upkeep-report sync engine: only non-bot upkeep commits on the sync paths count, and gross counts each once (#1631)" {
  upkeep_repos
  ab="$T/apps/tooling/agentbrew"
  dated_file_commit "$ab" 2026-10-14 "fix(sync): one" src/sync/rules-sync.ts
  dated_file_commit "$ab" 2026-10-15 "chore: two" src/sync/mcp-sync.ts
  dated_file_commit "$ab" 2026-10-15 "chore: bot" src/sync/pins.ts "github-actions[bot]"
  dated_file_commit "$ab" 2026-10-16 "feat: not upkeep" src/sync/new-sync.ts
  dated_file_commit "$ab" 2026-10-16 "fix: other path" src/cli.ts
  dated_file_commit "$T/apps/careerbrew" 2026-10-14 "fix: same path, other repo" src/sync/x.ts
  export PATH="$PATH:$REAL_DIR/bin"
  run upkeep-report --json
  [ "$status" -eq 0 ]
  jq -e '[.weeks[] | select(.start == "2026-10-12") | .sync_engine.upkeep_commits, .repos.agentbrew.gross] == [2, 5]
    and ([.weeks[] | select(.start != "2026-10-12") | .sync_engine.upkeep_commits] | add) == 0
    and .sync_engine.paths == ["src/sync"]' <<<"$output"
  REVAMP_SYNC_ENGINE_PATHS="src/cli.ts src/sync/pins.ts" run upkeep-report --json
  jq -e '[.weeks[] | select(.start == "2026-10-12") | .sync_engine.upkeep_commits] == [1] and .sync_engine.paths == ["src/cli.ts", "src/sync/pins.ts"]' <<<"$output"
}

@test "upkeep-report sync engine: no receipt is null and a named gap, never 0 minutes (#1631)" {
  upkeep_repos
  export PATH="$PATH:$REAL_DIR/bin" REVAMP_SYNC_ENGINE_TIME="$T/missing.tsv" REVAMP_TODAY=2026-12-07
  run upkeep-report --json
  [ "$status" -eq 0 ]
  jq -e 'all(.weeks[]; .sync_engine.owner_minutes == null and .sync_engine.apm_watch_minutes == null)
    and .sync_engine.verdict == "incomplete" and .sync_engine.owner_minutes_mean == null
    and ([.gaps[] | select(.column == "sync_engine_owner_minutes") | .reason] | first | test("#2059"))' <<<"$output"
}

@test "upkeep-report sync engine: the verdict is success under 15, pivot over 45, else hold (#1631)" {
  upkeep_repos
  export PATH="$PATH:$REAL_DIR/bin" REVAMP_TODAY=2026-12-07 REVAMP_SYNC_ENGINE_TIME="$T/sync-time.tsv"
  for case in "14.5:success" "15:hold" "45:hold" "45.5:pivot"; do
    { sync_time_rows sync_engine "${case%%:*}"; sync_time_rows apm_watch 10; } | sync_time_receipt
    run upkeep-report --json
    [ "$status" -eq 0 ]
    jq -e --arg v "${case##*:}" --argjson m "${case%%:*}" '.sync_engine.verdict == $v and .sync_engine.owner_minutes_mean == $m
      and .sync_engine.apm_watch_minutes_mean == 10 and .sync_engine.reason == null
      and ([.gaps[].column] | index("sync_engine_owner_minutes") == null)' <<<"$output"
  done
}

@test "upkeep-report sync engine: one missing week, or a week before the rule change, keeps the verdict incomplete (#1631)" {
  upkeep_repos
  export PATH="$PATH:$REAL_DIR/bin" REVAMP_TODAY=2026-12-07 REVAMP_SYNC_ENGINE_TIME="$T/sync-time.tsv"
  # The first row is in week 2 of the window: week 1 is before the log starts, so null.
  sync_time_rows sync_engine 5 | tail -n +2 | sync_time_receipt
  run upkeep-report --json
  jq -e '.weeks[-8].sync_engine.owner_minutes == null and .weeks[-7].sync_engine.owner_minutes == 5
    and .sync_engine.verdict == "incomplete" and (.sync_engine.reason | test("missing"))' <<<"$output"
  # Only 7 weeks have passed since the change: the latest 8 reach back before it.
  sync_time_rows sync_engine 5 | sync_time_receipt
  REVAMP_TODAY=2026-11-23 run upkeep-report --json
  jq -e '.sync_engine.verdict == "incomplete" and (.sync_engine.reason | test("on or after the first rule change"))' <<<"$output"
}

@test "upkeep-report sync engine: a missing week inside the 8 is null, never 0, and the reason names it (#1631)" {
  upkeep_repos
  export PATH="$PATH:$REAL_DIR/bin" REVAMP_TODAY=2026-12-07 REVAMP_SYNC_ENGINE_TIME="$T/sync-time.tsv"
  # Week 4 (2026-11-02) has no row; the weeks before and after it do.
  sync_time_rows sync_engine 5 | grep -v '^2026-11-03' | sync_time_receipt
  run upkeep-report --json
  [ "$status" -eq 0 ]
  jq -e '.weeks[-5].start == "2026-11-02" and .weeks[-5].sync_engine.owner_minutes == null
    and .sync_engine.verdict == "incomplete" and .sync_engine.owner_minutes_mean == null
    and (.sync_engine.reason | endswith("week(s) from 2026-11-02"))' <<<"$output"
  # An explicit 0 row is a real zero.
  printf '2026-11-03\tsync_engine\t0\n' >>"$T/sync-time.tsv"
  run upkeep-report --json
  jq -e '.weeks[-5].sync_engine.owner_minutes == 0 and .sync_engine.verdict == "success"
    and .sync_engine.owner_minutes_mean == 4.4' <<<"$output"
}

@test "upkeep-report sync engine: a bad receipt fails the report instead of reading as 0 minutes (#1631)" {
  upkeep_repos
  export PATH="$PATH:$REAL_DIR/bin" REVAMP_TODAY=2026-12-07 REVAMP_SYNC_ENGINE_TIME="$T/sync-time.tsv"
  printf 'when\tkind\tminutes\n' >"$T/sync-time.tsv"
  run upkeep-report --json
  [ "$status" -eq 2 ]; [[ "$output" == *"needs the header date<TAB>kind<TAB>minutes"* ]]
  for row in "2026-02-30\tsync_engine\t5" "2026-10-13\tother\t5" "2026-10-13\tsync_engine\tfive" "2026-10-13\tsync_engine\t-5" "2026-10-13\tsync_engine"; do
    printf "date\tkind\tminutes\n$row\n" >"$T/sync-time.tsv"
    run upkeep-report --json
    [ "$status" -eq 2 ] || { echo "row accepted: $row"; return 1; }
    [[ "$output" == *"has a row that is not a real date"* ]]
  done
}

@test "upkeep-report sync engine: the table names the verdict and the minutes (#1631)" {
  upkeep_repos
  export PATH="$PATH:$REAL_DIR/bin" REVAMP_TODAY=2026-12-07 REVAMP_SYNC_ENGINE_TIME="$T/sync-time.tsv"
  { sync_time_rows sync_engine 10; sync_time_rows apm_watch 20; } | sync_time_receipt
  run upkeep-report
  [ "$status" -eq 0 ]
  [[ "$output" == *"sync_commits"* ]]
  [[ "$output" == *"Sync engine (#1631), latest 8 weeks: success; owner minutes a week 10 (success under 15, pivot over 45), apm release reading 20, upkeep commits 0."* ]]
}

@test "upkeep-report --ci: wall minutes per week from the run list; a list at its limit fails" {
  upkeep_repos
  stub gh <<'SH'
[ "$1 $2" = "run list" ] || exit 1
echo '[{"startedAt":"2026-10-27T10:00:00Z","updatedAt":"2026-10-27T10:30:00Z","status":"completed"},
       {"startedAt":"2026-10-27T11:00:00Z","updatedAt":"2026-10-27T11:15:00Z","status":"completed"},
       {"startedAt":"2026-10-27T12:00:00Z","updatedAt":"2026-10-27T13:00:00Z","status":"in_progress"}]'
SH
  export PATH="$PATH:$REAL_DIR/bin"
  run upkeep-report --json
  jq -e 'all(.weeks[]; .ci_wall_minutes == null) and ([.gaps[].column] | index("ci_wall_minutes") != null)' <<<"$output"
  run upkeep-report --json --ci
  [ "$status" -eq 0 ]
  # The fixture GitHub repo "one" has no local repo, so only the week total holds it.
  jq -e '.weeks[-1].ci_wall_minutes == 45 and .weeks[0].ci_wall_minutes == 0' <<<"$output"
  REVAMP_UPKEEP_CI_LIMIT=3 run upkeep-report --json --ci
  [ "$status" -eq 2 ]; [[ "$output" == *"may be cut off"* ]]
}

@test "upkeep-report: a missing repo or a bad argument prints no report" {
  rm -rf "$T/apps/tooling/tasks.md"
  export PATH="$PATH:$REAL_DIR/bin"
  run bash -c 'upkeep-report --json 2>/dev/null'
  [ "$status" -eq 2 ]; [ -z "$output" ]
  run upkeep-report --json
  [[ "$output" == *"repo not found"* ]]
  run upkeep-report --weeks 0
  [ "$status" -eq 64 ]
  run upkeep-report --help
  [ "$status" -eq 0 ]
  [[ "$output" == *"standard runners bill nothing"*"64 bad argument. Missing GitHub merge counts appear under gaps." ]]
}

@test "upkeep-report: the table names the baseline, the last 4 weeks and the gaps" {
  upkeep_repos
  export PATH="$PATH:$REAL_DIR/bin"
  run upkeep-report
  [ "$status" -eq 0 ]
  [[ "$output" == *"2026-W44"*"2026-10-26"* ]]
  [[ "$output" == *"Baseline (8 weeks before the first rule change): self-made 16 and net 16 per 4 weeks."* ]]
  [[ "$output" == *"Last 4 weeks: self-made 0, revamp 4, bot 4, net 4"* ]]
  [[ "$output" == *"Gaps: owner_minutes"* ]]
}

@test "metrics: run.sh and metrics.sh find the shipped upkeep report when none is on PATH" {
  upkeep_repos
  metrics_fixture
  REVAMP_GAUGES='upkeep_baseline_weeks|S03|weeks|up|8' run_metrics --dry-run
  [ "$status" -eq 0 ]
  jq -e -s '[.[] | select(.properties.name == "upkeep_baseline_weeks")][0].properties | .readable == true and .value == 8' "$M/events.jsonl"
  grep -q 'PATH="$PATH:$here/bin"' "$REAL_DIR/run.sh"
}

# --------------------------------------------------------------------- S05

PR_HEAD=abc1234ff0123456789abcdef0123456789abcde
reviewed_pr() { # [jq edit]: one merged PR that passes the S05 rule, in $T/gh-prs.json
  rm -f "$REVAMP_HOME/.cache/agentbrew/s05-review/fixture+one/"*.json
  jq -n --arg h "$PR_HEAD" '[{number: 7, title: "fix: thing", author: {is_bot: false},
    createdAt: "2026-11-01T00:00:00Z", mergedAt: "2026-11-01T01:00:00Z", body: "", headRefOid: $h,
    closingIssuesReferences: [{number: 12, url: "https://github.com/fixture/one/issues/12"}],
    comments: [{author: {login: "fixture"}, body: "PR-REVIEW v1\nHead: \($h)\nReviewer: model, fresh context\nReview id: a\nVerdict: approve\nRisk: normal\n\nNo findings."}],
    files: [{path: "src/status.ts"}], changedFiles: 1,
    statusCheckRollup: [{conclusion: "SUCCESS"}, {conclusion: "SKIPPED"}]}]' | jq "${1:-.}" >"$T/gh-prs.json"
  local pr n
  while read -r pr; do
    n="$(jq -r .number <<<"$pr")"
    jq '[.files[]? | {filename: .path}]' <<<"$pr" >"$T/rest-$n.json"
  done < <(jq -c '.[]' "$T/gh-prs.json")
}

@test "S05 positive: a written task, green checks and one saved review of the merged head" {
  reviewed_pr; stub_gh
  run story_S05
  [ "$status" -eq 0 ]
}

@test "S05 window: the 14 days count back from the UTC day of the story checks" {
  reviewed_pr; stub_gh
  TODAY=2026-11-04
  run story_S05
  [ "$status" -eq 0 ]
  [ "$(cat "$T/gh-search")" = 2026-10-21T00:00:00Z ]
}

@test "S05 searches and reads only PRs merged after the locked activation time" {
  reviewed_pr '. + [.[0] + {number: 8, mergedAt: "2026-11-01T00:59:59Z", comments: []}]'
  stub_gh
  printf 'change\tdate\njudge_gate_active\t2026-11-01T01:00:00Z\n' >"$REVAMP_ROLLOUT"
  run story_S05
  [ "$status" -eq 0 ]
  [ "$(cat "$T/gh-search")" = 2026-11-01T01:00:00Z ]
  [ "$(cat "$T/gh-views")" = 7 ]
}

@test "S05 red: the first PR that breaks the rule is named with the missing part" {
  stub_gh
  reviewed_pr '. + [.[0] + {number: 8, comments: []}]'
  run story_S05; [ "$status" -eq 1 ]; [[ "$output" == *"fixture/one#8: no review of the merged head"* ]]
  reviewed_pr '.[0].closingIssuesReferences = []'
  run story_S05; [ "$status" -eq 1 ]; [[ "$output" == *"#7: closes no issue in fixture/one"* ]]
  reviewed_pr '.[0].statusCheckRollup = [{conclusion: "TIMED_OUT"}]'
  run story_S05; [ "$status" -eq 1 ]; [[ "$output" == *"#7: a check did not pass"* ]]
  reviewed_pr '.[0].files = [{path: "hooks/checks/x.sh"}]'
  run story_S05; [ "$status" -eq 1 ]; [[ "$output" == *"needs two reviews"* ]]
}

@test "S05 cohort: bot and older PRs are not counted, and no counted PR is incomplete" {
  stub_gh
  reviewed_pr '. + [.[0] + {number: 8, comments: [], author: {is_bot: true}}, .[0] + {number: 9, comments: [], mergedAt: "2026-10-01T11:59:59Z"}]'
  run story_S05; [ "$status" -eq 0 ]; [[ "$output" == *"#8: opened by a bot, not counted"* ]]
  reviewed_pr 'map(.author.is_bot = true)'
  run story_S05; [ "$status" -eq 2 ]; [[ "$output" == *"no PR merged since the review rule went on"* ]]
  printf 'change\tdate\nfirst_rule_change\t2026-10-05\njudge_gate_active\t-\n' >"$REVAMP_ROLLOUT"
  run story_S05; [ "$status" -eq 2 ]; [[ "$output" == *"review rule is not on yet"* ]]
}

@test "S05 is incomplete until 7 days after activation, but red on a break at once" {
  stub_gh; reviewed_pr
  printf 'change\tdate\njudge_gate_active\t2026-10-26T12:00:00Z\n' >"$REVAMP_ROLLOUT"
  STORY_NOW="$(jq -n '"2026-11-02T11:00:00Z" | fromdate')"
  run story_S05; [ "$status" -eq 2 ]; [[ "$output" == *"S05 needs 7"* ]]
  reviewed_pr '.[0].comments = []'
  run story_S05; [ "$status" -eq 1 ]
}

@test "S05 unavailable evidence: a failed GitHub read is incomplete" {
  reviewed_pr; stub_gh; export GH_FAIL=1
  run story_S05
  [ "$status" -eq 2 ]
}

@test "S05 unavailable evidence: a PR list without changed files is incomplete, never judged" {
  reviewed_pr 'map(del(.changedFiles))'; stub_gh
  run story_S05
  [ "$status" -eq 2 ]; [[ "$output" == *"No changed files read"* ]]
}

@test "S05 query size: merged-PR reads stay under the GitHub node limit (#1779)" {
  # gh pr list --json commits also reads 100 authors a commit: 1,000,000 nodes a page
  [[ ",$MERGED_PR_FIELDS," != *",commits,"* ]]
  stub_gh
  run gh pr list -R fixture/one --json number,commits
  [ "$status" -eq 1 ]; [[ "$output" == *"maximum limit of 500,000"* ]]
}

@test "S05 busy search splits a capped total and judges all 1413 PRs once" {
  stub_gh
  local since=2027-01-04T05:00:00Z until=2027-01-18T04:59:59Z
  jq -nc --arg h "$PR_HEAD" --arg early "$since" --arg late "$until" '
    [range(1; 1414) | {number: ., headRefOid: $h, mergedAt: (if . <= 707 then $early else $late end)}]
  ' >"$T/gh-prs.json"
  GH_FAST_HEAD="$PR_HEAD" run node "$REAL_DIR/pr-review.mjs" check-merged fixture/one "$since" "$until"
  [ "$status" -eq 0 ]
  jq -e 'length == 1413 and ([.[].number] | sort) == [range(1; 1414)]
    and all(.[]; .bot == false and .task == null and .checks == null and .review == null)' <<<"$output"
  [ "$(wc -l <"$T/gh-views")" -eq 1413 ]
  [ "$(wc -l <"$T/gh-pages")" -eq 17 ]

  GH_SEARCH_CASE=lost-split-row run node "$REAL_DIR/pr-review.mjs" check-merged fixture/one "$since" "$until"
  [ "$status" -eq 1 ]; [[ "$output" == *"split ranges lost or changed a search row"* ]]
  [ "$(wc -l <"$T/gh-views")" -eq 1413 ]
}

@test "S05 hostile search refuses partial data, duplicate rows, and corrupt cursors before reading PRs" {
  jq -nc --arg h "$PR_HEAD" '[range(1; 402) | {number: ., headRefOid: $h, mergedAt: "2026-11-01T01:00:00Z"}]' >"$T/gh-prs.json"
  stub_gh
  local mode calls
  for mode in short duplicate count outside errors api-failure cycle newline missing-cursor; do
    case "$mode" in
      short|duplicate|count) calls=2 ;;
      cycle) calls=3 ;;
      *) calls=1 ;;
    esac
    : >"$T/gh-pages"
    GH_SEARCH_CASE="$mode" run story_S05
    [ "$status" -eq 2 ]
    [ "$(wc -l <"$T/gh-pages")" -eq "$calls" ]
    [ ! -e "$T/gh-views" ]
  done
}

@test "S05 refuses a capped second and does not read PR details" {
  jq -nc --arg h "$PR_HEAD" '[range(1; 1001) | {number: ., headRefOid: $h, mergedAt: "2026-11-01T01:00:00Z"}]' >"$T/gh-prs.json"
  stub_gh
  run node "$REAL_DIR/pr-review.mjs" check-merged fixture/one 2026-11-01T01:00:00Z 2026-11-01T01:00:00Z
  [ "$status" -eq 1 ]; [[ "$output" == *"cap reached in one second"* ]]
  [ "$(wc -l <"$T/gh-pages")" -eq 1 ]
  [ ! -e "$T/gh-views" ]
}

@test "S05 unavailable evidence: no gh is incomplete" {
  run story_S05
  [ "$status" -eq 2 ]
}

# --------------------------------------------------------------------- S06

issue_body() { jq -n --arg b "$1" '[{number: 3, body: $b}]' >"$T/gh-issues.json"; }
FULL_ISSUE=$'**Hypothesis**: faster\n**Measurement**: bench\n**Success**: 10ms\n**Pivot**: 30ms\n**Anchor**: PR 1'

@test "S06 list reports each missing field with its repo and issue, without a sample limit" {
  stub_gh
  jq -n --arg good "$FULL_ISSUE" '[{number:1,body:$good},{number:2,body:null},{number:3,body:"### Pivot\n\nuse another method"}]' >"$T/gh-issues.json"
  export REVAMP_GH_REPOS="fixture/one fixture/two"
  run bash "$REAL_DIR/list-task-gaps.sh"
  [ "$status" -eq 0 ]
  [ "${#lines[@]}" -eq 18 ]
  [[ "$output" == *"fixture/one#2 Pivot"* && "$output" == *"fixture/two#3 Anchor"* ]]
  [[ "$output" != *"#1 "* && "$output" != *"#3 Pivot"* ]]
}

@test "S06 list fails on a truncated or unavailable queue" {
  stub_gh; issue_body "$FULL_ISSUE"
  REVAMP_GH_LIMIT=1 run bash "$REAL_DIR/list-task-gaps.sh"
  [ "$status" -eq 2 ]
  GH_FAIL=1 run bash "$REAL_DIR/list-task-gaps.sh"
  [ "$status" -eq 2 ]
}

@test "S06 positive: five filled fields, no TASKS.md and a native check pass" {
  issue_body "$FULL_ISSUE"; stub_gh; stub_tasks_md smart
  run story_S06
  [ "$status" -eq 0 ]
}

@test "S06 false success: five empty field headings are red" {
  issue_body $'**Hypothesis**:\n**Measurement**:\n**Success**:\n**Pivot**:\n**Anchor**:'; stub_gh; stub tasks-md <<<'exit 0'
  run story_S06
  [ "$status" -eq 1 ]; [[ "$output" == *"#3"* ]]
}

@test "S06 false success: an Issue Form field left as _No response_ is red" {
  issue_body $'### Hypothesis\n\nx\n\n### Measurement\n\n_No response_\n\n### Success\n\ny\n\n### Pivot\n\nz\n\n### Anchor\n\nw'
  stub_gh; stub tasks-md <<<'exit 0'
  run story_S06
  [ "$status" -eq 1 ]; [[ "$output" == *"Measurement"* ]]
}

@test "S06 unavailable evidence: a failed issue read is incomplete" {
  issue_body "$FULL_ISSUE"; stub_gh; export GH_FAIL=1
  run story_S06
  [ "$status" -eq 2 ]
}

@test "S06 false success: a tracked TASKS.md is red" {
  commit_files "$T/apps/tooling/dotfiles" TASKS.md
  run story_S06
  [ "$status" -eq 1 ]
}

# --------------------------------------------------------------------- S07

publish_app() { # repo [changed path]
  if [ -n "${2:-}" ]; then
    git -C "$1" add -- "$2"
    git -C "$1" commit -qm configure
  fi
  git -C "$1" push -q origin main
  git -C "$1.origin.git" symbolic-ref HEAD refs/heads/main
}

app_on_issues() { # app: its TASKS.md (two open tasks, one done) moved to issues #21 and #22
  local r="$T/apps/$1" rev
  rm -rf "$r" "$r.origin.git"
  mkrepo "$r"
  printf '# Tasks\n\n- [ ] add export\n- [x] old done task\n' >"$r/TASKS.md"
  git -C "$r" add TASKS.md; git -C "$r" commit -qm 'first task'
  echo '- [ ] fix login' >>"$r/TASKS.md"
  git -C "$r" add -A; git -C "$r" commit -qm tasks; rev="$(git -C "$r" rev-parse --short HEAD)"
  if [ "${2:-}" = pointer ]; then
    printf '# Tasks\n\nUse GitHub Issues.\n' >"$r/TASKS.md"
  else
    git -C "$r" rm -q TASKS.md
  fi
  printf 'task_backend: github-issues\n' >"$r/Agentfile.yaml"
  git -C "$r" add -A; git -C "$r" commit -qm backend
  publish_app "$r"
  printf 'app\tsrc_rev\ttask\tissue\n%s\t%s\tadd export\t21\n%s\t%s\tfix login\t22\n' "$1" "$rev" "$1" "$rev" >"$REVAMP_LOCAL_TASK_MIGRATION"
  jq -n --arg b "$FULL_ISSUE" '[{number: 21, title: "add export", body: $b}, {number: 22, title: "fix login", body: $b}, {number: 5, body: ""}]' >"$T/gh-issues.json"
  stub_gh
  seal_rows
}
migration_edit() { # awk program applied to the migration record
  awk -F'\t' -v OFS='\t' "$1" "$REVAMP_LOCAL_TASK_MIGRATION" >"$T/m2" && mv "$T/m2" "$REVAMP_LOCAL_TASK_MIGRATION"
  seal_rows "${2:-app1}"
}

seal_rows() {
  local count hash
  count="$(tail -n +2 "$REVAMP_LOCAL_TASK_MIGRATION" | awk 'END {print NR}')"
  hash="$(tail -n +2 "$REVAMP_LOCAL_TASK_MIGRATION" | LC_ALL=C sort | shasum -a 256 | cut -d' ' -f1)"
  printf 'app\tcount\tsha256\n%s\t%s\t%s\n' "${1:-app1}" "$count" "$hash" >"$REVAMP_TASK_MIGRATION"
}

@test "S07 tracked record contains only app names, counts and digests" {
  awk -F'\t' '
    NR == 1 { if ($0 != "app\tcount\tsha256") exit 1; next }
    NF != 3 || $1 !~ /^(comic-studio|sidequest|cashcast|cashcast-public)$/ || seen[$1]++ ||
      $2 !~ /^[1-9][0-9]*$/ || length($3) != 64 || $3 !~ /^[0-9a-f]+$/ { exit 1 }
    END { if (NR != 5) exit 1 }
  ' "$REAL_DIR/data/task-migration.tsv"
}

@test "S07 looks up cashcast tasks only in the private repo" {
  app_on_issues app1
  export REVAMP_CASHCAST_PRIVATE="$T/apps/app1"
  TASKS_APPS=(cashcast)
  sed -i.bak 's/^app1/cashcast/' "$REVAMP_LOCAL_TASK_MIGRATION"
  seal_rows
  sed -i.bak 's/^app1/cashcast/' "$REVAMP_TASK_MIGRATION"
  stub gh <<'SH'
case "$*" in
  *" -R fixture/cashcast-private "*) cat "$FIX/gh-issues.json" ;;
  *) exit 1 ;;
esac
SH
  run story_S07
  [ "$status" -eq 0 ]
}

public_cashcast_migration() {
  app_on_issues app1 pointer
  export REVAMP_CASHCAST_PUBLIC="$T/apps/app1"
  export REVAMP_TASKS_APPS=cashcast-public
  TASKS_APPS=(cashcast-public)
  migration_edit 'NR > 1 { $1 = "cashcast-public" } NR == 3 { $5 = "neutral" } { print }' cashcast-public
  jq '.[1].title = "Neutral issue title"' "$T/gh-issues.json" >"$T/issues"
  mv "$T/issues" "$T/gh-issues.json"
  stub gh <<'SH'
case "$*" in
  *" -R fixture/cashcast "*) cat "$FIX/gh-issues.json" ;;
  *) exit 1 ;;
esac
SH
}

@test "S07 public cashcast accepts the pointer and the sealed neutral-title row" {
  public_cashcast_migration
  printf '\nA newer pointer edit.\n' >>"$REVAMP_CASHCAST_PUBLIC/TASKS.md"
  publish_app "$REVAMP_CASHCAST_PUBLIC" TASKS.md
  run story_S07
  [ "$status" -eq 0 ]; [[ "$output" == *"1 neutral-title row"* && "$output" != *"fix login"* ]]
  jq '.[1].body = ""' "$T/gh-issues.json" >"$T/issues"
  mv "$T/issues" "$T/gh-issues.json"
  run story_S07
  [ "$status" -eq 1 ]; [[ "$output" == *"#22 Hypothesis"* ]]

  metrics_fixture
  REVAMP_GAUGES="$(shipped_gauge apps_on_issues)" run_metrics --dry-run
  gauge apps_on_issues | jq -e '.readable and .value == 1 and .target == 4'
}

@test "S07 public cashcast rejects a lost task or missing issue even with a valid seal" {
  public_cashcast_migration
  migration_edit 'NR != 3' cashcast-public
  run story_S07
  [ "$status" -eq 1 ]; [[ "$output" == *"lost 1 of 2"* ]]
  public_cashcast_migration
  migration_edit 'NR == 3 { $4 = 99 } { print }' cashcast-public
  run story_S07
  [ "$status" -eq 1 ]; [[ "$output" == *"#99 does not exist"* ]]
}

@test "S07 public cashcast rejects every open task bullet" {
  public_cashcast_migration
  local repo="$REVAMP_CASHCAST_PUBLIC" bullet
  for bullet in '* [ ]' '+ [ ]' '  - [ ]' '- [ ]'; do
    printf '%s synthetic private task\n' "$bullet" >>"$repo/TASKS.md"
    publish_app "$repo" TASKS.md
    run story_S07
    [ "$status" -eq 1 ]; [[ "$output" == *"open task"* && "$output" != *"synthetic private task"* ]]
    git -C "$repo" show HEAD^:TASKS.md >"$repo/TASKS.md"
    publish_app "$repo" TASKS.md
  done
}

@test "S07 public cashcast uses the sealed source after a pointer cleanup" {
  public_cashcast_migration
  local repo="$REVAMP_CASHCAST_PUBLIC"
  printf '%s\n' '- [ ] synthetic stray task' >>"$repo/TASKS.md"
  publish_app "$repo" TASKS.md
  git -C "$repo" show HEAD^:TASKS.md >"$repo/TASKS.md"
  publish_app "$repo" TASKS.md
  run story_S07
  [ "$status" -eq 0 ]
}

@test "S07 public cashcast rejects an unmarked title mismatch" {
  public_cashcast_migration
  migration_edit 'NR == 3 { NF = 4 } { print }' cashcast-public
  run story_S07
  [ "$status" -eq 1 ]; [[ "$output" == *"differs from issue #22"* && "$output" != *"fix login"* ]]
}

@test "S07 story and both gauges reject tampering without printing private titles" {
  metrics_fixture
  app_on_issues app1
  sed -i.bak 's/add export/private canary/' "$REVAMP_LOCAL_TASK_MIGRATION"
  run story_S07
  [ "$status" -eq 1 ]; [[ "$output" == *"digest"* && "$output" != *canary* ]]
  REVAMP_GAUGES='apps_on_issues|S07|apps|up|3
apps_with_npm_tasks_md|S07|apps|down|0' run_metrics --dry-run
  gauge apps_on_issues | jq -e '.readable == false'
  gauge apps_with_npm_tasks_md | jq -e '.readable == false'
  run grep -q canary "$M/events.jsonl"
  [ "$status" -eq 1 ]
  rm "$REVAMP_LOCAL_TASK_MIGRATION"
  run story_S07
  [ "$status" -eq 2 ]
}

@test "S07 binds the count and digest to sorted rows for this app only" {
  app_on_issues app1
  awk 'NR==1; NR==2 {r=$0} NR==3 {print; print r}' "$REVAMP_LOCAL_TASK_MIGRATION" >"$T/reversed"
  printf 'other\tdeadbee\tother task\t1\n' >>"$T/reversed"
  mv "$T/reversed" "$REVAMP_LOCAL_TASK_MIGRATION"
  run story_S07
  [ "$status" -eq 0 ]
  sed -i.bak 's/app1.2./app1	3	/' "$REVAMP_TASK_MIGRATION"
  run story_S07
  [ "$status" -eq 1 ]; [[ "$output" == *count* ]]
}

@test "S07 npm gauge finds nested packages and accepts repos without package.json" {
  metrics_fixture
  app_on_issues app1
  mkrepo "$T/apps/other"
  publish_app "$T/apps/other"
  mkdir -p "$T/apps/app1/web"
  echo '{"dependencies":{"@tasks-md/cli":"*"}}' >"$T/apps/app1/web/package.json"
  publish_app "$T/apps/app1" web/package.json
  REVAMP_TASKS_APPS="app1 other" REVAMP_GAUGES='apps_with_npm_tasks_md|S07|apps|down|0' run_metrics --dry-run
  gauge apps_with_npm_tasks_md | jq -e '.readable and .value == 1'
  run story_S07
  [ "$status" -eq 1 ]; [[ "$output" == *"npm tasks.md"* ]]
}

@test "task migration keeps every task: a stale source that omits the final task is red" {
  app_on_issues app1
  local old
  old="$(git -C "$T/apps/app1" rev-parse HEAD~2)"
  migration_edit "NR == 2 { \$2 = \"$old\" } NR != 3"
  run story_S07
  [ "$status" -eq 1 ]; [[ "$output" == *"before removal"* ]]
}

@test "task migration keeps every task: an unrelated closed destination is red" {
  app_on_issues app1
  jq '.[1] += {title: "unrelated task", state: "CLOSED"}' "$T/gh-issues.json" >"$T/issues"
  mv "$T/issues" "$T/gh-issues.json"
  run story_S07
  [ "$status" -eq 1 ]; [[ "$output" == *"#22"* ]]
}

@test "task migration keeps every task: a missing final row is red" {
  app_on_issues app1; migration_edit 'NR != 3'
  run story_S07
  [ "$status" -eq 1 ]; [[ "$output" == *"lost 1 of 2"* ]]
}

@test "task migration keeps every task: complete rows with the checked-in header are green" {
  app_on_issues app1
  { head -1 "$REAL_DIR/data/task-migration.tsv"; tail -n +2 "$REVAMP_TASK_MIGRATION"; } >"$T/record"
  mv "$T/record" "$REVAMP_TASK_MIGRATION"
  run story_S07
  [ "$status" -eq 0 ]
}

@test "S07 default branch has migrated while a feature branch still tracks TASKS.md" {
  metrics_fixture
  app_on_issues app1
  local r="$T/apps/app1" before
  git -C "$r" checkout -qb feature HEAD^
  echo 'npx tasks-md' >>"$r/README.md"
  git -C "$r" add README.md
  echo 'dirty' >>"$r/TASKS.md"
  before="$(git -C "$r" status --porcelain=v1 -b)"
  run story_S07
  [ "$status" -eq 0 ]
  REVAMP_GAUGES='apps_on_issues|S07|apps|up|3
apps_with_npm_tasks_md|S07|apps|down|0' run_metrics --dry-run
  gauge apps_on_issues | jq -e '.readable and .value == 1'
  gauge apps_with_npm_tasks_md | jq -e '.readable and .value == 0'
  [ "$(git -C "$r" status --porcelain=v1 -b)" = "$before" ]
  [ "$(tail -1 "$r/TASKS.md")" = dirty ]
}

@test "S07 default branch still tracks TASKS.md despite a migrated checkout and stale origin/HEAD" {
  app_on_issues app1
  local r="$T/apps/app1"
  git -C "$r" remote set-head origin main
  git -C "$r" push -q origin HEAD^:refs/heads/stable
  git -C "$r.origin.git" symbolic-ref HEAD refs/heads/stable
  run story_S07
  [ "$status" -eq 1 ]; [[ "$output" == *"still tracks TASKS.md"* ]]
}

@test "S07 default branch unavailable leaves the story incomplete and gauges unreadable" {
  metrics_fixture
  app_on_issues app1
  git -C "$T/apps/app1" remote set-url origin "$T/private-canary"
  run story_S07
  [ "$status" -eq 2 ]; [[ "$output" != *private-canary* ]]
  REVAMP_GAUGES='apps_on_issues|S07|apps|up|3
apps_with_npm_tasks_md|S07|apps|down|0' run_metrics --dry-run
  gauge apps_on_issues | jq -e '.readable == false'
  gauge apps_with_npm_tasks_md | jq -e '.readable == false'
}

@test "S07 positive: an app on GitHub Issues with every task moved passes" {
  app_on_issues app1
  run story_S07
  [ "$status" -eq 0 ]
}

@test "S07 unavailable evidence: a missing app is incomplete, not green" {
  run story_S07
  [ "$status" -eq 2 ]
}

@test "S07 false success: an app that still tracks TASKS.md is red" {
  app_on_issues app1; commit_files "$T/apps/app1" TASKS.md
  publish_app "$T/apps/app1"
  run story_S07
  [ "$status" -eq 1 ]; [[ "$output" == *"still tracks TASKS.md"* ]]
}

@test "S07 false success: no github-issues backend is red" {
  app_on_issues app1; printf 'task_backend: tasks-md\n' >"$T/apps/app1/Agentfile.yaml"
  publish_app "$T/apps/app1" Agentfile.yaml
  run story_S07
  [ "$status" -eq 1 ]; [[ "$output" == *"github-issues"* ]]
}

@test "S07 false success: an app still calling the npm package is red" {
  app_on_issues app1; mkdir -p "$T/apps/app1/scripts"
  echo 'npx @tasks-md/lint TASKS.md' >"$T/apps/app1/scripts/check.sh"
  publish_app "$T/apps/app1" scripts/check.sh
  run story_S07
  [ "$status" -eq 1 ]; [[ "$output" == *"npm tasks.md"* ]]
}

@test "migration identity coverage: a lost task, an extra row, a shared issue or no rows is red" {
  app_on_issues app1; migration_edit 'NR != 3'
  run story_S07; [ "$status" -eq 1 ]; [[ "$output" == *"lost 1 of 2"* ]]
  app_on_issues app1; migration_edit '{ print } END { print "app1", $2, "made up task", 23 }'
  run story_S07; [ "$status" -eq 1 ]; [[ "$output" == *"match no task"* ]]
  app_on_issues app1; migration_edit 'NR == 3 { $4 = 21 } { print }'
  run story_S07; [ "$status" -eq 1 ]; [[ "$output" == *"same issue #21"* ]]
  app_on_issues app1; migration_edit 'NR == 1 || $1 != "app1"'
  run story_S07; [ "$status" -eq 1 ]; [[ "$output" == *"no rows"* ]]
  app_on_issues app1; migration_edit 'NR == 3 { $4 = "x" } { print }'
  run story_S07; [ "$status" -eq 1 ]; [[ "$output" == *"without an issue number"* ]]
}

@test "migration identity coverage: a missing issue, a blank field or a wrong source commit is red" {
  app_on_issues app1; migration_edit 'NR == 3 { $4 = 99 } { print }'
  run story_S07; [ "$status" -eq 1 ]; [[ "$output" == *"#99 does not exist"* ]]
  app_on_issues app1; jq '.[1].body = "**Hypothesis**: x"' "$T/gh-issues.json" >"$T/i2" && mv "$T/i2" "$T/gh-issues.json"
  run story_S07; [ "$status" -eq 1 ]; [[ "$output" == *"#22 Measurement"* ]]
  app_on_issues app1; migration_edit 'NR > 1 { $2 = "deadbeef" } { print }'
  run story_S07; [ "$status" -eq 1 ]; [[ "$output" == *"has no TASKS.md"* ]]
  app_on_issues app1; sed -i.bak '1s/.*/app\ttasks_before\tissues_made\tdate/' "$REVAMP_TASK_MIGRATION"
  run story_S07; [ "$status" -eq 2 ]
  app_on_issues app1; export GH_FAIL=1
  run story_S07; [ "$status" -eq 2 ]
}

@test "S07 backend from .agents/tasks.config.yaml also counts" {
  app_on_issues app1; git -C "$T/apps/app1" rm -q Agentfile.yaml; git -C "$T/apps/app1" commit -qm rm
  mkdir -p "$T/apps/app1/.agents"; printf 'backend: github-issues\n' >"$T/apps/app1/.agents/tasks.config.yaml"
  publish_app "$T/apps/app1" .agents/tasks.config.yaml
  run story_S07
  [ "$status" -eq 0 ]
}

@test "trace B3 migration and undo" {
  local old d="$T/apps/tooling/dotfiles"
  # S07: the record follows a history file with 1 task; the final TASKS.md had 2
  app_on_issues app1; old="$(git -C "$T/apps/app1" rev-parse HEAD~2)"
  migration_edit "NR == 2 { \$2 = \"$old\" } NR != 3"
  run story_S07; [ "$status" -eq 1 ]; [[ "$output" == *"before removal"* ]]
  # the final source, with one task left out of the record
  app_on_issues app1; migration_edit 'NR != 3'
  run story_S07; [ "$status" -eq 1 ]; [[ "$output" == *"lost 1 of 2"* ]]
  # the destination is an unrelated closed issue
  app_on_issues app1
  jq '.[1] += {title: "unrelated task", state: "CLOSED"}' "$T/gh-issues.json" >"$T/issues" && mv "$T/issues" "$T/gh-issues.json"
  run story_S07; [ "$status" -eq 1 ]; [[ "$output" == *"differs from issue #22"* ]]
  # a full migration: every task of the final source has its own issue
  app_on_issues app1
  run story_S07; [ "$status" -eq 0 ]
  # S01, no rewrite (owner decision D2): the four tags are the whole undo
  tag_all
  run story_S01; [ "$status" -eq 0 ]
  git -C "$d.origin.git" tag -d pre-revamp-2026-12 >/dev/null
  run story_S01; [ "$status" -eq 1 ]; [[ "$output" == *"dotfiles"* ]]
}

# --------------------------------------------------------- task retirement

required_agents=(claude-code codex opencode orca kimi openhands)

tasks_ready() { # the task skills are real, every host ran them, and gh meets the pin
  local d="$T/apps/tooling/tasks.md/skills/next-task" e
  mkdir -p "$d"
  printf -- '---\nname: next-task\ndescription: Pick the next open task and claim it.\n---\n\n1. List the open tasks:\n\n   gh issue list --label tasks.md --state open\n\n2. Claim one and work on it.\n3. Close it from the pull request.\n' >"$d/SKILL.md"
  agent_matrix 2026-11-30
  for e in "${required_agents[@]}"; do
    printf 'revamp-tool-check: %s tasks %s pass\n' "$e" "$AGENT_REV" >>"$T/home/agent-logs/$e.txt"
  done
  echo 2.60.0 >"$REVAMP_GH_PIN"
  stub gh <<<'[ "$1" = --version ] && echo "gh version ${GH_VER:-2.104.0} (2026-11-12)"'
}

@test "task retirement: X02 to X04 pass without aider evidence" {
  tasks_ready
  run row_eval X02; [ "$status" -eq 0 ]
  run row_eval X03; [ "$status" -eq 0 ]
  run row_eval X04; [ "$status" -eq 0 ]
}

@test "task retirement: a placeholder skill is red" {
  tasks_ready; d="$T/apps/tooling/tasks.md/skills/next-task"
  echo x >"$d/SKILL.md"
  run row_eval X02; [ "$status" -eq 1 ]; [[ "$output" == *"next-task is a placeholder"* ]]
  printf -- '---\nname: next-task\ndescription: Pick a task.\n---\n\nTODO: write the steps\nstep\nstep\n' >"$d/SKILL.md"
  run row_eval X03; [ "$status" -eq 1 ]; [[ "$output" == *"placeholder"* ]]
  printf -- '---\nname: next-task\n---\n\none\ntwo\nthree\n' >"$d/SKILL.md"
  run row_eval X04; [ "$status" -eq 1 ]; [[ "$output" == *"placeholder"* ]]
}

@test "task retirement: skills that only mention gh issue are red" {
  tasks_ready; d="$T/apps/tooling/tasks.md/skills/next-task"
  printf -- '---\nname: next-task\ndescription: Pick a task.\n---\n\n# Do not call gh issue\nOpen the board and pick a task.\nThen use gh issue commands by hand.\n' >"$d/SKILL.md"
  run row_eval X02; [ "$status" -eq 0 ]
  run row_eval X04; [ "$status" -eq 1 ]; [[ "$output" == *"run no gh issue command"* ]]
}

@test "task retirement: a wrong gh version is red, and no pin or no gh is never green" {
  tasks_ready
  GH_VER=2.59.9 run row_eval X04; [ "$status" -eq 1 ]; [[ "$output" == *"gh 2.59.9 is older than the pinned 2.60.0"* ]]
  GH_VER=2.60.0 run row_eval X04; [ "$status" -eq 0 ]
  GH_VER=10.0.0 run row_eval X04; [ "$status" -eq 0 ]
  printf '# no pin recorded yet\n' >"$REVAMP_GH_PIN"
  run row_eval X04; [ "$status" -eq 2 ]; [[ "$output" == *"no gh version pin"* ]]
  echo 2.60.0 >"$REVAMP_GH_PIN"; rm "$T/bin/gh"
  run row_eval X04; [ "$status" -eq 1 ]; [[ "$output" == *"gh is not installed"* ]]
}

@test "task retirement: X02 to X04 reject missing task evidence from each required host" {
  tasks_ready
  local e id file
  for e in "${required_agents[@]}"; do
    file="$T/home/agent-logs/$e.txt"
    sed -i.b '/ tasks /d' "$file"
    for id in X02 X03 X04; do
      run row_eval "$id"
      [ "$status" -eq 1 ]; [[ "$output" == *"5 of 6 required hosts"* ]]
    done
    mv "$file.b" "$file"
  done
  rm "$T/agents.tsv"
  run row_eval X04; [ "$status" -eq 1 ]; [[ "$output" == *"no agent matrix"* ]]
}

@test "task retirement: the recorded gh pin is one version (x.y.z)" {
  [[ "$(grep -vE '^[[:space:]]*(#|$)' "$REAL_DIR/data/gh-pin.txt")" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
}

@test "replace list: a path gone upstream but tracked in a stale checkout says to pull" {
  r="$T/apps/tooling/tasks.md"
  commit_files "$r" commands/next-task.md; git -C "$r" push -q -u origin main
  run row_eval X02
  [ "$status" -eq 1 ]; [ "$output" = "X02: tooling/tasks.md/commands is still tracked" ]
  # Behind, but the path is still tracked upstream: no note.
  commit_files "$r" other.md; git -C "$r" push -q origin main; git -C "$r" checkout -q -B main HEAD~1
  run row_eval X02
  [ "$status" -eq 1 ]; [ "$output" = "X02: tooling/tasks.md/commands is still tracked" ]
  git -C "$r" merge -q --ff-only origin/main
  git -C "$r" rm -rq commands; git -C "$r" commit -qm "remove commands"; git -C "$r" push -q origin main
  git -C "$r" checkout -q -B main HEAD~1
  run row_eval X02
  [ "$status" -eq 1 ]
  [ "$output" = "X02: tooling/tasks.md/commands is still tracked in the local checkout; its upstream branch is 1 ahead and has no such path: pull the checkout" ]
}

@test "task retirement: a deleted queue with no migration is red" {
  app_on_issues app1; migration_edit 'NR == 1'
  run story_S07; [ "$status" -eq 1 ]; [[ "$output" == *"no rows in the task migration record"* ]]
  app_on_issues app1; rm "$REVAMP_TASK_MIGRATION"
  run story_S07; [ "$status" -eq 1 ]; [[ "$output" == *"no task migration record"* ]]
}

# --------------------------------------------------------------------- S08

brew_hook() { # file to install as agentbrew-hook
  mkdir -p "$T/brew/bin"; cp "$1" "$T/brew/bin/agentbrew-hook"; chmod +x "$T/brew/bin/agentbrew-hook"
  export PATH="$T/brew/bin:$PATH"
  stub brew <<'EOF'
case "$1" in --prefix) echo "$FIX/brew" ;; list) exit 0 ;; *) exit 1 ;; esac
EOF
}

@test "S08 positive: a brew-installed native executable passes" {
  brew_hook /bin/echo
  run story_S08
  [ "$status" -eq 0 ]
}

@test "S08 false success: a shared library is not the native executable" {
  lib="$(ls /opt/homebrew/lib/*.dylib /usr/local/lib/*.dylib 2>/dev/null | head -1)"
  [ -n "$lib" ] || lib=/usr/lib/dyld
  brew_hook "$lib"
  run story_S08
  [ "$status" -eq 1 ]
}

@test "S08 false success: a script is not the native executable" {
  printf '#!/bin/sh\necho hi\n' >"$T/script"; brew_hook "$T/script"
  run story_S08
  [ "$status" -eq 1 ]
}

@test "S08 unavailable evidence: no brew is incomplete" {
  run story_S08
  [ "$status" -eq 2 ]
}

# --------------------------------------------------------------------- S09

npm_stub() { # deprecation text
  echo "$1" >"$T/npm-dep"
  stub npm <<<'[ -z "$NPM_FAIL" ] || exit 1; cat "$FIX/npm-dep"'
}

@test "S09 positive: notice names brew and the formula is installed" {
  npm_stub 'Moved: brew install fyodoriv/tap/agentbrew or fyodoriv/tap/tasks-md'
  stub brew <<<'exit 0'
  run story_S09
  [ "$status" -eq 0 ]
}

@test "S09 false success: a notice that names brew while brew fails is premature" {
  npm_stub 'Moved: brew install fyodoriv/tap/agentbrew or fyodoriv/tap/tasks-md'
  stub brew <<<'exit 1'
  run story_S09
  [ "$status" -eq 1 ]; [[ "$output" == *premature* ]]
}

@test "S09 unavailable evidence: a failed npm read is incomplete" {
  npm_stub x; stub brew <<<'exit 0'; export NPM_FAIL=1
  run story_S09
  [ "$status" -eq 2 ]
}

# --------------------------------------------------------------------- S10

hooks_cfg() { mkdir -p "$T/home/.claude"; echo "$1" >"$T/home/.claude/settings.json"; }
GOOD_HOOKS='{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"agentbrew-hook run x"}]}]}}'

@test "S10 positive: every hook runs agentbrew-hook under 10 ms" {
  hooks_cfg "$GOOD_HOOKS"; stub agentbrew-hook <<<'echo "{\"median_ms\": 3.1}"'
  run story_S10
  [ "$status" -eq 0 ]
}

@test "S10 counts both native runners and skips Orca and personal hooks" {
  hooks_cfg '{"hooks":{"PreToolUse":[{"hooks":[
    {"command":"/opt/bin/agentbrew-hook run x"},
    {"command":"if true; then\n/bin/sh ~/.orca/agent-hooks/claude-hook.sh\nfi"},
    {"command":"echo agentbrew-hook run y"},
    {"command":"agentbrew-hook run-dotfiles block-local-tests"}
  ]}]}}'
  [ "$(claude_hook_counts)" = $'2\t2\t0\t0\t0\t0\t0' ]
  stub agentbrew-hook <<<'echo "{\"median_ms\": 3.1}"'
  run story_S10
  [ "$status" -eq 0 ]
}

@test "S10 counts direct dotfiles scripts as non-native" {
  hooks_cfg '{"hooks":{"PreToolUse":[{"hooks":[
    {"command":"/home/test/.config/dotfiles/hooks/block-dangerous-git.sh"},
    {"command":"~/.config/dotfiles/hooks/block-local-tests.sh"},
    {"command":"~/.config/dotfiles/hooks/require-heavy-run.sh"},
    {"command":"~/.config/dotfiles/hooks/block-tasks-md-edit.sh"},
    {"command":"~/.config/dotfiles/hooks/prepend-endpoint-path.sh"},
    {"command":"~/.config/dotfiles/hooks/new-check.sh"},
    {"command":"bash ~/.claude/codeassist/hooks-scripts/block-local-tests.sh"}
  ]}],"SessionStart":[{"hooks":[
    {"command":"~/.config/dotfiles/hooks/session-endpoint-path.sh"},
    {"command":"\u0027/opt/tool bin/agentbrew-hook\u0027 run x"}
  ]}]}}'
  run story_S10
  [ "$status" -eq 1 ]; [[ "$output" == *"8 of 9"* ]]
}

@test "S10 names the script folders and why sync left a script direct" {
  hooks_cfg '{"hooks":{"PreToolUse":[{"hooks":[
    {"command":"agentbrew-hook run x"},
    {"command":"~/.config/dotfiles/hooks/block-local-tests.sh"},
    {"command":"~/.config/dotfiles/hooks/require-heavy-run.sh"},
    {"command":"bash ~/.claude/codeassist/hooks-scripts/y.sh"},
    {"command":"agentbrew-hook bench"}
  ]}]}}'
  [ "$(claude_hook_counts)" = $'5\t1\t2\t1\t1\t0\t0' ]
  run story_S10
  [ "$status" -eq 1 ]
  [[ "$output" == *"4 of 5 eligible Claude hook commands do not run agentbrew-hook (direct scripts: 2 dotfiles, 1 deploy folder; dispatcher groups started by bash: 0; other agentbrew-hook forms: 1); agentbrew-hook is not on PATH" ]]
  # The 2026-12-16 regression: a binary from before run-dotfiles keeps every dotfiles script direct.
  stub agentbrew-hook <<<'[ "$1" = --help ] && echo "  agentbrew-hook run <id>"'
  run story_S10
  [ "$status" -eq 1 ]
  [[ "$output" == *"4 of 5"*"; agentbrew-hook on PATH has no run-dotfiles: run brew upgrade fyodoriv/tap/agentbrew-hook, then agentbrew sync --only hooks" ]]
  stub agentbrew-hook <<<'[ "$1" = --help ] && echo "  agentbrew-hook run-dotfiles <id>"'
  run story_S10
  [ "$status" -eq 1 ]; [[ "$output" == *"4 of 5"*"; run agentbrew sync --only hooks" ]]
  [[ "$output" != *"has no run-dotfiles"* ]]
}

@test "S10 counts dispatcher groups, and only a run-group one as native" {
  hooks_cfg '{"hooks":{"PreToolUse":[{"hooks":[
    {"command":"/opt/bin/agentbrew-hook run-group a b"},
    {"command":"bash /home/test/.claude/codeassist/hooks-scripts/dispatch.sh --front /opt/bin/agentbrew-hook c d"},
    {"command":"bash /home/test/.claude/codeassist/hooks-scripts/dispatch.sh e f"}
  ]}]}}'
  [ "$(claude_hook_counts)" = $'3\t1\t0\t0\t0\t2\t1' ]
  run story_S10
  [ "$status" -eq 1 ]; [[ "$output" == *"2 of 3"*"dispatcher groups started by bash: 2"* ]]
}

@test "S10 is red when run-group is registered and the binary does not know it" {
  hooks_cfg '{"hooks":{"PreToolUse":[{"hooks":[{"command":"agentbrew-hook run-group a b"}]}]}}'
  stub agentbrew-hook <<<'[ "$1" = --help ] && { echo "  agentbrew-hook run <id>"; exit 0; }; echo "{\"median_ms\": 3.1}"'
  run story_S10
  [ "$status" -eq 1 ]; [[ "$output" == *"does not know run-group"*"brew upgrade"* ]]
  stub agentbrew-hook <<<'[ "$1" = --help ] && { echo "  agentbrew-hook run-group <id>..."; exit 0; }; echo "{\"median_ms\": 3.1}"'
  run story_S10
  [ "$status" -eq 0 ]
}

@test "S10 rejects a deployed shell hook even when its name mentions the binary" {
  hooks_cfg '{"hooks":{"PreToolUse":[{"hooks":[
    {"command":"agentbrew-hook run x"},
    {"command":"bash /home/test/.claude/codeassist/hooks-scripts/agentbrew-hook-check.sh"}
  ]}]}}'
  stub agentbrew-hook <<<'echo "{\"median_ms\": 3.1}"'
  run story_S10
  [ "$status" -eq 1 ]; [[ "$output" == *"1 of 2"* ]]
}

@test "S10 rejects settings with only third-party commands" {
  hooks_cfg '{"hooks":{"Stop":[{"hooks":[{"command":"echo agentbrew-hook run x"}]}]}}'
  stub agentbrew-hook <<<'echo "{\"median_ms\": 3.1}"'
  run story_S10
  [ "$status" -eq 1 ]; [[ "$output" == *"no eligible"* ]]
}

@test "S10 rejects a median at the budget" {
  hooks_cfg "$GOOD_HOOKS"; stub agentbrew-hook <<<'echo "{\"median_ms\": 10}"'
  run story_S10
  [ "$status" -eq 1 ]; [[ "$output" == *"median is 10 ms"* ]]
}

@test "S10 calls the bench with the load guard" {
  hooks_cfg "$GOOD_HOOKS"
  stub agentbrew-hook <<<'[[ " $* " == *" --max-load 4 "* ]] || exit 1; echo "{\"median_ms\": 3.1, \"load_1m_after\": 2.5}"'
  run story_S10
  [ "$status" -eq 0 ]
}

@test "S10 unavailable evidence: a bench refused for load (exit 75) is incomplete" {
  hooks_cfg "$GOOD_HOOKS"
  stub agentbrew-hook <<<'echo "agentbrew-hook bench: the 1-minute load average is 34.50, over --max-load 4" >&2; exit 75'
  run story_S10
  [ "$status" -eq 2 ]; [[ "$output" == *"too busy"*"34.50"* ]]
}

@test "S10 unavailable evidence: load that rose during the bench is incomplete, not red or green" {
  hooks_cfg "$GOOD_HOOKS"; stub agentbrew-hook <<<'echo "{\"median_ms\": 3.1, \"load_1m_after\": 9.25}"'
  run story_S10
  [ "$status" -eq 2 ]; [[ "$output" == *"rose to 9.25"* ]]
  stub agentbrew-hook <<<'echo "{\"median_ms\": 30, \"load_1m_after\": 9.25}"'
  run story_S10
  [ "$status" -eq 2 ]
}

@test "S10 false success: invalid hook config is not green" {
  hooks_cfg '{"hooks": ['; stub agentbrew-hook <<<'echo "{\"median_ms\": 3.1}"'
  run story_S10
  [ "$status" -ne 0 ]
}

@test "S10 false success: a failed benchmark is red" {
  hooks_cfg "$GOOD_HOOKS"; stub agentbrew-hook <<<'exit 1'
  run story_S10
  [ "$status" -eq 1 ]
}

@test "S10 unavailable evidence: missing settings are incomplete" {
  run story_S10
  [ "$status" -eq 2 ]
}

# --------------------------------------------------------------------- S11

skills_fixture() {
  local d
  for d in .claude/skills .codex/skills .config/opencode/skills .agents/skills; do
    mkdir -p "$T/home/$d/demo"; echo x >"$T/home/$d/demo/SKILL.md"
  done
}

@test "S11 positive: every skill everywhere and aider read: AGENTS.md" {
  skills_fixture; printf 'read:\n  - AGENTS.md\n' >"$T/home/.aider.conf.yml"
  run story_S11
  [ "$status" -eq 0 ]
}

@test "S11 false success: an aider comment that mentions AGENTS.md is red" {
  skills_fixture; printf '# read: AGENTS.md\nmodel: x\n' >"$T/home/.aider.conf.yml"
  run story_S11
  [ "$status" -eq 1 ]
}

@test "S11 positive: a skill only in ~/.agents/skills reaches Codex and OpenCode" {
  mkdir -p "$T/home/.claude/skills/demo" "$T/home/.agents/skills/demo"
  echo x >"$T/home/.claude/skills/demo/SKILL.md"; echo x >"$T/home/.agents/skills/demo/SKILL.md"
  printf 'read:\n  - AGENTS.md\n' >"$T/home/.aider.conf.yml"
  run story_S11
  [ "$status" -eq 0 ]
}

@test "S11 false success: a Codex-only copy still misses ~/.agents/skills" {
  mkdir -p "$T/home/.claude/skills/demo" "$T/home/.codex/skills/demo"
  echo x >"$T/home/.claude/skills/demo/SKILL.md"; echo x >"$T/home/.codex/skills/demo/SKILL.md"
  printf 'read:\n  - AGENTS.md\n' >"$T/home/.aider.conf.yml"
  run story_S11
  [ "$status" -eq 1 ]; [[ "$output" == *"1 skill copies missing"*"agents:demo"* ]]
}

@test "S11 false success: a skill only in ~/.claude/skills is red for Codex" {
  mkdir -p "$T/home/.claude/skills/demo"; echo x >"$T/home/.claude/skills/demo/SKILL.md"
  printf 'read:\n  - AGENTS.md\n' >"$T/home/.aider.conf.yml"
  run story_S11
  [ "$status" -eq 1 ]; [[ "$output" == *"codex:demo"* ]]; [[ "$output" != *"opencode:demo"* ]]
}

@test "S11 unavailable evidence: no skills folder is incomplete" {
  run story_S11
  [ "$status" -eq 2 ]
}

# --------------------------------------------- S12 replacement behavior (X07)


x07_merged() {
  set_upstream X07=https://github.com/dyoshikawa/rulesync/pull/9
  echo "https://github.com/dyoshikawa/rulesync/pull/9 MERGED feat: --strict flag fails on a skipped target" >"$T/pr-states"; stub_gh
}

@test "S12 replacement behavior: our own sync writes the rule and the command and keeps the hand edit" {
  x07_merged; stub_agentbrew good
  run story_S12
  [ "$status" -eq 0 ]
}

@test "S12 replacement behavior: a sync that fails, writes nothing or drops the hand edit is red" {
  x07_merged
  for case in "fail:sync failed" "empty:wrote no rule" "rule-only:wrote no command" "clobber:dropped a hand edit"; do
    stub_agentbrew "${case%%:*}"
    run story_S12
    [ "$status" -eq 1 ]; [[ "$output" == *"${case#*:}"* ]]
  done
}

@test "S12 replacement behavior: a tracked renderer or commands wrapper is red" {
  x07_merged; stub_agentbrew good
  for f in rulesync-render.ts commands-delegate.ts; do
    commit_files "$T/apps/tooling/agentbrew" "src/sync/$f"
    run story_S12
    [ "$status" -eq 1 ]; [[ "$output" == *"$f is still tracked"* ]]
    git -C "$T/apps/tooling/agentbrew" rm -q "src/sync/$f"
    git -C "$T/apps/tooling/agentbrew" commit -qm "rm $f"
  done
}

@test "S12 replacement behavior: a tracked rules wrapper keeps X07 red" {
  x07_merged; stub_agentbrew good; commit_files "$T/apps/tooling/agentbrew" src/sync/rules-delegate.ts
  run story_S12
  [ "$status" -eq 1 ]
}

@test "S12 replacement behavior: a set CLAUDE_CONFIG_DIR is not written to" {
  x07_merged; stub_agentbrew good; mkdir -p "$T/live-profile"
  CLAUDE_CONFIG_DIR="$T/live-profile" run story_S12
  [ "$status" -eq 0 ]
  [ -z "$(ls -A "$T/live-profile")" ]
}

# ------------------------------------------------------ S13 Mac cutover rows

@test "S13 Mac cutover: positive control with every row done" {
  [ -e "$T/sys/chezmoi" ] || { echo "chezmoi is needed for this control" >&2; false; }
  mac_good
  run story_S13
  echo "$output"
  [ "$status" -eq 0 ]
}

personal_schedule_fixture() {
  mac_good
  export REVAMP_MAC_PROFILE=personal
  export REVAMP_LAUNCHD_POLICY="$T/launchd-policy.tsv"
  export REVAMP_GIT_MAINTENANCE_RECEIPT="$T/git-maintenance.tsv"
  export REVAMP_LAUNCHD_POLICY_RECEIPT="$T/launchd-policy-rehearsal.tsv"
  LAUNCHD_POLICY_RECEIPT="$REVAMP_LAUNCHD_POLICY_RECEIPT"
  MAC_PROFILE=personal
  LAUNCHD_POLICY="$REVAMP_LAUNCHD_POLICY"
  GIT_MAINTENANCE_RECEIPT="$REVAMP_GIT_MAINTENANCE_RECEIPT"
  {
    printf 'date\tlabel\n'
    for i in 1 2 3 4 5 6 7 8; do printf '2026-12-20\tcom.example.retired-%s\n' "$i"; done
  } >"$LAUNCHD_POLICY"
  POLICY_START="$(jq -n '"2026-12-20T00:00:00Z" | fromdateiso8601')"
  STORY_NOW=$((POLICY_START + 14 * 86400))
  rm "$T/home/Library/LaunchAgents/org.git-scm.git.hourly.plist" "$T/launchd/loaded/org.git-scm.git.hourly"
}

personal_maintenance_receipts() {
  printf 'completed_epoch\tmode\n%s\tlocal-only\n%s\tlocal-only\n' \
    "$((STORY_NOW - 10 * 86400))" "$((STORY_NOW - 2 * 86400))" >"$GIT_MAINTENANCE_RECEIPT"
}

@test "S13 personal policy: no maintenance in fourteen days is red" {
  personal_schedule_fixture
  printf 'completed_epoch\tmode\n' >"$GIT_MAINTENANCE_RECEIPT"
  run story_S13
  [ "$status" -eq 1 ]; [[ "$output" == *"no local-only maintenance pass"* ]]
}

@test "S13 personal policy: one pass per week and no timer is green" {
  personal_schedule_fixture; personal_maintenance_receipts
  run story_S13
  [ "$status" -eq 0 ]
  [ ! -e "$T/launchd/kick-called" ]
}

@test "S13 personal policy: a leftover Git timer is red" {
  personal_schedule_fixture; personal_maintenance_receipts
  load_job org.git-scm.git.weekly /bin/true
  run row_eval X01
  [ "$status" -eq 1 ]; [[ "$output" == *"org.git-scm.git.weekly"* ]]
}

named_start_fixture() {
  label=com.dotfiles.pmset-drift-watch
  start="$DOTFILES/launchagents/bin/dotfiles-pmset-drift-watch"
  plist="$HOME_DIR/Library/LaunchAgents/$label.plist"
  mkdir -p "$DOTFILES/launchagents/bin"
  printf '%s\n' '#!/bin/sh' 'exec "$@"' >"$start"
  chmod +x "$start"
  git -C "$DOTFILES" add launchagents/bin/dotfiles-pmset-drift-watch
  plist_job "$plist" "$label" /watch "$start" /bin/bash /job
  load_job "$label" "$start" /bin/bash /job
}

@test "X08 accepts a tracked named start in both argument lists" {
  named_start_fixture
  run job_matches "$label" /watch "/bin/bash /job"
  [ "$status" -eq 0 ]
}

@test "X08 rejects another tracked start path and an untracked start" {
  named_start_fixture
  cp "$start" "$start-other"
  git -C "$DOTFILES" add launchagents/bin/dotfiles-pmset-drift-watch-other
  load_job "$label" "$start-other" /bin/bash /job
  run job_matches "$label" /watch "/bin/bash /job"
  [ "$status" -eq 1 ]; [[ "$output" == *"launchd runs"* ]]
  git -C "$DOTFILES" rm --cached -q launchagents/bin/dotfiles-pmset-drift-watch
  run job_defined "$label" /watch "/bin/bash /job"
  [ "$status" -eq 1 ]
}

@test "X08 rejects changed start content even with the right path" {
  named_start_fixture
  echo 'exit 0' >>"$start"
  run job_defined "$label" /watch "/bin/bash /job"
  [ "$status" -eq 1 ]
}

@test "X08 rejects a second prefix in the plist or live job" {
  named_start_fixture
  load_job "$label" "$start" "$start" /bin/bash /job
  run job_matches "$label" /watch "/bin/bash /job"
  [ "$status" -eq 1 ]; [[ "$output" == *"launchd runs"* ]]
  plist_job "$plist" "$label" /watch "$start" /extra /bin/bash /job
  run job_defined "$label" /watch "/bin/bash /job"
  [ "$status" -eq 1 ]
}

memory_cache_fixture() {
  unset REVAMP_MEMORY_SERVICE_SRC
  export XDG_CACHE_HOME="$T/cache"
  mkdir -p "$AGENTBREW/src/memory"
  echo 'export const MEMORY_PINNED_SPEC = "mcp-memory-service[sqlite]==9.8.7" as const;' >"$AGENTBREW/src/memory/constants.ts"
  source "$REAL_DIR/tests/helpers.bash"
  stub_agentbrew good
}

@test "X26 finds the pinned source under the default cache" {
  memory_cache_fixture
  REVAMP_MEMORY_SERVICE_SRC="$XDG_CACHE_HOME/agentbrew/revamp-src/mcp-memory-service-9.8.7" mms_fixture good
  run check_memory_installer
  [ "$status" -eq 0 ]
}

@test "X26 missing cached source is incomplete and gives the clone command" {
  memory_cache_fixture
  run check_memory_installer
  [ "$status" -eq 2 ]
  [[ "$output" == *"git clone"*v9.8.7*mcp-memory-service-9.8.7* ]]
  [ ! -e "$XDG_CACHE_HOME/agentbrew/revamp-src" ]
}

@test "X08 personal policy: pending power watcher stays in service" {
  personal_schedule_fixture
  sed -i.bak 's/dev.mise.pmset-drift-watch/pending/' "$LABEL_MAP"
  plist_job "$T/home/Library/LaunchAgents/com.dotfiles.pmset-drift-watch.plist" com.dotfiles.pmset-drift-watch \
    /Library/Preferences/com.apple.PowerManagement.plist /bin/bash "$T/home/bin/drift-watch"
  load_job com.dotfiles.pmset-drift-watch /bin/bash "$T/home/bin/drift-watch"
  run check_launchd_handover
  [ "$status" -eq 0 ]
  rm "$T/launchd/loaded/com.dotfiles.pmset-drift-watch"
  run check_launchd_handover
  [ "$status" -eq 1 ]; [[ "$output" == *"com.dotfiles.pmset-drift-watch is not loaded"* ]]
}

@test "S23 personal policy: the restore plan keeps retired jobs and aliases off" {
  personal_schedule_fixture
  printf 'com.example.retired-1\tcom.example.replacement\t/tmp/x\t/bin/true\n' >>"$LABEL_MAP"
  sed -i.bak 's/dev.mise.pmset-drift-watch/pending/' "$LABEL_MAP"
  printf 'com.example.retired-1\tpresent\tloaded\tenabled\t["/bin/true"]\t["/bin/true"]\n' >>"$LAUNCHD_SNAPSHOT"
  cp "$LAUNCHD_SNAPSHOT" "$T/unchanged"
  run launchd_restore_plan "$LAUNCHD_SNAPSHOT"
  [ "$status" -eq 0 ]
  [[ "$output" == *$'com.example.retired-1\tabsent\tunloaded\t'* ]]
  [[ "$output" == *$'com.example.replacement\tabsent\tunloaded\t'* ]]
  [[ "$output" != *$'pending\t'* ]]
  while IFS=$'\t' read -r _ label; do
    [ "$label" = label ] && continue
    [[ "$output" == *"$label"$'\tabsent\tunloaded\trevoked\t'* ]]
  done <"$LAUNCHD_POLICY"
  cmp "$T/unchanged" "$LAUNCHD_SNAPSHOT"
  load_job com.example.replacement /bin/true
  run launchd_rollback_ok "$LAUNCHD_SNAPSHOT"
  [ "$status" -eq 1 ]; [[ "$output" == *"com.example.replacement"* ]]
}

@test "S23 personal policy: the old snapshot-only receipt does not authorize restore" {
  personal_schedule_fixture
  restore_receipt 2026-12-30
  run story_S23
  [ "$status" -eq 1 ]; [[ "$output" == *"policy"* ]]
}

@test "S23 personal policy: rehearsal preserves history and records the applicable policy" {
  personal_schedule_fixture
  launchd_state com.agentbrew.mcp-memory >"$LAUNCHD_SNAPSHOT"
  restore_receipt 2026-12-30
  cp "$LAUNCHD_RESTORE_RECEIPT" "$T/original-receipt"
  cp "$LAUNCHD_SNAPSHOT" "$T/original-snapshot"
  REVAMP_TODAY=2026-12-30
  export REVAMP_DOTFILES_BUNDLE_RECEIPT="$T/dotfiles-bundle.tsv"
  git -C "$DOTFILES" bundle create "$T/dotfiles.bundle" --all
  printf 'date\tarchive\tsha256\thead\n2026-12-30\t%s\t%s\t%s\n' "$T/dotfiles.bundle" \
    "$(shasum -a 256 <"$T/dotfiles.bundle" | cut -d' ' -f1)" \
    "$(git -C "$DOTFILES" rev-parse HEAD)" >"$REVAMP_DOTFILES_BUNDLE_RECEIPT"
  run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 0 ]
  cmp "$T/original-receipt" "$LAUNCHD_RESTORE_RECEIPT"
  cmp "$T/original-snapshot" "$LAUNCHD_SNAPSHOT"
  run story_S23
  [ "$status" -eq 0 ]
  printf 'com.example.retired-1\tcom.example.replacement\t/tmp/x\t/bin/true\n' >>"$LABEL_MAP"
  run story_S23
  [ "$status" -eq 1 ]; [[ "$output" == *"another policy plan"* ]]
}

# A personal Mac whose original rehearsal passed, then one kept job was retired.
declared_change_fixture() {
  personal_schedule_fixture
  export REVAMP_LAUNCHD_CHANGES="$T/launchd-changes.tsv"
  plist_job "$T/home/Library/LaunchAgents/com.example.kept.plist" com.example.kept "" /bin/true
  load_job com.example.kept /bin/true
  launchd_state com.agentbrew.mcp-memory com.example.kept >"$LAUNCHD_SNAPSHOT"
  touch -t 202612010000 "$LAUNCHD_SNAPSHOT"
  export REVAMP_TODAY=2026-12-30
  restore_receipt 2026-12-30
  rm "$T/home/Library/LaunchAgents/com.example.kept.plist" "$T/launchd/loaded/com.example.kept"
  export REVAMP_DOTFILES_BUNDLE_RECEIPT="$T/dotfiles-bundle.tsv"
  git -C "$DOTFILES" bundle create "$T/dotfiles.bundle" --all
  printf 'date\tarchive\tsha256\thead\n2026-12-30\t%s\t%s\t%s\n' "$T/dotfiles.bundle" \
    "$(shasum -a 256 <"$T/dotfiles.bundle" | cut -d' ' -f1)" \
    "$(git -C "$DOTFILES" rev-parse HEAD)" >"$REVAMP_DOTFILES_BUNDLE_RECEIPT"
}

declare_changes() { # row...
  { printf 'date\tlabel\tstate\tsource\n'; printf '%b\n' "$@"; } >"$REVAMP_LAUNCHD_CHANGES"
}

@test "S23 personal policy: a declared job change passes the rehearsal, and a later edit asks again" {
  declared_change_fixture
  declare_changes '2026-12-21\tcom.example.kept\tremoved\tdotfiles#1437'
  run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 0 ]; [[ "$output" == *"declared change: com.example.kept removed (dotfiles#1437), no plist"* ]]
  LAUNCHD_CHANGES="$REVAMP_LAUNCHD_CHANGES"
  run story_S23
  [ "$status" -eq 0 ]
  run launchd_rollback_ok "$LAUNCHD_SNAPSHOT"
  [ "$status" -eq 1 ]
  declare_changes '2026-12-22\tcom.example.kept\tremoved\tdotfiles#1437'
  run story_S23
  [ "$status" -eq 1 ]; [[ "$output" == *"another policy plan"* ]]
}

@test "S23 personal policy: an undeclared job change fails and names the label" {
  declared_change_fixture
  run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 1 ]; [[ "$output" == *"undeclared LaunchAgent differences: com.example.kept"* ]]
  [ "$(tail -1 "$REVAMP_LAUNCHD_POLICY_RECEIPT" | cut -f3)" = fail ]
}

@test "S23 personal policy: a declared change needs a passing original rehearsal" {
  declared_change_fixture
  declare_changes '2026-12-21\tcom.example.kept\tremoved\tdotfiles#1437'
  sed -i.bak 's/pass$/fail/' "$REVAMP_LAUNCHD_RESTORE_RECEIPT"
  run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 1 ]; [[ "$output" == *"no passing original rehearsal"* ]]
}

@test "S23 personal policy: a bad declared-changes file is incomplete" {
  declared_change_fixture
  local good='2026-12-21\tcom.example.kept\tremoved\tdotfiles#1437' bad
  for bad in '2026-12-21\tcom.example.retired-1\tremoved\tdotfiles#1' '2026-11-30\tcom.example.other\tremoved\tdotfiles#1' \
    '2026-12-21\tcom.example.kept\tremoved\tdotfiles#2' '2026-12-21\tcom.example.other\tremoved\tsomeone' \
    '2026-13-40\tcom.example.other\tremoved\tdotfiles#1' '2026-12-21\tcom.example.other\tgone\tdotfiles#1'; do
    declare_changes "$good" "$bad"
    run bash "$REAL_DIR/restore-rehearsal.sh" launchd
    echo "$bad: $output"
    [ "$status" -eq 2 ]; [[ "$output" == *"declared LaunchAgent changes"* ]]
    [ ! -e "$REVAMP_LAUNCHD_POLICY_RECEIPT" ]
  done
}

kept_job_returns() {
  plist_job "$T/home/Library/LaunchAgents/com.example.kept.plist" com.example.kept "" /bin/true
  load_job com.example.kept /bin/true
}

@test "S23 personal policy: the receipt counts accepted changes and an old receipt reads as 0" {
  declared_change_fixture
  LAUNCHD_CHANGES="$REVAMP_LAUNCHD_CHANGES"
  declare_changes '2026-12-21\tcom.example.kept\tremoved\tdotfiles#1437'
  run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 0 ]
  [ "$(tail -1 "$REVAMP_LAUNCHD_POLICY_RECEIPT" | cut -f5)" = 1 ]
  run story_S23
  [ "$status" -eq 0 ]; [[ "$output" == *"accepted by the last rehearsal: 1"* ]]
  rm "$REVAMP_LAUNCHD_CHANGES" "$REVAMP_LAUNCHD_POLICY_RECEIPT"
  kept_job_returns
  run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 0 ]
  cut -f1-4 "$REVAMP_LAUNCHD_POLICY_RECEIPT" >"$T/old" && cp "$T/old" "$REVAMP_LAUNCHD_POLICY_RECEIPT"
  run story_S23
  [ "$status" -eq 0 ]; [[ "$output" == *"accepted by the last rehearsal: 0"* ]]
  run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 0 ]
  [ "$(head -1 "$REVAMP_LAUNCHD_POLICY_RECEIPT" | cut -f5)" = declared ]
}

@test "S23 personal policy: a job declared removed that exists again fails" {
  declared_change_fixture
  declare_changes '2026-12-21\tcom.example.kept\tremoved\tdotfiles#1437'
  kept_job_returns
  run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 1 ]; [[ "$output" == *"declared removed, but it exists: com.example.kept"* ]]
}

@test "S23 personal policy: a job declared edited that is missing fails" {
  declared_change_fixture
  declare_changes '2026-12-21\tcom.example.kept\tedited\tdotfiles#1437'
  run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 1 ]; [[ "$output" == *"declared edited, but it is missing: com.example.kept"* ]]
}

@test "S23 personal policy: a new job passes only when it is declared as added" {
  declared_change_fixture
  kept_job_returns
  plist_job "$T/home/Library/LaunchAgents/com.agentbrew.new.plist" com.agentbrew.new "" /bin/true
  run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 1 ]; [[ "$output" == *"undeclared LaunchAgent differences: com.agentbrew.new"* ]]
  declare_changes '2026-12-21\tcom.agentbrew.new\tedited\tdotfiles#1'
  run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 1 ]; [[ "$output" == *"declare it as added: com.agentbrew.new"* ]]
  declare_changes '2026-12-21\tcom.agentbrew.new\tadded\tdotfiles#1'
  run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 0 ]
  local sum
  sum="$(shasum -a 256 <"$T/home/Library/LaunchAgents/com.agentbrew.new.plist" | cut -c1-12)"
  [[ "$output" == *"declared change: com.agentbrew.new added (dotfiles#1), plist sha256 $sum"* ]]
}

@test "S23 personal policy: a declared label with no difference is a note, not a failure" {
  declared_change_fixture
  kept_job_returns
  declare_changes '2026-12-21\tcom.example.kept\tedited\tdotfiles#1437'
  run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 0 ]; [[ "$output" == *"declared, but no difference: com.example.kept"* ]]
  [ "$(tail -1 "$REVAMP_LAUNCHD_POLICY_RECEIPT" | cut -f5)" = 0 ]
}

@test "X01 personal policy: registrations in an included git config file count" {
  personal_schedule_fixture; personal_maintenance_receipts
  mv "$GIT_CONFIG_GLOBAL" "$T/gitconfig.local"
  git config --file "$GIT_CONFIG_GLOBAL" include.path "$T/gitconfig.local"
  run git_maintenance_registrations_ok
  [ "$status" -eq 0 ]
}

@test "S23 personal policy: the shared service and daily backup cannot be revoked" {
  personal_schedule_fixture
  for label in com.agentbrew.mcp-memory com.agentbrew.mcp-memory-maintain; do
    printf 'com.example.retired-1\t%s\t/tmp/x\t/bin/true\n' "$label" >>"$LABEL_MAP"
    run launchd_restore_plan "$LAUNCHD_SNAPSHOT"
    [ "$status" -eq 2 ]; [[ "$output" == *"cannot retire the shared memory service"* ]]
    sed -i.bak '$d' "$LABEL_MAP"
  done
}

@test "S23 personal policy: a partial delta rejects the restore plan" {
  personal_schedule_fixture
  sed -i.bak '$d' "$LAUNCHD_POLICY"
  run bash "$REAL_DIR/restore-rehearsal.sh" launchd-plan
  [ "$status" -eq 2 ]; [[ "$output" == *"eight unique labels"* ]]
  [ ! -e "$LAUNCHD_POLICY_RECEIPT" ]
}

@test "X01 personal policy: a successful manual pass writes one local-only receipt" {
  personal_schedule_fixture
  run bash "$REAL_DIR/git-maintenance.sh"
  [ "$status" -eq 0 ]
  [ "$(wc -l <"$GIT_MAINTENANCE_RECEIPT")" -eq 2 ]
  [ "$(tail -1 "$GIT_MAINTENANCE_RECEIPT" | cut -f2)" = local-only ]
  run git_maintenance_undo "$T/missing-record"
  [ "$status" -eq 0 ]
  [ "$(git config --global --get-all maintenance.repo | wc -l)" -eq 4 ]
}

@test "S13 Mac cutover: an unrelated git maintenance registration is red" {
  mac_good; : >"$GIT_CONFIG_GLOBAL"; git config --global --add maintenance.repo /unrelated
  run row_eval X01
  [ "$status" -eq 1 ]; [[ "$output" == *"not registered"* ]]
}

@test "S13 Mac cutover: an absent git maintenance scheduler is red" {
  mac_good; rm "$T/home/Library/LaunchAgents/org.git-scm.git.hourly.plist"
  run row_eval X01
  [ "$status" -eq 1 ]; [[ "$output" == *scheduler* ]]
}

@test "S13 Mac cutover: the old git-maintain LaunchAgent still installed is red" {
  mac_good; touch "$T/home/Library/LaunchAgents/com.dotfiles.git-maintain.plist"
  run row_eval X01
  [ "$status" -eq 1 ]
}

@test "S13 Mac cutover: a rendered plist that lost WatchPaths is red" {
  mac_good; plutil -remove WatchPaths "$T/home/Library/LaunchAgents/dev.mise.pmset-drift-watch.plist"
  run row_eval X08
  [ "$status" -eq 1 ]; [[ "$output" == *"watched paths"* ]]
}

@test "S13 Mac cutover: mise that always fails is red" {
  mac_good; stub mise <<<'exit 42'
  run row_eval X08
  [ "$status" -eq 1 ]
}

@test "S13 Mac cutover: a job disabled before M7 and enabled now is red" {
  mac_good; printf '\t"dev.mise.mcp-memory" => enabled\n' >"$T/launchd/disabled"
  run row_eval X08
  [ "$status" -eq 1 ]; [[ "$output" == *"was disabled"* ]]
}

@test "S13 Mac cutover: no LaunchAgent snapshot from before M7 is incomplete" {
  mac_good; rm "$REVAMP_LAUNCHD_SNAPSHOT"
  run row_eval X08
  [ "$status" -eq 2 ]
}

@test "S13 Mac cutover: a missing preference is red" {
  mac_good; printf 'com.apple.dock tilesize 36\n' >"$T/defaults.db"
  run row_eval X13
  [ "$status" -eq 1 ]; [[ "$output" == *"differ"* ]]
}

@test "S13 Mac cutover: lost mas exclusions are red" {
  mac_good; printf '[mas]\nexclude = [497799835]\n# 310633997\n' >"$T/home/.config/topgrade.toml"
  run row_eval X14
  [ "$status" -eq 1 ]; [[ "$output" == *310633997* ]]
}

@test "S13 Mac cutover: deleted scripts with no working replacement are red" {
  mac_good; stub topgrade <<<'exit 42'
  run row_eval X19
  [ "$status" -eq 1 ]
}

@test "S13 enrollment choice: Q2 copies passes after a chezmoi add/forget round trip" {
  [ -e "$T/sys/chezmoi" ] || { echo "chezmoi is needed for this control" >&2; false; }
  printf 'id\tanswer\tsource\nQ2\ta (copies)\towner\n' >"$REVAMP_DECISIONS"
  run row_eval X10
  [ "$status" -eq 0 ]
}

@test "S13 enrollment choice: a private umask still exercises add and forget" {
  printf 'id\tanswer\tsource\nQ2\ta (copies)\towner\n' >"$REVAMP_DECISIONS"
  umask 077
  run row_eval X10
  [ "$status" -eq 0 ]
  [ "$(umask)" = 0077 ]
}

@test "S13 enrollment choice: Q2 copies with the scripts still tracked is red" {
  printf 'id\tanswer\tsource\nQ2\ta (copies)\towner\n' >"$REVAMP_DECISIONS"
  commit_files "$T/apps/tooling/dotfiles" bin/dotfiles-add
  run row_eval X10
  [ "$status" -eq 1 ]
}

@test "S13 enrollment choice: Q2 links passes when both scripts stay and parse" {
  printf 'id\tanswer\tsource\nQ2\tb (links)\towner\n' >"$REVAMP_DECISIONS"
  commit_files "$T/apps/tooling/dotfiles" bin/dotfiles-add bin/dotfiles-unmanage
  printf '#!/bin/bash\necho ok\n' | tee "$T/apps/tooling/dotfiles/bin/dotfiles-add" >"$T/apps/tooling/dotfiles/bin/dotfiles-unmanage"
  chmod +x "$T/apps/tooling/dotfiles/bin/dotfiles-add" "$T/apps/tooling/dotfiles/bin/dotfiles-unmanage"
  run row_eval X10
  [ "$status" -eq 0 ]
}

@test "S13 enrollment choice: no Q2 answer is red" {
  printf 'id\tanswer\tsource\n' >"$REVAMP_DECISIONS"
  run row_eval X10
  [ "$status" -eq 1 ]; [[ "$output" == *Q2* ]]
}

@test "S13 Mac cutover: a missing dotfiles repo is incomplete" {
  mac_good; rm -rf "$T/apps/tooling/dotfiles"
  run story_S13
  [ "$status" -eq 2 ]
}

# -------------------------------------------------------- Mac rollback

@test "Mac rollback: restored LaunchAgent state equal to the snapshot passes" {
  touch "$T/home/Library/LaunchAgents/com.agentbrew.ollama.plist" "$T/launchd/loaded/com.agentbrew.ollama"
  printf '\t"com.dotfiles.ollama" => disabled\n' >"$T/launchd/disabled"
  launchd_state com.agentbrew.ollama com.dotfiles.ollama >"$T/snap"
  run launchd_rollback_ok "$T/snap"
  [ "$status" -eq 0 ]
}

@test "Mac rollback: a job left unloaded after the undo is red" {
  touch "$T/home/Library/LaunchAgents/com.agentbrew.ollama.plist" "$T/launchd/loaded/com.agentbrew.ollama"
  launchd_state com.agentbrew.ollama >"$T/snap"
  rm "$T/launchd/loaded/com.agentbrew.ollama"
  run launchd_rollback_ok "$T/snap"
  [ "$status" -eq 1 ]
}

@test "Mac rollback: a disabled override not restored is red" {
  printf '\t"com.dotfiles.ollama" => disabled\n' >"$T/launchd/disabled"
  launchd_state com.dotfiles.ollama >"$T/snap"
  : >"$T/launchd/disabled"
  run launchd_rollback_ok "$T/snap"
  [ "$status" -eq 1 ]
}

@test "Mac rollback: changed loaded arguments are red" {
  plist_with_watchpaths "$T/home/Library/LaunchAgents/com.dotfiles.pmset-drift-watch.plist"
  launchd_state com.dotfiles.pmset-drift-watch >"$T/snap"
  plutil -replace ProgramArguments -json '["/bin/echo","other"]' "$T/home/Library/LaunchAgents/com.dotfiles.pmset-drift-watch.plist"
  run launchd_rollback_ok "$T/snap"
  [ "$status" -eq 1 ]
}

@test "Mac rollback: live arguments that differ from the snapshot are red" {
  plist_with_watchpaths "$T/home/Library/LaunchAgents/com.dotfiles.pmset-drift-watch.plist"
  load_job com.dotfiles.pmset-drift-watch /bin/echo drift
  launchd_state com.dotfiles.pmset-drift-watch >"$T/snap"
  load_job com.dotfiles.pmset-drift-watch /bin/echo other
  run launchd_rollback_ok "$T/snap"
  [ "$status" -eq 1 ]
}

@test "Mac rollback: loading a retired job on purpose is red" {
  launchd_state com.dotfiles.mcp-memory >"$T/snap" # retired: no plist, not loaded
  touch "$T/home/Library/LaunchAgents/com.dotfiles.mcp-memory.plist" "$T/launchd/loaded/com.dotfiles.mcp-memory"
  run launchd_rollback_ok "$T/snap"
  [ "$status" -eq 1 ]; [[ "$output" == *"differs from the snapshot"* ]]
}

# The fallback launcher is the LaunchAgent of ours that runs `ollama serve`.
ollama_rollback_fixture() { # the fallback launcher stays loaded, as recorded
  ollama_good
  touch "$T/home/Library/LaunchAgents/com.agentbrew.ollama.plist" "$T/launchd/loaded/com.agentbrew.ollama"
  launchd_state com.agentbrew.ollama >"$T/snap"
}

@test "Mac rollback: Ollama served by the recorded owner passes" {
  ollama_rollback_fixture; ollama_owner_record >"$T/owner"
  run ollama_rollback_ok "$T/snap" "$T/owner"
  [ "$status" -eq 0 ]
}

@test "Mac rollback: the app serves and the fallback launcher is stopped is red" {
  ollama_rollback_fixture
  printf '/opt/homebrew/bin/ollama\t/sbin/launchd\n' >"$T/owner" # recorded: the launcher served
  run ollama_rollback_ok "$T/snap" "$T/owner"                     # now: the app serves, HTTP answers
  [ "$status" -eq 1 ]; [[ "$output" == *"not the recorded owner"* ]]
}

@test "Mac rollback: an Ollama listener of another process is red" {
  ollama_rollback_fixture; ollama_owner_record >"$T/owner"
  echo 2000 >"$T/listeners"
  run ollama_rollback_ok "$T/snap" "$T/owner"
  [ "$status" -eq 1 ]; [[ "$output" == *"not the recorded owner"* ]]
}

@test "Mac rollback: the fallback launcher left unloaded is red even when Ollama answers" {
  ollama_rollback_fixture; ollama_owner_record >"$T/owner"
  rm "$T/launchd/loaded/com.agentbrew.ollama"
  run ollama_rollback_ok "$T/snap" "$T/owner"
  [ "$status" -eq 1 ]; [[ "$output" == *"differs from the snapshot"* ]]
}

@test "Mac rollback: no Ollama owner record is incomplete" {
  ollama_rollback_fixture
  run ollama_rollback_ok "$T/snap" "$T/no-owner"
  [ "$status" -eq 2 ]
}

@test "Mac rollback: no visible Ollama listener is incomplete" {
  ollama_rollback_fixture; ollama_owner_record >"$T/owner"
  : >"$T/listeners"
  run ollama_rollback_ok "$T/snap" "$T/owner"
  [ "$status" -eq 2 ]
}

@test "Mac rollback: chezmoi apply --exclude=scripts restores files and runs no script" {
  [ -e "$T/sys/chezmoi" ] || { echo "chezmoi is needed for this control" >&2; false; }
  run check_chezmoi_rollback_no_scripts
  echo "$output"
  [ "$status" -eq 0 ]
}

@test "Mac rollback: a plain chezmoi apply runs the run_onchange script and is red" {
  [ -e "$T/sys/chezmoi" ] || { echo "chezmoi is needed for this control" >&2; false; }
  CHEZMOI_ROLLBACK_ARGS=""
  run check_chezmoi_rollback_no_scripts
  [ "$status" -eq 1 ]; [[ "$output" == *"ran a run_onchange script"* ]]
}

@test "Mac rollback: an apply that also skips files is red" {
  [ -e "$T/sys/chezmoi" ] || { echo "chezmoi is needed for this control" >&2; false; }
  CHEZMOI_ROLLBACK_ARGS="--exclude=scripts,files"
  run check_chezmoi_rollback_no_scripts
  [ "$status" -eq 1 ]; [[ "$output" == *"did not restore the managed file"* ]]
}

# ------------------------------------------- memory maintenance survivor

MAINTAIN=com.agentbrew.mcp-memory-maintain
maintain_print() { # runs, last exit code, state [trigger line]: what `launchctl print` shows
  mkdir -p "$T/launchd/print"
  printf '\tstate = %s\n\truns = %s\n\tlast exit code = %s\n\tevent triggers = {\n\t\t%s.1 => {\n\t\t\t%s\n\t\t}\n\t}\n' \
    "$3" "$1" "$2" "$MAINTAIN" "${4-stream = com.apple.launchd.calendarinterval}" >"$T/launchd/print/$MAINTAIN"
}

# The surviving job: loaded, scheduled at 03:15, 3 runs so far. A kickstart runs it
# once with exit code $MAINTAIN_EXIT and writes a new backup; verify-backup reads the
# newest one and reports $BACKUP_OK.
maintain_fixture() {
  touch "$T/launchd/loaded/$MAINTAIN"; maintain_print 3 0 "not running"
  mkdir -p "$T/launchd/kick" "$T/backups"; echo "$T/backups/old.db" >"$T/newest"
  { echo '#!/bin/bash'
    declare -f maintain_print
    echo "T='$T' MAINTAIN='$MAINTAIN'"
    echo 'maintain_print 4 "${MAINTAIN_EXIT:-0}" "not running"'
    echo '[ -n "${NO_NEW_BACKUP:-}" ] || echo "$T/backups/new.db" >"$T/newest"'; } >"$T/launchd/kick/$MAINTAIN"
  chmod +x "$T/launchd/kick/$MAINTAIN"
  stub agentbrew <<'SH'
[ "$*" = "memory verify-backup --json" ] || exit 64
ok="${BACKUP_OK:-true}"
printf '{"path":"%s","ok":%s,"activeCount":7}\n' "$(cat "$FIX/newest")" "$ok"
[ "$ok" = true ]
SH
  MAINTAIN_POLL=0.1 MAINTAIN_WAIT=2
}

@test "Memory survivor: a scheduled job that runs with exit 0 and leaves a valid backup passes" {
  maintain_fixture
  run memory_maintain_survivor_ok
  echo "$output"
  [ "$status" -eq 0 ]
}

@test "Memory survivor: a job with a run interval also counts as scheduled" {
  maintain_fixture; maintain_print 3 0 "not running" "run interval = 86400 seconds"
  run memory_maintain_survivor_ok
  [ "$status" -eq 0 ]
}

@test "Memory survivor: the job not loaded is red" {
  maintain_fixture; rm "$T/launchd/loaded/$MAINTAIN"
  run memory_maintain_survivor_ok
  [ "$status" -eq 1 ]; [[ "$output" == *"is not loaded"* ]]
}

@test "Memory survivor: a loaded job with no schedule trigger is red" {
  maintain_fixture; maintain_print 3 0 "not running" "stream = com.apple.notifyd.matching"
  run memory_maintain_survivor_ok
  [ "$status" -eq 1 ]; [[ "$output" == *"no schedule trigger"* ]]
}

@test "Memory survivor: a failed kickstart is red" {
  maintain_fixture; rm "$T/launchd/kick/$MAINTAIN"
  run memory_maintain_survivor_ok
  [ "$status" -eq 1 ]; [[ "$output" == *"kickstart"*"exited 1"* ]]
}

@test "Memory survivor: a run that exits non-zero is red" {
  maintain_fixture; export MAINTAIN_EXIT=1
  run memory_maintain_survivor_ok
  [ "$status" -eq 1 ]; [[ "$output" == *"run exited 1"* ]]
}

@test "Memory survivor: a run that never finishes is red" {
  maintain_fixture; printf '#!/bin/bash\nexit 0\n' >"$T/launchd/kick/$MAINTAIN"
  run memory_maintain_survivor_ok
  [ "$status" -eq 1 ]; [[ "$output" == *"did not finish a run"* ]]
}

@test "Memory survivor: a run that writes no new backup is red" {
  maintain_fixture; export NO_NEW_BACKUP=1
  run memory_maintain_survivor_ok
  [ "$status" -eq 1 ]; [[ "$output" == *"no new backup"* ]]
}

@test "Memory survivor: a new backup that fails verify-backup is red" {
  maintain_fixture; export BACKUP_OK=false
  run memory_maintain_survivor_ok
  [ "$status" -eq 1 ]; [[ "$output" == *"verify-backup fails"* ]]
}

@test "Memory survivor: a denied launchctl query is incomplete" {
  maintain_fixture; touch "$T/launchd/denied/$MAINTAIN"
  run memory_maintain_survivor_ok
  [ "$status" -eq 2 ]
}

# ---------------------------------------------------- gitleaks reproduction

gitleaks_like_8_30_1() { # built-in github-pat rule only with [extend] useDefault
  stub gitleaks <<'EOF'
[ "$1" = version ] && { echo 8.30.1; exit 0; }
dir="$2" cfg="" code=1 prev=""
for a in "$@"; do
  [ "$prev" = --config ] && cfg="$a"; [ "$prev" = --exit-code ] && code="$a"; prev="$a"
done
grep -rqE 'DEMO_SENTINEL_[0-9]{4}' "$dir" && exit "$code"
grep -q useDefault "$cfg" && grep -rqE 'ghp_[0-9a-zA-Z]{36}' "$dir" && exit "$code"
exit 0
EOF
}

@test "gitleaks repro: the synthetic token is the same on every run and has the classic token shape" {
  run bash "$REAL_DIR/gitleaks-repro.sh" token
  [ "$status" -eq 0 ]; [[ "$output" =~ ^ghp_[0-9a-f]{36}$ ]]
  [ "$output" = "$(bash "$REAL_DIR/gitleaks-repro.sh" token)" ]
}

@test "gitleaks repro: 0/42/0 without useDefault and 0/42/42 with it pass" {
  gitleaks_like_8_30_1
  run bash "$REAL_DIR/gitleaks-repro.sh"
  [ "$status" -eq 0 ]
  [[ "$output" =~ custom-only\ +0/42/0\ +want\ 0/42/0\ +pass ]]
  [[ "$output" =~ extend\ +0/42/42\ +want\ 0/42/42\ +pass ]]
}

@test "gitleaks repro: a scanner that misses the token even with useDefault fails" {
  stub gitleaks <<'EOF'
[ "$1" = version ] && { echo 8.30.1; exit 0; }
code=1 prev=""; for a in "$@"; do [ "$prev" = --exit-code ] && code="$a"; prev="$a"; done
grep -rqE 'DEMO_SENTINEL_[0-9]{4}' "$2" && exit "$code"; exit 0
EOF
  run bash "$REAL_DIR/gitleaks-repro.sh"
  [ "$status" -eq 1 ]; [[ "$output" =~ extend\ +0/42/0\ +want\ 0/42/42\ +fail ]]
}

@test "gitleaks repro: no gitleaks exits 2" {
  run env PATH="/usr/bin:/bin" bash "$REAL_DIR/gitleaks-repro.sh"
  [ "$status" -eq 2 ]
}

@test "plugin bundle trial: the bundle follows Agent Plugins 1.0 and both marketplaces point at it" {
  run bash "$REAL_DIR/plugin-bundle-trial.sh" bundle "$T/b"
  [ "$status" -eq 0 ]
  p="$T/b/plugins/ab-trial"
  [ "$(jq -r '."$schema"' "$p/plugin.json")" = https://agent-plugins.org/schemas/1.0.0/plugin.schema.json ]
  [ "$(jq -r '.name + " " + .version' "$p/plugin.json")" = "ab-trial 1.0.0" ]
  [ "$(jq -r '."$schema"' "$p/mcp.json")" = https://agent-plugins.org/schemas/1.0.0/mcp.schema.json ]
  [ "$(jq -r '.mcpServers["ab-trial-mcp"].type' "$p/mcp.json")" = stdio ]
  grep -qx 'name: ab-trial-skill' "$p/skills/ab-trial-skill/SKILL.md"
  [ "$(jq -r '.plugins[0].source.path' "$T/b/.agents/plugins/marketplace.json")" = ./plugins/ab-trial ]
  [ "$(jq -r '.plugins[0].source' "$T/b/.claude-plugin/marketplace.json")" = ./plugins/ab-trial ]
}

@test "plugin bundle trial: a missing agent CLI exits 2 before any install" {
  stub node <<'EOF'
exit 0
EOF
  run bash "$REAL_DIR/plugin-bundle-trial.sh"
  [ "$status" -eq 2 ]; [[ "$output" =~ "codex is not installed" ]]
}

@test "gauge regression: missing timeout makes the plugin trial incomplete" {
  local tool isolated="$T/no-timeout"
  mkdir -p "$isolated"
  for tool in cat dirname env find grep jq mkdir mktemp rm sed sort tail tr; do
    ln -s "$(command -v "$tool")" "$isolated/$tool"
  done
  for tool in node codex claude; do
    stub "$tool" <<<'exit 0'
    ln -s "$T/bin/$tool" "$isolated/$tool"
  done
  run env PATH="$isolated" /bin/bash "$REAL_DIR/plugin-bundle-trial.sh"
  [ "$status" -eq 2 ]; [[ "$output" == *"timeout is not installed"* ]]
  [[ "$output" != *"verdict"* ]]
}

@test "plugin bundle trial: a failed marketplace add exits 2 and names the command, not a pivot" {
  stub timeout <<<'shift; "$@"'
  stub node <<<'exit 0'
  stub codex <<<'echo "codex boom: $*" >&2; exit 1'
  stub claude <<<'exit 1'
  run bash "$REAL_DIR/plugin-bundle-trial.sh"
  [ "$status" -eq 2 ]
  [[ "$output" == *"codex plugin marketplace add failed (exit 1)"* ]]
  [[ "$output" == *"codex boom: plugin marketplace add"* ]]
  [[ "$output" != *"verdict"* ]]
}

@test "plugin bundle trial: a missing Codex cache is a failing row; a failed Claude marketplace add exits 2" {
  stub node <<<'echo "{}"'
  stub timeout <<<'shift; "$@"'
  stub codex <<<'exit 0'
  stub claude <<<'[ "$2 $3" = "marketplace add" ] && exit 3; exit 0'
  run bash "$REAL_DIR/plugin-bundle-trial.sh"
  [ "$status" -eq 2 ]
  [[ "$output" == *"codex   install"* ]]
  [[ "$output" == *"codex   update   fail  cached=[]"* ]]
  [[ "$output" == *"claude plugin marketplace add failed (exit 3)"* ]]
  [[ "$output" != *"verdict"* ]]
}

# --------------------------------------------------------------------- S14

@test "S14 positive: no launcher of ours and the app owns the port" {
  ollama_good
  run story_S14
  [ "$status" -eq 0 ]
}

@test "S14 false success: an unrelated HTTP responder is red" {
  ollama_good; stub curl <<<'echo not-ollama'
  run story_S14
  [ "$status" -eq 1 ]; [[ "$output" == *"not as Ollama"* ]]
}

@test "S14 false success: a listener owned by another process is red" {
  ollama_good
  stub ps <<<'echo /usr/local/bin/ollama'
  run story_S14
  [ "$status" -eq 1 ]; [[ "$output" == *"not the Ollama app"* ]]
}

@test "S14 false success: a launcher plist still installed is red" {
  ollama_good; touch "$T/home/Library/LaunchAgents/com.agentbrew.ollama.plist"
  run story_S14
  [ "$status" -eq 1 ]
}

@test "S14 unavailable evidence: an unreadable LaunchAgents folder is incomplete" {
  ollama_good; rm -rf "$T/home/Library/LaunchAgents"
  run story_S14
  [ "$status" -eq 2 ]
}

# ------------------------------------------------ S15 replacement behavior (X09)

@test "S15 replacement behavior: no Python and a restic round trip pass" {
  careerbrew_stub restic
  run story_S15
  [ "$status" -eq 0 ]
}

@test "backup retirement: the native backup leaves the checkout Python link alone" {
  [ "$CAREERBREW" = "$T/apps/careerbrew" ]
  [ "$REVAMP_SETTINGS" = "$T/home/.config/revamp/settings.env" ]
  careerbrew_stub restic
  mkdir -p "$CAREERBREW/.venv/bin"
  ln -s /fixture/original-python "$CAREERBREW/.venv/bin/python"
  stub careerbrew <<'EOF'
ln -sfn "$HOME/rebuilt-python" "$FIX/apps/careerbrew/.venv/bin/python"
EOF
  local before
  before="$(readlink "$CAREERBREW/.venv/bin/python")"
  for attempt in 1 2 3; do
    run check_careerbrew_uses_restic
    [ "$(readlink "$CAREERBREW/.venv/bin/python")" = "$before" ]
    [ "$status" -eq 0 ]
  done
}

@test "backup retirement: BASH_ENV cannot replace restic in the backup process" {
  careerbrew_stub restic; bash_env_shadow restic
  BASH_ENV="$T/bash-env.sh" run check_careerbrew_uses_restic
  [ "$status" -eq 0 ]
}

@test "backup retirement: an adapter that never calls restic is red, even when its code names restic" {
  careerbrew_stub no-restic; commit_files "$T/apps/careerbrew" crates/vault/src/backup.rs
  echo 'Command::new("restic")' >"$T/apps/careerbrew/crates/vault/src/backup.rs"
  run story_S15
  [ "$status" -eq 1 ]; [[ "$output" == *"did not create exactly one restic snapshot"* ]]
}

@test "backup retirement: a snapshots tag named backup is red" {
  careerbrew_stub snapshots
  run check_careerbrew_uses_restic
  [ "$status" -eq 1 ]
  [ "$output" = "RED: the careerbrew command did not create exactly one restic snapshot" ]
}

@test "backup retirement: backup help does not create a snapshot" {
  careerbrew_stub help
  run check_careerbrew_uses_restic
  [ "$status" -eq 1 ]
  [ "$output" = "RED: the careerbrew command did not create exactly one restic snapshot" ]
}

@test "backup retirement: a dry run does not create a snapshot" {
  careerbrew_stub dry-run
  run check_careerbrew_uses_restic
  [ "$status" -eq 1 ]
  [ "$output" = "RED: the careerbrew command did not create exactly one restic snapshot" ]
}

@test "backup retirement: a launcher override without a native binary is incomplete" {
  printf '#!/bin/bash\ntouch "%s/launcher-ran"\n' "$T" >"$T/bin/careerbrew"
  chmod +x "$T/bin/careerbrew"
  export REVAMP_BACKUP_CMD="careerbrew backup create"
  source "$REAL_DIR/tests/helpers.bash"
  run check_careerbrew_uses_restic
  [ "$status" -eq 2 ]; [[ "$output" == *"native careerbrew binary is missing"* ]]
  [ ! -e "$T/launcher-ran" ]
}

@test "S15 replacement behavior: restic that cannot restore is red" {
  stub restic <<<'exit 0'
  run story_S15
  [ "$status" -eq 1 ]; [[ "$output" == *"same bytes"* ]]
}

@test "S15 replacement behavior: no restic at all is red" {
  missing_restic() { PATH="$T/bin" check_restic_roundtrip; }
  run missing_restic
  [ "$status" -eq 1 ]
  [[ "$output" == *"restic is not installed"* ]]
}

# --------------------------------------------------------------------- S16

parity() { commit_files "$T/apps/careerbrew" docs/job-search-parity.md; printf '%s\n' "$@" >"$T/apps/careerbrew/docs/job-search-parity.md"; }

features() { printf '%s\n' '# fixture inventory' 'feeds' 'alerts' >"$REVAMP_JOB_FEATURES"; }

@test "S16 positive: a parity record with a candidate and a pass row per feature passes" {
  features; parity 'candidate: career-ops@abc1234' '| feature | result |' '| feeds | pass |' '| alerts | pass |'
  run story_S16
  [ "$status" -eq 0 ]
}

@test "S16 green: the gauge counts every listed feature from the same Markdown record" {
  metrics_fixture
  cp "$REAL_DIR/data/job-search-features.txt" "$REVAMP_JOB_FEATURES"
  local listed
  listed="$(grep -v '^[[:space:]]*#' "$REVAMP_JOB_FEATURES" | grep .)"
  local count
  count="$(sort -fu <<<"$listed" | grep -c .)"
  grep -Fxq "job_search_parity_pass|S16|features|up|$count|$count" "$REAL_DIR/metrics.sh"
  parity 'candidate: career-ops@abc1234' "$(printf '%s\n' "$listed" | sed 's/.*/| & | pass |/')"
  run story_S16
  [ "$status" -eq 0 ]
  REVAMP_GAUGES='job_search_parity_pass|S16|features|up|features_listed' run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge job_search_parity_pass | jq -e --argjson n "$(grep -c . <<<"$listed")" \
    '.readable == true and .value == $n and .target == $n and .success_met == true'
}

@test "S16 unavailable evidence: an unreadable parity record is incomplete" {
  features; parity '| feeds | pass |'; rm "$T/apps/careerbrew/docs/job-search-parity.md"
  run story_S16
  [ "$status" -eq 2 ]
}

@test "S16 false success: a parity record with no rows is red" {
  features; parity '# empty'
  run story_S16
  [ "$status" -eq 1 ]
}

@test "S16 false success: a fail row is red" {
  features; parity 'candidate: career-ops@abc1234' '| feeds | pass |' '| alerts | fail |'
  run story_S16
  [ "$status" -eq 1 ]
}

# ------------------------------------------ S17 contribution outcome/lifecycle

R7=https://github.com/dyoshikawa/rulesync/pull/7 R8=https://github.com/jdx/mise/pull/8
R14=https://github.com/topgrade-rs/topgrade/pull/14 R26=https://github.com/doobidoo/mcp-memory-service/pull/26

four_prs() { # state for X07 X08 X14 X26, each in its expected upstream repo and naming its feature
  set_upstream X07=$R7 X08=$R8 X14=$R14 X26=$R26
  printf '%s\n' "$R7 $1 feat: --strict flag fails on a skipped target" "$R8 $2 feat: launchd watch_paths" \
    "$R14 $3 feat(mas): exclude apps by id" "$R26 $4 fix: install_macos_service import" >"$T/pr-states"
  stub_gh
}

contrib_good() { # the behavior each of the four contributions was for works
  mac_good; stub_agentbrew; mms_fixture good
}

@test "S17 contribution lifecycle: the real replace list tracks all four M14 contributions" {
  for id in X07 X08 X14 X26; do
    v="$(awk -F'\t' -v id="$id" '$1 == id { print $6 }' "$REAL_DIR/replacements.tsv")"
    [ -n "$v" ] && [ "$v" != "-" ]
    f="$(awk -F'\t' -v id="$id" '$1 == id { print $8 }' "$REAL_DIR/replacements.tsv")"
    [ -n "$f" ] && [ "$f" != "-" ]
  done
}

@test "S17 contribution outcome: four merged PRs pass and are reported as landed" {
  contrib_good; four_prs MERGED MERGED MERGED MERGED
  run story_S17
  [ "$status" -eq 0 ]; [[ "$output" == *"landed: X07 X08 X14 X26"* ]]
}

@test "S17 contribution outcome: closed unmerged with a failing fallback is red" {
  mms_fixture broken-import; four_prs CLOSED CLOSED CLOSED CLOSED
  run story_S17
  [ "$status" -eq 1 ]; [[ "$output" == *"declined and fallback fails"* ]]
}

@test "S17 contribution outcome: closed unmerged is not landed; it passes only with a working fallback" {
  contrib_good; four_prs MERGED MERGED CLOSED MERGED; mas_script working
  run story_S17
  [ "$status" -eq 0 ]
  [[ "$output" == *"landed: X07 X08 X26"* ]]
  [[ "$output" == *"declined with a working fallback: X14"* ]]
}

@test "S17 contribution outcome: an open or unfiled PR is red" {
  four_prs MERGED OPEN MERGED MERGED; set_upstream X26=pending
  run story_S17
  [ "$status" -eq 1 ]; [[ "$output" == *"X08"* ]]; [[ "$output" == *"X26"* ]]
}

@test "S17 contribution outcome: an untracked M14 contribution is red" {
  contrib_good; four_prs MERGED MERGED MERGED MERGED; set_upstream X07=-
  run story_S17
  [ "$status" -eq 1 ]; [[ "$output" == *"X07 is not tracked"* ]]
}

# --------------------------- upstream fallback deadline (M12, six weeks open)
# STORY_NOW is 2026-12-07T13:26:40Z, so six weeks earlier is 2026-10-26T13:26:40Z.

x07_open() { # createdAt of an open X07 PR in the expected upstream repo
  set_upstream X07=$R7
  echo "$R7 OPEN feat: strict staging output" >"$T/pr-states"
  echo "$R7 $1" >"$T/pr-created"; stub_gh
}

x07_fallback() { # good: our own sync works; fail: the renderer came back
  stub_agentbrew good
  [ "$1" = good ] || commit_files "$T/apps/tooling/agentbrew" src/sync/rulesync-render.ts
}

@test "upstream fallback deadline: an open PR younger than six weeks waits, even with a working fallback" {
  x07_fallback good; x07_open 2026-10-27T00:00:00Z
  run row_eval X07
  [ "$status" -eq 1 ]; [[ "$output" == *"still open"* ]]; [[ "$output" == *"fallback deadline 2026-12-08"* ]]
}

@test "upstream fallback deadline: at six weeks open, a working fallback passes and is labelled fallback" {
  x07_fallback good; x07_open 2026-10-26T13:26:40Z
  run row_eval X07
  [ "$status" -eq 0 ]; [[ "$output" == *"done by fallback (upstream open past the six-week deadline)"* ]]
}

@test "upstream fallback deadline: past six weeks open, a broken fallback stays red" {
  x07_fallback fail; x07_open 2026-10-01T00:00:00Z
  run row_eval X07
  [ "$status" -eq 1 ]; [[ "$output" == *"fallback"* ]]; [[ "$output" != *"done by fallback"* ]]
}

@test "upstream fallback deadline: an open PR with no creation time is incomplete" {
  x07_fallback good; x07_open none
  run row_eval X07
  [ "$status" -eq 2 ]; [[ "$output" == *"creation time"* ]]
}

@test "upstream fallback deadline: a working fallback past the deadline does not count as merged" {
  contrib_good; four_prs OPEN MERGED MERGED MERGED; x07_fallback good
  echo "$R7 2026-10-01T00:00:00Z" >"$T/pr-created"
  run story_S17
  [ "$status" -eq 0 ]
  [[ "$output" == *"landed: X08 X14 X26;"* ]]
  [[ "$output" == *"open past the six-week deadline with a working fallback: X07"* ]]
}

@test "upstream deadline admits only a proven fallback (S12 and S17)" {
  contrib_good; four_prs OPEN MERGED MERGED MERGED; x07_fallback good
  run story_S12
  [ "$status" -eq 1 ]
  run story_S17
  [ "$status" -eq 1 ]; [[ "$output" == *"X07: upstream PR still open"* ]]
  echo "$R7 2026-10-01T00:00:00Z" >"$T/pr-created"
  run story_S12
  [ "$status" -eq 0 ]; [[ "$output" == *"kept our own path"* ]]
  run story_S17
  [ "$status" -eq 0 ]
  commit_files "$T/apps/tooling/agentbrew" src/sync/rulesync-render.ts
  run story_S12
  [ "$status" -eq 1 ]
  run story_S17
  [ "$status" -eq 1 ]; [[ "$output" == *"X07: open past the six-week deadline and fallback fails"* ]]
}

@test "S17 unavailable evidence: unreadable GitHub is incomplete" {
  four_prs MERGED MERGED MERGED MERGED; export GH_FAIL=1
  run story_S17
  [ "$status" -eq 2 ]
}

# --------------------------------------------------------------------- S18

@test "S18 positive: a core row whose behavior check passes is done" {
  { head -1 "$REAL_DIR/replacements.tsv"; grep $'^X12\t' "$REAL_DIR/replacements.tsv"; } >"$REVAMP_MANIFEST"
  scaffold_fixture copier
  copier_stub
  run story_S18
  [ "$status" -eq 0 ]
}

@test "S18 false success: a header-only replace list is red" {
  head -1 "$REAL_DIR/replacements.tsv" >"$REVAMP_MANIFEST"
  run story_S18
  [ "$status" -eq 1 ]; [[ "$output" == *"no core rows"* ]]
}

@test "S18 false success: a core row with no check is red" {
  { head -1 "$REAL_DIR/replacements.tsv"; printf 'X99\tWRAP\t-\t-\t-\t-\tcore\t-\n'; } >"$REVAMP_MANIFEST"
  run story_S18
  [ "$status" -eq 1 ]
}

@test "S18 false success: X26 with no upstream PR is red" {
  set_upstream X26=pending
  run row_eval X26
  [ "$status" -eq 1 ]; [[ "$output" == *"not filed"* ]]
}

@test "S18 unavailable evidence: an unreadable replace list is incomplete" {
  rm "$REVAMP_MANIFEST"
  run story_S18
  [ "$status" -eq 2 ]
}

# --------------------------------------------------------------------- S19

@test "S19 positive: no docs/plans files and a plan issue pass" {
  stub_gh
  run story_S19
  [ "$status" -eq 0 ]
}

@test "S19 false success: a tracked plan is red" {
  commit_files "$T/apps/tooling/agentbrew" docs/plans/x.md
  run story_S19
  [ "$status" -eq 1 ]
}

@test "S19 unavailable evidence: a failed file listing is incomplete" {
  rm -rf "$T/apps/tooling/dotfiles/.git"
  run story_S19
  [ "$status" -eq 2 ]
}

# ------------------------------------------------------- dashboard refresh

full_run_from_baseline() { # baseline rows plus a red row for each story added after it
  cp "$REAL_DIR/baseline-2026-12-06.tsv" "$T/base.tsv"
  sed -n 's/^| \(S[0-9][0-9]*\) |.*/\1/p' "$REAL_DIR/STORIES.md" | while read -r s; do
    grep -q "^$s"$'\t' "$T/base.tsv" || printf '%s\tred\tadded after the baseline\n' "$s" >>"$T/base.tsv"
  done
}

run_receipt() { # tsv: the receipt run.sh writes for it
  local f="$1"
  { echo 'finished=2026-12-07 09:00:00 EST'; echo 'revision=abc1234'
    echo "results=$(($(wc -l <"$f") - 1))"
    for st in green red incomplete; do echo "$st=$(awk -F'\t' -v s="$st" 'NR > 1 && $2 == s' "$f" | wc -l | tr -d ' ')"; done
    echo "tsv_sha256=$(shasum -a 256 "$f" | cut -d' ' -f1)"; } >"$f.receipt"
}

@test "dashboard receipt parity" {
  full_run_from_baseline; cp "$T/base.tsv" "$T/run.tsv"; run_receipt "$T/run.tsv"
  run python3 -I "$REAL_DIR/dashboard_stories.py" "$T/run.tsv"
  [ "$status" -eq 0 ]
  # a hand-made TSV with no receipt
  rm "$T/run.tsv.receipt"
  run python3 -I "$REAL_DIR/dashboard_stories.py" "$T/run.tsv"
  [ "$status" -ne 0 ]; [[ "$output" == *"no run.sh receipt"* ]]
  # every row turned green by hand after the run: the sha256 no longer matches
  run_receipt "$T/run.tsv"; awk -F'\t' -v OFS='\t' 'NR > 1 { $2 = "green" } { print }' "$T/run.tsv" >"$T/r2" && mv "$T/r2" "$T/run.tsv"
  run python3 -I "$REAL_DIR/dashboard_stories.py" "$T/run.tsv"
  [ "$status" -ne 0 ]; [[ "$output" == *"sha256 differs"* ]]
  # a receipt whose counts disagree with its TSV
  run_receipt "$T/run.tsv"; sed -i.bak 's/^green=.*/green=0/' "$T/run.tsv.receipt"
  run python3 -I "$REAL_DIR/dashboard_stories.py" "$T/run.tsv"
  [ "$status" -ne 0 ]; [[ "$output" == *"the receipt says green=0"* ]]
  # two conflicting rows for one story
  printf 'S01\tred\tlater row\n' >>"$T/run.tsv"; run_receipt "$T/run.tsv"
  run python3 -I "$REAL_DIR/dashboard_stories.py" "$T/run.tsv"
  [ "$status" -ne 0 ]; [[ "$output" == *"more than one row"* ]]
}

@test "dashboard refresh: one row turned green moves the count 0 to 1 and keeps the baseline" {
  full_run_from_baseline; cp "$T/base.tsv" "$T/run.tsv"; run_receipt "$T/run.tsv"
  run python3 -I "$REAL_DIR/dashboard_stories.py" "$T/run.tsv" "$REAL_DIR/baseline-2026-12-06.tsv"
  [ "$status" -eq 0 ]
  [ "$(jq .green <<<"$output")" -eq 0 ]
  awk -F'\t' -v OFS='\t' '$1 == "S01" { $2 = "green"; $3 = "" } { print }' "$T/base.tsv" >"$T/run.tsv"
  run_receipt "$T/run.tsv"
  run python3 -I "$REAL_DIR/dashboard_stories.py" "$T/run.tsv" "$REAL_DIR/baseline-2026-12-06.tsv"
  [ "$status" -eq 0 ]
  [ "$(jq .green <<<"$output")" -eq 1 ]
  jq -r .kpi <<<"$output" | grep -q "1 of $(grep -cE '^\| S[0-9]+ \|' "$REAL_DIR/STORIES.md")"
  jq -r .section <<<"$output" | grep -q 'S01</td><td>As the owner, I can undo the revamp in any repo with one tag</td><td>.*pill pass'
  jq -r .section <<<"$output" | grep -q 'Baseline 2026-12-06: 0 of 19 green'
  jq -r .section <<<"$output" | grep -q 'abc1234'
}

@test "prestart render writes no bytecode next to the scripts" {
  # A __pycache__ in the repo fails a vitest run that shares the worktree (#1800).
  mkdir "$T/rv"
  cp -R "$REAL_DIR/data" "$REAL_DIR/decisions.tsv" "$REAL_DIR"/*.py "$REAL_DIR"/*.md "$T/rv/"
  run python3 -I "$T/rv/dashboard_prestart.py" "$T/rv/data/prestart.tsv" "$T/rv/data/streams.tsv"
  [ "$status" -eq 0 ]
  [ -z "$(find "$T/rv" -name __pycache__)" ]
}

@test "prestart dependency parity" {
  local pre="$REAL_DIR/data/prestart.tsv" str="$REAL_DIR/data/streams.tsv"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$pre" "$str"
  [ "$status" -eq 0 ]
  # with only #1672 open, stream A waits on it and every other stream starts
  awk -F'\t' 'NR > 1 { print $1 }' "$pre" | jq -R . | jq -s 'map({(.): "closed"}) | add | .["#1672"] = "open"' >"$T/st.json"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$pre" "$str" "$T/st.json"
  [ "$status" -eq 0 ]
  jq -e '.waiting == {"0": [], A: ["#1672"], B: [], C: [], D: [], E: [], F: []}' <<<"$output"
  jq -r .streams <<<"$output" | grep -q 'Rules and reports.*waits on #1672'
  # a blocker missing from its stream's entry checks
  awk -F'\t' -v OFS='\t' '$1 == "A" { sub(/,#1672/, "", $4) } { print }' "$str" >"$T/str.tsv"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$pre" "$T/str.tsv"
  [ "$status" -eq 1 ]; [[ "$output" == *"#1672 blocks M3 but is not an entry check of stream A"* ]]
  # #1674 blocks M9, so stream D must wait on it; R4 must gate every implementation stream
  awk -F'\t' -v OFS='\t' '{ sub(/,#1674/, "", $4); sub(/,R4/, "", $4) } { print }' "$str" >"$T/str.tsv"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$pre" "$T/str.tsv"
  [ "$status" -eq 1 ]; [[ "$output" == *"#1674 blocks M9"* ]]; [[ "$output" == *"R4 blocks"* ]]
  # an entry check that blocks none of the stream's milestones
  awk -F'\t' -v OFS='\t' '$1 == "E" { $4 = $4 ",#1674" } { print }' "$str" >"$T/str.tsv"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$pre" "$T/str.tsv"
  [ "$status" -eq 1 ]; [[ "$output" == *"stream E waits on #1674, which blocks none"* ]]
  # a rule or open question without an owner, a task or a day-1 effect
  awk -F'\t' -v OFS='\t' '$1 == "N10" { $4 = "-" } $1 == "U3" { $5 = "-" } $1 == "U4" { $8 = "" } { print }' "$pre" >"$T/pre.tsv"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$T/pre.tsv" "$str"
  [ "$status" -eq 1 ]
  [[ "$output" == *"rule N10 has no owner"* ]]; [[ "$output" == *"question U3 has no task"* ]]; [[ "$output" == *"question U4 has no day1"* ]]
  # a story in two streams, or in a stream that owns none of its milestones
  sed 's/^E\t\(.*\)\tS15,S16,S24$/E\t\1\tS15,S16,S24,S05/' "$str" >"$T/str.tsv"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$pre" "$T/str.tsv"
  [ "$status" -eq 1 ]; [[ "$output" == *"S05 is in 2 streams"* ]]; [[ "$output" == *"S05 is in stream E"* ]]
}

@test "prestart duplicate id exits non-zero instead of last row winning" {
  local pre="$REAL_DIR/data/prestart.tsv" str="$REAL_DIR/data/streams.tsv"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$pre" "$str"
  [ "$status" -eq 0 ]
  # A stale closed copy of an open blocker must not drop #1672 from M3 or stream A.
  cp "$pre" "$T/pre.tsv"
  printf '#1672\ttask\tdup\tagent\t#1672\tclosed\tM3\tnone\n' >>"$T/pre.tsv"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$T/pre.tsv" "$str"
  [ "$status" -eq 1 ]
  [[ "$output" == *"#1672"*duplicate* ]]
  # Same-state repeats are refused too, so a duplicate can never be load-bearing.
  cp "$pre" "$T/pre.tsv"
  awk -F'\t' '$1 == "#1672" { print }' "$pre" >>"$T/pre.tsv"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$T/pre.tsv" "$str"
  [ "$status" -eq 1 ]
  [[ "$output" == *"#1672"*duplicate* ]]
  # Non-task rows such as rules cannot be repeated either.
  cp "$pre" "$T/pre.tsv"
  awk -F'\t' '$1 == "N7" { print }' "$pre" >>"$T/pre.tsv"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$T/pre.tsv" "$str"
  [ "$status" -eq 1 ]
  [[ "$output" == *"N7"*duplicate* ]]
}

@test "prestart register covers live work and owner waits" {
  local pre="$REAL_DIR/data/prestart.tsv" str="$REAL_DIR/data/streams.tsv"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$pre" "$str"
  [ "$status" -eq 0 ]
  # every round-3 finding is an entry check of the milestones it guards
  for id in '#1707' '#1708' '#1709' '#1710' '#1711' '#1712' '#1713' '#1714' '#1716' '#1717' '#1683' R4; do
    awk -F'\t' -v id="$id" '$1 == id { f = 1 } END { exit !f }' "$pre"
  done
  # stream 0 (prep) waits only on its own checks; implementation waits on R4 too
  awk -F'\t' 'NR > 1 { print $1 }' "$pre" | jq -R . | jq -s 'map({(.): "closed"}) | add | .R4 = "open"' >"$T/st.json"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$pre" "$str" "$T/st.json"
  [ "$status" -eq 0 ]
  jq -e '.waiting == {"0": [], A: ["R4"], B: ["R4"], C: ["R4"], D: ["R4"], E: ["R4"], F: ["R4"]}' <<<"$output"
  # a closed task closes the question that points at it
  jq '.U5 = null | del(.U5) | .["#1704"] = "closed"' "$T/st.json" >"$T/st2.json"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$pre" "$str" "$T/st2.json"
  [ "$status" -eq 0 ]
  jq -r .questions <<<"$output" | grep -q '<td>U5</td>.*<td>closed</td>'
  printf 'change\tdate\nfirst_rule_change\t-\njudge_gate_active\t-\n' >"$REVAMP_ROLLOUT"
  # Each missing wait must fail even when its stream entry is also removed.
  for id in first_rule_change judge_gate_active '#1676' O1; do
    awk -F'\t' -v id="$id" '$1 != id' "$pre" >"$T/pre.tsv"
    awk -F'\t' -v OFS='\t' -v id="$id" '{ gsub("," id, "", $4); print }' "$str" >"$T/str.tsv"
    run python3 -I "$REAL_DIR/dashboard_prestart.py" "$T/pre.tsv" "$T/str.tsv"
    [ "$status" -eq 1 ]
    case "$id" in
      O1) [[ "$output" == *"stablyai/orca#60746 has no prestart question"* ]] ;;
      '#'* ) [[ "$output" == *"METRICS.md 'Not measured yet' names $id, which has no prestart row"* ]] ;;
      *) [[ "$output" == *"rollout date $id is unset and has no prestart row"* ]] ;;
    esac
  done
  # Remove each owner lock from an isolated copy of the decision register.
  mkdir -p "$T/plan/data"
  cp "$REAL_DIR"/dashboard_{prestart,stories}.py "$REAL_DIR"/{METRICS,STORIES}.md "$T/plan/"
  cp "$REAL_DIR/data/rollout.tsv" "$T/plan/data/"
  for id in first_rule_change judge_gate_active; do
    awk -F'\t' -v id="$id" '$1 != id' "$REAL_DIR/decisions.tsv" >"$T/plan/decisions.tsv"
    run python3 -I "$T/plan/dashboard_prestart.py" "$pre" "$str"
    [ "$status" -eq 1 ]
    [[ "$output" == *"rollout date $id is unset and has no decision row"* ]]
  done
  # an active task, gate or decision without an owner or a task
  awk -F'\t' -v OFS='\t' '$1 == "#1670" { $4 = "-" } $1 == "D3" { $5 = "-" } { print }' "$pre" >"$T/pre.tsv"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$T/pre.tsv" "$str"
  [ "$status" -eq 1 ]
  [[ "$output" == *"task #1670 has no owner"* ]]; [[ "$output" == *"decision D3 has no task"* ]]
}

@test "dashboard refresh: a run TSV with a missing story is refused" {
  head -5 "$REAL_DIR/baseline-2026-12-06.tsv" >"$T/run.tsv"
  run python3 -I "$REAL_DIR/dashboard_stories.py" "$T/run.tsv"
  [ "$status" -ne 0 ]
}

# ------------------------------------------- declined upstream (decision D12)

declined_x14() { # [mas_script mode]: X14 declined as the real data has it
  mac_good; set_upstream X14=declined; mas_script "${1:-working}"
}

@test "declined upstream: the real X08 and X14 rows are proven and pass by their fallbacks" {
  mac_good; mas_script working
  commit_files "$T/apps/tooling/dotfiles" bin/dotfiles-reload-launchagents
  chmod +x "$T/apps/tooling/dotfiles/bin/dotfiles-reload-launchagents"
  # X08's fallback reads the old jobs: loaded as before M7, the disabled one still off.
  plist_job "$T/home/Library/LaunchAgents/com.dotfiles.pmset-drift-watch.plist" com.dotfiles.pmset-drift-watch \
    /Library/Preferences/com.apple.PowerManagement.plist /bin/bash "$T/home/bin/drift-watch"
  load_job com.dotfiles.pmset-drift-watch /bin/bash "$T/home/bin/drift-watch"
  printf '\t"com.dotfiles.mcp-memory" => disabled\n' >>"$T/launchd/disabled"
  cp "$REAL_DIR/replacements.tsv" "$REVAMP_MANIFEST"
  for id in X08 X14; do
    run row_eval "$id"
    [ "$status" -eq 0 ] || { echo "$output"; false; }
    [[ "$output" == *"done by fallback (upstream declined)"* ]]
  done
}

@test "declined upstream: a broken fallback stays red" {
  declined_x14 comment
  run row_eval X14
  [ "$status" -eq 1 ]; [[ "$output" == *"upstream declined; fallback"* ]]
}

@test "declined upstream: a row with no link to the project's rule is red" {
  declined_x14
  awk -F'\t' -v OFS='\t' '$1 == "X14" { $5 = "-" } { print }' "$REAL_DIR/data/contributions.tsv" >"$T/c.tsv"
  CONTRIBUTIONS="$T/c.tsv"
  run row_eval X14
  [ "$status" -eq 1 ]; [[ "$output" == *"no link to the upstream rule"* ]]
}

@test "declined upstream: a row with no owner decision is red" {
  declined_x14
  grep -v $'^D12\t' "$REAL_DIR/decisions.tsv" >"$REVAMP_DECISIONS"
  run row_eval X14
  [ "$status" -eq 1 ]; [[ "$output" == *"no owner decision"* ]]
}

@test "declined upstream: another row cannot be declined, even with a link and a decision" {
  contrib_good; set_upstream X26=declined
  awk -F'\t' -v OFS='\t' '$1 == "X26" { $5 = "https://github.com/doobidoo/mcp-memory-service/blob/0123456789012345678901234567890123456789/CONTRIBUTING.md"; $6 = "D12" } { print }' \
    "$REAL_DIR/data/contributions.tsv" >"$T/c.tsv"
  CONTRIBUTIONS="$T/c.tsv"
  printf 'id\tanswer\tsource\tdue\ttrigger\nD12\tdeclined: X26\towner 2026-12-22\t-\t-\n' >"$REVAMP_DECISIONS"
  run row_eval X26
  [ "$status" -eq 1 ]; [[ "$output" == *"cannot be declined"* ]]
}

# ===================================================== round 3: judge filters
# Each test name starts with the filter a judge asked for. A second filter in
# brackets selects the same test from the other judge's list.

# ------------------------------------------------- contribution identity

@test "contribution identity: a merged PR in an unrelated repo is red (provenance: outcomes)" {
  mac_good; set_upstream X08=https://github.com/example/unrelated/pull/1
  echo 'https://github.com/example/unrelated/pull/1 MERGED feat: launchd watch_paths' >"$T/pr-states"
  run row_eval X08
  [ "$status" -eq 1 ]; [[ "$output" == *"not the expected upstream jdx/mise"* ]]
}

@test "contribution identity: one PR reused for all four rows is red, never landed (provenance: outcomes)" {
  contrib_good; u=https://github.com/example/unrelated/pull/1
  set_upstream X07=$u X08=$u X14=$u X26=$u; echo "$u MERGED anything" >"$T/pr-states"
  run story_S17
  [ "$status" -eq 1 ]; [[ "$output" == *"landed: none"* ]]
}

@test "contribution identity: the same upstream PR on two rows is red" {
  contrib_good; four_prs MERGED MERGED MERGED MERGED; set_upstream X14=$R8
  run row_eval X08
  [ "$status" -eq 1 ]; [[ "$output" == *"used by 2 rows"* ]]
}

@test "contribution identity: a PR in the right repo that does not name the feature is red" {
  mac_good; echo 'https://github.com/jdx/mise/pull/1 MERGED fix: typo in README' >"$T/pr-states"
  run row_eval X08
  [ "$status" -eq 1 ]; [[ "$output" == *"does not mention the feature"* ]]
}

@test "strict contribution: an unrelated merged PR that only says skip or strict is red" {
  contrib_good; four_prs MERGED MERGED MERGED MERGED
  printf '%s\n' "$R7 MERGED Use strict typing in documentation examples" "$R8 MERGED feat: launchd watch_paths" \
    "$R14 MERGED Skip an unrelated CI job" "$R26 MERGED fix: install_macos_service import" >"$T/pr-states"
  run row_eval X14
  [ "$status" -eq 1 ]; [[ "$output" == *"does not mention the feature"* ]]
  run row_eval X07
  [ "$status" -eq 1 ]; [[ "$output" == *"does not mention the feature"* ]]
  run story_S17
  [ "$status" -eq 1 ]; [[ "$output" == *"landed: X08 X26"* ]]
}

@test "strict contribution: a merged PR that names the feature but changes only docs is red" {
  contrib_good; four_prs MERGED MERGED MERGED MERGED
  printf '%s\n' "$R14 README.md" "$R14 docs/mas.md" >"$T/pr-files"
  run row_eval X14
  [ "$status" -eq 1 ]; [[ "$output" == *"changes no file that implements the feature"* ]]
  printf '%s\n' "$R14 README.md" "$R14 src/steps/os/macos.rs" >"$T/pr-files"
  run row_eval X14
  [ "$status" -eq 0 ]
}

@test "strict contribution: the real identity data has a feature and a changed-path regex per M14 row" {
  [ "$(head -1 "$REAL_DIR/data/contributions.tsv")" = $'id\tupstream_repo\tfeature_regex\tpath_regex\tdeclined_rule\tdeclined_decision' ]
  for id in X07 X08 X14 X26; do
    awk -F'\t' -v id="$id" '$1 == id && NF == 6 && $3 != "" && $4 != "" { ok = 1 } END { exit !ok }' "$REAL_DIR/data/contributions.tsv"
  done
  cut -f1-3 "$REAL_DIR/data/contributions.tsv" >"$T/contributions.tsv"
  REVAMP_CONTRIBUTIONS="$T/contributions.tsv"; source "$REAL_DIR/tests/helpers.bash"
  mac_good
  run row_eval X14
  [ "$status" -eq 2 ]; [[ "$output" == *"no feature or changed-path regex"* ]]
}

@test "contribution identity: the expected upstream repo naming the feature is accepted" {
  mac_good
  run row_eval X08
  [ "$status" -eq 0 ]
}

@test "contribution identity: X26 merged with a broken installer import is red even with a healthy daemon" {
  contrib_good; mms_fixture broken-import; four_prs MERGED MERGED MERGED MERGED
  run story_S17
  [ "$status" -eq 1 ]; [[ "$output" == *"X26: merged upstream, but the behavior it was for fails"* ]]
}

@test "contribution identity: X26 declined with a broken installer import fails its fallback too" {
  contrib_good; mms_fixture broken-import; four_prs MERGED MERGED MERGED CLOSED
  run row_eval X26
  [ "$status" -eq 1 ]; [[ "$output" == *"broken import"* || "$output" == *"installer fails"* ]]
}

@test "contribution identity: X26 merged with a working installer and daemon is landed" {
  contrib_good; four_prs MERGED MERGED MERGED MERGED
  run row_eval X26
  [ "$status" -eq 0 ]
}

# --------------------------------------------------- retirement behavior

@test "retirement behavior: a renderer that came back fails the X07 fallback" {
  four_prs CLOSED MERGED MERGED MERGED; x07_fallback fail; set_upstream X07=$R7
  run row_eval X07
  [ "$status" -eq 1 ]; [[ "$output" == *"still tracked"* ]]
}

@test "retirement behavior: one wrapper left fails the X07 fallback" {
  four_prs CLOSED MERGED MERGED MERGED; stub_agentbrew good; set_upstream X07=$R7
  for f in rules-delegate.ts commands-delegate.ts rulesync-render.ts; do
    commit_files "$T/apps/tooling/agentbrew" "src/sync/$f"
    run row_eval X07
    [ "$status" -eq 1 ]; [[ "$output" == *"$f is still tracked"* ]]
    git -C "$T/apps/tooling/agentbrew" rm -q "src/sync/$f"
    git -C "$T/apps/tooling/agentbrew" commit -qm "rm $f"
  done
}

@test "retirement behavior: our own sync that writes no command fails the X07 fallback" {
  four_prs CLOSED MERGED MERGED MERGED; stub_agentbrew rule-only; set_upstream X07=$R7
  run row_eval X07
  [ "$status" -eq 1 ]; [[ "$output" == *"wrote no command"* ]]
}

@test "retirement behavior: our own sync that works is done by fallback" {
  four_prs CLOSED MERGED MERGED MERGED; x07_fallback good; set_upstream X07=$R7
  run row_eval X07
  [ "$status" -eq 0 ]; [[ "$output" == *"done by fallback"* ]]
}

@test "retirement behavior: a comment-only App Store script is red (Mac package behavior)" {
  four_prs MERGED MERGED CLOSED MERGED; mas_script comment
  run row_eval X14
  [ "$status" -eq 1 ]; [[ "$output" == *"eligible app was not upgraded"* ]]
}

@test "retirement behavior: the kept App Store script upgrades the eligible app and skips both ids (Mac package behavior)" {
  four_prs MERGED MERGED CLOSED MERGED; mas_script working
  run row_eval X14
  [ "$status" -eq 0 ]; [[ "$output" == *"done by fallback"* ]]
}

@test "retirement behavior: a scanner that flags everything is red (provenance: story behavior)" {
  stub_gitleaks always-fail
  run row_eval X16
  [ "$status" -eq 1 ]; [[ "$output" == *"flagged clean text"* ]]
}

@test "retirement behavior: a scanner that flags nothing is red" {
  stub_gitleaks never-fail
  run row_eval X16
  [ "$status" -eq 1 ]; [[ "$output" == *"missed"* ]]
}

@test "scanner retirement: an identity check that does nothing is red" {
  stub_gitleaks working; identity_lib empty
  run row_eval X16
  [ "$status" -eq 1 ]; [[ "$output" == *"has no scanner"* ]]
  identity_lib flags-nothing
  run row_eval X16
  [ "$status" -eq 1 ]; [[ "$output" == *"missed a made-up private name"* ]]
  identity_lib flags-everything
  run row_eval X16
  [ "$status" -eq 1 ]; [[ "$output" == *"flagged clean text"* ]]
  rm "$T/apps/tooling/dotfiles/lib/oss-readiness.sh"
  run row_eval X16
  [ "$status" -eq 1 ]; [[ "$output" == *"is gone"* ]]
}

@test "retirement behavior: a scanner that passes clean text and catches a token is done (provenance: story behavior)" {
  stub_gitleaks working
  run row_eval X16
  [ "$status" -eq 0 ]
}

@test "retirement behavior: a feeds-only parity record is red (provenance: story behavior)" {
  features; parity '| feeds | pass |'
  run story_S16
  [ "$status" -eq 1 ]; [[ "$output" == *"candidate"* ]]
}

@test "retirement behavior: a parity record missing one feature is red" {
  features; parity 'candidate: career-ops@abc1234' '| feeds | pass |'
  run story_S16
  [ "$status" -eq 1 ]; [[ "$output" == *"alerts"* ]]
}

@test "retirement behavior: an empty feature inventory is incomplete" {
  printf '# nothing yet\n' >"$REVAMP_JOB_FEATURES"; parity 'candidate: x' '| feeds | pass |'
  run story_S16
  [ "$status" -eq 2 ]
}

# ------------------------------------------------------- outcome evidence

@test "outcome evidence: 8 baseline and 4 current dated weeks pass (provenance: outcomes)" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  run story_S03
  [ "$status" -eq 0 ]
}

@test "outcome evidence: one stale week repeated twelve times is red (provenance: outcomes)" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  upkeep_edit '.weeks |= map(.week = "1999-W01" | .start = "1999-01-04")'
  run story_S04
  [ "$status" -eq 1 ]; [[ "$output" == *"more than once"* ]]
}

@test "outcome evidence: a duplicate week is red (provenance: outcomes)" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  upkeep_edit '.weeks[10] = .weeks[9]'
  run story_S03
  [ "$status" -eq 1 ]; [[ "$output" == *"more than once"* ]]
}

@test "outcome evidence: overlapping weeks are red" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  upkeep_edit '.weeks[10].start = "2026-10-20" | .weeks[10].week = "2026-W43"'
  run story_S03
  [ "$status" -eq 1 ]; [[ "$output" == *"Monday"* || "$output" == *"overlap"* ]]
}

@test "outcome evidence: a week label that does not match its date is red" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  upkeep_edit '.weeks[0].week = "2026-W01"'
  run story_S03
  [ "$status" -eq 1 ]; [[ "$output" == *"does not match"* ]]
}

@test "outcome evidence: a stale report is red (provenance: outcomes)" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  export REVAMP_TODAY=2026-11-20; source "$REAL_DIR/tests/helpers.bash"
  run story_S03
  [ "$status" -eq 1 ]; [[ "$output" == *"stale"* ]]
}

@test "outcome evidence: too few baseline weeks are red" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  upkeep_edit '.weeks |= .[2:]'
  run story_S03
  [ "$status" -eq 1 ]; [[ "$output" == *"baseline needs 8"* ]]
}

@test "outcome evidence: current weeks from before the first rule change are red" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  move_cutoff 2026-11-02
  run story_S03
  [ "$status" -eq 1 ]
}

@test "outcome evidence: a week not marked complete is red" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  upkeep_edit '.weeks[11].complete = false'
  run story_S03
  [ "$status" -eq 1 ]; [[ "$output" == *"not marked complete"* ]]
}

@test "outcome evidence: an incomplete search of merged PRs is incomplete, not green" {
  reviewed_pr
  stub_gh; export GH_SEARCH_PARTIAL=1
  run story_S05
  [ "$status" -eq 2 ]; [[ "$output" == *"not read"* ]]
}

@test "outcome evidence: a full page of open issues is incomplete, not green (provenance: outcomes)" {
  FULL=$'**Hypothesis**: a\n**Measurement**: b\n**Success**: c\n**Pivot**: d\n**Anchor**: e'
  jq -n --arg b "$FULL" '[range(2) | {number: ., body: $b}]' >"$T/gh-issues.json"
  stub_gh; stub_tasks_md smart; export REVAMP_GH_LIMIT=2; source "$REAL_DIR/tests/helpers.bash"
  run story_S06
  [ "$status" -eq 2 ]; [[ "$output" == *"not read"* ]]
}

@test "outcome evidence: the filing path accepts a complete issue body" {
  stub_tasks_md smart
  run check_issue_body_lint
  [ "$status" -eq 0 ]
}

@test "outcome evidence: a filing path that accepts a blank or missing field is red" {
  stub_tasks_md lax
  run check_issue_body_lint
  [ "$status" -eq 1 ]; [[ "$output" == *"accepted a body with Hypothesis"* ]]
}

@test "outcome evidence: the smart filing path rejects each of the five fields omitted or blank" {
  stub_tasks_md smart
  for f in Hypothesis Measurement Success Pivot Anchor; do
    for mode in omit blank; do
      issue_body_fixture "$mode" "$f" >"$T/bad.md"
      run tasks-md check-issue "$T/bad.md"
      [ "$status" -ne 0 ]
    done
  done
}

# ---------------------------------------------------- Mac launchd handover

@test "Mac launchd handover: old to new label with the same paths, arguments and disabled state passes" {
  mac_good
  run check_launchd_handover
  [ "$status" -eq 0 ]
}

@test "Mac launchd handover: the undo restores the old job exactly" {
  la="$T/home/Library/LaunchAgents"
  plist_job "$la/com.dotfiles.pmset-drift-watch.plist" com.dotfiles.pmset-drift-watch /Library/Preferences/com.apple.PowerManagement.plist /bin/bash "$T/home/bin/drift-watch"
  load_job com.dotfiles.pmset-drift-watch /bin/bash "$T/home/bin/drift-watch"
  launchd_state com.dotfiles.pmset-drift-watch dev.mise.pmset-drift-watch >"$T/snap"
  mv "$la/com.dotfiles.pmset-drift-watch.plist" "$T/old.plist"; launchctl bootout "gui/$(id -u)/com.dotfiles.pmset-drift-watch"
  plist_job "$la/dev.mise.pmset-drift-watch.plist" dev.mise.pmset-drift-watch /Library/Preferences/com.apple.PowerManagement.plist /bin/bash "$T/home/bin/drift-watch"
  load_job dev.mise.pmset-drift-watch /bin/bash "$T/home/bin/drift-watch"
  run launchd_rollback_ok "$T/snap"
  [ "$status" -eq 1 ]
  rm "$la/dev.mise.pmset-drift-watch.plist"; launchctl bootout "gui/$(id -u)/dev.mise.pmset-drift-watch"
  mv "$T/old.plist" "$la/com.dotfiles.pmset-drift-watch.plist"; load_job com.dotfiles.pmset-drift-watch /bin/bash "$T/home/bin/drift-watch"
  run launchd_rollback_ok "$T/snap"
  [ "$status" -eq 0 ]
}

@test "Mac launchd handover: old and new labels both loaded is red" {
  mac_good; load_job com.dotfiles.pmset-drift-watch /bin/bash "$T/home/bin/drift-watch"
  run check_launchd_handover
  [ "$status" -eq 1 ]; [[ "$output" == *"two owners"* ]]
}

@test "Mac launchd handover: the old plist left installed is red" {
  mac_good; plist_with_watchpaths "$T/home/Library/LaunchAgents/com.dotfiles.pmset-drift-watch.plist"
  run check_launchd_handover
  [ "$status" -eq 1 ]; [[ "$output" == *"old plist"* ]]
}

@test "Mac launchd handover: a wrong watched path is red" {
  mac_good
  plist_job "$T/home/Library/LaunchAgents/dev.mise.pmset-drift-watch.plist" dev.mise.pmset-drift-watch /tmp/elsewhere /bin/bash "$T/home/bin/drift-watch"
  run check_launchd_handover
  [ "$status" -eq 1 ]; [[ "$output" == *"watched paths"* ]]
}

@test "Mac launchd handover: stale live arguments are red" {
  mac_good; load_job dev.mise.pmset-drift-watch /bin/bash "$T/home/bin/old-drift-watch"
  run check_launchd_handover
  [ "$status" -eq 1 ]; [[ "$output" == *"launchd runs"* ]]
}

@test "Mac launchd handover: a job disabled before and enabled after is red" {
  mac_good; : >"$T/launchd/disabled"
  run check_launchd_handover
  [ "$status" -eq 1 ]; [[ "$output" == *"was disabled before M7"* ]]
}

@test "Mac launchd handover: an empty snapshot is incomplete" {
  mac_good; : >"$REVAMP_LAUNCHD_SNAPSHOT"
  run check_launchd_handover
  [ "$status" -eq 2 ]
}

@test "Mac launchd handover: a denied launchctl query is incomplete" {
  mac_good; touch "$T/launchd/denied/com.dotfiles.pmset-drift-watch"
  run check_launchd_handover
  [ "$status" -eq 2 ]
}

@test "Mac launchd handover: the real label map with no new label yet is incomplete" {
  mac_good; cp "$REAL_DIR/data/launchd-label-map.tsv" "$REVAMP_LABEL_MAP"
  run check_launchd_handover
  [ "$status" -eq 2 ]; [[ "$output" == *"no new label"* ]]
}

@test "Mac launchd handover: launchd handover exact state: a disabled replacement with a missing plist is red" {
  mac_good; rm "$T/home/Library/LaunchAgents/dev.mise.mcp-memory.plist"
  run check_launchd_handover
  [ "$status" -eq 1 ]; [[ "$output" == *"dev.mise.mcp-memory: no plist"* ]]
}

@test "Mac launchd handover: launchd handover exact state: a disabled replacement with other arguments is red" {
  mac_good; plist_job "$T/home/Library/LaunchAgents/dev.mise.mcp-memory.plist" dev.mise.mcp-memory /tmp/x /bin/false
  run check_launchd_handover
  [ "$status" -eq 1 ]; [[ "$output" == *"dev.mise.mcp-memory: the plist runs"* ]]
}

@test "Mac launchd handover: launchd handover exact state: an installed, disabled replacement passes without being started" {
  mac_good
  run check_launchd_handover
  [ "$status" -eq 0 ]
  [ ! -e "$T/launchd/loaded/dev.mise.mcp-memory" ]
}

@test "Mac launchd handover: launchd handover exact state: one spaced argument is told apart from two arguments" {
  mac_good; local la="$T/home/Library/LaunchAgents" wp=/Library/Preferences/com.apple.PowerManagement.plist one two
  # The map asks for one argument that holds a space.
  { printf 'old_label\tnew_label\twatch_paths\tprogram_arguments\n'
    printf 'com.dotfiles.pmset-drift-watch\tdev.mise.pmset-drift-watch\t%s\t["/bin/job","two words"]\n' "$wp"
    printf 'com.dotfiles.mcp-memory\tdev.mise.mcp-memory\t/tmp/x\t/bin/true\n'; } >"$REVAMP_LABEL_MAP"
  plist_job "$la/dev.mise.pmset-drift-watch.plist" dev.mise.pmset-drift-watch "$wp" /bin/job "two words"
  load_job dev.mise.pmset-drift-watch /bin/job "two words"
  run check_launchd_handover
  [ "$status" -eq 0 ]
  one="$(launchd_state dev.mise.pmset-drift-watch)"
  # Two arguments in the plist, the right vector still loaded.
  plist_job "$la/dev.mise.pmset-drift-watch.plist" dev.mise.pmset-drift-watch "$wp" /bin/job two words
  run check_launchd_handover
  [ "$status" -eq 1 ]; [[ "$output" == *"the plist runs"* ]]
  # Two arguments loaded, the right plist on disk.
  plist_job "$la/dev.mise.pmset-drift-watch.plist" dev.mise.pmset-drift-watch "$wp" /bin/job "two words"
  load_job dev.mise.pmset-drift-watch /bin/job two words
  run check_launchd_handover
  [ "$status" -eq 1 ]; [[ "$output" == *"launchd runs"* ]]
  # The rollback snapshot keeps the difference too.
  two="$(launchd_state dev.mise.pmset-drift-watch)"
  [ "$one" != "$two" ]
  printf '%s\n' "$one" >"$T/snap"
  run launchd_rollback_ok "$T/snap"
  [ "$status" -eq 1 ]
}

# ------------------------------------------------------ Mac Git scheduler

@test "Mac Git scheduler: the loaded scheduler runs maintenance on a fixture repo" {
  mac_good
  run row_eval X01
  [ "$status" -eq 0 ]
}

@test "Mac Git scheduler: fixture commits pass a conventional subject hook" {
  mac_good
  mkdir -p "$T/hooks"
  cat >"$T/hooks/commit-msg" <<'SH'
#!/bin/sh
grep -Eq '^[a-z]+: .+' "$1" || exit 1
echo accepted >>"$FIX/accepted"
SH
  chmod +x "$T/hooks/commit-msg"
  git config --global core.hooksPath "$T/hooks"
  run row_eval X01
  [ "$status" -eq 0 ]
  [ "$(wc -l <"$T/accepted")" -eq 2 ]
}

@test "Mac Git scheduler: an inert scheduler command is red" {
  mac_good
  sched_plist /bin/echo for-each-repo --config=maintenance.repo maintenance run --schedule=hourly
  load_job org.git-scm.git.hourly /bin/echo for-each-repo --config=maintenance.repo maintenance run --schedule=hourly
  run row_eval X01
  [ "$status" -eq 1 ]; [[ "$output" == *"did no maintenance"* ]]
}

@test "Mac Git scheduler: an unloaded scheduler is red" {
  mac_good; launchctl bootout "gui/$(id -u)/org.git-scm.git.hourly"
  run row_eval X01
  [ "$status" -eq 1 ]; [[ "$output" == *"not loaded"* ]]
}

@test "Mac Git scheduler: a scheduler missing --schedule=hourly is red" {
  mac_good
  sched_plist "$(command -v git)" for-each-repo --config=maintenance.repo maintenance run
  run row_eval X01
  [ "$status" -eq 1 ]; [[ "$output" == *"--schedule=hourly"* ]]
}

@test "Mac Git scheduler: Git scheduler live schedule: a loaded job with no hourly trigger is red" {
  mac_good; git_bin="$(command -v git)"
  PLIST_EXTRA="" sched_plist "$git_bin" for-each-repo --config=maintenance.repo maintenance run --schedule=hourly
  run row_eval X01
  [ "$status" -eq 1 ]; [[ "$output" == *"no hourly trigger"* ]]
  # once a day is not hourly
  PLIST_EXTRA='<key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>0</integer></dict>' \
    sched_plist "$git_bin" for-each-repo --config=maintenance.repo maintenance run --schedule=hourly
  run row_eval X01
  [ "$status" -eq 1 ]; [[ "$output" == *"no hourly trigger"* ]]
  PLIST_EXTRA='<key>StartInterval</key><integer>86400</integer>' \
    sched_plist "$git_bin" for-each-repo --config=maintenance.repo maintenance run --schedule=hourly
  run row_eval X01
  [ "$status" -eq 1 ]; [[ "$output" == *"no hourly trigger"* ]]
}

@test "Mac Git scheduler: Git scheduler live schedule: git's own calendar of hours 1 to 23 passes" {
  mac_good; local h cal=""
  for h in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23; do
    cal="$cal<dict><key>Hour</key><integer>$h</integer><key>Minute</key><integer>17</integer></dict>"
  done
  PLIST_EXTRA="<key>StartCalendarInterval</key><array>$cal</array>" \
    sched_plist "$(command -v git)" for-each-repo --config=maintenance.repo maintenance run --schedule=hourly
  run row_eval X01
  [ "$status" -eq 0 ]
}

@test "Mac Git scheduler: Git scheduler live schedule: a correct disk plist with stale live arguments is red" {
  mac_good
  load_job org.git-scm.git.hourly "$(command -v git)" for-each-repo --config=maintenance.repo maintenance run --schedule=daily
  run row_eval X01
  [ "$status" -eq 1 ]; [[ "$output" == *"stale load"* ]]
}

@test "Mac Git scheduler: Git undo preserves independently added registration" {
  git config --global --add maintenance.repo /kept/repo
  git_maintenance_record >"$T/rec"
  git_maintenance_add "$T/rec" /migration
  git_maintenance_add "$T/rec" /kept/repo # there before M8: not noted as M8's
  git config --global --add maintenance.repo /unrelated-added-later
  run git_maintenance_undo "$T/rec"
  [ "$status" -eq 0 ]
  [ "$(git config --global --get-all maintenance.repo | paste -sd ' ' -)" = "/kept/repo /unrelated-added-later" ]
}

@test "Mac Git scheduler: the undo keeps a registration and a scheduler that existed before" {
  git config --global --add maintenance.repo /kept/repo
  plist_job "$T/home/Library/LaunchAgents/org.git-scm.git.hourly.plist" org.git-scm.git.hourly "" /bin/echo x
  load_job org.git-scm.git.hourly /bin/echo x
  git_maintenance_record >"$T/rec"
  git_maintenance_add "$T/rec" /added/by/m8
  run git_maintenance_undo "$T/rec"
  [ "$status" -eq 0 ]
  [ "$(git config --global --get-all maintenance.repo)" = /kept/repo ]
  [ -e "$T/home/Library/LaunchAgents/org.git-scm.git.hourly.plist" ]
  [ -e "$T/launchd/loaded/org.git-scm.git.hourly" ]
}

@test "Mac Git scheduler: the undo removes a scheduler that M8 added" {
  git_maintenance_record >"$T/rec"
  plist_job "$T/home/Library/LaunchAgents/org.git-scm.git.hourly.plist" org.git-scm.git.hourly "" /bin/echo x
  load_job org.git-scm.git.hourly /bin/echo x
  git_maintenance_add "$T/rec" /added/by/m8
  run git_maintenance_undo "$T/rec"
  [ "$status" -eq 0 ]
  [ -z "$(git config --global --get-all maintenance.repo)" ]
  [ ! -e "$T/home/Library/LaunchAgents/org.git-scm.git.hourly.plist" ]
  [ ! -e "$T/launchd/loaded/org.git-scm.git.hourly" ]
}

# ----------------------------------------------------- Mac typed defaults

@test "Mac typed defaults: every key with its type and host passes" {
  defaults_good
  run check_defaults_applied
  [ "$status" -eq 0 ]
}

@test "Mac typed defaults: a string where a bool belongs is red" {
  defaults_good; sed -i.b 's/^any com.apple.dock autohide boolean 1$/any com.apple.dock autohide string 1/' "$T/defaults.db"
  run check_defaults_applied
  [ "$status" -eq 1 ]; [[ "$output" == *"autohide"* ]]
}

@test "Mac typed defaults: a wrong float is red" {
  defaults_good; sed -i.b 's/magnification-scale float 0.5/magnification-scale float 0.6/' "$T/defaults.db"
  run check_defaults_applied
  [ "$status" -eq 1 ]; [[ "$output" == *"magnification-scale"* ]]
}

@test "Mac typed defaults: a currentHost key written for any host is red" {
  defaults_good; sed -i.b 's/^current com.apple.screensaver/any com.apple.screensaver/' "$T/defaults.db"
  run check_defaults_applied
  [ "$status" -eq 1 ]; [[ "$output" == *"current host"* ]]
}

@test "X13: a trailing slash on TMPDIR survives a Path.home upgrade" {
  reapply_mode normalized-home
  TMPDIR="$T/" run check_defaults_upgrade_trigger
  [ "$status" -eq 0 ]
}

x11_hook() {
  mkdir -p "$DOTFILES/git-hooks"
  local hook="$DOTFILES/git-hooks/commit-msg"
  cat >"$hook" <<'SH'
#!/bin/bash
git rev-parse --is-inside-work-tree >/dev/null || exit 1
sed '/^#/d; /^$/d' "$1" >>"$FIX/messages"
head -n 1 "$1" | commitlint
SH
  chmod +x "$hook"
  stub commitlint <<'SH'
grep -qxF 'feat: add revamp fixture'
SH
}

@test "X11: check the messages Git prepares for repeated -m, heredoc, -am and -C" {
  x11_hook
  run row_eval X11
  [ "$status" -eq 0 ]
  diff -u - "$T/messages" <<'EOF'
feat: add revamp fixture
Second paragraph.
feat: add revamp fixture
Heredoc body.
bad grouped subject
bad directory subject
EOF
}

@test "X11: require commitlint to reject bad and accept good headers" {
  x11_hook
  for rc in 0 1; do
    echo "exit $rc" >"$T/bin/commitlint"
    run row_eval X11
    [ "$status" -eq 1 ]
  done
}

@test "X11: a Git error before the hook runs cannot count as rejection" {
  x11_hook
  stub git <<'SH'
case " $* " in *" -am "*) exit 1 ;; esac
exec /usr/bin/git "$@"
SH
  hash -r # setup ran Git before we installed the stub
  run row_eval X11
  [ "$status" -eq 2 ]
  [[ "$output" == *"no commit-msg result for -am"* ]]
}

@test "Mac typed defaults: a major macOS upgrade re-applies, a minor one does not" {
  defaults_good
  run check_defaults_upgrade_trigger
  [ "$status" -eq 0 ]
}

@test "Mac typed defaults: the upgrade re-apply passes when the host BASH_ENV puts another defaults first on PATH" {
  defaults_good; bash_env_shadow defaults sw_vers
  BASH_ENV="$T/bash-env.sh" run check_defaults_upgrade_trigger
  [ "$status" -eq 0 ]
}

@test "Mac typed defaults: re-applying on every minor update is red" {
  defaults_good
  printf '#!/bin/bash\ndefaults write com.apple.dock autohide -bool true\n' >"$T/apps/tooling/dotfiles/bin/dotfiles-defaults-reapply"
  run check_defaults_upgrade_trigger
  [ "$status" -eq 1 ]; [[ "$output" == *"minor"* ]]
}

@test "Mac typed defaults: no re-apply entry point is red" {
  defaults_good; rm "$T/apps/tooling/dotfiles/bin/dotfiles-defaults-reapply"
  run check_defaults_upgrade_trigger
  [ "$status" -eq 1 ]
}

@test "Mac typed defaults: the key-level undo restores recorded keys and leaves others alone" {
  defaults_good; sed -i.b '/magnification-scale/d' "$T/defaults.db"
  defaults_record >"$T/rec"
  defaults write com.apple.dock tilesize -int 64
  defaults write com.apple.dock magnification-scale -float 0.9
  defaults write com.apple.other untouched -string keep
  run defaults_restore "$T/rec"
  [ "$status" -eq 0 ]
  [ "$(defaults read com.apple.dock tilesize)" = 36 ]
  [ "$(defaults read-type com.apple.dock tilesize)" = "Type is integer" ]
  run defaults read com.apple.dock magnification-scale
  [ "$status" -ne 0 ]
  [ "$(defaults read com.apple.other untouched)" = keep ]
  [ "$(defaults -currentHost read com.apple.screensaver idleTime)" = 0 ]
}

# ---------------------------------------------------- Mac package behavior

@test "Mac typed defaults: defaults rollback safety: a permission denial stops the snapshot" {
  defaults_good; echo 'com.apple.dock tilesize' >"$T/defaults-read-denied"
  run defaults_record
  [ "$status" -eq 2 ]; [[ "$output" == *"cannot read com.apple.dock tilesize"* ]]
  # never a guess of "absent", which the undo would turn into a delete
  [[ "$output" != *$'tilesize\tany\tabsent'* ]]
}

@test "Mac typed defaults: defaults rollback safety: a denied write fails the restore even when later writes succeed" {
  defaults_good; defaults_record >"$T/rec"
  defaults write com.apple.dock autohide -bool false
  defaults write com.apple.dock tilesize -int 64
  echo 'com.apple.dock autohide' >"$T/defaults-write-denied"
  run defaults_restore "$T/rec"
  [ "$status" -eq 1 ]; [[ "$output" == *"1 recorded defaults were not restored"*"autohide"* ]]
  [ "$(defaults read com.apple.dock tilesize)" = 36 ]
}

@test "Mac typed defaults: defaults rollback safety: a key that cannot be deleted fails the restore" {
  defaults_good; sed -i.b '/magnification-scale/d' "$T/defaults.db"
  defaults_record >"$T/rec"
  defaults write com.apple.dock magnification-scale -float 0.9
  stub_defaults_keep_deletes
  run defaults_restore "$T/rec"
  [ "$status" -eq 1 ]; [[ "$output" == *"magnification-scale (absent)"* ]]
}

@test "Mac typed defaults: defaults rollback safety: a compound value keeps its type" {
  defaults_good; sed -i.b 's/^any com.apple.dock tilesize integer 36$/any com.apple.dock tilesize array (a, b)/' "$T/defaults.db"
  defaults_record >"$T/rec"
  grep -q $'tilesize\tany\tarray\tb64:' "$T/rec"
  defaults write com.apple.dock tilesize -int 64
  run defaults_restore "$T/rec"
  [ "$status" -eq 0 ]
  [ "$(defaults read-type com.apple.dock tilesize)" = "Type is array" ]
  [ "$(defaults read com.apple.dock tilesize)" = "(a, b)" ]
}

@test "Mac typed defaults: defaults rollback safety: a type the undo cannot write back fails, never a string" {
  defaults_good; sed -i.b 's/^any com.apple.dock tilesize integer 36$/any com.apple.dock tilesize data {length = 2, bytes = 0x0001}/' "$T/defaults.db"
  defaults_record >"$T/rec"
  defaults write com.apple.dock tilesize -int 64
  run defaults_restore "$T/rec"
  [ "$status" -eq 1 ]; [[ "$output" == *"tilesize (data)"* ]]
  [ "$(defaults read-type com.apple.dock tilesize)" = "Type is integer" ]
}

reapply_mode() { defaults_good; echo "$1" >"$T/reapply-mode"; }

@test "Mac typed defaults: Mac upgrade and Dock parity: a re-apply of one managed key out of five is red" {
  reapply_mode one-key
  run check_defaults_upgrade_trigger
  [ "$status" -eq 1 ]; [[ "$output" == *"re-applied only 1 of 4 managed defaults"* ]]
}

@test "Mac typed defaults: Mac upgrade and Dock parity: a wrong type or a lost host scope after the upgrade is red" {
  reapply_mode all-strings
  run check_defaults_upgrade_trigger
  [ "$status" -eq 1 ]; [[ "$output" == *"re-applied only 1 of 4"* ]]
  reapply_mode no-host
  run check_defaults_upgrade_trigger
  [ "$status" -eq 1 ]; [[ "$output" == *"re-applied only 3 of 4"*"idleTime (current host"* ]]
}

@test "Mac typed defaults: Mac upgrade and Dock parity: a wrong bool value is red" {
  reapply_mode wrong-bool
  run check_defaults_upgrade_trigger
  [ "$status" -eq 1 ]; [[ "$output" == *"re-applied only 3 of 4"*" autohide (any host, bool "* ]]
}

@test "Mac typed defaults: Mac upgrade and Dock parity: a wrong int value is red" {
  reapply_mode wrong-int
  run check_defaults_upgrade_trigger
  [ "$status" -eq 1 ]; [[ "$output" == *"re-applied only 3 of 4"*" idleTime (current host, int "* ]]
}

@test "Mac typed defaults: Mac upgrade and Dock parity: a wrong float value is red" {
  reapply_mode wrong-float
  run check_defaults_upgrade_trigger
  [ "$status" -eq 1 ]; [[ "$output" == *"re-applied only 3 of 4"*" magnification-scale (any host, float "* ]]
}

@test "Mac typed defaults: Mac upgrade and Dock parity: a wrong string value is red" {
  reapply_mode wrong-string
  run check_defaults_upgrade_trigger
  [ "$status" -eq 1 ]; [[ "$output" == *"re-applied only 3 of 4"*" NewWindowTargetPath (any host, string "* ]]
}

@test "Mac typed defaults: Mac upgrade and Dock parity: a key the owner opted out of is not written" {
  reapply_mode ignores-skip
  run check_defaults_upgrade_trigger
  [ "$status" -eq 1 ]; [[ "$output" == *"opted out"* ]]
}

@test "Mac typed defaults: Mac upgrade and Dock parity: a second run on the same version writes nothing" {
  reapply_mode stale-record
  run check_defaults_upgrade_trigger
  [ "$status" -eq 1 ]; [[ "$output" == *"no-op run must write nothing"* ]]
}

@test "Mac typed defaults: Mac upgrade and Dock parity: the three folder tiles stay in the Dock" {
  defaults_good
  run check_dock_tiles
  [ "$status" -eq 0 ]
  sed -i.b "s|{ \"_CFURLString\" = \"file://$T/home/Downloads/\"; }||" "$T/defaults.db"
  run check_dock_tiles
  [ "$status" -eq 1 ]; [[ "$output" == *"no folder tile for $T/home/Downloads"* ]]
  sed -i.b '/persistent-others/d' "$T/defaults.db"
  run check_dock_tiles
  [ "$status" -eq 1 ]; [[ "$output" == *"no folder tiles"* ]]
  defaults_good; echo 'com.apple.dock persistent-others' >"$T/defaults-read-denied"
  run check_dock_tiles
  [ "$status" -eq 2 ]
}

# ----------------------------------------------------- Mac package behavior

@test "Mac package behavior: topgrade's mas step dispatches the eligible app and omits both excluded ids" {
  mac_good
  run check_mas_exclusions
  [ "$status" -eq 0 ]
}

@test "Mac package behavior: topgrade's mas step passes when the host BASH_ENV puts another mas first on PATH" {
  mac_good; bash_env_shadow mas
  BASH_ENV="$T/bash-env.sh" run check_mas_exclusions
  [ "$status" -eq 0 ]
}

@test "Mac package behavior: exclusions only in a comment are red" {
  mac_good; printf '[mas]\n# exclude = [497799835, 310633997]\n' >"$T/home/.config/topgrade.toml"
  run check_mas_exclusions
  [ "$status" -eq 1 ]; [[ "$output" == *"does not exclude"* ]]
}

@test "Mac package behavior: an updater that only prints its version is red on both steps" {
  mac_good; stub_topgrade version-only
  run check_mas_exclusions
  [ "$status" -eq 1 ]; [[ "$output" == *"did not dispatch the eligible app"* ]]
  run check_topgrade_dispatch
  [ "$status" -eq 1 ]; [[ "$output" == *"no brew upgrade"* ]]
}

@test "Mac package behavior: topgrade's dry run with only flags topgrade 18 accepts dispatches brew upgrade" {
  mac_good
  run check_topgrade_dispatch
  [ "$status" -eq 0 ]
}

@test "Mac package behavior: every profile Brewfile with its packages passes" {
  mac_good
  run check_brewfiles
  [ "$status" -eq 0 ]
}

@test "Mac package behavior: an empty profile Brewfile is red" {
  mac_good; : >"$T/apps/tooling/dotfiles/Brewfile.core"
  run check_brewfiles
  [ "$status" -eq 1 ]; [[ "$output" == *"lists no packages"* ]]
}

@test "Mac package behavior: a missing profile Brewfile is red" {
  mac_good; printf 'work\tgit\n' >>"$REVAMP_BREW_PROFILES"
  run check_brewfiles
  [ "$status" -eq 1 ]; [[ "$output" == *"no Brewfile for profile work"* ]]
}

@test "Mac package behavior: an empty profile inventory is incomplete" {
  mac_good; head -n 1 "$REAL_DIR/data/brew-profiles.tsv" >"$REVAMP_BREW_PROFILES"
  run check_brewfiles
  [ "$status" -eq 2 ]
}

# ---------------------------------------------- Mac integration boundaries

@test "Mac integration boundaries: one listener owned by another process is red" {
  ollama_good; printf '1067\n2000\n' >"$T/listeners"
  run check_ollama_owner
  [ "$status" -eq 1 ]; [[ "$output" == *"pid 2000"* ]]
}

@test "Mac integration boundaries: the Ollama app owning every listener passes" {
  ollama_good; printf '1067\n910\n' >"$T/listeners"
  run check_ollama_owner
  [ "$status" -eq 0 ]
}

@test "Mac integration boundaries: a scanner that cannot tell clean from secret is red" {
  stub_gitleaks always-fail
  run check_secret_scanner
  [ "$status" -eq 1 ]
}

@test "Mac integration boundaries: a doctor that only mentions chezmoi verify in a comment is red" {
  doctor_fixture comment
  run check_doctor_uses_verify
  [ "$status" -eq 1 ]; [[ "$output" == *"never ran chezmoi verify"* ]]
}

@test "Mac integration boundaries: a doctor that runs chezmoi verify and reports it passes" {
  doctor_fixture verify
  run check_doctor_uses_verify
  [ "$status" -eq 0 ]
}

@test "Mac integration boundaries: the doctor check passes when the host BASH_ENV puts another chezmoi first on PATH" {
  doctor_fixture verify; bash_env_shadow chezmoi
  BASH_ENV="$T/bash-env.sh" run check_doctor_uses_verify
  [ "$status" -eq 0 ]
}

@test "Mac integration boundaries: an unreadable git index makes the enrollment check incomplete" {
  printf 'id\tanswer\tsource\nQ2\ta (copies)\towner\n' >"$REVAMP_DECISIONS"
  echo garbage >"$T/apps/tooling/dotfiles/.git/index"
  run check_enrollment_choice
  [ "$status" -eq 2 ]
}

# ----------------------------------------- Dashboard delivery consistency

delivery() { # writes a consistent delivery record to $T/delivery.json
  python3 -I - "$T/delivery.json" <<'EOF'
import json, sys
t = lambda r, n: {"ref": "#%d" % n, "url": "https://github.com/%s/issues/%d" % (r, n), "what": "x"}
rec = {"checked_at": "2026-12-06 23:30 EST",
       "suite": {"branch": "test/revamp-acceptance", "local_commit": "1234567890abcdef"},
       "pr": {"url": "https://github.com/fyodoriv/agentbrew/pull/1650", "number": 1650, "state": "draft", "head_sha": "1234567890abcdef"},
       "repos": {"agentbrew": {"tag": {"sha": "fc9152bb"}, "tasks": [t("fyodoriv/agentbrew", 1647)]},
                 "dotfiles": {"tag": {"blocked": "leak gate"}, "tasks": [t("fyodoriv/dotfiles", 988)]},
                 "tasks.md": {"tag": {"sha": "e49cb170"}, "tasks": [t("tasksmd/tasks.md", 76)]},
                 "careerbrew": {"tag": {"sha": "f558a27a"}, "tasks": [t("fyodoriv/careerbrew", 550)]}},
       "log": {"time": "23:30", "text": "fix round 2"}}
json.dump(rec, open(sys.argv[1], "w"))
EOF
}

@test "Dashboard delivery consistency: four repos with tasks and a draft PR render one state" {
  delivery
  run python3 -I "$REAL_DIR/dashboard_delivery.py" "$T/delivery.json"
  [ "$status" -eq 0 ]
  local ready
  ready="$(jq -r .ready <<<"$output")"
  grep -q 'pull/1650' <<<"$ready"
  grep -q 'careerbrew/issues/550' <<<"$ready"
  run grep -qi 'not pushed' <<<"$ready"
  [ "$status" -eq 1 ]
}

@test "Dashboard delivery consistency: a log that says not pushed while a PR exists is rejected" {
  delivery; jq '.log.text = "branch not pushed yet"' "$T/delivery.json" >"$T/d2"
  run python3 -I "$REAL_DIR/dashboard_delivery.py" "$T/d2"
  [ "$status" -ne 0 ]; [[ "$output" == *"not pushed"* ]]
}

@test "Dashboard delivery consistency: a repo without a first task is rejected" {
  delivery; jq '.repos.careerbrew.tasks = []' "$T/delivery.json" >"$T/d2"
  run python3 -I "$REAL_DIR/dashboard_delivery.py" "$T/d2"
  [ "$status" -ne 0 ]; [[ "$output" == *"careerbrew: no first task"* ]]
}

@test "Dashboard delivery consistency: a PR head behind the suite commit says so" {
  delivery; jq '.pr.head_sha = "35df70fb00000000"' "$T/delivery.json" >"$T/d2"
  run python3 -I "$REAL_DIR/dashboard_delivery.py" "$T/d2"
  [ "$status" -eq 0 ]; jq -r .ready <<<"$output" | grep -q 'goes to the same PR'
}

# ------------------------------------------------ provenance: story behavior

@test "provenance: story behavior: S02 with a skill edit and no goal record is red" {
  commit_files "$T/apps/tooling/agentbrew" skills/run-goal/evals/evals.json
  run story_S02
  [ "$status" -eq 1 ]; [[ "$output" == *"no goal retro record"* ]]
}

@test "provenance: story behavior: S02 with only a goal that edited skills is red" {
  goal_log 2026-11-01 2
  run story_S02
  [ "$status" -eq 1 ]; [[ "$output" == *"zero skill edits"* ]]
}

@test "provenance: story behavior: S02 with an old clean goal is red" {
  goal_log 2026-09-01 0
  run story_S02
  [ "$status" -eq 1 ]
}

@test "provenance regression: S02 date window: a future, malformed or impossible finished date is red" {
  for d in 2027-12-06 nonsense 2026-10-32 2026-1-01 ""; do
    goal_log "$d" 0
    run story_S02
    [ "$status" -eq 1 ] || { echo "accepted finished=$d"; false; }
  done
  printf '{"goal":"fixture","finished":20261101,"outcome":"success","skill_edits":0}\n' >"$REVAMP_GOAL_LOG"
  run story_S02
  [ "$status" -eq 1 ]
}

@test "provenance regression: S02 date window: reject February 30 inside the window" {
  TODAY=2026-03-04
  goal_log 2026-02-28 0
  run clean_goals_28d
  [ "$status" -eq 0 ]; [ "$output" = 1 ]

  goal_log 2026-02-30 0
  run clean_goals_28d
  [ "$status" -eq 0 ]; [ "$output" = 0 ]
}

@test "provenance regression: S02 date window: both ends of the 4 weeks count, one day outside does not" {
  # REVAMP_TODAY is 2026-11-04, so the window is 2026-10-07 to 2026-11-04.
  goal_log 2026-11-04 0; run story_S02; [ "$status" -eq 0 ]
  goal_log 2026-10-07 0; run story_S02; [ "$status" -eq 0 ]
  goal_log 2026-10-06 0; run story_S02; [ "$status" -eq 1 ]
  goal_log 2026-11-05 0; run story_S02; [ "$status" -eq 1 ]
}

@test "provenance: story behavior: S19 with no plan issue is red" {
  stub_gh; echo '[]' >"$T/gh-plan.json"
  run story_S19
  [ "$status" -eq 1 ]; [[ "$output" == *"no issue labelled plan"* ]]
}

@test "provenance: story behavior: S12 with a sync that writes the rule but no command is red" {
  x07_merged; stub_agentbrew rule-only
  run story_S12
  [ "$status" -eq 1 ]; [[ "$output" == *"wrote no command"* ]]
}

@test "provenance: story behavior: S12 with a rule and a command written passes" {
  x07_merged; stub_agentbrew good
  run story_S12
  [ "$status" -eq 0 ]
}

@test "provenance: story behavior: X12 with the scaffold missing is red" {
  copier_stub
  run row_eval X12
  [ "$status" -eq 1 ]; [[ "$output" == *"scaffold script is missing"* ]]
}

@test "provenance: story behavior: X12 with a copier that renders nothing is red" {
  scaffold_fixture copier
  stub copier <<<'exit 0'
  run row_eval X12
  [ "$status" -eq 1 ]; [[ "$output" == *"did not render"* ]]
}

@test "provenance: story behavior: X12 with the scaffold and a rendering copier passes" {
  scaffold_fixture copier
  copier_stub
  run row_eval X12
  [ "$status" -eq 0 ]
}

@test "provenance: story behavior: X12 passes when the host BASH_ENV puts another copier first on PATH" {
  scaffold_fixture copier
  copier_stub
  mkdir -p "$T/shadow"; printf '#!/bin/bash\nexit 0\n' >"$T/shadow/copier"; chmod +x "$T/shadow/copier"
  printf 'PATH="%s/shadow:$PATH"\n' "$T" >"$T/bash-env.sh"
  BASH_ENV="$T/bash-env.sh" run row_eval X12
  [ "$status" -eq 0 ]
}

@test "scaffold retirement: a scaffold that never calls copier is red, even with copier installed" {
  scaffold_fixture own-renderer
  copier_stub
  run row_eval X12
  [ "$status" -eq 1 ]; [[ "$output" == *"never calls copier copy"* ]]
}

@test "provenance: story behavior: aider reading FAKE-AGENTS.md.bak is red" {
  skills_fixture; printf 'read:\n  - FAKE-AGENTS.md.bak\n' >"$T/home/.aider.conf.yml"
  run story_S11
  [ "$status" -eq 1 ]
}

@test "provenance: story behavior: aider reading FAKE-AGENTS.md is red" {
  skills_fixture; printf 'read: FAKE-AGENTS.md\n' >"$T/home/.aider.conf.yml"
  run story_S11
  [ "$status" -eq 1 ]
}

@test "unavailable evidence: a red row outranks an unreadable row in a story" {
  { head -1 "$REAL_DIR/replacements.tsv"; grep -E $'^X(12|18)\t' "$REAL_DIR/replacements.tsv"; } >"$REVAMP_MANIFEST"
  stub_brew_bundle; head -n 1 "$REAL_DIR/data/brew-profiles.tsv" >"$REVAMP_BREW_PROFILES"
  run story_S18
  [ "$status" -eq 1 ]; [[ "$output" == *"rows not done: X12 (cannot check: X18)"* ]]
}

# ------------------------------------------------------ S20-S23 (readiness)
# REVAMP_NOW_EPOCH 1796650000 = 2026-12-07 13:26:40 UTC.

daily_report() { # published time [earlier history times...]; writes a good receipt
  local pub="$1"; shift
  jq -n --arg p "$pub" --args '{url: "https://claude.ai/artifact/AbCdEf123", published: $p, pivots_first: true,
    prs: [{repo: "fyodoriv/agentbrew", number: 1669}], history: ($ARGS.positional + [$p])}' "$@" >"$REVAMP_DAILY_REPORT"
  jq '{url, published, pivots_first, prs}' "$REVAMP_DAILY_REPORT" >"$T/page.json"
}

sydney_reports() {
  metrics_fixture
  export REVAMP_DAILY_REPORT_START=2026-12-02
  STORY_NOW=$(jq -nr '"2026-12-10T08:00:00Z" | fromdateiso8601') # 19:00 in Sydney
  export REVAMP_NOW_EPOCH=$STORY_NOW
  # Sydney in December is UTC+11. Each evening and the next morning share a UTC date.
  local d hist=()
  for d in 02 03 04 05 06 07 08 09; do
    hist+=("2026-12-${d}T07:00:00Z" "2026-12-${d}T22:00:00Z")
  done
  daily_report 2026-12-10T07:00:00Z "${hist[@]}"
}

@test "S20 counts on-time Sydney reports in local slots (#1864)" {
  sydney_reports
  export REVAMP_DAILY_REPORT_TZ=Australia/Sydney
  run story_S20; [ "$status" -eq 0 ]
  REVAMP_GAUGES='daily_report_late_7d|S20|times|down|0' run_metrics --dry-run
  gauge daily_report_late_7d | jq -e '.readable == true and .value == 0'
}

@test "S20 treats a misspelled time zone as an incomplete schedule (#1864)" {
  sydney_reports
  export REVAMP_DAILY_REPORT_TZ=Australia/Sidney
  run story_S20
  [ "$status" -eq 2 ]; [[ "$output" == *"valid schedule"* ]]
  REVAMP_GAUGES='daily_report_late_7d|S20|times|down|0' run_metrics --dry-run
  gauge daily_report_late_7d | jq -e '.readable == false and (has("value") | not)'
}

@test "daily coverage detects missed reports in sparse and truncated history and verifies publication" {
  metrics_fixture
  export REVAMP_DAILY_REPORT_START=2026-11-30
  daily_report 2026-12-07T09:00:00Z 2026-11-30T18:00:00Z
  run story_S20; [ "$status" -eq 1 ]
  REVAMP_GAUGES='daily_report_late_7d|S20|times|down|0' run_metrics --dry-run
  gauge daily_report_late_7d | jq -e '.value == 12'
  daily_report 2026-12-07T09:00:00Z
  run story_S20; [ "$status" -eq 1 ]
  REVAMP_GAUGES='daily_report_late_7d|S20|times|down|0' run_metrics --dry-run
  gauge daily_report_late_7d | jq -e '.value == 13'
  twice_daily
  run story_S20; [ "$status" -eq 0 ]
  REVAMP_GAUGES='daily_report_late_7d|S20|times|down|0' run_metrics --dry-run
  gauge daily_report_late_7d | jq -e '.value == 0'
  echo '{"url":"https://claude.ai/artifact/invented","published":"2026-12-07T09:00:00Z"}' >"$T/page.json"
  run story_S20; [ "$status" -eq 1 ]
  rm "$T/page.json"
  run story_S20; [ "$status" -eq 2 ]
}

@test "daily coverage detects missed reports from the first evening deadline" {
  export REVAMP_DAILY_REPORT_START=2026-12-07
  run story_S20; [ "$status" -eq 2 ]; [[ "$output" == *"first evening"* ]]
  STORY_NOW=$(jq -nr '"2026-12-07T19:00:00Z"|fromdateiso8601')
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"no daily report"* ]]
  daily_report 2026-12-07T18:00:00Z
  run story_S20; [ "$status" -eq 0 ]
}

@test "daily coverage counts a slot as missed only after its window ends" {
  metrics_fixture
  export REVAMP_DAILY_REPORT_START=2026-12-01
  local d h hist=(2026-12-01T18:00:00Z)
  for d in 02 03 04 05 06 07 08 09; do for h in 09 18; do hist+=("2026-12-${d}T$h:00:00Z"); done; done
  # every slot from 12-01 6 pm to 12-09 6 pm published; the last one is the receipt
  daily_report 2026-12-09T18:00:00Z "${hist[@]:0:${#hist[@]}-1}"
  local t
  for t in 2026-12-10T08:59:00Z 2026-12-10T09:00:30Z 2026-12-10T09:30:00Z; do
    STORY_NOW=$(jq -nr --arg t "$t" '$t | fromdateiso8601'); export REVAMP_NOW_EPOCH=$STORY_NOW
    REVAMP_GAUGES='daily_report_late_7d|S20|times|down|0' run_metrics --dry-run
    gauge daily_report_late_7d | jq -e '.value == 0'
    run story_S20; [ "$status" -eq 0 ]
  done
  # one real miss earlier in the week stays one while today's morning slot is open
  local kept=()
  for t in "${hist[@]:0:${#hist[@]}-1}"; do [ "$t" = 2026-12-05T09:00:00Z ] || kept+=("$t"); done
  daily_report 2026-12-09T18:00:00Z "${kept[@]}"
  STORY_NOW=$(jq -nr '"2026-12-10T09:00:30Z" | fromdateiso8601'); export REVAMP_NOW_EPOCH=$STORY_NOW
  run story_S20; [ "$status" -eq 0 ]
  # an unpublished morning counts once its window closes at 6 pm; the 16 h age check is red well before
  STORY_NOW=$(jq -nr '"2026-12-10T17:59:00Z" | fromdateiso8601'); export REVAMP_NOW_EPOCH=$STORY_NOW
  REVAMP_GAUGES='daily_report_late_7d|S20|times|down|0' run_metrics --dry-run
  gauge daily_report_late_7d | jq -e '.value == 1'
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"23 h 59 min old"* ]]
  STORY_NOW=$(jq -nr '"2026-12-10T18:00:00Z" | fromdateiso8601'); export REVAMP_NOW_EPOCH=$STORY_NOW
  REVAMP_GAUGES='daily_report_late_7d|S20|times|down|0' run_metrics --dry-run
  gauge daily_report_late_7d | jq -e '.value == 2'
}

evening_report() { # [jq edit]: every slot from 11-30 to 12-07 6 pm published, the last with no merge
  twice_daily
  jq '(.published = "2026-12-07T18:00:00Z" | .history += [.published] | .prs = []) | '"${1:-.}" "$T/daily.json" >"$T/d2" && mv "$T/d2" "$T/daily.json"
  jq '{url, published, pivots_first, prs}' "$T/daily.json" >"$T/page.json"
}

@test "trace B4 evening publication" {
  export REVAMP_DAILY_REPORT_START=2026-11-30
  STORY_NOW=$(jq -nr '"2026-12-07T18:30:00Z" | fromdateiso8601')
  # a verified evening with no merge: an empty prs list, read back from the page
  evening_report
  run story_S20; [ "$status" -eq 0 ]
  # unpublished: the receipt says 6 pm, the page still shows the morning report
  jq '.published = "2026-12-07T09:00:00Z"' "$T/page.json" >"$T/p2" && mv "$T/p2" "$T/page.json"
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"page publication differs"* ]]
  # an invented artifact link, also when the receipt and a page copy agree on it
  evening_report '.url = "https://claude.ai/artifact/Invented999"'
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"private report page"* ]]
  # a page that cannot be read is no publication evidence
  evening_report; rm "$T/page.json"
  run story_S20; [ "$status" -eq 2 ]; [[ "$output" == *"could not read the published page"* ]]
  # skipped evenings: a morning report every day, no 6 pm report for three days
  evening_report '.history -= ["2026-12-04T18:00:00Z", "2026-12-05T18:00:00Z", "2026-12-06T18:00:00Z"]'
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"missed 3 slots"* ]]
  # six days between two receipts
  evening_report '.history = ["2026-12-01T18:00:00Z", .published]'
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"missed 12 slots"* ]]
  # the pivot keeps both daily reports, also with no merge (decision R3)
  grep '^| S20 ' "$REAL_DIR/METRICS.md" | awk -F'|' '{ print $7 }' >"$T/pivot"
  grep -q 'also with no merge' "$T/pivot"
  run grep -q 'step of every merge' "$T/pivot"
  [ "$status" -eq 1 ]
}

@test "S20 accepts independent page times up to 30 minutes before the receipt (#1889)" {
  daily_report 2026-12-07T12:00:00Z
  for saved in 2026-12-07T11:59:59Z 2026-12-07T11:30:00Z; do
    jq --arg published "$saved" '{url, published:$published, pivots_first, prs}' "$REVAMP_DAILY_REPORT" >"$T/page.json"
    run story_S20; [ "$status" -eq 0 ]
  done
  for saved in 2026-12-07T12:00:01Z 2026-12-07T11:29:59Z 2026-12-06T12:00:00Z invalid; do
    jq --arg published "$saved" '{url, published:$published, pivots_first, prs}' "$REVAMP_DAILY_REPORT" >"$T/page.json"
    run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"page publication differs"* ]]
  done
}

@test "S20 reads its settings file and checks the receipt with the real reader (#2067)" {
  unset REVAMP_DAILY_REPORT_START REVAMP_DAILY_REPORT_TZ REVAMP_DAILY_REPORT_URL REVAMP_DAILY_REPORT_READER
  DAILY_REPORT_URL=""
  REVAMP_SETTINGS="$T/home/.config/revamp/settings.env"
  # a missing file stays incomplete and names the file to create
  run story_S20; [ "$status" -eq 2 ]; [[ "$output" == *"create $REVAMP_SETTINGS"* ]]
  mkdir -p "$T/home/.config/revamp"
  printf '%s\n' '# S20 schedule' REVAMP_DAILY_REPORT_START=2026-11-30 'REVAMP_DAILY_REPORT_TZ="UTC"' \
    REVAMP_DAILY_REPORT_URL=https://claude.ai/artifact/AbCdEf123 "REVAMP_DAILY_REPORT_READER=$REAL_DIR/read-report.py" >"$REVAMP_SETTINGS"
  load_revamp_settings; DAILY_REPORT_URL="$REVAMP_DAILY_REPORT_URL"
  export REVAMP_REPORT_VERSIONS="$T/versions.jsonl"
  STORY_NOW=$(jq -nr '"2026-12-07T18:30:00Z" | fromdateiso8601')
  evening_report; rm "$T/page.json"
  # no saved page version yet: the real reader has no publication to confirm
  run story_S20; [ "$status" -eq 2 ]; [[ "$output" == *"could not read the published page"* ]]
  echo '{"url": "https://claude.ai/artifact/AbCdEf123", "version": "v1", "saved": "2026-12-07T17:58:00Z", "pivots_first": true, "prs": []}' >"$REVAMP_REPORT_VERSIONS"
  run story_S20; [ "$status" -eq 0 ]
  # a bad line keeps S20 incomplete and names the line
  echo 'source ~/evil.sh' >>"$REVAMP_SETTINGS"
  REVAMP_SETTINGS_ERROR=""; load_revamp_settings
  run story_S20; [ "$status" -eq 2 ]; [[ "$output" == *"settings.env line 6 is not a REVAMP_NAME=value line"* ]]
}

@test "S20 rejects a page with pivots last despite a positive receipt (#1890)" {
  daily_report 2026-12-07T01:26:40Z
  jq '.pivots_first = false' "$REVAMP_DAILY_REPORT" >"$T/page.json"
  run story_S20
  [ "$status" -eq 1 ]; [[ "$output" == *"pivots_first"* ]]
}

@test "S20 rejects an empty receipt when the page lists a PR (#1890)" {
  daily_report 2026-12-07T01:26:40Z
  jq '.prs = []' "$REVAMP_DAILY_REPORT" >"$T/d2" && mv "$T/d2" "$REVAMP_DAILY_REPORT"
  run story_S20
  [ "$status" -eq 1 ]; [[ "$output" == *"prs"* ]]
}

@test "S20 rejects missing reader fields and a PR missing from the page (#1890)" {
  daily_report 2026-12-07T01:26:40Z
  jq 'del(.pivots_first)' "$REVAMP_DAILY_REPORT" >"$T/page.json"
  run story_S20
  [ "$status" -eq 1 ]; [[ "$output" == *"pivots_first"* ]]
  jq 'del(.prs)' "$REVAMP_DAILY_REPORT" >"$T/page.json"
  run story_S20
  [ "$status" -eq 1 ]; [[ "$output" == *"prs"* ]]
  jq '.prs = []' "$REVAMP_DAILY_REPORT" >"$T/page.json"
  run story_S20
  [ "$status" -eq 1 ]; [[ "$output" == *"prs"* ]]
}

@test "S20 positive: a report published 12 hours ago with pivots first passes" {
  daily_report 2026-12-07T01:26:40Z
  run story_S20
  [ "$status" -eq 0 ]
}

@test "S20 false success: no receipt, a stale report, a future time or pivots not first is red" {
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"no daily report"* ]]
  daily_report 2026-12-05T13:26:40Z
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"48 h 0 min old"* ]]
  daily_report 2026-12-08T13:26:40Z
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"future"* ]]
  daily_report 2026-12-07T01:26:40Z; jq '.pivots_first = false' "$T/daily.json" >"$T/d2" && mv "$T/d2" "$T/daily.json"
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"pivot"* ]]
  daily_report 2026-12-07T01:26:40Z; jq '.url = "https://example.com/x"' "$T/daily.json" >"$T/d2" && mv "$T/d2" "$T/daily.json"
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"private report page"* ]]
  daily_report yesterday
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"published time"* ]]
}

twice_daily() { # skipped times...: a receipt published at 9 am and 6 pm UTC from 11-30 to 12-07 9 am, minus the skipped ones
  local d h t hist=()
  for d in 2026-11-30 2026-12-01 2026-12-02 2026-12-03 2026-12-04 2026-12-05 2026-12-06 2026-12-07; do
    for h in 09 18; do
      t="${d}T$h:00:00Z"
      [ "$t" != 2026-12-07T18:00:00Z ] || continue
      [[ " $* " == *" $t "* ]] || hist+=("$t")
    done
  done
  # the last time is the published one; daily_report adds it to the history
  daily_report 2026-12-07T09:00:00Z "${hist[@]:0:${#hist[@]}-1}"
}

@test "owner and report windows: a homepage URL, a bad prs list, 16h59m or two late gaps in 7 days is red" {
  daily_report 2026-12-07T01:26:40Z; jq '.url = "https://claude.ai/"' "$T/daily.json" >"$T/d2" && mv "$T/d2" "$T/daily.json"
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"private report page"* ]]
  daily_report 2026-12-07T01:26:40Z; jq '.prs = [7]' "$T/daily.json" >"$T/d2" && mv "$T/d2" "$T/daily.json"
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"prs list"* ]]
  daily_report 2026-12-06T20:27:40Z
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"16 h 59 min old"* ]]
  daily_report 2026-12-06T21:26:40Z
  run story_S20; [ "$status" -eq 0 ]
  export REVAMP_DAILY_REPORT_START=2026-11-30
  # every 9 am and 6 pm report for 7 days: the night gap is 15 h, under the 16 h limit
  twice_daily
  run story_S20; [ "$status" -eq 0 ]
  # one missed report is one 24 h gap: still fewer than 2
  twice_daily 2026-12-03T18:00:00Z
  run story_S20; [ "$status" -eq 0 ]
  # two missed reports in 7 days are two late gaps
  twice_daily 2026-12-03T18:00:00Z 2026-12-05T09:00:00Z
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"missed 2 slots"* ]]
  # once a day (the old rule) is late every day
  daily_report 2026-12-07T09:00:00Z 2026-12-01T18:00:00Z 2026-12-02T18:00:00Z 2026-12-03T18:00:00Z 2026-12-04T18:00:00Z 2026-12-05T18:00:00Z 2026-12-06T18:00:00Z
  run story_S20; [ "$status" -eq 1 ]; [[ "$output" == *"missed"* ]]
}

@test "S20 unavailable evidence: a receipt that is not JSON or empty is incomplete" {
  daily_report 2026-12-07T01:26:40Z; echo '{bad' >"$T/daily.json"
  run story_S20
  [ "$status" -eq 2 ]
  : >"$T/daily.json"
  run story_S20
  [ "$status" -eq 2 ]
}

owner_minutes_fixture() { # eight owner_minutes values for the 8 weeks after a 2026-09-07 rule change
  upkeep_fixture 10 10 0 0 10 0 0 10 0 0 10 0 0
  move_cutoff 2026-09-07
  upkeep_edit ".weeks |= [to_entries[] | if .key >= 4 then .value + {owner_minutes: ([$1, $2, $3, $4, $5, $6, $7, $8][.key - 4])} else .value + {owner_minutes: 300} end]"
}

@test "owner time proves a reduction" {
  owner_minutes_fixture 220 220 220 220 220 220 220 220
  upkeep_edit 'del(.weeks[0].owner_minutes)'
  run story_S21; [ "$status" -eq 2 ]
  upkeep_edit '.weeks[:4] |= map(.owner_minutes = 100)'
  run story_S21; [ "$status" -eq 1 ]; [[ "$output" == *"baseline 100"* ]]
  upkeep_edit '.weeks[:4] |= map(.owner_minutes = 300)'
  run story_S21; [ "$status" -eq 0 ]; [[ "$output" == *"baseline 300"* ]]
}

@test "S21 positive: 8 post-change weeks with both 4-week means at most 230 pass" {
  owner_minutes_fixture 200 220 240 220 220 220 220 220
  run story_S21
  [ "$status" -eq 0 ]
}

@test "S21 false success: a mean over 230, a missing week value or no report is red" {
  owner_minutes_fixture 240 240 240 240 240 240 240 240
  run story_S21; [ "$status" -eq 1 ]; [[ "$output" == *"average 240"* ]]
  owner_minutes_fixture 200 200 200 200 200 200 200 null
  run story_S21; [ "$status" -eq 1 ]; [[ "$output" == *"no valid owner_minutes"* ]]
  rm "$T/bin/upkeep-report"
  run story_S21; [ "$status" -eq 1 ]; [[ "$output" == *"no upkeep-report"* ]]
}

@test "S21 without 8 post-change weeks: red, naming the first day and the missing source" {
  owner_minutes_fixture 200 200 200 200 200 200 200 null
  upkeep_edit '.gaps = [{column: "owner_minutes", reason: "no source yet"}]'
  run story_S21
  [ "$status" -eq 1 ]; [[ "$output" == *"no valid owner_minutes"* ]]
  [[ "$output" == *"8 full weeks on or after 2026-09-07, so it can be measured from 2026-11-02; owner_minutes gap: no source yet"* ]]
}

@test "owner time requires eligible weeks" {
  # one good 4-week mean after a bad month is an early signal, not the 8-week cut
  owner_minutes_fixture 400 400 400 400 220 220 220 220
  [ "$(owner_minutes_mean)" = 220 ]
  run story_S21; [ "$status" -eq 1 ]; [[ "$output" == *"average 400 then 220"* ]]
  # weeks from before the first rule change never count as owner time after it
  owner_minutes_fixture 200 200 200 200 200 200 200 200
  move_cutoff 2026-10-12
  run owner_minutes_mean; [ "$status" -ne 0 ]; [ -z "$output" ]
  run story_S21; [ "$status" -eq 1 ]; [[ "$output" == *"no valid owner_minutes"* ]]
}

@test "locked baseline rejects a moved cutoff" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  run story_S03; [ "$status" -eq 0 ]
  # the report moves its own cutoff; the locked date in rollout.tsv does not move
  upkeep_edit '.first_rule_change = "2026-11-02"'
  run story_S03; [ "$status" -eq 1 ]; [[ "$output" == *"rollout.tsv locks 2026-10-05"* ]]
  run upkeep_baseline_weeks; [ "$status" -eq 1 ]
  # no locked date yet: nothing before or after the cutoff can be counted
  upkeep_edit '.first_rule_change = "2026-10-05"'
  printf 'change\tdate\nfirst_rule_change\t-\n' >"$REVAMP_ROLLOUT"
  run story_S03; [ "$status" -eq 1 ]; [[ "$output" == *"no locked first_rule_change"* ]]
  run owner_minutes_mean; [ "$status" -ne 0 ]
  # a baseline must be the 8 weeks right before the cutoff, not weeks months earlier
  move_cutoff 2027-03-01
  REVAMP_TODAY=2027-03-03 TODAY=2027-03-03 run upkeep_baseline_weeks
  [ "$status" -eq 0 ]; [ "$output" = 0 ]
}

@test "locked baseline rejects an impossible rollout date such as February 30" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  run rollout_date first_rule_change
  [ "$status" -eq 0 ]; [ "$output" = 2026-10-05 ]
  # S03 checks the report before it compares the locked date, so keep the report valid
  # (2026-10-05) and lock only the impossible day in rollout.tsv.
  printf 'change\tdate\nfirst_rule_change\t2026-02-30\njudge_gate_active\t2026-10-01T12:00:00Z\n' >"$REVAMP_ROLLOUT"
  run rollout_date first_rule_change
  [ "$status" -eq 1 ]; [[ "$output" == *"no locked first_rule_change"* ]]
  run story_S03
  [ "$status" -eq 1 ]; [[ "$output" == *"no locked first_rule_change"* ]]
}

@test "locked baseline rejects an impossible report cutoff date such as February 30" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  run story_S03; [ "$status" -eq 0 ]
  # The rollout.tsv lock stays a real day (2026-10-05); only the report's own date is impossible.
  upkeep_edit '.first_rule_change = "2026-02-30"'
  run rollout_date first_rule_change
  [ "$status" -eq 0 ]; [ "$output" = 2026-10-05 ]
  run story_S03
  [ "$status" -eq 1 ]; [[ "$output" == *"report weeks are invalid: no first_rule_change date"* ]]
}

agent_matrix() { # date for every env; each row names a real agentbrew commit and its own evidence file
  local rev e tool
  rev="$(git -C "$T/apps/tooling/agentbrew" rev-parse --short HEAD)"; AGENT_REV="$rev"
  mkdir -p "$T/home/agent-logs"
  { printf 'env\tresult\tdate\trevision\tevidence\n'
    for e in "${required_agents[@]}"; do
      { printf 'revamp-agent-check: %s %s pass\n' "$e" "$rev"
        grep -vE '^[[:space:]]*(#|$)' "$REAL_DIR/data/agent-tools.txt" | while read -r tool; do
          printf 'revamp-tool-check: %s %s %s pass\n' "$e" "$tool" "$rev"; done; } >"$T/home/agent-logs/$e.txt"
      printf '%s\tpass\t%s\t%s\t~/agent-logs/%s.txt\n' "$e" "$1" "$rev" "$e"
    done; } >"$REVAMP_AGENT_MATRIX"
}

@test "destructive entry rehearsal" {
  # S22: an agent marker with no per-tool result, or one tool missing, is red
  agent_matrix 2026-11-30
  run story_S22; [ "$status" -eq 0 ]
  sed -i.bak '/revamp-tool-check/d' "$T/home/agent-logs/kimi.txt"
  run story_S22; [ "$status" -eq 1 ]; [[ "$output" == *"5 of 6 agents"* ]]
  agent_matrix 2026-11-30; sed -i.bak '/ analyze /d' "$T/home/agent-logs/openhands.txt"
  run story_S22; [ "$status" -eq 1 ]
  # S23: the LaunchAgent restore must be rehearsed against the current snapshot
  restore_receipt 2026-11-27
  run story_S23; [ "$status" -eq 0 ]
  rm "$T/launchd-restore.tsv"
  run story_S23; [ "$status" -eq 1 ]; [[ "$output" == *"LaunchAgent restore has not been rehearsed"* ]]
  restore_receipt 2026-11-27; printf 'com.example.other\t-\tloaded\tenabled\t-\t-\n' >>"$REVAMP_LAUNCHD_SNAPSHOT"
  run story_S23; [ "$status" -eq 1 ]; [[ "$output" == *"against another snapshot"* ]]
  rm "$REVAMP_LAUNCHD_SNAPSHOT"; restore_receipt 2026-11-27; printf '2026-11-28\tabc\tfail\n' >>"$T/launchd-restore.tsv"
  run story_S23; [ "$status" -eq 1 ]; [[ "$output" == *"did not pass"* ]]
}

@test "S22 positive: the required agents pass without aider evidence" {
  agent_matrix 2026-11-30
  run story_S22
  [ "$status" -eq 0 ]
}

@test "S22 false success: an old row, a fail row, a row with no evidence or no file is red" {
  agent_matrix 2026-10-01
  run story_S22; [ "$status" -eq 1 ]; [[ "$output" == *"0 of 6"* ]]
  agent_matrix 2026-11-30; sed -i.bak 's/^kimi\tpass/kimi\tfail/' "$T/agents.tsv"
  run story_S22; [ "$status" -eq 1 ]; [[ "$output" == *"5 of 6"* ]]
  agent_matrix 2026-11-30; sed -i.bak 's|^\(openhands\tpass\t2026-11-30\t[0-9a-f]*\t\).*|\1|' "$T/agents.tsv"
  run story_S22; [ "$status" -eq 1 ]; [[ "$output" == *"5 of 6"* ]]
  rm "$T/agents.tsv"
  run story_S22; [ "$status" -eq 1 ]
}

@test "S22 false success: a newer fail row overrides an older pass, and a placeholder is no evidence" {
  agent_matrix 2026-11-30; printf 'codex\tfail\t2026-12-05\t%s\t~/agent-logs/codex.txt\n' "$AGENT_REV" >>"$T/agents.tsv"
  run story_S22; [ "$status" -eq 1 ]; [[ "$output" == *"5 of 6"* ]]
  agent_matrix 2026-11-30; sed -i.bak 's|^orca\tpass\t2026-11-30\t.*|orca\tpass\t2026-11-30\t-\t-|' "$T/agents.tsv"
  run story_S22; [ "$status" -eq 1 ]; [[ "$output" == *"5 of 6"* ]]
}

@test "destructive readiness: same-day receipt reversal, so a later fail on the same date decides" {
  agent_matrix 2026-12-05; printf 'codex\tfail\t2026-12-05\t%s\t~/agent-logs/codex.txt\n' "$AGENT_REV" >>"$T/agents.tsv"
  run story_S22; [ "$status" -eq 1 ]; [[ "$output" == *"5 of 6"* ]]
  restore_receipt 2026-12-05; printf '.codex\tno\t2026-12-05\n' >>"$T/restore.tsv"
  run story_S23; [ "$status" -eq 1 ]; [[ "$output" == *"not identical"* ]]
  # the reverse order: a fail, then a later same-day pass, releases
  restore_receipt 2026-12-05; { printf '.codex\tno\t2026-12-05\n'; cat "$T/restore.tsv"; } >"$T/r2" && mv "$T/r2" "$T/restore.tsv"
  run story_S23; [ "$status" -eq 0 ]
}

@test "destructive readiness: missing evidence, evidence for another agent or a commit not in agentbrew holds S22" {
  agent_matrix 2026-12-05
  local e file
  for e in "${required_agents[@]}"; do
    file="$T/home/agent-logs/$e.txt"
    mv "$file" "$file.b"
    run story_S22; [ "$status" -eq 1 ]; [[ "$output" == *"5 of 6"* ]]
    mv "$file.b" "$file"
  done
  agent_matrix 2026-12-05; cp "$T/home/agent-logs/codex.txt" "$T/home/agent-logs/kimi.txt"
  run story_S22; [ "$status" -eq 1 ]; [[ "$output" == *"5 of 6"* ]]
  agent_matrix 2026-12-05; sed -i.bak "s/^openhands\tpass\t2026-12-05\t$AGENT_REV/openhands\tpass\t2026-12-05\tdeadbee/" "$T/agents.tsv"
  printf 'revamp-agent-check: openhands deadbee pass\n' >"$T/home/agent-logs/openhands.txt"
  run story_S22; [ "$status" -eq 1 ]; [[ "$output" == *"5 of 6"* ]]
}

@test "destructive readiness: a target absent from this Mac is deferred, and no target at all is incomplete" {
  restore_receipt 2026-12-05; rm -rf "$T/home/.kiro"; sed -i.bak '/^\.kiro/d' "$T/restore.tsv"
  run story_S23; [ "$status" -eq 0 ]
  rm -rf "$T/home/.claude" "$T/home/.claude.json" "$T/home/.codex" "$T/home/.config/opencode"
  run story_S23; [ "$status" -eq 2 ]
}

@test "S22 unavailable evidence: a wrong header is incomplete" {
  agent_matrix 2026-11-30; sed -i.bak '1s/.*/env\tresult/' "$T/agents.tsv"
  run story_S22
  [ "$status" -eq 2 ]
}

restore_receipt() { # date for every target; the targets exist in the fixture home and in one archive
  mkdir -p "$T/home/.claude" "$T/home/.codex" "$T/home/.config/opencode" "$T/home/.kiro" "$T/home/backups"
  : >"$T/home/.claude.json"; echo settings >"$T/home/.claude/settings.json"
  tar -cf "$T/home/backups/agent-config.tar" -C "$T/home" .claude .claude.json .codex .config/opencode .kiro
  local sha; sha="$(shasum -a 256 "$T/home/backups/agent-config.tar" | cut -d' ' -f1)"
  for t in .claude .claude.json .codex .config/opencode .kiro; do
    printf '%s\tyes\t%s\t~/backups/agent-config.tar\t%s\n' "$t" "$1" "$sha"
  done >"$REVAMP_RESTORE_RECEIPT"
  # the LaunchAgent restore, rehearsed the same day against the current snapshot
  [ -s "$REVAMP_LAUNCHD_SNAPSHOT" ] || printf 'com.example.job\tpresent\tloaded\tenabled\t-\t-\n' >"$REVAMP_LAUNCHD_SNAPSHOT"
  printf 'date\tsnapshot_sha256\tresult\n%s\t%s\tpass\n' "$1" "$(shasum -a 256 "$REVAMP_LAUNCHD_SNAPSHOT" | cut -d' ' -f1)" >"$REVAMP_LAUNCHD_RESTORE_RECEIPT"
}

@test "trace B1 deletion evidence: a yes row needs the archive it restored from" {
  restore_receipt 2026-11-27; sed -i.bak 's/\t~\/backups.*$//' "$T/restore.tsv"
  run story_S23; [ "$status" -eq 1 ]; [[ "$output" == *"no archive"* ]]
  restore_receipt 2026-11-27; rm "$T/home/backups/agent-config.tar"
  run story_S23; [ "$status" -eq 1 ]; [[ "$output" == *"no archive"* ]]
  restore_receipt 2026-11-27; echo changed >>"$T/home/backups/agent-config.tar"
  run story_S23; [ "$status" -eq 1 ]; [[ "$output" == *"checksum"* ]]
  restore_receipt 2026-11-27; tar -cf "$T/home/backups/agent-config.tar" -C "$T/home" .codex
  sha="$(shasum -a 256 "$T/home/backups/agent-config.tar" | cut -d' ' -f1)"
  sed -i.bak "s/\t[0-9a-f]\{64\}$/\t$sha/" "$T/restore.tsv"
  run story_S23; [ "$status" -eq 1 ]; [[ "$output" == *"not in its archive"* ]]
}

@test "S23 positive: every target restored identical 10 days ago passes" {
  restore_receipt 2026-11-27
  run story_S23
  [ "$status" -eq 0 ]
}

@test "S23 false success: a newer non-identical row overrides an older identical one" {
  restore_receipt 2026-11-27; printf '.codex\tno\t2026-12-01\n' >>"$T/restore.tsv"
  run story_S23; [ "$status" -eq 1 ]
}

@test "S23 false success: an old rehearsal, a non-identical target or no receipt is red" {
  restore_receipt 2026-10-01
  run story_S23; [ "$status" -eq 1 ]; [[ "$output" == *"days old"* ]]
  restore_receipt 2026-11-27; sed -i.bak 's/^\.codex\tyes/.codex\tno/' "$T/restore.tsv"
  run story_S23; [ "$status" -eq 1 ]; [[ "$output" == *"not identical"* ]]
  rm "$T/restore.tsv"
  run story_S23; [ "$status" -eq 1 ]; [[ "$output" == *"not been rehearsed"* ]]
}

@test "S23 false success: an impossible restore receipt date such as February 30 is red" {
  restore_receipt 2024-02-29
  run age_days 2024-02-29; [ "$status" -eq 0 ]
  for d in 2026-02-30 2026-11-31; do
    # A LaunchAgent restore receipt with an impossible day is rejected.
    restore_receipt 2026-11-27
    printf 'date\tsnapshot_sha256\tresult\n%s\t%s\tpass\n' "$d" \
      "$(shasum -a 256 "$REVAMP_LAUNCHD_SNAPSHOT" | cut -d' ' -f1)" >"$REVAMP_LAUNCHD_RESTORE_RECEIPT"
    run age_days "$d"; [ "$status" -ne 0 ]
    run launchd_restore_age; [ "$status" -ne 0 ]
    run story_S23
    [ "$status" -eq 1 ]; [[ "$output" == *"LaunchAgent restore receipt has no valid date"* ]]
    # So is an impossible day on a per-target restore row.
    restore_receipt "$d"
    run story_S23
    [ "$status" -eq 1 ]; [[ "$output" == *"restore receipt for .claude has no valid date"* ]]
  done
}

# ------------------------------------------------------ S24-S25 (careerbrew)
# careerbrew's main branch is read with gh api: the stub serves files from
# $T/gh-files/<path> and the compare status from $T/gh-compare. A missing file is
# GitHub's 404; GH_FAIL=1 is a network failure, GH_COMPARE_FAIL=1 fails only the compare.

FIX_SHA=cd3a80d754fe31ccb2866452d59915f3c7e3a0ba
stub_gh_api() {
  stub gh <<'EOF'
[ -z "$GH_FAIL" ] || { echo "error connecting to api.github.com" >&2; exit 1; }
[ "$1" = api ] || exit 1
case "$*" in
  *"/compare/"*)
    echo "$*" >>"$FIX/gh-compare.calls"
    [ -z "$GH_COMPARE_FAIL" ] || { echo "error connecting to api.github.com" >&2; exit 1; }
    [ -r "$FIX/gh-compare" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
    cat "$FIX/gh-compare" ;;
  *"/contents/"*)
    p="${!#}"; p="${p#*/contents/}"; p="${p%\?ref=main}"
    [ -r "$FIX/gh-files/$p" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
    cat "$FIX/gh-files/$p" ;;
  *) exit 1 ;;
esac
EOF
}
career_ops_yaml() { # commit value [upstream]: careerbrew's pin file on main
  mkdir -p "$T/gh-files/config"
  printf '# pin\nupstream: %s\ntag: career-ops-v1.41.0\ncommit: %s\nfeatures:\n  "mode:scan": {via: mode}\n' \
    "${2:-https://github.com/career-ops-hq/career-ops.git}" "$1" >"$T/gh-files/config/career-ops.yaml"
}
work_plan_skill() { # text: careerbrew's work-plan skill on main
  mkdir -p "$T/gh-files/skills/careerbrew-work-plan"
  printf '%s\n' "$1" >"$T/gh-files/skills/careerbrew-work-plan/SKILL.md"
}
GOOD_SKILL='One worker per host: **Claude** for careerbrew, **Codex** for deep tasks, **Kimi** for small tasks. Skip Kimi when its quota shows under 10% left.'
workers_receipt() { # rows "date host state"...: writes the worker receipt
  local r d h st
  printf 'date\thost\ttask\tstate\n' >"$T/workers.tsv"
  for r in "$@"; do read -r d h st <<<"$r"; printf '%s\t%s\tplan task #1\t%s\n' "$d" "$h" "$st" >>"$T/workers.tsv"; done
}
good_workers() { workers_receipt "2026-12-06 claude working" "2026-12-07 codex done" "2026-12-05 kimi working"; }

@test "S24 positive: a full SHA equal to or ahead of the location fix passes" {
  stub_gh_api; career_ops_yaml "$FIX_SHA"; echo identical >"$T/gh-compare"
  run story_S24; [ "$status" -eq 0 ]
  grep -q "repos/career-ops-hq/career-ops/compare/$FIX_SHA...$FIX_SHA" "$T/gh-compare.calls"
  career_ops_yaml 1111111111111111111111111111111111111111; echo ahead >"$T/gh-compare"
  run story_S24; [ "$status" -eq 0 ]
  # a quoted SHA and an ssh upstream are read too
  career_ops_yaml "\"$FIX_SHA\"" git@github.com:career-ops-hq/career-ops.git; echo identical >"$T/gh-compare"
  run story_S24; [ "$status" -eq 0 ]
}

@test "S24 false success: a tag, a short SHA, an older or diverged pin, no file or no upstream is red" {
  stub_gh_api; echo identical >"$T/gh-compare"
  run story_S24; [ "$status" -eq 1 ]; [[ "$output" == *"no config/career-ops.yaml"* ]]
  career_ops_yaml career-ops-v1.41.0
  run story_S24; [ "$status" -eq 1 ]; [[ "$output" == *"not a full commit SHA"* ]]
  career_ops_yaml cd3a80d7
  run story_S24; [ "$status" -eq 1 ]; [[ "$output" == *"not a full commit SHA"* ]]
  career_ops_yaml ''
  run story_S24; [ "$status" -eq 1 ]; [[ "$output" == *"not a full commit SHA"* ]]
  career_ops_yaml "$FIX_SHA"; echo behind >"$T/gh-compare"
  run story_S24; [ "$status" -eq 1 ]; [[ "$output" == *"does not include the US-only location fix"* ]]
  echo diverged >"$T/gh-compare"
  run story_S24; [ "$status" -eq 1 ]; [[ "$output" == *"diverged"* ]]
  rm "$T/gh-compare"
  run story_S24; [ "$status" -eq 1 ]; [[ "$output" == *"is not a commit of career-ops-hq/career-ops"* ]]
  echo identical >"$T/gh-compare"; career_ops_yaml "$FIX_SHA" https://example.com/career-ops.git
  run story_S24; [ "$status" -eq 1 ]; [[ "$output" == *"no GitHub upstream"* ]]
}

@test "S24 unavailable evidence: no gh, a network failure or an empty compare is incomplete" {
  career_ops_yaml "$FIX_SHA"; echo identical >"$T/gh-compare"
  run story_S24; [ "$status" -eq 2 ]; [[ "$output" == *"gh is not installed"* ]]
  stub_gh_api
  GH_FAIL=1 run story_S24; [ "$status" -eq 2 ]; [[ "$output" == *"could not read config/career-ops.yaml"* ]]
  GH_COMPARE_FAIL=1 run story_S24; [ "$status" -eq 2 ]; [[ "$output" == *"could not compare"* ]]
  : >"$T/gh-compare"
  run story_S24; [ "$status" -eq 2 ]; [[ "$output" == *"no compare status"* ]]
}

@test "S25 positive: the skill names the three hosts with a quota rule, and each worked within 2 days" {
  stub_gh_api; work_plan_skill "$GOOD_SKILL"; good_workers
  run story_S25; [ "$status" -eq 0 ]
  # an older blocked row is replaced by a newer working one; on one date the later line wins
  workers_receipt "2026-12-01 claude blocked" "2026-12-06 claude working" "2026-12-07 codex blocked" "2026-12-07 codex done" "2026-12-07 kimi working"
  run story_S25; [ "$status" -eq 0 ]
}

@test "S25 false success: no receipt, a stale, blocked, missing or undated host, or a weak skill is red" {
  stub_gh_api; work_plan_skill "$GOOD_SKILL"
  run story_S25; [ "$status" -eq 1 ]; [[ "$output" == *"no worker receipt"* ]]
  workers_receipt "2026-12-06 claude working" "2026-12-07 codex done" "2026-12-04 kimi working"
  run story_S25; [ "$status" -eq 1 ]; [[ "$output" == *"kimi last worked 3 days ago"* ]]
  workers_receipt "2026-12-06 claude working" "2026-12-07 codex done" "2026-12-05 kimi working" "2026-12-07 kimi blocked"
  run story_S25; [ "$status" -eq 1 ]; [[ "$output" == *"kimi is blocked"* ]]
  workers_receipt "2026-12-06 claude working" "2026-12-07 kimi done"
  run story_S25; [ "$status" -eq 1 ]; [[ "$output" == *"codex has no row"* ]]
  workers_receipt "2026-12-06 claude working" "2026-12-07 codex done" "yesterday kimi working"
  run story_S25; [ "$status" -eq 1 ]; [[ "$output" == *"kimi has no valid date"* ]]
  workers_receipt "2026-12-06 claude working" "2026-12-07 codex done" "2026-12-09 kimi working"
  run story_S25; [ "$status" -eq 1 ]; [[ "$output" == *"kimi has no valid date"* ]]
  workers_receipt "2026-12-06 claude working" "2026-12-07 codex done" "2026-12-07 kimi"
  run story_S25; [ "$status" -eq 1 ]; [[ "$output" == *"kimi is in no state"* ]]
  good_workers
  work_plan_skill 'Claude and Codex share the plan. Skip a host when its quota is low.'
  run story_S25; [ "$status" -eq 1 ]; [[ "$output" == *"does not name: kimi"* ]]
  work_plan_skill 'Claude, Codex and Kimi each take one task.'
  run story_S25; [ "$status" -eq 1 ]; [[ "$output" == *"no quota rule"* ]]
  rm -r "$T/gh-files/skills"
  run story_S25; [ "$status" -eq 1 ]; [[ "$output" == *"no skills/careerbrew-work-plan/SKILL.md"* ]]
  # red wins over unreadable: gh down and no receipt is red
  work_plan_skill "$GOOD_SKILL"; rm "$T/workers.tsv"
  GH_FAIL=1 run story_S25; [ "$status" -eq 1 ]; [[ "$output" == *"no worker receipt"* ]]; [[ "$output" == *"also unreadable"* ]]
}

@test "S25 unavailable evidence: a wrong header, an unreadable receipt, no gh or a network failure is incomplete" {
  work_plan_skill "$GOOD_SKILL"; good_workers
  run story_S25; [ "$status" -eq 2 ]; [[ "$output" == *"gh is not installed"* ]]
  stub_gh_api
  GH_FAIL=1 run story_S25; [ "$status" -eq 2 ]; [[ "$output" == *"could not read the work-plan skill"* ]]
  printf 'host\tdate\ttask\tstate\n' >"$T/workers.tsv"
  run story_S25; [ "$status" -eq 2 ]; [[ "$output" == *"header"* ]]
  : >"$T/workers.tsv"
  run story_S25; [ "$status" -eq 2 ]
  good_workers; chmod 000 "$T/workers.tsv"
  run story_S25; [ "$status" -eq 2 ]
  chmod 644 "$T/workers.tsv"
}

@test "metrics: the S24 and S25 gauges keep unreadable apart from 0" {
  metrics_fixture
  local g='career_ops_pin_ok|S24|bool|up|1
worker_hosts_active|S25|hosts|up|3|2'
  REVAMP_GAUGES="$g" run_metrics --dry-run
  [ "$status" -eq 0 ]
  # gh fails in the fixture: the pin is unreadable; no receipt means no worker ran
  gauge career_ops_pin_ok | jq -e '.readable == false and (has("value") | not)'
  gauge worker_hosts_active | jq -e '.readable == true and .value == 0 and .pivot_met == true'
  stub_gh_api; career_ops_yaml "$FIX_SHA"; echo identical >"$T/gh-compare"
  workers_receipt "2026-12-06 claude working" "2026-12-07 codex done" "2026-12-01 kimi working"
  REVAMP_GAUGES="$g" run_metrics --dry-run
  gauge career_ops_pin_ok | jq -e '.readable == true and .value == 1 and .success_met == true'
  gauge worker_hosts_active | jq -e '.value == 2 and .success_met == false and .pivot_met == false'
  echo behind >"$T/gh-compare"; printf 'bad\n' >"$T/workers.tsv"
  REVAMP_GAUGES="$g" run_metrics --dry-run
  gauge career_ops_pin_ok | jq -e '.readable == true and .value == 0'
  gauge worker_hosts_active | jq -e '.readable == false and (has("value") | not)'
}

# ----------------------------------------------- S26-S28 (dashboards, gaps, score)

gap_script() { # open count: a stand-in for usage-gaps.sh
  export REVAMP_GAPS_SCRIPT="$T/usage-gaps-fixture.sh"
  printf "printf 'G01\\\\topen\\\\nG02\\\\tclosed\\\\nopen_gaps %s\\\\n'\n" "$1" >"$REVAMP_GAPS_SCRIPT"
  GAPS_SCRIPT="$REVAMP_GAPS_SCRIPT"
}

s26_good() {
  METRICS_SH="$T/gauges.sh"
  printf 'agentsview\nagentsview\nmac-dashboard\nagent-board\nagent-board\n' >"$METRICS_SH"
  stub dotfiles-mac-dashboard <<<'exit "${DASH_RC:-0}"'
  stub agent-board <<<'echo "{\"status\":\"${BOARD:-on}\"}"'
  export REVAMP_LAST_SYNC="$T/last-sync" REVAMP_NOW_EPOCH=$STORY_NOW
  echo "$STORY_NOW" >"$REVAMP_LAST_SYNC"
  jq -n '{dashboards: {open_gaps: 3, read_at: "2026-12-07T12:00:00Z"}}' >"$DAILY_REPORT"
}

@test "S26 positive: five gauge lines, both viewers, a fresh send, a fresh block and the board" {
  s26_good
  run story_S26; [ "$status" -eq 0 ]
  printf 'board-removed\n' >>"$REVAMP_DECISIONS"
  BOARD=off run story_S26; [ "$status" -eq 0 ]
}

@test "S26 false success: comments only, an old send, no or stale block, or the board off is red" {
  s26_good
  sed 's/^/# /' "$METRICS_SH" >"$T/c" && mv "$T/c" "$METRICS_SH"
  run story_S26; [ "$status" -eq 1 ]; [[ "$output" == *"0 dashboard gauge lines"* ]]
  s26_good; echo "$((STORY_NOW - 9 * 86400))" >"$REVAMP_LAST_SYNC"
  run story_S26; [ "$status" -eq 1 ]; [[ "$output" == *"over 7 days old"* ]]
  s26_good; echo '{}' >"$DAILY_REPORT"
  run story_S26; [ "$status" -eq 1 ]; [[ "$output" == *"no dashboards block"* ]]
  s26_good; jq -n '{dashboards: {open_gaps: 3, read_at: "2026-12-05T12:00:00Z"}}' >"$DAILY_REPORT"
  run story_S26; [ "$status" -eq 1 ]
  s26_good
  BOARD=off run story_S26; [ "$status" -eq 1 ]; [[ "$output" == *"board is off"* ]]
}

@test "S26 unavailable evidence: a viewer that does not answer is incomplete" {
  s26_good
  DASH_RC=1 run story_S26; [ "$status" -eq 2 ]; [[ "$output" == *"viewer does not answer"* ]]
}

@test "S27 only a printed 0 is green; one more open gap is red; a failed script is incomplete" {
  gap_script 0; run story_S27; [ "$status" -eq 0 ]
  gap_script 1; run story_S27; [ "$status" -eq 1 ]; [[ "$output" == *"1 open gaps: G01"* ]]
  echo 'exit 2' >"$REVAMP_GAPS_SCRIPT"; run story_S27; [ "$status" -eq 2 ]
  : >"$REVAMP_GAPS_SCRIPT"; run story_S27; [ "$status" -eq 2 ]
}

gap_fixture() { # one reading per gap the S26 gauges read, and the viewers and board they need
  export REVAMP_GAPS_TABLE="$T/gaps.tsv"
  unset BASH_ENV ENV # a host BASH_ENV would put real tools before the stubs
  { printf 'id\top\tlimit\tmin_volume\tgap\tcommand\n'
    printf '%s\t<=\t1\t%s\tt\techo %s\n' G01 200 '240 900' G06 15000 '12.5 20000' G15 20000 '0.8 30000' G24 14 '11 20'
  } >"$REVAMP_GAPS_TABLE"
  stub dotfiles-mac-dashboard <<<'exit "${DASH_RC:-0}"'
  stub agent-board <<<'echo "{\"status\":\"${BOARD:-on}\"}"'
  stub sqlite3 <<<'echo "${FRESH:-1}"'
}
s26_gauges() {
  local n rows=""
  for n in usage_gaps_open refused_calls_pct queue_wait_p95_s overload_samples_pct board_uses; do
    rows+="$(shipped_gauge "$n")"$'\n'
  done
  REVAMP_GAUGES="${rows%$'\n'}" run_metrics --dry-run
  [ "$status" -eq 0 ]
}

@test "S26 gauges send the gap readings as numbers, and metrics.sh has 5 lines that read a dashboard or the board" {
  metrics_fixture; gap_fixture
  s26_gauges
  gauge usage_gaps_open | jq -e '.value == 25'
  gauge refused_calls_pct | jq -e '.value == 0.8 and .success_met == true'
  gauge queue_wait_p95_s | jq -e '.value == 240 and .success_met == true'
  gauge overload_samples_pct | jq -e '.value == 12.5 and .pivot_met == false'
  gauge board_uses | jq -e '.value == 11'
  METRICS_SH="$REAL_DIR/metrics.sh"
  [ "$(dashboard_gauge_lines)" -ge 5 ]
}

@test "S26 gauges: a viewer or board that does not answer, or too little data, is readable=false, never 0" {
  local n
  metrics_fixture; gap_fixture
  DASH_RC=1 s26_gauges
  for n in usage_gaps_open queue_wait_p95_s overload_samples_pct; do
    gauge "$n" | jq -e '.readable == false and (has("value") | not)'
  done
  FRESH=0 s26_gauges
  gauge usage_gaps_open | jq -e '.readable == false and (has("value") | not)'
  BOARD=off s26_gauges
  for n in usage_gaps_open board_uses; do gauge "$n" | jq -e '.readable == false and (has("value") | not)'; done
  printf 'board-removed\n' >>"$REVAMP_DECISIONS"
  BOARD=off s26_gauges
  gauge usage_gaps_open | jq -e '.value == 25'
  sed 's/echo 240 900/echo 240 199/; s/echo 0.8 30000/exit 1/' "$REVAMP_GAPS_TABLE" >"$T/g" && mv "$T/g" "$REVAMP_GAPS_TABLE"
  s26_gauges
  for n in queue_wait_p95_s refused_calls_pct; do gauge "$n" | jq -e '.readable == false and (has("value") | not)'; done
}

skill_record() { # jq filter on a checked 60-case record
  SKILL_EVAL_DIR="$T/skill-eval"; mkdir -p "$SKILL_EVAL_DIR"
  jq -n '{ranAt: "2026-12-01T10:00:00.000Z", grader: {agreement_pct: 90, labels: 30, labels_by: "person"},
      summary: {skills: [1, 2, 3], repeats_per_case: 3, gain_points: 12, interval: [2, 22], pass3: {}},
      answers: [range(60) | {skill: "s", id: .}]}' | jq "${1:-.}" >"$SKILL_EVAL_DIR/a.json"
}

@test "S28 positive: a fresh checked record is green and gives the gain" {
  skill_record; run story_S28; [ "$status" -eq 0 ]
  run skill_gain_points; [ "$status" -eq 0 ]; [ "$output" = "12 12" ]
  skill_record '.summary.interval = [-1, 22]'; run skill_gain_points; [ "$output" = "12 9.99" ]
}

@test "S28 false success: no record, an old one, two skills or one try is red; an unchecked grader is incomplete" {
  SKILL_EVAL_DIR="$T/none"
  run story_S28; [ "$status" -eq 1 ]
  skill_record '.ranAt = "2026-10-01T10:00:00.000Z"'; run story_S28; [ "$status" -eq 1 ]
  skill_record '.summary.skills = [1, 2]'; run story_S28; [ "$status" -eq 1 ]
  skill_record '.summary.repeats_per_case = 1'; run story_S28; [ "$status" -eq 1 ]
  skill_record '.grader = "a-model-name"'; run story_S28; [ "$status" -eq 2 ]
  skill_record '.grader.labels_by = "agent"'; run story_S28; [ "$status" -eq 2 ]
  run skill_gain_points; [ "$status" -ne 0 ]
  skill_record '.answers |= .[:23]'; run skill_gain_points; [ "$status" -ne 0 ]
  echo 'not json' >"$SKILL_EVAL_DIR/b.json"; run story_S28; [ "$status" -eq 2 ]
}

# ------------------------------------------------------------------ metrics.sh (PostHog events)

metrics_fixture() { # results file with every story id from STORIES.md; consent yes; a key; a curl stub
  M="$T/metrics"; mkdir -p "$M/logs" "$T/home/.config/agentbrew"
  { printf 'story\tstatus\treason\n'
    sed -n 's/^| \(S[0-9][0-9]*\) |.*/\1/p' "$REAL_DIR/STORIES.md" | while read -r s; do printf '%s\tred\tsecret reason ~/apps/private/x\n' "$s"; done
  } >"$M/last-run.tsv"
  printf 'revision=abc1234+uncommitted\n' >"$M/last-run.tsv.receipt"
  printf '{"consent":"yes","installId":"0b1c2d3e-aaaa-bbbb-cccc-0123456789ab"}\n' >"$M/logs/telemetry.json"
  printf 'phc_%s\n' "abcdefghijklmnopqrstuvwxyz0123456789ABCD" >"$M/key.txt"
  export REVAMP_TELEMETRY_DIR="$M/logs" REVAMP_KEY_FILE="$M/key.txt" REVAMP_LAST_SYNC="$M/last-sync"
  export REVAMP_NOW_EPOCH=1796650000 REVAMP_POSTHOG_URL="https://example.invalid/batch/"
  gap_script 25
  # Each run reads its gh fixture again; the "GitHub read store" tests turn the 10-minute reuse back on.
  export REVAMP_GH_CACHE_TTL=0
  unset DO_NOT_TRACK AGENTBREW_TELEMETRY AGENTBREW_TELEMETRY_STATE AGENTBREW_TELEMETRY_SINK_FILE
  stub gh <<<'exit 1'
  stub npm <<<'exit 1'
  stub curl <<'SH'
cat >"$FIX/curl.body"; echo "${CURL_CODE:-200}"
SH
}
run_metrics() { run bash "$REAL_DIR/metrics.sh" --results "$M/last-run.tsv" --out "$M/events.jsonl" "$@"; }

@test "metrics: dry run writes one story event per story and one gauge event per gauge row" {
  metrics_fixture
  run_metrics --dry-run
  [ "$status" -eq 0 ]; [[ "$output" == *"dry run, nothing sent"* ]]
  local stories gauges rows
  stories="$(grep -c '"event":"revamp.story"' "$M/events.jsonl")"
  [ "$stories" -eq "$(grep -cE '^\| S[0-9]+ \|' "$REAL_DIR/STORIES.md")" ]
  jq -es '[.[] | select(.properties.story == "S29")] |
    length == 1 and .[0].event == "revamp.story" and .[0].properties.status == "red" and
    (.[0].properties | has("value") | not)' "$M/events.jsonl"
  gauges="$(grep -c '"event":"revamp.gauge"' "$M/events.jsonl")"
  rows="$(sed -n "/^GAUGES='/,/'\$/p" "$REAL_DIR/metrics.sh" | grep -c '|')"
  [ "$gauges" -eq "$rows" ]
  [ ! -e "$FIX/curl.body" ]
  jq -e -s 'all(.[]; .distinct_id == "0b1c2d3e-aaaa-bbbb-cccc-0123456789ab" and .properties.run_id == "r1796650000"
    and .properties.suite_rev == "abc1234-dirty" and .properties["$process_person_profile"] == false)' "$M/events.jsonl"
}

@test "metrics: every gauge row maps to a story id from STORIES.md, health or all" {
  local ids
  ids="$(sed -n 's/^| \(S[0-9][0-9]*\) |.*/\1/p' "$REAL_DIR/STORIES.md"; echo health; echo all)"
  sed -n "/^GAUGES='/,/'\$/p" "$REAL_DIR/metrics.sh" | sed "s/^GAUGES='//; s/'\$//" | cut -d'|' -f2 | while read -r s; do
    grep -qx "$s" <<<"$ids" || { echo "unknown story $s"; return 1; }
  done
  # S29 sends only its verdict. Token counts stay in the daily report.
  for s in $(sed -n 's/^| \(S[0-9][0-9]*\) |.*/\1/p' "$REAL_DIR/STORIES.md"); do
    if [ "$s" = S29 ]; then
      grep -q '|S29|' "$REAL_DIR/metrics.sh" && { echo "unexpected S29 gauge"; return 1; }
      continue
    fi
    grep -q "|$s|" "$REAL_DIR/metrics.sh" || { echo "no gauge for $s"; return 1; }
  done
}

@test "metrics: unreadable evidence is sent as readable=false with no value, never as 0" {
  metrics_fixture
  run_metrics --dry-run
  [ "$status" -eq 0 ]
  # gh fails in the fixture, so every GitHub gauge is unreadable
  jq -e -s '[.[] | select(.properties.name == "prs_merged_14d")][0].properties | .readable == false and (has("value") | not)' "$M/events.jsonl"
  jq -e -s '[.[] | select(.properties.name == "open_task_issues")][0].properties | .readable == false and (has("value") | not)' "$M/events.jsonl"
  # a fixture repo has no TASKS.md: readable and 0
  jq -e -s '[.[] | select(.properties.name == "tasks_md_files_in_tooling")][0].properties | .readable == true and .value == 0' "$M/events.jsonl"
}

@test "metrics: net upkeep baseline uses only the 8 weeks before the first rule change" {
  metrics_fixture
  # baseline 10 a week (40 per 4 weeks); current 4 weeks: 5 each (gross - bot) -> 50%
  upkeep_fixture 10 5 0 0 5 0 0 5 0 0 5 0 0
  REVAMP_GAUGES='net_upkeep_pct_of_baseline|S04|pct|down|25' run_metrics --dry-run
  [ "$status" -eq 0 ]
  jq -e -s '[.[] | select(.properties.name == "net_upkeep_pct_of_baseline")][0].properties | .readable == true and .value == 50' "$M/events.jsonl"
  # a first_rule_change after every week leaves no current weeks: unreadable, never a number
  move_cutoff 2026-12-28
  REVAMP_GAUGES='net_upkeep_pct_of_baseline|S04|pct|down|25' run_metrics --dry-run
  jq -e -s '[.[] | select(.properties.name == "net_upkeep_pct_of_baseline")][0].properties | .readable == false' "$M/events.jsonl"
}

gauge() { # name -> its properties from the last dry run
  jq -c -s --arg g "$1" '[.[] | select(.event == "revamp.gauge" and .properties.name == $g)][0].properties' "$M/events.jsonl"
}

@test "invalid sources cannot produce healthy counts" {
  metrics_fixture
  # a missing parity record, a non-repository app directory, a wrong manifest or matrix header
  mkdir -p "$T/apps/comic-studio"
  printf 'id\twrong\n' >"$T/manifest.tsv"
  printf 'env\tresult\n' >"$T/agents.tsv"
  printf 'id\tanswer\tsource\tdue\ttrigger\nD8\tx\tpending owner\ton trigger\ta pivot fired\nD9\ty\tpending owner\t-\t-\n' >"$REVAMP_DECISIONS"
  stub gh <<<'printf "[{\"number\":7,\"body\":\"Hypothesisx Measurementx Successx Pivotx Anchorx\"}]\n"'
  REVAMP_APPS="$T/apps" REVAMP_TASKS_APPS=comic-studio \
    REVAMP_MANIFEST="$T/manifest.tsv" REVAMP_AGENT_MATRIX="$T/agents.tsv" REVAMP_GAUGES='job_search_parity_pass|S16|features|up|0
apps_with_npm_tasks_md|S07|apps|down|0
core_rows_old_path_left|S18|rows|down|0
agent_envs_passing|S22|agents|up|6
owner_decisions_overdue|health|decisions|down|0
task_issues_missing_fields|S06|issues|down|0' run_metrics --dry-run
  for g in job_search_parity_pass apps_with_npm_tasks_md core_rows_old_path_left agent_envs_passing owner_decisions_overdue; do
    gauge "$g" | jq -e '.readable == false and (has("value") | not)' || { echo "$g: $(gauge "$g")"; false; }
  done
  # the malformed issue counts as one issue missing its fields
  gauge task_issues_missing_fields | jq -e '.readable == true and .value == 1' || { echo "fields: $(gauge task_issues_missing_fields)"; false; }
}

@test "health pivot boundaries: decisions waiting on the owner count pending rows, overdue only past due" {
  metrics_fixture
  printf 'id\tanswer\tsource\tdue\ttrigger\nQ1\ta\towner 2026-12-07\t-\t-\nD2\tx\tpending owner yes\t2026-01-01\t-\nD3\ty\tpending owner step\t2027-06-01\t-\nD5\tz\ton trigger\ton trigger\ta pivot fires\n' >"$REVAMP_DECISIONS"
  REVAMP_GAUGES='owner_decisions_open|health|decisions|down|0
owner_decisions_overdue|health|decisions|down|0' run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge owner_decisions_open | jq -e '.value == 2'
  gauge owner_decisions_overdue | jq -e '.value == 1'
  # the old 3-column register is unreadable, never 0
  printf 'id\tanswer\tsource\nD2\tx\tpending owner yes\n' >"$REVAMP_DECISIONS"
  REVAMP_GAUGES='owner_decisions_overdue|health|decisions|down|0' run_metrics --dry-run
  gauge owner_decisions_overdue | jq -e '.readable == false'
}

@test "metrics: the S18 gauge and story agree on a done, declined, closed and broken row (#2543)" {
  metrics_fixture; mac_good
  local d="$T/apps/tooling/dotfiles" p=bin/dotfiles-mas-upgrade url=https://github.com/topgrade-rs/topgrade/pull/2
  { head -1 "$REAL_DIR/replacements.tsv"; grep $'^X14\t' "$REAL_DIR/replacements.tsv"; } >"$REVAMP_MANIFEST"
  agree() { # gauge value, story status
    REVAMP_GAUGES='core_rows_old_path_left|S18|rows|down|0' run_metrics --dry-run
    gauge core_rows_old_path_left | jq -e --argjson v "$1" '.readable == true and .value == $v' \
      || { echo "gauge: $(gauge core_rows_old_path_left)"; return 1; }
    run story_S18
    [ "$status" -eq "$2" ] || { echo "story: $status $output"; return 1; }
  }
  # done: the PR is merged and the old script is gone
  set_upstream X14=$url
  agree 0 0
  # declined, with the old script kept and working
  commit_files "$d" "$p"; mas_script working; set_upstream X14=declined
  agree 0 0
  # closed without merging, with a working fallback
  set_upstream X14=$url; echo "$url CLOSED feat(mas): exclude apps by id" >"$T/pr-states"
  agree 0 0
  # a broken fallback: the row is still on the old path
  mas_script comment
  agree 1 1
}

@test "metrics: the S17 gauge matches the X07 regex locally, not through GitHub search (#1855)" {
  metrics_fixture
  # GitHub search has no regex: a regex query finds nothing. The merged rulesync PR
  # matches the real X07 regex only as a regex, not as literal search words.
  stub gh <<'SH'
printf '%s\n' "$*" >>"$FIX/gh.args"
case " $* " in *" --search "*) echo 0; exit 0 ;; esac
case " $* " in
  *" dyoshikawa/rulesync "*) echo '[{"number":9,"title":"feat: Fail on an unsupported target","body":"Adds a flag."}]' ;;
  *) echo '[]' ;;
esac
SH
  local row='upstream_contributions_merged|S17|prs|up|2|2'
  REVAMP_GAUGES="$row" run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge upstream_contributions_merged | jq -e '.readable == true and .value == 1' \
    || { echo "gauge: $(gauge upstream_contributions_merged)"; false; }
  run grep -q -- '--search' "$FIX/gh.args"
  [ "$status" -eq 1 ]
  # A page as long as the limit may be cut off: unreadable, never a count.
  REVAMP_GH_LIMIT=1 REVAMP_GAUGES="$row" run_metrics --dry-run
  gauge upstream_contributions_merged | jq -e '.readable == false and (has("value") | not)'
}

shipped_gauge() { # name -> its row in the GAUGES list metrics.sh ships
  sed -n "/^GAUGES='/,/'\$/p" "$REAL_DIR/metrics.sh" | sed "s/^GAUGES='//; s/'\$//" | grep "^$1|"
}

@test "metrics: the shipped S20 and overdue-decision rows send pivot_met past their written pivot (#1891)" {
  metrics_fixture
  local late overdue
  late="$(shipped_gauge daily_report_late_7d)"; overdue="$(shipped_gauge owner_decisions_overdue)"
  # METRICS.md: overdue pivot "> 0"; 1 pending row past its due date fires it, 0 does not
  printf 'id\tanswer\tsource\tdue\ttrigger\nD2\tx\tpending owner yes\t2026-01-01\t-\n' >"$REVAMP_DECISIONS"
  REVAMP_GAUGES="$overdue" run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge owner_decisions_overdue | jq -e '.value == 1 and .success_met == false and .pivot_met == true'
  printf 'id\tanswer\tsource\tdue\ttrigger\nD3\ty\tpending owner step\t2027-06-01\t-\n' >"$REVAMP_DECISIONS"
  REVAMP_GAUGES="$overdue" run_metrics --dry-run
  gauge owner_decisions_overdue | jq -e '.value == 0 and .success_met == true and .pivot_met == false'
  # METRICS.md: S20 pivot "> 1"; every slot from 12-01 6 pm published except 12-05 9 am
  export REVAMP_DAILY_REPORT_START=2026-12-01
  local d h hist=(2026-12-01T18:00:00Z)
  for d in 02 03 04 05 06 07 08 09; do for h in 09 18; do
    [ "2026-12-${d}T$h" = 2026-12-05T09 ] || hist+=("2026-12-${d}T$h:00:00Z")
  done; done
  daily_report 2026-12-09T18:00:00Z "${hist[@]:0:${#hist[@]}-1}"
  # 1 missed slot is short of the pivot
  export REVAMP_NOW_EPOCH=$(jq -nr '"2026-12-10T17:59:00Z" | fromdateiso8601')
  REVAMP_GAUGES="$late" run_metrics --dry-run
  gauge daily_report_late_7d | jq -e '.value == 1 and .success_met == false and .pivot_met == false'
  # the unpublished 12-10 morning closes at 6 pm: 2 missed slots fire the pivot
  export REVAMP_NOW_EPOCH=$(jq -nr '"2026-12-10T18:00:00Z" | fromdateiso8601')
  REVAMP_GAUGES="$late" run_metrics --dry-run
  gauge daily_report_late_7d | jq -e '.value == 2 and .pivot_met == true'
}

stub_gh_files() { # gh pr list / run list read $T/gh-prs.json and $T/gh-runs.json
  prepare_gh_merge_timestamps
  stub_gh_prs <<'SH'
case "$1 $2" in
  "pr list") cat "$FIX/gh-prs.json" ;;
  "api graphql") exec node "$FIX/gh-merge-timestamps.cjs" "$@" ;;
  "run list") cat "$FIX/gh-runs.json" ;;
  "repo view") echo main ;;
  *) exit 1 ;;
esac
SH
}

@test "health pivot boundaries: 1 of 19 CI runs reads 5.2, timed_out counts, skipped and cancelled do not" {
  metrics_fixture; stub_gh_files
  jq -n '[{conclusion: "success"}] + [range(17) | {conclusion: "failure"}] + [{conclusion: "timed_out"}, {conclusion: "skipped"}, {conclusion: "cancelled"}] | map(. + {status: "completed"})' >"$T/gh-runs.json"
  REVAMP_GAUGES='main_ci_success_pct|health|pct|up|95' run_metrics --dry-run
  gauge main_ci_success_pct | jq -e '.readable == true and .value == 5.2'
}

@test "main CI pass rate: each repo is read on its own default branch, and one with no counted run is unreadable" {
  metrics_fixture
  stub gh <<'SH'
case "$1 $2" in
  "repo view") case "$3" in fixture/one) echo main ;; *) echo feat/trunk ;; esac ;;
  "run list") case "$4 $6" in
      "fixture/one main") echo '[{"conclusion":"success","status":"completed"}]' ;;
      "fixture/two feat/trunk") echo '[{"conclusion":"failure","status":"completed"}]' ;;
      "fixture/quiet feat/trunk") echo '[{"conclusion":"skipped","status":"completed"}]' ;;
      *) echo '[]' ;;
    esac ;;
  *) exit 1 ;;
esac
SH
  local row
  row="$(shipped_gauge main_ci_success_pct)"
  REVAMP_GH_REPOS="fixture/one fixture/two" REVAMP_GAUGES="$row" run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge main_ci_success_pct | jq -e '.readable == true and .value == 50'
  REVAMP_GH_REPOS="fixture/one fixture/quiet" REVAMP_GAUGES="$row" run_metrics --dry-run
  gauge main_ci_success_pct | jq -e '.readable == false and (has("value") | not)'
}

# gh for the CI runner-minute gauge: merged PRs; inclusive UTC ranges of fixture runs;
# the API budget (GH_LEFT); each run's job pages from
# $T/jobs-<id>.json (a $T/jobs-<id>.5xx file answers
# HTTP 502, GH_JOBS_FAIL a rate limit). Logs each attempt page.
stub_gh_runner() {
  stub_gh_prs <<'SH'
case "$1 $2" in
  "api --method") case "$4" in
    search/issues) fixture_pr_count ;;
    repos/*/actions/runs)
      repo="${4#repos/}"; repo="${repo%/actions/runs}"
      range="${6#created=}"; size="${8#per_page=}"; page="${10#page=}"
      if [ -n "${GH_BLOCK_LIST:-}" ] && [ ! -e "$FIX/run-pages" ]; then
        echo started >"$FIX/list-entered"
        case "$GH_BLOCK_LIST" in
          1) read -r _ <"$FIX/list-release" ;;
          stop)
            for tick in {1..200}; do
              [ ! -e "$FIX/list-release" ] || break
              sleep .05
            done
            [ -e "$FIX/list-release" ] || exit 1
            ;;
        esac
      fi
      printf '%s %s %s\n' "$repo" "$range" "$page" >>"$FIX/run-pages"
      jq -c --arg repo "$repo" --arg range "$range" --argjson size "$size" --argjson page "$page" \
        --arg fault "${GH_RUN_FAULT:-}" '
        ($range | split("..")) as [$start, $end]
        | [ .[] | select((.repo // "fixture/one") == $repo)
            | (.created_at // ((.day // "2026-12-07") + "T12:00:00Z")) as $time
            | select($time >= $start and $time <= $end)
            | {id: .databaseId, status, conclusion, event, name, path, head_sha, check_suite_id,
               run_attempt: .attempt, created_at: $time} ]
        | if $fault == "gap" and $repo == "fixture/one" and length == 900 then .[1:] elif $fault == "missing-parent-id" and $repo == "fixture/one" and length < 2500 then map(select(.id != 1))
          else . end as $all
        | {total_count: ($all | length), workflow_runs: ($all[:1000][($page - 1) * $size : $page * $size])}
        | if .total_count > 100 and .total_count < 1000 and $page == 2 then
            if $fault == "short" then .workflow_runs |= .[1:]
            elif $fault == "duplicate" then .workflow_runs[0].id = $all[0].id
            elif $fault == "count" then .total_count += 1
            else . end
          else . end
        | if .total_count > 2500 then
            if $fault == "cap-2500" or $fault == "missing-parent-id" then .total_count = 2500
            elif $fault == "wrong-2499" then .total_count = 2499
            else . end
          else . end' "$FIX/gh-runs.json" | jq -c "${12}"
      ;;
    *) exit 1 ;;
  esac ;;
  "api rate_limit") echo "${GH_LEFT:-5000}" ;;
  *)
    id="${2#*/runs/}"; id="${id%%/*}"
    evidence=
    case "$2" in
      */attempts/*|*/timing) ;;
      repos/fixture/one/actions/runs/*/jobs\?filter=all\&per_page=100\&page=1) evidence="all-jobs-$id" ;;
      repos/fixture/one/check-suites/*/check-runs\?filter=all\&per_page=100\&page=1)
        suite="${2#*/check-suites/}"; evidence="checks-${suite%%/*}" ;;
      repos/fixture/one/check-suites/*) evidence="suite-${2##*/}" ;;
      repos/fixture/one/actions/runs/*) evidence="run-$id" ;;
    esac
    if [ -n "$evidence" ]; then
      echo "$evidence" >>"$FIX/job-reads"
      if [ "$evidence" = "${GH_BLOCK_EVIDENCE:-}" ]; then
        echo started >"$FIX/list-entered"
        read -r _ <"$FIX/list-release"
      fi
      [ ! -e "$FIX/$evidence.5xx" ] || { echo 'gh: Server Error (HTTP 502)' >&2; exit 1; }
      cat "$FIX/$evidence.json"
      exit
    fi
    case "$2" in
      */attempts/*/jobs\?per_page=100\&page=*)
        [ -z "${GH_JOBS_FAIL:-}" ] || { echo "gh: API rate limit exceeded (HTTP 403)" >&2; exit 1; }
        page="${2##*=}"; attempt="${2#*/attempts/}"; attempt="${attempt%%/*}"
        echo "$id/$attempt/$page" >>"$FIX/job-reads"
        [ ! -e "$FIX/jobs-$id.5xx" ] && [ ! -e "$FIX/jobs-$id-$page.5xx" ] || { echo "gh: Server Error (HTTP 502)" >&2; exit 1; }
        if [ -e "$FIX/attempt-$id-$attempt-$page.json" ]; then
          jq -c "$4" "$FIX/attempt-$id-$attempt-$page.json"
          exit
        fi
        jq -c --argjson page "$page" --argjson id "$id" --argjson attempt "$attempt" '
          ( .jobs | to_entries | map(select((.value.attempt // 1) == $attempt)
            | {id: (.key + 1), run_id: $id, status: "completed", conclusion: "success"} + .value)) as $jobs
          | {total_count: ($jobs | length), jobs: $jobs[($page - 1) * 100 : $page * 100]}
        ' "$FIX/jobs-$id.json" | jq -c "$4" ;;
      */timing)
        echo "timing-$id" >>"$FIX/job-reads"
        cat "$FIX/timing-$id" 2>/dev/null || exit 1 ;;
      *) exit 1 ;;
    esac ;;
esac
SH
}
runner_fixture() { # 3 merged PRs; run 11: two parallel jobs (10 + 5 min) and a retried attempt (3 min); run 12: a skipped job only
  metrics_fixture; stub_gh_runner
  export REVAMP_GH_REPOS="fixture/one"
  set_prs 3
  jq -n '[{databaseId: 11, attempt: 2, status: "completed"}, {databaseId: 12, attempt: 1, status: "completed"}, {databaseId: 13, status: "in_progress"}]' >"$T/gh-runs.json"
  jq -n '{total_count: 3, jobs: [
    {started_at: "2026-12-01T00:00:00Z", completed_at: "2026-12-01T00:10:00Z"},
    {started_at: "2026-12-01T00:00:00Z", completed_at: "2026-12-01T00:05:00Z"},
    {attempt: 2, run_attempt: 2, started_at: "2026-12-01T01:00:00Z", completed_at: "2026-12-01T01:03:00Z"}]}' >"$T/jobs-11.json"
  jq -n '{total_count: 1, jobs: [{conclusion: "skipped", started_at: null, completed_at: null}]}' >"$T/jobs-12.json"
  export REVAMP_GAUGES='ci_runner_min_per_merge_7d|health|minutes|down|5|6'
}

runner_empty_run() { # Add an empty run before the positive control.
  local id="$1" conclusion="${2:-cancelled}" suite=$(($1 + 100))
  local head=0123456789abcdef0123456789abcdef01234567 path="${4:-.github/workflows/fixture.yml}"
  echo '{"total_count":0,"jobs":[]}' >"$T/jobs-$id.json"
  cp "$T/jobs-$id.json" "$T/all-jobs-$id.json"
  jq -n --argjson id "$id" --argjson suite "$suite" --arg head "$head" \
    --arg conclusion "$conclusion" --arg path "$path" --arg name "${3:-$path}" '
    {id:$id, run_attempt:1, status:"completed", conclusion:$conclusion, check_suite_id:$suite,
     head_sha:$head, event:"push", name:$name, path:$path}
  ' >"$T/run-$id.json"
  jq --slurpfile run "$T/run-$id.json" '
    [$run[0] | .databaseId = .id | .attempt = .run_attempt] + .
  ' "$T/gh-runs.json" >"$T/next"
  mv "$T/next" "$T/gh-runs.json"
  jq -n --argjson id "$suite" --arg head "$head" --arg conclusion "$conclusion" '
    {id:$id, head_sha:$head, app:{slug:"github-actions"}, status:"completed", conclusion:$conclusion, latest_check_runs_count:0}
  ' >"$T/suite-$suite.json"
  echo '{"total_count":0,"check_runs":[]}' >"$T/checks-$suite.json"
}

runner_cancelled() { runner_empty_run "$1"; }

@test "CI runner minutes: an explicit startup failure for a named workflow proves zero" {
  runner_fixture
  printf '[]\n' >"$T/gh-runs.json"
  runner_empty_run 10 startup_failure 'Fixture CI'
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"

  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 5
  printf '%s\n' "$output"
  printf 'Exit: %s\nEvidence reads: %s\n' "$status" "$(wc -l <"$T/job-reads" | tr -d ' ')"
  [ "$status" -eq 0 ]
  [[ "$output" == *"prepared 1 run(s), 0 still missing"* ]]
  [ "$(cat "$T/job-reads")" = $'10/1/1\nrun-10\nsuite-110\nchecks-110\nall-jobs-10' ]
  [ "$(cut -f2,3,4 "$REVAMP_RUNNER_STORE")" = $'10\t1\t0' ]
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
}

@test "CI runner minutes: conflicting or incomplete explicit startup failure evidence refuses zero" {
  runner_fixture
  runner_empty_run 10 startup_failure 'Fixture CI'
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  printf 'fixture/one\t11\t2\t1080\tjobs-v2\nfixture/one\t12\t1\t0\tjobs-v2\n' >"$T/verified"
  cp "$T/verified" "$REVAMP_RUNNER_STORE"
  cp "$T/jobs-10.json" "$T/attempt-10-1-1.json"

  local fixture change last_read
  while IFS='|' read -r fixture change last_read; do
    cp "$T/$fixture.json" "$T/original"
    jq "$change" "$T/original" >"$T/$fixture.json"
    : >"$T/job-reads"
    run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 5
    [ "$status" -eq 1 ]
    [[ "$output" == *"prepared 0 run(s), 1 still missing"*"a job read failed"* ]]
    [ "$(tail -1 "$T/job-reads")" = "$last_read" ]
    cmp "$T/verified" "$REVAMP_RUNNER_STORE"
    [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
    mv "$T/original" "$T/$fixture.json"
  done <<'CASES'
attempt-10-1-1|.jobs = null|10/1/1
run-10|.id = 11|run-10
run-10|.run_attempt = 2|run-10
run-10|.status = "in_progress"|run-10
run-10|.conclusion = "failure"|run-10
run-10|.event = "pull_request"|run-10
run-10|.name = "Other CI"|run-10
run-10|.path = ".github/workflows/other.yml"|run-10
run-10|.head_sha = ("a" * 40)|run-10
run-10|.check_suite_id = 111|run-10
suite-110|.app.slug = "other-app"|suite-110
suite-110|.head_sha = ("a" * 40)|suite-110
suite-110|.conclusion = "failure"|suite-110
suite-110|.latest_check_runs_count = 1|suite-110
checks-110|del(.check_runs)|checks-110
checks-110|.check_runs = [{id:1}]|checks-110
all-jobs-10|.total_count = "0"|all-jobs-10
all-jobs-10|.jobs = [{id:1}]|all-jobs-10
CASES

  touch "$T/all-jobs-10.5xx"
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 5
  [ "$status" -eq 1 ]; [[ "$output" == *"a job read failed"* ]]
  cmp "$T/verified" "$REVAMP_RUNNER_STORE"
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
  rm "$T/all-jobs-10.5xx"
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 5
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 1 run(s), 0 still missing"* ]]
  [ "$(cut -f2,4 "$REVAMP_RUNNER_STORE")" = $'11\t1080\n12\t0\n10\t0' ]
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
  [ ! -e "$T/curl.body" ]
}

@test "CI runner minutes: explicit startup failure proof is bound to the fresh listing" {
  runner_fixture
  runner_empty_run 10 startup_failure 'Fixture CI'
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  printf 'fixture/one\t10\t1\t0\tfailed-v2:0123456789abcdef0123456789abcdef01234567:110:.github/workflows/fixture.yml\n' >"$REVAMP_RUNNER_STORE"
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 8
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 3 run(s), 0 still missing"* ]]
  grep -Eq $'^fixture/one\t10\t1\t0\tstartup-failure-v1:' "$REVAMP_RUNNER_STORE"
  cp "$REVAMP_RUNNER_STORE" "$T/verified"
  cp "$T/gh-runs.json" "$T/fresh"
  cp "$T/job-reads" "$T/cold-reads"

  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 5
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 0 run(s), 0 still missing"* ]]
  cmp "$T/cold-reads" "$T/job-reads"
  cmp "$T/verified" "$REVAMP_RUNNER_STORE"

  local change reads
  while IFS='|' read -r change reads; do
    jq ".[0] |= ($change)" "$T/fresh" >"$T/gh-runs.json"
    cp "$T/verified" "$REVAMP_RUNNER_STORE"
    : >"$T/job-reads"
    run_metrics --dry-run
    gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
    [ "$(wc -l <"$T/job-reads" | tr -d ' ')" -eq "$reads" ]
    [ "$(cut -f2,4 "$REVAMP_RUNNER_STORE")" = $'11\t1080\n12\t0' ]
    [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
  done <<'CASES'
.attempt = 2|1
.conclusion = "failure"|1
. + {conclusion: "failure", name: .path}|2
.event = "pull_request"|1
del(.name)|1
.name = "   "|1
.name = "Other CI"|2
.path = ".github/workflows/other.yml"|2
.head_sha = ("a" * 40)|2
.check_suite_id = 111|2
CASES
}

@test "CI runner minutes: explicit startup failure spends five reads only within both limits" {
  runner_fixture
  printf '[]\n' >"$T/gh-runs.json"
  runner_empty_run 9 startup_failure 'Fixture: Lint\Tests' .github/workflows/lint.yml
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"

  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 4
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 0 run(s), 1 still missing"* ]]
  [ "$(cat "$T/job-reads")" = 9/1/1 ]
  [ ! -e "$REVAMP_RUNNER_STORE" ]; [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
  : >"$T/job-reads"

  GH_LEFT=1012 run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 5
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 0 run(s), 1 still missing"* ]]
  [ "$(cat "$T/job-reads")" = 9/1/1 ]
  [ ! -e "$REVAMP_RUNNER_STORE" ]; [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
  : >"$T/job-reads"

  GH_LEFT=1013 run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 5
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 1 run(s), 0 still missing"* ]]
  [ "$(cat "$T/job-reads")" = $'9/1/1\nrun-9\nsuite-109\nchecks-109\nall-jobs-9' ]
  [ "$(cut -f2,3,4 "$REVAMP_RUNNER_STORE")" = $'9\t1\t0' ]
  : >"$T/job-reads"
  GH_LEFT=1008 run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 1
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 0 run(s), 0 still missing"* ]]
  [ ! -s "$T/job-reads" ]; [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
}

@test "CI runner minutes: two proven startup failures preserve the exact next job total" {
  runner_fixture
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  jq '[.[1], (.[0] | .attempt = 1 | .conclusion = "failure")] +
    [range(1000;2673) | {databaseId:., attempt:1, status:"completed",
      day:(if . < 1850 then "2026-12-05" else "2026-12-06" end)}]
  ' "$T/gh-runs.json" >"$T/next"
  mv "$T/next" "$T/gh-runs.json"
  jq -r '.[] | select(.databaseId >= 1000) | ["fixture/one", .databaseId, 1, 1, "jobs-v2"] | @tsv' \
    "$T/gh-runs.json" >"$REVAMP_RUNNER_STORE"
  cp "$REVAMP_RUNNER_STORE" "$T/verified"
  runner_empty_run 10 failure
  runner_empty_run 9 failure
  jq -n '{total_count:4, jobs:[17,23,31,46] | map({
    started_at: "2026-12-07T12:00:00Z", completed_at: ("2026-12-07T12:00:" + tostring + "Z"),
    conclusion:"failure"})}' >"$T/jobs-11.json"

  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 12
  [ "$status" -eq 0 ]
  [[ "$output" == *"prepared 4 run(s), 0 still missing"* ]]
  [ "$(tail -4 "$REVAMP_RUNNER_STORE" | cut -f2,4)" = $'9\t0\n10\t0\n12\t0\n11\t117' ]
  head -n 1673 "$REVAMP_RUNNER_STORE" >"$T/kept"
  cmp "$T/verified" "$T/kept"
  [ "$(cat "$T/job-reads")" = $'9/1/1\nrun-9\nsuite-109\nchecks-109\nall-jobs-9\n10/1/1\nrun-10\nsuite-110\nchecks-110\nall-jobs-10\n12/1/1\n11/1/1' ]
  cp "$T/job-reads" "$T/cold-reads"
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 12
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 0 run(s), 0 still missing"* ]]
  cmp "$T/cold-reads" "$T/job-reads"
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
}

@test "CI runner minutes: damaged startup failure evidence preserves verified rows" {
  runner_fixture
  runner_empty_run 10 failure
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  printf 'fixture/one\t11\t2\t1080\tjobs-v2\nfixture/one\t12\t1\t0\tjobs-v2\n' >"$T/verified"
  cp "$T/verified" "$REVAMP_RUNNER_STORE"
  cp "$T/jobs-10.json" "$T/attempt-10-1-1.json"
  local fixture change check
  while IFS='|' read -r fixture change check; do
    cp "$T/$fixture.json" "$T/undamaged"
    jq "$change" "$T/undamaged" >"$T/$fixture.json"
    : >"$T/job-reads"
    run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 5
    [ "$status" -eq 1 ]
    [[ "$output" == *"prepared 0 run(s), 1 still missing"*"a job read failed"* ]]
    [ "$(tail -1 "$T/job-reads")" = "$check" ]
    cmp "$T/verified" "$REVAMP_RUNNER_STORE"
    [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
    mv "$T/undamaged" "$T/$fixture.json"
  done <<'CASES'
attempt-10-1-1|del(.jobs)|10/1/1
attempt-10-1-1|.total_count = 1|10/1/1
run-10|.id = 11|run-10
run-10|.run_attempt = 2|run-10
run-10|.status = "in_progress"|run-10
run-10|.conclusion = "cancelled"|run-10
run-10|.event = "pull_request"|run-10
run-10|.name = "Ordinary workflow name"|run-10
run-10|(.path, .name) = ".github/workflows/other.yml"|run-10
run-10|.head_sha = ("a" * 40)|run-10
run-10|.check_suite_id = 111|run-10
suite-110|.id = 111|suite-110
suite-110|.app.slug = "other-app"|suite-110
suite-110|.head_sha = ("a" * 40)|suite-110
suite-110|.status = "in_progress"|suite-110
suite-110|.conclusion = "success"|suite-110
suite-110|.latest_check_runs_count = 1|suite-110
checks-110|del(.total_count)|checks-110
checks-110|.check_runs = [{id:1}]|checks-110
all-jobs-10|.jobs = null|all-jobs-10
all-jobs-10|.total_count = 1|all-jobs-10
CASES
  touch "$T/all-jobs-10.5xx"
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 5
  [ "$status" -eq 1 ]; [[ "$output" == *"a job read failed"* ]]
  [ "$(tail -1 "$T/job-reads")" = all-jobs-10 ]
  cmp "$T/verified" "$REVAMP_RUNNER_STORE"
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
}

@test "CI runner minutes: a cached startup failure still needs a qualifying fresh listing" {
  runner_fixture
  runner_empty_run 10 failure
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 8
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 3 run(s), 0 still missing"* ]]
  cp "$REVAMP_RUNNER_STORE" "$T/verified"
  cp "$T/gh-runs.json" "$T/fresh"
  local change
  while IFS= read -r change; do
    jq ".[0] |= ($change)" "$T/fresh" >"$T/gh-runs.json"
    cp "$T/verified" "$REVAMP_RUNNER_STORE"
    : >"$T/job-reads"
    run_metrics --dry-run
    gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
    [ "$(cat "$T/job-reads")" = 10/1/1 ]
    [ "$(cut -f2 "$REVAMP_RUNNER_STORE")" = $'11\n12' ]
    [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
  done <<'CASES'
.attempt = 2
.conclusion = "skipped"
.event = "pull_request"
.name = "Ordinary workflow name"
.path = "fixture.yml" | .name = .path
del(.head_sha)
.head_sha = ("a" * 39 + "\n")
del(.check_suite_id)
CASES
  [ ! -e "$T/curl.body" ]
}

runner_changed_failure_listing() {
  local change="$1"
  runner_fixture
  runner_empty_run 10 failure
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 8
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 3 run(s), 0 still missing"* ]]
  cp "$REVAMP_RUNNER_STORE" "$T/verified"
  jq -e ".[0] |= ($change)" "$T/gh-runs.json" >"$T/next"
  mv "$T/next" "$T/gh-runs.json"
  : >"$T/job-reads"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d >"$T/gauge"
  jq -c '{readable, value}' "$T/gauge"
  printf 'Evidence reads: %s\n' "$(wc -l <"$T/job-reads" | tr -d ' ')"
  jq -e '(.readable | not) and (has("value") | not)' "$T/gauge"
  [ "$(cat "$T/job-reads")" = $'10/1/1\nrun-10' ]
  grep -v $'\t10\t' "$T/verified" >"$T/kept"
  cmp "$T/kept" "$REVAMP_RUNNER_STORE"
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
  [ ! -e "$T/curl.body" ]
}

@test "CI runner minutes: a changed listed commit invalidates cached startup failure proof" {
  runner_changed_failure_listing '.head_sha = ("b" * 40)'
}

@test "CI runner minutes: a changed listed suite invalidates cached startup failure proof" {
  runner_changed_failure_listing '.check_suite_id = 111'
}

@test "CI runner minutes: a changed listed workflow name and path invalidate cached startup failure proof" {
  runner_changed_failure_listing '.path = ".github/workflows/different.yml" | .name = .path'
}

@test "CI runner minutes: an unbound startup failure row requires a fresh five-read proof" {
  runner_fixture
  runner_empty_run 10 failure
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  printf 'fixture/one\t10\t1\t0\tfailed-v1\nfixture/one\t11\t2\t1080\tjobs-v2\nfixture/one\t12\t1\t0\tjobs-v2\n' >"$REVAMP_RUNNER_STORE"
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 5
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 1 run(s), 0 still missing"* ]]
  [ "$(cat "$T/job-reads")" = $'10/1/1\nrun-10\nsuite-110\nchecks-110\nall-jobs-10' ]
  grep -Fxq $'fixture/one\t10\t1\t0\tfailed-v2:0123456789abcdef0123456789abcdef01234567:110:.github/workflows/fixture.yml' "$REVAMP_RUNNER_STORE"
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
}

@test "CI runner minutes: startup failures obey both evidence request limits" {
  runner_fixture
  runner_empty_run 10 failure
  runner_empty_run 9 failure
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  GH_LEFT=1012 run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 5
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 0 run(s), 4 still missing"* ]]
  [ "$(cat "$T/job-reads")" = 9/1/1 ]
  [ ! -e "$REVAMP_RUNNER_STORE" ]
  : >"$T/job-reads"
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 9
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 1 run(s), 3 still missing"* ]]
  [ "$(cat "$T/job-reads")" = $'9/1/1\nrun-9\nsuite-109\nchecks-109\nall-jobs-9\n10/1/1' ]
  [ "$(cat "$REVAMP_RUNNER_STORE")" = $'fixture/one\t9\t1\t0\tfailed-v2:0123456789abcdef0123456789abcdef01234567:109:.github/workflows/fixture.yml' ]
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
}

runner_cancelled_retry() {
  runner_fixture
  runner_cancelled 10
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  jq '.[0:1] | .[0].attempt = 2' "$T/gh-runs.json" >"$T/next"
  mv "$T/next" "$T/gh-runs.json"
  jq '.run_attempt = 2' "$T/run-10.json" >"$T/next"
  mv "$T/next" "$T/run-10.json"
  jq -n '
    [38, 27, 900, 5] | to_entries | map({
      id: (.key + 21), run_id: 10, run_attempt: 1, status: "completed",
      conclusion: (if .key == 2 then "cancelled" else "success" end),
      started_at: "2026-12-07T12:00:00Z",
      completed_at: (("2026-12-07T12:00:00Z" | fromdateiso8601) + .value | todateiso8601)
    }) | {total_count: length, jobs: .}
  ' >"$T/attempt-10-1-1.json"
  cp "$T/jobs-10.json" "$T/attempt-10-2-1.json"
  runner_retry_histories
}

runner_retry_histories() {
  cp "$T/attempt-10-1-1.json" "$T/all-jobs-10.json"
  jq '{total_count, check_runs: [.jobs[] | del(.run_id, .run_attempt) + {
    check_suite: {id: 110},
    head_sha: "0123456789abcdef0123456789abcdef01234567",
    app: {slug: "github-actions"}
  }] | reverse}' "$T/all-jobs-10.json" >"$T/checks-110.json"
}

runner_change_retry_jobs() {
  jq "$1" "$T/attempt-10-1-1.json" >"$T/next"
  mv "$T/next" "$T/attempt-10-1-1.json"
  runner_retry_histories
}

runner_refuses_retry_history() {
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 6
  printf '%s\n' "$output"
  if [ -e "$REVAMP_RUNNER_STORE" ]; then
    printf 'Unexpected saved seconds: %s\n' "$(cut -f4 "$REVAMP_RUNNER_STORE")"
  fi
  [ "$status" -eq 1 ]
  [[ "$output" == *"prepared 0 run(s), 1 still missing"*"a job read failed"* ]]
  [ "$(cat "$T/job-reads")" = $'10/1/1\n10/2/1\nrun-10\nsuite-110\nchecks-110' ]
  [ ! -e "$REVAMP_RUNNER_STORE" ]
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
  [ ! -e "$T/curl.body" ]
}

@test "CI runner minutes: retry review rejects an unknown conclusion in all histories" {
  runner_cancelled_retry
  runner_change_retry_jobs '.jobs[0].conclusion = "succeess"'
  runner_refuses_retry_history
}

@test "CI runner minutes: retry review rejects malformed skipped times in all histories" {
  runner_cancelled_retry
  runner_change_retry_jobs '.jobs[0] += {conclusion:"skipped", started_at:"bad", completed_at:"invalid"}'
  runner_refuses_retry_history
}

@test "CI runner minutes: retry review rejects a check from a foreign suite" {
  runner_cancelled_retry
  jq '.check_runs[0].check_suite.id = 111' "$T/checks-110.json" >"$T/next"
  mv "$T/next" "$T/checks-110.json"
  runner_refuses_retry_history
}

@test "CI runner minutes: retry review accepts skipped jobs with reversed or absent times" {
  runner_cancelled_retry
  runner_change_retry_jobs '
    .jobs[0] += {conclusion:"skipped", started_at:"2026-12-07T12:00:09Z", completed_at:"2026-12-07T12:00:00Z"}
    | .jobs[1] |= (.conclusion = "skipped" | del(.started_at) | .completed_at = null)
  '
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 6
  [ "$status" -eq 0 ]
  [[ "$output" == *"prepared 1 run(s), 0 still missing"* ]]
  [ "$(cut -f4 "$REVAMP_RUNNER_STORE")" = 905 ]
  [ "$(wc -l <"$T/job-reads" | tr -d ' ')" -eq 6 ]
}

@test "CI runner minutes: an empty cancelled final retry keeps the earlier 970 seconds" {
  runner_cancelled_retry
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 6
  printf '%s\n' "$output"
  printf 'Evidence reads: %s\n' "$(paste -sd ' ' "$T/job-reads")"
  [ "$status" -eq 0 ]
  [[ "$output" == *"prepared 1 run(s), 0 still missing"* ]]
  [ "$(wc -l <"$REVAMP_RUNNER_STORE" | tr -d ' ')" -eq 1 ]
  grep -Fx $'fixture/one\t10\t2\t970\tcancelled-retry-v2:0123456789abcdef0123456789abcdef01234567:110:.github/workflows/fixture.yml' "$REVAMP_RUNNER_STORE"
  [ "$(cat "$T/job-reads")" = $'10/1/1\n10/2/1\nrun-10\nsuite-110\nchecks-110\nall-jobs-10' ]
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
  [ ! -e "$T/curl.body" ]
}

@test "CI runner minutes: an empty cancelled retry needs matching complete histories" {
  runner_cancelled_retry
  local fixture change last
  while IFS='|' read -r fixture change last; do
    cp "$T/$fixture.json" "$T/undamaged"
    jq "$change" "$T/undamaged" >"$T/$fixture.json"
    : >"$T/job-reads"
    run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 6
    printf '%s %s\n' "$fixture" "$change"
    [ "$status" -eq 1 ]
    [[ "$output" == *"prepared 0 run(s), 1 still missing"*"a job read failed"* ]]
    [ "$(tail -1 "$T/job-reads")" = "$last" ]
    [ ! -e "$REVAMP_RUNNER_STORE" ]
    [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
    mv "$T/undamaged" "$T/$fixture.json"
  done <<'CASES'
attempt-10-1-1|. + {total_count:0, jobs:[]}|10/1/1
attempt-10-1-1|.jobs[2].status = "in_progress"|10/1/1
attempt-10-1-1|.jobs[2].run_attempt = 2|10/1/1
attempt-10-1-1|.jobs[2].completed_at = null|10/1/1
attempt-10-2-1|del(.jobs)|10/2/1
attempt-10-2-1|.jobs = [{id:99}]|10/2/1
run-10|.id = 99|run-10
run-10|.run_attempt = 3|run-10
run-10|.status = "in_progress"|run-10
run-10|.conclusion = "failure"|run-10
run-10|.head_sha = ("a" * 40)|run-10
run-10|.check_suite_id = 111|run-10
run-10|.path = ".github/workflows/other.yml"|run-10
suite-110|.head_sha = ("a" * 40)|suite-110
suite-110|.id = 111|suite-110
suite-110|.app.slug = "other-app"|suite-110
suite-110|.status = "in_progress"|suite-110
suite-110|.conclusion = "failure"|suite-110
suite-110|.latest_check_runs_count = 1|suite-110
checks-110|.check_runs = .check_runs[:3]|checks-110
checks-110|.check_runs[0] = .check_runs[1]|checks-110
checks-110|.total_count = 101|checks-110
checks-110|.check_runs[0].id = 99|checks-110
checks-110|del(.check_runs[0].check_suite)|checks-110
checks-110|.check_runs[0].check_suite.id = "110"|checks-110
checks-110|del(.check_runs[0].head_sha)|checks-110
checks-110|.check_runs[0].head_sha = ("a" * 40)|checks-110
checks-110|del(.check_runs[0].app)|checks-110
checks-110|.check_runs[0].app.slug = "other-app"|checks-110
checks-110|.check_runs[0].started_at = "2026-12-07T11:59:59Z"|checks-110
checks-110|.check_runs[0].conclusion = "failure"|checks-110
all-jobs-10|.jobs = .jobs[:3]|all-jobs-10
all-jobs-10|.jobs[0] = .jobs[1]|all-jobs-10
all-jobs-10|.jobs += [.jobs[0] + {id:99}]|all-jobs-10
all-jobs-10|.jobs[0].id = "21"|all-jobs-10
all-jobs-10|.jobs[0].run_id = 99|all-jobs-10
all-jobs-10|.jobs[0].run_attempt = 2|all-jobs-10
all-jobs-10|.jobs[0] += {started_at:"2026-12-07T12:01:00Z", completed_at:"2026-12-07T12:01:38Z"}|all-jobs-10
all-jobs-10|.jobs[0].conclusion = "failure"|all-jobs-10
CASES
  [ ! -e "$T/curl.body" ]
}

@test "CI runner minutes: an empty cancelled retry respects both request limits" {
  runner_cancelled_retry
  GH_LEFT=1014 run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 5
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 0 run(s), 1 still missing"* ]]
  [ "$(cat "$T/job-reads")" = $'10/1/1\n10/2/1' ]
  [ ! -e "$REVAMP_RUNNER_STORE" ]
  : >"$T/job-reads"
  GH_LEFT=1013 run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 6
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 0 run(s), 1 still missing"* ]]
  [ "$(cat "$T/job-reads")" = $'10/1/1\n10/2/1' ]
  [ ! -e "$REVAMP_RUNNER_STORE" ]
  : >"$T/job-reads"
  GH_LEFT=1014 run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 6
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 1 run(s), 0 still missing"* ]]
  [ "$(wc -l <"$T/job-reads" | tr -d ' ')" -eq 6 ]
  [ "$(cut -f4 "$REVAMP_RUNNER_STORE")" = 970 ]
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
}

@test "CI runner minutes: a cached empty cancelled retry needs a fresh matching identity" {
  runner_cancelled_retry
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 6
  [ "$status" -eq 0 ]
  cp "$REVAMP_RUNNER_STORE" "$T/verified"
  cp "$T/gh-runs.json" "$T/fresh"
  cp "$T/job-reads" "$T/cold-reads"
  cp "$T/run-pages" "$T/cold-pages"
  GH_LEFT=1008 run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 5.3'
  cmp "$T/cold-reads" "$T/job-reads"
  [ "$(wc -l <"$T/run-pages")" -eq "$(( $(wc -l <"$T/cold-pages") + 8 ))" ]
  local change limit
  while IFS='|' read -r change limit; do
    jq ".[0] |= ($change)" "$T/fresh" >"$T/gh-runs.json"
    cp "$T/verified" "$REVAMP_RUNNER_STORE"
    : >"$T/job-reads"
    run_metrics --dry-run
    printf '%s\n' "$change"
    gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
    [ "$(wc -l <"$T/job-reads")" -eq "$limit" ]
    cmp "$T/verified" "$REVAMP_RUNNER_STORE"
  done <<'CASES'
.databaseId = 99|1
.attempt = 3|2
.status = "in_progress"|0
.conclusion = "failure"|2
.head_sha = ("a" * 40)|3
.path = ".github/workflows/other.yml"|3
.check_suite_id = 111|3
CASES
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
}

@test "CI runner minutes: an older cancelled retry proof needs new evidence" {
  runner_cancelled_retry
  printf '%s\n' $'fixture/one\t10\t2\t932\tcancelled-retry-v1:0123456789abcdef0123456789abcdef01234567:110:.github/workflows/fixture.yml' >"$REVAMP_RUNNER_STORE"
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 6
  [ "$status" -eq 0 ]
  [[ "$output" == *"prepared 1 run(s), 0 still missing"* ]]
  grep -Fxq $'fixture/one\t10\t2\t970\tcancelled-retry-v2:0123456789abcdef0123456789abcdef01234567:110:.github/workflows/fixture.yml' "$REVAMP_RUNNER_STORE"
  [ "$(cat "$T/job-reads")" = $'10/1/1\n10/2/1\nrun-10\nsuite-110\nchecks-110\nall-jobs-10' ]
}

@test "CI runner minutes: a cancelled retry with jobs still uses ordinary job proof" {
  runner_cancelled_retry
  jq '{total_count:1, jobs:[.jobs[0] + {id:25, run_attempt:2}]}' "$T/attempt-10-1-1.json" >"$T/attempt-10-2-1.json"
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 2
  [ "$status" -eq 0 ]
  [[ "$output" == *"prepared 1 run(s), 0 still missing"* ]]
  [ "$(cat "$T/job-reads")" = $'10/1/1\n10/2/1' ]
  grep -Fxq $'fixture/one\t10\t2\t1008\tjobs-v2' "$REVAMP_RUNNER_STORE"
}

@test "CI runner minutes: a proven empty cancellation adds zero before the next verified run" {
  runner_fixture
  runner_cancelled 10
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 6'
  grep -Fxq $'fixture/one\t10\t1\t0\tcancelled-v1' "$REVAMP_RUNNER_STORE"
  grep -Fxq $'fixture/one\t11\t2\t1080\tjobs-v2' "$REVAMP_RUNNER_STORE"
  [ "$(cat "$T/job-reads")" = $'10/1/1\nrun-10\nsuite-110\nchecks-110\nall-jobs-10\n11/1/1\n11/2/1\n12/1/1' ]
  cp "$T/job-reads" "$T/cold-reads"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 6'
  cmp "$T/cold-reads" "$T/job-reads"
}

@test "CI runner minutes: damaged empty cancellation evidence never supplies zero" {
  runner_fixture
  runner_cancelled 10
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  cp "$T/jobs-10.json" "$T/attempt-10-1-1.json"
  local fixture change check
  while IFS='|' read -r fixture change check; do
    cp "$T/$fixture.json" "$T/undamaged"
    jq "$change" "$T/undamaged" >"$T/$fixture.json"
    : >"$T/job-reads"
    run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 20
    [ "$status" -eq 1 ]
    [[ "$output" == *"prepared 0 run(s), 3 still missing"*"a job read failed"* ]]
    [ "$(tail -1 "$T/job-reads")" = "$check" ]
    [ ! -e "$REVAMP_RUNNER_STORE" ]
    [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
    mv "$T/undamaged" "$T/$fixture.json"
  done <<'CASES'
attempt-10-1-1|del(.jobs)|10/1/1
attempt-10-1-1|.jobs = [{id:1}]|10/1/1
run-10|.id = 11|run-10
run-10|.run_attempt = 2|run-10
run-10|.status = "in_progress"|run-10
run-10|.conclusion = "success"|run-10
run-10|del(.check_suite_id)|run-10
suite-110|.id = 111|suite-110
suite-110|.head_sha = "1123456789abcdef0123456789abcdef01234567"|suite-110
suite-110|.app.slug = "other-app"|suite-110
suite-110|.conclusion = "failure"|suite-110
suite-110|.latest_check_runs_count = 1|suite-110
checks-110|.check_runs = [{id:1}]|checks-110
checks-110|.total_count = 1|checks-110
all-jobs-10|.total_count = 1|all-jobs-10
all-jobs-10|.jobs = [{id:1}]|all-jobs-10
CASES
  [ ! -e "$T/curl.body" ]
}

@test "CI runner minutes: cancellation read errors keep only verified progress" {
  runner_fixture
  runner_cancelled 10
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  jq '.[1:] + [.[0]]' "$T/gh-runs.json" >"$T/next"
  mv "$T/next" "$T/gh-runs.json"
  touch "$T/checks-110.5xx"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
  [ "$(tail -1 "$T/job-reads")" = checks-110 ]
  [ "$(wc -l <"$REVAMP_RUNNER_STORE")" -eq 2 ]
  grep -Fxq $'fixture/one\t11\t2\t1080\tjobs-v2' "$REVAMP_RUNNER_STORE"
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
  rm "$T/checks-110.5xx" "$T/all-jobs-10.json"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
  [ "$(tail -1 "$T/job-reads")" = all-jobs-10 ]
  [ "$(wc -l <"$REVAMP_RUNNER_STORE")" -eq 2 ]
  cp "$T/jobs-10.json" "$T/all-jobs-10.json"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 6'
}

@test "CI runner minutes: bounded preparation advances across a window of cancellations" {
  runner_fixture
  runner_cancelled 10
  runner_cancelled 9
  runner_cancelled 8
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  GH_LEFT=1012 run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 5
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 0 run(s), 5 still missing"* ]]
  [ "$(cat "$T/job-reads")" = 8/1/1 ]
  [ ! -e "$REVAMP_RUNNER_STORE" ]
  : >"$T/job-reads"
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 4
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 0 run(s), 5 still missing"* ]]
  [ "$(cat "$T/job-reads")" = 8/1/1 ]
  : >"$T/job-reads"
  GH_LEFT=1018 run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 10
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 2 run(s), 3 still missing"* ]]
  [ "$(wc -l <"$T/job-reads")" -eq 10 ]
  [ "$(cut -f2 "$REVAMP_RUNNER_STORE")" = $'8\n9' ]
  GH_LEFT=1016 run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 8
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 3 run(s), 0 still missing"* ]]
  [ "$(wc -l <"$T/job-reads")" -eq 18 ]
  [ ! -e "$T/curl.body" ]
  GH_LEFT=1008 run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 6'
  [ "$(wc -l <"$T/job-reads")" -eq 18 ]
}

@test "CI runner minutes: a later attempt cannot reuse a stale cancellation zero" {
  runner_fixture
  runner_cancelled 10
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 6'
  jq '.[0].attempt = 2' "$T/gh-runs.json" >"$T/next"
  mv "$T/next" "$T/gh-runs.json"
  : >"$T/job-reads"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
  [ "$(cat "$T/job-reads")" = 10/1/1 ]
  [ "$(cut -f2 "$REVAMP_RUNNER_STORE")" = $'11\n12' ]
  jq 'del(.jobs[1])' "$T/jobs-11.json" >"$T/jobs-10.json"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 10.3'
  grep -Fxq $'fixture/one\t10\t2\t780\tjobs-v2' "$REVAMP_RUNNER_STORE"
  [ "$(cat "$T/job-reads")" = $'10/1/1\n10/1/1\n10/2/1' ]
}

@test "CI runner minutes: TERM during cancellation proof releases the store lock" {
  runner_fixture
  runner_cancelled 10
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  printf 'original store\n' >"$REVAMP_RUNNER_STORE"
  cp "$REVAMP_RUNNER_STORE" "$T/before"
  mkfifo "$T/list-entered" "$T/list-release"
  GH_BLOCK_EVIDENCE=checks-110 bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 20 >"$T/stopped" 2>&1 3>&- &
  local command_pid=$! stopped=0
  read -r _ <"$T/list-entered"
  kill -TERM "$command_pid"
  wait "$command_pid" || stopped=$?
  [ "$stopped" -eq 143 ]
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
  cmp "$T/before" "$REVAMP_RUNNER_STORE"
  [ "$(cat "$T/job-reads")" = $'10/1/1\nrun-10\nsuite-110\nchecks-110' ]
  [ ! -e "$T/curl.body" ]
  run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 8
  [ "$status" -eq 0 ]; [[ "$output" == *"prepared 3 run(s), 0 still missing"* ]]
}

assert_runner_threshold() {
  local merges="$1" line="$2" offset="$3" last_seconds id seconds cold value success pivot
  runner_fixture
  jq -n --argjson merges "$merges" '[range(1; $merges + 1) | {number: ., mergedAt: "2026-12-01T00:00:00Z"}]' >"$T/gh-prs.json"
  REVAMP_GAUGES="$(shipped_gauge ci_runner_min_per_merge_7d)"
  last_seconds=$((line * 60 * merges + offset - 8))
  jq -n '[range(11; 16) | {databaseId: ., attempt: 1, status: "completed"}]' >"$T/gh-runs.json"
  for id in 11 12 13 14 15; do
    seconds=2
    [ "$id" != 15 ] || seconds="$last_seconds"
    jq -n --argjson seconds "$seconds" '
      ("2026-12-01T00:00:00Z" | fromdateiso8601) as $start
      | {jobs: [{started_at: ($start | todateiso8601), completed_at: ($start + $seconds | todateiso8601)}]}
    ' >"$T/jobs-$id.json"
  done
  value="$line"; success=false; pivot=false
  [ "$offset" -ge 0 ] || value="$((line - 1)).9"
  [ "$line" != 739 ] || [ "$offset" -gt 0 ] || success=true
  [ "$line" != 923 ] || [ "$offset" -le 0 ] || pivot=true
  run_metrics --dry-run
  cold="$(gauge ci_runner_min_per_merge_7d)"
  GH_JOBS_FAIL=1 run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e --argjson cold "$cold" --argjson value "$value" \
    --argjson success "$success" --argjson pivot "$pivot" '
    {cold: $cold, warm: .} | if all(.[]; .readable and .value == $value and .success_met == $success and .pivot_met == $pivot)
    then true else error(tostring) end'
  [ "$(wc -l <"$T/job-reads" | tr -d ' ')" -eq 5 ]
  grep -Fxq "$(printf 'fixture/one\t15\t1\t%s\tjobs-v2' "$last_seconds")" "$T/home/.cache/revamp/runner-minutes.tsv"
}

@test "CI runner minutes: one merge is one second below the target" {
  assert_runner_threshold 1 739 -1
}

@test "CI runner minutes: one merge is exactly at the target" {
  assert_runner_threshold 1 739 0
}

@test "CI runner minutes: one merge is one second above the target" {
  assert_runner_threshold 1 739 1
}

@test "CI runner minutes: 34 merges are one second below the target" {
  assert_runner_threshold 34 739 -1
}

@test "CI runner minutes: 34 merges are exactly at the target" {
  assert_runner_threshold 34 739 0
}

@test "CI runner minutes: 34 merges are one second above the target" {
  assert_runner_threshold 34 739 1
}

@test "CI runner minutes: 34 merges are one second below the pivot" {
  assert_runner_threshold 34 923 -1
}

@test "CI runner minutes: 34 merges are exactly at the pivot" {
  assert_runner_threshold 34 923 0
}

@test "CI runner minutes: 34 merges are one second above the pivot" {
  assert_runner_threshold 34 923 1
}

@test "CI runner minutes: a later attempt replaces the cached total and unchanged attempts reuse it" {
  runner_fixture
  set_prs 1
  echo '[{"databaseId":11,"status":"completed","attempt":1}]' >"$T/gh-runs.json"
  jq '{total_count: 1, jobs: [.jobs[0]]}' "$T/jobs-11.json" >"$T/first"
  cp "$T/first" "$T/jobs-11.json"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 10'

  echo '[{"databaseId":11,"status":"completed","attempt":2}]' >"$T/gh-runs.json"
  jq '.total_count = 2 | .jobs += [{attempt:2, started_at:"2026-12-01T01:00:00Z", completed_at:"2026-12-01T01:05:00Z"}]' "$T/first" >"$T/jobs-11.json"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 15'
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 15'
  [ "$(cat "$T/job-reads")" = $'11/1/1\n11/1/1\n11/2/1' ]
}

@test "CI runner minutes: refresh unverified and rounded cache rows once" {
  runner_fixture
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  printf 'fixture/one\t11\t2\t10.00\nfixture/one\t12\t1\t0.00\tjobs-v1\n' >"$REVAMP_RUNNER_STORE"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 6'
  grep -Fxq $'fixture/one\t11\t2\t1080\tjobs-v2' "$REVAMP_RUNNER_STORE"
  grep -Fxq $'fixture/one\t12\t1\t0\tjobs-v2' "$REVAMP_RUNNER_STORE"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 6'
  [ "$(cat "$T/job-reads")" = $'11/1/1\n11/2/1\n12/1/1' ]
}

@test "CI runner minutes: parallel jobs and retries each count, per merged PR, and a finished run is read once" {
  runner_fixture
  run_metrics --dry-run
  [ "$status" -eq 0 ]
  # (10 + 5 + 3) / 3 PRs = 6.0: over the 5 target, not past the 6 pivot; the run still in progress is not read
  gauge ci_runner_min_per_merge_7d | jq -e '.readable == true and .value == 6 and .success_met == false and .pivot_met == false'
  [ "$(sort "$T/job-reads" | tr '\n' ' ')" = "11/1/1 11/2/1 12/1/1 " ]
  # The store has the verified row format. A second run reads no jobs.
  run grep -qvE '^fixture/one	[0-9]+	[0-9]+	[0-9]+	jobs-v2$' "$T/home/.cache/revamp/runner-minutes.tsv"
  [ "$status" -eq 1 ]
  GH_JOBS_FAIL=1 run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable == true and .value == 6'
  [ "$(wc -l <"$T/job-reads" | tr -d ' ')" -eq 3 ]
  # a run that left the 7-day window leaves the store
  jq '[.[] | select(.databaseId == 11)]' "$T/gh-runs.json" >"$T/r2" && mv "$T/r2" "$T/gh-runs.json"
  run_metrics --dry-run
  [ "$(cut -f2 "$T/home/.cache/revamp/runner-minutes.tsv" | awk 'NF' | tr '\n' ' ')" = "11 " ]
}

@test "CI runner minutes: a failed job read or a low API budget is unreadable, never a partial sum" {
  runner_fixture
  GH_JOBS_FAIL=1 run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge ci_runner_min_per_merge_7d | jq -e '.readable == false and (has("value") | not)'
  # Eight list pages and three attempt reads need eleven calls above the reserve.
  GH_LEFT=1010 run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable == false'
  [ ! -e "$T/job-reads" ]
  GH_LEFT=1011 run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable == true and .value == 6'
}

@test "CI runner minutes: the first UTC date counts and the preceding date stays out" {
  runner_fixture
  # GitHub lists at most 1,000 runs per query: runs on two days of the window both count
  jq '(.[] | select(.databaseId == 11)) += {day: "2026-11-30"}' "$T/gh-runs.json" >"$T/r2" && mv "$T/r2" "$T/gh-runs.json"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable == true and .value == 6'
  # a day before the window (8 days ago) is not listed
  jq '(.[] | select(.databaseId == 11)) += {day: "2026-11-29"}' "$T/gh-runs.json" >"$T/r2" && mv "$T/r2" "$T/gh-runs.json"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable == true and .value == 0'
}

busy_runner_fixture() {
  runner_fixture
  set_prs 1
  # Three clusters straddle midnight-to-midday and the second split at 06:00.
  # Each row has one minute. The same ID in a different repo has two minutes.
  jq -n '[range(2500) | {databaseId: (. + 1), status: "completed", attempt: 1,
     created_at: (if . < 900 then "2026-11-30T05:59:59Z" elif . < 1800 then "2026-11-30T06:00:00Z" else "2026-11-30T12:00:00Z" end)}]
     + [{databaseId:1, status:"completed", attempt:1, day:"2026-11-30",repo:"fixture/two"}]' >"$T/gh-runs.json"
  export REVAMP_GH_REPOS='fixture/one fixture/two' REVAMP_RUNNER_STORE="$T/minutes.tsv"
  awk 'BEGIN { for (i = 1; i <= 2500; i++) printf "fixture/one\t%d\t1\t60\tjobs-v2\n", i;
    print "fixture/two\t1\t1\t120\tjobs-v2" }' >"$REVAMP_RUNNER_STORE"
}

@test "CI runner minutes: a capped 2,500-run day splits at second boundaries and keeps the full sum" {
  busy_runner_fixture
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 1251'
  [ "$(wc -l <"$REVAMP_RUNNER_STORE")" -eq 2501 ]
  [ ! -e "$T/job-reads" ]
}

nested_runner_fixture() {
  busy_runner_fixture
  jq '[range(3407) | {databaseId: (. + 1), status: "completed", attempt: 1,
    created_at: ("2026-11-30T" + (if . < 600 then "00:00:00" elif . < 1109 then "03:00:00"
      elif . < 1925 then "06:00:00" elif . < 2717 then "12:00:00" else "18:00:00" end) + "Z")}]
    + [.[] | select(.repo == "fixture/two")]' "$T/gh-runs.json" >"$T/nested-runs.json"
  mv "$T/nested-runs.json" "$T/gh-runs.json"
  awk 'BEGIN { for (i = 2501; i <= 3407; i++) printf "fixture/one\t%d\t1\t60\tjobs-v2\n", i }' >>"$REVAMP_RUNNER_STORE"

}

@test "CI runner minutes: a reported count of 2,500 can hide more runs across nested splits" {
  nested_runner_fixture
  GH_RUN_FAULT=cap-2500 run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 1704.5'
  [ "$(wc -l <"$REVAMP_RUNNER_STORE")" -eq 3408 ]
  [ ! -e "$T/job-reads" ]

  GH_RUN_FAULT=wrong-2499 run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
  [ "$(wc -l <"$REVAMP_RUNNER_STORE")" -eq 3408 ]
  [ ! -e "$T/job-reads" ]
}

@test "CI runner minutes: a capped parent cannot lose a known run ID" {
  nested_runner_fixture
  cp "$REVAMP_RUNNER_STORE" "$T/before"
  GH_RUN_FAULT=missing-parent-id run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
  cmp "$T/before" "$REVAMP_RUNNER_STORE"
  [ ! -e "$T/job-reads" ]
}

@test "CI runner minutes: unfinished retry evidence refuses the run and is never cached" {
  runner_fixture
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  jq '[.[] | select(.databaseId == 11)]' "$T/gh-runs.json" >"$T/one-run.json"
  mv "$T/one-run.json" "$T/gh-runs.json"
  jq '(.jobs[2]) += {status:"in_progress", conclusion:null, completed_at:null}' "$T/jobs-11.json" >"$T/incomplete.json"
  mv "$T/incomplete.json" "$T/jobs-11.json"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
  [ ! -s "$REVAMP_RUNNER_STORE" ]
}

@test "CI runner minutes: missing or mismatched attempts and unfinished non-skipped jobs refuse the run" {
  runner_fixture
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  cp "$T/jobs-11.json" "$T/complete.json"
  local fault
  for fault in '.jobs |= .[:2]' '.jobs[2].run_attempt = 1' '.jobs[2].run_id = 12' \
    '.jobs[2].completed_at = null' '.jobs[2].started_at = null' '.jobs[2].status = "in_progress" | .jobs[2].conclusion = "skipped"'; do
    jq "$fault" "$T/complete.json" >"$T/jobs-11.json"
    run_metrics --dry-run
    gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
    [ ! -s "$REVAMP_RUNNER_STORE" ]
  done
  cp "$T/complete.json" "$T/jobs-11.json"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 6'
}

@test "CI runner minutes: a server error cannot turn run wall time into cached job time" {
  runner_fixture
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  touch "$T/jobs-11.5xx"
  echo 60000 >"$T/timing-11"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
  [ ! -s "$REVAMP_RUNNER_STORE" ]
  [ "$(cat "$T/job-reads")" = 11/1/1 ]
}

assert_runner_stops() {
  runner_fixture
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  printf 'original store\n' >"$T/before"
  cp "$T/before" "$REVAMP_RUNNER_STORE"
  mkfifo "$T/list-entered"
  GH_BLOCK_LIST=stop bash "$REAL_DIR/metrics.sh" --results "$M/last-run.tsv" --out "$M/events.jsonl" "$@" >"$T/stopped" 2>&1 3>&- &
  local command_pid=$! stopped=0
  read -r _ <"$T/list-entered"
  kill -TERM "$command_pid"
  wait "$command_pid" || stopped=$?
  # Release the mock even on failure so a surviving collector cannot linger.
  touch "$T/list-release"
  [ "$stopped" -eq 143 ]
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
  [ ! -e "$T/job-reads" ]
  [ ! -e "$M/events.jsonl" ]
  [ ! -e "$T/curl.body" ]
  cmp "$T/before" "$REVAMP_RUNNER_STORE"
}

@test "CI runner minutes: TERM to the command stops manual preparation and preserves the store" {
  assert_runner_stops prepare-runner-minutes 2
}

@test "CI runner minutes: TERM to the command stops the ordinary gauge and preserves the store" {
  assert_runner_stops --dry-run
}

@test "CI runner minutes: gaps, short pages, repeated IDs, and changing counts refuse the whole window" {
  busy_runner_fixture
  for fault in gap short duplicate count; do
    GH_RUN_FAULT="$fault" run_metrics --dry-run
    gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
    [ ! -e "$T/job-reads" ]
    [ "$(wc -l <"$REVAMP_RUNNER_STORE")" -eq 2501 ]
  done
}

@test "CI runner minutes: a capped second refuses the whole window without reading job histories" {
  busy_runner_fixture
  jq 'map(.created_at = "2026-11-30T00:00:00Z")' "$T/gh-runs.json" >"$T/busy-second.json"
  mv "$T/busy-second.json" "$T/gh-runs.json"
  run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
  [ ! -e "$T/job-reads" ]
  [ "$(wc -l <"$REVAMP_RUNNER_STORE")" -eq 2501 ]
}

@test "CI runner minutes: manual preparation keeps bounded progress across budgets and sends nothing" {
  runner_fixture
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  # The retry needs two pages across its attempts. The first pass cannot afford it.
  GH_LEFT=1009 run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 1
  [ "$status" -eq 0 ]
  [[ "$output" == *"prepared 0 run(s), 2 still missing"* ]]
  [ ! -e "$T/job-reads" ]
  GH_LEFT=1010 run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 2
  [ "$status" -eq 0 ]
  [[ "$output" == *"prepared 1 run(s), 1 still missing"* ]]
  [ "$(cat "$T/job-reads")" = $'11/1/1\n11/2/1' ]
  GH_LEFT=1008 run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
  GH_LEFT=1009 run bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 1
  [ "$status" -eq 0 ]
  [[ "$output" == *"prepared 1 run(s), 0 still missing"* ]]
  [ "$(cat "$T/job-reads")" = $'11/1/1\n11/2/1\n12/1/1' ]
  [ ! -e "$T/curl.body" ]
  GH_LEFT=1008 run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 6'
  [ "$(cat "$T/job-reads")" = $'11/1/1\n11/2/1\n12/1/1' ]
}

@test "CI runner minutes: enumeration stops at the reserve without job requests" {
  runner_fixture
  GH_LEFT=1003 run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
  [ "$(wc -l <"$T/run-pages")" -eq 3 ]
  [ ! -e "$T/job-reads" ]
}

@test "CI runner minutes: each job page spends budget and partial jobs stay unreadable" {
  runner_fixture
  set_prs 1
  jq '[.[] | select(.databaseId == 11) | .attempt = 1]' "$T/gh-runs.json" >"$T/one-run.json"
  mv "$T/one-run.json" "$T/gh-runs.json"
  jq -n '{total_count:101, jobs:[range(101) | {started_at:"2026-12-01T00:00:00Z",
    completed_at:"2026-12-01T00:01:00Z"}]}' >"$T/jobs-11.json"
  GH_LEFT=1009 run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
  [ "$(cat "$T/job-reads")" = 11/1/1 ]

  : >"$T/job-reads"
  touch "$T/jobs-11-2.5xx"
  GH_LEFT=1011 run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
  [ "$(cat "$T/job-reads")" = $'11/1/1\n11/1/2' ]
  rm "$T/jobs-11-2.5xx"
  GH_LEFT=1010 run_metrics --dry-run
  gauge ci_runner_min_per_merge_7d | jq -e '.readable and .value == 101'

}

@test "CI runner minutes: simultaneous readers refuse before spending quota or updating the store" {
  runner_fixture
  export REVAMP_RUNNER_STORE="$T/minutes.tsv"
  mkfifo "$T/list-entered" "$T/list-release"
  GH_BLOCK_LIST=1 bash "$REAL_DIR/metrics.sh" prepare-runner-minutes 2 >"$T/prepared" 2>&1 3>&- &
  local first=$!
  read -r _ <"$T/list-entered"
  run_metrics --dry-run
  echo release >"$T/list-release"
  wait "$first"
  gauge ci_runner_min_per_merge_7d | jq -e '(.readable | not) and (has("value") | not)'
  [ "$(wc -l <"$T/run-pages")" -eq 8 ]
  [ "$(cat "$T/job-reads")" = $'11/1/1\n11/2/1' ]
  [ ! -d "$REVAMP_RUNNER_STORE.lock" ]
}

stub_gh_merge_timestamps() {
  stub gh <<'SH'
if [ "$1 $2" != "api graphql" ]; then
  printf '%s\n' "$1 $2" >>"$FIX/gh-unexpected"
  echo 'HTTP 502: detailed PR read refused' >&2
  exit 1
fi
exec node "$FIX/gh-merge-timestamps.cjs" "$@"
SH
  prepare_gh_merge_timestamps
}

prepare_gh_merge_timestamps() {
  cat >"$T/gh-merge-timestamps.cjs" <<'JS'
const fs = require("node:fs");
const { FIX, GH_TIMESTAMP_MODE: mode } = process.env;
const args = Object.fromEntries(process.argv.slice(4).filter(arg => arg.includes("="))
  .map(arg => [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]));
const fields = args.query?.match(/\.\.\.\s+on\s+PullRequest\s*\{([^}]+)\}/)?.[1]?.trim().split(/\s+/);
const span = args.search?.match(/^repo:(fixture\/[\w.-]+) is:pr is:merged merged:(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2}) sort:created-asc$/);
const size = Number(args.query?.match(/first:\s*(\d+)/)?.[1]);
if (fields?.sort().join(",") !== "createdAt,mergedAt,number" || !span || !(size > 0 && size <= 100)) {
  fs.appendFileSync(FIX + "/gh-unexpected", "query shape\n");
  process.exit(1);
}
const [, repo, from, to] = span;
const trace = FIX + "/gh-timestamps";
let offset = args.cursor ? Number(args.cursor.slice(5)) : 0;
if (mode === "cursor-cycle" && fs.existsSync(trace)) {
  offset = fs.readFileSync(trace, "utf8").trim().split("\n").length;
  if (args.cursor !== ["page:1", "page:2", "page:1"][offset - 1]) process.exit(1);
}
fs.appendFileSync(trace, [repo, from, to, offset].join(" ") + "\n");
const rows = JSON.parse(fs.readFileSync(FIX + "/gh-prs.json", "utf8"))
  .filter(pr => (!pr.repo || pr.repo === repo) && pr.mergedAt.slice(0, 10) >= from && pr.mergedAt.slice(0, 10) <= to);
const issueCount = Math.min(rows.length, 1000);
const nodes = rows.slice(offset, Math.min(offset + size, 1000)).map(({ number, createdAt, mergedAt }) =>
  ({ number, createdAt, mergedAt }));
const hasNextPage = offset + size < issueCount;
const pageInfo = { hasNextPage, endCursor: nodes.length ? "page:" + (offset + nodes.length) : null };
const reply = { data: { search: { issueCount, pageInfo, nodes } } };
if (mode === "cursor-cycle" && offset === 2) pageInfo.endCursor = "page:1";
if (mode === "cursor-cycle" && offset === 3) nodes[0].number = 5;
if (mode === "cursor-newline" && offset === 0) pageInfo.endCursor += "\n";
if (mode === "short-first" && offset === 0) nodes.pop();
if (offset > 0) {
  if (mode === "short") nodes.pop();
  if (mode === "duplicate") nodes[0] = { ...rows[0], repo: undefined };
  if (mode === "outside") nodes[0].mergedAt = "2026-11-22T23:59:59Z";
  if (mode === "bad-date") nodes[0].createdAt = "2026-11-31T00:00:00Z";
  if (mode === "wrong-count") reply.data.search.issueCount++;
  if (mode === "repeat-cursor") pageInfo.endCursor = args.cursor;
  if (mode === "graphql-error") reply.errors = [{ message: "fixture partial response" }];
  if (mode === "transport") process.exit(1);
}
console.log(JSON.stringify(reply));
JS
}

read_merge_timestamps() {
  bash -c 'REVAMP_METRICS_LIB=1; source "$0"; merged_pr_timestamps "$1"' "$REAL_DIR/metrics.sh" "$1"
}

timestamp_cursor_fixture() {
  metrics_fixture; stub_gh_merge_timestamps
  export REVAMP_GH_LIMIT=1
  jq -n '[range(1; 5) | {repo:"fixture/one", number:., createdAt:"2026-12-06T00:00:00Z", mergedAt:"2026-12-06T01:00:00Z"}]' >"$T/gh-prs.json"
}

timestamp_effort_hour() {
  mkdir -p "$T/perf"
  # One hour in calls that the shared effort filter accepts.
  jq -nc 'range(4) | {ts:"2026-11-30T13:26:40Z", project:"one", ms:900000}' >"$T/perf/window.jsonl"
}

@test "merge timestamp reader: reject a nonadjacent cursor repeat before reading again" {
  timestamp_cursor_fixture
  GH_TIMESTAMP_MODE=cursor-cycle run read_merge_timestamps 14
  [ "$status" -eq 1 ]; [ -z "$output" ]
  [ "$(wc -l <"$T/gh-timestamps")" -eq 3 ]
}

@test "merge timestamp reader: reject a cursor with a trailing newline before reading again" {
  timestamp_cursor_fixture
  GH_TIMESTAMP_MODE=cursor-newline run read_merge_timestamps 14
  [ "$status" -eq 1 ]; [ -z "$output" ]
  [ "$(wc -l <"$T/gh-timestamps")" -eq 1 ]
}

@test "merge timestamp reader: every row survives a capped range and cursor pages across four repos" {
  metrics_fixture; stub_gh_merge_timestamps
  export REVAMP_GH_REPOS="fixture/one fixture/two fixture/three fixture/four"
  jq -n '[
      (range(1; 702) | {repo:"fixture/one", number:., createdAt:"2026-11-22T22:00:00Z", mergedAt:"2026-11-23T00:00:00Z"}),
      (range(702; 1102) | {repo:"fixture/one", number:., createdAt:"2026-12-04T22:00:00Z", mergedAt:"2026-12-05T00:00:00Z"}),
      (["fixture/two", "fixture/three", "fixture/four"][] | {repo:., number:1, createdAt:"2026-12-06T11:00:00Z", mergedAt:"2026-12-06T13:00:00Z"}),
      {repo:"fixture/two", number:2, createdAt:"2026-11-22T20:00:00Z", mergedAt:"2026-11-22T23:59:59Z"}
    ]' >"$T/gh-prs.json"
  read_merge_timestamps 14 >"$T/actual.json"
  jq -e --slurpfile actual "$T/actual.json" '
    map(select(.number != 2 or .repo != "fixture/two")) | sort_by(.repo, .number)
    | . == ($actual[0] | sort_by(.repo, .number)) and length == 1104' "$T/gh-prs.json"
  [ ! -e "$T/gh-unexpected" ]
  grep -Eq '^fixture/one .* [1-9][0-9]*$' "$T/gh-timestamps"
}

@test "merge timestamp reader: the lead-time date and the effort gauge rolling boundaries differ" {
  metrics_fixture; stub_gh_merge_timestamps
  export REVAMP_GH_REPOS="fixture/one" TZ=Pacific/Kiritimati
  jq -n '[
    {number:1, createdAt:"2026-11-22T23:00:00Z", mergedAt:"2026-11-22T23:59:59Z"},
    {number:2, createdAt:"2026-11-22T22:00:00Z", mergedAt:"2026-11-23T00:00:00Z"},
    {number:3, createdAt:"2026-11-30T09:26:39Z", mergedAt:"2026-11-30T13:26:39Z"},
    {number:4, createdAt:"2026-11-30T07:26:40Z", mergedAt:"2026-11-30T13:26:40Z"},
    {number:5, createdAt:"2026-12-06T04:00:00Z", mergedAt:"2026-12-06T12:00:00Z"},
    {number:6, createdAt:"2026-12-07T03:26:40Z", mergedAt:"2026-12-07T13:26:40Z"}
  ] | map(. + {repo:"fixture/one"})' >"$T/gh-prs.json"
  timestamp_effort_hour
  REVAMP_GAUGES="$(shipped_gauge pr_lead_time_median_h)"$'\n'"$(shipped_gauge agent_hours_per_merge_7d)" run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge pr_lead_time_median_h | jq -e '.readable and .value == 6'
  gauge agent_hours_per_merge_7d | jq -e '.readable and .value == 0.5'
  [ ! -e "$T/gh-unexpected" ]
}

@test "merge timestamp reader: a capped single day withholds only the affected window" {
  metrics_fixture; stub_gh_merge_timestamps
  jq -n '[
    (range(1; 1001) | {repo:"fixture/one", number:., createdAt:"2026-11-23T00:00:00Z", mergedAt:"2026-11-23T01:00:00Z"}),
    {repo:"fixture/one", number:1001, createdAt:"2026-12-06T00:00:00Z", mergedAt:"2026-12-06T01:00:00Z"}
  ]' >"$T/gh-prs.json"
  timestamp_effort_hour
  REVAMP_GAUGES="$(shipped_gauge pr_lead_time_median_h)"$'\n'"$(shipped_gauge agent_hours_per_merge_7d)" run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge pr_lead_time_median_h | jq -e '.readable == false and (has("value") | not)'
  gauge agent_hours_per_merge_7d | jq -e '.readable and .value == 1'
  grep -qx 'fixture/one 2026-11-23 2026-11-23 0' "$T/gh-timestamps"
  [ ! -e "$T/gh-unexpected" ]
}

@test "merge timestamp reader: a bad later page makes timestamp evidence unreadable" {
  metrics_fixture; stub_gh_merge_timestamps
  jq -n '[range(1; 206) | {repo:"fixture/one", number:., createdAt:"2026-12-06T00:00:00Z", mergedAt:"2026-12-06T01:00:00Z"}]' >"$T/gh-prs.json"
  timestamp_effort_hour
  local mode rows
  rows="$(shipped_gauge pr_lead_time_median_h)"$'\n'"$(shipped_gauge agent_hours_per_merge_7d)"
  for mode in short duplicate outside bad-date wrong-count repeat-cursor graphql-error transport; do
    : >"$T/gh-timestamps"
    GH_TIMESTAMP_MODE="$mode" REVAMP_GAUGES="$rows" run_metrics --dry-run
    [ "$status" -eq 0 ]
    gauge pr_lead_time_median_h | jq -e '.readable == false and (has("value") | not)'
    gauge agent_hours_per_merge_7d | jq -e '.readable == false and (has("value") | not)'
    grep -Eq '^fixture/one .* [1-9][0-9]*$' "$T/gh-timestamps"
  done
  [ ! -e "$T/gh-unexpected" ]
}

@test "metrics: agent hours per merge joins the exact seven-day windows" {
  metrics_fixture; stub_gh_files
  export REVAMP_GH_REPOS="fixture/agentbrew"
  local row
  row="$(shipped_gauge agent_hours_per_merge_7d)"
  mkdir -p "$T/perf"
  jq -nc '["2026-11-30T13:26:39Z","2026-11-30T13:26:40Z","2026-12-01T14:00:00Z",
    "2026-12-06T14:00:00Z","2026-12-07T13:26:40Z"][] | {ts:., project:"agentbrew", ms:1200000}' >"$T/perf/2026-12.jsonl"
  jq -nc '{ts:"2026-12-06T12:00:00Z", project:"other", ms:1200000},
    {ts:"2026-12-06T12:00:00Z", project:"agentbrew", ms:1800000},
    {ts:"2026-12-06T12:00:00Z", project:"agentbrew", tool:"Bash", ms:1200000, shellMode:"background"},
    {ts:"2026-12-06T12:00:00Z", project:"agentbrew", ms:1200000, bg:true},
    {ts:"2026-12-06T12:00:00Z", project:"agentbrew", ms:1200000, agent:"Explore"}' >>"$T/perf/2026-12.jsonl"
  jq -n '["2026-11-30T13:26:39Z","2026-11-30T13:26:40Z","2026-12-06T00:00:00Z",
    "2026-12-07T13:26:40Z"] | to_entries | map({number:(.key + 1), createdAt:"2026-11-30T00:00:00Z", mergedAt:.value})' >"$T/gh-prs.json"

  REVAMP_GAUGES="$row" run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge agent_hours_per_merge_7d | jq -e '.readable and .value == 0.5 and .unit == "hours"'

  echo '[]' >"$T/gh-prs.json"
  REVAMP_GAUGES="$row" run_metrics --dry-run
  gauge agent_hours_per_merge_7d | jq -e '.readable == false and (has("value") | not)'
  echo '[{"number":1,"createdAt":"2026-12-05T00:00:00Z","mergedAt":"2026-12-06T00:00:00Z"}]' >"$T/gh-prs.json"
  rm "$T/perf/2026-12.jsonl"
  REVAMP_GAUGES="$row" run_metrics --dry-run
  gauge agent_hours_per_merge_7d | jq -e '.readable == false and (has("value") | not)'
}

@test "metrics: agent hours per merge is unreadable without measured tool rows" {
  metrics_fixture; stub_gh_files
  export REVAMP_GH_REPOS="fixture/agentbrew"
  mkdir -p "$T/perf"
  jq -nc '{ts:"2026-11-30T10:00:00Z", project:"agentbrew", ms:1200000},
    {ts:"2026-12-06T12:00:00Z", project:"agentbrew", ev:"turn"},
    {ts:"2026-12-06T12:00:00Z", project:"other", ms:1200000}' >"$T/perf/2026-12.jsonl"
  echo '[{"number":1,"createdAt":"2026-12-05T00:00:00Z","mergedAt":"2026-12-06T00:00:00Z"}]' >"$T/gh-prs.json"

  REVAMP_GAUGES="$(shipped_gauge agent_hours_per_merge_7d)" run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge agent_hours_per_merge_7d | jq -e '.readable == false and (has("value") | not)'
}

@test "metrics: every gauge has one METRICS.md row whose Success and Pivot numbers are the sent target and pivot" {
  local rows
  rows="$(sed -n "/^GAUGES='/,/'\$/p" "$REAL_DIR/metrics.sh" | sed "s/^GAUGES='//; s/'\$//")"
  # Story rows: Story | Theory | Gauge | Baseline | Success | Pivot. Health rows: Gauge | Theory | Baseline | Success | Pivot.
  # macOS awk refuses a newline in a -v value: pass the rows through the environment.
  ROWS="$rows" awk -F'|' '
    function trim(x) { gsub(/^ +| +$/, "", x); return x }
    function num(x, op) { if (index(x, op " ") != 1) return "none"; x = substr(x, length(op) + 2); sub(/[^0-9.].*$/, "", x); return x == "" ? "none" : x + 0 }
    BEGIN { n = split(ENVIRON["ROWS"], rl, "\n"); for (i = 1; i <= n; i++) { split(rl[i], f, "|"); dir[f[1]] = f[4]; tgt[f[1]] = f[5]; piv[f[1]] = f[6] } }
    /^\| S29 \|/ {
      statusRows++
      if (trim($4) != "weekly tokens per merge in the daily report, story status only in telemetry" ||
          trim($6) !~ /^≤ 13 million / || trim($7) !~ /^under 10% saved /) {
        print "wrong S29 status-only contract"; bad = 1
      }
      next
    }
    END { if (statusRows != 1) { print "expected one S29 status row"; bad = 1 } }
    /^\| S[0-9]+ \|/ { g = trim($4); s = trim($6); p = trim($7) }
    /^\| `[a-z0-9_]+` \|/ { g = trim($2); s = trim($5); p = trim($6) }
    /^\| (S[0-9]+|`[a-z0-9_]+`) \|/ {
      sub(/ .*/, "", g); gsub(/`/, "", g)
      if (!(g in dir)) { print "row for unknown gauge " g; bad = 1; next }
      seen[g]++
      so = dir[g] == "up" ? "≥" : "≤"; po = dir[g] == "up" ? "<" : ">"
      if (tgt[g] == "baseline" && g == "agent_hours_per_merge_7d") {
        if (s != "≤ baseline" || index(p, "≥ 125% of baseline for 2 consecutive weeks.") != 1 || piv[g] != "") {
          print g ": expected the report baseline and a 2-week pivot"; bad = 1
        }
        next
      }
      if (tgt[g] == "hook_total") {
        if (g != "claude_hook_commands_native" || s != "≥ hook_total (all eligible commands)") { print g ": wrong hook target"; bad = 1 }
      } else if (num(s, so) == "none" || num(s, so) != tgt[g] + 0) { print g ": Success \"" s "\" must start with " so " " tgt[g]; bad = 1 }
      if (piv[g] == "" || num(p, po) == "none" || num(p, po) != piv[g] + 0) { print g ": Pivot \"" p "\" must start with " po " " piv[g]; bad = 1 }
    }
    END { for (g in dir) if (seen[g] != 1) { print g ": " (seen[g] + 0) " METRICS.md rows, want 1"; bad = 1 }; exit bad }' "$REAL_DIR/METRICS.md"
}

@test "health pivot boundaries: an even count of PRs has the mean of the two middle lead times, including a full final timestamp page" {
  metrics_fixture; stub_gh_files
  jq -n '[{number: 1, createdAt: "2026-12-01T00:00:00Z", mergedAt: "2026-12-01T02:00:00Z"},
    {number: 2, createdAt: "2026-12-01T00:00:00Z", mergedAt: "2026-12-01T04:00:00Z"}]' >"$T/gh-prs.json"
  REVAMP_GAUGES='pr_lead_time_median_h|health|hours|down|24' run_metrics --dry-run
  gauge pr_lead_time_median_h | jq -e '.readable == true and .value == 3'
  REVAMP_GH_LIMIT=2 REVAMP_GAUGES='pr_lead_time_median_h|health|hours|down|24
open_prs_older_7d|health|prs|down|0' run_metrics --dry-run
  gauge pr_lead_time_median_h | jq -e '.readable == true and .value == 3'
  gauge open_prs_older_7d | jq -e '.readable == false'
}

@test "collector evidence parity: the S05 gauges read the same rule as the story" {
  metrics_fixture; stub_gh
  reviewed_pr '. + [.[0] + {number: 8, comments: []}, .[0] + {number: 9, closingIssuesReferences: []},
    .[0] + {number: 10, comments: [], author: {is_bot: true}}, .[0] + {number: 11, comments: [], mergedAt: "2026-10-01T11:59:59Z"}]'
  export REVAMP_GAUGES=$'prs_14d_reviewed_pct|S05|pct|up|100\nprs_14d_closing_issue_pct|S05|pct|up|100'
  run_metrics --dry-run
  gauge prs_14d_reviewed_pct | jq -e '.readable == true and .value == 66.6'
  gauge prs_14d_closing_issue_pct | jq -e '.readable == true and .value == 66.6'
  [ "$(wc -l <"$T/gh-pages")" -eq 1 ]
  [ "$(sort -n "$T/gh-views" | paste -sd , -)" = '7,8,9,10' ]

  # A refusal is shared too. An empty cohort leaves both values unreadable.
  : >"$T/gh-pages"
  GH_SEARCH_CASE=errors run_metrics --dry-run
  gauge prs_14d_reviewed_pct | jq -e '.readable == false'
  gauge prs_14d_closing_issue_pct | jq -e '.readable == false'
  [ "$(wc -l <"$T/gh-pages")" -eq 1 ]
  reviewed_pr 'map(.mergedAt = "2026-10-01T11:59:59Z")'
  run_metrics --dry-run
  gauge prs_14d_reviewed_pct | jq -e '.readable == false'
  gauge prs_14d_closing_issue_pct | jq -e '.readable == false'
}

@test "S05 first activation second is eligible and a missing approval is red immediately" {
  metrics_fixture; stub_gh
  cp "$REAL_DIR/data/rollout.tsv" "$REVAMP_ROLLOUT"
  local active
  active="$(rollout_date judge_gate_active)"
  [ "$active" = 2027-01-04T05:00:00Z ]
  export REVAMP_TODAY=2027-01-04
  TODAY="$REVAMP_TODAY"
  export REVAMP_GAUGES=$'prs_14d_reviewed_pct|S05|pct|up|100\nprs_14d_closing_issue_pct|S05|pct|up|100'
  reviewed_pr '.[0].mergedAt = "2027-01-04T05:00:00Z"
    | . + [.[0] + {number: 8, mergedAt: "2027-01-04T04:59:59Z", comments: []}]'

  export REVAMP_NOW_EPOCH
  REVAMP_NOW_EPOCH="$(jq -n --arg active "$active" '$active | fromdate - 1')"
  STORY_NOW="$REVAMP_NOW_EPOCH"
  run story_S05; [ "$status" -eq 2 ]; [[ "$output" == *"review rule is not on yet"* ]]
  run_metrics --dry-run
  gauge prs_14d_reviewed_pct | jq -e '.readable == false'
  gauge prs_14d_closing_issue_pct | jq -e '.readable == false'
  [ ! -e "$T/gh-search" ]; [ ! -e "$T/gh-views" ]

  REVAMP_NOW_EPOCH="$((REVAMP_NOW_EPOCH + 1))"
  STORY_NOW="$REVAMP_NOW_EPOCH"
  run story_S05; [ "$status" -eq 2 ]; [[ "$output" == *"S05 needs 7"* ]]
  run_metrics --dry-run
  gauge prs_14d_reviewed_pct | jq -e '.readable == true and .value == 100'
  gauge prs_14d_closing_issue_pct | jq -e '.readable == true and .value == 100'
  [ "$(sort -u "$T/gh-views")" = 7 ]

  # A risky change needs a second independent approval.
  reviewed_pr '.[0] |= (.mergedAt = "2027-01-04T05:00:00Z" | .files = [{path: "hooks/checks/x.sh"}])'
  run story_S05; [ "$status" -eq 1 ]; [[ "$output" == *"needs two reviews"* ]]
  run_metrics --dry-run
  gauge prs_14d_reviewed_pct | jq -e '.readable == true and .value == 0'
  gauge prs_14d_closing_issue_pct | jq -e '.readable == true and .value == 100'
}

@test "collector evidence parity: PR pages over 1 MB in total, from several repos, still read" {
  metrics_fixture; stub_gh_files
  export REVAMP_GH_REPOS="fixture/one fixture/two fixture/three"
  # each repo page is about 700 KB, so the pages read before the third exceed the 1 MB argument limit
  jq -n '("x" * 350000) as $b | [range(1; 3) | {number: ., body: $b, createdAt: "2026-12-01T00:00:00Z", mergedAt: "2026-12-01T01:00:00Z",
    closingIssuesReferences: [{number: 3}], comments: [], headRefOid: "abc1234", statusCheckRollup: []}]' >"$T/gh-prs.json"
  REVAMP_GAUGES="$(shipped_gauge pr_lead_time_median_h)" run_metrics --dry-run
  gauge pr_lead_time_median_h | jq -e '.readable == true and .value == 1'
  bash -c 'REVAMP_METRICS_LIB=1; source "$0"; merged_prs_json 14' "$REAL_DIR/metrics.sh" |
    jq -e 'length == 6 and all(.[]; (.body | length) == 350000)'
}

merge_count_fixture() {
  metrics_fixture
  unset REVAMP_GH_REPOS # exercise the shipped repo names
  export REVAMP_NOW_EPOCH=1798891200 TZ=America/Los_Angeles # 2027-01-02 12:00 UTC
  export REVAMP_GAUGES="$(shipped_gauge prs_merged_14d)
$(shipped_gauge prs_merged_7d)"
  stub gh <<'SH'
printf '%s\n' "$*" >>"$FIX/merge-reads"
if [ "$1 $2" = 'pr list' ]; then
  if [ "$8" = 'merged:>=2026-12-19' ]; then
    jq -nc '[range(1; 1001) | {number: .}]'
  else
    echo 'HTTP 504' >&2; exit 1
  fi
  exit
fi
[ "$# $1 $2 $3 $4 $5 $6 $7 $9 ${10}" = '10 api --method GET search/issues -f per_page=1 -f --jq {incomplete_results,total_count}' ] || exit 1
case "$8" in
  'q=repo:fyodoriv/agentbrew is:pr is:merged merged:>=2026-12-19') count=600 ;;
  'q=repo:fyodoriv/dotfiles is:pr is:merged merged:>=2026-12-19') count=250 ;;
  'q=repo:fyodoriv/careerbrew is:pr is:merged merged:>=2026-12-19') count=1500 ;;
  'q=repo:tasksmd/tasks.md is:pr is:merged merged:>=2026-12-19') count=20 ;;
  'q=repo:fyodoriv/agentbrew is:pr is:merged merged:>=2026-12-26') count=300 ;;
  'q=repo:fyodoriv/dotfiles is:pr is:merged merged:>=2026-12-26') count=120 ;;
  'q=repo:fyodoriv/careerbrew is:pr is:merged merged:>=2026-12-26') count=800 ;;
  'q=repo:tasksmd/tasks.md is:pr is:merged merged:>=2026-12-26') count=0 ;;
  *) exit 1 ;;
esac
if [ "$count" -eq 20 ]; then
  [ "${COUNT_FAIL:-0}" = 0 ] || exit 1
  if [ -n "${COUNT_REPLY:-}" ]; then printf '%s\n' "$COUNT_REPLY"; exit; fi
fi
jq -nc --argjson n "$count" '{incomplete_results:false,total_count:$n}'
SH
}

@test "merge count gauges: both windows read every repo without PR detail" {
  merge_count_fixture
  run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge prs_merged_14d | jq -e '.readable and .value == 2370'
  gauge prs_merged_7d | jq -e '.readable and .value == 1220'
  [ "$(wc -l <"$T/merge-reads")" -eq 8 ]
  [ "$(sort -u "$T/merge-reads" | wc -l)" -eq 8 ]
  [ "$(grep -c '^api --method GET search/issues ' "$T/merge-reads")" -eq 8 ]
}

@test "merge count gauges: incomplete or invalid totals and failed repo reads withhold the sum" {
  merge_count_fixture
  for reply in '{"incomplete_results":true,"total_count":20}' '{"total_count":20}' \
    '{"incomplete_results":false,"total_count":null}' '{"incomplete_results":false,"total_count":-1}' \
    '{"incomplete_results":false,"total_count":1.5}' '{"incomplete_results":false,"total_count":"20"}' \
    $'{"incomplete_results":false,"total_count":20}\n{"incomplete_results":false,"total_count":20}' '{"incomplete_results":'; do
    COUNT_REPLY="$reply" run_metrics --dry-run
    [ "$status" -eq 0 ]
    gauge prs_merged_14d | jq -e '(.readable | not) and (has("value") | not)'
    gauge prs_merged_7d | jq -e '.readable and .value == 1220'
  done
  COUNT_FAIL=1 run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge prs_merged_14d | jq -e '(.readable | not) and (has("value") | not)'
  gauge prs_merged_7d | jq -e '.readable and .value == 1220'
}

gh_store_fixture() { # n merged PRs in $T/gh-prs.json; gh logs each call to $T/gh-calls; the default 10-minute reuse is on
  metrics_fixture
  unset REVAMP_GH_CACHE_TTL
  prepare_gh_merge_timestamps
  stub_gh_prs <<'SH'
echo "$1 $2" >>"$FIX/gh-calls"
case "$1 $2" in
  "pr list") cat "$FIX/gh-prs.json" ;;
  "api --method") fixture_pr_count ;;
  "api graphql") exec node "$FIX/gh-merge-timestamps.cjs" "$@" ;;
  "run list") cat "$FIX/gh-runs.json" ;;
  "repo view") echo main ;;
  *) exit 1 ;;
esac
SH
  set_prs "${1:-2}"
  jq -n '[{conclusion: "success", status: "completed"}]' >"$T/gh-runs.json"
  export REVAMP_GAUGES='prs_merged_14d|S05|prs|up|1
prs_merged_7d|health|prs|up|0
pr_lead_time_median_h|health|hours|down|24
main_ci_success_pct|health|pct|up|95'
}
set_prs() { # n -> gh returns n merged PRs, each with a lead time of n hours
  jq -n --argjson n "$1" '[range(1; $n+1) | {number: ., body: "", createdAt: "2026-12-01T00:00:00Z", mergedAt: "2026-12-01T0\($n):00:00Z",
    closingIssuesReferences: [], comments: [], headRefOid: "abc1234", statusCheckRollup: []}]' >"$T/gh-prs.json"
}
gh_reads() { wc -l <"$T/gh-calls" 2>/dev/null | tr -d ' '; }
gh_kept() { find "$T/home/.cache/revamp/gh" -type f 2>/dev/null | wc -l | tr -d ' '; }
gauge_values() { jq -c -s '[.[] | select(.event == "revamp.gauge") | .properties | {name, value, readable, success_met}]' "$M/events.jsonl"; }

@test "GitHub read store: a second dry run inside 10 minutes reads nothing from GitHub and gives the same values" {
  gh_store_fixture 2
  run_metrics --dry-run
  [ "$status" -eq 0 ]; [[ "$output" != *"GitHub reads reuse an answer"* ]]
  [ "$(gh_reads)" -eq 5 ] # two counts, one timestamp page, the default branch and its CI runs
  local first; first="$(gauge_values)"
  gauge prs_merged_14d | jq -e '.readable == true and .value == 2'
  gauge main_ci_success_pct | jq -e '.readable == true and .value == 100'
  # GitHub now has 3 PRs and a failed run; 9 minutes 59 seconds later the kept reads still answer
  set_prs 3
  jq -n '[{conclusion: "failure", status: "completed"}]' >"$T/gh-runs.json"
  REVAMP_NOW_EPOCH=$((REVAMP_NOW_EPOCH + 599)) run_metrics --dry-run
  [ "$status" -eq 0 ]; [[ "$output" == *"5 GitHub reads reuse an answer under 600 s old"* ]]
  [ "$(gh_reads)" -eq 5 ]
  [ "$(gauge_values)" = "$first" ]
  # at 10 minutes the reads are too old: GitHub is read again
  REVAMP_NOW_EPOCH=$((REVAMP_NOW_EPOCH + 600)) run_metrics --dry-run
  [ "$status" -eq 0 ]; [[ "$output" != *"GitHub reads reuse an answer"* ]]
  [ "$(gh_reads)" -eq 10 ]
  gauge prs_merged_14d | jq -e '.readable == true and .value == 3'
  gauge pr_lead_time_median_h | jq -e '.readable == true and .value == 3'
  gauge main_ci_success_pct | jq -e '.readable == true and .value == 0'
}

@test "GitHub read store: a send always reads GitHub again, and the next dry run reuses what the send read" {
  gh_store_fixture 2
  run_metrics --dry-run
  [ "$(gh_reads)" -eq 5 ]
  set_prs 3
  run_metrics
  [ "$status" -eq 0 ]; [[ "$output" == *"sent "*" events (HTTP 200)"* ]]; [[ "$output" != *"GitHub reads reuse an answer"* ]]
  [ "$(gh_reads)" -eq 10 ]
  jq -e '[.batch[] | select(.properties.name == "prs_merged_14d")][0].properties.value == 3' "$FIX/curl.body"
  set_prs 4
  run_metrics --dry-run
  [ "$(gh_reads)" -eq 10 ]
  gauge prs_merged_14d | jq -e '.readable == true and .value == 3'
}

@test "GitHub read store: other repos, another page limit, a later start day, a future stamp or a broken file all read GitHub again" {
  gh_store_fixture 2
  export REVAMP_GAUGES="$(shipped_gauge pr_lead_time_median_h)"
  local f
  run_metrics --dry-run
  [ "$(gh_reads)" -eq 1 ]
  # a second repo is a new question; the first repo's kept read still answers
  set_prs 3
  REVAMP_GH_REPOS="fixture/one fixture/two" run_metrics --dry-run
  [ "$(gh_reads)" -eq 2 ]; gauge pr_lead_time_median_h | jq -e '.value == 3'
  set_prs 4
  REVAMP_GH_LIMIT=50 run_metrics --dry-run
  [ "$(gh_reads)" -eq 3 ]; gauge pr_lead_time_median_h | jq -e '.value == 4'
  # the same question again is reused
  set_prs 5
  REVAMP_GH_LIMIT=50 run_metrics --dry-run
  [ "$(gh_reads)" -eq 3 ]; gauge pr_lead_time_median_h | jq -e '.value == 4'
  # a read stamped after "now" is not trusted
  REVAMP_GH_LIMIT=50 REVAMP_NOW_EPOCH=$((REVAMP_NOW_EPOCH - 1)) run_metrics --dry-run
  [ "$(gh_reads)" -eq 4 ]; gauge pr_lead_time_median_h | jq -e '.value == 5'
  # a day later the window starts a day later: a new question, whatever the old files say
  set_prs 6
  for f in "$T"/home/.cache/revamp/gh/*.json; do
    jq --argjson now "$((REVAMP_NOW_EPOCH + 86400 - 5))" '.fetched = $now' "$f" >"$T/p" && mv "$T/p" "$f"
  done
  REVAMP_GH_LIMIT=50 REVAMP_NOW_EPOCH=$((REVAMP_NOW_EPOCH + 86400)) run_metrics --dry-run
  [ "$(gh_reads)" -eq 5 ]; gauge pr_lead_time_median_h | jq -e '.value == 6'
  # a cut-off file, or a file kept for another question, is no answer
  set_prs 7
  for f in "$T"/home/.cache/revamp/gh/*.json; do printf '{"key":' >"$f"; done
  REVAMP_GH_LIMIT=50 REVAMP_NOW_EPOCH=$((REVAMP_NOW_EPOCH + 86400)) run_metrics --dry-run
  [ "$(gh_reads)" -eq 6 ]; gauge pr_lead_time_median_h | jq -e '.value == 7'
  set_prs 8
  for f in "$T"/home/.cache/revamp/gh/*.json; do
    jq '.key = "pr list of another repo"' "$f" >"$T/p" 2>/dev/null && mv "$T/p" "$f" || true
  done
  REVAMP_GH_LIMIT=50 REVAMP_NOW_EPOCH=$((REVAMP_NOW_EPOCH + 86400)) run_metrics --dry-run
  [ "$(gh_reads)" -eq 7 ]; gauge pr_lead_time_median_h | jq -e '.value == 8'
}

@test "GitHub read store: a failed read is never kept, a cut-off page stays unreadable, files are owner-only, and TTL 0 or a bad TTL keeps and reuses nothing" {
  gh_store_fixture 2
  export REVAMP_GAUGES="$(shipped_gauge pr_lead_time_median_h)"
  local store="$T/home/.cache/revamp/gh" mode f
  # TTL 0 and a TTL that is no number keep nothing
  REVAMP_GH_CACHE_TTL=0 run_metrics --dry-run
  gauge pr_lead_time_median_h | jq -e '.value == 2'
  REVAMP_GH_CACHE_TTL=ten run_metrics --dry-run
  gauge pr_lead_time_median_h | jq -e '.value == 2'
  [ "$(gh_kept)" -eq 0 ]
  # a failed read is not kept
  stub gh <<<'echo "$1 $2" >>"$FIX/gh-calls"; echo "[]"; exit 1'
  run_metrics --dry-run
  gauge pr_lead_time_median_h | jq -e '.readable == false'
  [ "$(gh_kept)" -eq 0 ]
  gh_store_fixture 2; export REVAMP_GAUGES="$(shipped_gauge pr_lead_time_median_h)"
  # A truncated response with a missing row fails even if the cached response is reused.
  GH_TIMESTAMP_MODE=short-first run_metrics --dry-run
  gauge pr_lead_time_median_h | jq -e '.readable == false'
  run_metrics --dry-run
  [[ "$output" == *"1 GitHub reads reuse an answer"* ]]
  gauge pr_lead_time_median_h | jq -e '.readable == false'
  rm -rf "$store"
  run_metrics --dry-run
  [ "$(gh_kept)" -eq 1 ] # one file per read, and no temp file left behind
  [ -z "$(find "$store" -name '.new.*')" ]
  mode="$(stat -c %a "$store" 2>/dev/null || stat -f %Lp "$store")"; [ "$mode" = 700 ]
  for f in "$store"/*.json; do mode="$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f")"; [ "$mode" = 600 ]; done
  # a kept read is there, but TTL 0 and a bad TTL both read GitHub
  set_prs 3
  REVAMP_GH_CACHE_TTL=0 run_metrics --dry-run
  gauge pr_lead_time_median_h | jq -e '.value == 3'
  REVAMP_GH_CACHE_TTL=ten run_metrics --dry-run
  gauge pr_lead_time_median_h | jq -e '.value == 3'
  [[ "$output" != *"GitHub reads reuse an answer"* ]]
  # gh down after a good run: the kept read answers a dry run, a send stays unreadable
  stub gh <<<'exit 1'
  run_metrics --dry-run
  gauge pr_lead_time_median_h | jq -e '.readable == true and .value == 2'
  run_metrics
  jq -e '[.batch[] | select(.properties.name == "pr_lead_time_median_h")][0].properties.readable == false' "$FIX/curl.body"
}

gh_limit_fixture() { # Refuse Search $1 times and GraphQL ${2:-0} times.
  # Record actual retry delays without sleeping.
  gh_store_fixture 2
  echo "$1" >"$T/search-refusals"
  echo "${2:-0}" >"$T/graphql-refusals"
  rm -f "$T/slept" "$T/gh-calls" "$T/gh-budget-calls"
  stub_gh_prs <<'SH'
echo "$1 $2" >>"$FIX/gh-calls"
case "$1 $2" in
  "api graphql"|"api --method")
    if [ "$2" = --method ]; then refusals="$FIX/search-refusals"; else refusals="$FIX/graphql-refusals"; fi
    n="$(cat "$refusals")"
    if [ "$n" -gt 0 ]; then
      echo $((n - 1)) >"$refusals"
      echo "${GH_REFUSAL:-API rate limit exceeded}" >&2; exit 1
    fi
    if [ "$2" = --method ]; then fixture_pr_count; else exec node "$FIX/gh-merge-timestamps.cjs" "$@"; fi ;;
  "run list") cat "$FIX/gh-runs.json" ;;
  "api rate_limit")
    echo "$4" >>"$FIX/gh-budget-calls"
    case "$4" in
      .resources.search.remaining) echo "${GH_SEARCH_LEFT:-30}" ;;
      .resources.graphql.remaining) echo "${GH_GRAPHQL_LEFT:-3900}" ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
SH
  stub sleep <<<'echo "$1" >>"$FIX/slept"'
}
merged_gauges_sent() { # -> readable flags of the merged-PR gauges in the last send
  jq -c '[.batch[] | select(.properties.name | IN("prs_merged_14d", "prs_merged_7d", "pr_lead_time_median_h")) | .properties.readable]' "$FIX/curl.body"
}

@test "GitHub read store: a send waits out GitHub's secondary limit on a merged-PR read and still reads every gauge (#2036)" {
  gh_limit_fixture 1
  export REVAMP_GAUGES="$(shipped_gauge prs_merged_14d)
$(shipped_gauge pr_lead_time_median_h)
$(shipped_gauge prs_merged_7d)"
  run_metrics
  [ "$status" -eq 0 ]; [[ "$output" == *"sent "*" events (HTTP 200)"* ]]
  [ "$(merged_gauges_sent)" = '[true,true,true]' ]
  jq -e '[.batch[] | select(.properties.name == "prs_merged_14d")][0].properties.value == 2' "$FIX/curl.body"
  [ "$(cat "$T/slept")" = 60 ]
  # The limit refuses every try. Repeating a refused count or list does not wait again.
  gh_limit_fixture 99 99
  export REVAMP_GAUGES="$REVAMP_GAUGES
$(shipped_gauge prs_merged_14d)
$(shipped_gauge pr_lead_time_median_h)"
  run_metrics
  [ "$status" -eq 0 ]
  [ "$(merged_gauges_sent)" = '[false,false,false,false,false]' ]
  [ "$(tr '\n' ' ' <"$T/slept")" = "60 120 240 60 120 240 " ]
  [ "$(grep -c '^api --method$' "$T/gh-calls")" -eq 4 ]
  [ "$(grep -c '^api graphql$' "$T/gh-calls")" -eq 4 ]
  # Empty primary budgets stop both retry sequences.
  gh_limit_fixture 99 99
  GH_SEARCH_LEFT=0 GH_GRAPHQL_LEFT=0 run_metrics
  [ "$(merged_gauges_sent)" = '[false,false,false]' ]
  [ ! -e "$T/slept" ]
  # a failure that is not a rate limit never waits or blocks the other reads
  gh_limit_fixture 1
  GH_REFUSAL="error connecting to api.github.com" run_metrics
  [ "$(merged_gauges_sent)" = '[false,true,true]' ]
  [ ! -e "$T/slept" ]
}

independent_limit_fixture() {
  gh_limit_fixture "$@"
  export REVAMP_GH_CACHE_TTL=0
  export REVAMP_GAUGES="$(shipped_gauge prs_merged_14d)
$(shipped_gauge pr_lead_time_median_h)
$(shipped_gauge prs_merged_7d)"
}
sent_gauge_flags() {
  jq -c '[.batch[] | select(.event == "revamp.gauge") | .properties | [.name, .readable]]' "$FIX/curl.body"
}

@test "merge count gauges: an empty Search budget leaves GraphQL readable" {
  independent_limit_fixture 99
  GH_SEARCH_LEFT=0 run_metrics
  [ "$status" -eq 0 ]
  [ "$(sent_gauge_flags)" = '[["prs_merged_14d",false],["pr_lead_time_median_h",true],["prs_merged_7d",false]]' ]
  [ "$(grep -c '^api --method$' "$T/gh-calls")" -eq 1 ]
  [ "$(grep -c '^api graphql$' "$T/gh-calls")" -eq 1 ]
  [ "$(cat "$T/gh-budget-calls")" = '.resources.search.remaining' ]
  [ ! -e "$T/slept" ]
}

@test "merge count gauges: an empty GraphQL budget leaves Search retries enabled" {
  independent_limit_fixture 1 99
  GH_GRAPHQL_LEFT=0 run_metrics
  [ "$status" -eq 0 ]
  [ "$(sent_gauge_flags)" = '[["prs_merged_14d",true],["pr_lead_time_median_h",false],["prs_merged_7d",true]]' ]
  [ "$(grep -c '^api --method$' "$T/gh-calls")" -eq 3 ]
  [ "$(grep -c '^api graphql$' "$T/gh-calls")" -eq 1 ]
  [ "$(cat "$T/gh-budget-calls")" = '.resources.search.remaining
.resources.graphql.remaining' ]
  [ "$(cat "$T/slept")" = 60 ]
}

@test "GitHub read store: files older than a day are deleted, newer ones stay" {
  gh_store_fixture 2
  export REVAMP_GAUGES='prs_merged_14d|S05|prs|up|1'
  local store="$T/home/.cache/revamp/gh"
  mkdir -p "$store"; echo '{}' >"$store/old.json"; echo '{}' >"$store/new.json"
  touch -t 202001010000 "$store/old.json"
  run_metrics --dry-run
  [ ! -e "$store/old.json" ]; [ -e "$store/new.json" ]
  [ "$(gh_kept)" -eq 2 ]
}

@test "collector evidence parity: S02 counts two evaluation files with different names in one week" {
  metrics_fixture
  commit_files "$T/apps/tooling/agentbrew" skills/run-goal/evals/a.json
  commit_files "$T/apps/tooling/agentbrew" skills/run-goal/evals/b.json
  REVAMP_GAUGES="$(shipped_gauge eval_only_commits_28d)" run_metrics --dry-run
  gauge eval_only_commits_28d | jq -e '.readable and .value == 2 and .success_met == false and .pivot_met == false'
}

@test "collector evidence parity: a clean goal in the S02 record format counts once, and a git failure is unreadable" {
  metrics_fixture
  printf '%s\n' '{"goal":"a","finished":"2026-11-01","outcome":"success","skill_edits":0}' \
    '{"goal":"b","finished":"2026-11-02","outcome":"failed","skill_edits":0}' \
    '{"goal":"c","finished":"2026-11-03","outcome":"success","skill_edits":2}' >"$REVAMP_GOAL_LOG"
  REVAMP_GAUGES='goals_zero_skill_edits_28d|S02|goals|up|1' run_metrics --dry-run
  gauge goals_zero_skill_edits_28d | jq -e '.readable == true and .value == 1'
  REVAMP_REF=no-such-ref REVAMP_GAUGES='tasks_md_files_in_tooling|S06|files|down|0
plan_files_in_repos|S19|files|down|0
eval_only_commits_28d|S02|commits|down|1' run_metrics --dry-run
  jq -e -s '[.[] | select(.event == "revamp.gauge")] | length == 3 and all(.properties.readable == false)' "$M/events.jsonl"
}

@test "pre-change baseline gate: 8 valid weeks read 8; duplicate or future weeks are unreadable; 101 of 400 reads 25.2" {
  metrics_fixture
  upkeep_fixture 100 26 0 0 25 0 0 25 0 0 25 0 0
  REVAMP_GAUGES='upkeep_baseline_weeks|S03|weeks|up|8
net_upkeep_pct_of_baseline|S04|pct|down|25' run_metrics --dry-run
  gauge upkeep_baseline_weeks | jq -e '.readable == true and .value == 8'
  gauge net_upkeep_pct_of_baseline | jq -e '.readable == true and .value == 25.2'
  upkeep_edit '.weeks[1] = .weeks[0]'
  REVAMP_GAUGES='upkeep_baseline_weeks|S03|weeks|up|8' run_metrics --dry-run
  gauge upkeep_baseline_weeks | jq -e '.readable == false'
  upkeep_fixture 100 26 0 0 25 0 0 25 0 0 25 0 0
  upkeep_edit '.weeks += [{week: "2026-W46", start: "2026-11-09", gross: 1, bot: 0, revamp: 0, self_made: 1, complete: true}]'
  REVAMP_GAUGES='upkeep_baseline_weeks|S03|weeks|up|8' run_metrics --dry-run
  gauge upkeep_baseline_weeks | jq -e '.readable == false'
}

@test "pre-change baseline gate: story S03 says the 4-week outcome waits while 8 baseline weeks exist" {
  upkeep_fixture 100 26 0 0 25 0 0 25 0 0 25 0 0
  move_cutoff 2026-11-02
  run story_S03
  [ "$status" -eq 1 ]
  [ "$(upkeep_baseline_weeks)" = 8 ]
}

# ------------------------------------------- decisions use unrounded readings
# A pass/pivot decision is computed before rounding and sent as its own field,
# so a display value at the line can no longer hide a triggered rule (#1710).

@test "rounding preserves threshold decisions: 25.09% upkeep reads 25.0 but fails the S04 success line" {
  metrics_fixture
  # baseline 2500 a week (10000 per 4 weeks); current 2509 -> 25.09%
  upkeep_fixture 2500 627 0 0 628 0 0 627 0 0 627 0 0
  REVAMP_GAUGES='net_upkeep_pct_of_baseline|S04|pct|down|25|60' run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge net_upkeep_pct_of_baseline | jq -e '.value == 25.0 and .success_met == false and .pivot_met == false'
  # exactly 25.0 keeps the documented side (at most 25.0 passes)
  upkeep_fixture 2500 625 0 0 625 0 0 625 0 0 625 0 0
  REVAMP_GAUGES='net_upkeep_pct_of_baseline|S04|pct|down|25|60' run_metrics --dry-run
  gauge net_upkeep_pct_of_baseline | jq -e '.value == 25.0 and .success_met == true'
}

@test "rounding preserves threshold decisions: 60.09% upkeep reads 60.0 but fires the S04 pivot" {
  metrics_fixture
  upkeep_fixture 2500 1502 0 0 1503 0 0 1502 0 0 1502 0 0
  REVAMP_GAUGES='net_upkeep_pct_of_baseline|S04|pct|down|25|60' run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge net_upkeep_pct_of_baseline | jq -e '.value == 60.0 and .pivot_met == true'
  # exactly 60.0 stays off the pivot side (the pivot fires strictly past 60)
  upkeep_fixture 2500 1500 0 0 1500 0 0 1500 0 0 1500 0 0
  REVAMP_GAUGES='net_upkeep_pct_of_baseline|S04|pct|down|25|60' run_metrics --dry-run
  gauge net_upkeep_pct_of_baseline | jq -e '.value == 60.0 and .pivot_met == false'
}

# gh for the change-fail-rate gauges: the default branch; the push runs of the
# --created day from $T/gh-runs.json ($T/gh-quiet.json for fixture/quiet).
stub_gh_main() {
  stub gh <<'SH'
[ -z "$GH_FAIL" ] || exit 1
day=""; prev=""; for a in "$@"; do [ "$prev" = --created ] && day="$a"; prev="$a"; done
printf '%s\n' "$*" >>"$FIX/gh.args"
case "$1 $2" in
  "repo view") echo trunk ;;
  "run list") f="$FIX/gh-runs.json"; [ "$4" != fixture/quiet ] || f="$FIX/gh-quiet.json"
    jq --arg d "$day" '[.[] | select(.createdAt | startswith($d))]' "$f" ;;
  *) exit 1 ;;
esac
SH
}
# jq program -> runs; run(n; conclusion; title) is one run of commit n, n minutes
# into the fixture's day.
main_runs() {
  jq -n --argjson now "$REVAMP_NOW_EPOCH" '
    def run($n; $c; $t): {headSha: "sha\($n)", status: "completed", conclusion: $c,
      createdAt: ($now - ($now % 86400) + $n * 60 | todate), displayTitle: $t};
    def run($n; $c): run($n; $c; "feat: change \($n) (#\($n))");'"$1" >"$T/gh-runs.json"
}
change_fail_gauges() {
  REVAMP_GAUGES="$(shipped_gauge change_fail_rate_7d_pct)
$(shipped_gauge main_breaks_7d)" run_metrics --dry-run
  [ "$status" -eq 0 ]
}

@test "change fail rate: a failed or reverted commit counts once, and one break counts once" {
  metrics_fixture; stub_gh_main
  # 1 ok, 2+3 one break, 4 ok, 5 a second break, 6 reverted by 7 and 8 reverted by 9;
  # 10 has only cancelled and skipped runs, so it has no result.
  main_runs '[run(1; "success"), run(1; "skipped"), run(2; "failure"), run(2; "failure"), run(2; "success"),
    run(3; "timed_out"), run(4; "success"), run(5; "startup_failure"), run(6; "success"),
    run(7; "success"; "Revert \"feat: change 6 (#6)\" (#7)"), run(8; "success"),
    run(9; "success"; "revert(sync): feat: change 8 (#9)"), run(10; "cancelled"), run(10; "skipped")]'
  change_fail_gauges
  # failed: 2, 3, 5, 6, 8 of 9
  gauge change_fail_rate_7d_pct | jq -e '.value == 55.5 and .success_met == false and .pivot_met == true'
  gauge main_breaks_7d | jq -e '.value == 2 and .success_met == true and .pivot_met == false'
  # both gauges share one read of the default branch
  [ "$(grep -c '^repo view' "$FIX/gh.args")" -eq 1 ]
  [ "$(grep -c -- '--branch trunk --event push' "$FIX/gh.args")" -eq 8 ]
}

@test "change fail rate: a revert of an older commit counts itself, and 1 of 19 reads 5.2 past the target" {
  metrics_fixture; stub_gh_main
  main_runs '[range(18) | run(.; "success")] + [run(18; "success"; "revert: something before the window")]'
  change_fail_gauges
  gauge change_fail_rate_7d_pct | jq -e '.value == 5.2 and .success_met == false and .pivot_met == false'
  gauge main_breaks_7d | jq -e '.value == 0'
  # exactly 5% meets the target
  main_runs '[range(19) | run(.; "success")] + [run(19; "failure")]'
  change_fail_gauges
  gauge change_fail_rate_7d_pct | jq -e '.value == 5.0 and .success_met == true'
}

@test "change fail rate: a repo with no runs on its default branch is unreadable, never 0" {
  metrics_fixture; stub_gh_main
  main_runs '[run(1; "success")]'
  echo '[]' >"$T/gh-quiet.json"
  REVAMP_GH_REPOS="fixture/one fixture/quiet" change_fail_gauges
  gauge change_fail_rate_7d_pct | jq -e '.readable == false and (has("value") | not)'
  gauge main_breaks_7d | jq -e '.readable == false and (has("value") | not)'
  GH_FAIL=1 change_fail_gauges
  gauge change_fail_rate_7d_pct | jq -e '.readable == false'
  REVAMP_GH_LIMIT=1 change_fail_gauges
  gauge change_fail_rate_7d_pct | jq -e '.readable == false'
}

@test "rounding preserves threshold decisions: a report 16 h 1 s old reads 16.0 but fails the S20 line" {
  metrics_fixture
  daily_report 2026-12-06T21:26:39Z # 16 h 1 s before STORY_NOW
  REVAMP_GAUGES='daily_report_age_h|S20|hours|down|16' run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge daily_report_age_h | jq -e '.value == 16.0 and .success_met == false'
  # exactly 16 h old keeps the documented side (at most 16 h passes)
  daily_report 2026-12-06T21:26:40Z
  REVAMP_GAUGES='daily_report_age_h|S20|hours|down|16' run_metrics --dry-run
  gauge daily_report_age_h | jq -e '.value == 16.0 and .success_met == true'
  # an unreadable gauge carries no decision fields
  rm "$T/daily.json"
  REVAMP_GAUGES='daily_report_age_h|S20|hours|down|16' run_metrics --dry-run
  gauge daily_report_age_h | jq -e '.readable == false and (has("success_met") | not) and (has("pivot_met") | not)'
}

# ------------------------------------------------------- counts keep evidence
# A count gauge must not turn malformed evidence into a healthy number, and its
# identities are repo-qualified, so the same id in two repos counts twice (#1708).

@test "counts preserve evidence and identity: a numeric issue body counts as missing fields, not a healthy 0" {
  metrics_fixture
  stub gh <<'SH'
[ "$1 $2" = "issue list" ] && { printf '[{"number":7,"body":123}]\n'; exit 0; }
exit 1
SH
  REVAMP_GAUGES='task_issues_missing_fields|S06|issues|down|0' run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge task_issues_missing_fields | jq -e '.readable == true and .value == 1'
  # the story agrees: the malformed issue is red, not silently green
  stub_tasks_md smart
  run story_S06
  [ "$status" -eq 1 ]; [[ "$output" == *"#7"* ]]
}

@test "counts preserve evidence and identity: the same issue number in two repos counts two defective issues" {
  metrics_fixture
  export REVAMP_GH_REPOS="fixture/one fixture/two"
  stub gh <<'SH'
[ "$1 $2" = "issue list" ] || exit 1
case "$4" in
  fixture/one) printf '[{"number":42,"body":""}]\n' ;;
  fixture/two) printf '[{"number":42,"body":""}]\n' ;;
  *) exit 1 ;;
esac
SH
  REVAMP_GAUGES='task_issues_missing_fields|S06|issues|down|0' run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge task_issues_missing_fields | jq -e '.readable == true and .value == 2'
}

@test "counts preserve evidence and identity: an impossible due date or a truncated decision row is unreadable" {
  metrics_fixture
  # 2026-99-99 matches a shape check but is not a calendar day: never a healthy 0 overdue
  printf 'id\tanswer\tsource\tdue\ttrigger\nD9\ty\tpending owner\t2026-99-99\t-\n' >"$REVAMP_DECISIONS"
  REVAMP_GAUGES='owner_decisions_overdue|health|decisions|down|0' run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge owner_decisions_overdue | jq -e '.readable == false and (has("value") | not)'
  # a truncated row (four fields) makes the register malformed for both counts
  printf 'id\tanswer\tsource\tdue\ttrigger\nD9\ty\tpending owner\t2027-01-01\n' >"$REVAMP_DECISIONS"
  REVAMP_GAUGES='owner_decisions_overdue|health|decisions|down|0
owner_decisions_open|health|decisions|down|0' run_metrics --dry-run
  gauge owner_decisions_overdue | jq -e '.readable == false'
  gauge owner_decisions_open | jq -e '.readable == false'
  # a valid register is unchanged: one pending decision, not overdue
  printf 'id\tanswer\tsource\tdue\ttrigger\nD9\ty\tpending owner\t2027-01-01\t-\n' >"$REVAMP_DECISIONS"
  REVAMP_GAUGES='owner_decisions_overdue|health|decisions|down|0
owner_decisions_open|health|decisions|down|0' run_metrics --dry-run
  gauge owner_decisions_overdue | jq -e '.readable == true and .value == 0'
  gauge owner_decisions_open | jq -e '.readable == true and .value == 1'
}

@test "counts preserve evidence and identity: a February 30 due date is unreadable, never overdue" {
  metrics_fixture
  # BSD date -j turns 2026-02-30 into 2026-03-02 with exit 0; it is malformed, never overdue.
  printf 'id\tanswer\tsource\tdue\ttrigger\nD9\ty\tpending owner\t2026-02-30\t-\n' >"$REVAMP_DECISIONS"
  REVAMP_GAUGES='owner_decisions_overdue|health|decisions|down|0' run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge owner_decisions_overdue | jq -e '.readable == false and (has("value") | not)'
}

@test "counts preserve evidence and identity: five copies of one parity feature count once" {
  metrics_fixture
  features
  commit_files "$T/apps/careerbrew" docs/job-search-parity.tsv
  printf 'feeds\tpass\n' >"$T/apps/careerbrew/docs/job-search-parity.tsv"
  parity 'candidate: x' '| feeds | pass |' '| FEEDS | PASS |' '|feeds|pass|' '| feeds | pass |' '| feeds | pass |' '| alerts | pass |'
  REVAMP_GAUGES='job_search_parity_pass|S16|features|up|features_listed' run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge job_search_parity_pass | jq -e '.readable == true and .value == 2'
  # An unrelated feature cannot stand in for a missing one.
  parity 'candidate: x' '| feeds | pass |' '| other | pass |' '| # fixture inventory | pass |'
  REVAMP_GAUGES='job_search_parity_pass|S16|features|up|features_listed' run_metrics --dry-run
  gauge job_search_parity_pass | jq -e '.value == 1 and .success_met == false'
}

# --------------------------------------- tripwires at unrounded boundaries
# A tripwire (a pass/pivot decision or the story) sees the unrounded value, so
# the gauge and its story agree at every boundary (#1686).

@test "tripwires compare unrounded valid evidence: a 16 h 1 s old report is red and its gauge breaches" {
  metrics_fixture
  daily_report 2026-12-06T21:26:39Z # 16 h 1 s before STORY_NOW
  run story_S20
  [ "$status" -eq 1 ]; [[ "$output" == *"16 h 0 min old"* ]]
  REVAMP_GAUGES='daily_report_age_h|S20|hours|down|16' run_metrics --dry-run
  [ "$status" -eq 0 ]
  # the display reads 16.0, on the target; the unrounded decision still breaches
  gauge daily_report_age_h | jq -e '.value == 16.0 and .success_met == false'
}

@test "tripwires compare unrounded valid evidence: a future publication is unreadable, never 0 late" {
  metrics_fixture
  daily_report 2026-12-08T13:26:40Z # 24 h in the future
  run story_S20
  [ "$status" -eq 1 ]; [[ "$output" == *"future"* ]]
  REVAMP_GAUGES='daily_report_late_7d|S20|times|down|0
daily_report_age_h|S20|hours|down|16' run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge daily_report_late_7d | jq -e '.readable == false and (has("value") | not)'
  gauge daily_report_age_h | jq -e '.readable == false'
  # complete coverage reads zero misses
  twice_daily
  REVAMP_GAUGES='daily_report_late_7d|S20|times|down|0' run_metrics --dry-run
  gauge daily_report_late_7d | jq -e '.readable == true and .value == 0'
}

stub_posthog() { # curl stub: run query -> ph-run.json, tile queries -> ph-tile.json, dashboards -> ph-dash*.json
  stub curl <<'SH'
cat >/dev/null; body=""; m=GET; url=""
while [ $# -gt 0 ]; do case "$1" in --data-binary) body="$2"; shift ;; -X) m="$2"; shift ;; http*) url="$1" ;; esac; shift; done
case "$m $url $body" in
  *"properties.run_id"*) cat "$FIX/ph-run.json" ;;
  "GET "*"/dashboards/?"*) cat "$FIX/ph-dash-list.json" 2>/dev/null || echo '{"results": [{"id": 5, "name": "Tooling revamp"}]}' ;;
  "GET "*"/dashboards/5/"*) cat "$FIX/ph-dash.json" ;;
  "GET "*"/insights/"*) cat "$FIX/ph-insights.json" ;;
  "PATCH "*'{"deleted": true}'*) cat "$FIX/ph-delete.json" 2>/dev/null || echo '{"id": 1}' ;;
  "PATCH "*|"POST "*"/insights/"*) echo '{"id": 2}' ;;
  *) cat "$FIX/ph-tile.json" ;;
esac
SH
}
all_run_ids() { # every gauge name and story id the run must hold, as HogQL rows
  { sed -n "/^GAUGES='/,/'\$/p" "$REAL_DIR/metrics.sh" | sed "s/^GAUGES='//; s/'\$//" | cut -d'|' -f1
    sed -n 's/^| \(S[0-9][0-9]*\) |.*/\1/p' "$REAL_DIR/STORIES.md"; } | jq -R . | jq -s 'map([.])'
}
posthog_run() { # suite revision: a local send record for r123 and the same rows in PostHog; the saved dashboard matches
  export REVAMP_LAST_SENT="$T/sent.jsonl"
  all_run_ids | jq -c --arg rev "$1" '.[] | .[0] | {properties: ({run_id: "r123", suite_rev: $rev} + (if test("^S[0-9]+$") then {story: ., status: "green"} else {name: ., value: 1, readable: true} end))}' >"$T/sent.jsonl"
  jq -s '{results: [.[].properties | if has("story") then [.story, null, null, .status, .suite_rev] else [.name, "1", "true", null, .suite_rev] end]}' "$T/sent.jsonl" >"$T/ph-run.json"
  bash "$REAL_DIR/posthog-dashboard.sh" tiles | jq '{tiles: [.tiles[] | {insight: {name, query}}]}' >"$T/ph-dash.json"
}

@test "gauge regression: dashboard finds the send copy beside either sync path" {
  metrics_fixture; stub_posthog
  printf -v POSTHOG_PERSONAL_KEY 'phx_%020d' 0
  export POSTHOG_PERSONAL_KEY REVAMP_POSTHOG_API=http://127.0.0.1:1
  [ "$(command -v curl)" = "$T/bin/curl" ]
  echo '{"results": [[1]], "columns": ["n"]}' >"$T/ph-tile.json"
  posthog_run abc1234
  mkdir -p "$T/custom-state" "$REVAMP_HOME/.local/state/revamp" "$T/fallback-home"
  mv "$REVAMP_LAST_SENT" "$T/custom-state/metrics-last-sent.jsonl"
  unset REVAMP_LAST_SENT
  export REVAMP_LAST_SYNC="$T/custom-state/sync-receipt"
  echo 123 >"$REVAMP_LAST_SYNC"

  run env HOME="$T/fallback-home" bash "$REAL_DIR/posthog-dashboard.sh" check
  [ "$status" -eq 0 ]; [[ "$output" == *"run r123: all"* ]]

  mv "$T/custom-state/metrics-last-sent.jsonl" "$REVAMP_HOME/.local/state/revamp/"
  mv "$REVAMP_LAST_SYNC" "$REVAMP_HOME/.local/state/revamp/metrics-last-sync"
  unset REVAMP_LAST_SYNC
  run env HOME="$T/fallback-home" bash "$REAL_DIR/posthog-dashboard.sh" check
  [ "$status" -eq 0 ]; [[ "$output" == *"run r123: all"* ]]
}

@test "dashboard run verification: check exits 4 on an error, an empty result or a missing gauge, and 0 on a full run" {
  metrics_fixture; stub_posthog
  export POSTHOG_PERSONAL_KEY=phx_testkeyabcdefghijklmnopqrstu
  echo '{"results": [[1]], "columns": ["n"]}' >"$T/ph-tile.json"
  posthog_run abc1234
  run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
  [ "$status" -eq 0 ]; [[ "$output" == *"run r123: all"* ]]
  jq -c 'select(.properties.name != "stories_green")' "$T/sent.jsonl" >"$T/s2" && mv "$T/s2" "$T/sent.jsonl"
  jq '.results |= map(select(.[0] != "stories_green"))' "$T/ph-run.json" >"$T/r2" && mv "$T/r2" "$T/ph-run.json"
  run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
  [ "$status" -eq 4 ]; [[ "$output" == *"missing in the send: stories_green"* ]]
  posthog_run abc1234
  echo '{"results": [], "columns": ["n"]}' >"$T/ph-tile.json"
  run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
  [ "$status" -eq 4 ]
  echo '{"detail": "unavailable"}' >"$T/ph-tile.json"
  run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
  [ "$status" -eq 4 ]; [[ "$output" == *"error: unavailable"* ]]
  run bash "$REAL_DIR/posthog-dashboard.sh" check --run latest
  [ "$status" -eq 4 ]
  [[ "$output" != *testkeyabcdef* ]]
}

@test "dashboard: agent hours per merge fails verification when the checked run is unreadable" {
  metrics_fixture; stub_posthog
  export POSTHOG_PERSONAL_KEY=phx_testkeyabcdefghijklmnopqrstu
  echo '{"results": [[1]], "columns": ["n"]}' >"$T/ph-tile.json"
  posthog_run abc1234
  jq -c 'if .properties.name == "agent_hours_per_merge_7d" then
    .properties |= (del(.value) | .readable = false) else . end' "$T/sent.jsonl" >"$T/s2"
  mv "$T/s2" "$T/sent.jsonl"
  jq '.results |= map(if .[0] == "agent_hours_per_merge_7d" then .[1] = null | .[2] = "false" else . end)' "$T/ph-run.json" >"$T/r2"
  mv "$T/r2" "$T/ph-run.json"

  run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
  [ "$status" -eq 4 ]
  [[ "$output" == *"agent_hours_per_merge_7d is unreadable"* ]]
}

@test "PostHog verifies clean run contents" {
  metrics_fixture; stub_posthog
  export POSTHOG_PERSONAL_KEY=phx_testkeyabcdefghijklmnopqrstu
  echo '{"results": [[1]], "columns": ["n"]}' >"$T/ph-tile.json"
  posthog_run abc1234
  run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
  [ "$status" -eq 0 ]; [[ "$output" == *"tiles match"* ]]
  # PostHog returns a whole number as 6.0 for a gauge that was sent as 6
  jq -c 'if .properties.name == "stories_green" then .properties.value = 6 else . end' "$T/sent.jsonl" >"$T/s2" && mv "$T/s2" "$T/sent.jsonl"
  jq '.results |= map(if .[0] == "stories_green" then .[1] = "6.0" else . end)' "$T/ph-run.json" >"$T/r2" && mv "$T/r2" "$T/ph-run.json"
  run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
  [ "$status" -eq 0 ]
  posthog_run abc1234
  # a value in PostHog that differs from what was sent
  jq '.results |= map(if .[0] == "stories_green" then .[1] = "9" else . end)' "$T/ph-run.json" >"$T/r2" && mv "$T/r2" "$T/ph-run.json"
  run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
  [ "$status" -eq 4 ]; [[ "$output" == *"PostHog differs from what was sent"* ]]
  # a readable gauge with a null value
  posthog_run abc1234
  jq '.results |= map(if .[0] == "stories_green" then .[1] = null else . end)' "$T/ph-run.json" >"$T/r2" && mv "$T/r2" "$T/ph-run.json"
  run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
  [ "$status" -eq 4 ]; [[ "$output" == *"differs"* ]]
  # a dirty, unknown or missing revision
  for rev in abc1234-dirty unknown ""; do
    posthog_run "$rev"
    run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
    [ "$status" -eq 4 ]; [[ "$output" == *"dirty or unknown"* ]]
  done
  # no local record of the send
  posthog_run abc1234; rm "$T/sent.jsonl"
  run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
  [ "$status" -eq 4 ]; [[ "$output" == *"no local record"* ]]
  # the saved dashboard lacks a tile, or holds a changed query
  posthog_run abc1234; jq '.tiles |= .[1:]' "$T/ph-dash.json" >"$T/d2" && mv "$T/d2" "$T/ph-dash.json"
  run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
  [ "$status" -eq 4 ]; [[ "$output" == *"missing or changed"* ]]
  posthog_run abc1234; jq '.tiles[0].insight.query.source.query = "SELECT 1"' "$T/ph-dash.json" >"$T/d2" && mv "$T/d2" "$T/ph-dash.json"
  run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
  [ "$status" -eq 4 ]
  # apply: a stale tile the API refuses to delete fails the run
  bash "$REAL_DIR/posthog-dashboard.sh" tiles | jq '{results: ([.tiles[] | {name}] + [{name: "Revamp old tile"}] | to_entries | map(.value + {id: (.key + 1), dashboards: [5]}))}' >"$T/ph-insights.json"
  run bash "$REAL_DIR/posthog-dashboard.sh" apply
  [ "$status" -eq 0 ]; [[ "$output" == *"deleted old tile"* ]]
  echo '{"detail": "forbidden"}' >"$T/ph-delete.json"
  run bash "$REAL_DIR/posthog-dashboard.sh" apply
  [ "$status" -eq 3 ]; [[ "$output" == *"stale tiles are still on the dashboard"* ]]
  [[ "$output" != *testkeyabcdef* ]]
}

@test "dashboard targets match decision rules: explicit target labels still resolve for S16 and S10" {
  metrics_fixture
  export REVAMP_GAUGES='job_search_parity_pass|S16|features|up|features_listed
claude_hook_commands_native|S10|commands|up|hook_total
claude_hook_commands|S10|commands|down|count_only
open_task_issues|S06|issues|down|trend_down
launchagents_installed|S13|plists|down|trend_down
commits_7d_human|health|commits|down|trend_down
prs_merged_7d|health|prs|up|trend_flat_or_up
owner_decisions_open|health|decisions|down|count_only'
  # S16: the target is every feature in the inventory. S10: the target is the hook total.
  printf '# inventory\nfeeds\nalerts\nowner criteria\n' >"$T/features.txt"
  parity 'candidate: x' '| feeds | pass |' '| alerts | pass |'
  mkdir -p "$T/home/.claude"
  hooks_cfg '{"hooks":{"PreToolUse":[{"hooks":[
    {"command":"agentbrew-hook run-dotfiles a"},
    {"command":"bash ~/.claude/codeassist/hooks-scripts/b.sh"},
    {"command":"bash ~/.claude/codeassist/hooks-scripts/c.sh"},
    {"command":"echo agentbrew-hook"},
    {"command":"~/.config/dotfiles/hooks/require-heavy-run.sh"}
  ]}]}}'
  REVAMP_JOB_FEATURES="$T/features.txt" run_metrics --dry-run
  [ "$status" -eq 0 ]
  gauge job_search_parity_pass | jq -e '.value == 2 and .target == 3 and .success_met == false'
  gauge claude_hook_commands_native | jq -e '.value == 1 and .target == 4 and .success_met == false'
  # A relative rule has no single number: it is sent as a labelled token, with no pass flag.
  gauge claude_hook_commands | jq -e '.value == 4 and .target == "count_only" and (has("success_met") | not)'
  local g
  for g in open_task_issues launchagents_installed commits_7d_human; do
    gauge "$g" | jq -e '.target == "trend_down" and (has("success_met") | not)' || { echo "$g: $(gauge "$g")"; false; }
  done
  gauge prs_merged_7d | jq -e '.target == "trend_flat_or_up" and (has("success_met") | not)'
  gauge owner_decisions_open | jq -e '.target == "count_only" and (has("success_met") | not)'
  # all native, all at parity: both targets are met
  printf '{"hooks":{"PreToolUse":[{"hooks":[{"command":"agentbrew-hook run a"},{"command":"agentbrew-hook run b"}]}]}}\n' >"$T/home/.claude/settings.json"
  parity 'candidate: x' '| feeds | pass |' '| alerts | pass |' '| owner criteria | pass |'
  REVAMP_JOB_FEATURES="$T/features.txt" run_metrics --dry-run
  gauge job_search_parity_pass | jq -e '.value == 3 and .target == 3 and .success_met == true'
  gauge claude_hook_commands_native | jq -e '.value == 2 and .target == 2 and .success_met == true'
  # A target that cannot be read keeps its label; it is never sent as 0.
  REVAMP_JOB_FEATURES="$T/none.txt" run_metrics --dry-run
  gauge job_search_parity_pass | jq -e '.value == 3 and .target == "features_listed" and (has("success_met") | not)'
}

@test "dashboard targets match decision rules: each health tile shows its written rule, not a bare number" {
  run bash "$REAL_DIR/posthog-dashboard.sh" tiles
  [ "$status" -eq 0 ]
  jq -e '[.tiles[] | select(.name | startswith("Revamp health:")) | .description | select(test("Healthy: .+") | not)] | length == 0' <<<"$output"
  jq -e '[.tiles[] | select(.name == "Revamp health: CI runner minutes per merged PR") | .description
    | test("Healthy: ≤ 739.*Pivot: > 923") and (test("target 0") | not)] == [true]' <<<"$output"
  jq -e '[.tiles[] | select(.description | test("target 0"))] | length == 0' <<<"$output"
  # the table tile names the column for what it holds: a numeric target
  jq -e '[.tiles[] | select(.name == "Revamp: latest value per gauge") | .description | test("numeric target")] == [true]' <<<"$output"
  # a health gauge with no row in METRICS.md shows as a missing rule, not a silent pass
  mkdir -p "$T/d"; cp "$REAL_DIR"/{metrics.sh,posthog-dashboard.sh,STORIES.md} "$T/d/"
  grep -v '^| `ci_runner_min_per_merge_7d` |' "$REAL_DIR/METRICS.md" >"$T/d/METRICS.md"
  run bash "$T/d/posthog-dashboard.sh" tiles
  [ "$status" -eq 0 ]
  jq -e '[.tiles[] | select(.name == "Revamp health: CI runner minutes per merged PR") | .description | test("Healthy: \\?\\.")] == [true]' <<<"$output"
}

@test "PostHog check: remote revision matches every sent row" {
  metrics_fixture; stub_posthog
  export POSTHOG_PERSONAL_KEY=phx_testkeyabcdefghijklmnopqrstu
  echo '{"results": [[1]], "columns": ["n"]}' >"$T/ph-tile.json"
  posthog_run abc1234
  run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
  [ "$status" -eq 0 ]; [[ "$output" != *"PostHog suite revision"* ]]
  # every tile and value matches, but PostHog holds a dirty, missing, mixed or different revision
  local case
  for case in '.[4] = "deadbee-dirty"' '.[4] = null' 'del(.[4])' '.[4] = "deadbee"'; do
    posthog_run abc1234
    jq '.results |= map('"$case"')' "$T/ph-run.json" >"$T/r2" && mv "$T/r2" "$T/ph-run.json"
    run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
    [ "$status" -eq 4 ]; [[ "$output" == *"PostHog suite revision"*"differs from the sent 'abc1234'"* ]]
    [[ "$output" == *"run r123: all"*"match PostHog"* ]]
  done
  posthog_run abc1234
  jq '.results |= (.[0][4] = "deadbee")' "$T/ph-run.json" >"$T/r2" && mv "$T/r2" "$T/ph-run.json"
  run bash "$REAL_DIR/posthog-dashboard.sh" check --run r123
  [ "$status" -eq 4 ]; [[ "$output" == *"'abc1234,deadbee' differs"* ]]
  [[ "$output" != *testkeyabcdef* ]]
}

@test "dashboard run verification: the goal tile shows every story as its target" {
  run bash "$REAL_DIR/posthog-dashboard.sh" tiles
  [ "$status" -eq 0 ]
  local n; n="$(grep -cE '^\| S[0-9]+ \|' "$REAL_DIR/STORIES.md")"
  jq -e --argjson n "$n" '.tiles[0].query.chartSettings.goalLines[0].value == $n' <<<"$output"
  diff <(jq -S . <<<"$output") <(jq -S . "$REAL_DIR/posthog-tiles.json")
}

@test "metrics: apps on issues counts only apps with no TASKS.md and the issues backend" {
  metrics_fixture
  app_on_issues app1
  REVAMP_GAUGES='apps_on_issues|S07|apps|up|3' run_metrics --dry-run
  jq -e -s '[.[] | select(.properties.name == "apps_on_issues")][0].properties | .value == 1' "$M/events.jsonl"
  commit_files "$T/apps/app1" TASKS.md
  publish_app "$T/apps/app1"
  REVAMP_GAUGES='apps_on_issues|S07|apps|up|3' run_metrics --dry-run
  jq -e -s '[.[] | select(.properties.name == "apps_on_issues")][0].properties | .value == 0' "$M/events.jsonl"
}

@test "metrics: readiness gauges read their receipts, and are unreadable without them" {
  metrics_fixture
  daily_report 2026-12-07T01:26:40Z; agent_matrix 2026-11-30; restore_receipt 2026-11-27
  REVAMP_GAUGES='daily_report_age_h|S20|hours|down|24
agent_envs_passing|S22|agents|up|6
restore_rehearsal_age_days|S23|days|down|30' run_metrics --dry-run
  [ "$status" -eq 0 ]
  jq -e -s 'map(select(.event == "revamp.gauge") | {(.properties.name): .properties.value}) | add
    | .daily_report_age_h == 12 and .agent_envs_passing == 6 and .restore_rehearsal_age_days == 10' "$M/events.jsonl"
  rm "$T/daily.json" "$T/restore.tsv"
  REVAMP_GAUGES='daily_report_age_h|S20|hours|down|24
restore_rehearsal_age_days|S23|days|down|30' run_metrics --dry-run
  jq -e -s '[.[] | select(.event == "revamp.gauge")] | all(.properties.readable == false)' "$M/events.jsonl"
}

@test "metrics: stories_green counts green rows of the results file" {
  metrics_fixture
  sed -i.bak '2s/\tred\t/\tgreen\t/; 3s/\tred\t/\tgreen\t/' "$M/last-run.tsv"
  run_metrics --dry-run
  [ "$status" -eq 0 ]
  jq -e -s --argjson n "$(grep -cE '^\| S[0-9]+ \|' "$REAL_DIR/STORIES.md")" '[.[] | select(.properties.name == "stories_green")][0].properties | .value == 2 and .target == $n and .story == "all"' "$M/events.jsonl"
}

@test "metrics: run.sh reasons are never sent (they can hold paths)" {
  metrics_fixture
  run_metrics
  [ "$status" -eq 0 ]
  run grep -q 'secret reason' "$FIX/curl.body"
  [ "$status" -eq 1 ]
  run grep -q 'apps/private' "$FIX/curl.body"
  [ "$status" -eq 1 ]
  run grep -q 'secret reason' "$M/events.jsonl"
  [ "$status" -eq 1 ]
}

@test "metrics: privacy check drops an event with a path in a property and sends nothing" {
  metrics_fixture
  printf 'S01\t/Users/someone/private\tx\n' >>"$M/last-run.tsv"
  run_metrics
  [ "$status" -eq 5 ]; [[ "$output" == *"privacy check dropped 1 event"* ]]
  [ ! -e "$FIX/curl.body" ]; [ ! -e "$M/last-sync" ]
}

@test "metrics: privacy check drops a story id that is a path or holds spaces and sends nothing" {
  local bad
  for bad in '~/apps/x' 'S01 owner name'; do
    metrics_fixture
    printf '%s\tred\tx\n' "$bad" >>"$M/last-run.tsv"
    run_metrics
    [ "$status" -eq 5 ] || { echo "story '$bad' exit $status: $output"; return 1; }
    [[ "$output" == *"privacy check dropped 1 event"* ]] || { echo "story '$bad': $output"; return 1; }
    [ ! -e "$FIX/curl.body" ]; [ ! -e "$M/last-sync" ]
    # The bad row is the one dropped: no kept event carries it.
    if grep -qF -- "$bad" "$M/events.jsonl"; then echo "story '$bad' was kept"; return 1; fi
  done
}

@test "metrics: privacy check drops a gauge name with spaces" {
  metrics_fixture
  REVAMP_GAUGES='tasks_md_files_in_tooling|S06 owner name|files|down|0' run_metrics
  [ "$status" -eq 5 ]; [ ! -e "$FIX/curl.body" ]
}

@test "metrics: consent yes, key and no sink policy sends one batch and records the sync time" {
  metrics_fixture
  run_metrics
  [ "$status" -eq 0 ]; [[ "$output" == *"sent "*" events (HTTP 200)"* ]]
  local stories gauges
  stories="$(grep -cE '^\| S[0-9]+ \|' "$REAL_DIR/STORIES.md")"
  gauges="$(sed -n "/^GAUGES='/,/'\$/p" "$REAL_DIR/metrics.sh" | grep -c '|')"
  jq -e --argjson n "$((stories + gauges))" '(.api_key | startswith("phc_")) and (.batch | length) == $n' "$FIX/curl.body"
  # Every story event carries its status and a matching green flag (the fixture marks every story red).
  jq -e '[.batch[] | select(.event == "revamp.story")] | length > 0 and all(.[]; .properties.status == "red" and .properties.green == false)' "$FIX/curl.body"
  [ "$(cat "$M/last-sync")" = 1796650000 ]
}

@test "metrics: a green row is sent as status green with green=true" {
  metrics_fixture
  sed -i.bak '2s/\tred\t/\tgreen\t/' "$M/last-run.tsv"
  run_metrics --dry-run
  [ "$status" -eq 0 ]
  jq -e -s '[.[] | select(.event == "revamp.story")] | (map(select(.properties.green)) | length == 1) and all(.[]; .properties.green == (.properties.status == "green"))' "$M/events.jsonl"
}

@test "metrics: consent other than the exact string yes is not sent" {
  metrics_fixture
  local c
  for c in '{"consent":"Yes"}' '{"consent":true}' '{}' '{"consent":"yes"' '{"consent":"no"}'; do
    rm -f "$FIX/curl.body"
    printf '%s\n' "$c" >"$M/logs/telemetry.json"
    run_metrics
    [ "$status" -eq 0 ] || { echo "consent $c exit $status"; return 1; }
    [[ "$output" == *"not sent: agentbrew telemetry consent is not yes"* ]] || { echo "consent $c: $output"; return 1; }
    [ ! -e "$FIX/curl.body" ]
  done
}

@test "metrics: project key length boundary, empty and missing key file" {
  metrics_fixture
  printf 'phc_%s\n' "$(printf 'a%.0s' $(seq 19))" >"$M/key.txt"
  run_metrics; [[ "$output" == *"not sent: no PostHog project key"* ]]; [ ! -e "$FIX/curl.body" ]
  : >"$M/key.txt"
  run_metrics; [[ "$output" == *"not sent: no PostHog project key"* ]]; [ ! -e "$FIX/curl.body" ]
  rm "$M/key.txt"
  run_metrics; [[ "$output" == *"not sent: no PostHog project key"* ]]; [ ! -e "$FIX/curl.body" ]
  printf 'phc_%s\n' "$(printf 'a%.0s' $(seq 20))" >"$M/key.txt"
  run_metrics; [[ "$output" == *"sent "*" events (HTTP 200)"* ]]; [ -e "$FIX/curl.body" ]
}

@test "metrics: privacy cap is 64 characters (64 sent, 65 dropped)" {
  metrics_fixture
  local s64 s65
  s64="S$(printf 'x%.0s' $(seq 63))"; s65="S$(printf 'x%.0s' $(seq 64))"
  printf 'story\tstatus\treason\n%s\tred\tr\n' "$s64" >"$M/last-run.tsv"
  REVAMP_GAUGES='stories_green|all|stories|up|19' run_metrics --dry-run
  [ "$status" -eq 0 ]
  printf 'story\tstatus\treason\n%s\tred\tr\n' "$s65" >"$M/last-run.tsv"
  REVAMP_GAUGES='stories_green|all|stories|up|19' run_metrics --dry-run
  [ "$status" -eq 5 ]; [[ "$output" == *"privacy check dropped 1 event"* ]]
}

@test "metrics: a missing install id falls back to revamp-unknown, and an unknown argument exits 64" {
  metrics_fixture
  printf '{"consent":"yes"}\n' >"$M/logs/telemetry.json"
  run_metrics --dry-run
  [ "$status" -eq 0 ]
  jq -e -s 'all(.[]; .distinct_id == "revamp-unknown")' "$M/events.jsonl"
  run bash "$REAL_DIR/metrics.sh" --bogus
  [ "$status" -eq 64 ]; [[ "$output" == *"unknown argument --bogus"* ]]
}

@test "metrics: consent no is not sent" {
  metrics_fixture
  printf '{"consent":"no","installId":"0b1c2d3e-aaaa-bbbb-cccc-0123456789ab"}\n' >"$M/logs/telemetry.json"
  run_metrics
  [ "$status" -eq 0 ]; [[ "$output" == *"not sent: agentbrew telemetry consent is not yes"* ]]
  [ ! -e "$FIX/curl.body" ]; [ ! -e "$M/last-sync" ]
}

@test "metrics: dry run with consent no writes events and sends nothing" {
  metrics_fixture
  printf '{"consent":"no","installId":"0b1c2d3e-aaaa-bbbb-cccc-0123456789ab"}\n' >"$M/logs/telemetry.json"
  run_metrics --dry-run
  [ "$status" -eq 0 ]; [[ "$output" == *"dry run, nothing sent"* ]]
  [[ "$output" != *"not sent: agentbrew telemetry consent is not yes"* ]]
  [ -s "$M/events.jsonl" ]
  [ ! -e "$FIX/curl.body" ]; [ ! -e "$M/last-sync" ]
  [ ! -e "$T/home/.local/state/revamp/owner-time-meta.json" ] # no owner-time snapshot either
}

@test "metrics: an unreadable consent file is not sent" {
  metrics_fixture
  rm "$M/logs/telemetry.json"
  run_metrics
  [ "$status" -eq 0 ]; [[ "$output" == *"not sent"* ]]; [ ! -e "$FIX/curl.body" ]
  [ -e "$T/home/.local/state/revamp/owner-time-meta.json" ] # a real run snapshots first
}

@test "metrics: an org sink policy (corporate machine) is never sent to PostHog" {
  metrics_fixture
  echo '{"kind":"off"}' >"$T/home/.config/agentbrew/telemetry-sink.json"
  run_metrics
  [ "$status" -eq 0 ]; [[ "$output" == *"sink policy"* ]]; [ ! -e "$FIX/curl.body" ]
}

@test "metrics: DO_NOT_TRACK=1 and AGENTBREW_TELEMETRY=0 each block the send" {
  metrics_fixture
  DO_NOT_TRACK=1 run_metrics
  [[ "$output" == *"not sent: DO_NOT_TRACK=1"* ]]; [ ! -e "$FIX/curl.body" ]
  AGENTBREW_TELEMETRY=0 run_metrics
  [[ "$output" == *"not sent: AGENTBREW_TELEMETRY=0"* ]]; [ ! -e "$FIX/curl.body" ]
}

@test "metrics: a key that is not a phc_ key is not sent" {
  metrics_fixture
  echo 'phx_personal_secret_key_value_1234567890' >"$M/key.txt"
  run_metrics
  [[ "$output" == *"not sent: no PostHog project key"* ]]; [ ! -e "$FIX/curl.body" ]
}

@test "metrics: a failed send exits 3 and keeps the old sync time" {
  metrics_fixture
  echo 1796000000 >"$M/last-sync"
  CURL_CODE=500 run_metrics
  [ "$status" -eq 3 ]; [ "$(cat "$M/last-sync")" = 1796000000 ]
}

@test "metrics: a missing results file exits 2" {
  metrics_fixture
  run bash "$REAL_DIR/metrics.sh" --results "$M/nope.tsv" --dry-run
  [ "$status" -eq 2 ]
}

@test "metrics: an unwritable temp folder stops the run with one clear error, not blank counts" {
  metrics_fixture
  TMPDIR="$T/no-such-dir" run bash "$REAL_DIR/metrics.sh" --results "$M/last-run.tsv" --dry-run
  [ "$status" -eq 1 ]
  [[ "$output" == *"cannot make a temp file"* ]]
  [[ "$output" != *"integer expected"* ]]; [[ "$output" != *"dry run, nothing sent"* ]]
}

@test "metrics due: never sent, fresh and stale" {
  metrics_fixture
  run bash "$REAL_DIR/metrics.sh" due
  [ "$status" -eq 1 ]; [[ "$output" == *"never sent"* ]]
  echo $((1796650000 - 2 * 86400)) >"$M/last-sync"
  run bash "$REAL_DIR/metrics.sh" due
  [ "$status" -eq 0 ]; [[ "$output" == *"(2 days ago)"* ]]
  echo $((1796650000 - 8 * 86400)) >"$M/last-sync"
  run bash "$REAL_DIR/metrics.sh" due --days 7
  [ "$status" -eq 1 ]; [[ "$output" == *"due:"* ]]
}

@test "metrics due: 7-day boundary (6 days fresh, exactly 7 days due)" {
  metrics_fixture
  echo $((1796650000 - 6 * 86400)) >"$M/last-sync"
  run bash "$REAL_DIR/metrics.sh" due
  [ "$status" -eq 0 ]; [[ "$output" == *"(6 days ago)"* ]]; [[ "$output" != *"due:"* ]]
  echo $((1796650000 - 7 * 86400)) >"$M/last-sync"
  run bash "$REAL_DIR/metrics.sh" due
  [ "$status" -eq 1 ]; [[ "$output" == *"(7 days ago)"* ]]; [[ "$output" == *"due:"* ]]
}

@test "dashboard: posthog-tiles.json is the current output of posthog-dashboard.sh tiles" {
  diff <(bash "$REAL_DIR/posthog-dashboard.sh" tiles) "$REAL_DIR/posthog-tiles.json"
}

@test "dashboard: every story in STORIES.md has a tile with its theory, and every gauge is charted" {
  local s g
  for s in $(sed -n 's/^| \(S[0-9][0-9]*\) |.*/\1/p' "$REAL_DIR/STORIES.md"); do
    jq -e --arg s "Revamp $s:" '[.tiles[] | select(.name | startswith($s)) | select(.description | test("^Theory: we believe .+Success: .+Pivot: "))] | length == 1' "$REAL_DIR/posthog-tiles.json" >/dev/null \
      || { echo "no tile with a theory for $s"; return 1; }
  done
  for g in $(sed -n "/^GAUGES='/,/'\$/p" "$REAL_DIR/metrics.sh" | sed "s/^GAUGES='//; s/'\$//" | cut -d'|' -f1); do
    jq -e --arg g "$g" '[.tiles[].query | select(.kind == "DataVisualizationNode") | select(.chartSettings.yAxis | map(.column) | index($g))] | length >= 1' "$REAL_DIR/posthog-tiles.json" >/dev/null \
      || { echo "gauge $g has no chart"; return 1; }
  done
}

@test "dashboard: every gauge has a plain label, tables have at most 6 columns, and unreadable shows as words" {
  local g
  for g in $(sed -n "/^GAUGES='/,/'\$/p" "$REAL_DIR/metrics.sh" | sed "s/^GAUGES='//; s/'\$//" | cut -d'|' -f1); do
    jq -e --arg g "$g" '[.tiles[].query | select(.kind == "DataVisualizationNode") | .chartSettings.yAxis[] | select(.column == $g) | .settings.display.label | select(. != $g and test(" "))] | length >= 1' "$REAL_DIR/posthog-tiles.json" >/dev/null \
      || { echo "gauge $g has no plain label"; return 1; }
  done
  jq -e '[.tiles[].query | select(.kind == "DataTableNode") | .source.query | capture("^SELECT (?<c>.*) FROM events").c | [scan(" AS [a-z_]+")] | length] | all(. <= 6)' "$REAL_DIR/posthog-tiles.json" >/dev/null
  jq -e '[.tiles[] | select(.name == "Revamp: latest value per gauge") | .query.source.query | test("not readable yet")] == [true]' "$REAL_DIR/posthog-tiles.json" >/dev/null
  jq -e --argjson n "$(grep -cE '^\| S[0-9]+ \|' "$REAL_DIR/STORIES.md")" '.tiles[0].query.chartSettings.goalLines[0].value == $n and (.tiles[0].name | contains("of \($n)"))' "$REAL_DIR/posthog-tiles.json" >/dev/null
}

@test "dashboard run verification: every tile description fits PostHog's 400-character limit" {
  run bash "$REAL_DIR/posthog-dashboard.sh" tiles
  [ "$status" -eq 0 ]
  jq -e '[.tiles[] | select((.description | length) > 400) | .name] | if length == 0 then true else error("too long: \(join(", "))") end' <<<"$output"
}

@test "dashboard: a story missing from METRICS.md shows as a missing theory, not a silent pass" {
  mkdir -p "$T/d"; cp "$REAL_DIR"/{metrics.sh,posthog-dashboard.sh,STORIES.md} "$T/d/"
  grep -v '^| S05 |' "$REAL_DIR/METRICS.md" >"$T/d/METRICS.md"
  run bash "$T/d/posthog-dashboard.sh" tiles
  [ "$status" -eq 0 ]
  jq -e '.tiles[] | select(.name | startswith("Revamp S05:")) | .description | startswith("Theory: we believe ?.")' <<<"$output"
}

@test "dashboard: apply and check refuse without a personal key and never print one" {
  POSTHOG_PERSONAL_KEY=phc_notapersonalkey_abcdefghijklmnop run bash "$REAL_DIR/posthog-dashboard.sh" apply
  [ "$status" -eq 1 ]; [[ "$output" == *"no personal key"* ]]; [[ "$output" != *notapersonalkey* ]]
}

@test "dashboard: the personal key never appears in a shell trace (bash -x), from env or Keychain" {
  metrics_fixture
  stub curl <<'SH'
cat >/dev/null 2>&1; echo '{}'
SH
  stub security <<'SH'
echo phx_KEYCHAINSECRETabcdefghijklmnop
SH
  POSTHOG_PERSONAL_KEY=phx_ENVSECRETabcdefghijklmnopqrst run bash -x "$REAL_DIR/posthog-dashboard.sh" apply
  [ "$status" -ne 0 ]
  [[ "$output" != *ENVSECRET* ]] || { echo "env key leaked into the trace"; return 1; }
  run env -u POSTHOG_PERSONAL_KEY bash -x "$REAL_DIR/posthog-dashboard.sh" apply
  [ "$status" -ne 0 ]
  [[ "$output" != *KEYCHAINSECRET* ]] || { echo "Keychain key leaked into the trace"; return 1; }
}

@test "restore rehearsal rejects unusable snapshots even with a matching pass receipt" {
  restore_receipt 2026-11-27
  local row
  for row in '' 'broken' $'job\tpresent\tunknown\tdefault\t-\t-'; do
    printf '%s' "$row" >"$REVAMP_LAUNCHD_SNAPSHOT"
    printf 'date\tsnapshot_sha256\tresult\n2026-11-27\t%s\tpass\n' \
      "$(shasum -a 256 "$REVAMP_LAUNCHD_SNAPSHOT" | cut -d' ' -f1)" >"$REVAMP_LAUNCHD_RESTORE_RECEIPT"
    run launchd_restore_age; [ "$status" -ne 0 ]
    run launchd_rollback_ok "$REVAMP_LAUNCHD_SNAPSHOT"; [ "$status" -ne 0 ]
  done
}

@test "restore rehearsal rejects unusable snapshots of tool results after a newer failure" {
  agent_matrix 2026-11-30
  local entry="revamp-tool-check: kimi analyze $AGENT_REV"
  echo "$entry fail" >>"$T/home/agent-logs/kimi.txt"
  run story_S22; [ "$status" -eq 1 ]
  echo "$entry pass" >>"$T/home/agent-logs/kimi.txt"
  run story_S22; [ "$status" -eq 0 ]
}

@test "milestones obey their own entry and exit checks" {
  local pre="$REAL_DIR/data/prestart.tsv"
  awk -F'\t' 'NR > 1 { print $1 }' "$pre" | jq -Rn '[inputs | {(.) : "closed"}] | add | del(.U5) | .["#1704"]="open" | .D4="pending"' >"$T/st.json"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$pre" "$REAL_DIR/data/streams.tsv" "$T/st.json"
  [ "$status" -eq 0 ]
  jq -e '.milestone_waiting.M10 == [] and .milestone_waiting.M11 == ["#1704"] and .submission_waiting == {M12:["D4"], M14:["D4"]}' <<<"$output"
}

@test "gauge regression: a closed linked task leaves a decision open" {
  local pre="$REAL_DIR/data/prestart.tsv" streams="$REAL_DIR/data/streams.tsv"
  printf '%s\n' '{"#1684":"closed","#1633":"closed"}' >"$T/st.json"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$pre" "$streams" "$T/st.json"
  [ "$status" -eq 0 ]
  jq -e '(.milestone_waiting.M3 | index("first_rule_change") != null)
    and (.rules | contains("<td>#1633</td><td>closed</td>"))' <<<"$output"
  jq '.first_rule_change = "closed"' "$T/st.json" >"$T/st-closed.json"
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$pre" "$streams" "$T/st-closed.json"
  [ "$status" -eq 0 ]
  jq -e '.milestone_waiting.M3 | index("first_rule_change") == null' <<<"$output"
}

@test "prestart shows an exit for every milestone including research and pilots" {
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$REAL_DIR/data/prestart.tsv" "$REAL_DIR/data/streams.tsv"
  [ "$status" -eq 0 ]
  jq -e '(.milestone_waiting | length) == 15 and (.streams | contains("<td>M2</td>") and contains("D7") and contains("D8") and (contains("<td></td></tr>") | not))' <<<"$output"
}

@test "prestart labels distinguish rules and list tag evidence first" {
  run python3 -I "$REAL_DIR/dashboard_prestart.py" "$REAL_DIR/data/prestart.tsv" "$REAL_DIR/data/streams.tsv"
  [ "$status" -eq 0 ]
  jq -e '(.first | index("#1712") < index("Tag dotfiles")) and (.rules | contains("Issue-link rule") and contains("Docs-change rule"))' <<<"$output"
}

split_prs() { # json objects with number, title, createdAt, mergedAt, files (paths): the merged PR list
  jq -s 'map(. + {changedFiles: (.changedFiles // (.files | length)), files: (.files | map({path: .}))})' >"$FIX/gh-prs.json"
}

@test "split fixes: a fix PR on the same files within 8 h is listed, with its original" {
  stub_gh
  export REVAMP_NOW_EPOCH=1796650000 # 2026-12-07 13:26:40 UTC
  split_prs <<'JSON'
{"number": 1, "title": "feat: add the report", "createdAt": "2026-12-07T03:00:00Z", "mergedAt": "2026-12-07T04:00:00Z", "files": ["a.sh", "b.md"]}
{"number": 2, "title": "fix(report): handle an empty list", "createdAt": "2026-12-07T05:00:00Z", "mergedAt": "2026-12-07T06:00:00Z", "files": ["a.sh"]}
{"number": 3, "title": "Revert \"feat: add the report\"", "createdAt": "2026-12-07T08:00:00Z", "mergedAt": "2026-12-07T12:00:00Z", "files": ["a.sh", "b.md", "c.md"]}
JSON
  run bash "$REAL_DIR/split-fixes.sh"
  [ "$status" -eq 1 ]
  [[ "$output" == *"fixture/one #2 followed #1 by 2 h: a.sh"* ]]
  [[ "$output" == *"fixture/one #3 followed #2 by 6 h (also #1): a.sh, b.md"* ]]
  [[ "$output" == *"split fixes: 2 in the last 7 days"* ]]
}

@test "split fixes: parallel work, a feature, another file, over 8 h or outside the window is not counted" {
  stub_gh
  export REVAMP_NOW_EPOCH=1796650000
  split_prs <<'JSON'
{"number": 1, "title": "feat: add the report", "createdAt": "2026-12-07T01:00:00Z", "mergedAt": "2026-12-07T02:00:00Z", "files": ["a.sh"]}
{"number": 2, "title": "feat: extend the report", "createdAt": "2026-12-07T03:00:00Z", "mergedAt": "2026-12-07T04:00:00Z", "files": ["a.sh"]}
{"number": 3, "title": "fix: opened before #1 merged", "createdAt": "2026-12-07T01:30:00Z", "mergedAt": "2026-12-07T05:00:00Z", "files": ["a.sh"]}
{"number": 4, "title": "fix: another file", "createdAt": "2026-12-07T04:30:00Z", "mergedAt": "2026-12-07T05:00:00Z", "files": ["z.sh"]}
{"number": 5, "title": "feat: old work", "createdAt": "2026-11-30T05:00:00Z", "mergedAt": "2026-11-30T06:00:00Z", "files": ["old.sh"]}
{"number": 6, "title": "fix: old fix", "createdAt": "2026-11-30T07:00:00Z", "mergedAt": "2026-11-30T08:00:00Z", "files": ["old.sh"]}
{"number": 7, "title": "fixture: not a fix title", "createdAt": "2026-12-07T05:00:00Z", "mergedAt": "2026-12-07T06:00:00Z", "files": ["a.sh"]}
JSON
  run bash "$REAL_DIR/split-fixes.sh"
  [ "$status" -eq 0 ]
  [[ "$output" == "split fixes: 0 in the last 7 days"* ]]
  # a fix opened after #2 merged (and before #3 merged), 9 h after #2: not counted
  jq '. + [{number: 8, title: "fix: late", createdAt: "2026-12-07T04:30:00Z", mergedAt: "2026-12-07T13:00:01Z", changedFiles: 1, files: [{path: "a.sh"}]}]' "$FIX/gh-prs.json" >"$T/p" && mv "$T/p" "$FIX/gh-prs.json"
  run bash "$REAL_DIR/split-fixes.sh"
  [ "$status" -eq 0 ]
  # exactly 8 h after #2 counts
  jq '.[-1].mergedAt = "2026-12-07T12:00:00Z"' "$FIX/gh-prs.json" >"$T/p" && mv "$T/p" "$FIX/gh-prs.json"
  run bash "$REAL_DIR/split-fixes.sh"
  [ "$status" -eq 1 ]
  [[ "$output" == *"#8 followed #2 by 8 h: a.sh"* ]]
}

@test "split fixes: one request per day, and the days are joined" {
  stub_gh
  export REVAMP_NOW_EPOCH=1796650000 # 2026-12-07 13:26:40 UTC
  split_prs <<'JSON'
{"number": 1, "title": "feat: add the report", "createdAt": "2026-12-06T21:00:00Z", "mergedAt": "2026-12-06T23:00:00Z", "files": ["a.sh"]}
{"number": 2, "title": "fix: an empty list", "createdAt": "2026-12-06T23:30:00Z", "mergedAt": "2026-12-07T01:00:00Z", "files": ["a.sh"]}
JSON
  run bash "$REAL_DIR/split-fixes.sh" --days 2
  [ "$status" -eq 1 ]
  [[ "$output" == *"fixture/one #2 followed #1 by 2 h: a.sh"* ]]
  [[ "$output" == *"split fixes: 1 in the last 2 days"* ]]
  [ "$(tr '\n' ' ' <"$FIX/gh-days")" = "2026-12-05 2026-12-06 2026-12-07 " ]
  [ ! -e "$FIX/gh-batches" ] && [ ! -e "$FIX/gh-counts" ]
}

split_endpoint_prs() {
  stub_gh
  export REVAMP_NOW_EPOCH=1796691600 # 2026-12-08 01:00:00 UTC
  split_prs <<'JSON'
{"number": 1, "title": "feat: a", "createdAt": "2026-12-06T23:00:00Z", "mergedAt": "2026-12-07T00:00:00Z", "files": ["a.sh"]}
{"number": 2, "title": "fix: first end", "createdAt": "2026-12-07T05:00:00Z", "mergedAt": "2026-12-07T05:59:59Z", "files": ["a.sh"]}
{"number": 3, "title": "fix: second start", "createdAt": "2026-12-07T06:00:00Z", "mergedAt": "2026-12-07T06:00:00Z", "files": ["a.sh"]}
{"number": 4, "title": "fix: second end", "createdAt": "2026-12-07T11:00:00Z", "mergedAt": "2026-12-07T11:59:59Z", "files": ["a.sh"]}
{"number": 5, "title": "fix: third start", "createdAt": "2026-12-07T12:00:00Z", "mergedAt": "2026-12-07T12:00:00Z", "files": ["a.sh"]}
{"number": 6, "title": "fix: third end", "createdAt": "2026-12-07T17:00:00Z", "mergedAt": "2026-12-07T17:59:59Z", "files": ["a.sh"]}
{"number": 7, "title": "fix: fourth start", "createdAt": "2026-12-07T18:00:00Z", "mergedAt": "2026-12-07T18:00:00Z", "files": ["a.sh"]}
{"number": 8, "title": "fix: fourth end", "createdAt": "2026-12-07T23:00:00Z", "mergedAt": "2026-12-07T23:59:59Z", "files": ["a.sh"]}
{"number": 9, "title": "fix: next midnight", "createdAt": "2026-12-08T00:00:00Z", "mergedAt": "2026-12-08T00:00:00Z", "files": ["a.sh"]}
JSON
}

@test "split fixes: HTTP 502 and 504 recover all endpoint seconds by exact PR number" {
  split_endpoint_prs
  run bash "$REAL_DIR/split-fixes.sh" --days 2
  [ "$status" -eq 1 ]
  [[ "$output" == *"split fixes: 8 in the last 2 days"* ]]
  local daily_output="$output" code
  for code in 502 504; do
    : >"$FIX/gh-batches"; : >"$FIX/gh-counts"
    GH_FAIL_DAY=2026-12-07 GH_DAY_ERROR="HTTP $code (https://api.github.com/graphql)" run bash "$REAL_DIR/split-fixes.sh" --days 2
    [ "$status" -eq 1 ]
    [ "$output" = "$daily_output" ]
    [ "$(cat "$FIX/gh-counts")" = "repo:fixture/one is:pr is:merged merged:2026-12-07" ]
    [ "$(cat "$FIX/gh-batches")" = '[1,2,3,4,5,6,7,8]' ]
  done
}

@test "split fixes: detail requests stay within ten PRs and cover a short final batch" {
  split_endpoint_prs
  jq '. + [.[0] | .number = 10, .number = 11, .number = 12, .number = 13]' \
    "$FIX/gh-prs.json" >"$T/prs.json" && mv "$T/prs.json" "$FIX/gh-prs.json"
  run bash "$REAL_DIR/split-fixes.sh" --days 2
  [ "$status" -eq 1 ]
  local daily_output="$output"
  GH_FAIL_DAY=2026-12-07 run bash "$REAL_DIR/split-fixes.sh" --days 2
  [ "$status" -eq 1 ]
  [ "$output" = "$daily_output" ]
  diff -u - "$FIX/gh-batches" <<'EOF'
[1,2,3,4,5,6,7,8,10,11]
[12,13]
EOF
}

@test "split fixes: truncated gh response recovers at the daily and batch levels" {
  split_endpoint_prs
  run bash "$REAL_DIR/split-fixes.sh" --days 2
  [ "$status" -eq 1 ]
  local daily_output="$output" truncated='unexpected end of JSON input'
  GH_FAIL_DAY=2026-12-07 GH_DAY_ERROR="$truncated" GH_SPLIT_ERROR="$truncated" \
    run bash "$REAL_DIR/split-fixes.sh" --days 2
  [ "$status" -eq 1 ]
  [ "$output" = "$daily_output" ]
  [ "$(cat "$FIX/gh-counts")" = "repo:fixture/one is:pr is:merged merged:2026-12-07" ]
  diff -u - "$FIX/gh-batches" <<'EOF'
[1,2,3,4,5,6,7,8]
[1,2,3,4]
[5,6,7,8]
EOF
}

@test "split fixes: truncated JSON from a successful gh command aborts without retrying" {
  split_endpoint_prs
  GH_TRUNCATED_DAY=2026-12-07 run bash "$REAL_DIR/split-fixes.sh" --days 2
  [ "$status" -eq 2 ]
  [[ "$output" == *"unreadable"* && "$output" != *"split fixes:"* ]]
  [ ! -e "$FIX/gh-batches" ] && [ ! -e "$FIX/gh-counts" ]
}

@test "split fixes: other daily errors exit 2 without retrying" {
  stub_gh
  export REVAMP_NOW_EPOCH=1796650000
  split_prs <<'JSON'
{"number": 1, "title": "feat: a", "createdAt": "2026-12-07T01:00:00Z", "mergedAt": "2026-12-07T02:00:00Z", "files": ["a.sh"]}
JSON
  GH_FAIL_DAY=2026-12-03 GH_DAY_ERROR="HTTP 403: API rate limit exceeded" run bash "$REAL_DIR/split-fixes.sh"
  [ "$status" -eq 2 ]
  [[ "$output" == *"cannot read merged PRs of fixture/one for 2026-12-03: HTTP 403: API rate limit exceeded"* ]]
  [[ "$output" != *"split fixes:"* ]]
  [ ! -e "$FIX/gh-batches" ] && [ ! -e "$FIX/gh-counts" ]
}

@test "split fixes: detail batches abort after one split or a non-retryable error" {
  split_endpoint_prs
  export GH_FAIL_DAY=2026-12-07
  GH_FAIL_BATCH='HTTP 504: request timed out' run bash "$REAL_DIR/split-fixes.sh" --days 2
  [ "$status" -eq 2 ]
  [[ "$output" == *"fixture/one for 2026-12-07 (#1 and following): HTTP 504: request timed out"* ]]
  [[ "$output" != *"split fixes:"* ]]
  [ "$(wc -l <"$FIX/gh-batches")" -eq 2 ]
  : >"$FIX/gh-batches"
  GH_FAIL_BATCH='HTTP 403: API rate limit exceeded' run bash "$REAL_DIR/split-fixes.sh" --days 2
  [ "$status" -eq 2 ]; [[ "$output" == *"HTTP 403: API rate limit exceeded"* && "$output" != *"split fixes:"* ]]
  [ "$(wc -l <"$FIX/gh-batches")" -eq 1 ]
}

@test "split fixes: fallback refuses invalid details, missing, wrong, duplicate or out-of-day PRs" {
  split_endpoint_prs
  export GH_FAIL_DAY=2026-12-07
  local mode
  for mode in short wrong_number duplicate outside malformed duplicate_paths errors; do
    : >"$FIX/gh-batches"
    GH_BATCH_MODE="$mode" run bash "$REAL_DIR/split-fixes.sh" --days 2
    [ "$status" -eq 2 ]
    [[ "$output" == *"incomplete or unreadable"* && "$output" != *"split fixes:"* ]]
    [ "$(wc -l <"$FIX/gh-batches")" -eq 1 ]
  done
}

@test "split fixes: a repeated PR number across daily pages aborts the report" {
  split_endpoint_prs
  jq '.[-1].number = 8' "$FIX/gh-prs.json" >"$T/prs.json" && mv "$T/prs.json" "$FIX/gh-prs.json"
  run bash "$REAL_DIR/split-fixes.sh" --days 2
  [ "$status" -eq 2 ]
  [[ "$output" == *"duplicate PR numbers"* && "$output" != *"split fixes:"* ]]
}

@test "split fixes: fallback requires complete daily REST search pages" {
  split_endpoint_prs
  export GH_FAIL_DAY=2026-12-07
  GH_FAIL_COUNT=1 run bash "$REAL_DIR/split-fixes.sh" --days 2
  [ "$status" -eq 2 ]; [[ "$output" == *"cannot read daily PR numbers"*"HTTP 403"* && "$output" != *"split fixes:"* ]]
  local count
  for count in '[{"incomplete_results":true,"total_count":8,"items":[]}]' \
    '[{"incomplete_results":false,"total_count":"8","items":[]}]' \
    '[{"incomplete_results":false,"total_count":8,"items":[{"number":1}]}]' \
    '[{"incomplete_results":false,"total_count":2,"items":[{"number":1}]},{"incomplete_results":false,"total_count":2,"items":[{"number":1}]}]'; do
    GH_COUNT_BODY="$count" run bash "$REAL_DIR/split-fixes.sh" --days 2
    [ "$status" -eq 2 ]; [[ "$output" == *"incomplete or unreadable"* && "$output" != *"split fixes:"* ]]
  done
  [ ! -e "$FIX/gh-batches" ]
  GH_COUNT_BODY='[{"incomplete_results":false,"total_count":8,"items":[{"number":1},{"number":2},{"number":3},{"number":4}]},{"incomplete_results":false,"total_count":8,"items":[{"number":5},{"number":6},{"number":7},{"number":8}]}]' \
    run bash "$REAL_DIR/split-fixes.sh" --days 2
  [ "$status" -eq 1 ]; [[ "$output" == *"split fixes: 8 in the last 2 days"* ]]
}

@test "split fixes: an unreadable or cut-off PR list is never 0, and bad arguments stop" {
  stub_gh
  export REVAMP_NOW_EPOCH=1796650000
  split_prs <<'JSON'
{"number": 1, "title": "feat: a", "createdAt": "2026-12-07T01:00:00Z", "mergedAt": "2026-12-07T02:00:00Z", "files": ["a.sh"]}
{"number": 2, "title": "feat: b", "createdAt": "2026-12-07T01:00:00Z", "mergedAt": "2026-12-07T02:00:00Z", "files": ["b.sh"]}
JSON
  GH_FAIL=1 run bash "$REAL_DIR/split-fixes.sh"
  [ "$status" -eq 2 ]; [[ "$output" == *"cannot read merged PRs of fixture/one"*"error connecting to api.github.com"* ]]
  REVAMP_GH_LIMIT=2 run bash "$REAL_DIR/split-fixes.sh"
  [ "$status" -eq 2 ]; [[ "$output" == *"may be cut off"* ]]
  echo 'not json' >"$FIX/gh-prs.json"
  run bash "$REAL_DIR/split-fixes.sh"
  [ "$status" -eq 2 ]; [[ "$output" != *"split fixes: 0"* ]]
  run bash "$REAL_DIR/split-fixes.sh" --days 0
  [ "$status" -eq 64 ]
  run bash "$REAL_DIR/split-fixes.sh" --weeks 1
  [ "$status" -eq 64 ]
}

# PR 1 changed 101 files and the PR list holds the first 100; the fix shares only file 101.
split_long_pr() {
  stub_gh
  export REVAMP_NOW_EPOCH=1796650000
  jq -n '[{number: 1, title: "feat: a big change", createdAt: "2026-12-07T01:00:00Z", mergedAt: "2026-12-07T02:00:00Z",
      changedFiles: 101, files: [range(1; 101) | {path: "f\(.).sh"}]},
    {number: 2, title: "fix: the last file", createdAt: "2026-12-07T03:00:00Z", mergedAt: "2026-12-07T04:00:00Z",
      changedFiles: 1, files: [{path: "f101.sh"}]}]' >"$FIX/gh-prs.json"
}

@test "split fixes: a fix that shares only file 101 of an earlier PR is listed" {
  split_long_pr
  jq -n '[range(1; 102) | {filename: "f\(.).sh"}]' >"$FIX/rest-1.json"
  run bash "$REAL_DIR/split-fixes.sh"
  [ "$status" -eq 1 ]
  [[ "$output" == *"fixture/one #2 followed #1 by 2 h: f101.sh"* ]]
}

@test "split fixes: a failed or short REST file read exits 2, never 0" {
  split_long_pr
  run bash "$REAL_DIR/split-fixes.sh"
  [ "$status" -eq 2 ]
  [[ "$output" == *"cannot read the files of fixture/one #1: HTTP 502: Bad Gateway"* ]]
  [[ "$output" != *"split fixes:"* ]]
  jq -n '[range(1; 101) | {filename: "f\(.).sh"}]' >"$FIX/rest-1.json"
  run bash "$REAL_DIR/split-fixes.sh"
  [ "$status" -eq 2 ]
  [[ "$output" == *"the file list of fixture/one #1 is cut off or invalid (100 files read)"* ]]
  [[ "$output" != *"split fixes:"* ]]
}

@test "split fixes: recovery keeps the complete REST file list check" {
  split_long_pr
  export GH_FAIL_DAY=2026-12-07
  jq -n '[range(1; 101) | {filename: "f\(.).sh"}]' >"$FIX/rest-1.json"
  run bash "$REAL_DIR/split-fixes.sh" --days 1
  [ "$status" -eq 2 ]
  [[ "$output" == *"file list of fixture/one #1 is cut off or invalid (100 files read)"* && "$output" != *"split fixes:"* ]]
  jq -n '[range(1; 102) | {filename: "f\(.).sh"}]' >"$FIX/rest-1.json"
  run bash "$REAL_DIR/split-fixes.sh" --days 1
  [ "$status" -eq 1 ]
  [[ "$output" == *"fixture/one #2 followed #1 by 2 h: f101.sh"* ]]
}

@test "split fixes: a full-length REST list with invalid paths aborts on both read paths" {
  split_long_pr
  local replacement day
  for replacement in 'f100.sh' '' 'null'; do
    jq -n --arg replacement "$replacement" '
      [range(1; 101) | {filename: "f\(.).sh"}]
      + [{filename: (if $replacement == "null" then null else $replacement end)}]
    ' >"$FIX/rest-1.json"
    for day in none 2026-12-07; do
      GH_FAIL_DAY="$day" run bash "$REAL_DIR/split-fixes.sh" --days 1
      [ "$status" -eq 2 ]
      [[ "$output" == *"the file list of fixture/one #1"* && "$output" != *"split fixes:"* ]]
    done
  done
}

@test "split fixes: delayed REST reads overlap and never exceed three at once" {
  split_delayed_prs
  GH_REST_DELAY=0.5 run bash "$REAL_DIR/split-fixes.sh" --days 1
  [ "$status" -eq 1 ]
  [[ "$output" == *"fixture/one #7 followed #1 by 2 h: f101.sh"* ]]
  delayed_reads_summary 7 3
}

@test "split fixes: delayed REST reads drain the active group when any result fails" {
  split_delayed_prs
  mv "$FIX/rest-1.json" "$FIX/control-1.json"
  GH_REST_DELAY=0.8 GH_FIRST_REST_DELAY=0.2 run split_delayed_read_failure
  [ "$status" -eq 2 ]
  [[ "$output" == *"cannot read the files of fixture/one #1"* ]]
  [ ! -s "$FIX/split-stdout" ]
  delayed_reads_summary 3 3 "$FIX/reads-at-return"

  jq '.[-1] = .[0]' "$FIX/control-1.json" >"$FIX/rest-1.json"
  : >"$FIX/gh-files-events"
  GH_REST_DELAY=0.8 GH_FIRST_REST_DELAY=0.2 GH_FAIL_DAY=2026-12-07 run split_delayed_read_failure
  [ "$status" -eq 2 ]
  [[ "$output" == *"file list of fixture/one #1 is cut off or invalid"* ]]
  [ ! -s "$FIX/split-stdout" ]
  delayed_reads_summary 3 3 "$FIX/reads-at-return"
}

split_delayed_read_failure() {
  local rc=0
  bash "$REAL_DIR/split-fixes.sh" --days 1 >"$FIX/split-stdout" 2>"$FIX/split-stderr" || rc=$?
  # Take the snapshot at return. A leftover read can still hold an output pipe.
  cp "$FIX/gh-files-events" "$FIX/reads-at-return"
  cat "$FIX/split-stderr"
  return "$rc"
}

split_delayed_prs() {
  stub_gh
  export REVAMP_NOW_EPOCH=1796650000
  jq -n '[
    range(1; 8) as $n
    | {number: $n, title: (if $n == 7 then "fix: the last file" else "feat: earlier change" end),
        createdAt: (if $n == 7 then "2026-12-07T03:00:00Z" else "2026-12-07T01:00:00Z" end),
        mergedAt: (if $n == 7 then "2026-12-07T04:00:00Z" else "2026-12-07T02:00:00Z" end),
        changedFiles: 101, files: [range(1; 101) | {path: "pr\($n)/f\(.).sh"}]}
  ]' >"$FIX/gh-prs.json"
  local number
  for number in 1 2 3 4 5 6 7; do
    jq -n --arg n "$number" '
      [range(1; 101) | {filename: "pr\($n)/f\(.).sh"}]
      + [{filename: (if $n == "1" or $n == "7" then "f101.sh" else "pr\($n)/f101.sh" end)}]
    ' >"$FIX/rest-$number.json"
  done
}

delayed_reads_summary() {
  awk -v expected="$1" -v cap="$2" '
    $1 == "start" { if (seen[$2]++) bad = 1; active[$2] = 1; starts++; if (++running > peak) peak = running }
    $1 == "end" { if (!active[$2]) bad = 1; active[$2] = 0; running--; ends++ }
    END {
      printf "REST reads started=%d ended=%d peak=%d active=%d\n", starts, ends, peak, running
      exit (bad || starts != expected || ends != expected || peak != cap || running != 0)
    }
  ' "${3:-$FIX/gh-files-events}"
}

# -- hook false blocks before each M6 port (#1675) ----------------------------
hfb() { run bash "$REAL_DIR/hook-false-blocks.sh" "$@"; }
hfb_row() { # timestamp hook [session] [decision] [reason] [tool] [place] [event]: one decision-log row
  mkdir -p "$T/home/.cache/agentbrew"
  jq -nc --arg t "$1" --arg h "$2" --arg s "${3-s1}" --arg d "${4:-would-block}" --arg r "${5:-blocked: rm -rf ~/scratch/x}" --arg n "${6-}" --arg place "${7-}" --arg event "${8-}" \
    '{timestamp: $t, hookId: $h, decision: $d, reason: $r} + (if $s == "" then {} else {sessionId: $s} end) + (if $n == "" then {} else {toolName: $n} end) + (if $event != "" then {event:$event} elif $place == "" then {} elif $n == "" then {placeId: $place, event: "Stop"} else {placeId: $place} end)' \
    >>"$T/home/.cache/agentbrew/hook-decisions.jsonl"
}
hfb_weeks() { # "hook since until"...
  mkdir -p "$T/home/.config/agentbrew"
  { printf 'hook\tsince\tuntil\n'; [ $# -eq 0 ] || printf '%s\n' "$@" | tr ' ' '\t'; } >"$T/home/.config/agentbrew/hook-report-only.tsv"
}
hfb_id() { bash "$REAL_DIR/hook-false-blocks.sh" list | awk -F'\t' -v n="$1" 'NR == n { print $1 }'; }

@test "hook false blocks: a week older than the log retention cannot be read" {
  export REVAMP_HOME="$T/home" REVAMP_NOW_EPOCH=1796650000 # 2026-12-07 after midnight UTC
  hfb_row 2026-12-06T12:00:00.000Z other-hook
  hfb_weeks "hook-a 2026-11-06 2026-11-12"
  hfb ready hook-a; [ "$status" -eq 2 ]; [[ "$output" == *"before 2026-11-08"* ]]
  hfb report; [ "$status" -eq 0 ]; [[ "$output" == *"not readable: log deleted"* ]]
  hfb_weeks "hook-a 2026-11-07 2026-11-13"
  hfb ready hook-a; [ "$status" -eq 2 ]; [[ "$output" == *"before 2026-11-08"* ]]
  REVAMP_NOW_EPOCH=1796601600 hfb ready hook-a # At midnight UTC, the cutoff day is kept in full.
  [ "$status" -eq 1 ]; [[ "$output" == *"no data"* ]] # readable, and it holds nothing
  hfb_weeks "hook-a 2026-11-08 2026-11-14"
  hfb ready hook-a; [ "$status" -eq 1 ]; [[ "$output" == *"no data"* ]]
}

@test "hook false blocks: a report-only week turns a block into a logged would-block, then ends" {
  local lib="$REAL_DIR/../hooks/lib/verdict.sh" log="$T/home/.cache/agentbrew/hook-decisions.jsonl" id
  id="$(awk '/^  - id:/ { print $3; exit }' "$REAL_DIR/../hooks/manifest.yaml")"
  export HOME="$T/home" HOOK_DECISIONS_LOG="$log" HOOK_REPORT_ONLY_FILE="$T/home/.config/agentbrew/hook-report-only.tsv"
  block() { run bash -c 'source "$1"; INPUT="{\"session_id\":\"s1\"}"; verdict_block "$2" "blocked: x"' _ "$lib" "$1"; }
  # no file: the hook blocks
  block "$id"; [ "$status" -eq 2 ]
  hfb start not-a-hook; [ "$status" -eq 64 ]
  hfb start "$id" --days 0; [ "$status" -eq 64 ]
  hfb start "$id"; [ "$status" -eq 0 ]; [[ "$output" == *"report-only from"* ]]
  hfb start "$id"; [ "$status" -eq 1 ]; [[ "$output" == *"already has a report-only week"* ]]
  # in its week the hook lets the call run and logs a would-block; another hook still blocks
  block "$id"; [ "$status" -eq 0 ]; [ -z "$output" ]
  block other-hook; [ "$status" -eq 2 ]
  [ "$(jq -r 'select(.hookId != "other-hook") | .decision' "$log" | tail -1)" = would-block ]
  [ "$(jq -r 'select(.hookId == "other-hook") | .decision' "$log")" = block ]
  # a week that has ended, a week that has not started, and a malformed file all block
  hfb_weeks "$id 2020-01-01 2020-01-07"; block "$id"; [ "$status" -eq 2 ]
  hfb_weeks "$id 2999-01-01 2999-01-07"; block "$id"; [ "$status" -eq 2 ]
  printf 'hook\tsince\n%s\t2020-01-01\n' "$id" >"$HOOK_REPORT_ONLY_FILE"; block "$id"; [ "$status" -eq 2 ]
  printf '%s\t2020-01-01\t2999-01-01\n' "$id" >"$HOOK_REPORT_ONLY_FILE"; block "$id"; [ "$status" -eq 2 ]
  HOOK_REPORT_ONLY_FILE=/dev/null block "$id"; [ "$status" -eq 2 ]
}

@test "hook false blocks: marks decide the count per hook, and ready gates the port" {
  export REVAMP_NOW_EPOCH=1796650000 # 2026-12-07
  hfb report; [ "$status" -eq 1 ]; [[ "$output" == *"no report-only or audit week yet"* ]]
  hfb ready hook-a; [ "$status" -eq 1 ]
  hfb_weeks "hook-a 2026-11-28 2026-12-04" "hook-b 2026-12-05 2026-12-11"
  hfb_row 2026-12-01T10:00:00.000Z hook-a
  hfb_row 2026-12-02T10:00:00.000Z hook-a
  hfb_row 2026-12-06T10:00:00.000Z hook-b
  hfb_row 2026-12-06T11:00:00.000Z hook-b "" # a fixture run without a session: not counted
  hfb_row 2026-12-06T12:00:00.000Z hook-b s1 block # a real block is not a would-block
  hfb_row 2026-12-05T10:00:00.000Z hook-a # after hook-a's week: outside its count
  hfb_scanners
  hfb list; [ "$status" -eq 0 ]; [ "$(wc -l <<<"$output" | tr -d ' ')" -eq 4 ]
  [[ "$output" == *$'\ts1\tblocked: rm -rf ~/scratch/x'* ]]
  hfb list --hook hook-b; [ "$(wc -l <<<"$output" | tr -d ' ')" -eq 1 ]
  hfb ready hook-a; [ "$status" -eq 1 ]; [[ "$output" == *"2 of 2 would-blocks have no mark"* ]]
  local a1 a2 b1
  a1="$(hfb_id 1)"; a2="$(hfb_id 2)"; b1="$(hfb_id 3)"
  hfb mark "$a1" wrong --by judge:kimi; [ "$status" -eq 0 ]; [[ "$output" == *"(hook-a): wrong, by judge:kimi"* ]]
  hfb mark "$a2" maybe; [ "$status" -eq 64 ]
  hfb mark 000000000000 right; [ "$status" -eq 1 ]
  hfb mark "$a2" right --by someone; [ "$status" -eq 64 ]
  hfb mark "$a2" right; [ "$status" -eq 0 ]
  hfb ready hook-a; [ "$status" -eq 0 ]; [ "$output" = "hook-a: 1 false blocks in 2 would-blocks (2026-11-28 to 2026-12-04); report-only week, wrong 50%, exact: every decision marked" ]
  hfb ready hook-b; [ "$status" -eq 1 ]; [[ "$output" == *"has not ended"* ]]
  hfb report; [ "$status" -eq 0 ]
  [[ "$output" == *$'hook-a\t2026-11-28\t2026-12-04\tended\t2\t1\t1\t0\t1'* ]]
  [[ "$output" == *$'hook-b\t2026-12-05\t2026-12-11\trunning\t1\t0\t0\t1\tnot readable yet'* ]]
  # the last mark of a row decides
  hfb mark "$a1" right; hfb ready hook-a; [[ "$output" == "hook-a: 0 false blocks in 2 would-blocks"* ]]
  # hook-b's week ends with every row marked: ready
  hfb mark "$b1" wrong
  REVAMP_NOW_EPOCH=$((1796650000 + 5 * 86400)) hfb ready hook-b
  [ "$status" -eq 0 ]; [[ "$output" == "hook-b: 1 false blocks in 1 would-blocks"* ]]
  # malformed evidence is never a count
  printf 'bad\n' >"$T/home/.local/state/revamp/hook-block-marks.tsv"
  hfb report; [ "$status" -eq 2 ]
  hfb ready hook-a; [ "$status" -eq 2 ]
}

hfb_audit() { # "hook since until"...
  mkdir -p "$T/home/.local/state/revamp"
  { printf 'hook\tsince\tuntil\n'; printf '%s\n' "$@" | tr ' ' '\t'; } >"$T/home/.local/state/revamp/hook-audit-weeks.tsv"
}

@test "hook false blocks: an audit week leaves the hook switched on" {
  local lib="$REAL_DIR/../hooks/lib/verdict.sh" id
  id="$(awk '/^  - id:/ { print $3; exit }' "$REAL_DIR/../hooks/manifest.yaml")"
  export HOME="$T/home" HOOK_DECISIONS_LOG="$T/home/.cache/agentbrew/hook-decisions.jsonl"
  hfb audit not-a-hook; [ "$status" -eq 64 ]
  hfb audit "$id"; [ "$status" -eq 0 ]; [[ "$output" == *"audit week from"*"stays on"* ]]
  [ ! -e "$T/home/.config/agentbrew/hook-report-only.tsv" ]
  run bash -c 'source "$1"; INPUT="{\"session_id\":\"s1\"}"; verdict_block "$2" "blocked: x"' _ "$lib" "$id"
  [ "$status" -eq 2 ]
  # one week at a time per hook
  hfb audit "$id"; [ "$status" -eq 1 ]; [[ "$output" == *"already has an audit week"* ]]
  hfb start "$id"; [ "$status" -eq 1 ]; [[ "$output" == *"already has an audit week"* ]]
  hfb report; [ "$status" -eq 0 ]; [[ "$output" == *$'\trunning\t1\t0\t0\t1\tnot readable yet\taudit\t1\t-\t-'* ]]
}

@test "hook false blocks: a fixed sample of 60 decides completeness, with a 95% range" {
  export REVAMP_NOW_EPOCH=1796650000 # 2026-12-07
  hfb_audit "hook-a 2026-11-28 2026-12-04"
  local i marks="$T/home/.local/state/revamp/hook-block-marks.tsv" first
  for ((i = 10; i < 90; i++)); do hfb_row "2026-12-01T10:00:00.0${i}Z" hook-a s1 block; done
  hfb_row 2026-12-01T11:00:00.000Z hook-a s1 would-block # not a refusal: outside an audit week
  hfb_row 2026-12-06T11:00:00.000Z hook-a s1 block       # after the week
  hfb sample hook-a; [ "$status" -eq 0 ]; [ "$(wc -l <<<"$output" | tr -d ' ')" -eq 60 ]
  first="$output"
  hfb sample hook-a; [ "$output" = "$first" ]
  hfb ready hook-a; [ "$status" -eq 1 ]; [[ "$output" == *"60 of 60 sampled blocks (of 80) have no mark"* ]]
  { printf 'id\thook\tmark\tby\tdate\n'
    awk -F'\t' -v OFS='\t' '{ print $1, $3, (NR <= 6 ? "wrong" : "right"), "judge:x", "2026-12-07" }' <<<"$first"
  } >"$marks"
  hfb ready hook-a; [ "$status" -eq 0 ]
  [ "$output" = "hook-a: 6 false blocks in 60 sampled of 80 blocks (2026-11-28 to 2026-12-04); audit week, wrong 10%, 95% range 5-20%" ]
  hfb report; [ "$status" -eq 0 ]
  [[ "$output" == *$'hook-a\t2026-11-28\t2026-12-04\tended\t80\t54\t6\t0\t6\taudit\t60\t10%\t5-20%\t0'* ]]
  # a not-judged decision is replaced by the next one of the same order
  local gone
  gone="$(awk -F'\t' 'NR == 1 { print $1 }' <<<"$first")"
  printf '%s\thook-a\tnot-judged:no-single-place\tjudge:none\t2026-12-07\n' "$gone" >>"$marks"
  hfb sample hook-a; [ "$(wc -l <<<"$output" | tr -d ' ')" -eq 60 ]; [[ "$output" != *"$gone"* ]]
  hfb ready hook-a; [ "$status" -eq 1 ]; [[ "$output" == *"1 of 60 sampled blocks (of 80) have no mark"* ]]
  printf '#!/bin/sh\nexit 2\n' >"$T/bin/sort"; chmod +x "$T/bin/sort"
  hfb ready hook-a; rm "$T/bin/sort"; [ "$status" -eq 2 ]; [[ "$output" == *"cannot read"* ]]
}

hfb_scanners() { # a private pattern, and a secret scanner that finds nothing
  export HOME="$T/home"
  mkdir -p "$T/home/.config/oss-readiness"
  printf 'OSS_READINESS_INTERNAL_PATTERN=zz-internal-term\n' >"$T/home/.config/oss-readiness/oss-readiness.env"
  printf '#!/bin/sh\ncat >/dev/null\n' >"$T/bin/gitleaks"; chmod +x "$T/bin/gitleaks"
}

# Synthetic personal account, tools and transcript for the judge.
hfb_judge_fixture() {
  export REVAMP_NOW_EPOCH=1796650000 RUN_GOAL_JUDGE_PERSONAL=1 RUN_GOAL_JUDGE_VENDORS=2 HOME="$T/home" REVAMP_HOME="$T/home"
  unset AGENTBREW_TELEMETRY_SINK_FILE HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy \
    ANTHROPIC_BASE_URL OPENAI_BASE_URL OPENAI_API_BASE CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX
  mkdir -p "$T/home/.config/agentbrew" "$T/home/.config/oss-readiness" "$T/home/.codex" "$T/home/.claude/projects/p"
  printf 'team: null\n' >"$T/home/.config/agentbrew/state.yaml"
  printf 'OSS_READINESS_INTERNAL_PATTERN=zz-internal-term\n' >"$T/home/.config/oss-readiness/oss-readiness.env"
  python3 -I -c 'import base64,json,sys; c=base64.urlsafe_b64encode(json.dumps({"https://api.openai.com/auth":{"chatgpt_plan_type":"plus"}}).encode()).decode().rstrip("="); json.dump({"auth_mode":"chatgpt","tokens":{"id_token":"x."+c+".x"}}, open(sys.argv[1],"w"))' "$T/home/.codex/auth.json"
  printf '#!/bin/sh\nexit 0\n' >"$T/bin/yq"
  # records any file the scan leaves in its folder
  printf '#!/bin/sh\nfind . -type f >>"%s"\ncat >/dev/null\n' "$T/scan-files" >"$T/bin/gitleaks"
  local v
  for v in codex claude; do
    cat >"$T/bin/$v" <<STUB
#!/bin/sh
# chat text in an argument can be read by any process
case "\$*" in *NEXT*|*SENTINEL*|*"Nothing in this call"*|*"Hook:"*) : >'$T/text-in-argv'; exit 9 ;; esac
if [ "\$1" = auth ]; then echo '{"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'; exit 0; fi
cat >>'$T/sent-$v'
echo "Verdict: wrong"
STUB
  done
  printf '#!/bin/sh\n: >"%s"\n' "$T/kimi-called" >"$T/bin/kimi"
  mkdir -p "$T/home/app"   # the chats' working folder
  chmod +x "$T/bin/yq" "$T/bin/gitleaks" "$T/bin/codex" "$T/bin/claude" "$T/bin/kimi"
}
hfb_tty() { # hfb with a terminal as its output
  run python3 -c 'import os,pty,sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))' \
    bash "$REAL_DIR/hook-false-blocks.sh" "$@" </dev/null
}
hfb_block() { # session: one block row in an ended audit week
  hfb_audit "detached-start-needs-watch 2026-11-28 2026-12-04"
  hfb_row 2026-12-01T10:00:00.000Z detached-start-needs-watch "$1" block
}
hfb_transcript() { # result of the next call [session] [cwd]
  jq -nc --arg next "$1" --arg cwd "${3:-$T/home/app}" '
    def at($s): "2026-12-01T10:00:" + $s + "Z";
    {type: "user", timestamp: at("00.000"), cwd: $cwd, message: {content: "PROMPT-SENTINEL"}},
    {type: "assistant", timestamp: at("00.100"), message: {content: [{type: "text", text: "TEXT-SENTINEL"},
      {type: "tool_use", id: "t1", name: "Bash", input: {command: "INPUT-SENTINEL"}}]}},
    {type: "user", timestamp: at("00.500"), message: {content: [{type: "tool_result", tool_use_id: "t1", is_error: true,
      content: "[hook detached-start-needs-watch] Nothing in this call ran"}]}},
    {type: "assistant", timestamp: at("05.000"), message: {content: [{type: "tool_use", id: "t2", name: "Monitor", input: {}}]}},
    {type: "user", timestamp: at("06.000"), message: {content: [{type: "tool_result", tool_use_id: "t2", content: $next}]}}
  ' >"$T/home/.claude/projects/p/${2:-s1}.jsonl"
}
hfb_codex_chat() { # session [cwd, "" for none]
  mkdir -p "$T/home/.codex/sessions/2026/12/01"
  jq -nc --arg cwd "${2-$T/home/app}" '
    def at($s): "2026-12-01T10:00:" + $s + "Z";
    (if $cwd == "" then empty else {type: "session_meta", payload: {cwd: $cwd}} end),
    def item($s; $p): {timestamp: at($s), type: "response_item", payload: $p};
    item("00.100"; {type: "custom_tool_call", call_id: "c1", name: "exec", input: "INPUT-SENTINEL"}),
    item("00.500"; {type: "custom_tool_call_output", call_id: "c1", output: "[hook detached-start-needs-watch] Nothing in this call ran"}),
    item("05.000"; {type: "function_call", call_id: "c2", name: "wait", arguments: "{}"}),
    item("06.000"; {type: "function_call_output", call_id: "c2", output: "CODEX-NEXT"})
  ' >"$T/home/.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-$1.jsonl"
}
hfb_kimi_chat() { # session
  local d="$T/home/.kimi-code/sessions/wd_x/$1/agents/main"
  mkdir -p "$d"
  jq -nc '
    def ev($s; $e): {type: "context.append_loop_event", time: (("2026-12-01T10:00:00Z" | fromdate) + $s) * 1000, event: $e};
    ev(0; {type: "tool.call", toolCallId: "k1", name: "Bash", args: {command: "INPUT-SENTINEL"}}),
    ev(1; {type: "tool.result", toolCallId: "k1", result: {isError: true, output: "[hook detached-start-needs-watch] Nothing in this call ran"}}),
    ev(5; {type: "tool.call", toolCallId: "k2", name: "Monitor", args: {}}),
    ev(6; {type: "tool.result", toolCallId: "k2", result: {output: "KIMI-NEXT"}})
  ' >"$d/wire.jsonl"
}
hfb_marked() { # mark by
  awk -F'\t' -v m="$1" -v b="$2" '$3 == m && $4 == b { n++ } END { print n + 0 }' "$T/home/.local/state/revamp/hook-block-marks.tsv"
}

@test "hook false blocks: the judge sends one decision and records the verdict" {
  hfb_judge_fixture; hfb_block s1
  hfb_transcript "NEXT-RESULT in $T/home/x by a@example.com"
  hfb_tty judge detached-start-needs-watch --preview; [ "$status" -eq 0 ]; [ ! -e "$T/sent-claude" ]
  [[ "$output" == "Would go to: claude (text)"* ]]
  [[ "$output" == *"Refused tool: Bash"* && "$output" == *"Next tool: Monitor"* && "$output" == *"NEXT-RESULT in ~/x by <email>"* ]]
  RUN_GOAL_JUDGE_PERSONAL=0 hfb judge detached-start-needs-watch; [ "$status" -eq 2 ]; [ ! -e "$T/sent-claude" ]
  hfb judge detached-start-needs-watch; [ "$status" -eq 0 ]; [[ "$output" == *"wrong (by claude)"* ]]
  grep -q 'Nothing in this call ran' "$T/sent-claude"
  run grep -E "SENTINEL|example.com|$T/home" "$T/sent-claude"; [ "$status" -eq 1 ]
  [ "$(hfb_marked wrong judge:claude)" -eq 1 ]
  [ ! -e "$T/text-in-argv" ]
}

@test "hook false blocks: a chat is judged only by the vendor that holds it" {
  hfb_judge_fixture; hfb_block codex-1; hfb_codex_chat codex-1
  hfb_row 2026-12-01T10:00:00.000Z detached-start-needs-watch session_k1 block
  hfb_kimi_chat session_k1
  hfb judge detached-start-needs-watch; [ "$status" -eq 0 ]
  grep -q CODEX-NEXT "$T/sent-codex"
  grep -q 'Only facts are given' "$T/sent-codex"   # the Kimi chat
  [ ! -e "$T/sent-claude" ]; [ ! -e "$T/kimi-called" ]; [ ! -e "$T/text-in-argv" ]
  run grep -E 'KIMI-NEXT|SENTINEL' "$T/sent-codex"; [ "$status" -eq 1 ]
  [ "$(hfb_marked wrong judge:codex)" -eq 2 ]
}

@test "hook false blocks: an unknown agent gets no verdict, a private folder facts only" {
  hfb_judge_fixture; hfb_block unknown-1
  hfb_block two-1; hfb_codex_chat two-1; hfb_transcript x two-1   # two vendors hold it
  hfb judge detached-start-needs-watch; [ "$status" -eq 1 ]; [[ "$output" == *"none of 2 blocks"* ]]
  [ "$(grep -c 'not-judged:no-single-place' "$T/home/.local/state/revamp/hook-block-marks.tsv")" -eq 2 ]
  [ ! -e "$T/sent-codex" ]; [ ! -e "$T/sent-claude" ]
  rm "$T/home/.local/state/revamp/hook-block-marks.tsv"
  : >"$T/home/.cache/agentbrew/hook-decisions.jsonl"; hfb_block s1
  local cwd
  for cwd in "$T/srv/private/app" "$T/srv/data"; do
    mkdir -p "$cwd"
    hfb_transcript "NEXT-RESULT" s1 "$cwd"
    hfb judge detached-start-needs-watch --preview; [ "$status" -eq 0 ]
    [[ "$output" == "Would go to: claude (facts)"* && "$output" == *"Tool: Bash"* && "$output" == *"Same call passed later: no"* ]]
    [[ "$output" != *NEXT-RESULT* && "$output" != *"Nothing in this call"* ]]
  done
}

@test "hook false blocks: a scan hit sends facts only" {
  hfb_judge_fixture; hfb_block s1
  hfb_transcript "zz-internal-term"
  hfb judge detached-start-needs-watch; [ "$status" -eq 0 ]
  grep -q 'Only facts are given' "$T/sent-claude"
  run grep -E 'zz-internal-term|Nothing in this call' "$T/sent-claude"; [ "$status" -eq 1 ]
}

# A report-only chat: the hook logs a would-block and nothing is refused.
hfb_quiet_chat() { # session, seconds of each call...
  local session="$1"; shift
  local n=0 at
  for at in "$@"; do
    n=$((n + 1))
    jq -nc --arg id "t$n" --arg t "2026-12-01T10:00:$at.000Z" --arg out "RESULT-$n" --arg cwd "$T/home/app" '
      {type: "assistant", timestamp: $t, cwd: $cwd, message: {content: [{type: "tool_use", id: $id, name: "Bash", input: {command: $id}}]}},
      {type: "user", timestamp: $t, message: {content: [{type: "tool_result", tool_use_id: $id, content: $out}]}}'
  done >"$T/home/.claude/projects/p/$session.jsonl"
}

@test "hook false blocks: repaired hooks and other refusal loggers retain the event" {
  local root="$REAL_DIR/../hooks" file name command event rc missing="" ran=""
  export HOME="$T/home" HOOK_DECISIONS_LOG="$T/rows" HOOK_REPORT_ONLY_FILE=/dev/null
  export CHAT_FACTS_FOREGROUND=1 XDG_STATE_HOME="$T/state"
  export ALWAYS_ON_DIR="$T/watch" ALWAYS_ON_PROJECTS="$T/projects" HOOK_PYTHON="$T/classifier"
  unset AGENTBREW_ALLOW_LOCAL_TESTS HOOK_SESSION_ID INPUT
  printf '#!/bin/sh\ncat >/dev/null\necho block\n' >"$HOOK_PYTHON"
  chmod +x "$HOOK_PYTHON"
  printf '%s\n' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1"}]}}' >"$T/chat"
  while IFS= read -r file; do
    name="${file##*/}"
    command="gh pr merge 1"
    case "$name" in
      no-destructive-commands.sh) command="npm publish --dry-run" ;;
      block-local-tests.sh) command="npm test" ;;
      pr-merge-preflight.sh|pr-merge-review-record.sh|always-on-watch-stop.sh|chat-facts.sh) ;;
      *)
        # Other guards need their own policies or external state to refuse.
        # This substitution proves the logger, not the hook itself.
        if ! grep -Eq '^INPUT="\$\(read_hook_stdin\)"$' "$file"; then
          missing="$missing $name"
          continue
        fi
        printf 'source "%s/lib/stdin-json.sh"\nsource "%s/lib/verdict.sh"\n' "$root" "$root" >"$T/intake"
        grep '^INPUT="\$(read_hook_stdin)"$' "$file" >>"$T/intake"
        echo 'verdict_block fixture check' >>"$T/intake"
        file="$T/intake" ;;
    esac
    if [ "$file" != "$T/intake" ]; then ran="$ran $name"; fi
    event="$(jq -nc --arg cwd "$REAL_DIR/.." --arg cmd "$command" --arg chat "$T/chat" --arg hook "$name" '
      {session_id:"fixture", tool_use_id:"t1", tool_name:"Bash", tool_input:{command:$cmd},
       cwd:$cwd, transcript_path:$chat, hook_event_name:(if $hook == "always-on-watch-stop.sh" or $hook == "chat-facts.sh" then "Stop" else "PreToolUse" end)}')"
    : >"$HOOK_DECISIONS_LOG"
    rc=0
    bash "$file" <<<"$event" 2>"$T/err" || rc=$?
    if [ "$name" = chat-facts.sh ]; then
      if [ "$rc" != 0 ] || ! jq -es 'length == 1 and (.[0] | .decision == "allow" and .event == "Stop" and .placeId == "t1")' "$HOOK_DECISIONS_LOG" >/dev/null; then
        missing="$missing $name"
      fi
    elif [ "$rc" != 2 ] || ! jq -es 'length == 1 and .[0].placeId == "t1"' "$HOOK_DECISIONS_LOG" >/dev/null; then
      missing="$missing $name"
    fi
  done < <(
    rg -l '\b(log_decision|verdict_block|verdict_stop_block)\b' "$root/checks" -g '*.sh' -g '!*.test.sh'
    printf '%s\n' "$root/checks/chat-facts.sh"
  )
  echo "missing:$missing"
  [ -z "$missing" ]
  for name in no-destructive-commands block-local-tests pr-merge-preflight pr-merge-review-record always-on-watch-stop chat-facts; do
    [[ " $ran " == *" $name.sh "* ]]
  done
}

@test "hook false blocks: Stop logging never reuses a previous turn" {
  export HOOK_DECISIONS_LOG="$T/rows"
  source "$REAL_DIR/../hooks/lib/log-decision.sh"
  local INPUT
  INPUT="$(jq -nc --arg path "$T/chat" '{session_id:"s",hook_event_name:"Stop",transcript_path:$path}')"
  printf '%s\n' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1"}]}}' \
    '{"type":"user","message":{"content":"new turn"}}' >"$T/chat"
  log_decision check block check
  printf '%s\n' '{"type":"response_item","payload":{"type":"function_call_output","call_id":"c1"}}' \
    '{"type":"response_item","payload":{"type":"message","role":"user","content":[]}}' >"$T/chat"
  log_decision check would-block check
  jq -es 'length == 2 and all(.[]; has("placeId") | not)' "$T/rows"
}

@test "hook false blocks: Stop IDs cannot cross a user turn" {
  hfb_judge_fixture
  local hook=verify-before-completion stamp=2026-12-01T10:00:08.000Z
  hfb_weeks "$hook 2026-11-28 2026-12-04"
  hfb_quiet_chat busy 01
  hfb_codex_chat rollout
  printf '%s\n' '{"type":"user","timestamp":"2026-12-01T10:00:07Z","message":{"content":"new turn"}}' >>"$HOME/.claude/projects/p/busy.jsonl"
  printf '%s\n' '{"type":"response_item","timestamp":"2026-12-01T10:00:07Z","payload":{"type":"message","role":"user","content":[]}}' >>"$HOME/.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-rollout.jsonl"
  hfb_row "$stamp" "$hook" busy would-block check "" t1
  hfb_row "$stamp" "$hook" rollout would-block check "" c2
  hfb judge "$hook"
  [ "$status" -eq 1 ]
  [ "$(grep -c 'not-judged:wrong-turn' "$HOME/.local/state/revamp/hook-block-marks.tsv")" -eq 2 ]
}

@test "hook false blocks: an exact refusal uses feedback and skips a parallel sibling" {
  hfb_judge_fixture
  local hook=detached-start-needs-watch chat="$HOME/.claude/projects/p/s1.jsonl"
  hfb_audit "$hook 2026-11-28 2026-12-04"
  hfb_transcript NEXT
  jq -cs '.[0],.[1],(.[1] | .message.content[1].id="parallel"),.[2],.[3],.[4]' "$chat" >"$T/items"
  jq -c . "$T/items" >"$chat"
  hfb_row 2026-12-01T10:00:00.000Z "$hook" s1 block check Bash t1
  hfb judge "$hook"
  [ "$status" -eq 0 ]
  grep -q 'Nothing in this call ran' "$T/sent-claude"
  grep -q NEXT "$T/sent-claude"
}

@test "hook false blocks: a Stop ID keeps the actual refusal feedback" {
  hfb_judge_fixture
  local hook=retry-failed-before-stop
  hfb_audit "$hook 2026-11-28 2026-12-04"
  hfb_quiet_chat busy 01
  printf '%s\n' '{"type":"user","timestamp":"2026-12-01T10:00:02Z","isMeta":true,"message":{"content":"Stop hook feedback: [hook retry-failed-before-stop] RETRY-DETAIL"}}' >>"$HOME/.claude/projects/p/busy.jsonl"
  hfb_row 2026-12-01T10:00:02.000Z "$hook" busy block "asked to check unresolved tool failures" "" t1
  hfb judge "$hook"
  [ "$status" -eq 0 ]
  grep -q RETRY-DETAIL "$T/sent-claude"
}

@test "hook false blocks: a Stop without an ID ignores a lone unfinished subagent call" {
  hfb_judge_fixture
  local hook=verify-before-completion path="$HOME/.claude/projects/p/s1/subagents"
  hfb_weeks "$hook 2026-11-28 2026-12-04"
  mkdir -p "$path"
  hfb_quiet_chat s1 01
  head -1 "$HOME/.claude/projects/p/s1.jsonl" >"$path/worker.jsonl"
  : >"$HOME/.claude/projects/p/s1.jsonl"
  hfb_row 2026-12-01T10:00:02Z "$hook" s1 would-block check "" "" Stop
  hfb judge "$hook"
  [ "$status" -eq 1 ]
  [[ "$output" == *"not-judged, missing-stop-id"* ]]
}

@test "hook false blocks: a Stop without an ID requires actual Stop feedback" {
  hfb_judge_fixture
  local hook=detached-start-needs-watch
  hfb_audit "$hook 2026-11-28 2026-12-04"
  hfb_transcript NEXT
  hfb_row 2026-12-01T10:00:00Z "$hook" s1 block check "" "" Stop
  hfb_row 2026-12-01T10:00:00Z "$hook" feedback block check "" "" Stop
  printf '%s\n' '{"type":"user","timestamp":"2026-12-01T10:00:00Z","isMeta":true,"message":{"content":"Stop hook feedback: [hook detached-start-needs-watch] DETAIL"}}' >"$HOME/.claude/projects/p/feedback.jsonl"
  hfb judge "$hook"
  [ "$status" -eq 0 ]
  [[ "$output" == *"not-judged, missing-stop-id"* ]]
  [ "$(hfb_marked wrong judge:claude)" -eq 1 ]
}

hfb_call_copies() { # which files have a result: subagent, both or neither
  hfb_judge_fixture
  local project="$HOME/.claude/projects/p"
  local sub="$project/s1/subagents"
  mkdir -p "$sub"
  hfb_audit "detached-start-needs-watch 2026-11-28 2026-12-04"
  hfb_transcript MAIN-NEXT
  sed 's/MAIN-NEXT/SUBAGENT-NEXT/' "$project/s1.jsonl" >"$sub/worker.jsonl"
  if [ "$1" != both ]; then
    sed -i.bak '3,$d' "$project/s1.jsonl"
  fi
  if [ "$1" = neither ]; then
    # A result in a different file or after another prompt cannot finish either copy.
    sed -n '3p' "$sub/worker.jsonl" >"$sub/orphan.jsonl"
    jq -cs '.[0],.[1],.[0],.[2]' "$sub/worker.jsonl" >"$T/later-turn"
    cp "$T/later-turn" "$sub/worker.jsonl"
  fi
  hfb_row 2026-12-01T10:00:00Z detached-start-needs-watch s1 block check Bash "${2-t1}"
  hfb judge detached-start-needs-watch
}

@test "hook false blocks: a call ID keeps the subagent copy with its refusal" {
  hfb_call_copies subagent
  [ "$status" -eq 0 ]
  grep -q SUBAGENT-NEXT "$T/sent-claude"
}

@test "hook false blocks: a legacy refusal stays with its subagent call" {
  hfb_call_copies subagent ""
  [ "$status" -eq 0 ]
  grep -q SUBAGENT-NEXT "$T/sent-claude"
}

@test "hook false blocks: two complete copies count once and the first wins" {
  hfb_call_copies both
  [ "$status" -eq 0 ]
  grep -q MAIN-NEXT "$T/sent-claude"
  ! grep -q SUBAGENT-NEXT "$T/sent-claude"
}

@test "hook false blocks: unfinished copies cannot borrow another result" {
  hfb_call_copies neither
  [ "$status" -eq 1 ]
  [[ "$output" == *"not-judged, missing-result"* ]]
  [ ! -e "$T/sent-claude" ]
}

hfb_copied_next() { # place ID (empty for legacy), next tool, same call passed
  hfb_judge_fixture
  local project="$HOME/.claude/projects/p" hook=detached-start-needs-watch
  mkdir -p "$project/s1/subagents"
  hfb_audit "$hook 2026-11-28 2026-12-04"
  hfb_transcript MAIN-NEXT
  # Both files have t2, but only the subagent has the refusal of t1.
  jq -cs --arg tool "$2" '
    if $tool == "Bash" then .[3].message.content[0] = (.[1].message.content[1] + {id:"t2"}) else . end
    | .[]' "$project/s1.jsonl" >"$T/calls"
  sed '3d' "$T/calls" >"$project/s1.jsonl"
  sed 's/MAIN-NEXT/SUBAGENT-NEXT/' "$T/calls" >"$project/s1/subagents/worker.jsonl"
  hfb_row 2026-12-01T10:00:00Z "$hook" s1 block check Bash "$1"
  HTTPS_PROXY=https://proxy.example.com hfb judge "$hook" --preview
  [ "$status" -eq 0 ]
  [[ "$output" == *"Same call passed later: $3"* ]]
  hfb judge "$hook"
  [ "$status" -eq 0 ]
  grep -q "Next tool: $2" "$T/sent-claude"
  grep -q SUBAGENT-NEXT "$T/sent-claude"
  ! grep -q MAIN-NEXT "$T/sent-claude"
}

@test "hook false blocks: a call ID keeps the subagent's copied retry" {
  hfb_copied_next t1 Bash yes
}

@test "hook false blocks: a legacy refusal keeps the subagent's copied retry" {
  hfb_copied_next "" Bash yes
}

@test "hook false blocks: a different copied tool remains the next call" {
  hfb_copied_next t1 Monitor no
}

@test "hook false blocks: a refusal without a result cannot use a sibling" {
  hfb_judge_fixture
  local hook=detached-start-needs-watch
  hfb_audit "$hook 2026-11-28 2026-12-04"
  hfb_quiet_chat s1 01 01
  sed -i.bak '2d' "$HOME/.claude/projects/p/s1.jsonl"
  hfb_row 2026-12-01T10:00:01Z "$hook" s1 block check Bash t1
  hfb judge "$hook"
  [ "$status" -eq 1 ]
  [[ "$output" == *"not-judged, missing-result"* ]]
  [ ! -e "$T/sent-claude" ]
}

@test "hook false blocks: copied requests and host notices preserve the failed call" {
  hfb_judge_fixture
  local hook=retry-failed-before-stop
  hfb_audit "$hook 2026-11-28 2026-12-04"
  # The copied request from retry-failed-before-stop.test.sh (#2524), plus an assistant replay.
  jq -nc --arg cwd "$HOME/app" '
    {type:"tool_use",id:"z1",name:"Bash",input:{command:"make check"}} as $call |
    {type:"tool_result",tool_use_id:"z1",is_error:true,content:"Exit code 2"} as $result |
    ({type:"user",message:{content:"go"},cwd:$cwd},
     {type:"assistant",message:{content:[$call]}},
     {type:"user",message:{content:[$result]}},
     {type:"api-request-blob",message:{content:[$call,$result]}},
     {type:"assistant",message:{content:[$call]}},
     {type:"user",isMeta:true,message:{content:"notice"}},
     {type:"user",isCompactSummary:true,message:{content:"summary"}},
     {type:"user",origin:{kind:"task-notification"},message:{content:"notice"}},
     {type:"user",message:{content:[{type:"text",text:" <task-notification>"}]}})
    | .timestamp="2026-12-01T10:00:01Z"' >"$HOME/.claude/projects/p/s1.jsonl"
  hfb_row 2026-12-01T10:00:02Z "$hook" s1 block check "" z1
  hfb judge "$hook"
  [ "$status" -eq 0 ]
  [ "$(hfb_marked wrong judge:claude)" -eq 1 ]
}

@test "hook false blocks: a Stop place survives busy turns and simultaneous hooks without guessing" {
  hfb_judge_fixture
  local hook=verify-before-completion stamp=2026-12-01T10:00:07.000Z
  hfb_weeks "$hook 2026-11-28 2026-12-04"
  hfb_quiet_chat busy 01 02 03
  hfb_row "$stamp" "$hook" busy would-block check "" t3
  hfb_row "$stamp" another-hook busy would-block
  hfb_codex_chat rollout
  hfb_row "$stamp" "$hook" rollout would-block check "" c2
  hfb_quiet_chat single 01
  hfb_row "$stamp" "$hook" single would-block check "" t3
  hfb_row "$stamp" "$hook" single would-block legacy
  hfb_quiet_chat duplicate 01 02
  sed -i.bak 's/"id":"t2"/"id":"t1"/' "$T/home/.claude/projects/p/duplicate.jsonl"
  hfb_row "$stamp" "$hook" duplicate would-block check "" t1
  hfb judge "$hook"
  [ "$status" -eq 0 ]
  [[ "$output" == *"not-judged, id-not-found"* && "$output" == *"not-judged, id-not-unique"* ]]
  grep -q RESULT-3 "$T/sent-claude"
  grep -q CODEX-NEXT "$T/sent-codex"
  [ "$(hfb_marked wrong judge:claude)" -eq 2 ]
  [ "$(hfb_marked wrong judge:codex)" -eq 1 ]
}

@test "hook false blocks: refusal IDs cannot fall back to an unrelated hook result" {
  hfb_judge_fixture
  local hook=detached-start-needs-watch stamp=2026-12-01T10:00:00.000Z
  hfb_audit "$hook 2026-11-28 2026-12-04"
  hfb_transcript NEXT
  hfb_row "$stamp" "$hook" s1 block check Bash t1
  hfb_row "$stamp" "$hook" s1 block check Bash missing
  hfb judge "$hook"
  [ "$status" -eq 0 ]
  [[ "$output" == *"not-judged, id-not-found"* ]]
  [ "$(hfb_marked wrong judge:claude)" -eq 1 ]
  grep -q NEXT "$T/sent-claude"
}

@test "hook false blocks: only refusal and report rows carry a bounded host call ID" {
  export HOOK_DECISIONS_LOG="$T/rows"
  source "$REAL_DIR/../hooks/lib/log-decision.sh"
  local chat="$T/synthetic.jsonl" INPUT id
  for id in toolu_01ABC call_123; do
    INPUT="$(jq -nc --arg id "$id" '{hook_event_name:"PreToolUse",session_id:"s",tool_use_id:$id,tool_name:"Bash",tool_input:{command:"SENTINEL"}}')"
    log_decision example block check
    log_decision example allow check
  done
  INPUT="$(jq -nc --arg path "$chat" '{hook_event_name:"Stop",session_id:"s",transcript_path:$path,stop_hook_active:false}')"
  log_decision example block check
  printf '%s\n' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"SENTINEL"}]}}' >"$chat"
  printf '{"type":' >>"$chat"
  log_decision example would-block check
  printf '%070000d\n' 0 >>"$chat"
  log_decision example block check
  printf '%s\n' '{"type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":"SENTINEL"}}' >>"$chat"
  log_decision example would-block check
  jq -es 'map(.placeId) == ["toolu_01ABC",null,"call_123",null,null,"t1",null,"c1"]' "$T/rows"
  ! grep -Eq 'SENTINEL|synthetic.jsonl|Bash' "$T/rows"
}

@test "hook false blocks: a would-block is placed by session and time, or not judged" {
  hfb_judge_fixture
  local hook=detached-start-needs-watch marks="$T/home/.local/state/revamp/hook-block-marks.tsv"
  hfb_weeks "$hook 2026-11-28 2026-12-04"
  hfb_row 2026-12-01T10:00:02.000Z "$hook" good would-block "would block: x"
  hfb_quiet_chat good 01 05
  hfb_row 2026-12-01T10:00:02.000Z "$hook" two would-block "would block: x"
  hfb_row 2026-12-01T10:00:02.500Z other-hook two would-block "would block: x"
  hfb_quiet_chat two 01 05
  hfb_row 2026-12-01T10:00:02.000Z "$hook" parallel would-block "would block: x"
  hfb_quiet_chat parallel 01 01
  hfb_row 2026-12-01T10:00:02.000Z "$hook" gone would-block "would block: x"
  hfb_row 2026-12-01T10:00:02.000Z "$hook" named would-block "would block: x" Bash
  hfb_quiet_chat named 01
  hfb_row 2026-12-01T10:00:02.000Z "$hook" wrongtool would-block "would block: x" Edit
  hfb_quiet_chat wrongtool 01
  hfb judge "$hook"; [ "$status" -eq 0 ]
  [[ "$output" == *"not-judged, two-hooks-in-one-second"* && "$output" == *"not-judged, no-single-place"* ]]
  grep -q 'RESULT-1' "$T/sent-claude"; grep -q 'RESULT-2' "$T/sent-claude"
  [ "$(hfb_marked wrong judge:claude)" -eq 2 ]
  [ "$(grep -c 'not-judged:' "$marks")" -eq 4 ]
  hfb ready "$hook"; [ "$status" -eq 0 ]
  [ "$output" = "$hook: 2 false blocks in 2 sampled of 6 would-blocks (2026-11-28 to 2026-12-04); report-only week, wrong 100%, 95% range 34-100%; 4 not judged, replaced" ]
}

@test "hook false blocks: a stop refusal of another hook is never taken" {
  hfb_judge_fixture; hfb_block s1
  # Start another week just after the judge reads the original week.
  cat >>"$T/home/.config/oss-readiness/oss-readiness.env" <<'STUB'
printf 'detached-start-needs-watch\t2026-12-07\t2026-12-13\n' >>"$HOME/.local/state/revamp/hook-audit-weeks.tsv"
STUB
  jq -nc '{type: "user", timestamp: "2026-12-01T10:00:01.000Z", isMeta: true,
    message: {content: "Stop hook feedback: [hook other-hook] no"}}' >"$T/home/.claude/projects/p/s1.jsonl"
  hfb judge detached-start-needs-watch; [[ "$output" == *"not-judged, no-single-place"* ]]
  [ ! -e "$T/sent-claude" ]; [ ! -e "$T/sent-codex" ]
  # every decision left out: incomplete, as `ready` says
  [ "$status" -eq 1 ]; [[ "$output" == *"none of 1 blocks could be judged"* && "$output" != *"has a mark"* ]]
  grep -q '2026-12-13' "$HOME/.local/state/revamp/hook-audit-weeks.tsv"
}

@test "hook false blocks: a stale call is never taken" {
  hfb_judge_fixture
  hfb_weeks "detached-start-needs-watch 2026-11-28 2026-12-04"
  hfb_row 2026-12-01T10:05:00.000Z detached-start-needs-watch old would-block "would block: x"
  hfb_quiet_chat old 01
  hfb judge detached-start-needs-watch; [ "$status" -eq 1 ]; [[ "$output" == *"not-judged, no-single-place"* ]]
  [ ! -e "$T/sent-claude" ]; [ ! -e "$T/sent-codex" ]
}

@test "hook false blocks: nothing is taken from another turn" {
  hfb_judge_fixture
  local hook=detached-start-needs-watch chat="$T/home/.claude/projects/p"
  hfb_weeks "$hook 2026-11-28 2026-12-04"
  hfb_row 2026-12-01T10:00:03.000Z "$hook" turn would-block "would block: x"
  hfb_quiet_chat turn 01
  jq -nc '{type: "user", timestamp: "2026-12-01T10:00:02.000Z", message: {content: "new turn"}}' >>"$chat/turn.jsonl"
  hfb judge "$hook"; [ "$status" -eq 1 ]; [ ! -e "$T/sent-claude" ]
  # the call after a refusal is never looked for past the next user message
  rm "$T/home/.local/state/revamp/hook-block-marks.tsv" "$T/home/.config/agentbrew/hook-report-only.tsv"
  : >"$T/home/.cache/agentbrew/hook-decisions.jsonl"; hfb_block s1; hfb_transcript LATER-TURN
  awk 'NR == 4 { print "{\"type\":\"user\",\"timestamp\":\"2026-12-01T10:00:02Z\",\"message\":{\"content\":\"new turn\"}}" } { print }' \
    "$chat/s1.jsonl" >"$T/s1.jsonl"; mv "$T/s1.jsonl" "$chat/s1.jsonl"
  hfb_tty judge "$hook" --preview; [ "$status" -eq 0 ]
  [[ "$output" == *"Next tool: none"* && "$output" != *LATER-TURN* ]]
}

@test "hook false blocks: a user message that quotes a hook is no refusal" {
  hfb_judge_fixture; hfb_block s1; hfb_block codex-1
  jq -nc '{type: "user", timestamp: "2026-12-01T10:00:00.000Z",
    message: {content: "Stop hook feedback: [hook detached-start-needs-watch] SENTINEL"}}' >"$T/home/.claude/projects/p/s1.jsonl"
  mkdir -p "$T/home/.codex/sessions/2026/12/01"
  jq -nc '{timestamp: "2026-12-01T10:00:00Z", type: "response_item", payload: {type: "message", role: "user",
    content: [{type: "input_text", text: "[hook detached-start-needs-watch] SENTINEL"}]}}' \
    >"$T/home/.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-codex-1.jsonl"
  hfb judge detached-start-needs-watch; [ "$status" -eq 1 ]
  [ ! -e "$T/sent-claude" ]; [ ! -e "$T/sent-codex" ]
}

@test "hook false blocks: another provider in the settings means facts only" {
  hfb_judge_fixture; hfb_block s1; hfb_transcript NEXT-RESULT
  printf '{"env":{"ANTHROPIC_BASE_URL":"https://llm.example.com"}}' >"$T/home/.claude/settings.json"
  hfb judge detached-start-needs-watch --preview; [ "$status" -eq 0 ]
  [[ "$output" == "Would go to: claude (facts)"* && "$output" != *NEXT-RESULT* ]]
  : >"$T/home/.cache/agentbrew/hook-decisions.jsonl"; hfb_block codex-1; hfb_codex_chat codex-1
  printf 'model_provider = "local"\n' >"$T/home/.codex/config.toml"
  hfb judge detached-start-needs-watch --preview; [ "$status" -eq 0 ]
  [[ "$output" == "Would go to: codex (facts)"* && "$output" != *CODEX-NEXT* ]]
}

@test "hook false blocks: a Codex project config or an unknown folder means facts only" {
  hfb_judge_fixture; hfb_block codex-1
  mkdir -p "$T/work/.codex" "$T/work/app"; : >"$T/work/.codex/config.toml"
  local cwd
  for cwd in "$T/work/app" ""; do
    hfb_codex_chat codex-1 "$cwd"
    hfb judge detached-start-needs-watch --preview; [[ "$output" == "Would go to: codex (facts)"* ]]
  done
  # the user's own ~/.codex/config.toml is not a project file
  : >"$T/home/.codex/config.toml"; hfb_codex_chat codex-1 "$T/home/app"
  hfb judge detached-start-needs-watch --preview; [[ "$output" == "Would go to: codex (text)"* ]]
}

hfb_long() { # marker, start: 5000 characters with the marker at that place
  python3 -I -c 'import sys; m, at = sys.argv[1], int(sys.argv[2]); print("x" * (at - 1) + " " + m + " " + "y" * (4998 - at - len(m)))' "$1" "$2"
}
hfb_facts_only() { # the judge preview holds no chat text
  hfb judge detached-start-needs-watch --preview; [ "$status" -eq 0 ]
  [[ "$output" == "Would go to: claude (facts)"* && "$output" != *"Nothing in this call"* ]]
}

@test "hook false blocks: the scans read the full text before any cut" {
  hfb_judge_fixture; hfb_block s1
  local marker=zzfake-0123456789-made-up-token
  printf '#!/bin/sh\nif grep -q %s; then exit 1; fi\n' "$marker" >"$T/bin/gitleaks"
  hfb_transcript "$(hfb_long "$marker" 980)"; hfb_facts_only
  hfb_transcript "$(hfb_long zz-internal-term 990)"; hfb_facts_only
  : >"$T/home/.cache/agentbrew/hook-decisions.jsonl"
  hfb_weeks "detached-start-needs-watch 2026-11-28 2026-12-04"
  rm "$T/home/.local/state/revamp/hook-audit-weeks.tsv"
  hfb_row 2026-12-01T10:00:02.000Z detached-start-needs-watch good would-block "$(printf '%0190d' 0) $marker"
  hfb_quiet_chat good 01
  hfb judge detached-start-needs-watch --preview; [[ "$output" == "Would go to: claude (facts)"* ]]
}

@test "hook false blocks: a bare or capital private folder name means facts only" {
  hfb_judge_fixture; hfb_block s1
  local text
  for text in '{"path": "private"}' 'ls private' 'git -C data log' 'cat Private/a.csv'; do
    hfb_transcript "$text"; hfb_facts_only
  done
}

@test "hook false blocks: only an absolute lower-case system path is not a private folder" {
  hfb_judge_fixture; hfb_block s1
  local text
  for text in 'cat ./Private/tmp/x' 'ls work/private/var/x' 'cat ~/private/tmp/x' 'ls /Private/tmp/x' 'ls "$HOME"/private/etc/x'; do
    hfb_transcript "$text"; hfb_facts_only
  done
  for text in 'ls /private/tmp/x' '{"path": "/private/var/x"}' 'D=/private/etc'; do
    hfb_transcript "$text"
    hfb judge detached-start-needs-watch --preview; [ "$status" -eq 0 ]; [[ "$output" == "Would go to: claude (text)"* ]]
  done
}

@test "hook false blocks: an escaped new line or tab does not hide a private name" {
  hfb_judge_fixture; hfb_block s1
  local name gap file="$T/home/.claude/projects/p/s1.jsonl"
  for name in private data; do
    for gap in $'\n' $'\n\t'; do
      hfb_transcript NEXT-RESULT
      jq -c --arg c "cd ~/apps/x$gap$name/report.sh" 'walk(if . == "INPUT-SENTINEL" then $c else . end)' "$file" >"$file.new"
      mv "$file.new" "$file"; hfb_facts_only
    done
  done
  # json.dumps writes é as an escape: only the raw text shows that this is no system folder
  hfb_transcript NEXT-RESULT
  jq -c --arg c "cat café/private/tmp/report" 'walk(if . == "INPUT-SENTINEL" then $c else . end)' "$file" >"$file.new"
  mv "$file.new" "$file"; hfb_facts_only
  # a result can hold escaped text too: the private pattern reads it unescaped
  printf "OSS_READINESS_INTERNAL_PATTERN='(^|[^a-z])zz-internal-term'\n" >"$T/home/.config/oss-readiness/oss-readiness.env"
  hfb_transcript '{"out":"a\nzz-internal-term"}'; hfb_facts_only
}

@test "hook false blocks: a refused retry is not a passed retry" {
  hfb_judge_fixture; hfb_block codex-1; hfb_codex_chat codex-1
  printf 'model_provider = "local"\n' >"$T/home/.codex/config.toml" # facts only
  local file
  file="$(echo "$T"/home/.codex/sessions/2026/12/01/*-codex-1.jsonl)"
  retry() { # second, output: the refused call once more
    jq -nc --arg s "2026-12-01T10:00:$1" --arg out "$2" '
      {timestamp: ($s + ".000Z"), type: "response_item", payload: {type: "custom_tool_call", call_id: ("r" + $s), name: "exec", input: "INPUT-SENTINEL"}},
      {timestamp: ($s + ".500Z"), type: "response_item", payload: {type: "custom_tool_call_output", call_id: ("r" + $s), output: $out}}' >>"$file"
  }
  facts() { hfb judge detached-start-needs-watch --preview; [ "$status" -eq 0 ]; [[ "$output" == *"Exit status: blocked"* && "$output" == *"Same call passed later: $1"* ]]; }
  facts no
  retry 10 '[hook detached-start-needs-watch] Nothing in this call ran'; facts no
  retry 20 'output with no exit code'; facts unknown
  retry 30 'Exit code: 0'; facts yes
}

@test "hook false blocks: two equal log rows are two decisions" {
  export REVAMP_NOW_EPOCH=1796650000 # 2026-12-07
  hfb_scanners; hfb_weeks "hook-a 2026-11-28 2026-12-04"
  hfb_row 2026-12-01T10:00:00.000Z hook-a; hfb_row 2026-12-01T10:00:00.000Z hook-a
  hfb list; [ "$status" -eq 0 ]; [ "$(cut -f1 <<<"$output" | sort -u | wc -l | tr -d ' ')" -eq 2 ]
  hfb sample hook-a; [ "$(wc -l <<<"$output" | tr -d ' ')" -eq 2 ]
  hfb mark "$(hfb_id 1)" wrong; hfb ready hook-a; [ "$status" -eq 1 ]; [[ "$output" == *"1 of 2 would-blocks have no mark"* ]]
}

@test "hook false blocks: a private reference in the tool input or folder means facts only" {
  hfb_judge_fixture; hfb_block s1
  local file="$T/home/.claude/projects/p/s1.jsonl"
  hfb_transcript NEXT-RESULT
  jq -c 'walk(if . == "INPUT-SENTINEL" then "cat zz-internal-term" else . end)' "$file" >"$file.new"
  mv "$file.new" "$file"; hfb_facts_only
  mkdir -p "$T/zz-internal-term/app"; hfb_transcript NEXT-RESULT s1 "$T/zz-internal-term/app"; hfb_facts_only
}

@test "hook false blocks: chat text of one vendor never goes to the other vendor's program" {
  hfb_judge_fixture; hfb_block s1; hfb_transcript CLAUDE-NEXT
  hfb_block codex-1; hfb_codex_chat codex-1
  hfb judge detached-start-needs-watch; [ "$status" -eq 0 ]
  grep -q CLAUDE-NEXT "$T/sent-claude"; grep -q CODEX-NEXT "$T/sent-codex"
  run grep CLAUDE-NEXT "$T/sent-codex"; [ "$status" -eq 1 ]
  run grep CODEX-NEXT "$T/sent-claude"; [ "$status" -eq 1 ]
}

@test "hook false blocks: an escaped letter does not hide a private name" {
  hfb_judge_fixture; hfb_block s1
  local text
  for text in 'cat \u0070rivate/report' 'see zz-inte\u0072nal-term'; do
    hfb_transcript "$text"; hfb_facts_only
  done
}

@test "hook false blocks: one judge run keeps the week it started with" {
  hfb_judge_fixture; hfb_block s1; hfb_transcript NEXT-RESULT
  cat >"$T/bin/claude" <<STUB
#!/bin/sh
if [ "\$1" = auth ]; then echo '{"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'; exit 0; fi
cat >/dev/null
f='$T/home/.local/state/revamp/hook-audit-weeks.tsv'
sed 's/2026-11-28/2026-12-07/; s/2026-12-04/2026-12-13/' "\$f" | tail -n 1 >>"\$f"
echo "Verdict: wrong"
STUB
  hfb judge detached-start-needs-watch; [ "$status" -eq 0 ]
  [[ "$output" == *"the whole sample has a mark"* ]]
}

@test "hook false blocks: sample and list show no private reason" {
  export REVAMP_NOW_EPOCH=1796650000 # 2026-12-07
  hfb_scanners
  printf '#!/bin/sh\nif grep -q zzfake-made-up-token; then exit 1; fi\n' >"$T/bin/gitleaks"
  hfb_weeks "hook-a 2026-11-28 2026-12-04"
  local reason s=0
  for reason in 'blocked: cat ~/Private/payroll.csv' "$(printf '%0300d' 0) zzfake-made-up-token" \
    'blocked: see zz-internal-term' 'blocked: a plain reason'; do
    s=$((s + 1)); hfb_row "2026-12-01T10:00:0$s.000Z" hook-a "s$s" would-block "$reason"
  done
  local cmd
  for cmd in list 'sample hook-a'; do
    hfb $cmd; [ "$status" -eq 0 ]
    [ "$(grep -c '\[hidden: private text\]$' <<<"$output")" -eq 3 ]
    [[ "$output" == *"blocked: a plain reason"* && "$output" != *payroll* && "$output" != *internal-term* && "$output" != *0000000000* ]]
  done
  rm "$T/home/.config/oss-readiness/oss-readiness.env" # nothing to scan with: every reason is hidden
  hfb list; [ "$status" -eq 0 ]; [[ "$output" != *"a plain reason"* && "$output" == *"[hidden: private text]"* ]]
}

@test "hook false blocks: an owner mark wins, also one made while the model answers" {
  hfb_judge_fixture; hfb_block s1; hfb_transcript NEXT-RESULT
  local marks="$T/home/.local/state/revamp/hook-block-marks.tsv" id
  hfb sample detached-start-needs-watch; id="${output%%$'\t'*}"
  cat >"$T/bin/claude" <<STUB
#!/bin/sh
if [ "\$1" = auth ]; then echo '{"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'; exit 0; fi
cat >/dev/null
mkdir -p '$T/home/.local/state/revamp'
printf 'id\thook\tmark\tby\tdate\n%s\tdetached-start-needs-watch\tright\towner\t2026-12-07\n' '$id' >'$marks'
echo "Verdict: wrong"
STUB
  hfb judge detached-start-needs-watch; [ "$status" -eq 0 ]
  run grep "judge:" "$marks"; [ "$status" -eq 1 ]
  hfb mark "$id" wrong --by judge:later; hfb sample detached-start-needs-watch; [[ "$output" == *$'\tright\t'* ]]
}

@test "hook false blocks: one judge run at a time, and --limit counts model calls" {
  hfb_judge_fixture; hfb_block s1; hfb_transcript NEXT-RESULT
  local n
  for n in 2 3; do hfb_block "s$n"; hfb_transcript NEXT-RESULT "s$n"; done
  for n in 1 2 3; do hfb_block "lost$n"; done
  mkdir -p "$T/home/.local/state/revamp"
  exec 7>>"$T/home/.local/state/revamp/hook-judge.lock"
  python3 -I -c 'import fcntl; fcntl.flock(7, fcntl.LOCK_EX)'
  hfb judge detached-start-needs-watch; [ "$status" -eq 1 ]; [[ "$output" == *"another judge run"* ]]; [ ! -e "$T/sent-claude" ]
  exec 7>&-
  hfb judge detached-start-needs-watch --limit 2
  [ "$(grep -c '^Hook:' "$T/sent-claude")" -eq 2 ]
}

@test "hook false blocks: a week with no rows is no data, not ready" {
  hfb_judge_fixture; hfb_block s1
  : >"$T/home/.cache/agentbrew/hook-decisions.jsonl"
  hfb ready detached-start-needs-watch; [ "$status" -eq 1 ]; [[ "$output" == *"no data"* ]]
  hfb report; [[ "$output" == *"no data"* ]]
}

@test "hook false blocks: an empty, garbled or late answer leaves no mark" {
  hfb_judge_fixture; hfb_block s1; hfb_transcript NEXT-RESULT
  local answer
  for answer in ':' 'echo "Verdict: maybe"' 'exec sleep 20'; do
    cat >"$T/bin/claude" <<STUB
#!/bin/sh
if [ "\$1" = auth ]; then echo '{"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'; exit 0; fi
cat >/dev/null
$answer
STUB
    REVAMP_JUDGE_TIMEOUT=3 hfb judge detached-start-needs-watch; [ "$status" -eq 1 ]
    [[ "$output" == *"no mark ("* ]]
    [ ! -e "$T/home/.local/state/revamp/hook-block-marks.tsv" ]
  done
  [[ "$output" == *"timed out"* ]]
}

@test "hook false blocks: a scan hit or a missing scanner sends nothing" {
  hfb_judge_fixture; hfb_block s1; hfb_transcript NEXT-RESULT
  printf '#!/bin/sh\nexit 1\n' >"$T/bin/gitleaks"
  hfb judge detached-start-needs-watch; [[ "$output" == *"held back"* ]]; [ ! -e "$T/sent-claude" ]
  rm "$T/bin/gitleaks"
  ln -s "$(command -v node)" "$T/bin/node"; ln -s "$(command -v python3)" "$T/bin/python3"
  PATH="$T/bin:/usr/bin:/bin" hfb judge detached-start-needs-watch; [ "$status" -eq 2 ]
  [[ "$output" == *"a tool is missing"* ]]; [ ! -e "$T/sent-claude" ]
}

@test "hook false blocks: a deleted worktree means facts only" {
  local v
  for v in codex claude; do
    hfb_judge_fixture; rm -f "$T/home/.cache/agentbrew/hook-decisions.jsonl"; hfb_block "gone-$v"; mkdir -p "$T/wt-$v"
    if [ "$v" = codex ]; then hfb_codex_chat "gone-$v" "$T/wt-$v"; else hfb_transcript NEXT-RESULT "gone-$v" "$T/wt-$v"; fi
    hfb judge detached-start-needs-watch --preview; [[ "$output" == "Would go to: $v (text)"* ]]
    rmdir "$T/wt-$v"
    hfb judge detached-start-needs-watch --preview; [[ "$output" == "Would go to: $v (facts)"* ]]
  done
}

@test "hook false blocks: a result of a later turn is not sent" {
  hfb_judge_fixture; hfb_block s1; hfb_transcript LATE-RESULT
  local chat="$T/home/.claude/projects/p/s1.jsonl"
  { head -n 4 "$chat"; jq -nc '{type: "user", timestamp: "2026-12-01T10:00:05Z", message: {content: "new turn"}}'
    tail -n +5 "$chat"; } >"$T/s1.jsonl"; mv "$T/s1.jsonl" "$chat"
  hfb judge detached-start-needs-watch; grep -q '(no result)' "$T/sent-claude"
  run grep LATE-RESULT "$T/sent-claude"; [ "$status" -eq 1 ]
}

@test "hook false blocks: a stop record that names another hook in its marker is not taken" {
  hfb_judge_fixture; hfb_block s1
  jq -nc '{type: "user", timestamp: "2026-12-01T10:00:01.000Z", isMeta: true,
    message: {content: "Stop hook feedback: [hook other-hook] retry detached-start-needs-watch"}}' \
    >"$T/home/.claude/projects/p/s1.jsonl"
  hfb judge detached-start-needs-watch; [[ "$output" == *"not-judged, no-single-place"* ]]
  [ ! -e "$T/sent-claude" ]
}

@test "hook false blocks: a redirected preview prints counts for text and shows facts" {
  hfb_judge_fixture; hfb_block s1; hfb_transcript NEXT-RESULT
  hfb judge detached-start-needs-watch --preview; [ "$status" -eq 0 ]
  [[ "$output" == "Would go to: claude (text)"* && "$output" == *"not a terminal"* && "$output" == *" bytes, "* ]]
  [[ "$output" != *NEXT-RESULT* && "$output" != *"Nothing in this call"* ]]
  [ -e "$T/scan-files" ]; [ ! -s "$T/scan-files" ] # the scanners read a pipe
  rmdir "$T/home/app"
  hfb judge detached-start-needs-watch --preview; [ "$status" -eq 0 ]
  [[ "$output" == "Would go to: claude (facts)"* && "$output" == *"Tool: Bash"* && "$output" != *NEXT-RESULT* ]]
}

@test "hook false blocks: start and audit for one hook cannot both succeed" {
  local id state="$T/home/.local/state/revamp" holder a b ra=0 rb=0
  id="$(awk '/^  - id:/ { print $3; exit }' "$REAL_DIR/../hooks/manifest.yaml")"
  mkdir -p "$state"
  # Hold the lock, so that both processes are at it at the same time.
  python3 -I -c 'import fcntl,sys,time; f=open(sys.argv[1],"a"); fcntl.flock(f,fcntl.LOCK_EX); open(sys.argv[2],"w").close(); time.sleep(3)' \
    "$state/hook-weeks.lock" "$T/held" 3>&- & holder=$!
  while [ ! -e "$T/held" ]; do sleep 0.1; done
  bash "$REAL_DIR/hook-false-blocks.sh" start "$id" 3>&- & a=$!
  bash "$REAL_DIR/hook-false-blocks.sh" audit "$id" 3>&- & b=$!
  sleep 1
  [ ! -e "$T/home/.config/agentbrew/hook-report-only.tsv" ]; [ ! -e "$state/hook-audit-weeks.tsv" ]
  wait "$a" || ra=$?
  wait "$b" || rb=$?
  wait "$holder"
  [ "$((ra + rb))" -eq 1 ]
}

@test "metrics: hook_false_blocks_7d keeps unreadable apart from 0" {
  metrics_fixture
  local g='hook_false_blocks_7d|health|blocks|down|0'
  unreadable() { REVAMP_GAUGES="$g" run_metrics --dry-run; [ "$status" -eq 0 ]; gauge hook_false_blocks_7d | jq -e '.readable == false and (has("value") | not)'; }
  reads() { REVAMP_GAUGES="$g" run_metrics --dry-run; [ "$status" -eq 0 ]; gauge hook_false_blocks_7d | jq -e --argjson v "$1" '.readable == true and .value == $v'; }
  # no report-only week yet, a week that has not started, or no hook log: no evidence
  unreadable
  hfb_weeks; unreadable
  hfb_weeks "hook-a 2026-12-08 2026-12-14"; hfb_row 2026-12-01T10:00:00.000Z hook-a s1 allow; unreadable
  hfb_weeks "hook-a 2026-12-01 2026-12-07"
  rm "$T/home/.cache/agentbrew/hook-decisions.jsonl"; unreadable
  # a week with no would-block reads 0 (the pivot case)
  hfb_row 2026-12-01T10:00:00.000Z hook-a s1 allow
  reads 0
  # a row with no mark is never a low count
  hfb_row 2026-12-02T10:00:00.000Z hook-a
  hfb_row 2026-12-03T10:00:00.000Z hook-a
  hfb_row 2026-11-20T10:00:00.000Z hook-a # older than 7 days: outside the gauge
  unreadable
  export REVAMP_NOW_EPOCH=1796650000
  bash "$REAL_DIR/hook-false-blocks.sh" mark "$(hfb_id 2)" wrong
  unreadable
  bash "$REAL_DIR/hook-false-blocks.sh" mark "$(hfb_id 2)" right
  unreadable
  bash "$REAL_DIR/hook-false-blocks.sh" mark "$(hfb_id 1)" right
  reads 1
  gauge hook_false_blocks_7d | jq -e '.success_met == false and (has("pivot_met") | not) and .story == "health"'
  # the event holds no hook id, reason or session
  run grep -e hook-a -e private "$M/events.jsonl"; [ "$status" -eq 1 ]
  # a would-block row that cannot be parsed, or a malformed marks or weeks file: unreadable
  echo '{"decision":"would-block", broken' >>"$T/home/.cache/agentbrew/hook-decisions.jsonl"; unreadable
  sed -i.bak '$d' "$T/home/.cache/agentbrew/hook-decisions.jsonl"; rm "$T/home/.cache/agentbrew/hook-decisions.jsonl.bak"; reads 1
  cp "$T/home/.local/state/revamp/hook-block-marks.tsv" "$T/marks.ok"
  printf 'x\thook-a\tmaybe\towner\t2026-12-07\n' >>"$T/home/.local/state/revamp/hook-block-marks.tsv"; unreadable
  cp "$T/marks.ok" "$T/home/.local/state/revamp/hook-block-marks.tsv"; reads 1
  hfb_weeks "hook-a 2026-12-07 2026-12-01"; unreadable
}

# ------------------------------------------------------------- pilot exits (#1689)

pilot_fixture() { # result rows on stdin; the real pilot table, results in $T
  export REVAMP_PILOTS="$REAL_DIR/data/pilots.tsv" REVAMP_PILOT_RESULTS="$T/pilot-results.tsv"
  PILOTS="$REVAMP_PILOTS" PILOT_RESULTS="$REVAMP_PILOT_RESULTS"
  mkdir -p "$T/home/pilot"; echo "pilot transcript" >"$T/home/pilot/run.txt"
  { head -1 "$REAL_DIR/data/pilot-results.tsv"; cat; } >"$PILOT_RESULTS"
}
pilot_outs() { awk -F'\t' -v r="$1" 'NR > 1 && $1 == r { print $5 }' "$REAL_DIR/data/pilots.tsv"; }
pilot_results() { # row result day outcome...: one row per outcome, evidence ~/pilot/run.txt
  local row="$1" res="$2" day="$3" o; shift 3
  for o in "$@"; do printf '%s\t%s\t%s\t%s\t~/pilot/run.txt\n' "$row" "$o" "$res" "$day"; done
}
set_decision() { # id answer source due
  awk -F'\t' -v OFS='\t' -v id="$1" -v a="$2" -v s="$3" -v due="$4" \
    'NR > 1 && $1 == id { $2 = a; $3 = s; $4 = due } { print }' "$REVAMP_DECISIONS" >"$T/dec.tmp"
  mv "$T/dec.tmp" "$REVAMP_DECISIONS"
}

@test "gauge regression: a directory cannot release a pilot" {
  pilot_fixture </dev/null
  set_decision D7 'keep (pilot passed)' 'owner 2026-11-03' -
  local outcome
  for outcome in $(pilot_outs X25); do
    printf 'X25\t%s\tpass\t2026-11-01\t~/pilot/\n' "$outcome" >>"$PILOT_RESULTS"
  done
  run check_pilot_release X25
  [ "$status" -eq 1 ]; [[ "$output" == *"no pilot evidence"* ]]
}

@test "pilot decision exits: missing pilot evidence cannot release a replacement" {
  pilot_fixture </dev/null
  set_decision D7 'keep (pilot passed)' 'owner 2026-11-03' -
  run row_eval X25
  [ "$status" -eq 1 ]; [[ "$output" == *"no pilot evidence for handoff-parity analyze-parity"* ]]
  pilot_results X25 pass 2026-11-01 handoff-parity >>"$PILOT_RESULTS"
  run row_eval X25
  [ "$status" -eq 1 ]; [[ "$output" == *"no pilot evidence for analyze-parity"* ]]
  # a placeholder or a missing file is no evidence
  printf 'X25\tanalyze-parity\tpass\t2026-11-01\tTBD\n' >>"$PILOT_RESULTS"
  run row_eval X25
  [ "$status" -eq 1 ]; [[ "$output" == *"analyze-parity(no evidence)"* ]]
  printf 'X25\tanalyze-parity\tpass\t2026-11-02\t~/pilot/none.txt\n' >>"$PILOT_RESULTS"
  run row_eval X25
  [ "$status" -eq 1 ]; [[ "$output" == *"analyze-parity(evidence not found)"* ]]
  # a failed outcome (the later line on the same day wins)
  pilot_results X25 fail 2026-11-02 analyze-parity >>"$PILOT_RESULTS"
  run row_eval X25
  [ "$status" -eq 1 ]; [[ "$output" == *"pilot outcomes failed: analyze-parity"* ]]
  # every outcome passes and the dated keep follows the evidence: released
  pilot_results X25 pass 2026-11-03 analyze-parity >>"$PILOT_RESULTS"
  run row_eval X25
  [ "$status" -eq 0 ]
  # a keep dated before the evidence, or no keep at all, does not release it
  set_decision D7 keep 'owner 2026-11-01' -
  run row_eval X25
  [ "$status" -eq 1 ]; [[ "$output" == *"predates the pilot evidence (2026-11-03)"* ]]
  cp "$REAL_DIR/decisions.tsv" "$REVAMP_DECISIONS"
  run row_eval X25
  [ "$status" -eq 1 ]; [[ "$output" == *"D7 is 'open', not a dated keep"* ]]
  # X23 no longer has an empty check: with no evidence it is red
  run row_eval X23
  [ "$status" -eq 1 ]; [[ "$output" == *"no pilot evidence for claude-install"* ]]
}

@test "pilot decision exits: keep or drop closes the right pilot" {
  pilot_fixture < <(pilot_results X25 pass 2026-11-01 $(pilot_outs X25))
  commit_files "$T/apps/tooling/agentbrew" src/sync/mcp-sync.ts
  set_decision D7 'keep (pilot passed)' 'owner 2026-11-02' -
  run pilot_exit X25
  [ "$status" -eq 0 ]; [[ "$output" == *"X25 (M10) closed: kept on 2026-11-02"* ]]
  run pilot_exit X23
  [ "$status" -eq 1 ]; [[ "$output" == *"D8 has no keep or drop answer yet"* ]]
  # an owner drop needs a result for every expected outcome
  set_decision D8 'drop (codex remove left files)' 'owner 2026-11-03' -
  run pilot_exit X23
  [ "$status" -eq 1 ]; [[ "$output" == *"an owner drop needs a result for every expected outcome"* ]]
  pilot_results X23 pass 2026-11-02 $(pilot_outs X23) >>"$PILOT_RESULTS"
  printf 'X23\tcodex-remove\tfail\t2026-11-02\thttps://example.com/run/1\n' >>"$PILOT_RESULTS"
  run pilot_exit X23
  [ "$status" -eq 0 ]; [[ "$output" == *"X23 (M13) closed: drop on 2026-11-03; the old tool stays"* ]]
  run row_eval X23
  [ "$status" -eq 1 ]
  # the D8 answer does not close X25 while D7 is open
  set_decision D7 'M10 workflow pilot (X25): keep or drop' 'pending owner answer' 2027-02-07
  run pilot_exit X25
  [ "$status" -eq 1 ]; [[ "$output" == *"D7 has no keep or drop answer yet"* ]]
  # a keep is closed only when the row is done: the old path must be gone
  set_decision D7 keep 'owner 2026-11-02' -
  commit_files "$T/apps/tooling/agentbrew" skill-plugins/workflow/handoff/SKILL.md
  run pilot_exit X25
  [ "$status" -eq 1 ]; [[ "$output" == *"kept on 2026-11-02 but not done"*"still tracked"* ]]
  run bash "$REAL_DIR/pilots.sh"
  [ "$status" -eq 1 ]
  [[ "$output" == *"X25 (M10): kept on 2026-11-02 but not done"* ]]
  [[ "$output" == *"X23 (M13) closed: drop on 2026-11-03"* ]]
}

@test "pilot decision exits: a keep stays open while an old tool in the pilot table is tracked" {
  # X23's replace-list row has no path, so only data/pilots.tsv names mcp-sync.ts.
  pilot_fixture < <(pilot_results X23 pass 2026-11-01 $(pilot_outs X23))
  commit_files "$T/apps/tooling/agentbrew" src/sync/mcp-sync.ts
  set_decision D8 'keep (plugins passed)' 'owner 2026-11-02' -
  run pilot_exit X23
  [ "$status" -eq 1 ]
  [[ "$output" == *"X23 (M13): kept on 2026-11-02 but the old tool is still tracked: src/sync/mcp-sync.ts"* ]]
  run bash "$REAL_DIR/pilots.sh"
  [ "$status" -eq 1 ]; [[ "$output" != *"X23 (M13) closed"* ]]
  git -C "$T/apps/tooling/agentbrew" rm -q src/sync/mcp-sync.ts
  git -C "$T/apps/tooling/agentbrew" commit -qm "remove mcp-sync"
  run pilot_exit X23
  [ "$status" -eq 0 ]; [[ "$output" == *"X23 (M13) closed: kept on 2026-11-02"* ]]
}

@test "pilot decision exits: expiry records the drop and keeps the old tool" {
  pilot_fixture </dev/null
  commit_files "$T/apps/tooling/agentbrew" skill-plugins/workflow/handoff/SKILL.md skill-plugins/workflow/analyze/SKILL.md
  TODAY=2027-02-07 run pilot_exit X25
  [ "$status" -eq 1 ]; [[ "$output" == *"D7 has no keep or drop answer yet"* ]]
  export REVAMP_TODAY=2027-02-08; TODAY=2027-02-08
  run pilot_exit X25
  [ "$status" -eq 1 ]; [[ "$output" == *"D7 passed its due day 2027-02-07 with no answer"* ]]
  cp "$REVAMP_DECISIONS" "$T/before.tsv"
  run bash "$REAL_DIR/pilots.sh" expire
  [ "$status" -eq 0 ]
  [ "$output" = "D7: recorded drop (no owner answer by 2027-02-07); the old tool stays" ]
  grep -qx $'D7\tdrop (no owner answer by 2027-02-07)\texpired 2027-02-07\t2027-02-07\t-' "$REVAMP_DECISIONS"
  diff <(grep -v '^D7' "$T/before.tsv") <(grep -v '^D7' "$REVAMP_DECISIONS")
  run pilot_exit X25
  [ "$status" -eq 0 ]; [[ "$output" == *"X25 (M10) closed: expired on 2027-02-07; the old tool stays"* ]]
  # a drop never releases the replacement, and a second run records nothing
  run row_eval X25
  [ "$status" -eq 1 ]
  run bash "$REAL_DIR/pilots.sh" expire
  [ "$status" -eq 0 ]; [ -z "$output" ]
  # a drop whose old tool was deleted does not close
  git -C "$T/apps/tooling/agentbrew" rm -rq skill-plugins/workflow/analyze
  git -C "$T/apps/tooling/agentbrew" commit -qm "remove analyze"
  run pilot_exit X25
  [ "$status" -eq 1 ]; [[ "$output" == *"the old tool is gone: skill-plugins/workflow/analyze"* ]]
}

@test "pilot decision exits: an unreadable pilot table, result or decision is incomplete" {
  pilot_fixture </dev/null
  PILOTS="$T/none.tsv" run row_eval X25
  [ "$status" -eq 2 ]
  PILOTS="$T/none.tsv" run pilot_exit X23
  [ "$status" -eq 2 ]
  set_decision D7 keep 'owner soon' -
  run row_eval X25
  [ "$status" -eq 2 ]; [[ "$output" == *"no valid day"* ]]
  set_decision D7 maybe 'owner 2026-11-01' -
  run pilot_exit X25
  [ "$status" -eq 2 ]; [[ "$output" == *"not a dated keep or drop"* ]]
  set_decision D7 keep 'owner 2026-11-03' -
  printf 'row\toutcome\n' >"$PILOT_RESULTS"
  run row_eval X25
  [ "$status" -eq 2 ]
  REVAMP_PILOTS="$T/none.tsv" run bash "$REAL_DIR/pilots.sh"
  [ "$status" -eq 2 ]
  run bash "$REAL_DIR/pilots.sh" --now
  [ "$status" -eq 64 ]
}

@test "pilot decision exits: the checked-in pilot table matches the replace list, decisions and old tools" {
  local p="$REAL_DIR/data/pilots.tsv" row old
  [ "$(head -1 "$p")" = "$PILOTS_HEADER" ]
  [ "$(head -1 "$REAL_DIR/data/pilot-results.tsv")" = "$PILOT_RESULTS_HEADER" ]
  [ "$(awk -F'\t' 'NR > 1 { print $1, $2, $3 }' "$p")" = $'X25 M10 D7\nX23 M13 D8' ]
  for row in X23 X25; do
    awk -F'\t' -v r="$row" '$1 == r && $7 == "bet" && index($5, "check_pilot_release " r) == 1 { ok = 1 } END { exit !ok }' "$REAL_DIR/replacements.tsv"
  done
  grep -q $'^D7\tM10 workflow pilot (X25)' "$REAL_DIR/decisions.tsv"
  grep -q $'^D8\tM13 Agent Plugins trial' "$REAL_DIR/decisions.tsv"
  # every old tool a drop keeps is tracked in agentbrew today
  for old in $(awk -F'\t' 'NR > 1 { print $4 }' "$p"); do
    git -C "$REAL_DIR/.." ls-files --error-unmatch "$old" >/dev/null
  done
  # with no answers yet, both pilots are open
  export REVAMP_PILOTS="$p" REVAMP_PILOT_RESULTS="$REAL_DIR/data/pilot-results.tsv"
  run bash "$REAL_DIR/pilots.sh"
  [ "$status" -eq 1 ]
  [[ "$output" == *"X25 (M10): D7 has no keep or drop answer yet"* ]]
  [[ "$output" == *"X23 (M13): D8 has no keep or drop answer yet"* ]]
}

@test "restore rehearsal: config --prune keeps S23 green after two reruns" {
  local b="$T/home/.local/state/revamp/backups" day
  echo '{}' >"$T/home/.claude.json"
  printf 'com.example.job\tpresent\tloaded\tenabled\t-\t-\n' >"$REVAMP_LAUNCHD_SNAPSHOT"
  printf 'date\tsnapshot_sha256\tresult\n2026-12-05\t%s\tpass\n' \
    "$(shasum -a 256 "$REVAMP_LAUNCHD_SNAPSHOT" | cut -d' ' -f1)" >"$REVAMP_LAUNCHD_RESTORE_RECEIPT"
  REVAMP_TODAY=2026-12-04 bash "$REAL_DIR/restore-rehearsal.sh" config
  for day in 05 06; do
    REVAMP_TODAY="2026-12-$day" bash "$REAL_DIR/restore-rehearsal.sh" config --prune
    run story_S23; [ "$status" -eq 0 ]
    [ "$(echo "$b"/agent-config-*)" = "$b/agent-config-2026-12-$day" ]
  done
}

@test "restore rehearsal: prune protects a deferred target's newest set and unrelated files" {
  local b="$T/home/.local/state/revamp/backups" day
  echo '{}' >"$T/home/.claude.json"
  mkdir "$T/home/.kiro"
  for day in 04 05; do
    REVAMP_TODAY="2026-12-$day" bash "$REAL_DIR/restore-rehearsal.sh" config
  done
  [ -f "$b/agent-config-2026-12-04/kiro.tar.gz" ]
  rmdir "$T/home/.kiro"
  # The middle row wins a same-day tie. An older date comes last.
  awk -F'\t' -v home="$T/home" 'BEGIN { OFS=FS }
    $1 == ".kiro" && $3 == "2026-12-04" { old=$0; next }
    $1 == ".kiro" { tie=old; sub(/2026-12-04/, $3, tie); print tie; sub(/^~/, home, $4) }
    { print } END { print old }' "$REVAMP_RESTORE_RECEIPT" >"$T/reordered"
  mv "$T/reordered" "$REVAMP_RESTORE_RECEIPT"
  mkdir "$b/agent-config-not-a-day" "$T/outside"
  touch "$T/outside/keep" "$b/agent-config-2026-12-04/keep"
  ln -s "$T/outside" "$b/agent-config-2026-12-03"
  REVAMP_TODAY=2026-12-06 bash "$REAL_DIR/restore-rehearsal.sh" config --prune
  [ -f "$b/agent-config-2026-12-05/kiro.tar.gz" ]
  [ -f "$b/agent-config-2026-12-05/claude.json.tar.gz" ]
  [ ! -e "$b/agent-config-2026-12-04/kiro.tar.gz" ]
  [ -f "$b/agent-config-2026-12-04/keep" ]
  [ -d "$b/agent-config-not-a-day" ]
  [ -L "$b/agent-config-2026-12-03" ]; [ -f "$T/outside/keep" ]
}

@test "restore rehearsal: malformed history stops pruning before any deletion" {
  echo '{}' >"$T/home/.claude.json"
  REVAMP_TODAY=2026-12-04 bash "$REAL_DIR/restore-rehearsal.sh" config
  printf '.kiro\tyes\t2026-12-05\n' >>"$REVAMP_RESTORE_RECEIPT"
  REVAMP_TODAY=2026-12-06 run bash "$REAL_DIR/restore-rehearsal.sh" config --prune
  [ "$status" -eq 2 ]; [[ "$output" == *"malformed receipt"* ]]
  [ -f "$REVAMP_BACKUP_DIR/agent-config-2026-12-04/claude.json.tar.gz" ]
}

@test "restore rehearsal: a byte-identical restore turns S23 green; a restore that loses a file is red" {
  mkdir -p "$T/home/.claude/sub" "$T/home/.config/opencode"
  echo a >"$T/home/.claude/sub/f"; chmod 640 "$T/home/.claude/sub/f"; ln -s sub/f "$T/home/.claude/link"
  echo '{}' >"$T/home/.claude.json"; echo o >"$T/home/.config/opencode/x"
  REVAMP_TODAY=2026-12-05 run bash "$REAL_DIR/restore-rehearsal.sh" config
  [ "$status" -eq 0 ]; [[ "$output" == *"3 targets, 3 identical, 0 differ"* ]]
  [ "$(stat -f %Lp "$T/home/.local/state/revamp/backups")" = 700 ]
  printf 'com.example.job\tpresent\tloaded\tenabled\t-\t-\n' >"$REVAMP_LAUNCHD_SNAPSHOT"
  printf 'date\tsnapshot_sha256\tresult\n2026-12-05\t%s\tpass\n' \
    "$(shasum -a 256 "$REVAMP_LAUNCHD_SNAPSHOT" | cut -d' ' -f1)" >"$REVAMP_LAUNCHD_RESTORE_RECEIPT"
  run story_S23; [ "$status" -eq 0 ]
  stub tar <<'SH'
/usr/bin/tar "$@"; rc=$?
[ "$1" != -xpf ] || rm -f "$4/.claude/sub/f"
exit "$rc"
SH
  REVAMP_TODAY=2026-12-06 run bash "$REAL_DIR/restore-rehearsal.sh" config --prune
  [ "$status" -eq 1 ]; [[ "$output" == *"3 targets, 2 identical, 1 differ"* ]]
  [ -f "$T/home/.local/state/revamp/backups/agent-config-2026-12-05/claude.tar.gz" ]
  run story_S23; [ "$status" -eq 1 ]
}

@test "restore rehearsal: launchd takes the snapshot and binds a pass to it; a missing plist source fails" {
  local d="$T/apps/tooling/dotfiles" b="$T/home/.local/state/revamp"
  mkdir -p "$d/launchagents" "$b"
  echo tmpl >"$d/launchagents/com.dotfiles.job.plist.tmpl"
  git -C "$d" add -A; git -C "$d" commit -qm job
  git -C "$d" bundle create -q "$b/undo.bundle" --all
  printf 'date\tbundle\tsha256\thead\n2026-12-01\t~/.local/state/revamp/undo.bundle\t%s\t%s\n' \
    "$(shasum -a 256 "$b/undo.bundle" | cut -d' ' -f1)" "$(git -C "$d" rev-parse HEAD)" >"$b/dotfiles-bundle.tsv"
  plist_job "$T/home/Library/LaunchAgents/com.dotfiles.job.plist" com.dotfiles.job "" /bin/echo hi
  touch "$T/launchd/loaded/com.dotfiles.job"; echo /bin/echo >"$T/launchd/args/com.dotfiles.job"; echo hi >>"$T/launchd/args/com.dotfiles.job"
  REVAMP_TODAY=2026-12-05 run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 0 ]; [[ "$output" == *"1 of 1 dotfiles jobs have a plist source"* ]]
  [ "$(cut -f1 "$REVAMP_LAUNCHD_SNAPSHOT")" = com.dotfiles.job ]
  [ "$(tail -1 "$REVAMP_LAUNCHD_RESTORE_RECEIPT" | cut -f3)" = pass ]
  run launchd_restore_age; [ "$status" -eq 0 ]
  plist_job "$T/home/Library/LaunchAgents/com.dotfiles.new.plist" com.dotfiles.new "" /bin/echo new
  rm "$REVAMP_LAUNCHD_SNAPSHOT"
  REVAMP_TODAY=2026-12-06 run bash "$REAL_DIR/restore-rehearsal.sh" launchd
  [ "$status" -eq 1 ]; [[ "$output" == *"1 of 2 dotfiles jobs"* ]]
  [ "$(tail -1 "$REVAMP_LAUNCHD_RESTORE_RECEIPT" | cut -f3)" = fail ]
  run launchd_restore_age; [ "$status" -ne 0 ]
}

@test "agent check: the default run records only the required S22 agents" {
  printf 'env\tresult\tdate\trevision\tevidence\n' >"$REVAMP_AGENT_MATRIX"
  # No agent CLIs in the fixture. Each required agent still gets a fail row.
  run bash "$REAL_DIR/agent-check.sh" --revision "$(git -C "$AGENTBREW" rev-parse HEAD)"
  [ "$status" -eq 1 ]
  diff <(printf '%s\n' "${required_agents[@]}" | sort) <(tail -n +2 "$REVAMP_AGENT_MATRIX" | cut -f1 | sort)
}

@test "agent check: a working agent gets a pass row S22 accepts; a missing one gets a fail row with the reason" {
  local rev; rev="$(git -C "$T/apps/tooling/agentbrew" rev-parse HEAD)"
  printf 'env\tresult\tdate\trevision\tevidence\n' >"$REVAMP_AGENT_MATRIX"
  for s in handoff analyze; do
    mkdir -p "$T/home/.claude/skills/$s"
    printf -- '---\nname: %s\ndescription: fixture\n---\nsteps\n' "$s" >"$T/home/.claude/skills/$s/SKILL.md"
  done
  stub claude <<'SH'
case "$1" in --version) echo 1.0 ;; mcp) echo 'memory: http://127.0.0.1/mcp (HTTP) - Connected' ;; *) exit 1 ;; esac
SH
  stub guard <<'SH'
printf 'revamp-tool-check: %s guard-hooks %s pass\n' "$3" "$2"
SH
  REVAMP_GUARD_CHECK="$T/bin/guard" REVAMP_TODAY=2026-12-05 \
    run bash "$REAL_DIR/agent-check.sh" --revision "$rev" claude-code kimi
  [ "$status" -eq 1 ]
  [[ "$output" == *"claude-code: pass (5 of 5 tools pass)"* ]]; [[ "$output" == *"kimi: fail (0 of 5 tools pass)"* ]]
  grep -qxF "why: skills kimi is not installed on this Mac" "$T/home/.local/state/revamp/agent-matrix/kimi-2026-12-05.txt"
  AGENT_ENVS=(claude-code); [ "$(agent_envs_passing)" = 1 ]
  AGENT_ENVS=(kimi); [ "$(agent_envs_passing)" = 0 ]
  # an installed agent whose CLI is broken names the error, not "not installed"
  stub aider <<'SH'
echo "ModuleNotFoundError: fixture" >&2; exit 1
SH
  REVAMP_GUARD_CHECK="$T/bin/guard" REVAMP_TODAY=2026-12-05 \
    run bash "$REAL_DIR/agent-check.sh" --revision "$rev" aider
  [ "$status" -eq 1 ]
  grep -qxF 'why: mcp aider is installed but `aider --version` fails: ModuleNotFoundError: fixture' \
    "$T/home/.local/state/revamp/agent-matrix/aider-2026-12-05.txt"
  # the agent loses its MCP server: the newest row fails
  stub claude <<'SH'
case "$1" in --version) echo 1.0 ;; *) exit 1 ;; esac
SH
  REVAMP_GUARD_CHECK="$T/bin/guard" REVAMP_TODAY=2026-12-06 \
    run bash "$REAL_DIR/agent-check.sh" --revision "$rev" claude-code
  [ "$status" -eq 1 ]; [[ "$output" == *"claude-code: fail (4 of 5 tools pass)"* ]]
  AGENT_ENVS=(claude-code); [ "$(agent_envs_passing)" = 0 ]
}

@test "agent check: a streamed tool list is read once; an agent with zero checked tools gets a fail row" {
  local rev ev; rev="$(git -C "$AGENTBREW" rev-parse HEAD)"
  ev="$T/home/.local/state/revamp/agent-matrix/claude-code-2026-12-05.txt"
  printf 'env\tresult\tdate\trevision\tevidence\n' >"$REVAMP_AGENT_MATRIX"
  mkdir -p "$T/home/.claude/skills/handoff"
  printf -- '---\nname: handoff\ndescription: fixture\n---\nsteps\n' >"$T/home/.claude/skills/handoff/SKILL.md"
  stub claude <<'SH'
case "$1" in --version) echo 1.0 ;; *) exit 1 ;; esac
SH
  # A stream can be read only once: the tools in it are still checked.
  REVAMP_AGENT_TOOLS=<(printf 'skills\n') REVAMP_TODAY=2026-12-05 \
    run bash "$REAL_DIR/agent-check.sh" --revision "$rev" claude-code
  [ "$status" -eq 0 ]; [[ "$output" == *"claude-code: pass (1 of 1 tools pass)"* ]]
  grep -qxF "revamp-tool-check: claude-code skills $rev pass" "$ev"
  # No tool to check is a fail row with the reason, never "pass (0 of 0)".
  printf '# no tools\n\n' >"$T/tools"
  REVAMP_AGENT_TOOLS="$T/tools" REVAMP_TODAY=2026-12-05 \
    run bash "$REAL_DIR/agent-check.sh" --revision "$rev" claude-code
  [ "$status" -eq 1 ]; [[ "$output" == *"claude-code: fail (0 of 0 tools pass)"* ]]
  grep -qxF "revamp-agent-check: claude-code $rev fail" "$ev"
  grep -qxF "why: tool-list no tool to check in $T/tools" "$ev"
  [ "$(tail -1 "$REVAMP_AGENT_MATRIX" | cut -f2)" = fail ]
}

@test "agent check: aider gets a skill only when its own prompt holds it; mcp stays a visible fail" {
  local rev ev s
  rev="$(git -C "$AGENTBREW" rev-parse HEAD)"
  ev="$T/home/.local/state/revamp/agent-matrix/aider-$REVAMP_TODAY.txt"
  printf 'env\tresult\tdate\trevision\tevidence\n' >"$REVAMP_AGENT_MATRIX"
  for s in handoff analyze; do
    mkdir -p "$T/home/.agents/skills/$s"
    printf -- '---\nname: %s\ndescription: fixture\n---\n# %s\n\nstep one of %s\n' "$s" "$s" "$s" \
      >"$T/home/.agents/skills/$s/SKILL.md"
  done
  echo 'rules' >"$T/home/AGENTS.md"
  # A fake aider that prints each read: file the way aider --show-prompts does.
  stub aider <<'SH'
case "$1" in
  --version) echo 'aider 0.86.2' ;;
  --help) echo "usage: aider [--read FILE] [--show-prompts] ${AIDER_EXTRA_HELP:-}" ;;
  --show-prompts)
    [ -z "${AIDER_PROMPT_FAIL:-}" ] || { echo 'boom' >&2; exit 1; }
    echo 'SYSTEM Act as an expert software developer.'
    sed -n 's/^  - //p' "$HOME/.aider.conf.yml" | while read -r f; do
      echo "USER $f"; sed 's/^/USER /' "$f"
    done ;;
  mcp) echo 'memory: http://127.0.0.1/mcp (HTTP) - Connected' ;;
  *) exit 1 ;;
esac
SH
  stub guard <<'SH'
printf 'revamp-tool-check: %s guard-hooks %s pass\n' "$3" "$2"
SH
  export REVAMP_GUARD_CHECK="$T/bin/guard"
  # positive: both skill files are in aider's read: list, so its prompt holds them
  printf 'read:\n  - %s\n  - %s\n  - %s\n' "$T/home/AGENTS.md" \
    "$T/home/.agents/skills/handoff/SKILL.md" "$T/home/.agents/skills/analyze/SKILL.md" >"$T/home/.aider.conf.yml"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" aider
  [ "$status" -eq 1 ]; [[ "$output" == *"aider: fail (4 of 5 tools pass)"* ]]
  for s in skills handoff analyze guard-hooks; do grep -qxF "revamp-tool-check: aider $s $rev pass" "$ev"; done
  # an `aider mcp list` that claims a connection does not count: aider has no MCP client
  grep -qxF "revamp-tool-check: aider mcp $rev fail" "$ev"
  grep -qxF "why: mcp aider has no MCP client (aider --help lists no MCP option)" "$ev"
  AIDER_EXTRA_HELP='[--mcp-servers JSON]' run bash "$REAL_DIR/agent-check.sh" --revision "$rev" aider
  grep -qxF "revamp-tool-check: aider mcp $rev fail" "$ev"
  grep -q "^why: mcp aider --help lists an MCP option, but this check cannot verify" "$ev"
  # unsupported: only AGENTS.md is read, so neither skill is in the prompt
  printf 'read:\n  - %s\n' "$T/home/AGENTS.md" >"$T/home/.aider.conf.yml"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" aider
  [[ "$output" == *"aider: fail (2 of 5 tools pass)"* ]]
  grep -qxF "why: handoff aider's prompt does not hold the handoff skill (list its SKILL.md under read: in ~/.aider.conf.yml)" "$ev"
  # unsupported: a file with only the skill's name line is not the skill
  printf -- '---\nname: handoff\ndescription: fixture\n---\n' >"$T/home/fake-handoff.md"
  printf 'read:\n  - %s\n  - %s\n' "$T/home/AGENTS.md" "$T/home/fake-handoff.md" >"$T/home/.aider.conf.yml"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" aider
  grep -qxF "revamp-tool-check: aider handoff $rev fail" "$ev"
  # unsupported: aider cannot print its prompt
  printf 'read:\n  - %s\n  - %s\n' "$T/home/AGENTS.md" "$T/home/.agents/skills/handoff/SKILL.md" >"$T/home/.aider.conf.yml"
  AIDER_PROMPT_FAIL=1 run bash "$REAL_DIR/agent-check.sh" --revision "$rev" aider
  grep -qxF "why: handoff aider --show-prompts failed: boom" "$ev"
  # unsupported: no shared skill to compare with
  rm "$T/home/.agents/skills/analyze/SKILL.md"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" aider
  grep -qxF "why: analyze no valid analyze skill in ~/.agents/skills to compare with aider's prompt" "$ev"
  AGENT_ENVS=(aider); [ "$(agent_envs_passing)" = 0 ]
}

task_skill() { # folder name...: a real skill of that name in the folder
  local d="$1" s; shift
  for s in "$@"; do
    mkdir -p "$d/$s"
    printf -- '---\nname: %s\ndescription: fixture for %s\n---\n\n1. List the tasks of %s:\n\n   gh issue list --label tasks.md\n\n2. Claim one.\n3. Close it.\n' \
      "$s" "$s" "$s" >"$d/$s/SKILL.md"
  done
}

@test "agent check: the tasks line passes only when the agent reads every tasks.md skill (X02 to X04)" {
  local rev ev
  rev="$(git -C "$AGENTBREW" rev-parse HEAD)"
  ev="$T/home/.local/state/revamp/agent-matrix/claude-code-2026-12-05.txt"
  printf 'env\tresult\tdate\trevision\tevidence\n' >"$REVAMP_AGENT_MATRIX"
  export REVAMP_AGENT_TOOLS="$T/tools" REVAMP_TODAY=2026-12-05
  echo skills >"$T/tools"
  task_skill "$T/apps/tooling/tasks.md/skills" next-task task-ops
  task_skill "$T/home/.claude/skills" next-task task-ops
  stub claude <<'SH'
case "$1" in --version) echo 1.0 ;; *) exit 1 ;; esac
SH
  # positive: the agent reads every task skill, so its evidence has the line X02 needs
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" claude-code
  [ "$status" -eq 0 ]; [[ "$output" == *"claude-code: pass (1 of 1 tools pass), task skills pass"* ]]
  grep -qxF "revamp-tool-check: claude-code tasks $rev pass" "$ev"
  AGENT_ENVS=(claude-code)
  run row_eval X02; [ "$status" -eq 0 ]
  # one skill is missing: a fail line with the reason, and the row is red
  rm -r "$T/home/.claude/skills/task-ops"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" claude-code
  # the task skills are no S22 tool: the agent's own row still passes
  [ "$status" -eq 0 ]; [[ "$output" == *"claude-code: pass (1 of 1 tools pass), task skills fail"* ]]
  grep -qxF "revamp-agent-check: claude-code $rev pass" "$ev"
  [ "$(AGENT_TOOLS="$T/tools" agent_envs_passing)" = 1 ]
  grep -qxF "revamp-tool-check: claude-code tasks $rev fail" "$ev"
  grep -qxF "why: tasks 1 of 2 tasks.md skills are not in the agent's skills (task-ops): no valid task-ops skill in the agent's skills folder" "$ev"
  [ "$(grep -c '^revamp-tool-check: claude-code tasks ' "$ev")" = 1 ]
  run row_eval X02; [ "$status" -eq 1 ]; [[ "$output" == *"0 of 1 required hosts"* ]]
  # a skill folder with another skill's name does not count
  task_skill "$T/home/.claude/skills" task-ops
  sed -i.b 's/^name: task-ops/name: other/' "$T/home/.claude/skills/task-ops/SKILL.md"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" claude-code
  grep -qxF "revamp-tool-check: claude-code tasks $rev fail" "$ev"
  # tasks.md has no skill folder: never a pass for 0 of 0 skills
  rm -r "$T/apps/tooling/tasks.md/skills"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" claude-code
  grep -qxF "why: tasks tasks.md has no plain skill folders (skills/*/SKILL.md)" "$ev"
  # an agent that is not installed gets the fail line too
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" kimi
  grep -qxF "why: tasks kimi is not installed on this Mac" "$T/home/.local/state/revamp/agent-matrix/kimi-2026-12-05.txt"
  # listed as an S22 tool, tasks is checked once and decides the agent's row
  printf 'skills\ntasks\n' >"$T/tools"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" claude-code
  [ "$status" -eq 1 ]; [[ "$output" == *"claude-code: fail (1 of 2 tools pass)"* ]]
  [ "$(grep -c '^revamp-tool-check: claude-code tasks ' "$ev")" = 1 ]
}

@test "agent check: Orca and aider read the task skills from their own source, asked once" {
  local rev ev
  rev="$(git -C "$AGENTBREW" rev-parse HEAD)"
  printf 'env\tresult\tdate\trevision\tevidence\n' >"$REVAMP_AGENT_MATRIX"
  export REVAMP_AGENT_TOOLS="$T/tools" REVAMP_TODAY=2026-12-05
  echo skills >"$T/tools"
  task_skill "$T/apps/tooling/tasks.md/skills" next-task task-ops
  task_skill "$T/home/.agents/skills" next-task task-ops
  # Orca lists its skills itself
  stub orca <<'SH'
case "$1 ${2:-}" in
  "--version ") echo 1.0 ;;
  "skills installed") echo x >>"$FIX/orca-calls"; printf '%s (global)\n' handoff next-task ${ORCA_EXTRA:-} ;;
  *) exit 1 ;;
esac
SH
  ev="$T/home/.local/state/revamp/agent-matrix/orca-2026-12-05.txt"
  ORCA_EXTRA=task-ops run bash "$REAL_DIR/agent-check.sh" --revision "$rev" orca
  grep -qxF "revamp-tool-check: orca tasks $rev pass" "$ev"
  # once for the skills tool, once for all the task skills
  [ "$(grep -c . "$T/orca-calls")" = 2 ]
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" orca
  grep -qxF "why: tasks 1 of 2 tasks.md skills are not in the agent's skills (task-ops): orca does not list task-ops" "$ev"
  # aider holds a skill only when its own prompt holds every line of it
  echo 'rules' >"$T/home/AGENTS.md"
  stub aider <<'SH'
case "$1" in
  --version) echo 'aider 0.86.2' ;;
  --show-prompts)
    echo x >>"$FIX/aider-calls"
    [ -z "${AIDER_PROMPT_FAIL:-}" ] || { echo 'boom' >&2; exit 1; }
    echo 'SYSTEM Act as an expert software developer.'
    sed -n 's/^  - //p' "$HOME/.aider.conf.yml" | while read -r f; do
      echo "USER $f"; sed 's/^/USER /' "$f"
    done ;;
  *) exit 1 ;;
esac
SH
  ev="$T/home/.local/state/revamp/agent-matrix/aider-2026-12-05.txt"
  printf 'read:\n  - %s\n  - %s\n  - %s\n' "$T/home/AGENTS.md" \
    "$T/home/.agents/skills/next-task/SKILL.md" "$T/home/.agents/skills/task-ops/SKILL.md" >"$T/home/.aider.conf.yml"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" aider
  grep -qxF "revamp-tool-check: aider tasks $rev pass" "$ev"
  [ "$(grep -c . "$T/aider-calls")" = 1 ]
  printf 'read:\n  - %s\n  - %s\n' "$T/home/AGENTS.md" "$T/home/.agents/skills/next-task/SKILL.md" >"$T/home/.aider.conf.yml"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" aider
  grep -qxF "why: tasks 1 of 2 tasks.md skills are not in the agent's skills (task-ops): aider's prompt does not hold the task-ops skill (list its SKILL.md under read: in ~/.aider.conf.yml)" "$ev"
  AIDER_PROMPT_FAIL=1 run bash "$REAL_DIR/agent-check.sh" --revision "$rev" aider
  grep -qxF "why: tasks aider --show-prompts failed: boom" "$ev"
}

@test "agent check: Codex reads a skill from ~/.agents/skills or ~/.codex/skills (S11)" {
  local rev ev
  rev="$(git -C "$AGENTBREW" rev-parse HEAD)"
  ev="$T/home/.local/state/revamp/agent-matrix/codex-2026-12-05.txt"
  printf 'env\tresult\tdate\trevision\tevidence\n' >"$REVAMP_AGENT_MATRIX"
  export REVAMP_AGENT_TOOLS="$T/tools" REVAMP_TODAY=2026-12-05
  echo skills >"$T/tools"
  task_skill "$T/apps/tooling/tasks.md/skills" next-task task-ops
  stub codex <<'SH'
case "$1" in --version) echo 1.0 ;; *) exit 1 ;; esac
SH
  # positive: one skill in each folder Codex reads by itself
  task_skill "$T/home/.agents/skills" next-task
  task_skill "$T/home/.codex/skills" task-ops
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" codex
  [ "$status" -eq 0 ]; [[ "$output" == *"codex: pass (1 of 1 tools pass), task skills pass"* ]]
  grep -qxF "revamp-tool-check: codex tasks $rev pass" "$ev"
  # positive: the shared folder alone is enough
  rm -r "$T/home/.codex"
  task_skill "$T/home/.agents/skills" task-ops
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" codex
  [ "$status" -eq 0 ]; grep -qxF "revamp-tool-check: codex tasks $rev pass" "$ev"
  # negative: a skill in neither folder is a fail with the reason
  rm -r "$T/home/.agents/skills/next-task"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" codex
  grep -qxF "revamp-tool-check: codex tasks $rev fail" "$ev"
  grep -qxF "why: tasks 1 of 2 tasks.md skills are not in the agent's skills (next-task): no valid next-task skill in the agent's skills folder" "$ev"
  # negative: a folder that Codex does not read does not count
  task_skill "$T/home/.claude/skills" next-task
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" codex
  grep -qxF "revamp-tool-check: codex tasks $rev fail" "$ev"
}

@test "agent check: OpenHands skills require the SDK loader to discover a user skill" {
  local rev ev
  rev="$(git -C "$AGENTBREW" rev-parse HEAD)"
  ev="$T/home/.local/state/revamp/agent-matrix/openhands-$REVAMP_TODAY.txt"
  printf 'env\tresult\tdate\trevision\tevidence\n' >"$REVAMP_AGENT_MATRIX"
  export REVAMP_AGENT_TOOLS="$T/tools"
  echo skills >"$REVAMP_AGENT_TOOLS"
  task_skill "$T/source" fixture-skill
  mkdir -p "$T/home/.openhands/skills"
  ln -s "$T/source/fixture-skill" "$T/home/.openhands/skills/fixture-skill"

  stub openhands <<'SH'
[ "$1" = --version ] && echo 'OpenHands CLI fixture'
SH
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  grep -qxF "revamp-tool-check: openhands skills $rev fail" "$ev"
  grep -qxF "why: skills OpenHands skill discovery is unavailable for this launcher" "$ev"

  # Use a Python launcher with a controllable SDK discovery result.
  printf '#!%s\n' "$T/bin/python3" >"$T/bin/openhands"
  stub python3 <<'SH'
if [ "${2:-}" = --version ]; then echo 'OpenHands CLI fixture'; exit 0; fi
[ "$1" = -I ] && [ "$2" = -c ] && [ "$HOME" = "$FIX/home" ] || exit 9
exit "$SKILL_LOADER_EXIT"
SH
  SKILL_LOADER_EXIT=3 run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  grep -qxF "revamp-tool-check: openhands skills $rev fail" "$ev"
  grep -qxF "why: skills OpenHands did not discover a valid user skill" "$ev"

  SKILL_LOADER_EXIT=0 run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  [ "$status" -eq 0 ]
  grep -qxF "revamp-tool-check: openhands skills $rev pass" "$ev"
}

@test "agent check: OpenHands handoff requires discovery by the CLI SDK" {
  local rev ev root
  rev="$(git -C "$AGENTBREW" rev-parse HEAD)"
  ev="$T/home/.local/state/revamp/agent-matrix/openhands-$REVAMP_TODAY.txt"
  printf 'env\tresult\tdate\trevision\tevidence\n' >"$REVAMP_AGENT_MATRIX"
  export REVAMP_AGENT_TOOLS="$T/tools"
  echo handoff >"$REVAMP_AGENT_TOOLS"
  task_skill "$T/source" fixture-skill
  cp -R "$REAL_DIR/../skill-plugins/workflow/handoff" "$T/source/"
  mkdir -p "$T/home/.agents/skills" "$T/home/.openhands/skills"

  # Run the probe code with synthetic skill records from the launcher SDK.
  stub python <<'SH'
if [ "${2:-}" = --version ]; then
  printf '%s\n' "LITELLM_LOCAL_MODEL_COST_MAP=${LITELLM_LOCAL_MODEL_COST_MAP:-}" \
    "LOG_TO_FILE=${LOG_TO_FILE:-}" >"$FIX/version-env"
  echo 'OpenHands CLI fixture'
  exit 0
fi
[ "$1" = -I ] && [ "$2" = -c ] && [ "$HOME" = "$FIX/home" ] || exit 9
printf '%s\n' "LITELLM_LOCAL_MODEL_COST_MAP=${LITELLM_LOCAL_MODEL_COST_MAP:-}" \
  "LOG_TO_FILE=${LOG_TO_FILE:-}" >"$FIX/probe-env"
exec python3 -I -c '
import os
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

def load_user_skills():
    mode = os.environ.get("FIXTURE_DISCOVERY")
    if mode == "error":
        raise RuntimeError("fixture SDK diagnostic")
    root = Path.home()
    yield SimpleNamespace(
        name="fixture-skill", description="fixture", is_agentskills_format=True,
        source=root / ".agents/skills/fixture-skill/SKILL.md",
    )
    if mode == "legacy":
        yield SimpleNamespace(
            name="handoff", description="fixture", is_agentskills_format=False,
            source=root / ".openhands/skills/handoff.md",
        )
    if mode == "discover":
        for config in (".agents", ".openhands"):
            source = root / config / "skills/handoff/SKILL.md"
            if source.is_file() and "name: handoff" in source.read_text().splitlines():
                yield SimpleNamespace(
                    name="handoff", description="fixture", source=source,
                    is_agentskills_format=True,
                )

sdk = ModuleType("openhands.sdk.skills")
sdk.load_user_skills = load_user_skills
sys.modules[sdk.__name__] = sdk
probe = sys.argv[1]
sys.argv = ["-c", *sys.argv[2:]]
exec(probe)
' "${3}" "${@:4}"
SH
  # macOS can run a shell fallback for a launcher with a scripted interpreter.
  {
    printf '#!%s\n' "$T/bin/python"
    printf '%s\n' 'exec "$FIX/bin/python" "$0" "$@"'
  } >"$T/bin/openhands"
  chmod +x "$T/bin/openhands"
  ln -s "$T/source/fixture-skill" "$T/home/.agents/skills/fixture-skill"

  for root in .openhands .agents; do
    ln -s "$T/source/handoff" "$T/home/$root/skills/handoff"
    FIXTURE_DISCOVERY=omit run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
    [ "$status" -eq 1 ]
    grep -qxF "revamp-tool-check: openhands handoff $rev fail" "$ev"
    grep -qxF "why: handoff OpenHands did not discover the handoff skill" "$ev"

    FIXTURE_DISCOVERY=discover run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
    [ "$status" -eq 0 ]
    grep -qxF "revamp-tool-check: openhands handoff $rev pass" "$ev"
    rm "$T/home/$root/skills/handoff"
  done

  mkdir -p "$T/home/.openhands/skills/handoff"
  printf -- '---\nname: [handoff\ndescription: invalid YAML\n---\nsteps\n' >"$T/home/.openhands/skills/handoff/SKILL.md"
  FIXTURE_DISCOVERY=discover run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  [ "$status" -eq 1 ]
  grep -qxF "revamp-tool-check: openhands handoff $rev fail" "$ev"
  grep -qxF "why: handoff OpenHands did not discover the handoff skill" "$ev"
  rm "$T/home/.openhands/skills/handoff/SKILL.md"
  rmdir "$T/home/.openhands/skills/handoff"

  FIXTURE_DISCOVERY=discover run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  [ "$status" -eq 1 ]
  grep -qxF "revamp-tool-check: openhands handoff $rev fail" "$ev"
  grep -qxF "why: handoff OpenHands did not discover the handoff skill" "$ev"

  FIXTURE_DISCOVERY=legacy run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  [ "$status" -eq 1 ]
  grep -qxF "why: handoff OpenHands did not discover the handoff skill" "$ev"

  FIXTURE_DISCOVERY=error run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  [ "$status" -eq 1 ]
  grep -qxF "why: handoff OpenHands user skill loader failed with exit 1" "$ev"
  ! grep -qF 'fixture SDK diagnostic' "$ev"

  ln -s "$T/source/handoff" "$T/home/.openhands/skills/handoff"
  LITELLM_LOCAL_MODEL_COST_MAP=False LOG_TO_FILE=true FIXTURE_DISCOVERY=discover \
    run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  [ "$status" -eq 0 ]
  diff -u <(printf '%s\n' 'LITELLM_LOCAL_MODEL_COST_MAP=True' 'LOG_TO_FILE=false') "$T/probe-env"
  diff -u "$T/probe-env" "$T/version-env"

  stub openhands <<'SH'
[ "$1" = --version ] && echo 'OpenHands CLI fixture'
SH
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  grep -qxF "revamp-tool-check: openhands handoff $rev fail" "$ev"
  grep -qxF "why: handoff OpenHands skill discovery is unavailable for this launcher" "$ev"
}

@test "agent check: OpenHands loads shared skills and needs enabled memory" {
  local rev ev s
  rev="$(git -C "$AGENTBREW" rev-parse HEAD)"
  ev="$T/home/.local/state/revamp/agent-matrix/openhands-$REVAMP_TODAY.txt"
  printf 'env\tresult\tdate\trevision\tevidence\n' >"$REVAMP_AGENT_MATRIX"
  export REVAMP_AGENT_TOOLS="$T/tools"
  printf '%s\n' mcp guard-hooks analyze >"$REVAMP_AGENT_TOOLS"
  task_skill "$T/home/.agents/skills" analyze
  stub openhands <<'SH'
case "$*" in
  --version) echo 1.0 ;;
  "mcp list") echo '  • memory-other [✓ enabled]'; echo "  • memory [$MEMORY_STATUS]" ;;
  *) exit 1 ;;
esac
SH
  stub guard <<'SH'
printf 'revamp-tool-check: %s guard-hooks %s pass\n' "$3" "$2"
SH
  export REVAMP_GUARD_CHECK="$T/bin/guard" MEMORY_STATUS="✓ enabled"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  [ "$status" -eq 0 ]
  grep -qxF "revamp-agent-check: openhands $rev pass" "$ev"
  rm "$T/home/.agents/skills/analyze/SKILL.md"
  MEMORY_STATUS="✗ disabled" run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  [ "$status" -eq 1 ]
  for s in mcp analyze; do
    grep -qxF "revamp-tool-check: openhands $s $rev fail" "$ev"
  done
}

@test "agent check: OpenHands discovers analyze only when its front matter passes strict AgentSkills rules" {
  local rev ev bad want_why
  rev="$(git -C "$AGENTBREW" rev-parse HEAD)"
  ev="$T/home/.local/state/revamp/agent-matrix/openhands-2026-12-05.txt"
  printf 'env\tresult\tdate\trevision\tevidence\n' >"$REVAMP_AGENT_MATRIX"
  stub openhands <<'SH'
case "$*" in
  --version) echo 1.0 ;;
  "mcp list") echo '  • memory [✓ enabled]' ;;
  *) exit 1 ;;
esac
SH
  stub guard <<'SH'
printf 'revamp-tool-check: %s guard-hooks %s pass\n' "$3" "$2"
SH
  export REVAMP_GUARD_CHECK="$T/bin/guard" REVAMP_TODAY=2026-12-05
  export AGENT_TOOL_LIST="mcp guard-hooks analyze"

  # positive: the shipped analyze skill (folded description) in the shared folder
  mkdir -p "$T/home/.agents/skills/analyze"
  cp "$REAL_DIR/../skill-plugins/workflow/analyze/SKILL.md" "$T/home/.agents/skills/analyze/SKILL.md"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  [ "$status" -eq 0 ]
  grep -qxF "revamp-tool-check: openhands analyze $rev pass" "$ev"
  AGENT_ENVS=(openhands); [ "$(agent_envs_passing)" = 1 ]

  # positive: the native ~/.openhands/skills folder backs discovery too
  rm -r "$T/home/.agents/skills/analyze"
  mkdir -p "$T/home/.openhands/skills/analyze"
  cp "$REAL_DIR/../skill-plugins/workflow/analyze/SKILL.md" "$T/home/.openhands/skills/analyze/SKILL.md"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  [ "$status" -eq 0 ]
  grep -qxF "revamp-tool-check: openhands analyze $rev pass" "$ev"

  # regression: missing from both folders stays a visible fail
  rm -r "$T/home/.openhands/skills/analyze"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  [ "$status" -eq 1 ]
  grep -qxF "revamp-tool-check: openhands analyze $rev fail" "$ev"
  grep -qxF "why: analyze no analyze skill in ~/.agents/skills or ~/.openhands/skills" "$ev"
  [ "$(agent_envs_passing)" = 0 ]

  # regression: files OpenHands' strict loader skips must never pass
  mkdir -p "$T/home/.agents/skills/analyze"
  for bad in uppercase underscore double-hyphen leading-hyphen too-long mismatch unclosed-quote bad-yaml empty-desc triggers-scalar; do
    case "$bad" in
      uppercase) want_why="name must be a 1-64 character lowercase hyphenated string"
        printf -- '---\nname: Analyze\ndescription: Check drift.\n---\nsteps\n' ;;
      underscore) want_why="name must be a 1-64 character lowercase hyphenated string"
        printf -- '---\nname: analyze_v2\ndescription: Check drift.\n---\nsteps\n' ;;
      double-hyphen) want_why="name must be a 1-64 character lowercase hyphenated string"
        printf -- '---\nname: analyze--v2\ndescription: Check drift.\n---\nsteps\n' ;;
      leading-hyphen) want_why="name must be a 1-64 character lowercase hyphenated string"
        printf -- '---\nname: -analyze\ndescription: Check drift.\n---\nsteps\n' ;;
      too-long) want_why="name must be a 1-64 character lowercase hyphenated string"
        printf -- '---\nname: %064d0\ndescription: Check drift.\n---\nsteps\n' 0 ;;
      mismatch) want_why="name does not match its skill folder"
        printf -- '---\nname: other\ndescription: Check drift.\n---\nsteps\n' ;;
      unclosed-quote) want_why="front matter is not valid YAML"
        printf -- '---\nname: analyze\ndescription: "unclosed\n---\nsteps\n' ;;
      bad-yaml) want_why="front matter is not valid YAML"
        printf -- '---\nname: analyze\ndescription: Check drift.\nmetadata: [unclosed\n---\nsteps\n' ;;
      empty-desc) want_why="description must be a non-empty string"
        printf -- '---\nname: analyze\ndescription: ""\n---\nsteps\n' ;;
      triggers-scalar) want_why="triggers must be a list"
        printf -- '---\nname: analyze\ndescription: Check drift.\ntriggers: notalist\n---\nsteps\n' ;;
    esac >"$T/home/.agents/skills/analyze/SKILL.md"
    run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
    [ "$status" -eq 1 ]
    grep -qxF "revamp-tool-check: openhands analyze $rev fail" "$ev"
    grep -qxF "revamp-agent-check: openhands $rev fail" "$ev"
    grep -qxF "why: analyze $want_why" "$ev"
    [ "$(agent_envs_passing)" = 0 ]
  done

  # a skipped shared copy does not hide a valid native copy, as in the CLI
  mkdir -p "$T/home/.openhands/skills/analyze"
  cp "$REAL_DIR/../skill-plugins/workflow/analyze/SKILL.md" "$T/home/.openhands/skills/analyze/SKILL.md"
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  [ "$status" -eq 0 ]
  grep -qxF "revamp-tool-check: openhands analyze $rev pass" "$ev"
}

@test "agent check: OpenHands without mcp list reports an MCP failure" {
  local rev ev
  rev="$(git -C "$AGENTBREW" rev-parse HEAD)"
  ev="$T/home/.local/state/revamp/agent-matrix/openhands-$REVAMP_TODAY.txt"
  printf 'env\tresult\tdate\trevision\tevidence\n' >"$REVAMP_AGENT_MATRIX"
  export REVAMP_AGENT_TOOLS="$T/tools"
  echo mcp >"$REVAMP_AGENT_TOOLS"
  stub openhands <<'SH'
case "$*" in
  --version) echo 'OpenHands CLI fixture' ;;
  "mcp list") echo "Error: No such command 'mcp'." >&2; exit 2 ;;
  *) exit 1 ;;
esac
SH
  run bash "$REAL_DIR/agent-check.sh" --revision "$rev" openhands
  [ "$status" -eq 1 ]
  grep -qxF "revamp-agent-check: openhands $rev fail" "$ev"
  grep -qxF "revamp-tool-check: openhands mcp $rev fail" "$ev"
  grep -qxF 'why: mcp `openhands mcp list` failed with exit 2' "$ev"
}

@test "agent check: OpenCode memory failures name distinct reasons and keep endpoints out of evidence" {
  local rev ev mode reasons=()
  rev="$(git -C "$AGENTBREW" rev-parse HEAD)"
  ev="$T/home/.local/state/revamp/agent-matrix/opencode-$REVAMP_TODAY.txt"
  printf 'env\tresult\tdate\trevision\tevidence\n' >"$REVAMP_AGENT_MATRIX"
  export REVAMP_AGENT_TOOLS="$T/tools" REVAMP_AGENT_CHECK_TIMEOUT=2
  echo mcp >"$REVAMP_AGENT_TOOLS"
  # The rows look like `opencode mcp list`: icon, name, status, then the endpoint.
  stub opencode <<'SH'
[ "$1" != --version ] || { echo 1.0; exit 0; }
[ "$*" = "mcp list" ] || exit 1
url=http://127.0.0.1:4321/fixture-endpoint
case "$MODE" in
  command-failure) echo "Error: $url refused the connection" >&2; exit 3 ;;
  timeout) exec sleep 10 ;;
  missing-row) echo "●  ✓ memory-other connected"; echo "    $url" ;;
  empty-list) echo "No MCP servers configured" ;;
  empty-output) : ;;
  unknown-shape) echo "servers:"; echo "  - tool-a $url" ;;
  disconnected) echo "●  ✗ memory disconnected"; echo "    $url" ;;
  connected) echo "●  ✓ memory connected"; echo "    $url" ;;
esac
SH
  for mode in command-failure timeout missing-row disconnected empty-list unknown-shape empty-output; do
    MODE="$mode" run bash "$REAL_DIR/agent-check.sh" --revision "$rev" opencode
    [ "$status" -eq 1 ]
    grep -qxF "revamp-tool-check: opencode mcp $rev fail" "$ev"
    [ "$(grep -cE '127\.0\.0\.1|fixture-endpoint|refused' "$ev")" = 0 ]
    reasons+=("$(grep '^why: mcp ' "$ev")")
  done
  [[ "${reasons[0]}" == *"exit 3"* ]]
  [[ "${reasons[1]}" == *"timed out after 2s"* ]]
  [ "${reasons[2]}" = 'why: mcp `opencode mcp list` lists no memory server: other servers only (2 lines: 0 no-servers notice, 1 status rows, 1 other)' ]
  [[ "${reasons[3]}" == *"not connected or enabled"* ]]
  # A missing row names its shape from counts, so an empty list and a changed
  # row format read apart.
  [ "${reasons[4]}" = 'why: mcp `opencode mcp list` lists no memory server: empty list (1 lines: 1 no-servers notice, 0 status rows, 0 other)' ]
  [ "${reasons[5]}" = 'why: mcp `opencode mcp list` lists no memory server: unknown row shape (2 lines: 0 no-servers notice, 0 status rows, 2 other)' ]
  [ "${reasons[6]}" = 'why: mcp `opencode mcp list` lists no memory server: empty output (0 lines: 0 no-servers notice, 0 status rows, 0 other)' ]
  [ "$(printf '%s\n' "${reasons[@]}" | sort -u | wc -l | tr -d ' ')" = 7 ]
  MODE=connected run bash "$REAL_DIR/agent-check.sh" --revision "$rev" opencode
  [ "$status" -eq 0 ]
  grep -qxF "revamp-tool-check: opencode mcp $rev pass" "$ev"
}

@test "agent check: Kimi needs an enabled global memory entry from its own API" {
  local rev ev mode
  rev="$(git -C "$AGENTBREW" rev-parse HEAD)"
  ev="$T/home/.local/state/revamp/agent-matrix/kimi-$REVAMP_TODAY.txt"
  printf 'env\tresult\tdate\trevision\tevidence\n' >"$REVAMP_AGENT_MATRIX"
  export REVAMP_AGENT_TOOLS="$T/tools"
  echo mcp >"$REVAMP_AGENT_TOOLS"
  stub kimi <<'SH'
[ "$1" != --version ] || { echo 2.10.1; exit 0; }
[ "$*" = "web --json --port 0" ] && [ "$MODE" != unsupported ] || exit 1
exec python3 - <<'PY'
import json, os
from http.server import BaseHTTPRequestHandler, HTTPServer

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if (self.path != "/api/v1/mcp/entries?scope=global" or
                self.headers.get("Authorization") != "Bearer fixture"):
            self.send_error(403)
            return
        servers = [{"name": "memory-other", "scope": "global", "enabled": True},
                   {"name": "memory", "scope": "project", "enabled": True},
                   {"name": "memory", "scope": "global", "enabled": os.environ["MODE"] == "enabled"}]
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps({"data": {"servers": servers}}).encode())

server = HTTPServer(("127.0.0.1", 0), Handler)
print(json.dumps({"origin": "http://127.0.0.1:%d" % server.server_port, "token": "fixture"}), flush=True)
server.serve_forever()
PY
SH
  for mode in unsupported disabled; do
    MODE="$mode" run bash "$REAL_DIR/agent-check.sh" --revision "$rev" kimi
    [ "$status" -eq 1 ]
    grep -qxF "revamp-tool-check: kimi mcp $rev fail" "$ev"
    if [ "$mode" = unsupported ]; then
      grep -qxF 'why: mcp Kimi MCP API unavailable' "$ev"
    else
      grep -qxF 'why: mcp Kimi does not show global memory enabled' "$ev"
    fi
  done
  MODE=enabled run bash "$REAL_DIR/agent-check.sh" --revision "$rev" kimi
  [ "$status" -eq 0 ]
  grep -qxF "revamp-tool-check: kimi mcp $rev pass" "$ev"
}

@test "S29 compares the newest complete week and refuses missing evidence" {
  export REVAMP_TOKEN_SCRIPT="$T/token-usage.mjs"
  echo 'console.log(JSON.stringify([{tokensPerPR:13000000,warnings:[]}]))' > "$REVAMP_TOKEN_SCRIPT"
  run story_S29
  [ "$status" -eq 0 ]
  echo 'console.log(JSON.stringify([{tokensPerPR:13000001,warnings:[]},{tokensPerPR:1}]))' > "$REVAMP_TOKEN_SCRIPT"
  run story_S29
  [ "$status" -eq 1 ]
  echo 'console.log(JSON.stringify([{tokensPerPR:null,warnings:["stale"]}]))' > "$REVAMP_TOKEN_SCRIPT"
  run story_S29
  [ "$status" -eq 2 ]
  rm "$REVAMP_TOKEN_SCRIPT"
  run story_S29
  [ "$status" -eq 2 ]
}

@test "S29 explains missing plan numbers using only fixed reasons" {
  export REVAMP_TOKEN_SCRIPT="$T/token-usage.mjs"
  for reason in 'Project counts unavailable.' 'Project not known for more than 10% of tokens.' hidden; do
    echo "console.log(JSON.stringify([{tokensPerPR:56,planTokensPerPR:null,planReason:'$reason',warnings:[]}]))" > "$REVAMP_TOKEN_SCRIPT"
    run story_S29
    [ "$status" -eq 0 ]
    [[ "$output" != *hidden* ]]
    if [ "$reason" != hidden ]; then [[ "$output" == *"$reason"* ]]; fi
  done
}

@test "S29 shows plan cost but only the original number sets the verdict" {
  export REVAMP_TOKEN_SCRIPT="$T/token-usage.mjs"
  echo 'console.log(JSON.stringify([{tokensPerPR:13000001,planTokensPerPR:40,warnings:[]}]))' > "$REVAMP_TOKEN_SCRIPT"
  run story_S29
  [ "$status" -eq 1 ]
  [[ "$output" == *"13000001 tokens per merged PR"*'plan 40'* ]]
  echo 'console.log(JSON.stringify([{tokensPerPR:13000000,planTokensPerPR:null,warnings:[]}]))' > "$REVAMP_TOKEN_SCRIPT"
  run story_S29
  [ "$status" -eq 0 ]
  [[ "$output" == *"13000000 tokens per merged PR"*'plan unknown'* ]]
}

@test "S29 yesterday alone cannot hide an earlier missing active day" {
  export HOME="$T/home"
  export REVAMP_TOKEN_REPOS=fyodoriv/agentbrew REVAMP_TOKEN_SCRIPT="$REAL_DIR/token-usage.mjs"
  stub agentsview <<'SH'
if [ "$2" = stats ]; then echo '{"tool_mix":{"total_calls":3}}'; exit; fi
node <<'JS'
const counts = {inputTokens:1,cacheCreationTokens:2,cacheReadTokens:3,outputTokens:4};
const daily = Array.from({length:7}, (_,i) => ({
  date:new Date(Date.now()-(i+1)*86400000).toISOString().slice(0,10), ...counts,
  agentBreakdowns:[{agent:"codex",...counts}], modelBreakdowns:[{modelName:"other",...counts}]
}));
if (process.env.GAP) daily.splice(3,1);
console.log(JSON.stringify({daily}));
JS
SH
  stub gh <<'SH'
case "$*" in *search/issues*) echo '{"incomplete_results":false,"total_count":1}' ;; esac
SH
  run story_S29
  [ "$status" -eq 0 ]
  export GAP=1
  run story_S29
  [ "$status" -eq 2 ]
}

@test "S29 has a status-only tile and contributes to the 29-story target" {
  jq -e '
    (.tiles[0].query.chartSettings.goalLines[0].value == 29) and
    ([.tiles[] | select(.name | startswith("Revamp S29:")) | .query.source.query] |
      length == 1 and (.[0] | contains("revamp.story") and contains("properties.status") and
      contains("S29") and (contains("properties.value") | not)))
  ' "$REAL_DIR/posthog-tiles.json" >/dev/null
  grep -q 'stories_green|all|stories|up|29|' "$REAL_DIR/metrics.sh"
}
