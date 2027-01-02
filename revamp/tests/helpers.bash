# shellcheck shell=bash disable=SC2034,SC2015,SC2016,SC2154,SC2030,SC2031
# SC2034: read by the .bats files. SC2154: bats sets status and output. SC2015: every "a && b || c"
# here has a c that is right whenever a or b fails. SC2016: jq programs. SC2030/SC2031: fixture
# runs change HOME and PATH inside a subshell on purpose.
# Shared helpers for the tooling revamp acceptance checks.
#
# Every story check is a function story_SNN. It returns:
#   0  the story is true (green)
#   1  the story is not true yet (red); it prints "RED: <why>"
#   2  the evidence could not be read (incomplete); it prints "INCOMPLETE: <why>"
# Incomplete is never green. A missing tool, a failed network read, an
# unreadable file or a missing repo is incomplete, not a pass and not a skip.
#
# Every check is read-only toward the repos and this Mac. Behavior checks
# (render, backup round trip, chezmoi add/forget and rollback) run only inside
# mktemp dirs. The one exception is memory_maintain_survivor_ok: it runs the
# memory maintenance job once.
# Every path and command can be pointed at a fixture with REVAMP_* variables,
# which is how tests/acceptance-integrity.bats runs these same functions.

# Local settings for this Mac, so `bash revamp/run.sh` works in a fresh shell.
# The file holds REVAMP_*=value lines, blank lines and # comments. It is parsed,
# never sourced: no expansion, no command runs. One pair of outer quotes is
# removed, and a leading ~/ becomes the home folder. An exported variable wins
# over the file. Lifecycle scope: the sourcing shell (bats file, metrics.sh run).
# The first bad line is kept in REVAMP_SETTINGS_ERROR; the stories that need
# settings report it as incomplete.
REVAMP_SETTINGS="${REVAMP_SETTINGS:-${REVAMP_HOME:-$HOME}/.config/revamp/settings.env}"
REVAMP_SETTINGS_ERROR=""
load_revamp_settings() { # [file]
  local file="${1:-$REVAMP_SETTINGS}" line key value n=0
  [ -f "$file" ] || return 0
  [ -r "$file" ] || { REVAMP_SETTINGS_ERROR="$file is not readable"; return 0; }
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    line="${line%$'\r'}"
    case "$line" in '' | '#'*) continue ;; esac
    key="${line%%=*}"
    if [ "$key" = "$line" ] || ! [[ "$key" =~ ^REVAMP_[A-Z0-9_]+$ ]]; then
      [ -n "$REVAMP_SETTINGS_ERROR" ] || REVAMP_SETTINGS_ERROR="$file line $n is not a REVAMP_NAME=value line"
      continue
    fi
    value="${line#*=}"
    if [[ "$value" =~ ^\"(.*)\"$ ]] || [[ "$value" =~ ^\'(.*)\'$ ]]; then value="${BASH_REMATCH[1]}"; fi
    # shellcheck disable=SC2088 # a literal ~/ prefix, matched on purpose
    case "$value" in '~/'*) value="${REVAMP_HOME:-$HOME}/${value#'~/'}" ;; esac
    [ -n "${!key+x}" ] && continue
    printf -v "$key" '%s' "$value"
    export "${key?}"
  done <"$file"
}
load_revamp_settings

APPS="${REVAMP_APPS:-$HOME/apps}"
HOME_DIR="${REVAMP_HOME:-$HOME}"
AGENTBREW="${REVAMP_AGENTBREW:-$APPS/tooling/agentbrew}"
DOTFILES="${REVAMP_DOTFILES:-$APPS/tooling/dotfiles}"
TASKSMD="${REVAMP_TASKSMD:-$APPS/tooling/tasks.md}"
CAREERBREW="${REVAMP_CAREERBREW:-$APPS/careerbrew}"
TOOL_REPOS=("$AGENTBREW" "$DOTFILES" "$TASKSMD" "$CAREERBREW")
read -r -a GH_REPOS <<<"${REVAMP_GH_REPOS:-fyodoriv/agentbrew fyodoriv/dotfiles fyodoriv/careerbrew tasksmd/tasks.md}"
read -r -a PLAN_REPOS <<<"${REVAMP_PLAN_REPOS:-fyodoriv/agentbrew fyodoriv/dotfiles}"
read -r -a TASKS_APPS <<<"${REVAMP_TASKS_APPS:-comic-studio sidequest cashcast cashcast-public}"
REVAMP_DIR="$(cd "$(dirname "${BATS_TEST_FILENAME:-${BASH_SOURCE[0]}}")/.." && pwd)"
MANIFEST="${REVAMP_MANIFEST:-$REVAMP_DIR/replacements.tsv}"
DECISIONS="${REVAMP_DECISIONS:-$REVAMP_DIR/decisions.tsv}"
GIT_REF="${REVAMP_REF:-origin/HEAD}"
# LaunchAgent state recorded before M7 (the first launcher removal).
LAUNCHD_SNAPSHOT="${REVAMP_LAUNCHD_SNAPSHOT:-$HOME_DIR/.local/state/revamp/launchd-before-M7.tsv}"
# Checked-in data the checks read. STORIES.md says who fills each file and when.
DATA_DIR="${REVAMP_DATA:-$REVAMP_DIR/data}"
CONTRIBUTIONS="${REVAMP_CONTRIBUTIONS:-$DATA_DIR/contributions.tsv}"
LABEL_MAP="${REVAMP_LABEL_MAP:-$DATA_DIR/launchd-label-map.tsv}"
BREW_PROFILES="${REVAMP_BREW_PROFILES:-$DATA_DIR/brew-profiles.tsv}"
JOB_FEATURES="${REVAMP_JOB_FEATURES:-$DATA_DIR/job-search-features.txt}"
# Pilots (M10, M13): each pilot row, its decision and expected outcomes, and the results.
PILOTS="${REVAMP_PILOTS:-$DATA_DIR/pilots.tsv}"
PILOT_RESULTS="${REVAMP_PILOT_RESULTS:-$DATA_DIR/pilot-results.tsv}"
# App Store ids that dotfiles-mas-upgrade skips today (Xcode, WhatsApp).
read -r -a MAS_EXCLUDED_IDS <<<"${REVAMP_MAS_EXCLUDED_IDS:-497799835 310633997}"
DEFAULTS_JSON="${REVAMP_DEFAULTS_JSON:-$DOTFILES/data/macos-defaults.json}"
# Entry points the checks call. Each one is built by the milestone named in STORIES.md.
OWN_SYNC="${REVAMP_OWN_SYNC:-agentbrew sync --only rules,commands}"
DOCTOR_CMD="${REVAMP_DOCTOR_CMD:-$DOTFILES/bin/dotfiles-doctor --module chezmoi --json}"
DEFAULTS_REAPPLY="${REVAMP_DEFAULTS_REAPPLY:-$DOTFILES/bin/dotfiles-defaults-reapply}"
# Folder tiles bin/setup-dock puts in the Dock today; X13 must keep them.
read -r -a DOCK_FOLDERS <<<"${REVAMP_DOCK_FOLDERS:-/Applications ~/apps ~/Downloads}"
GITLEAKS_CONFIG="${REVAMP_GITLEAKS_CONFIG:-$DOTFILES/.gitleaks.toml}"
MEMORY_SERVICE_SRC="${REVAMP_MEMORY_SERVICE_SRC:-}"
# Mac rollback re-applies the tagged dotfiles with these chezmoi arguments.
CHEZMOI_ROLLBACK_ARGS="${REVAMP_CHEZMOI_ROLLBACK_ARGS-"--exclude=scripts"}"
# The memory maintenance job that must keep working before its dotfiles copy is deleted.
MAINTAIN_LABEL="${REVAMP_MAINTAIN_LABEL:-com.agentbrew.mcp-memory-maintain}"
MEMORY_VERIFY_CMD="${REVAMP_MEMORY_VERIFY_CMD:-agentbrew memory verify-backup --json}"
MAINTAIN_WAIT="${REVAMP_MAINTAIN_WAIT:-900}" # seconds a kickstarted run may take
MAINTAIN_POLL="${REVAMP_MAINTAIN_POLL:-5}"
GIT_SCHED_LABEL=org.git-scm.git.hourly
# shellcheck source=../schedule-policy.bash
. "$REVAMP_DIR/schedule-policy.bash"
# The UTC day: report weeks and their records are UTC.
TODAY="${REVAMP_TODAY:-$(date -u +%F)}"
GH_LIMIT="${REVAMP_GH_LIMIT:-1000}"
GOAL_LOG="${REVAMP_GOAL_LOG:-$HOME_DIR/.local/state/agentbrew/goal-retros.jsonl}"
# Readiness stories (S20-S23, added 2026-12-07). Receipts on this Mac, data in the repo.
STORY_NOW="${REVAMP_NOW_EPOCH:-$(date +%s)}"
DAILY_REPORT="${REVAMP_DAILY_REPORT:-$HOME_DIR/.local/state/revamp/daily-report.json}"
RESTORE_RECEIPT="${REVAMP_RESTORE_RECEIPT:-$HOME_DIR/.local/state/revamp/restore-rehearsal.tsv}"
AGENT_MATRIX="${REVAMP_AGENT_MATRIX:-$DATA_DIR/agent-matrix.tsv}"
LOCAL_TASK_MIGRATION="${REVAMP_LOCAL_TASK_MIGRATION:-$HOME_DIR/.local/state/revamp/task-migration.tsv}"
TASK_MIGRATION="${REVAMP_TASK_MIGRATION:-$DATA_DIR/task-migration.tsv}"
ROLLOUT="${REVAMP_ROLLOUT:-$DATA_DIR/rollout.tsv}"
AGENT_TOOLS="${REVAMP_AGENT_TOOLS:-$DATA_DIR/agent-tools.txt}"
# The lowest gh version the task skills were checked on (X04). Empty until M9 records it.
GH_PIN="${REVAMP_GH_PIN:-$DATA_DIR/gh-pin.txt}"
LAUNCHD_RESTORE_RECEIPT="${REVAMP_LAUNCHD_RESTORE_RECEIPT:-$HOME_DIR/.local/state/revamp/launchd-restore.tsv}"
# Required agents for S22 and X02 to X04 (decision D10).
read -r -a AGENT_ENVS <<<"${REVAMP_AGENT_ENVS:-claude-code codex opencode orca kimi openhands}"
# What the agent-config restore rehearsal must cover (plan: "If something goes wrong").
# A target that does not exist on this Mac is deferred to the first Mac that has it.
read -r -a RESTORE_TARGETS <<<"${REVAMP_RESTORE_TARGETS:-.claude .claude.json .codex .config/opencode .kiro}"
# GitHub owner of the app repos (S07 reads their issues).
APP_GH_OWNER="${REVAMP_APP_GH_OWNER:-fyodoriv}"
# Pages of the daily report: the stable private page (task #1671). Empty = any claude.ai artifact page.
DAILY_REPORT_URL="${REVAMP_DAILY_REPORT_URL:-}"
OWNER_MINUTES_MAX="${REVAMP_OWNER_MINUTES_MAX:-230}"
# careerbrew on GitHub (S24 and S25 read its main branch) and the career-ops commit
# with the US-only location fix that every pin must equal or descend from (decision E1).
CAREERBREW_GH="${REVAMP_CAREERBREW_GH:-fyodoriv/careerbrew}"
CAREER_OPS_FIX="${REVAMP_CAREER_OPS_FIX:-cd3a80d754fe31ccb2866452d59915f3c7e3a0ba}"
# One worker per host on plan tasks (decisions H1, H2). The coordinator appends a row
# (date, host, task, state) to the receipt when it starts, checks or stops a worker.
WORKERS="${REVAMP_WORKERS:-$HOME_DIR/.local/state/revamp/workers.tsv}"
read -r -a WORKER_HOSTS <<<"${REVAMP_WORKER_HOSTS:-claude codex kimi}"
# Dashboards, usage gaps and the skill score (S26 to S28).
METRICS_SH="${REVAMP_METRICS_SH:-$REVAMP_DIR/metrics.sh}"
GAPS_SCRIPT="${REVAMP_GAPS_SCRIPT:-$REVAMP_DIR/usage-gaps.sh}"
SKILL_EVAL_DIR="${REVAMP_SKILL_EVAL_DIR:-$HOME_DIR/.cache/agentbrew/skill-eval}"
# The four upstream contributions named in milestone M14.
M14_CONTRIBUTIONS=(X07 X08 X14 X26)
# The only rows whose upstream project's rules refuse our change (decision D12).
# A code change, not a data edit, is needed to add one.
DECLINABLE_CONTRIBUTIONS=(X08 X14)
# M12 keeps our own path once an upstream PR has been open for six weeks:
# from then on the row's fallback decides it, as for a declined PR (#1683).
UPSTREAM_DEADLINE_DAYS=42
# Old npm package = Homebrew formula that must work before its notice ships.
NPM_TO_BREW=(
  agentbrew=fyodoriv/tap/agentbrew
  @tasks-md/cli=fyodoriv/tap/tasks-md
  @tasks-md/lint=fyodoriv/tap/tasks-md
  @tasks-md/parser=fyodoriv/tap/tasks-md
  tasks-mcp=fyodoriv/tap/tasks-md
)
MANIFEST_HEADER=$'id\tverdict\trepo\tpath\tcheck\tupstream_pr\tkind\tfallback'
DECISIONS_HEADER=$'id\tanswer\tsource\tdue\ttrigger'
PILOTS_HEADER=$'row\tmilestone\tdecision\told\toutcomes'
PILOT_RESULTS_HEADER=$'row\toutcome\tresult\tdate\tevidence'

red() { echo "RED: $*" >&2; return 1; }
incomplete() { echo "INCOMPLETE: $*" >&2; return 2; }
missing() { red "$@"; }
last_line() { printf '%s' "${1##*$'\n'}" | cut -c1-120; }

# Read a producer to its end, check its status, then match. `producer | grep -q`
# fails a match under pipefail, and `< <(producer)` hides a failed producer.
# 0: a match. 1: no match. 2: the producer or grep failed.
match_from() { # grep-args... :: producer...
  local args=() out rc=0
  while [ "$1" != :: ]; do args+=("$1"); shift; done
  shift
  out="$("$@")" || return 2
  grep "${args[@]}" <<<"$out" || rc=$?
  [ "$rc" -le 1 ] || rc=2
  return "$rc"
}

# Run one story inside bats: print its lines so TAP carries the reason.
check_story() {
  run "story_$1"
  [ -z "$output" ] || printf '%s\n' "$output" >&2
  [ "$status" -eq 0 ]
}

need_repo() {
  [ -d "$1" ] && git -C "$1" rev-parse --git-dir >/dev/null 2>&1 \
    || incomplete "repo not found or not readable: $1"
}

scratch() {
  # Avoid a doubled slash in HOME that Path.home() would collapse.
  local base="${TMPDIR:-/tmp}"
  mktemp -d "${base%/}/revamp.XXXXXX" 2>/dev/null || incomplete "cannot make a scratch folder"
}

need_cmd() { command -v "$1" >/dev/null 2>&1 || incomplete "$1 is not installed, so this cannot be checked"; }

decision() { # Q-id -> first letter of the recorded answer (a, b, ...), or empty
  [ -r "$DECISIONS" ] || return 0
  awk -F'\t' -v q="$1" '$1 == q { print substr($2, 1, 1); exit }' "$DECISIONS"
}

# ---------------------------------------------------------------- replace list

manifest_row() { awk -F'\t' -v id="$1" 'NR > 1 && $1 == id' "$MANIFEST"; }

manifest_ok() {
  [ -r "$MANIFEST" ] || { incomplete "replace list not readable: $MANIFEST"; return; }
  [ "$(head -1 "$MANIFEST")" = "$MANIFEST_HEADER" ] \
    || { red "replace list header is not: ${MANIFEST_HEADER//$'\t'/ }"; return; }
}

# Contribution identity: data/contributions.tsv names, per row, the upstream
# repo the PR must be in, an extended regex the PR title or body must match, and
# an extended regex one changed file path must match. A PR that only names the
# feature, or only edits docs, did not implement it.
contribution_meta() { # id -> "repo<TAB>feature regex<TAB>path regex", or nothing
  [ -r "$CONTRIBUTIONS" ] || return 0
  awk -F'\t' -v id="$1" 'NR > 1 && $1 == id { print $2 "\t" $3 "\t" $4; exit }' "$CONTRIBUTIONS"
}

# declined_state id. A `declined` row is read as a CLOSED PR only with proof:
# the row is in DECLINABLE_CONTRIBUTIONS, its declined_rule links the expected
# upstream repo's rule at a fixed commit, and declined_decision names an owner
# row in decisions.tsv whose answer starts with "declined" and names the row.
# Prints CLOSED, or a reason with 1 (not proven) or 2 (cannot read).
declined_state() {
  local id="$1" want rule decision
  [[ " ${DECLINABLE_CONTRIBUTIONS[*]} " == *" $id "* ]] \
    || { echo "$id cannot be declined: only ${DECLINABLE_CONTRIBUTIONS[*]} can"; return 1; }
  [ -r "$CONTRIBUTIONS" ] && [ -r "$DECISIONS" ] \
    || { echo "$id: cannot read $CONTRIBUTIONS or $DECISIONS"; return 2; }
  # "-" stands for an empty cell: read would merge two tabs into one.
  IFS=$'\t' read -r want rule decision < <(awk -F'\t' -v id="$id" \
    'NR > 1 && $1 == id { print $2 "\t" ($5 == "" ? "-" : $5) "\t" ($6 == "" ? "-" : $6); exit }' "$CONTRIBUTIONS")
  [[ -n "$want" && "$rule" == "https://github.com/$want/blob/"* && "${rule#"https://github.com/$want/blob/"}" =~ ^[0-9a-f]{40}/. ]] \
    || { echo "$id: declined with no link to the upstream rule at a fixed commit in $CONTRIBUTIONS"; return 1; }
  awk -F'\t' -v d="$decision" -v id="$id" \
    'NR > 1 && $1 == d && $2 ~ /^declined/ && $2 ~ ("(^|[^A-Za-z0-9])" id "([^A-Za-z0-9]|$)") && $3 ~ /^owner / { ok = 1 }
     END { exit !ok }' "$DECISIONS" \
    || { echo "$id: declined with no owner decision ($decision) in $DECISIONS"; return 1; }
  echo CLOSED
}

# contribution_state id url. Prints MERGED, CLOSED, PENDING, or for an open PR
# "OPEN <deadline>" before the six-week fallback deadline and "OVERDUE <deadline>"
# from it on (deadline = the PR's createdAt + UPSTREAM_DEADLINE_DAYS), and returns 0.
# Returns 1 with a reason when the PR is not this row's contribution (wrong
# upstream repo, no mention of the feature, no changed file under the row's
# path regex, or the same PR on two rows).
# Returns 2 when GitHub or the identity data cannot be read.
contribution_state() {
  local id="$1" url="$2" meta want feature paths repo out state n due
  [ "$url" = pending ] && { echo PENDING; return 0; }
  [ "$url" = declined ] && { declined_state "$id"; return; }
  [[ "$url" =~ ^https://github\.com/([^/]+/[^/]+)/pull/[0-9]+$ ]] \
    || { echo "upstream_pr is not pending, declined or a PR link: $url"; return 2; }
  repo="${BASH_REMATCH[1]}"
  meta="$(contribution_meta "$id")"
  [ -n "$meta" ] || { echo "$id has no expected upstream repo in $CONTRIBUTIONS"; return 2; }
  IFS=$'\t' read -r want feature paths <<<"$meta"
  [ -n "$feature" ] && [ -n "$paths" ] || { echo "$id has no feature or changed-path regex in $CONTRIBUTIONS"; return 2; }
  [ "$(tr '[:upper:]' '[:lower:]' <<<"$repo")" = "$(tr '[:upper:]' '[:lower:]' <<<"$want")" ] \
    || { echo "$id: $url is in $repo, not the expected upstream $want"; return 1; }
  n="$(awk -F'\t' -v u="$url" 'NR > 1 && $6 == u' "$MANIFEST" | grep -c .)"
  [ "$n" -le 1 ] || { echo "$id: $url is used by $n rows; one PR cannot satisfy two contributions"; return 1; }
  command -v gh >/dev/null 2>&1 || { echo "gh is not installed"; return 2; }
  out="$(gh pr view "$url" --json state,title,body,files,createdAt 2>&1)" || { echo "gh could not read $url: $(last_line "$out")"; return 2; }
  state="$(jq -r '.state // empty' <<<"$out" 2>/dev/null)"
  case "$state" in MERGED | CLOSED | OPEN) ;; *) echo "gh gave no PR state for $url"; return 2 ;; esac
  match_from -qiE -- "$feature" :: jq -r '(.title // "") + " " + (.body // "")' <<<"$out" \
    || { echo "$id: $url does not mention the feature ($feature)"; return 1; }
  jq -e '.files | type == "array"' <<<"$out" >/dev/null 2>&1 || { echo "gh gave no changed files for $url"; return 2; }
  match_from -qE -- "$paths" :: jq -r '.files[].path // empty' <<<"$out" \
    || { echo "$id: $url changes no file that implements the feature (no path matches $paths)"; return 1; }
  [ "$state" = OPEN ] || { echo "$state"; return 0; }
  due="$(jq -r --argjson now "$STORY_NOW" --argjson d "$UPSTREAM_DEADLINE_DAYS" \
    '(.createdAt | fromdateiso8601) + $d * 86400 | "\(if $now >= . then "OVERDUE" else "OPEN" end) \(strftime("%Y-%m-%d"))"' \
    <<<"$out" 2>/dev/null)" || due=""
  [ -n "$due" ] || { echo "gh gave no readable creation time for open PR $url"; return 2; }
  echo "$due"
}

# Run one check command. Prints a one-line reason on failure.
run_check() { # label command
  [ -n "$2" ] && [ "$2" != "-" ] || { echo "$1: has no check command"; return 1; }
  local out rc
  out="$(eval "$2" 2>&1)"; rc=$?
  [ "$rc" -eq 0 ] && return 0
  [ "$rc" -eq 2 ] && { echo "$1: $(last_line "${out#INCOMPLETE: }")"; return 2; }
  echo "$1: $(last_line "${out#RED: }")"; return 1
}

# Decide one replace-list row. 0 done, 1 not done, 2 cannot tell.
# A row that needs an upstream change is done only when that PR is MERGED and
# the check passes, or when the PR is CLOSED, or OPEN past the six-week
# deadline, and the row's fallback passes.
row_eval() {
  manifest_ok 2>/dev/null || { echo "replace list missing or malformed"; return 2; }
  local id="$1" line verdict repo path check upstream kind fallback state due rc r
  line="$(manifest_row "$id")"
  [ -n "$line" ] || { echo "$id: not in the replace list"; return 1; }
  IFS=$'\t' read -r _ verdict repo path check upstream kind fallback <<<"$line"
  if [ -n "$upstream" ] && [ "$upstream" != "-" ]; then
    state="$(contribution_state "$id" "$upstream")"; rc=$?
    case "$rc" in 0) ;; 1) echo "$state"; return 1 ;; *) echo "$id: $state"; return 2 ;; esac
    read -r state due <<<"$state"
    case "$state" in
      PENDING) echo "$id: upstream PR not filed yet"; return 1 ;;
      OPEN) echo "$id: upstream PR still open ($upstream); fallback deadline $due"; return 1 ;;
      OVERDUE) run_check "$id (upstream open past the six-week deadline; fallback)" "$fallback" || return
               echo "$id: done by fallback (upstream open past the six-week deadline)"; return 0 ;;
      # A working fallback is reported apart from a finished migration.
      CLOSED) run_check "$id (upstream declined; fallback)" "$fallback" || return
              echo "$id: done by fallback (upstream declined)"; return 0 ;;
    esac
  fi
  if [ -n "$repo" ] && [ "$repo" != "-" ]; then
    r="$APPS/$repo"
    [ -d "$r" ] && git -C "$r" rev-parse --git-dir >/dev/null 2>&1 \
      || { echo "$id: repo not found: $r"; return 2; }
  fi
  if [ -n "$path" ] && [ "$path" != "-" ] && [ "$repo" != "-" ]; then
    tracked "$r" "$path"; rc=$?
    case "$rc" in
      0) echo "$id: $repo/$path is still tracked$(stale_checkout_note "$r" "$path")"; return 1 ;;
      1) ;;
      *) echo "$id: cannot read the file list of $repo"; return 2 ;;
    esac
  fi
  run_check "$id" "$check"
}

# A path that upstream removed stays tracked in a checkout nobody pulled.
# Reads the last fetched upstream branch; it never fetches.
stale_checkout_note() { # repo path
  local ahead files
  ahead="$(git -C "$1" rev-list --count 'HEAD..@{upstream}' 2>/dev/null)" || return 0
  [ "$ahead" -gt 0 ] || return 0
  files="$(git -C "$1" ls-tree -r --name-only '@{upstream}' -- "$2" 2>/dev/null)" || return 0
  [ -z "$files" ] || return 0
  echo " in the local checkout; its upstream branch is $ahead ahead and has no such path: pull the checkout"
}

tracked() { # repo path -> 0 tracked, 1 not tracked, 2 the file list cannot be read
  local out
  out="$(git -C "$1" ls-files -- "$2" 2>/dev/null)" || return 2
  [ -n "$out" ] && return 0 || return 1
}

gone() { # repo path -> 0 when the path is no longer tracked
  tracked "$1" "$2"
  case "$?" in 1) return 0 ;; 0) red "$(basename "$1")/$2 is still tracked" ;; *) incomplete "cannot read the file list of $(basename "$1")" ;; esac
}

# A row_eval reason of a row kept on our own path by a working fallback.
done_by_fallback() { [[ "$1" == *"done by fallback"* ]]; }

# Evaluate several rows; RED or INCOMPLETE summary with one detail line per row.
rows_story() { # label ids...
  local label="$1" id why rc reds="" incs=""
  shift
  local byfb=""
  for id in "$@"; do
    why="$(row_eval "$id")"; rc=$?
    case "$rc" in
      0) ! done_by_fallback "$why" || byfb="$byfb $id" ;;
      2) incs="$incs $id"; echo "  $why" >&2 ;;
      *) reds="$reds $id"; echo "  $why" >&2 ;;
    esac
  done
  [ -z "$byfb" ] || echo "$label: kept our own path because upstream declined or missed the six-week deadline:$byfb (a working fallback, not a finished migration)"
  # One red row means the story is not done, whatever the unreadable rows say.
  [ -z "$reds" ] || { red "$label: rows not done:$reds${incs:+ (cannot check:$incs)}"; return; }
  [ -z "$incs" ] || { incomplete "$label: cannot check$incs"; return; }
}

# ---------------------------------------------------------------------- pilots
# A pilot (M10: X25, decision D7; M13: X23, decision D8) ends in a dated keep or
# drop. data/pilots.tsv names, per replace-list row, its milestone, its decision,
# the old tool's paths (space-separated, in the row's repo) and the outcome ids the
# pilot must report. data/pilot-results.tsv holds one row per outcome run.

is_day() { # YYYY-MM-DD that is a real calendar day
  [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] \
    && [ "$(date -j -f %F "$1" +%F 2>/dev/null || date -d "$1" +%F 2>/dev/null)" = "$1" ]
}

pilot_meta() { # row -> "milestone<TAB>decision<TAB>old<TAB>outcomes"; 1 not a pilot, 2 unreadable
  [ -r "$PILOTS" ] && [ "$(head -1 "$PILOTS")" = "$PILOTS_HEADER" ] \
    || { echo "pilot table missing or malformed: $PILOTS"; return 2; }
  local line
  line="$(awk -F'\t' -v id="$1" 'NR > 1 && $1 == id { print; exit }' "$PILOTS")"
  [ -n "$line" ] || { echo "$1 is not in the pilot table"; return 1; }
  # Every cell is filled; an empty cell would shift the others when read.
  awk -F'\t' 'NF != 5 { bad = 1 } { for (i = 1; i <= NF; i++) if ($i == "" || $i == "-") bad = 1 } END { exit bad }' <<<"$line" \
    || { echo "$1: pilot table row needs 5 filled cells"; return 2; }
  cut -f2- <<<"$line"
}

# pilot_decision D-id. Prints "keep DAY" or "drop DAY" (a dated owner answer),
# "expired DAY" (the drop recorded when the due day passed with no answer),
# "overdue DAY" (pending past its due day, drop not recorded yet) or "open".
# Returns 2 when the register or the row cannot be read as one of those.
pilot_decision() {
  local d="$1" line answer source due verb who day
  [ -r "$DECISIONS" ] && [ "$(head -1 "$DECISIONS")" = "$DECISIONS_HEADER" ] \
    || { echo "decision register missing or malformed: $DECISIONS"; return 2; }
  line="$(awk -F'\t' -v id="$d" 'NR > 1 && $1 == id { print; exit }' "$DECISIONS")"
  [ -n "$line" ] || { echo "$d is not in the decision register"; return 2; }
  [ "$(awk -F'\t' '{ print NF }' <<<"$line")" -eq 5 ] || { echo "$d: decision row needs 5 fields"; return 2; }
  IFS=$'\t' read -r _ answer source due _ <<<"$line"
  case "$source" in
    pending*)
      if is_day "$due" && [[ "$due" < "$TODAY" ]]; then echo "overdue $due"; else echo open; fi
      return 0 ;;
    "on trigger"*) echo open; return 0 ;;
  esac
  verb="${answer%%[ (]*}"
  read -r who day _ <<<"${source//,/ }"
  case "$who $verb" in
    "owner keep" | "owner drop") ;;
    "expired drop") verb=expired ;;
    *) echo "$d: '$answer' ($source) is not a dated keep or drop"; return 2 ;;
  esac
  is_day "$day" || { echo "$d: the $verb answer has no valid day ($source)"; return 2; }
  echo "$verb $day"
}

# pilot_evidence row "outcome ...". Reads the newest result per outcome (latest
# date; on the same date the later line). Prints "pass LASTDAY" when all pass or
# "fail LASTDAY: outcomes". Returns 1 when an outcome has no result, or its result
# has no evidence (an https link, or a readable file under / or ~), and 2 when the
# results cannot be read.
pilot_evidence() {
  local row="$1" o line res day ev path last="" fails="" missing=""
  [ -r "$PILOT_RESULTS" ] && [ "$(head -1 "$PILOT_RESULTS")" = "$PILOT_RESULTS_HEADER" ] \
    || { echo "pilot results missing or malformed: $PILOT_RESULTS"; return 2; }
  for o in $2; do
    line="$(awk -F'\t' -v r="$row" -v o="$o" 'NR > 1 && $1 == r && $2 == o && (best == "" || $4 >= bd) { best = $0; bd = $4 } END { print best }' "$PILOT_RESULTS")"
    [ -n "$line" ] || { missing="$missing $o"; continue; }
    IFS=$'\t' read -r _ _ res day ev <<<"$line"
    is_day "$day" || { echo "$row $o: result date '$day' is not a day"; return 2; }
    case "$ev" in
      https://*) ;;
      /* | \~/*) path="${ev/#\~/$HOME_DIR}"; [ -f "$path" ] && [ -s "$path" ] || { missing="$missing $o(evidence not found)"; continue; } ;;
      *) missing="$missing $o(no evidence)"; continue ;;
    esac
    case "$res" in pass) ;; fail) fails="$fails $o" ;; *) echo "$row $o: result '$res' is not pass or fail"; return 2 ;; esac
    [[ "$day" < "$last" ]] || last="$day"
  done
  [ -z "$missing" ] || { echo "$row: no pilot evidence for$missing"; return 1; }
  if [ -z "$fails" ]; then echo "pass $last"; else echo "fail $last:$fails"; fi
}

# The replace-list check of a pilot row. The replacement is released only on a
# dated owner keep given on or after evidence for every expected outcome, all pass.
check_pilot_release() {
  local row="$1" meta rc milestone dec old outs d ev
  meta="$(pilot_meta "$row")"; rc=$?
  case "$rc" in 0) ;; 1) red "$meta"; return ;; *) incomplete "$meta"; return ;; esac
  IFS=$'\t' read -r milestone dec old outs <<<"$meta"
  d="$(pilot_decision "$dec")" || { incomplete "$d"; return; }
  ev="$(pilot_evidence "$row" "$outs")"; rc=$?
  case "$rc" in 0) ;; 1) red "$ev; the replacement is not released"; return ;; *) incomplete "$ev"; return ;; esac
  case "$ev" in pass\ *) ;; *) red "$row: pilot outcomes failed:${ev#*:}; the replacement is not released"; return ;; esac
  case "$d" in keep\ *) ;; *) red "$row: $dec is '$d', not a dated keep; the replacement is not released"; return ;; esac
  [[ "${d#keep }" < "${ev#pass }" ]] \
    && { red "$row: the $dec keep (${d#keep }) predates the pilot evidence (${ev#pass })"; return; }
  return 0
}

# Does the pilot close? 0 closed, 1 open (red), 2 unreadable (incomplete).
#   keep: the row itself is done (row_eval: released and its path gone) and
#         every old path in the pilot table is untracked.
#   drop: an owner drop needs a result for every expected outcome; a drop
#         recorded at expiry needs only its record. Every old path stays tracked.
pilot_exit() {
  local row="$1" meta rc milestone dec old outs d why repo r p lost="" left=""
  meta="$(pilot_meta "$row")"; rc=$?
  case "$rc" in 0) ;; 1) red "$meta"; return ;; *) incomplete "$meta"; return ;; esac
  IFS=$'\t' read -r milestone dec old outs <<<"$meta"
  d="$(pilot_decision "$dec")" || { incomplete "$d"; return; }
  case "$d" in
    open) red "$row ($milestone): $dec has no keep or drop answer yet"; return ;;
    overdue\ *) red "$row ($milestone): $dec passed its due day ${d#overdue } with no answer; record the drop: bash revamp/pilots.sh expire"; return ;;
    keep\ *)
      why="$(row_eval "$row")"; rc=$?
      case "$rc" in
        0) ;;
        1) red "$row ($milestone): kept on ${d#keep } but not done: $why"; return ;;
        *) incomplete "$why"; return ;;
      esac ;;
    drop\ *)
      why="$(pilot_evidence "$row" "$outs")"; rc=$?
      case "$rc" in 0) ;; 1) red "$why; an owner drop needs a result for every expected outcome"; return ;; *) incomplete "$why"; return ;; esac ;;
  esac
  IFS=$'\t' read -r _ _ repo _ <<<"$(manifest_row "$row")"
  [ -n "$repo" ] && [ "$repo" != - ] || { incomplete "$row has no repo in the replace list"; return; }
  r="$APPS/$repo"
  need_repo "$r" || return
  for p in $old; do
    tracked "$r" "$p"
    case "$?" in 0) left="$left $p" ;; 1) lost="$lost $p" ;; *) incomplete "cannot read the file list of $repo"; return ;; esac
  done
  case "$d" in
    keep\ *)
      [ -z "$left" ] || { red "$row ($milestone): kept on ${d#keep } but the old tool is still tracked:$left"; return; }
      echo "$row ($milestone) closed: kept on ${d#keep }"; return 0 ;;
  esac
  [ -z "$lost" ] || { red "$row ($milestone): dropped (${d%% *} ${d#* }) but the old tool is gone:$lost"; return; }
  echo "$row ($milestone) closed: ${d%% *} on ${d#* }; the old tool stays"
}

# ------------------------------------------------------------ behavior checks
# Each one is called from a replacements.tsv check or fallback cell. Each one
# exercises the replacement (or the kept path) on a fixture in a scratch
# folder; none changes the repos or this Mac.

# -- launchd probes. 0 loaded, 1 not loaded (launchctl 113), 2 cannot tell.
launchd_loaded() {
  local rc=0
  launchctl print "gui/$(id -u)/$1" >/dev/null 2>&1 || rc=$?
  case "$rc" in 0) return 0 ;; 113) return 1 ;; *) return 2 ;; esac
}

# Arguments of a loaded job, as launchd runs them (not as the plist says).
# One JSON array on one line, or nothing. A JSON array keeps the argument
# boundaries: one argument "two words" differs from the two arguments "two", "words".
launchd_live_args() {
  launchctl print "gui/$(id -u)/$1" 2>/dev/null | awk '
    /^[[:space:]]*arguments = \{/ { on = 1; next }
    on && /^[[:space:]]*\}/ { exit }
    on { sub(/^[[:space:]]+/, ""); print }' \
    | jq -R -s -c 'split("\n") | map(select(length > 0)) | if length == 0 then empty else . end' 2>/dev/null
}

plist_args() { # plist -> ProgramArguments as one JSON array, or nothing
  local out
  # A failed plutil may print its error to stdout (macOS 15), so never pipe it to jq.
  out="$(plutil -extract ProgramArguments json -o - "$1" 2>/dev/null)" || return 0
  jq -c . 2>/dev/null <<<"$out"
}

# A label-map arguments cell -> one JSON array. A cell that starts with "[" is a JSON
# array already (the only way to write an argument that holds a space); any other
# cell is split on spaces. "~" is the home folder.
map_args() {
  if [[ "$1" == \[* ]]; then jq -c --arg h "$HOME_DIR" 'map(gsub("~"; $h))' <<<"$1" 2>/dev/null
  else jq -R -c --arg h "$HOME_DIR" 'split(" ") | map(select(length > 0) | gsub("~"; $h))' <<<"$1" 2>/dev/null; fi
}

# The plist can make launchd start the job every hour: StartInterval of at most
# 3600 seconds, or StartCalendarInterval entries that fire each hour (git's own
# scheduler lists hours 1 to 23 with one minute; an entry with no Hour fires every hour).
plist_fires_hourly() {
  local n
  n="$(plutil -extract StartInterval raw -o - "$1" 2>/dev/null)"
  if [[ "$n" =~ ^[0-9]+$ ]]; then [ "$n" -ge 1 ] && [ "$n" -le 3600 ]; return; fi
  plutil -extract StartCalendarInterval json -o - "$1" 2>/dev/null | jq -e '
    (if type == "array" then . else [.] end) as $e
    | ($e | length) > 0
      and all($e[]; type == "object" and has("Minute") and ((has("Day") or has("Weekday") or has("Month")) | not))
      and (any($e[]; has("Hour") | not) or ([$e[].Hour] | unique | length) >= 23)' >/dev/null 2>&1
}

# -- X01: native git maintenance.
# Every registered repo. git config exits 1 when there is none; any other status
# is a failed read, so the caller stops before it changes a registration.
maintenance_repos() { # [git config read flags]
  local out rc=0
  out="$(git config --global "$@" --get-all maintenance.repo 2>/dev/null)" || rc=$?
  [ "$rc" -le 1 ] || { incomplete "cannot read the git maintenance registrations (git config exit $rc)"; return; }
  printf '%s' "$out"
}

git_maintenance_registrations_ok() {
  local regs r want got line missing=""
  regs="$(maintenance_repos --includes)" || return
  [ -n "$regs" ] || { red "no repo is registered for git maintenance"; return; }
  for r in "${TOOL_REPOS[@]}"; do
    want="$(cd "$r" 2>/dev/null && pwd -P)" || { incomplete "repo not found: $r"; return; }
    got=0
    while IFS= read -r line; do
      [ "$(cd "$line" 2>/dev/null && pwd -P)" = "$want" ] && got=1
    done <<<"$regs"
    [ "$got" -eq 1 ] || missing="$missing $(basename "$r")"
  done
  [ -z "$missing" ] || { red "not registered for git maintenance:$missing"; return; }
}

check_git_maintenance() {
  schedule_profile_ok || return
  git_maintenance_registrations_ok || return
  if [ "$MAC_PROFILE" = personal ]; then
    check_personal_git_maintenance
    return
  fi
  local la="$HOME_DIR/Library/LaunchAgents" plist argv t rc
  plist="$la/$GIT_SCHED_LABEL.plist"
  [ -r "$plist" ] || { red "git maintenance has no scheduler (no $plist)"; return; }
  argv="$(plutil -extract ProgramArguments json -o - "$plist" 2>/dev/null)" \
    || { red "the scheduler plist has no ProgramArguments"; return; }
  jq -e 'index("for-each-repo") and index("--config=maintenance.repo") and index("maintenance")
      and index("run") and index("--schedule=hourly")' >/dev/null 2>&1 <<<"$argv" \
    || { red "the scheduler does not run: git for-each-repo --config=maintenance.repo maintenance run --schedule=hourly"; return; }
  [ -x "$(jq -r '.[0]' <<<"$argv")" ] || { red "the scheduler's program is not executable: $(jq -r '.[0]' <<<"$argv")"; return; }
  plist_fires_hourly "$plist" || { red "the scheduler plist has no hourly trigger (StartCalendarInterval or StartInterval), so launchd never starts it"; return; }
  launchd_loaded "$GIT_SCHED_LABEL"; rc=$?
  case "$rc" in 0) ;; 1) red "the git maintenance scheduler is not loaded"; return ;; *) incomplete "launchctl cannot read $GIT_SCHED_LABEL"; return ;; esac
  # The job launchd holds is the one that runs. A plist edited after the load proves nothing.
  [ "$(launchd_live_args "$GIT_SCHED_LABEL")" = "$(jq -c . <<<"$argv")" ] \
    || { red "launchd runs other arguments than the scheduler plist says (stale load): $(launchd_live_args "$GIT_SCHED_LABEL")"; return; }
  [ ! -e "$la/com.dotfiles.git-maintain.plist" ] || { red "the old git-maintain LaunchAgent is still installed"; return; }
  launchd_loaded com.dotfiles.git-maintain; rc=$?
  case "$rc" in 1) ;; 0) red "the old git-maintain job is still loaded"; return ;; *) incomplete "launchctl cannot read com.dotfiles.git-maintain"; return ;; esac
  # Run the scheduler's own command once on a fixture repo and see maintenance happen.
  t="$(scratch)" || return
  git init -q --bare "$t/origin.git" && git init -q -b main "$t/seed" \
    && git -C "$t/seed" -c user.name=f -c user.email=f@example.com commit -q --allow-empty -m "test: seed the maintenance fixture" \
    && git -C "$t/seed" push -q "$t/origin.git" main && git clone -q "$t/origin.git" "$t/repo" \
    && git -C "$t/seed" -c user.name=f -c user.email=f@example.com commit -q --allow-empty -m "test: add a commit to prefetch" \
    && git -C "$t/seed" push -q "$t/origin.git" main \
    || { incomplete "cannot build the maintenance fixture"; return; }
  : >"$t/gitconfig"
  # What `git maintenance register` writes: the repo in the global list, the incremental strategy in the repo.
  git config --file "$t/gitconfig" --add maintenance.repo "$t/repo" && git -C "$t/repo" config maintenance.strategy incremental \
    || { incomplete "cannot register the fixture repo"; return; }
  local cmdv=() a
  while IFS= read -r a; do cmdv+=("$a"); done < <(jq -r '.[]' <<<"$argv")
  (export HOME="$t" GIT_CONFIG_GLOBAL="$t/gitconfig" GIT_CONFIG_NOSYSTEM=1; cd "$t" && "${cmdv[@]}" >/dev/null 2>&1) \
    || { red "the scheduler's command failed on a fixture repo"; return; }
  [ -n "$(git -C "$t/repo" for-each-ref refs/prefetch 2>/dev/null)" ] \
    || { red "the scheduler's command ran but did no maintenance (no prefetch refs)"; return; }
}

# Before M8: record registrations and the scheduler. M8 then registers each repo
# with git_maintenance_add, which notes the registration as its own ("added" row).
# The undo removes only those rows, so a repo that someone registered later stays.
git_maintenance_record() {
  local r regs
  regs="$(maintenance_repos)" || return
  while IFS= read -r r; do [ -n "$r" ] && printf 'repo\t%s\n' "$r"; done <<<"$regs"
  if [ -e "$HOME_DIR/Library/LaunchAgents/$GIT_SCHED_LABEL.plist" ]; then printf 'scheduler\tpresent\n'; else printf 'scheduler\tabsent\n'; fi
}

git_maintenance_add() { # record repo: register one repo for M8 and note it in the record
  [ -w "$1" ] || { incomplete "no writable git maintenance record at $1"; return; }
  # Already registered (before M8, or by someone else): not ours, so the undo keeps it.
  local regs
  regs="$(maintenance_repos)" || return
  ! grep -qxF "$2" <<<"$regs" || return 0
  git config --global --add maintenance.repo "$2" || { red "cannot register $2 for git maintenance"; return; }
  printf 'added\t%s\n' "$2" >>"$1"
}

git_maintenance_undo() { # record
  schedule_profile_ok || return
  if [ "$MAC_PROFILE" = personal ]; then
    git_timers_off
    return
  fi
  [ -r "$1" ] || { incomplete "no git maintenance record at $1"; return; }
  grep -q $'^scheduler\t' "$1" || { incomplete "the git maintenance record has no scheduler line"; return; }
  local kind r regs
  while IFS=$'\t' read -r kind r; do
    [ "$kind" = added ] && [ -n "$r" ] || continue
    regs="$(maintenance_repos)" || return
    grep -qxF "$r" <<<"$regs" || continue
    git config --global --fixed-value --unset-all maintenance.repo "$r" \
      || { red "cannot remove the git maintenance registration M8 added: $r"; return; }
  done <"$1"
  if grep -qx $'scheduler\tabsent' "$1"; then
    launchctl bootout "gui/$(id -u)/$GIT_SCHED_LABEL" >/dev/null 2>&1
    rm -f "$HOME_DIR/Library/LaunchAgents/$GIT_SCHED_LABEL.plist"
  fi
}

# -- X02 to X06: tasks.md.
# A real skill: front matter with a name and a description, then at least three
# lines of steps, none of them a TODO or placeholder marker.
skill_is_real() { # SKILL.md
  awk '
    NR == 1 { if ($0 != "---") exit 1; next }
    !body && $0 == "---" { body = 1; next }
    !body && /^name:[[:space:]]*[^[:space:]]/ { name = 1 }
    !body && /^description:[[:space:]]*[^[:space:]]/ { desc = 1 }
    body && tolower($0) ~ /^[[:space:]#*-]*(todo|tbd|fixme|placeholder)/ { ph = 1 }
    body && NF { lines++ }
    END { exit !(name && desc && !ph && lines >= 3) }' "$1" 2>/dev/null
}

# Every agent the owner uses ran the task skills: its newest agent-matrix row
# passes, and its evidence file has "revamp-tool-check: <agent> tasks <revision> pass".
check_task_hosts() {
  local n
  [ -r "$AGENT_MATRIX" ] || { red "no agent matrix ($AGENT_MATRIX), so no host has run the task skills"; return; }
  n="$(AGENT_TOOL_LIST=tasks agent_envs_passing)"
  [ "$n" = "${#AGENT_ENVS[@]}" ] \
    || { red "the task skills have a pass line (revamp-tool-check: <agent> tasks <revision> pass) in ${n:-0} of ${#AGENT_ENVS[@]} required hosts"; return; }
}

check_skill_folders() { # X02 to X04
  compgen -G "$TASKSMD/skills/*/SKILL.md" >/dev/null || { red "tasks.md has no plain skill folders (skills/*/SKILL.md)"; return; }
  local f
  for f in "$TASKSMD"/skills/*/SKILL.md; do
    skill_is_real "$f" || { red "tasks.md skill $(basename "$(dirname "$f")") is a placeholder (it needs a name, a description and at least 3 lines of steps)"; return; }
  done
}

version_ge() { # have want -> 0 when have >= want (x.y.z)
  [ "$(printf '%s\n%s\n' "$2" "$1" | sort -t. -k1,1n -k2,2n -k3,3n | head -1)" = "$2" ]
}

check_skills_call_gh() { # X04
  # A command, not a mention: "gh issue <verb>" at the start of a line (a "$ " prompt is fine).
  grep -rqsE '^[[:space:]]*(\$[[:space:]]+)?gh issue (create|list|view|edit|close|comment|develop)([[:space:]]|$)' "$TASKSMD/skills" \
    || { red "tasks.md skills run no gh issue command (a mention in prose or in a comment does not count)"; return; }
  local pin have
  pin="$(grep -vE '^[[:space:]]*(#|$)' "$GH_PIN" 2>/dev/null | head -1)"
  [[ "$pin" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { incomplete "no gh version pin (x.y.z) recorded in $GH_PIN"; return; }
  command -v gh >/dev/null 2>&1 || { red "gh is not installed, so the task skills cannot run"; return; }
  have="$(gh --version 2>/dev/null | sed -n '1s/^gh version \([0-9][0-9.]*\).*/\1/p')"
  [ -n "$have" ] || { red "gh does not report its version"; return; }
  version_ge "$have" "$pin" || { red "gh $have is older than the pinned $pin the task skills were checked on"; return; }
}

ISSUE_FIELDS=(Hypothesis Measurement Success Pivot Anchor)
issue_body_fixture() { # omit|blank field -> an Issue Form body; no args = complete
  local f
  for f in "${ISSUE_FIELDS[@]}"; do
    if [ "$f" = "${2:-}" ] && [ "$1" = omit ]; then continue; fi
    if [ "$f" = "${2:-}" ] && [ "$1" = blank ]; then printf '### %s\n\n_No response_\n\n' "$f"; continue; fi
    printf '### %s\n\nvalue for %s\n\n' "$f" "$f"
  done
}

# X06 and S06: the filing path rejects every incomplete body and accepts the complete one.
check_issue_body_lint() {
  compgen -G "$TASKSMD/.github/ISSUE_TEMPLATE/*.yml" >/dev/null || { red "tasks.md has no Issue Forms"; return; }
  command -v tasks-md >/dev/null 2>&1 || { red "no native tasks-md"; return; }
  local t f mode
  t="$(scratch)" || return
  issue_body_fixture complete >"$t/good.md"
  tasks-md check-issue "$t/good.md" >/dev/null 2>&1 || { red "tasks-md check-issue rejected a complete issue body"; return; }
  for f in "${ISSUE_FIELDS[@]}"; do
    for mode in omit blank; do
      issue_body_fixture "$mode" "$f" >"$t/bad.md"
      ! tasks-md check-issue "$t/bad.md" >/dev/null 2>&1 || { red "tasks-md check-issue accepted a body with $f $([ "$mode" = omit ] && echo left out || echo left blank)"; return; }
    done
  done
}

# -- X07: agentbrew writes a rule and a command itself; hand edits stay.
check_own_writer() {
  local t m
  gone "$AGENTBREW" src/sync/rules-delegate.ts || return
  gone "$AGENTBREW" src/sync/rulesync-render.ts || return
  gone "$AGENTBREW" src/sync/commands-delegate.ts || return
  t="$(scratch)" || return; m="$RANDOM$RANDOM"
  mkdir -p "$t/.config/agentbrew/commands" "$t/.claude"
  printf 'rule-%s\n' "$m" >"$t/.config/agentbrew/shared-rules.md"
  printf 'command-%s\n' "$m" >"$t/.config/agentbrew/commands/revamp-fixture.md"
  printf 'catalogVersion: fixture\nsources: []\nmcpServers: []\nagents:\n  - name: claude-code\n    detected: true\n    skillsDir: ~/.claude/skills\n' \
    >"$t/.config/agentbrew/state.yaml"
  printf 'hand edit\n' >"$t/.claude/CLAUDE.md"
  # shellcheck disable=SC2086  # the entry point carries arguments
  # A config override would send the sync into a live profile, so clear them all.
  (cd "$t" && env -u AGENTBREW_DIR -u CLAUDE_CONFIG_DIR -u CODEX_HOME -u XDG_CONFIG_HOME -u XDG_STATE_HOME \
    HOME="$t" AGENTBREW_EVENTS=0 $OWN_SYNC >/dev/null 2>&1) \
    || { red "agentbrew sync failed on a one-rule, one-command fixture"; return; }
  grep -qs "rule-$m" "$t/.claude/CLAUDE.md" || { red "agentbrew wrote no rule"; return; }
  grep -qxF 'hand edit' "$t/.claude/CLAUDE.md" || { red "agentbrew dropped a hand edit"; return; }
  grep -qsxF "command-$m" "$t/.claude/commands/revamp-fixture.md" || { red "agentbrew wrote no command"; return; }
}

# -- X08: LaunchAgent handover. data/launchd-label-map.tsv:
# old_label <TAB> new_label <TAB> watch paths (| separated) <TAB> program arguments (one line, ~ = home).
label_map_rows() {
  [ -r "$LABEL_MAP" ] || { incomplete "no LaunchAgent label map at $LABEL_MAP"; return; }
  local rows
  rows="$(awk -F'\t' 'NR > 1 && NF >= 4' "$LABEL_MAP")"
  [ -n "$rows" ] || { incomplete "the LaunchAgent label map has no rows"; return; }
  printf '%s\n' "$rows"
}

snapshot_disabled() { # label -> disabled|enabled|default from the before-M7 snapshot
  awk -F'\t' -v l="$1" '$1 == l { print $4; exit }' "$LAUNCHD_SNAPSHOT"
}

need_snapshot() {
  [ -r "$LAUNCHD_SNAPSHOT" ] || { incomplete "no LaunchAgent snapshot from before M7 at $LAUNCHD_SNAPSHOT"; return; }
  grep -q . "$LAUNCHD_SNAPSHOT" || { incomplete "the LaunchAgent snapshot from before M7 is empty"; return; }
}

# Only the named dotfiles launcher may precede the exact mapped arguments.
job_args_match() { # label actual expected
  [ "$2" = "$3" ] && return 0
  local name="${1#com.}" rel
  rel="launchagents/bin/${name//./-}"
  [ "$2" = "$(jq -c --arg start "$DOTFILES/$rel" '[$start] + .' <<<"$3")" ] || return 1
  [ -f "$DOTFILES/$rel" ] && [ ! -L "$DOTFILES/$rel" ] && tracked "$DOTFILES" "$rel" &&
    printf '%s\n' '#!/bin/sh' 'exec "$@"' | cmp -s - "$DOTFILES/$rel"
}

# The job definition on disk: the plist exists, with these watched paths and exactly
# these arguments. A disabled job is checked this way too, without being started.
job_defined() { # label paths args
  local label="$1" paths="$2" plist="$HOME_DIR/Library/LaunchAgents/$1.plist" got want
  want="$(map_args "$3")"
  [ -n "$want" ] || { incomplete "$label: the label map arguments cannot be read: $3"; return; }
  [ -r "$plist" ] || { red "$label: no plist"; return; }
  got="$(plutil -extract WatchPaths json -o - "$plist" 2>/dev/null | jq -r 'sort | join("|")' 2>/dev/null)"
  [ "$got" = "$(tr '|' '\n' <<<"$paths" | sort | paste -sd '|' -)" ] \
    || { red "$label: watched paths are '${got:-none}', expected '$paths'"; return; }
  got="$(plist_args "$plist")"
  job_args_match "$label" "$got" "$want" || { red "$label: the plist runs ${got:-nothing}, expected $want"; return; }
}

job_matches() { # label paths args -> the plist, its watched paths and the live arguments match
  local live want
  job_defined "$@" || return
  want="$(map_args "$3")"; live="$(launchd_live_args "$1")"
  job_args_match "$1" "$live" "$want" || { red "$1: launchd runs ${live:-nothing}, expected $want"; return; }
}

check_launchd_handover() {
  need_snapshot || return
  local rows old new paths args rc snapdis nowdis revoked=""
  rows="$(label_map_rows)" || return
  schedule_profile_ok || return
  if [ "$MAC_PROFILE" = personal ]; then
    revoked="$(revoked_launchd_labels)" || return
    launchd_revocations_off "$revoked" || return
  fi
  while IFS=$'\t' read -r old new paths args; do
    if grep -qxF "$old" <<<"$revoked"; then continue; fi
    if [ "$new" = pending ] && [ "$MAC_PROFILE" = personal ]; then
      check_kept_launchd_job "$old" "$paths" "$args" || return
      continue
    fi
    case "$new" in
      "" | TBD | pending) incomplete "the label map has no new label for $old yet"; return ;;
    esac
    snapdis="$(snapshot_disabled "$old")"
    [ -n "$snapdis" ] || { incomplete "the before-M7 snapshot has no row for $old"; return; }
    launchd_loaded "$old"; rc=$?
    case "$rc" in 0) red "$old and $new are both loaded: two owners for one job"; return ;; 1) ;; *) incomplete "launchctl cannot read $old"; return ;; esac
    [ ! -e "$HOME_DIR/Library/LaunchAgents/$old.plist" ] || { red "the old plist for $old is still installed"; return; }
    if [ "$snapdis" = disabled ]; then
      nowdis="$(launchd_state "$new")" || { incomplete "launchctl cannot be read"; return; }
      [ "$(cut -f4 <<<"$nowdis")" = disabled ] || { red "$old was disabled before M7, but $new is $(cut -f4 <<<"$nowdis")"; return; }
      [ "$(cut -f3 <<<"$nowdis")" = unloaded ] \
        || { red "$old was disabled before M7, but $new is loaded"; return; }
      # A disabled label with no plist is a lost job: enabling it later starts nothing.
      job_defined "$new" "$paths" "$args" || return
      continue
    fi
    launchd_loaded "$new"; rc=$?
    case "$rc" in 0) ;; 1) red "$new is not loaded"; return ;; *) incomplete "launchctl cannot read $new"; return ;; esac
    job_matches "$new" "$paths" "$args" || return
  done <<<"$rows"
}

check_watchpaths() { # X08 after the upstream change lands
  command -v mise >/dev/null 2>&1 && mise --version >/dev/null 2>&1 || { red "mise is missing or does not run"; return; }
  check_launchd_handover
}

check_kept_launchd_job() { # label, paths, args
  [ "$(snapshot_disabled "$1")" != disabled ] || return 0
  local rc
  launchd_loaded "$1"; rc=$?
  case "$rc" in 0) ;; 1) red "$1 is not loaded"; return ;; *) incomplete "launchctl cannot read $1"; return ;; esac
  job_matches "$@"
}

check_watchpaths_kept() { # X08 fallback: our old jobs keep their paths, arguments and state
  need_snapshot || return
  local rows old paths args revoked=""
  rows="$(label_map_rows)" || return
  schedule_profile_ok || return
  if [ "$MAC_PROFILE" = personal ]; then
    revoked="$(revoked_launchd_labels)" || return
    launchd_revocations_off "$revoked" || return
  fi
  while IFS=$'\t' read -r old _ paths args; do
    if grep -qxF "$old" <<<"$revoked"; then continue; fi
    check_kept_launchd_job "$old" "$paths" "$args" || return
  done <<<"$rows"
  launchd_disabled_kept "$revoked"
}

# -- X10: owner question Q2.
check_enrollment_choice() {
  local f rc
  case "$(decision Q2)" in
    a)
      for f in bin/dotfiles-add bin/dotfiles-unmanage; do
        tracked "$DOTFILES" "$f"; rc=$?
        case "$rc" in 0) red "Q2 is copies, but $f is still tracked"; return ;; 1) ;; *) incomplete "cannot read the dotfiles file list"; return ;; esac
      done
      check_chezmoi_add_forget ;;
    b)
      [ -x "$DOTFILES/bin/dotfiles-add" ] && [ -x "$DOTFILES/bin/dotfiles-unmanage" ] \
        || { red "Q2 is links, but dotfiles-add or dotfiles-unmanage is gone"; return; }
      bash -n "$DOTFILES/bin/dotfiles-add" && bash -n "$DOTFILES/bin/dotfiles-unmanage" \
        || { red "Q2 is links, but a kept script does not parse"; return; } ;;
    *) red "owner question Q2 (copies or links) has no answer in decisions.tsv" ;;
  esac
}

chezmoi_tmp() { # dir -> sets CZ array for an isolated chezmoi
  mkdir -p "$1/src" "$1/dst/home" "$1/cfg"; : >"$1/cfg/chezmoi.toml"
  CZ=(chezmoi --config "$1/cfg/chezmoi.toml" --persistent-state "$1/cfg/state.boltdb" --source "$1/src" --destination "$1/dst/home" --no-tty)
}

check_chezmoi_add_forget() {
  command -v chezmoi >/dev/null 2>&1 || { red "chezmoi is not installed"; return; }
  local t
  t="$(scratch)" || return; chezmoi_tmp "$t"
  # A private file gets a private_ prefix in chezmoi. Set the mode only for this scratch file.
  (umask 022; echo keep >"$t/dst/home/.revamp-fixture") || { incomplete "cannot create the copy fixture"; return; }
  HOME="$t/dst/home" "${CZ[@]}" add "$t/dst/home/.revamp-fixture" >/dev/null 2>&1 || { red "chezmoi add failed"; return; }
  [ -f "$t/src/dot_revamp-fixture" ] || { red "chezmoi add made no source copy"; return; }
  [ ! -L "$t/dst/home/.revamp-fixture" ] || { red "chezmoi add left a link, not a copy"; return; }
  HOME="$t/dst/home" "${CZ[@]}" forget --force "$t/dst/home/.revamp-fixture" >/dev/null 2>&1 || { red "chezmoi forget failed"; return; }
  [ ! -e "$t/src/dot_revamp-fixture" ] || { red "chezmoi forget kept the source copy"; return; }
  [ -f "$t/dst/home/.revamp-fixture" ] || { red "chezmoi forget removed the live file"; return; }
}

# -- X17: chezmoi verify catches drift, and our doctor really calls it.
check_chezmoi_verify_drift() {
  command -v chezmoi >/dev/null 2>&1 || { red "chezmoi is not installed"; return; }
  local t
  t="$(scratch)" || return; chezmoi_tmp "$t"
  echo a >"$t/src/dot_revamp-drift"
  HOME="$t/dst/home" "${CZ[@]}" apply >/dev/null 2>&1 || { red "chezmoi apply failed in a scratch tree"; return; }
  HOME="$t/dst/home" "${CZ[@]}" verify >/dev/null 2>&1 || { red "chezmoi verify failed on a clean tree"; return; }
  echo b >"$t/dst/home/.revamp-drift"
  ! HOME="$t/dst/home" "${CZ[@]}" verify >/dev/null 2>&1 || { red "chezmoi verify missed a changed file"; return; }
}

# The doctor's managed-file check runs `chezmoi verify` and reports its failure.
# A recording chezmoi first on PATH fails `verify`; the doctor is report-only here.
# A host BASH_ENV (or ENV) can put the real chezmoi back in front, so drop both.
check_doctor_uses_verify() {
  local t out rc
  t="$(scratch)" || return; mkdir -p "$t/bin"
  printf '#!/bin/bash\necho "$*" >>"%s/calls"\n[ "$1" = verify ] && exit 1\nexit 0\n' "$t" >"$t/bin/chezmoi"; chmod +x "$t/bin/chezmoi"
  # shellcheck disable=SC2086  # the entry point carries its arguments
  out="$(env -u BASH_ENV -u ENV PATH="$t/bin:$PATH" $DOCTOR_CMD 2>&1)"; rc=$?
  grep -qs '^verify' "$t/calls" || { red "the doctor never ran chezmoi verify"; return; }
  [ "$rc" -ne 0 ] || grep -qiE '"(status|result)"[[:space:]]*:[[:space:]]*"(fail|error)' <<<"$out" \
    || { red "the doctor ran chezmoi verify but did not report its failure"; return; }
}

# -- Mac rollback: re-applying the tagged dotfiles restores files and runs no scripts.
# A drifted managed file must come back. A run_onchange script must not run with
# the rollback arguments, and must run without them (the control), or the fixture
# proves nothing.
chezmoi_rollback_tree() { # dir -> a managed file that drifted and a sentinel script; sets CZ
  chezmoi_tmp "$1"
  echo restored >"$1/src/dot_revamp-rollback"; echo drifted >"$1/dst/home/.revamp-rollback"
  printf '#!/bin/sh\ntouch "%s/sentinel"\n' "$1" >"$1/src/run_onchange_revamp-sentinel.sh"
}

check_chezmoi_rollback_no_scripts() {
  command -v chezmoi >/dev/null 2>&1 || { red "chezmoi is not installed"; return; }
  local t c
  t="$(scratch)" || return; chezmoi_rollback_tree "$t"
  # shellcheck disable=SC2086  # the arguments split on spaces
  HOME="$t/dst/home" "${CZ[@]}" apply $CHEZMOI_ROLLBACK_ARGS >/dev/null 2>&1 \
    || { red "chezmoi apply $CHEZMOI_ROLLBACK_ARGS failed in a scratch tree"; return; }
  [ "$(cat "$t/dst/home/.revamp-rollback" 2>/dev/null)" = restored ] \
    || { red "the rollback apply did not restore the managed file"; return; }
  [ ! -e "$t/sentinel" ] || { red "the rollback apply ran a run_onchange script"; return; }
  c="$(scratch)" || return; chezmoi_rollback_tree "$c"
  HOME="$c/dst/home" "${CZ[@]}" apply >/dev/null 2>&1 || { incomplete "the control chezmoi apply failed"; return; }
  [ -e "$c/sentinel" ] || { incomplete "the control apply ran no script, so the fixture proves nothing"; return; }
}

# -- X12: copier renders a one-file template, and our fallback renderer is gone.
check_copier_render() {
  command -v copier >/dev/null 2>&1 || { red "copier is not installed"; return; }
  local s="$AGENTBREW/skill-plugins/workflow/new-project/scripts/scaffold.sh" t
  [ -r "$s" ] || { red "the new-project scaffold script is missing ($s)"; return; }
  ! grep -qE '^(render_path|render|scaffold_with_copy)[[:space:]]*\(\)' "$s" || { red "the fallback renderer is still in scaffold.sh"; return; }
  t="$(scratch)" || return; mkdir -p "$t/tpl" "$t/rec" "$t/home"
  # The product entry point must hand the work to copier. A recording copier first
  # on PATH notes each call and writes one file into the target folder. A host
  # BASH_ENV (or ENV) can put the real copier back in front, so drop both.
  printf '#!/bin/bash\necho "$*" >>"%s/copier-calls"\nfor a in "$@"; do d="$a"; done\nmkdir -p "$d" && echo fixture >"$d/README.md"\n' "$t" >"$t/rec/copier"
  chmod +x "$t/rec/copier"
  (cd "$t" && env -u BASH_ENV -u ENV HOME="$t/home" PATH="$t/rec:$PATH" bash "$s" "$t/new" --profile tool --name fixture >/dev/null 2>&1)
  grep -qs '^copy ' "$t/copier-calls" || { red "the scaffold script never calls copier copy"; return; }
  printf 'name:\n  type: str\n  default: fixture\n' >"$t/tpl/copier.yml"
  printf 'hello {{ name }}\n' >"$t/tpl/README.md.jinja"
  copier copy --defaults --quiet "$t/tpl" "$t/out" >/dev/null 2>&1 || { red "copier copy failed on a one-file template"; return; }
  grep -qx 'hello fixture' "$t/out/README.md" 2>/dev/null || { red "copier did not render the template"; return; }
}

# -- X09: restic round trip.
check_restic_roundtrip() {
  command -v restic >/dev/null 2>&1 || { red "restic is not installed"; return; }
  local t
  t="$(scratch)" || return; mkdir -p "$t/src" "$t/out"
  printf 'revamp backup fixture %s\n' "$RANDOM" >"$t/src/sample"; printf 'fixture-only\n' >"$t/pw"
  export RESTIC_PASSWORD_FILE="$t/pw" RESTIC_REPOSITORY="$t/repo"
  restic init -q >/dev/null 2>&1 || { red "restic init failed in a scratch repo"; return; }
  restic backup -q "$t/src" >/dev/null 2>&1 || { red "restic backup failed"; return; }
  restic restore latest --target "$t/out" -q >/dev/null 2>&1 || { red "restic restore failed"; return; }
  cmp -s "$t/src/sample" "$t/out$t/src/sample" || { red "restic restore did not give back the same bytes"; return; }
}

# Only the native program can create a snapshot in this scratch repository.
check_careerbrew_uses_restic() (
  local t restic_bin snapshot sample_path
  local native="$CAREERBREW/target/release/careerbrew-native"
  [ -x "$native" ] || { incomplete "native careerbrew binary is missing; build it before running X09"; return; }
  restic_bin="$(type -P restic)" || { incomplete "restic is not installed"; return; }
  need_cmd jq || return

  t="$(scratch)" || return
  trap 'rm -rf "$t"' EXIT
  mkdir -p "$t/bin" "$t/home" "$t/vault" "$t/repo" &&
    ln -s "$restic_bin" "$t/bin/restic" &&
    printf 'revamp backup fixture\n' >"$t/vault/sample.txt" &&
    printf 'fixture-only\n' >"$t/pw" ||
    { incomplete "cannot prepare the scratch vault"; return; }

  local -a restic=(env -i HOME="$t/home" TMPDIR="$t" "$restic_bin" --no-cache --repo "$t/repo" --password-file "$t/pw")
  "${restic[@]}" init >/dev/null 2>&1 ||
    { incomplete "restic init failed in a scratch repo"; return; }
  cd "$t" || return 2
  env -i HOME="$t/home" TMPDIR="$t" PATH="$t/bin:$PATH" \
    DO_NOT_TRACK=1 CAREERBREW_EVENTS=off \
    CAREERBREW_HOME="$t/vault" CAREERBREW_KEY_FILE="$t/pw" \
    RESTIC_REPOSITORY="$t/repo" RESTIC_PASSWORD_FILE="$t/pw" \
    "$native" backup create >/dev/null 2>&1 || true

  set -o pipefail
  snapshot="$("${restic[@]}" snapshots --json 2>/dev/null |
    jq -er 'select(type == "array" and length == 1) | .[0].id | select(test("^[0-9a-f]{64}$"))' 2>/dev/null)" ||
    { red "the careerbrew command did not create exactly one restic snapshot"; return; }
  sample_path="$("${restic[@]}" ls --json "$snapshot" 2>/dev/null |
    jq -ers 'map(select(.type == "file" and .name == "sample.txt")) | select(length == 1) | .[0].path' 2>/dev/null)" &&
    "${restic[@]}" dump "$snapshot" "$sample_path" >"$t/sample-restored" 2>/dev/null &&
    cmp -s "$t/vault/sample.txt" "$t/sample-restored" ||
    { red "the restic snapshot does not contain the scratch sample file"; return; }
)

# -- X11: commit-msg hook.
check_commit_msg_hook() (
  local h="$DOTFILES/git-hooks/commit-msg" t var git_vars
  [ -x "$h" ] || { red "no commit-msg hook"; return; }
  grep -q commitlint "$h" || { red "commit-msg hook does not call commitlint"; return; }
  t="$(scratch)" || return
  trap 'rm -rf "$t"' EXIT
  # Keep Git writes inside this probe, even when called from a Git hook.
  git_vars="$(git rev-parse --local-env-vars)" || { incomplete "cannot isolate Git"; return; }
  while read -r var; do unset "$var"; done <<<"$git_vars"
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
  export X11_HOOK="$h" X11_RESULT="$t/result"
  cd "$t" && git init -q --template= repo && mkdir hooks &&
    git -C repo config core.hooksPath "$t/hooks" &&
    git -C repo config user.name fixture &&
    git -C repo config user.email fixture@example.com ||
    { incomplete "cannot prepare commit fixture"; return; }

  # Distinguish a hook rejection from Git failing before it reached the hook.
  cat >hooks/commit-msg <<'SH'
#!/bin/bash
"$X11_HOOK" "$1"
rc=$?
echo "$rc" >"$X11_RESULT"
exit "$rc"
SH
  chmod +x hooks/commit-msg || { incomplete "cannot install commit fixture"; return; }
  cd repo || return 2
  echo seed >tracked && git add tracked || { incomplete "cannot stage fixture"; return; }
  x11_commit() {
    local expected="$1" form="$2" actual=0
    shift 2
    : >"$X11_RESULT"
    git "$@" >/dev/null 2>&1 || actual=$?
    [ -s "$X11_RESULT" ] || { incomplete "no commit-msg result for $form"; return; }
    [ "$actual" -eq "$expected" ] && [ "$(cat "$X11_RESULT")" = "$expected" ] ||
      { red "unexpected commit-msg verdict for $form"; return; }
  }
  x11_commit 0 "repeated -m" commit -m "feat: add revamp fixture" -m "Second paragraph." || return
  echo changed >tracked
  x11_commit 0 "heredoc" commit -a -m "$(cat <<'EOF'
feat: add revamp fixture

Heredoc body.
EOF
)" || return
  echo modified >tracked
  x11_commit 1 "-am" commit -am "bad grouped subject" || return
  git add tracked || { incomplete "cannot stage fixture"; return; }
  cd .. || return 2
  x11_commit 1 "-C" -C repo commit -m "bad directory subject"
)

# -- X13: typed macOS defaults, with host scope.
# Lines: domain key type value host(any|current).
defaults_entries() {
  jq -r --arg home "$HOME_DIR" '.[] | [.domain, .key, .type,
      (if .expand_vars then (.value | tostring | gsub("\\$HOME"; $home)) else (.value | tostring) end),
      (if .currenthost then "current" else "any" end)] | @tsv' "$DEFAULTS_JSON"
}

defaults_cmd() { if [ "$1" = current ]; then echo "defaults -currentHost"; else echo defaults; fi; }

defaults_type_name() { case "$1" in bool) echo boolean ;; int) echo integer ;; float) echo float ;; string) echo string ;; *) echo "$1" ;; esac; }

check_defaults_applied() {
  [ -r "$DEFAULTS_JSON" ] || { incomplete "managed defaults list not readable: $DEFAULTS_JSON"; return; }
  command -v defaults >/dev/null 2>&1 || { incomplete "defaults is not available"; return; }
  local d k ty v host dc got gty n=0 bad=0 first=""
  while IFS=$'\t' read -r d k ty v host; do
    n=$((n + 1)); dc="$(defaults_cmd "$host")"
    # shellcheck disable=SC2086  # "defaults -currentHost" is two words
    gty="$($dc read-type "$d" "$k" 2>/dev/null | sed -n 's/^Type is //p')"
    # shellcheck disable=SC2086
    got="$($dc read "$d" "$k" 2>/dev/null)" || got="<absent>"
    case "$ty" in
      bool) case "$v" in true) v=1 ;; false) v=0 ;; esac; [ "$gty" = boolean ] && [ "$got" = "$v" ] ;;
      float) [ "$gty" = float ] && awk -v a="$got" -v b="$v" 'BEGIN { d = a - b; exit !(a ~ /^-?[0-9.eE+-]+$/ && d < 1e-9 && d > -1e-9) }' ;;
      *) [ "$gty" = "$(defaults_type_name "$ty")" ] && [ "$got" = "$v" ] ;;
    esac || { bad=$((bad + 1)); [ -n "$first" ] || first="$d $k ($host host: want $ty $v, got ${gty:-no type} $got)"; }
  done < <(defaults_entries)
  [ "$n" -gt 0 ] || { incomplete "managed defaults list has no entries"; return; }
  [ "$bad" -eq 0 ] || { red "$bad of $n managed defaults differ (first: $first)"; return; }
}

# Before M8: one line per managed key: domain key host type value, or "absent".
# A key counts as absent only when defaults says it does not exist. Any other
# read failure (a permission denial) stops the snapshot: a guess of "absent"
# would make the undo delete a key that was there. An array or dictionary is
# kept as base64 of its plist text, so the undo can write it back with its type.
defaults_record() {
  local d k ty v host dc gty got rc
  while IFS=$'\t' read -r d k ty v host; do
    dc="$(defaults_cmd "$host")"
    # shellcheck disable=SC2086
    rc=0; got="$($dc read "$d" "$k" 2>&1)" || rc=$? # "|| rc" keeps a caller's set -e from ending the snapshot here
    if [ "$rc" -ne 0 ]; then
      grep -q 'does not exist' <<<"$got" \
        || { incomplete "cannot read $d $k for the snapshot: $(last_line "$got")"; return; }
      printf '%s\t%s\t%s\tabsent\t-\n' "$d" "$k" "$host"; continue
    fi
    # shellcheck disable=SC2086
    gty="$($dc read-type "$d" "$k" 2>/dev/null | sed -n 's/^Type is //p')"
    [ -n "$gty" ] || { incomplete "cannot read the type of $d $k for the snapshot"; return; }
    case "$gty" in array | dictionary) got="b64:$(printf '%s' "$got" | base64 | tr -d '\n')" ;; esac
    printf '%s\t%s\t%s\t%s\t%s\n' "$d" "$k" "$host" "$gty" "$got"
  done < <(defaults_entries)
}

# Key-level undo from that record. Keys not in the record are never touched.
# Every key is tried; one failed write, or a key that comes back with another
# type, fails the restore even when later keys restore fine.
defaults_restore() { # record
  [ -r "$1" ] || { incomplete "no defaults record at $1"; return; }
  local d k host ty v dc now bad=0 first="" ok
  while IFS=$'\t' read -r d k host ty v; do
    dc="$(defaults_cmd "$host")"; ok=1
    # shellcheck disable=SC2086
    case "$ty" in
      absent) $dc delete "$d" "$k" >/dev/null 2>&1 || true # already gone is fine; the read below decides
        ! $dc read "$d" "$k" >/dev/null 2>&1 || ok=0 ;;
      boolean) $dc write "$d" "$k" -bool "$([ "$v" = 1 ] && echo true || echo false)" >/dev/null 2>&1 || ok=0 ;;
      integer) $dc write "$d" "$k" -int "$v" >/dev/null 2>&1 || ok=0 ;;
      float) $dc write "$d" "$k" -float "$v" >/dev/null 2>&1 || ok=0 ;;
      string) $dc write "$d" "$k" -string "$v" >/dev/null 2>&1 || ok=0 ;;
      array | dictionary) [[ "$v" == b64:* ]] && $dc write "$d" "$k" "$(printf '%s' "${v#b64:}" | base64 -D 2>/dev/null)" >/dev/null 2>&1 || ok=0 ;;
      *) ok=0 ;; # a type this undo cannot write back (data, date): say so, never write a string
    esac
    if [ "$ok" -eq 1 ] && [ "$ty" != absent ]; then
      # shellcheck disable=SC2086
      now="$($dc read-type "$d" "$k" 2>/dev/null | sed -n 's/^Type is //p')"
      [ "$now" = "$ty" ] || ok=0
    fi
    [ "$ok" -eq 1 ] || { bad=$((bad + 1)); [ -n "$first" ] || first="$d $k ($ty)"; }
  done <"$1"
  [ "$bad" -eq 0 ] || { red "$bad recorded defaults were not restored (first: $first)"; return; }
}

# After a macOS major upgrade, dotfiles applies the managed defaults again, once.
# The entry point compares `sw_vers -productVersion` with its own record. A
# recording defaults logs each call as: host, then the arguments, tab-separated.
# The upgrade run must write every managed key with its type, value and host,
# except a key the owner opted out of in the skip list (domain key per line,
# $DOTFILES_MACOS_DEFAULTS_SKIP). A minor update and a second run on the same
# version must write nothing. A host BASH_ENV (or ENV) can put the real
# defaults and sw_vers back in front, so the entry point runs without both.
check_defaults_upgrade_trigger() {
  [ -x "${DEFAULTS_REAPPLY%% *}" ] || { red "no defaults re-apply entry point ($DEFAULTS_REAPPLY)"; return; }
  [ -r "$DEFAULTS_JSON" ] || { incomplete "managed defaults list not readable: $DEFAULTS_JSON"; return; }
  local t entries d k ty v host flag n=0 miss=0 first="" sd sk
  t="$(scratch)" || return; mkdir -p "$t/bin" "$t/home"
  # The entry point runs in the scratch home, so "$HOME" in a value means that folder.
  entries="$(HOME_DIR="$t/home" defaults_entries 2>/dev/null)"
  [ -n "$entries" ] || { incomplete "managed defaults list has no entries"; return; }
  printf '#!/bin/bash\necho "${FIXTURE_OS:-26.1}"\n' >"$t/bin/sw_vers"
  cat >"$t/bin/defaults" <<EOF
#!/bin/bash
h=any; [ "\$1" = -currentHost ] && { h=current; shift; }
{ printf '%s' "\$h"; printf '\t%s' "\$@"; echo; } >>"$t/calls"
case "\$1" in read | read-type) echo "The domain/default pair of (\$2, \$3) does not exist" >&2; exit 1 ;; esac
exit 0
EOF
  chmod +x "$t/bin/sw_vers" "$t/bin/defaults"
  # The owner opted out of the first managed key.
  IFS=$'\t' read -r sd sk _ <<<"$entries"
  printf '%s %s\n' "$sd" "$sk" >"$t/skip"
  reapply() { # macOS version
    : >"$t/calls"
    # shellcheck disable=SC2086  # the entry point may carry arguments
    (export HOME="$t/home" PATH="$t/bin:$PATH" FIXTURE_OS="$1" DOTFILES_MACOS_DEFAULTS_SKIP="$t/skip"; env -u BASH_ENV -u ENV $DEFAULTS_REAPPLY >/dev/null 2>&1)
  }
  wrote() { awk -F'\t' '$2 == "write"' "$t/calls" | grep -c . || true; }
  reapply 15.6 || { red "the re-apply entry point failed on its first run"; return; }
  reapply 15.7 || { red "the re-apply entry point failed on a minor update"; return; }
  [ "$(wrote)" -eq 0 ] || { red "a minor macOS update re-applied defaults"; return; }
  reapply 26.1 || { red "the re-apply entry point failed on a major upgrade"; return; }
  [ "$(wrote)" -gt 0 ] || { red "a major macOS upgrade did not re-apply the defaults"; return; }
  ! awk -F'\t' -v d="$sd" -v k="$sk" '$2 == "write" && $3 == d && $4 == k { hit = 1 } END { exit !hit }' "$t/calls" \
    || { red "the upgrade re-apply wrote $sd $sk, which the owner opted out of in the skip list"; return; }
  while IFS=$'\t' read -r d k ty v host; do
    [ "$d $k" != "$sd $sk" ] || continue
    n=$((n + 1))
    case "$ty" in bool) flag=-bool ;; int) flag=-int ;; float) flag=-float ;; *) flag=-string ;; esac
    awk -F'\t' -v h="$host" -v d="$d" -v k="$k" -v f="$flag" -v v="$v" -v ty="$ty" '
      $1 == h && $2 == "write" && $3 == d && $4 == k && $5 == f {
        if (ty == "bool") { if ((v == "true" && $6 ~ /^(true|1|YES|yes)$/) || (v == "false" && $6 ~ /^(false|0|NO|no)$/)) hit = 1 }
        else if (ty == "float") { diff = $6 - v; if ($6 ~ /^-?[0-9.eE+-]+$/ && diff < 1e-9 && diff > -1e-9) hit = 1 }
        else if ($6 == v) hit = 1
      }
      END { exit !hit }' "$t/calls" \
      || { miss=$((miss + 1)); [ -n "$first" ] || first="$d $k ($host host, $ty $v)"; }
  done <<<"$entries"
  [ "$miss" -eq 0 ] || { red "a major macOS upgrade re-applied only $((n - miss)) of $n managed defaults with their type, value and host (first missing: $first)"; return; }
  reapply 26.1 || { red "the re-apply entry point failed on a second run"; return; }
  [ "$(wrote)" -eq 0 ] || { red "a second run on the same macOS version wrote defaults again (a no-op run must write nothing)"; return; }
}

# X13 also retires bin/setup-dock, which puts three folder tiles in the Dock
# (Applications, the repos folder, Downloads). They must still be there.
check_dock_tiles() {
  command -v defaults >/dev/null 2>&1 || { incomplete "defaults is not available"; return; }
  local out f urls
  out="$(defaults read com.apple.dock persistent-others 2>&1)" || {
    grep -q 'does not exist' <<<"$out" || { incomplete "cannot read the Dock folder tiles: $(last_line "$out")"; return; }
    red "the Dock has no folder tiles"; return; }
  urls="$(grep -F '_CFURLString' <<<"$out")" || [ $? -eq 1 ] || { incomplete "cannot search the Dock folder tiles"; return; }
  for f in "${DOCK_FOLDERS[@]}"; do
    f="${f/#\~/$HOME_DIR}"; f="${f%/}"
    grep -qF -e "\"file://$f/\"" -e "\"file://$f\"" -e "\"$f/\"" -e "\"$f\"" <<<"$urls" \
      || { red "the Dock has no folder tile for $f"; return; }
  done
}

# -- X14: App Store exclusions, on topgrade's step and on our kept script.
recording_mas() { # dir -> $dir/mas: outdated lists one eligible id and every excluded id; upgrade is recorded
  local id
  { echo '#!/bin/bash'
    echo "log=\"$1/mas-calls\""
    echo 'case "$1" in'
    printf '  outdated) echo "111111111 Eligible (1.0 -> 1.1)"'
    for id in "${MAS_EXCLUDED_IDS[@]}"; do printf '; echo "%s Excluded (1.0 -> 1.1)"' "$id"; done
    echo ' ;;'
    echo '  upgrade) echo "upgrade ${*:2}" >>"$log" ;;'
    echo 'esac'; } >"$1/mas"
  chmod +x "$1/mas"; : >"$1/mas-calls"
}

mas_calls_ok() { # calls file
  local id
  grep -q '^upgrade.*111111111' "$1" || { red "the eligible app was not upgraded"; return; }
  ! grep -qx 'upgrade ' "$1" || { red "a bare mas upgrade upgrades every app, the excluded ones too"; return; }
  for id in "${MAS_EXCLUDED_IDS[@]}"; do
    ! grep -q "^upgrade.*$id" "$1" || { red "excluded App Store id $id was upgraded"; return; }
  done
}

toml_values() { # file -> every value in the file's [mas] tables, one per line
  python3 -I -c 'import sys, tomllib
d = tomllib.load(open(sys.argv[1], "rb"))
def walk(x):
    if isinstance(x, dict):
        for v in x.values(): yield from walk(v)
    elif isinstance(x, list):
        for v in x: yield from walk(v)
    else: yield str(x)
for k, v in d.items():
    if "mas" in k.lower():
        for s in walk(v): print(s)' "$1" 2>/dev/null
}

check_mas_exclusions() { # X14 after the topgrade change lands
  local cfg="$HOME_DIR/.config/topgrade.toml" vals id t out
  [ -r "$cfg" ] || { red "no topgrade config at $cfg"; return; }
  vals="$(toml_values "$cfg")" || { red "topgrade config is not valid TOML"; return; }
  for id in "${MAS_EXCLUDED_IDS[@]}"; do
    grep -qx "$id" <<<"$vals" || { red "topgrade config does not exclude App Store id $id (outside comments)"; return; }
  done
  local active mas
  active="$(grep -v '^[[:space:]]*#' "$cfg")" || [ $? -eq 1 ] || { incomplete "cannot read $cfg"; return; }
  ! grep -q 'dotfiles-mas-upgrade' <<<"$active" || { red "topgrade still calls dotfiles-mas-upgrade"; return; }
  # Dry run of the mas step alone, with only the [mas] settings, in a scratch home.
  t="$(scratch)" || return; mkdir -p "$t/home/.config"
  python3 -I -c 'import sys, tomllib, json
d = tomllib.load(open(sys.argv[1], "rb"))
out = []
for k, v in d.items():
    if "mas" in k.lower() and isinstance(v, dict):
        out.append("[%s]" % k)
        out += ["%s = %s" % (kk, json.dumps(vv)) for kk, vv in v.items()]
print("\n".join(out))' "$cfg" >"$t/home/.config/topgrade.toml" 2>/dev/null || { red "cannot copy the [mas] settings"; return; }
  # A recording mas first on PATH lists one eligible app and every excluded one.
  # A host BASH_ENV (or ENV) can put the real mas back in front, so drop both.
  mkdir -p "$t/bin"; recording_mas "$t/bin"
  out="$(cd "$t" && env -u BASH_ENV -u ENV HOME="$t/home" PATH="$t/bin:$PATH" topgrade --dry-run --only mas --notify-end never --yes 2>&1)" || { red "topgrade dry run of the mas step failed"; return; }
  ! grep -qE 'mas upgrade[[:space:]]*$' <<<"$out" || { red "topgrade's mas step still upgrades every app"; return; }
  mas="$(grep -E 'mas upgrade' <<<"$out")" || [ $? -eq 1 ] || { incomplete "cannot search the topgrade dry run"; return; }
  grep -q 111111111 <<<"$mas" || { red "topgrade's mas step did not dispatch the eligible app"; return; }
  for id in "${MAS_EXCLUDED_IDS[@]}"; do
    ! grep -q "$id" <<<"$mas" || { red "topgrade's mas step upgrades excluded id $id"; return; }
  done
}

check_mas_script_keeps_ids() { # X14 fallback: our script stays and still skips the ids, run against a recording mas
  local s="$DOTFILES/bin/dotfiles-mas-upgrade" t
  [ -x "$s" ] || { red "dotfiles-mas-upgrade is gone"; return; }
  t="$(scratch)" || return; recording_mas "$t"
  (unset DOTFILES_MAS_SKIP_IDS; MAS_BIN="$t/mas" "$s" >/dev/null 2>&1) || { red "dotfiles-mas-upgrade failed against a recording mas"; return; }
  mas_calls_ok "$t/mas-calls"
}

# -- X15, S14: the Ollama app owns every listener on the port.
check_ollama_owner() {
  local out pids pid ppid c1 c2 app=/Applications/Ollama.app/Contents/MacOS/Ollama
  out="$(curl -fsS --max-time 3 http://127.0.0.1:11434/api/version 2>&1)" \
    || { red "Ollama API does not answer on 11434"; return; }
  jq -e '.version | type == "string" and length > 0' <<<"$out" >/dev/null 2>&1 \
    || { red "port 11434 answers, but not as Ollama: $(last_line "$out")"; return; }
  pids="$(lsof -nP -a -iTCP:11434 -sTCP:LISTEN -t 2>/dev/null | sort -u)"
  [ -n "$pids" ] || { incomplete "lsof shows no listener on 11434 (no rights to see it?)"; return; }
  for pid in $pids; do
    ppid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')"
    c1="$(ps -ww -o comm= -p "$pid" 2>/dev/null)"
    c2="$( [ -n "$ppid" ] && ps -ww -o comm= -p "$ppid" 2>/dev/null)"
    [ "$c1" = "$app" ] || [ "$c2" = "$app" ] || { red "listener pid $pid on 11434 is owned by ${c1:-an unknown process}, not the Ollama app"; return; }
  done
}

# -- X16: the identity gate stays ours (gitleaks does not know the private names).
# Its scanner must pass clean text and catch a made-up private name. The name is
# built at run time and the real pattern file is never read (scratch home).
check_identity_gate() {
  local lib="$DOTFILES/lib/oss-readiness.sh" t word rc=0
  [ -r "$lib" ] || { red "the identity gate scanner (lib/oss-readiness.sh) is gone"; return; }
  t="$(scratch)" || return; mkdir -p "$t/home"
  word="revampfixture$RANDOM$RANDOM"
  printf 'plain notes, nothing private\n' >"$t/clean.txt"; printf 'a note about %s\n' "$word" >"$t/named.txt"
  ( export HOME="$t/home"; unset OSS_READINESS_ENV_FILE
    # shellcheck disable=SC1090
    source "$lib" >/dev/null 2>&1
    declare -F oss_readiness_scan_internal_refs >/dev/null || exit 3
    export OSS_READINESS_INTERNAL_PATTERN="$word"
    ! oss_readiness_scan_internal_refs "$t/clean.txt" >/dev/null 2>&1 || exit 4
    oss_readiness_scan_internal_refs "$t/named.txt" >/dev/null 2>&1 || exit 5 ) || rc=$?
  case "$rc" in
    0) ;;
    3) red "the identity gate has no scanner (oss_readiness_scan_internal_refs)" ;;
    4) red "the identity gate flagged clean text" ;;
    *) red "the identity gate missed a made-up private name" ;;
  esac
}

# Who serves 11434: one "listener command<TAB>parent command" line per listener,
# sorted. PIDs change on restart, so the record keeps commands only.
# Take it before M7 with `ollama_owner_record > ~/.local/state/revamp/ollama-owner-before-M7.tsv`.
# Returns 2 when lsof shows no listener (no rights to see it, or nothing serves).
ollama_owner_record() {
  local pids pid ppid c1 c2
  pids="$(lsof -nP -a -iTCP:11434 -sTCP:LISTEN -t 2>/dev/null | sort -u)"
  [ -n "$pids" ] || return 2
  for pid in $pids; do
    ppid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')"
    c1="$(ps -ww -o comm= -p "$pid" 2>/dev/null)"
    c2="$( [ -n "$ppid" ] && ps -ww -o comm= -p "$ppid" 2>/dev/null)"
    printf '%s\t%s\n' "${c1:--}" "${c2:--}"
  done | sort -u
}

# Ollama undo: LaunchAgent state equals its snapshot, the API answers, and the
# process that serves the port is the one recorded before M7. An HTTP answer
# alone passes whichever process serves, so the owner record decides.
ollama_rollback_ok() { # launchd snapshot, owner record
  [ -r "$2" ] && grep -q . "$2" || { incomplete "no Ollama owner record at $2"; return; }
  launchd_rollback_ok "$1" || return
  local out now
  out="$(curl -fsS --max-time 3 http://127.0.0.1:11434/api/version 2>&1)" \
    || { red "Ollama API does not answer on 11434"; return; }
  jq -e '.version | type == "string" and length > 0' <<<"$out" >/dev/null 2>&1 \
    || { red "port 11434 answers, but not as Ollama: $(last_line "$out")"; return; }
  now="$(ollama_owner_record)" || { incomplete "lsof shows no listener on 11434 (no rights to see it?)"; return; }
  diff -u "$2" - <<<"$now" >&2 || { red "the process serving 11434 is not the recorded owner"; return; }
}

# -- X16: gitleaks with our config passes clean text and catches a token.
check_secret_scanner() {
  command -v gitleaks >/dev/null 2>&1 || { red "gitleaks is not installed"; return; }
  [ -r "$GITLEAKS_CONFIG" ] || { red "no gitleaks config at $GITLEAKS_CONFIG"; return; }
  [ -e "$DOTFILES/lib/gh-public-leak.sh" ] || { red "the identity gate (lib/gh-public-leak.sh) is gone"; return; }
  check_identity_gate || return
  local t tok rc
  t="$(scratch)" || return; mkdir -p "$t/clean" "$t/token"
  printf 'plain notes, nothing secret\n' >"$t/clean/notes.txt"
  # A made-up token built at run time, so no token-like string is stored anywhere.
  # Read a bounded slice: CI runners can ignore SIGPIPE, so an endless
  # `tr </dev/urandom | head` never stops there.
  tok="ghp_$(head -c 4096 /dev/urandom | LC_ALL=C tr -dc 'A-Za-z0-9' | head -c 36)"
  printf 'token = "%s"\n' "$tok" >"$t/token/config.txt"
  gitleaks dir "$t/clean" --config "$GITLEAKS_CONFIG" --no-banner --exit-code 42 >/dev/null 2>&1; rc=$?
  [ "$rc" -eq 0 ] || { red "gitleaks flagged clean text (exit $rc)"; return; }
  gitleaks dir "$t/token" --config "$GITLEAKS_CONFIG" --no-banner --exit-code 42 >/dev/null 2>&1; rc=$?
  [ "$rc" -eq 42 ] || { red "gitleaks missed a made-up GitHub token (exit $rc)"; return; }
}

# -- X18: one Brewfile per profile, each holding its expected packages.
# data/brew-profiles.tsv: profile <TAB> package.
check_brewfiles() {
  command -v brew >/dev/null 2>&1 || { incomplete "brew is not installed"; return; }
  [ -r "$BREW_PROFILES" ] || { incomplete "no profile inventory at $BREW_PROFILES"; return; }
  local profiles p f list pkg
  profiles="$(awk -F'\t' 'NR > 1 && $1 != "" { print $1 }' "$BREW_PROFILES" | sort -u)"
  [ -n "$profiles" ] || { incomplete "the profile inventory is not filled yet ($BREW_PROFILES)"; return; }
  for p in $profiles; do
    f="$DOTFILES/Brewfile.$p"
    [ -r "$f" ] || { red "no Brewfile for profile $p"; return; }
    list="$(brew bundle list --all --file="$f" 2>/dev/null)" || { red "brew bundle cannot read Brewfile.$p"; return; }
    [ -n "$list" ] || { red "Brewfile.$p lists no packages"; return; }
    while IFS= read -r pkg; do
      grep -qx -- "$pkg" <<<"$list" || { red "Brewfile.$p does not install $pkg"; return; }
    done < <(awk -F'\t' -v p="$p" 'NR > 1 && $1 == p { print $2 }' "$BREW_PROFILES")
  done
}

# -- X19: topgrade dispatches a real upgrade step (dry run, scratch home).
check_topgrade_dispatch() {
  command -v topgrade >/dev/null 2>&1 || { red "topgrade is not installed"; return; }
  test -e "$DOTFILES/dot_config/topgrade.toml.tmpl" || { red "dotfiles has no topgrade config template"; return; }
  local t out
  t="$(scratch)" || return; mkdir -p "$t/home"
  out="$(cd "$t" && HOME="$t/home" topgrade --dry-run --only brew_formula --notify-end never --yes 2>&1)" \
    || { red "topgrade dry run failed"; return; }
  grep -qE 'brew.* upgrade' <<<"$out" || { red "topgrade dry run dispatched no brew upgrade"; return; }
}

# -- X26: the upstream macOS installer imports and runs its help, and the daemon is healthy.
check_memory_installer() {
  local src="$MEMORY_SERVICE_SRC" version target out
  if [ -z "$src" ]; then
    version="$(sed -nE 's/^export const MEMORY_PINNED_SPEC = "mcp-memory-service\[sqlite\]==([0-9]+\.[0-9]+\.[0-9]+)".*/\1/p' "$AGENTBREW/src/memory/constants.ts")" &&
      [ -n "$version" ] || { incomplete "cannot read MEMORY_PINNED_SPEC"; return; }
    src="${XDG_CACHE_HOME:-$HOME/.cache}/agentbrew/revamp-src/mcp-memory-service-$version"
    if [ ! -d "$src" ]; then
      printf -v target '%q' "$src"
      incomplete "Get the pinned source: git clone --depth 1 --branch v$version https://github.com/doobidoo/mcp-memory-service.git $target"
      return
    fi
  fi
  local f="$src/scripts/installation/install_macos_service.py"
  [ -r "$f" ] || { incomplete "no installer at $f"; return; }
  out="$(cd "$src" && PYTHONPATH=. python3 "$f" --help 2>&1)" \
    || { red "the macOS installer fails: $(last_line "$out")"; return; }
  ! grep -q 'No module named' <<<"$out" || { red "the macOS installer has a broken import"; return; }
  agentbrew memory doctor >/dev/null 2>&1 || { red "agentbrew memory doctor fails"; return; }
}

# ------------------------------------------------ LaunchAgent state and rollback

# label<TAB>plist present|absent<TAB>loaded|unloaded<TAB>disabled|enabled|default<TAB>plist args<TAB>live args
# Returns 2 when launchd cannot be read (never records a guess).
launchd_state() {
  local uid la dis label plist loaded state args live rc
  uid="$(id -u)"; la="$HOME_DIR/Library/LaunchAgents"
  dis="$(launchctl print-disabled "gui/$uid" 2>/dev/null)" || return 2
  for label in "$@"; do
    plist=absent; args=-; live=-
    if [ -e "$la/$label.plist" ]; then plist=present; args="$(plist_args "$la/$label.plist")"; fi
    rc=0; launchd_loaded "$label" || rc=$?
    case "$rc" in
      0) loaded=loaded; live="$(launchd_live_args "$label")" ;;
      1) loaded=unloaded ;;
      *) return 2 ;;
    esac
    state="$(awk -v l="\"$label\"" '$1 == l { print $3 }' <<<"$dis")"
    case "$state" in disabled | true) state=disabled ;; enabled | false) state=enabled ;; *) state=default ;; esac
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$label" "$plist" "$loaded" "$state" "${args:--}" "${live:--}"
  done
}

valid_launchd_snapshot() {
  [ -f "$1" ] && [ -r "$1" ] && awk -F'\t' '
    NF != 6 || $1 !~ /^[A-Za-z0-9_.-]+$/ || seen[$1]++ ||
      $2 !~ /^(present|absent)$/ || $3 !~ /^(loaded|unloaded)$/ ||
      $4 !~ /^(enabled|disabled|default)$/ || $5 == "" || $6 == "" { bad=1 }
    END { exit (NR == 0 || bad) }
  ' "$1"
}

# Rollback compares current state to the historical snapshot plus current policy.
launchd_rollback_ok() { # snapshot
  local plan
  plan="$(launchd_restore_plan "$1")" || return
  launchd_restore_matches "$plan"
}

# Today's rows for the plan's labels; a revoked job that is off reads as revoked.
launchd_current_rows() { # expected plan rows
  local now labels
  labels="$(cut -f1 <<<"$1")"
  # shellcheck disable=SC2086  # one validated label per word
  now="$(launchd_state $labels)" || { incomplete "launchctl cannot be read"; return; }
  awk -F '\t' 'NR == FNR { if ($4 == "revoked") off[$1] = 1; next }
    off[$1] && $2 == "absent" && $3 == "unloaded" && $4 != "enabled" { $4 = "revoked" }
    { print }' OFS=$'\t' <(printf '%s\n' "$1") - <<<"$now"
}

launchd_restore_matches() { # expected plan rows
  local now
  now="$(launchd_current_rows "$1")" || { printf '%s\n' "$now"; return 2; }
  diff -u <(printf '%s\n' "$1") - <<<"$now" >&2 \
    || { red "LaunchAgent state differs from the snapshot and applicable policy"; return; }
}

# The rehearsal only, never a real rollback: a label may differ from the plan, or
# be new, when it is declared with a state that still holds. A revoked label is
# never declared, so it must be off. The content of an edited or added job is not
# compared; its plist hash is printed. Sets DECLARED_ACCEPTED.
launchd_rehearsal_matches() { # plan rows, declared "label<TAB>state<TAB>source" rows, labels present now
  local now planned differ new label state source exists in_plan changed rc plist sum undeclared="" wrong=""
  DECLARED_ACCEPTED=0
  now="$(launchd_current_rows "$1")" || { printf '%s\n' "$now"; return 2; }
  planned="$(cut -f1 <<<"$1" | LC_ALL=C sort -u)"
  differ="$(comm -3 <(LC_ALL=C sort <<<"$1") <(LC_ALL=C sort <<<"$now") \
    | awk -F '\t' '{ print ($1 == "" ? $2 : $1) }')"
  new="$(comm -13 <(printf '%s\n' "$planned") <(LC_ALL=C sort -u <<<"$3"))"
  while IFS= read -r label; do
    [ -n "$label" ] || continue
    changed=no; in_plan=no; exists=no; state=""; source=""
    if grep -qxF "$label" <<<"$differ"$'\n'"$new"; then changed=yes; fi
    IFS=$'\t' read -r state source <<<"$(awk -F '\t' -v l="$label" '$1 == l { print $2 "\t" $3 }' <<<"$2")"
    if [ -z "$state" ]; then
      [ "$changed" = no ] || undeclared="$undeclared $label"
      continue
    fi
    if grep -qxF "$label" <<<"$planned"; then in_plan=yes; fi
    plist="$HOME_DIR/Library/LaunchAgents/$label.plist"
    rc=0; launchd_loaded "$label" || rc=$?
    [ "$rc" -le 1 ] || { incomplete "launchctl cannot read $label"; return; }
    if [ -e "$plist" ] || [ "$rc" -eq 0 ]; then exists=yes; fi
    case "$state:$in_plan:$exists" in
      removed:*:yes) wrong="$wrong; declared removed, but it exists: $label" ;;
      edited:*:no) wrong="$wrong; declared edited, but it is missing: $label" ;;
      edited:no:yes) wrong="$wrong; new job, declare it as added: $label" ;;
      added:yes:*) wrong="$wrong; declared added, but it is in the snapshot: $label" ;;
      *)
        if [ "$changed" = no ]; then echo "declared, but no difference: $label"; continue; fi
        sum="no plist"
        [ ! -e "$plist" ] || sum="plist sha256 $(shasum -a 256 <"$plist" | cut -c1-12)"
        echo "declared change: $label $state ($source), $sum"
        DECLARED_ACCEPTED=$((DECLARED_ACCEPTED + 1)) ;;
    esac
  done < <(printf '%s\n' "$differ" "$new" "$(cut -f1 <<<"$2")" | LC_ALL=C sort -u)
  [ -z "$undeclared" ] || wrong="; undeclared LaunchAgent differences:$undeclared$wrong"
  [ -z "$wrong" ] || { red "${wrong#; }"; return; }
}

# Declared changes the newest rehearsal accepted. An older row without the value counts as 0.
launchd_accepted_count() {
  awk -F '\t' 'NR > 1 && NF { n = $5 } END { print n + 0 }' "$LAUNCHD_POLICY_RECEIPT"
}

# Forward check: no job that was disabled before M7 is enabled now.
launchd_disabled_kept() {
  need_snapshot || return
  local label now
  while IFS=$'\t' read -r label _ _ state _; do
    [ "$state" = disabled ] || continue
    if grep -qxF "$label" <<<"${1:-}"; then continue; fi
    now="$(launchd_state "$label")" || { incomplete "launchctl cannot be read"; return; }
    now="$(cut -f4 <<<"$now")"
    [ "$now" = disabled ] || { red "$label was disabled before M7 and is $now now"; return; }
  done <"$LAUNCHD_SNAPSHOT"
}

launchd_field() { # `launchctl print` output, field -> its top-level value (one tab deep)
  awk -v k="$2" 'index($0, "\t" k " = ") == 1 && substr($0, 2, 1) != "\t" { print substr($0, length(k) + 5); exit }' <<<"$1"
}

# Gate before the dotfiles copy of memory maintenance is deleted: the job that
# survives must be loaded with a schedule, finish a kickstarted run with exit 0,
# and leave a new backup that `agentbrew memory verify-backup` passes.
# Unlike every other check, this one runs the job once (it writes one backup),
# so call it only at that deletion step.
memory_maintain_survivor_ok() { # [label]
  local label="${1:-$MAINTAIN_LABEL}" target out rc runs0 runs state code before path ok end
  need_cmd launchctl || return
  target="gui/$(id -u)/$label"
  out="$(launchctl print "$target" 2>&1)"; rc=$?
  case "$rc" in 0) ;; 113) red "$label is not loaded"; return ;; *) incomplete "launchctl print $label failed with $rc"; return ;; esac
  grep -qE 'stream = com\.apple\.launchd\.calendarinterval|^[[:space:]]+run interval = [1-9]' <<<"$out" \
    || { red "$label has no schedule trigger"; return; }
  runs0="$(launchd_field "$out" runs)"; runs0="${runs0:-0}"
  # shellcheck disable=SC2086  # the command carries its arguments
  before="$($MEMORY_VERIFY_CMD 2>/dev/null | jq -r '.path // empty' 2>/dev/null)"
  out="$(launchctl kickstart "$target" 2>&1)"; rc=$?
  [ "$rc" -eq 0 ] || { red "launchctl kickstart $label exited $rc: $(last_line "$out")"; return; }
  end=$(($(date +%s) + MAINTAIN_WAIT))
  while :; do
    out="$(launchctl print "$target" 2>&1)" || { incomplete "launchctl print $label failed after the kickstart"; return; }
    runs="$(launchd_field "$out" runs)"; state="$(launchd_field "$out" state)"
    [[ "${runs:-0}" =~ ^[0-9]+$ ]] && [ "${runs:-0}" -gt "$runs0" ] && [ "$state" = "not running" ] && break
    [ "$(date +%s)" -lt "$end" ] || { red "$label did not finish a run within ${MAINTAIN_WAIT}s"; return; }
    sleep "$MAINTAIN_POLL"
  done
  code="$(launchd_field "$out" "last exit code")"
  [ "$code" = 0 ] || { red "$label run exited ${code:-with no code}"; return; }
  # shellcheck disable=SC2086
  out="$($MEMORY_VERIFY_CMD 2>&1)"; rc=$?
  path="$(jq -r '.path // empty' <<<"$out" 2>/dev/null)"; ok="$(jq -r '.ok // empty' <<<"$out" 2>/dev/null)"
  [ -n "$path" ] || { red "verify-backup named no backup: $(last_line "$out")"; return; }
  [ "$path" != "$before" ] || { red "the run wrote no new backup (newest is still $path)"; return; }
  [ "$rc" -eq 0 ] && [ "$ok" = true ] || { red "verify-backup fails on the new backup $path"; return; }
}

# ------------------------------------------------------------------- stories

story_S01() {
  local r out bad=""
  for r in "${TOOL_REPOS[@]}"; do
    need_repo "$r" || return
    out="$(git -C "$r" ls-remote --tags origin refs/tags/pre-revamp-2026-12 2>&1)" \
      || { incomplete "cannot read origin of $(basename "$r"): $(last_line "$out")"; return; }
    [ -n "$out" ] || bad="$bad $(basename "$r")"
  done
  [ -z "$bad" ] || { red "no pre-revamp-2026-12 tag on origin of:$bad"; return; }
}

# Highest number of eval-only commits one skill got in one ISO week, last 4 weeks.
eval_only_worst_week() {
  local log
  log="$(git -C "$1" log "$GIT_REF" --no-merges --since="4 weeks ago" --format='@%ad' --date=format:'%G-%V' --name-only 2>&1)" \
    || { incomplete "git log failed in $(basename "$1"): $(last_line "$log")"; return; }
  printf '%s\n' "$log" | awk '
    function flush() { if (wk != "" && n > 0 && ok) c[skill " " wk]++ }
    /^@/ { flush(); wk = substr($0, 2); n = 0; skill = ""; ok = 1; next }
    NF   { n++; if ($0 !~ /\/evals\//) ok = 0; s = $0; sub(/\/evals\/.*/, "", s); if (skill == "") skill = s; else if (s != skill) ok = 0 }
    END  { flush(); m = 0; for (k in c) if (c[k] > m) m = c[k]; print m }'
}

story_S02() {
  need_repo "$AGENTBREW" || return
  local worst
  worst="$(eval_only_worst_week "$AGENTBREW")" || return
  [[ "$worst" =~ ^[0-9]+$ ]] || { incomplete "could not count eval-only commits"; return; }
  [ "$worst" -le 1 ] || { red "a skill got $worst eval-only commits in one week (last 4 weeks)"; return; }
  # The story is about a good goal that ends with no edit, so one must be on record.
  # GOAL_LOG lines: {"goal", "finished": "YYYY-MM-DD", "outcome": "success", "skill_edits": N}.
  [ -r "$GOAL_LOG" ] || { red "no goal retro record at $GOAL_LOG"; return; }
  local n
  n="$(clean_goals_28d)" || { incomplete "goal retro record is not JSON lines, or the 4-week window cannot be computed: $GOAL_LOG"; return; }
  [ "$n" -gt 0 ] || { red "no successful goal in the last 4 weeks ended with zero skill edits"; return; }
}

# Successful goals in the 28 days before TODAY that ended with zero skill edits.
# Story S02 and the goals_zero_skill_edits_28d gauge both use it, so they cannot disagree.
clean_goals_28d() {
  local since
  [ -r "$GOAL_LOG" ] || return 1
  since="$(date -j -v-28d -f %F "$TODAY" +%F 2>/dev/null || date -d "$TODAY - 28 days" +%F 2>/dev/null)" || return 1
  # .finished must be a real calendar date: a string compare alone lets "2026-10-99" in.
  jq -rs --arg since "$since" --arg today "$TODAY" '
    def real_date: type == "string" and test("^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
      and (. as $d | try ((strptime("%Y-%m-%d") | mktime | strftime("%Y-%m-%d")) == $d) catch false);
    [.[] | select(.outcome == "success" and (.finished | real_date)
    and .finished >= $since and .finished <= $today and (.skill_edits | type) == "number" and .skill_edits == 0)] | length' "$GOAL_LOG" 2>/dev/null
}

# Read the local perf log for the upkeep report and the rolling effort gauge.
PERF_DIR="${REVAMP_PERF_DIR:-${XDG_STATE_HOME:-$HOME_DIR/.local/state}/agentbrew/perf}"
perf_rows() {
  local files=("$PERF_DIR"/*.jsonl)
  [ ! -e "${files[0]}" ] || cat "${files[@]}"
}
PERF_ROWS_JQ='def utc_seconds: sub("\\.[0-9]+Z$"; "Z") | fromdate;
  def perf_rows: inputs | objects | select(.ts | type == "string")
    | (try (.ts | utc_seconds) catch empty) as $time | . + {time: $time, day: (.ts[:10])};
  def tool_time: select(.ev == null and (.ms | type == "number") and .ms >= 0 and .ms < 1800000
    and .agent == null and .bg != true and .shellMode != "background");
  def hours: (map(.ms) | add // 0) / 3600000;'

upkeep_json() {
  command -v upkeep-report >/dev/null 2>&1 || { red "no upkeep-report command"; return; }
  local out
  out="$(upkeep-report --json 2>&1)" || { red "upkeep-report --json failed: $(last_line "$out")"; return; }
  jq -e 'type == "object" and (.weeks | type == "array")' >/dev/null 2>&1 <<<"$out" \
    || { red "upkeep-report --json gave no weeks list"; return; }
  printf '%s\n' "$out"
}

# The report: {"first_rule_change": "YYYY-MM-DD", "weeks": [{"week": "2026-W31",
# "start": "2026-07-27", "gross", "bot", "revamp", "self_made", "complete": true}]}.
# Weeks are ISO weeks that start on Monday. One problem per line:
# a missing or wrong date or label, a duplicate, overlapping or missing week,
# a missing or negative count, a wrong self_made, or a week not marked complete.
WEEK_PROBLEMS_JQ='def day: strptime("%Y-%m-%d") | mktime;
  def isdate: type == "string" and test("^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
    and (. as $d | try ((day | strftime("%Y-%m-%d")) == $d) catch false);
  (if (.first_rule_change | isdate) then empty else "no first_rule_change date" end),
  ([.weeks[] | select(type != "object")] | if length > 0 then "\(length) weeks are not objects" else empty end),
  ([.weeks[] | objects] | to_entries[] | .key as $i | .value as $w | ($w.week // "week #\($i + 1)") as $id
    | ( (if $w.start == null then "\($id) has no start date"
         elif ($w.start | isdate) | not then "\($id) has invalid start date \($w.start)"
         elif ($w.start | day | strftime("%u")) != "1" then "\($id) does not start on a Monday"
         elif ($w.week != ($w.start | day | strftime("%G-W%V"))) then "\($id) does not match its start date \($w.start)"
         else empty end),
        (["gross", "bot", "revamp", "self_made"][] as $f
          | if ($w[$f] | type) != "number" then "\($id) has no number for \($f)"
            elif $w[$f] < 0 then "\($id) has a negative \($f)" else empty end),
        (if ([$w.gross, $w.bot, $w.revamp, $w.self_made] | all(type == "number"))
            and ($w.self_made != $w.gross - $w.bot - $w.revamp)
         then "\($id) self_made is not gross - bot - revamp" else empty end),
        (if $w.complete != true then "\($id) is not marked complete" else empty end),
        (if ($w.start | isdate) and (($w.start | day) + 604800 > ($today | day)) then "\($id) has not ended yet on \($today)" else empty end) )),
  ([.weeks[] | objects | .week] | group_by(.) | map(select(length > 1) | .[0]) | .[] | "\(.) appears more than once"),
  ([.weeks[] | objects | select(.start | isdate) | .start | day] | sort | . as $s
    | range(1; length) | select($s[.] - $s[. - 1] != 604800)
    | "weeks overlap or leave a gap before \($s[.] | strftime("%Y-%m-%d"))")'

# The first rule change is locked in rollout.tsv (header "change<TAB>date") before
# M3 starts, so a report cannot move its own cutoff to pick a better baseline.
# Prints the locked date, or the reason there is none on stderr.
rollout_date() { # key -> its locked date in rollout.tsv, or the reason on stderr
  local d
  [ -r "$ROLLOUT" ] || { echo "rollout.tsv is missing or unreadable" >&2; return 1; }
  [ "$(head -1 "$ROLLOUT")" = $'change\tdate' ] || { echo "rollout.tsv has the wrong header" >&2; return 1; }
  d="$(awk -F'\t' -v k="$1" 'NR > 1 && $1 == k { n++; d = $2 } END { if (n == 1) print d }' "$ROLLOUT")"
  if [ "$1" = judge_gate_active ]; then
    jq -en --arg t "$d" '$t == ($t | fromdate | todate)' >/dev/null 2>&1 || { echo "missing or invalid UTC activation timestamp" >&2; return 1; }
  else
    is_day "$d" || { echo "rollout.tsv has no locked $1 date yet (need a real YYYY-MM-DD day)" >&2; return 1; }
  fi
  printf '%s\n' "$d"
}
locked_cutoff() { rollout_date first_rule_change; }

# Report JSON on stdin. Prints nothing when its first_rule_change is the locked date.
cutoff_problem() {
  local locked got
  locked="$(locked_cutoff 2>&1)" || { printf '%s\n' "$locked"; return; }
  got="$(jq -r '.first_rule_change // "none"' 2>/dev/null)"
  [ "$got" = "$locked" ] || printf 'the report says first_rule_change %s, but rollout.tsv locks %s\n' "${got:-none}" "$locked"
}

# Baseline = the 8 weeks right before the first rule change (they end on or before
# it and start less than 9 weeks before it), so older weeks never stand in for them.
# Current = the latest 4 weeks; the last one must be the latest finished week.
WEEK_WINDOWS_JQ='def day: strptime("%Y-%m-%d") | mktime;
  (.first_rule_change | day) as $cut | ($today | day) as $now
  | [.weeks[] | . + {s: (.start | day)}] | sort_by(.s) as $w
  | [$w[] | select(.s + 604800 <= $cut and .s + 9 * 604800 > $cut)] | .[-8:] as $b
  | [$w[] | select(.s + 604800 <= $now)] | .[-4:] as $c
  | [($b | length), ($c | length),
     ($c | if length > 0 then (($now - (.[-1].s + 604800)) / 86400 | floor) else 999 end),
     ($c | if length > 0 then (map(select(.s < $cut)) | length) else 0 end),
     ([$b[] | .gross - .bot] | add // 0) / 2,
     ([$c[] | .gross - .bot] | add // 0),
     ([$c[] | .gross - .bot - .revamp] | add // 0),
     ([$c[] | .revamp] | add // 0)] | @tsv'

week_problems() { jq -r --arg today "$TODAY" "$WEEK_PROBLEMS_JQ" 2>&1 | head -3 | paste -sd ';' -; }

# Valid weeks that end on or before the first rule change (at most 8): the
# baseline the M3 rules wait for. Prints the count, or fails on an invalid report.
upkeep_baseline_weeks() {
  local out
  out="$(upkeep_json 2>/dev/null)" || return 1
  [ -z "$(week_problems <<<"$out")" ] || return 1
  [ -z "$(cutoff_problem <<<"$out")" ] || return 1
  jq -r --arg today "$TODAY" "$WEEK_WINDOWS_JQ" <<<"$out" 2>/dev/null | cut -f1
}

# Prints the window numbers, or a RED reason. Shared by S03 and S04.
upkeep_windows() {
  local out bad nums nb nc age before
  out="$(upkeep_json)" || return
  bad="$(week_problems <<<"$out")"
  [ -z "$bad" ] || { red "report weeks are invalid: $bad"; return; }
  bad="$(cutoff_problem <<<"$out")"
  [ -z "$bad" ] || { red "$bad"; return; }
  nums="$(jq -r --arg today "$TODAY" "$WEEK_WINDOWS_JQ" <<<"$out" 2>&1)" || { red "report weeks cannot be read: $(last_line "$nums")"; return; }
  IFS=$'\t' read -r nb nc age before _ <<<"$nums"
  [ "$nb" = 8 ] || { red "report has $nb full weeks before the first rule change; the baseline needs 8$(report_gap weeks <<<"$out")"; return; }
  [ "$nc" = 4 ] || { red "report has $nc finished weeks; it needs the latest 4"; return; }
  [ "$age" -lt 7 ] || { red "report is stale: its latest week ended $age days before $TODAY"; return; }
  [ "$before" = 0 ] || { red "the latest 4 weeks start before the first rule change, so they cannot measure it; $(first_pass_day "$(jq -r .first_rule_change <<<"$out")" 4)"; return; }
  printf '%s\n' "$nums"
}

# Report JSON on stdin. Prints "; <column> gap: <reason>" when the report names a
# gap for the column, else nothing, so a red reason says which data is missing.
report_gap() {
  local why
  why="$(jq -r --arg c "$1" '[.gaps[]? | select(.column == $c) | .reason] | first // empty' 2>/dev/null)"
  [ -z "$why" ] || printf '; %s gap: %s' "$1" "$why"
}

# The first day a story that needs N full weeks on or after the first rule change
# can be measured: the first Monday on or after the change, plus N weeks. Its last
# week then ended the day before. Waiting is the only fix, so the reason names it.
first_pass_day() { # cutoff weeks
  local d
  d="$(jq -rn --arg cut "$1" --argjson n "$2" 'def day: strptime("%Y-%m-%d") | mktime;
    ($cut | day) as $c | ($c | strftime("%u") | tonumber) as $u
    | (if $u == 1 then $c else $c + (8 - $u) * 86400 end) + $n * 604800 | strftime("%Y-%m-%d")' 2>/dev/null)" \
    || { printf 'the first rule change %s is not a date' "$1"; return; }
  printf 'it needs %s full weeks on or after %s, so it can be measured from %s' "$2" "$1" "$d"
}

story_S03() { upkeep_windows >/dev/null; }

# The 75% target counts net upkeep = gross - bot. Revamp and adoption work stay
# in the count: they are upkeep the owner pays for. self_made is recomputed.
story_S04() {
  local nums base now self rev
  nums="$(upkeep_windows)" || return
  IFS=$'\t' read -r _ _ _ _ base now self rev <<<"$nums"
  awk -v n="$now" -v b="$base" 'BEGIN { exit !(b > 0 && n <= b * 0.25) }' \
    || { red "$(awk -v n="$now" -v b="$base" -v s="$self" -v r="$rev" 'BEGIN {
        printf "net upkeep cut %d%% (last 4 weeks %g = self-made %g + revamp %g, baseline %g per 4 weeks); target 75%%", (b > 0 ? int((1 - n / b) * 100 + 0.5) : 0), n, s, r, b }')"; return; }
}

# gh lists at most GH_LIMIT items; a full page means some were not read.
gh_list_full() { [ "$(jq 'length' <<<"$1")" -ge "$GH_LIMIT" ]; }

# No commits here: gh pr list --json commits asks for 100 authors of each of 100
# commits per PR, over GitHub's 500,000-node limit, so the read fails (#1779).
MERGED_PR_FIELDS=number,url,title,author,body,labels,createdAt,mergedAt,mergedBy,closingIssuesReferences,comments,headRefOid,headRefName,isCrossRepository,baseRefOid,files,changedFiles,statusCheckRollup

# Both S05 readers use the UTC story day and the inclusive activation instant.
s05_window() { # activation -> inclusive start and end timestamps
  local since until
  until="$(jq -ern --arg now "$STORY_NOW" '$now | tonumber | todate')" || return 1
  if [[ "$1" > "$until" ]]; then
    echo "the review rule is not on yet: activation is $1" >&2
    return 1
  fi
  since="$(date -j -v-14d -f %F "$TODAY" +%F 2>/dev/null || date -d "$TODAY - 14 days" +%F 2>/dev/null)" \
    || { echo "could not work out the day 14 days before $TODAY" >&2; return 1; }
  since="${since}T00:00:00Z"
  [[ "$1" > "$since" ]] && since="$1"
  printf '%s\t%s\n' "$since" "$until"
}

s05_judge_merged() { # repo inclusive-start inclusive-end
  REVAMP_APP_GH_OWNER="$APP_GH_OWNER" node "$REVAMP_DIR/pr-review.mjs" check-merged "$@"
}

story_S05() {
  need_cmd gh || return
  need_cmd node || return
  local repo since until active window rows num probs total=0 bad=0 bots=0 days
  active="$(rollout_date judge_gate_active 2>&1)" || { incomplete "the review rule is not on yet: $active"; return; }
  window="$(s05_window "$active" 2>&1)" || { incomplete "$window"; return; }
  IFS=$'\t' read -r since until <<<"$window"
  for repo in "${GH_REPOS[@]}"; do
    rows="$(s05_judge_merged "$repo" "$since" "$until" 2>&1)" \
      || { incomplete "could not evaluate the PR evidence for $repo: $(last_line "$rows")"; return; }
    rows="$(jq -r '.[] | [.number, (if .bot then "bot" elif .notCounted then "not counted" else ([.task, .review, .checks] | map(values) | join("; ")) end)] | @tsv' <<<"$rows")" \
      || { incomplete "could not evaluate the PR evidence for $repo"; return; }
    while IFS=$'\t' read -r num probs; do
      [ -n "$num" ] || continue
      if [ "$probs" = "not counted" ]; then echo "  $repo#$num: closed without qualifying train evidence, not counted" >&2; continue; fi
      if [ "$probs" = bot ]; then echo "  $repo#$num: opened by a bot, not counted" >&2; bots=$((bots + 1)); continue; fi
      total=$((total + 1))
      [ -z "$probs" ] || { echo "  $repo#$num: $probs" >&2; bad=$((bad + 1)); }
    done <<<"$rows"
  done
  [ "$bad" -eq 0 ] || { red "$bad of $total PRs merged since the review rule went on break it ($bots bot PRs not counted)"; return; }
  [ "$total" -gt 0 ] || { incomplete "no PR merged since the review rule went on ($active) in ${GH_REPOS[*]}; nothing to check ($bots bot PRs not counted)"; return; }
  days=$(( (${STORY_NOW:-$(date +%s)} - $(jq -n --arg t "$active" '$t | fromdate')) / 86400 ))
  [ "$days" -ge 7 ] || { incomplete "the review rule has been on for $days days; S05 needs 7"; return; }
}

# Each line: "#N Field" for an issue whose field is missing or blank, with the
# list's repo in front when it carries one ("repo#N Field"), so one id in two
# repos stays two issues. A body that is not a string has no readable fields:
# it counts as missing all five, never as a healthy count.
FIELDS_JQ='def has($f):
    test("(?m)^[ \\t>*-]*\\*{0,2}" + $f + "\\*{0,2}[ \\t]*:[ \\t]*\\*{0,2}[ \\t]*[^ \\t\\r\\n*_]")
    or test("(?m)^[ \\t>*-]*\\*{0,2}" + $f + ":\\*{0,2}[ \\t]*[^ \\t\\r\\n*_]")
    or test("(?m)^#{1,6}[ \\t]*" + $f + "[ \\t]*\\r?\\n([ \\t]*\\r?\\n)*[ \\t]*[^#\\s_]");
  .[] as $i | (($i.body | strings) // "") as $b | ["Hypothesis", "Measurement", "Success", "Pivot", "Anchor"][] as $f
  | select(($b | has($f)) | not) | "\($i.repo // "")#\($i.number) \($f)"'

list_task_gaps() {
  local repo json
  need_cmd jq || return
  need_cmd gh || return
  for repo in "${GH_REPOS[@]}"; do
    json="$(gh issue list -R "$repo" --label tasks.md --state open --limit "$GH_LIMIT" --json number,body 2>&1)" \
      || { incomplete "gh could not list tasks.md issues in $repo: $(last_line "$json")"; return; }
    jq -e 'type == "array"' >/dev/null 2>&1 <<<"$json" || { incomplete "gh gave no issue list for $repo"; return; }
    ! gh_list_full "$json" || { incomplete "$repo has $GH_LIMIT or more open tasks.md issues; the rest were not read"; return; }
    jq -r --arg repo "$repo" 'map(.repo = $repo) | '"$FIELDS_JQ" <<<"$json" \
      || { incomplete "cannot parse task fields in $repo"; return; }
  done
}

# Exercise the real GitHub filing path without writing an issue.
check_task_flags() {
  local script="$REVAMP_DIR/../scripts/add-task.sh" i rc
  local -a args=(--hypothesis improve --measurement count --success zero --pivot retry --anchor source)
  bash "$script" --title fixture --dry-run "${args[@]}" >/dev/null 2>&1 \
    || { red "add-task rejected a complete task"; return; }
  for ((i=0; i<${#args[@]}; i+=2)); do
    rc=0
    bash "$script" --title fixture --dry-run "${args[@]:0:i}" "${args[@]:i+2}" >/dev/null 2>&1 || rc=$?
    [ "$rc" -eq 2 ] || { red "add-task did not reject missing ${args[i]} (exit $rc)"; return; }
    rc=0
    bash "$script" --title fixture --dry-run "${args[@]:0:i+1}" "_No response_" "${args[@]:i+2}" >/dev/null 2>&1 || rc=$?
    [ "$rc" -eq 2 ] || { red "add-task did not reject blank ${args[i]} (exit $rc)"; return; }
  done
}

story_S06() {
  local r bad tracked_in="" rc
  for r in "${TOOL_REPOS[@]}"; do
    need_repo "$r" || return
    tracked "$r" TASKS.md; rc=$?
    case "$rc" in 0) tracked_in="$tracked_in $(basename "$r")" ;; 1) ;; *) incomplete "cannot read the file list of $(basename "$r")"; return ;; esac
  done
  [ -z "$tracked_in" ] || { red "still tracks TASKS.md:$tracked_in"; return; }
  bad="$(list_task_gaps)" || return
  if [ -n "$bad" ]; then
    red "$(wc -l <<<"$bad" | tr -d ' ') blank or missing fields in open tasks.md issues, first: $(sed -n '1,4p' <<<"$bad" | paste -sd ',' -)"
    return
  fi
  check_task_flags || return
  if command -v tasks-md >/dev/null 2>&1; then check_issue_body_lint || return; fi
}

# Owner answer Q3 (2026-12-07): each app moves its open tasks to GitHub Issues.
task_app_path() {
  case "$1" in
    cashcast) printf '%s' "${REVAMP_CASHCAST_PRIVATE:-$APPS/cashcast}" ;;
    cashcast-public) printf '%s' "${REVAMP_CASHCAST_PUBLIC:-$APPS/cashcast}" ;;
    *) printf '%s' "$APPS/$1" ;;
  esac
}

# 0: ready for GitHub Issues, 1: file queue remains, 2: unreadable.
task_file_migrated() {
  local app="$1" r="$2" ref="${3:-HEAD}" rc=0
  git -C "$r" cat-file -e "$ref:TASKS.md" 2>/dev/null || return 0
  [ "$app" = cashcast-public ] || { red "$app still tracks TASKS.md"; return; }
  git -C "$r" grep -qE -e '^[[:blank:]]*[-+*][[:blank:]]+\[ \]([[:blank:]]|$)' "$ref" -- TASKS.md 2>/dev/null || rc=$?
  case "$rc" in
    0) red "$app still has an open task in TASKS.md" ;;
    1) return 0 ;;
    *) incomplete "cannot read the task pointer for $app" ;;
  esac
}

# Borrow local objects, but read HEAD from the server. The gauges share one
# snapshot per app within a metrics run. Never print a private origin URL.
task_app_snapshot() {
  local app="$1" dir="$2" r url dest
  r="$(task_app_path "$app")"
  dest="$dir/s07-$app.git"
  if [ ! -d "$dest" ]; then
    need_repo "$r" || return
    url="$(git -C "$r" remote get-url origin 2>/dev/null)" &&
      (cd "$r" && GIT_TERMINAL_PROMPT=0 git clone -q --bare --no-local --single-branch --no-tags \
        --reference-if-able . -- "$url" "$dest") 2>/dev/null ||
      { incomplete "cannot fetch the default branch of $app"; return; }
  fi
  git -C "$dest" rev-parse --verify 'HEAD^{commit}' >/dev/null 2>&1 ||
    { incomplete "no default commit for $app"; return; }
  printf '%s' "$dest"
}

app_uses_npm_tasks() {
  git -C "$1" grep -IqE '@tasks-md/|tasks-mcp|npx[[:space:]]+tasks-md|"tasks-md"[[:space:]]*:' HEAD -- . ':!package-lock.json' ':!pnpm-lock.yaml' ':!*.lock'
}

# Print only to a capturing caller. The private rows must never reach the dashboard.
verified_task_rows() {
  local app="$1" rows summary count digest
  [ -r "$TASK_MIGRATION" ] || { red "no task migration record"; return; }
  [ -r "$LOCAL_TASK_MIGRATION" ] || { incomplete "missing local task migration record"; return; }
  [ "$(head -1 "$TASK_MIGRATION")" = $'app\tcount\tsha256' ] &&
    [ "$(head -1 "$LOCAL_TASK_MIGRATION")" = $'app\tsrc_rev\ttask\tissue' ] ||
    { incomplete "wrong task migration header"; return; }
  rows="$(awk -F'\t' -v a="$app" 'NR > 1 && $1 == a {print}' "$LOCAL_TASK_MIGRATION" | LC_ALL=C sort)" || return 2
  [ -n "$rows" ] || { red "$app has no rows in the task migration record"; return; }
  summary="$(awk -F'\t' -v a="$app" 'NR > 1 && $1 == a {print}' "$TASK_MIGRATION")" || return 2
  count="$(awk 'END {print NR}' <<<"$rows")"
  digest="$(shasum -a 256 <<<"$rows")" || { incomplete "cannot hash task rows"; return; }
  [ "$summary" = "$app"$'\t'"$count"$'\t'"${digest%% *}" ] ||
    { red "$app migration count or digest mismatch"; return; }
  printf '%s\n' "$rows"
}

app_backend() { # repo: prints the declared task backend, empty when none
  local r="$1" b
  b="$(git -C "$r" show HEAD:Agentfile.yaml 2>/dev/null | sed -n 's/^task_backend: *\([A-Za-z0-9_-]*\).*/\1/p' | head -1)"
  [ -n "$b" ] || b="$(git -C "$r" show HEAD:.agents/tasks.config.yaml 2>/dev/null | sed -n 's/^ *backend: *\([A-Za-z0-9_-]*\).*/\1/p' | head -1)"
  printf '%s' "$b"
}
story_S07() (
  local app r rc dir
  dir="$(scratch)" || return
  trap 'rm -rf "$dir"' EXIT
  for app in "${TASKS_APPS[@]}"; do
    r="$(task_app_snapshot "$app" "$dir")" || return
  task_file_migrated "$app" "$r" || return
    [ "$(app_backend "$r")" = github-issues ] || { red "$app does not declare task_backend: github-issues"; return; }
    rc=0
    app_uses_npm_tasks "$r" || rc=$?
    case "$rc" in
      0) red "$app still calls the npm tasks.md packages"; return ;;
      1) ;;
      *) incomplete "git could not search $app"; return ;;
    esac
    task_migration_ok "$app" "$r" || return
  done
)

task_migration_ok() { # app repo -> 0 when every open task of the moved TASKS.md has its own issue with the five fields
  local app="$1" r="$2" rows revs rev src mapped lost extra dup json bad neutral
  local repo="$app"
  case "$app" in
    cashcast) repo=cashcast-private ;;
    cashcast-public) repo=cashcast ;;
  esac
  rows="$(verified_task_rows "$app")" || return
  revs="$(cut -f2 <<<"$rows" | sort -u)"
  [ "$(wc -l <<<"$revs" | tr -d ' ')" = 1 ] || { red "$app migration rows name more than one source commit"; return; }
  rev="$revs"
  [[ "$rev" =~ ^[a-f0-9]{4,40}$ ]] || { red "$app invalid source revision"; return; }
  src="$(git -C "$r" show "$rev:TASKS.md" 2>/dev/null)" || { red "$app source commit $rev has no TASKS.md"; return; }
  local removal parent source history
  source="$(git -C "$r" rev-parse --verify "$rev^{commit}")" || return
  if [ "$app" = cashcast-public ]; then
    history="$(git -C "$r" rev-list --first-parent "$source..HEAD" 2>/dev/null)" \
      || { incomplete "cannot read task migration history for $app"; return; }
    parent="$(git -C "$r" rev-parse --verify "${history##*$'\n'}^1" 2>/dev/null)"
    [ "$parent" = "$source" ] || { red "$app source is not on the default branch's first-parent history before migration"; return; }
    history="$(git -C "$r" log --first-parent --reverse --format=%H "$source..HEAD" -- TASKS.md 2>/dev/null)" \
      || { incomplete "cannot read TASKS.md history for $app"; return; }
    removal="${history%%$'\n'*}"
    [ -n "$removal" ] || { red "$app source has no later TASKS.md change"; return; }
    task_file_migrated "$app" "$r" "$removal" || return
  else
    removal="$(git -C "$r" log --first-parent --diff-filter=D --no-renames -1 --format=%H HEAD -- TASKS.md)"
    parent="$(git -C "$r" rev-parse --verify "$removal^1" 2>/dev/null)"
    [ -n "$removal" ] && [ "$parent" = "$source" ] \
      || { red "$app source must be the commit before removal of the TASKS.md queue"; return; }
  fi
  src="$(sed -n 's/^- \[ \] //p' <<<"$src" | sort)"
  mapped="$(cut -f3 <<<"$rows" | sort)"
  lost="$(comm -23 <(printf '%s\n' "$src") <(printf '%s\n' "$mapped") | grep -c . || true)"
  extra="$(comm -13 <(printf '%s\n' "$src") <(printf '%s\n' "$mapped") | grep -c . || true)"
  [ "$lost" = 0 ] || { red "$app lost $lost of $(grep -c . <<<"$src") tasks in the move (no issue row)"; return; }
  [ "$extra" = 0 ] || { red "$app has $extra migration rows that match no task in $rev:TASKS.md"; return; }
  awk -F'\t' -v app="$app" '
    NF != 4 && !(app == "cashcast-public" && NF == 5 && $5 == "neutral") { exit 1 }
  ' <<<"$rows" || { red "$app has an invalid migration row format"; return; }
  local rc=0
  match_from -qvE '^[1-9][0-9]*$' :: cut -f4 <<<"$rows" || rc=$?
  [ "$rc" -ne 0 ] || { red "$app has a migration row without an issue number"; return; }
  [ "$rc" -eq 1 ] || { incomplete "$app could not read the migration issue numbers"; return; }
  dup="$(cut -f4 <<<"$rows" | sort | uniq -d | head -1)"
  [ -z "$dup" ] || { red "$app maps two tasks to the same issue #$dup"; return; }
  need_cmd gh || return
  json="$(gh issue list -R "$APP_GH_OWNER/$repo" --state all --limit "$GH_LIMIT" --json number,title,body 2>&1)" \
    || { incomplete "gh could not list issues in $APP_GH_OWNER/$repo"; return; }
  jq -e 'type == "array"' >/dev/null 2>&1 <<<"$json" || { incomplete "gh gave no issue list for $APP_GH_OWNER/$repo"; return; }
  ! gh_list_full "$json" || { incomplete "$APP_GH_OWNER/$repo has $GH_LIMIT or more issues; the rest were not read"; return; }
  bad="$(jq -r --argjson want "$(cut -f4 <<<"$rows" | jq -R -s 'split("\n") | map(select(length > 0) | tonumber)')" \
    '($want - map(.number)) as $miss | ($miss[] | "#\(.) does not exist"), ([.[] | select(.number as $n | $want | index($n))] | '"$FIELDS_JQ"')' <<<"$json" | head -3 | paste -sd ';' -)"
  [ -z "$bad" ] || { red "$app migrated issues are missing or incomplete: $bad"; return; }
  bad="$(jq -r --rawfile rows /dev/fd/3 '
    INDEX(.[]; .number | tostring) as $issues
    | $rows | split("\n")[] | select(length > 0) | split("\t")
    | select(.[4] != "neutral" and $issues[.[3]].title != .[2]) | "#\(.[3])"
  ' 3<<<"$rows" <<<"$json")" || { incomplete "$app could not compare migration titles"; return; }
  [ -z "$bad" ] || { red "$app mapped task title differs from issue $bad"; return; }
  if [ "$app" = cashcast-public ]; then
    neutral="$(awk -F'\t' '$5 == "neutral" { n++ } END { print n+0 }' <<<"$rows")"
    printf '%s: %s neutral-title rows\n' "$app" "$neutral"
  fi
}

is_native_exe() { [ -n "$1" ] && match_from -qE 'Mach-O.*executable' :: file -L "$1" 2>/dev/null; }

story_S08() {
  need_cmd brew || return
  local prefix bin
  prefix="$(brew --prefix 2>/dev/null)" || { incomplete "brew --prefix failed"; return; }
  brew list --formula fyodoriv/tap/agentbrew-hook >/dev/null 2>&1 \
    || { red "fyodoriv/tap/agentbrew-hook is not installed through Homebrew"; return; }
  bin="$(command -v agentbrew-hook)" || { red "agentbrew-hook is not on PATH"; return; }
  case "$bin" in "$prefix"/*) ;; *) red "agentbrew-hook on PATH ($bin) is not the Homebrew one"; return ;; esac
  is_native_exe "$bin" || { red "agentbrew-hook is not a native executable"; return; }
}

story_S09() {
  need_cmd npm || return
  need_cmd brew || return
  local pair p f dep
  for pair in "${NPM_TO_BREW[@]}"; do
    p="${pair%%=*}"; f="${pair#*=}"
    dep="$(npm view "$p" deprecated 2>&1)" || { incomplete "npm view $p failed: $(last_line "$dep")"; return; }
    grep -qi 'brew' <<<"$dep" && grep -qi "${f##*/}" <<<"$dep" \
      || { red "npm package $p has no deprecation notice that names brew install ${f##*/}"; return; }
    brew list --versions "$f" >/dev/null 2>&1 \
      || { red "npm notice for $p is premature: $f is not installed through Homebrew"; return; }
  done
}

# Read one settings snapshot. Match sync's native and fallback commands
# (src/hooks/native-entry.ts), never a mention in another tool's inline shell.
# Print only counts, even for commands containing newlines: eligible, native,
# then the three kinds that are not native (direct dotfiles scripts, direct
# deploy-folder scripts, other agentbrew-hook forms).
claude_hook_counts() {
  jq -er '
    def binary: "^(?:(?:[A-Za-z0-9_/.+@:-]*/)?agentbrew-hook|\u0027/[^\\n]*/agentbrew-hook\u0027)";
    def script: "^(?:bash )?(?:~|/[^\\n]*|[$]HOME)/";
    def ids: "(?: [A-Za-z0-9][A-Za-z0-9_-]*)+\\z";
    [.hooks // {} | .[][] | .hooks[]? | select((.type // "command") == "command")
      | .command // empty
      | if test(binary + " run(?:-dotfiles)? [A-Za-z0-9][A-Za-z0-9_-]*\\z") then "native"
        elif test(binary + " run-group" + ids) then "group"
        elif test(script + "\\.claude/codeassist/hooks-scripts/dispatch\\.sh(?: --front [^ ]+)?" + ids) then "bashgroup"
        elif test(binary + "(?:\\s|\\z)") then "form"
        elif test(script + "\\.claude/codeassist/hooks-scripts/[^/]+\\.sh\\z") then "deploy"
        elif test(script + "\\.config/dotfiles/hooks/[^/]+\\.sh\\z") then "dotfiles"
        else empty end]
    | def n(k): map(select(. == k)) | length;
      [length, n("native") + n("group"), n("dotfiles"), n("deploy"), n("form"), n("bashgroup"), n("group")]
    | @tsv' "$HOME_DIR/.claude/settings.json"
}

# Why sync left a script direct (src/hooks/native-entry.ts): it found no binary,
# or one from before run-dotfiles, or it has not run since the binary changed.
s10_sync_hint() { # direct-dotfiles-count bash-group-count
  command -v agentbrew-hook >/dev/null 2>&1 || { echo "agentbrew-hook is not on PATH"; return; }
  local help
  help="$(agentbrew-hook --help 2>/dev/null)" || { echo "agentbrew-hook --help failed: repair the binary on PATH, then agentbrew sync --only hooks"; return; }
  if [ "$1" -gt 0 ] && ! grep -qF 'agentbrew-hook run-dotfiles <id>' <<<"$help"; then
    echo "agentbrew-hook on PATH has no run-dotfiles: run brew upgrade fyodoriv/tap/agentbrew-hook, then agentbrew sync --only hooks"
  elif [ "$2" -gt 0 ] && ! grep -qF 'agentbrew-hook run-group <id>...' <<<"$help"; then
    echo "agentbrew-hook on PATH has no run-group: run brew upgrade fyodoriv/tap/agentbrew-hook, then agentbrew sync --only hooks"
  else
    echo "run agentbrew sync --only hooks"
  fi
}

# S10 times hooks only below this 1-minute load average (docs/hook-protocol.md#benchmark).
S10_MAX_LOAD=4

story_S10() {
  local cfg="$HOME_DIR/.claude/settings.json" counts total native dotfiles deploy form bashgroup group other out ms rc=0 after
  [ -r "$cfg" ] || { incomplete "cannot read $cfg"; return; }
  counts="$(claude_hook_counts 2>&1)" \
    || { red "Claude hook settings cannot be parsed: $(last_line "$counts")"; return; }
  read -r total native dotfiles deploy form bashgroup group <<<"$counts"
  [ "$total" -gt 0 ] || { red "no eligible Claude hook commands found"; return; }
  other=$((total - native))
  [ "$other" -eq 0 ] || { red "$other of $total eligible Claude hook commands do not run agentbrew-hook (direct scripts: $dotfiles dotfiles, $deploy deploy folder; dispatcher groups started by bash: $bashgroup; other agentbrew-hook forms: $form); $(s10_sync_hint "$dotfiles" "$bashgroup")"; return; }
  command -v agentbrew-hook >/dev/null 2>&1 || { red "agentbrew-hook is not on PATH"; return; }
  # An older binary exits 64 on run-group, so every check of the group is skipped.
  [ "$group" -eq 0 ] || match_from -qF 'agentbrew-hook run-group <id>...' :: agentbrew-hook --help 2>/dev/null \
    || { red "$group of $total eligible Claude hook commands are run-group, and agentbrew-hook on PATH does not know run-group: run brew upgrade fyodoriv/tap/agentbrew-hook, then agentbrew sync --only hooks"; return; }
  out="$(agentbrew-hook bench --fixtures --json --max-load "$S10_MAX_LOAD" 2>&1)" || rc=$?
  # Exit 75: the machine is too busy (or its load is unknown), so no median is a fact.
  [ "$rc" -ne 75 ] || { incomplete "the machine is too busy to time hooks: $(last_line "$out")"; return; }
  [ "$rc" -eq 0 ] || { red "agentbrew-hook bench failed: $(last_line "$out")"; return; }
  ms="$(jq -r '.median_ms | numbers' <<<"$out" 2>/dev/null)"
  [ -n "$ms" ] || { red "agentbrew-hook bench gave no median_ms"; return; }
  after="$(jq -r '.load_1m_after | numbers' <<<"$out" 2>/dev/null)"
  [ -z "$after" ] || awk -v l="$after" -v m="$S10_MAX_LOAD" 'BEGIN { exit !(l <= m) }' \
    || { incomplete "the load average rose to $after during the bench, over $S10_MAX_LOAD; time the hooks again on a quieter machine"; return; }
  awk -v m="$ms" 'BEGIN { exit !(m < 10) }' || { red "hook median is $ms ms; budget is 10 ms (per hook; $group of $total commands are dispatcher groups)"; return; }
}

aider_reads_agents_md() {
  [ -r "$1" ] || return 1
  awk '
    /^[[:space:]]*#/ { next }
    { sub(/[[:space:]]+#.*/, "") }
    function isagents(v) { gsub(/["'\''[:space:]]/, "", v); sub(/^-/, "", v); return v ~ /(^|\/)AGENTS\.md$/ }
    /^read:/ { inread = 1; v = $0; sub(/^read:[[:space:]]*/, "", v); if (isagents(v)) found = 1; next }
    inread && /^[[:space:]]+-/ { if (isagents($0)) found = 1; next }
    /^[^[:space:]]/ { inread = 0 }
    END { exit !found }' "$1"
}

# Each agent with the skill folders it reads by itself. A skill reaches an
# agent when any of them holds it. Codex reads ~/.agents/skills as its user
# scope and lists a same-name skill twice, so a second copy in ~/.codex/skills
# is not required. OpenCode reads ~/.claude/skills and ~/.agents/skills too.
# Sources: learn.chatgpt.com/docs/build-skills, opencode.ai/docs/skills.
S11_AGENT_SKILL_DIRS=(
  "codex:.codex/skills .agents/skills"
  "opencode:.config/opencode/skills .claude/skills .agents/skills"
  "agents:.agents/skills"
)

# Prints "<agent>:<skill>" for each Claude skill that an agent cannot read.
skills_missing_by_agent() {
  local s name row agent d hit
  for s in "$HOME_DIR"/.claude/skills/*/; do
    [ -e "$s/SKILL.md" ] || continue
    name="$(basename "$s")"
    for row in "${S11_AGENT_SKILL_DIRS[@]}"; do
      agent="${row%%:*}"; hit=0
      for d in ${row#*:}; do [ -e "$HOME_DIR/$d/$name/SKILL.md" ] && { hit=1; break; }; done
      [ "$hit" -eq 1 ] || echo "$agent:$name"
    done
  done
}

story_S11() {
  local src="$HOME_DIR/.claude/skills" s n=0 missing gaps
  [ -d "$src" ] && [ -r "$src" ] || { incomplete "cannot read $src"; return; }
  for s in "$src"/*/; do [ -e "$s/SKILL.md" ] && n=$((n + 1)); done
  [ "$n" -gt 0 ] || { red "no skills in $src"; return; }
  missing="$(skills_missing_by_agent)"
  gaps="$(grep -c . <<<"$missing")"
  [ "$gaps" -eq 0 ] || { red "$gaps skill copies missing across agents: $(head -5 <<<"$missing" | tr '\n' ' ')"; return; }
  aider_reads_agents_md "$HOME_DIR/.aider.conf.yml" || { red "$HOME_DIR/.aider.conf.yml has no read: entry for AGENTS.md"; return; }
}

story_S12() { rows_story "Own rules and commands writer (X07)" X07; }

story_S13() { rows_story "stock Mac tools" X01 X08 X10 X13 X14 X17 X18 X19; }

story_S14() {
  local la="$HOME_DIR/Library/LaunchAgents" listing ours label rc uid
  [ -d "$la" ] && [ -r "$la" ] || { incomplete "cannot read $la"; return; }
  listing="$(ls "$la" 2>&1)" || { incomplete "cannot list $la"; return; }
  ours="$(grep -i ollama <<<"$listing" | grep -v '^com\.ollama\.' | tr '\n' ' ')"
  [ -z "$ours" ] || { red "LaunchAgents of ours still start Ollama: $ours"; return; }
  need_cmd launchctl || return
  uid="$(id -u)"
  for label in com.agentbrew.ollama com.dotfiles.ollama; do
    launchctl print "gui/$uid/$label" >/dev/null 2>&1; rc=$?
    case "$rc" in
      0) red "$label is still loaded"; return ;;
      113) ;;
      *) incomplete "launchctl print $label failed with $rc"; return ;;
    esac
  done
  check_ollama_owner || return
}

story_S15() {
  need_repo "$CAREERBREW" || return
  local files n why rc
  files="$(git -C "$CAREERBREW" ls-files '*.py' 2>&1)" || { incomplete "git ls-files failed in careerbrew"; return; }
  n="$(grep -c . <<<"$files")"
  [ "$n" -eq 0 ] || { red "careerbrew still tracks $n Python files"; return; }
  why="$(row_eval X09)"; rc=$?
  [ "$rc" -eq 0 ] && return 0
  if [ "$rc" -eq 2 ]; then incomplete "backups: $why"; else red "backups do not run through restic yet: $why"; fi
}

job_search_parity_record() {
  local files f
  need_repo "$CAREERBREW" || return
  files="$(git -C "$CAREERBREW" ls-files 2>&1)" || { incomplete "git ls-files failed in careerbrew"; return; }
  f="$(grep -iE '(job-?search.*parity|parity.*job-?search).*\.md$' <<<"$files" | head -1)"
  [ -n "$f" ] || { red "careerbrew has no job-search parity record"; return; }
  [ -r "$CAREERBREW/$f" ] || { incomplete "parity record $f is tracked but not readable"; return; }
  printf '%s\n' "$f"
}

# Print each passing Markdown feature once, using S16's case-insensitive match.
job_search_passes() {
  awk -F'|' '
    /^\|/ && NF >= 4 && tolower($3) ~ /^[[:space:]]*pass[[:space:]]*$/ {
      feature = tolower($2)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", feature)
      if (feature != "" && !seen[feature]++) print feature
    }
  ' "$CAREERBREW/$1" || incomplete "cannot read parity record $1"
}

# The parity record names the candidate revision and has a pass row for every
# feature in data/job-search-features.txt, and no fail row.
story_S16() {
  local f feats feat fail passes
  [ -r "$JOB_FEATURES" ] || { incomplete "no job-search feature inventory at $JOB_FEATURES"; return; }
  feats="$(grep -v '^[[:space:]]*#' "$JOB_FEATURES" | grep .)"
  [ -n "$feats" ] || { incomplete "the job-search feature inventory is empty"; return; }
  f="$(job_search_parity_record)" || return
  grep -qiE '^candidate( revision)?:[[:space:]]*[^[:space:]]+' "$CAREERBREW/$f" || { red "parity record $f names no candidate revision"; return; }
  fail="$(grep -ciE '\|[[:space:]]*fail[[:space:]]*\|' "$CAREERBREW/$f")"
  [ "$fail" -eq 0 ] || { red "parity record $f has $fail fail rows"; return; }
  passes="$(job_search_passes "$f")" || return
  while IFS= read -r feat; do
    grep -Fqix -- "$feat" <<<"$passes" \
      || { red "parity record $f has no pass row for: $feat"; return; }
  done <<<"$feats"
}

# Every row that needs an upstream change: landed (MERGED in the expected repo
# and naming the feature, then the row's own check passes), or declined
# (CLOSED, or a proven `declined`) or open past the six-week deadline, with a working fallback.
# Pending PRs and open PRs before the deadline are red.
story_S17() {
  manifest_ok || return
  local id line upstream check fallback state due rc why landed="" declined="" overdue="" reds="" incs=""
  for id in "${M14_CONTRIBUTIONS[@]}"; do
    line="$(manifest_row "$id")"
    upstream="$(cut -f6 <<<"$line")"
    [ -n "$upstream" ] && [ "$upstream" != "-" ] || { red "M14 contribution $id is not tracked in the replace list"; return; }
  done
  while IFS=$'\t' read -r id _ _ _ check upstream _ fallback; do
    [ -n "$upstream" ] && [ "$upstream" != "-" ] || continue
    state="$(contribution_state "$id" "$upstream")"; rc=$?
    case "$rc" in
      0) ;;
      1) reds="$reds $id"; echo "  $state" >&2; continue ;;
      *) incs="$incs $id"; echo "  $id: $state" >&2; continue ;;
    esac
    read -r state due <<<"$state"
    case "$state" in
      MERGED) why="$(run_check "$id" "$check")"; rc=$?
        case "$rc" in
          0) landed="$landed $id" ;;
          2) incs="$incs $id"; echo "  $why" >&2 ;;
          *) reds="$reds $id"; echo "  $id: merged upstream, but the behavior it was for fails: $why" >&2 ;;
        esac ;;
      CLOSED)
        why="$(run_check "$id fallback" "$fallback")"; rc=$?
        case "$rc" in
          0) declined="$declined $id" ;;
          2) incs="$incs $id"; echo "  $why" >&2 ;;
          *) reds="$reds $id"; echo "  $id: upstream declined and fallback fails: $why" >&2 ;;
        esac ;;
      OVERDUE)
        why="$(run_check "$id fallback" "$fallback")"; rc=$?
        case "$rc" in
          0) overdue="$overdue $id" ;;
          2) incs="$incs $id"; echo "  $why" >&2 ;;
          *) reds="$reds $id"; echo "  $id: open past the six-week deadline and fallback fails: $why" >&2 ;;
        esac ;;
      PENDING) reds="$reds $id"; echo "  $id: upstream PR not filed yet" >&2 ;;
      *) reds="$reds $id"; echo "  $id: upstream PR still open; fallback deadline $due" >&2 ;;
    esac
  done < <(tail -n +2 "$MANIFEST")
  echo "landed:${landed:- none}; declined with a working fallback:${declined:- none}; open past the six-week deadline with a working fallback:${overdue:- none}"
  [ -z "$incs" ] || { incomplete "cannot check upstream contributions:$incs"; return; }
  [ -z "$reds" ] || { red "upstream contributions not landed:$reds"; return; }
}

story_S18() {
  manifest_ok || return
  local ids
  ids="$(awk -F'\t' 'NR > 1 && $7 == "core" { print $1 }' "$MANIFEST" | tr '\n' ' ')"
  [ -n "$ids" ] || { red "the replace list has no core rows"; return; }
  # shellcheck disable=SC2086  # one id per word
  rows_story "core rows" $ids
}

# Plans live in issues: no tracked plan files, and plan issues exist.
story_S19() {
  local r files n repo json
  for r in "$AGENTBREW" "$DOTFILES"; do
    need_repo "$r" || return
    files="$(git -C "$r" ls-files 'docs/plans/*' 2>&1)" || { incomplete "git ls-files failed in $(basename "$r")"; return; }
    n="$(grep -c . <<<"$files")"
    [ "$n" -eq 0 ] || { red "$(basename "$r") still tracks $n files in docs/plans"; return; }
  done
  need_cmd gh || return
  for repo in "${PLAN_REPOS[@]}"; do
    json="$(gh issue list -R "$repo" --label plan --state all --limit 1 --json number 2>&1)" \
      || { incomplete "gh could not list plan issues in $repo: $(last_line "$json")"; return; }
    [ "$(jq 'length' <<<"$json" 2>/dev/null)" = 1 ] || { red "$repo has no issue labelled plan; the plans have no new home"; return; }
  done
}

# ---- readiness stories (added 2026-12-07, before execution starts) -------

# Age in hours of an ISO-8601 UTC time (YYYY-MM-DDTHH:MM:SSZ), or fails.
age_hours() { jq -nr --arg t "$1" --argjson now "$STORY_NOW" '($t | fromdateiso8601) as $s | (($now - $s) / 3600 | floor)' 2>/dev/null; }
# Age in days of a real YYYY-MM-DD calendar day, or fails.
age_days() {
  is_day "$1" || return 1
  jq -nr --arg d "$1" --argjson now "$STORY_NOW" '(($now - ($d | strptime("%Y-%m-%d") | mktime)) / 86400 | floor)' 2>/dev/null
}

# The owner reads one private progress page twice a day (9 am and 6 pm, decision
# R3), pivots first, also on a day with no merge. The reporter writes the receipt
# after each publish:
# {"url", "published", "pivots_first", "prs": [{"repo", "number"}], "history": [published times]}.
# The longest planned gap is the night, 6 pm to 9 am (15 h), so the limit is 16 h:
# a morning report up to 1 h late still passes, a missed one does not.
REPORT_LIMIT_H=16
REPORT_LIMIT_S=$((REPORT_LIMIT_H * 3600))
report_slots() {
  python3 -c '
import datetime as dt, json, os, sys
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
try:
    zone = ZoneInfo(sys.argv[2])
except (ZoneInfoNotFoundError, ValueError):
    sys.exit(1)
start = dt.date.fromisoformat(os.environ["REVAMP_DAILY_REPORT_START"])
now = int(sys.argv[1])
def slot(day, hour):
    return dt.datetime.combine(day, dt.time(hour), tzinfo=zone).timestamp()
first = slot(start, 18)
if now < first:
    sys.exit(2)
history = [dt.datetime.fromisoformat(t.replace("Z", "+00:00")).timestamp()
           for t in json.load(sys.stdin)["history"]]
today = dt.datetime.fromtimestamp(now, zone).date()
missed = 0
for offset in range(8):
    day = today - dt.timedelta(days=offset)
    for hour in (9, 18):
        due = slot(day, hour)
        end = slot(day, 18) if hour == 9 else slot(day + dt.timedelta(days=1), 9)
        # An open slot is not missed yet; the 16 h age check catches a late one first.
        if due >= first and now - 604800 < due and end <= now:
            missed += not any(due <= t < end and t <= now for t in history)
print(missed)' "$STORY_NOW" "${REVAMP_DAILY_REPORT_TZ:-UTC}"
}
report_receipt() { # -> the receipt as one JSON line, or a RED or INCOMPLETE reason
  local j page
  [ -z "$REVAMP_SETTINGS_ERROR" ] || { incomplete "fix the settings file: $REVAMP_SETTINGS_ERROR"; return; }
  [ -n "${REVAMP_DAILY_REPORT_START:-}" ] || { incomplete "configure the reporting start date: create $REVAMP_SETTINGS with REVAMP_DAILY_REPORT_START=YYYY-MM-DD"; return; }
  report_slots <<< '{"history":[]}' >/dev/null 2>&1 || { incomplete "waiting for the first evening or a valid schedule"; return; }
  [ -e "$DAILY_REPORT" ] || { red "no daily report has been published yet (no $DAILY_REPORT)"; return; }
  j="$(jq -c . "$DAILY_REPORT" 2>/dev/null)" && [ -n "$j" ] || { incomplete "the daily report receipt is empty or not valid JSON"; return; }
  jq -e --arg want "$DAILY_REPORT_URL" '.url | type == "string" and test("^https://claude\\.ai/(code/)?artifact/[A-Za-z0-9_-]{6,}$")
    and ($want == "" or . == $want)' <<<"$j" >/dev/null || { red "the daily report receipt does not name the private report page"; return; }
  jq -e '.pivots_first == true' <<<"$j" >/dev/null || { red "the daily report receipt must set pivots_first to true"; return; }
  jq -e '.prs | type == "array" and all(type == "object" and (.repo | type == "string" and test("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"))
    and (.number | type == "number" and . > 0 and floor == .))' <<<"$j" >/dev/null || { red "the daily report receipt has no valid prs list"; return; }
  jq -e '.published as $pub | ($pub | fromdateiso8601) as $p | (.history | type == "array")
    and all(.history[]; type == "string" and fromdateiso8601 <= $p) and any(.history[]; . == $pub)' <<<"$j" >/dev/null 2>&1 \
    || { red "the daily report receipt has no valid published time and history"; return; }
  [ -n "$DAILY_REPORT_URL" ] && [ -n "${REVAMP_DAILY_REPORT_READER:-}" ] || { incomplete "configure the private page and publication reader: set REVAMP_DAILY_REPORT_URL and REVAMP_DAILY_REPORT_READER in $REVAMP_SETTINGS"; return; }
  page="$("$REVAMP_DAILY_REPORT_READER" "$DAILY_REPORT_URL")" || { incomplete "could not read the published page"; return; }
  # Allow the same save-to-receipt interval as read-report.py for any reader.
  jq -se --argjson receipt "$j" '
    length == 1 and (.[0] | .url == $receipt.url and
      ((.published | fromdateiso8601) as $saved |
       (($receipt.published | fromdateiso8601) - $saved) as $gap |
       ($saved | todateiso8601) == .published and $gap >= 0 and $gap <= 1800))
  ' <<<"$page" >/dev/null 2>&1 || { red "page publication differs from receipt"; return; }
  jq -e --argjson receipt "$j" '.pivots_first == $receipt.pivots_first' <<<"$page" >/dev/null || { red "page pivots_first differs from receipt"; return; }
  jq -e --argjson receipt "$j" '.prs == $receipt.prs' <<<"$page" >/dev/null || { red "page prs differs from receipt"; return; }
  printf '%s\n' "$j"
}
story_S20() {
  local j age late
  j="$(report_receipt)" || return
  age=$((STORY_NOW - $(jq -r '.published | fromdateiso8601' <<<"$j")))
  [ "$age" -ge 0 ] || { red "the daily report time is in the future"; return; }
  [ "$age" -le "$REPORT_LIMIT_S" ] || { red "the daily report is $((age / 3600)) h $((age % 3600 / 60)) min old (limit $REPORT_LIMIT_H h)"; return; }
  late="$(report_slots <<<"$j")"
  [ "$late" -lt 2 ] || { red "the daily report missed $late slots in 7 days"; return; }
}

# The owner's own typed time on tooling falls (plan: "Your time"). The weeks must
# pass the S03 checks and the locked cutoff, every counted week must start on or
# after the first rule change, and the latest must have ended less than 7 days
# before TODAY. owner_minutes_windows N [report] prints the unrounded mean of each
# 4-week block of the latest N weeks, tab-separated, or fails. Without a report
# JSON it reads upkeep-report.
owner_minutes_windows() {
  local out="${2-}"
  [ -n "$out" ] || out="$(upkeep_json 2>/dev/null)" || return 1
  [ -z "$(week_problems <<<"$out")" ] || return 1
  [ -z "$(cutoff_problem <<<"$out")" ] || return 1
  jq -er --arg today "$TODAY" --argjson n "$1" 'def day: strptime("%Y-%m-%d") | mktime;
    (.first_rule_change | day) as $cut
    | [.weeks[] | select(.complete == true)] | sort_by(.start) as $weeks
    | ($weeks | map(select((.start | day) + 604800 <= $cut)) | .[-4:]) as $pre
    | $weeks[-$n:]
    | if length == $n and all(.owner_minutes | type == "number" and . >= 0)
        and all((.start | day) >= $cut)
        and (($today | day) - ((.[-1].start | day) + 604800) < 7 * 86400)
      then [range(0; $n; 4) as $i | .[$i:$i + 4] | map(.owner_minutes) | add / 4] + (if $n == 8 then
        [if ($pre | length) == 4 and ($pre | all(.owner_minutes | type == "number" and . >= 0))
         then ($pre | map(.owner_minutes) | add / 4) else "missing" end]
        else [] end) | @tsv
      else error("no owner minutes") end' <<<"$out" 2>/dev/null
}
# The gauge: the latest 4 post-change weeks, an early signal only.
owner_minutes_mean() { owner_minutes_windows 4; }
# The story: 4-week noise is about 80 minutes, so S21 needs 8 post-change weeks
# with both 4-week means at most OWNER_MINUTES_MAX.
story_S21() {
  local m a b baseline out="" cut why=""
  command -v upkeep-report >/dev/null 2>&1 || { red "no upkeep-report command yet (M3), so owner minutes are not measured"; return; }
  if ! { out="$(upkeep_json 2>/dev/null)" && m="$(owner_minutes_windows 8 "$out")"; }; then
    # Name the first day the 8 weeks can exist and the missing source, if any.
    cut="$(jq -r '.first_rule_change // empty' 2>/dev/null <<<"$out")"
    [ -z "$cut" ] || why="; $(first_pass_day "$cut" 8)$(report_gap owner_minutes <<<"$out")"
    red "the upkeep report has no valid owner_minutes for the 8 weeks after the locked first rule change, the latest ended within 7 days$why"; return
  fi
  IFS=$'\t' read -r a b baseline <<<"$m"
  [ "$baseline" != missing ] || { incomplete "owner minutes need four complete pre-change baseline weeks (target $OWNER_MINUTES_MAX)"; return; }
  echo "owner minutes average $a then $b (baseline $baseline, target $OWNER_MINUTES_MAX)"
  awk -v baseline="$baseline" -v a="$a" -v b="$b" -v x="$OWNER_MINUTES_MAX" 'BEGIN { exit !(a <= x && b <= x && a < baseline && b < baseline) }' \
    || { red "owner minutes average $a then $b a week over the 8 weeks since the first rule change (target $OWNER_MINUTES_MAX in both 4-week halves)"; return; }
}

# Rows are appended in the order the attempts ran. The newest row per key decides:
# the latest date, and on the same date the later line. So a retry that fails after
# a pass on the same day decides, and sorting the result text never breaks a tie.
newest_row() { # file key-column -> for each key, its newest row (date in column 3)
  awk -F'\t' -v k="$2" 'NR > 1 && $k != "" { if (!($k in d) || $3 >= d[$k]) { d[$k] = $3; row[$k] = $0 } }
    END { for (x in row) print row[x] }' "$1"
}
# Every tool works in every agent the owner uses: the agent matrix has a pass row
# for each agent, dated within 30 days. Columns: env result date revision evidence.
# The revision must be an agentbrew commit, and the evidence a file on this Mac whose
# own line "revamp-agent-check: <env> <revision> pass" binds it to that agent and revision.
# Each agent's evidence file needs one line per tool in data/agent-tools.txt:
#   revamp-tool-check: <agent> <tool> <revision> pass
# An agent marker alone proves no tool works there.
# AGENT_TOOL_LIST (space separated) replaces the file for one call (check_task_hosts).
agent_tools() {
  if [ -n "${AGENT_TOOL_LIST:-}" ]; then tr ' ' '\n' <<<"$AGENT_TOOL_LIST"; return; fi
  grep -vE '^[[:space:]]*(#|$)' "$AGENT_TOOLS" 2>/dev/null
}
tool_results_pass() { # env rev evidence
  local tool
  while read -r tool; do
    awk -v agent="$1" -v tool="$tool" -v rev="$2" '
      $1 == "revamp-tool-check:" && $2 == agent && $3 == tool && $4 == rev { pass=(NF == 5 && $5 == "pass") }
      END { exit !pass }
    ' "$3" || return 1
  done < <(agent_tools)
}
agent_envs_passing() {
  local env n=0 row res d rev ev a
  [ -r "$AGENT_MATRIX" ] || return 1
  [ -n "$(agent_tools)" ] || return 1
  for env in "${AGENT_ENVS[@]}"; do
    row="$(newest_row "$AGENT_MATRIX" 1 | awk -F'\t' -v e="$env" '$1 == e')"
    [ -n "$row" ] || continue
    IFS=$'\t' read -r _ res d rev ev <<<"$row"
    [ "$res" = pass ] && [[ "$rev" =~ ^[0-9a-f]{7,40}$ ]] || continue
    git -C "$AGENTBREW" cat-file -e "$rev^{commit}" 2>/dev/null || continue
    ev="${ev/#\~/$HOME_DIR}"
    [ -f "$ev" ] && grep -qxF "revamp-agent-check: $env $rev pass" "$ev" || continue
    tool_results_pass "$env" "$rev" "$ev" || continue
    a="$(age_days "$d")" || continue
    [[ "$a" =~ ^[0-9]+$ ]] && [ "$a" -le 30 ] && n=$((n + 1))
  done
  echo "$n"
}
story_S22() {
  local n
  [ -r "$AGENT_MATRIX" ] || { red "no agent matrix ($AGENT_MATRIX)"; return; }
  [ "$(head -1 "$AGENT_MATRIX")" = $'env\tresult\tdate\trevision\tevidence' ] || { incomplete "the agent matrix header is wrong"; return; }
  [ -n "$(agent_tools)" ] || { incomplete "no tool list ($AGENT_TOOLS)"; return; }
  n="$(agent_envs_passing)"
  [ "$n" = "${#AGENT_ENVS[@]}" ] || { red "$n of ${#AGENT_ENVS[@]} agents have a newest row that passes, with an agentbrew commit and evidence for that agent, commit and each of $(agent_tools | paste -sd ' ' -), from the last 30 days"; return; }
}

# The agent-config backup restores byte-identical, rehearsed within 30 days. Every
# M6, M7 and M8 deletion waits for it. Receipt columns: target identical date archive
# sha256, one row per attempt, appended in order. The check reads the archive itself:
# it must exist, match its checksum and hold the target. Targets that do not exist on
# this Mac are deferred.
restore_targets_here() {
  local t
  for t in "${RESTORE_TARGETS[@]}"; do [ ! -e "$HOME_DIR/$t" ] || echo "$t"; done
}
restore_rehearsal_age() {
  local t row d oldest=-1 a targets
  [ -r "$RESTORE_RECEIPT" ] || return 1
  targets="$(restore_targets_here)"
  [ -n "$targets" ] || return 1
  while read -r t; do
    row="$( { echo header; cat "$RESTORE_RECEIPT"; } | newest_row /dev/stdin 1 | awk -F'\t' -v t="$t" '$1 == t')"
    [ "$(cut -f2 <<<"$row")" = yes ] || return 1
    restore_archive_holds "$t" "$(cut -f4 <<<"$row")" "$(cut -f5 <<<"$row")" || return 1
    d="$(cut -f3 <<<"$row")"
    a="$(age_days "$d")" && [[ "$a" =~ ^[0-9]+$ ]] || { RESTORE_WHY="the restore receipt for $t has no valid date"; return 1; }
    [ "$a" -gt "$oldest" ] && oldest="$a"
  done <<<"$targets"
  launchd_restore_age >/dev/null || return 1
  a="$(launchd_restore_age)"
  [ "$a" -gt "$oldest" ] && oldest="$a"
  echo "$oldest"
}
# The LaunchAgent restore was rehearsed (restore from the undo tag, then
# launchd_rollback_ok passed) against the snapshot that M7 will compare with.
# Receipt header: date snapshot_sha256 result; the last row decides.
launchd_restore_age() {
  local row d sum res a plan want_plan receipt="$LAUNCHD_RESTORE_RECEIPT" header=$'date\tsnapshot_sha256\tresult'
  schedule_profile_ok || { RESTORE_WHY="the LaunchAgent policy profile is ambiguous"; return 1; }
  if [ "$MAC_PROFILE" = personal ]; then
    plan="$(launchd_restore_plan "$LAUNCHD_SNAPSHOT")" \
      || { RESTORE_WHY="the LaunchAgent restore policy plan could not be built"; return 1; }
    want_plan="$(launchd_policy_hash "$plan")" \
      || { RESTORE_WHY="the LaunchAgent restore policy could not be read"; return 1; }
    receipt="$LAUNCHD_POLICY_RECEIPT"
    header+=$'\tpolicy_sha256'
    [ -r "$receipt" ] || { RESTORE_WHY="the LaunchAgent restore has no policy rehearsal receipt"; return 1; }
  fi
  [ -r "$receipt" ] && [ -r "$LAUNCHD_SNAPSHOT" ] || { RESTORE_WHY="the LaunchAgent restore has not been rehearsed (no $LAUNCHD_RESTORE_RECEIPT or no snapshot)"; return 1; }
  local first
  first="$(head -1 "$receipt")"
  [ "$first" = "$header" ] || { [ "$MAC_PROFILE" = personal ] && [ "$first" = "$header"$'\tdeclared' ]; } \
    || { RESTORE_WHY="the LaunchAgent restore receipt has the wrong header"; return 1; }
  row="$(tail -n +2 "$receipt" | grep . | tail -1)"
  local got_plan
  IFS=$'\t' read -r d sum res got_plan _ <<<"$row"
  [ "$MAC_PROFILE" != personal ] || [ "$got_plan" = "$want_plan" ] \
    || { RESTORE_WHY="the LaunchAgent restore was rehearsed against another policy plan"; return 1; }
  [ "$res" = pass ] || { RESTORE_WHY="the last LaunchAgent restore rehearsal did not pass"; return 1; }
  [ "$sum" = "$(shasum -a 256 "$LAUNCHD_SNAPSHOT" | cut -d' ' -f1)" ] || { RESTORE_WHY="the LaunchAgent restore was rehearsed against another snapshot"; return 1; }
  valid_launchd_snapshot "$LAUNCHD_SNAPSHOT" || { RESTORE_WHY="empty or malformed LaunchAgent snapshot"; return 1; }
  a="$(age_days "$d")" && [[ "$a" =~ ^[0-9]+$ ]] || { RESTORE_WHY="the LaunchAgent restore receipt has no valid date"; return 1; }
  echo "$a"
}
RESTORE_WHY=""
restore_archive_holds() { # target archive sha256 -> 0 when the archive proves the target
  local t="$1" ar="${2/#\~/$HOME_DIR}" sum="$3"
  [ -n "$2" ] && [ -f "$ar" ] || { RESTORE_WHY="no archive for $t"; return 1; }
  [ "$(shasum -a 256 "$ar" | cut -d' ' -f1)" = "$sum" ] || { RESTORE_WHY="the archive for $t does not match its checksum"; return 1; }
  # An archive tar cannot read to the end proves nothing.
  match_from -qE "^(\./)?${t//./\\.}(/|$)" :: tar -tf "$ar" 2>/dev/null \
    || { RESTORE_WHY="$t is not in its archive"; return 1; }
}
story_S23() {
  local a
  [ -n "$(restore_targets_here)" ] || { incomplete "none of ${RESTORE_TARGETS[*]} exists on this Mac"; return; }
  [ -e "$RESTORE_RECEIPT" ] || { red "the agent-config restore has not been rehearsed (no $RESTORE_RECEIPT)"; return; }
  RESTORE_WHY=""; restore_rehearsal_age >/dev/null || true
  [ -z "$RESTORE_WHY" ] || { red "$RESTORE_WHY"; return; }
  a="$(restore_rehearsal_age)" || { red "the newest restore row is not identical = yes for one of: $(restore_targets_here | paste -sd ' ' -)"; return; }
  [ "$a" -le 30 ] || { red "the last full restore rehearsal is $a days old (limit 30)"; return; }
  if [ "$MAC_PROFILE" = personal ]; then
    local revoked
    revoked="$(revoked_launchd_labels)" || return
    launchd_revocations_off "$revoked" || return
    echo "declared LaunchAgent changes accepted by the last rehearsal: $(launchd_accepted_count)"
  fi
}

# ---- careerbrew stories (added 2026-12-09, decisions E1, E2, H1, H2) ----

# A file on the main branch of a GitHub repo. Prints the file and returns 0; returns 1
# when GitHub says it is not there; prints why and returns 2 when gh or the network failed.
gh_main_file() { # repo path
  local out
  out="$(gh api -H 'Accept: application/vnd.github.raw' "repos/$1/contents/$2?ref=main" 2>&1)" && { printf '%s\n' "$out"; return 0; }
  case "$out" in *"HTTP 404"* | *"Not Found"*) return 1 ;; esac
  last_line "$out"; return 2
}

# The owner starts a job search from careerbrew, backed by career-ops. careerbrew's
# config/career-ops.yaml pins career-ops to a full commit SHA (a tag can move), and
# that commit equals or descends from the US-only location fix. GitHub's compare
# API decides the ancestry; a gh or network failure is incomplete.
story_S24() {
  need_cmd gh || return
  local y rc pin up st
  y="$(gh_main_file "$CAREERBREW_GH" config/career-ops.yaml)"; rc=$?
  [ "$rc" -ne 1 ] || { red "careerbrew main has no config/career-ops.yaml, so nothing pins career-ops"; return; }
  [ "$rc" -eq 0 ] || { incomplete "gh could not read config/career-ops.yaml from $CAREERBREW_GH: $y"; return; }
  pin="$(awk '/^commit:/ { v = $2; gsub(/["\047]/, "", v); print v; exit }' <<<"$y")"
  [[ "$pin" =~ ^[0-9a-f]{40}$ ]] || { red "the career-ops pin is not a full commit SHA (commit: ${pin:-none}); a tag or a short SHA can move"; return; }
  up="$(awk '/^upstream:/ { print $2; exit }' <<<"$y" \
    | sed -nE 's#^(https://github\.com/|git@github\.com:)([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$#\2#p' | sed 's/\.git$//')"
  [ -n "$up" ] || { red "config/career-ops.yaml names no GitHub upstream for career-ops"; return; }
  st="$(gh api "repos/$up/compare/$CAREER_OPS_FIX...$pin" --jq .status 2>&1)"; rc=$?
  if [ "$rc" -ne 0 ]; then
    case "$st" in *"HTTP 404"* | *"Not Found"*) red "the pin ${pin:0:8} or the fix ${CAREER_OPS_FIX:0:8} is not a commit of $up"; return ;; esac
    incomplete "gh could not compare the career-ops pin with the fix: $(last_line "$st")"; return
  fi
  case "$st" in
    identical | ahead) return 0 ;;
    behind | diverged) red "the career-ops pin ${pin:0:8} does not include the US-only location fix ${CAREER_OPS_FIX:0:8} (GitHub says: $st)" ;;
    *) incomplete "gh gave no compare status for the career-ops pin: $(last_line "$st")" ;;
  esac
}

# For one host: its newest receipt row (the latest date; on the same date the later
# line). Prints nothing when the host has no row.
worker_newest() { # host
  awk -F'\t' -v h="$1" 'NR > 1 && $2 == h { if (d == "" || $1 >= d) { d = $1; row = $0 } } END { if (row != "") print row }' "$WORKERS"
}
# Why one host is not working on plan tasks now, or nothing when it is.
worker_problem() { # host
  local row d state a
  row="$(worker_newest "$1")"
  [ -n "$row" ] || { echo "$1 has no row"; return; }
  IFS=$'\t' read -r d _ _ state <<<"$row"
  [[ "$d" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] && a="$(age_days "$d")" && [[ "$a" =~ ^[0-9]+$ ]] \
    || { echo "$1 has no valid date on its newest row"; return; }
  [ "$a" -le 2 ] || { echo "$1 last worked $a days ago (limit 2)"; return; }
  case "$state" in working | done) ;; *) echo "$1 is ${state:-in no state} (needs working or done)" ;; esac
}

# The owner has one worker per host on plan tasks: careerbrew main's work-plan skill
# names claude, codex and kimi with a quota rule, and the receipt shows each host's
# newest row working or done within 2 days. Red when any part is red; incomplete
# only when no part is red and one could not be read.
story_S25() {
  local skill rc h p reds="" incs="" miss=""
  if ! command -v gh >/dev/null 2>&1; then
    incs="gh is not installed, so the work-plan skill cannot be read"
  else
    skill="$(gh_main_file "$CAREERBREW_GH" skills/careerbrew-work-plan/SKILL.md)"; rc=$?
    case "$rc" in
      0) for h in "${WORKER_HOSTS[@]}"; do grep -qiw -- "$h" <<<"$skill" || miss="$miss $h"; done
         [ -z "$miss" ] || reds="the work-plan skill does not name:$miss; "
         grep -qiw quota <<<"$skill" || reds="${reds}the work-plan skill has no quota rule; " ;;
      1) reds="careerbrew main has no skills/careerbrew-work-plan/SKILL.md; " ;;
      *) incs="gh could not read the work-plan skill from $CAREERBREW_GH: $skill" ;;
    esac
  fi
  if [ ! -e "$WORKERS" ]; then
    reds="${reds}no worker receipt yet ($WORKERS); "
  elif [ ! -r "$WORKERS" ] || [ "$(head -1 "$WORKERS" 2>/dev/null)" != $'date\thost\ttask\tstate' ]; then
    incs="${incs:+$incs; }the worker receipt cannot be read or its header is not date, host, task, state"
  else
    for h in "${WORKER_HOSTS[@]}"; do
      p="$(worker_problem "$h")"
      [ -z "$p" ] || reds="$reds$p; "
    done
  fi
  [ -z "$reds" ] || { red "${reds%; }${incs:+ (also unreadable: $incs)}"; return; }
  [ -z "$incs" ] || { incomplete "$incs"; return; }
}

# Lines of metrics.sh that read the agent viewer, the Mac dashboard or the board.
# Comments do not count. The names stay here, not in metrics.sh: a line there
# that only names them would count itself.
dashboard_gauge_lines() {
  [ -r "$METRICS_SH" ] || return 1
  awk '!/^[[:space:]]*#/ && /agentsview|mac-dashboard|agent-board/ { n++ } END { print n + 0 }' "$METRICS_SH"
}

# The plan runs on the two dashboards and the board. Red when any part is red;
# incomplete only when no part is red and one could not be read.
story_S26() {
  local n reds="" incs="" read_at age
  if n="$(dashboard_gauge_lines)"; then
    [ "$n" -ge 5 ] || reds="$n dashboard gauge lines in metrics.sh (needs 5); "
  else
    incs="cannot read $METRICS_SH; "
  fi
  dotfiles-mac-dashboard check >/dev/null 2>&1 || incs="${incs}a viewer does not answer (dotfiles-mac-dashboard check); "
  bash "$REVAMP_DIR/metrics.sh" due --days 8 >/dev/null 2>&1 || reds="${reds}the last send of the numbers is over 7 days old; "
  if [ -e "$DAILY_REPORT" ] && ! jq -e . "$DAILY_REPORT" >/dev/null 2>&1; then
    incs="${incs}the daily report receipt is not valid JSON; "
  elif read_at="$(jq -er 'select(.dashboards.open_gaps | type == "number") | .dashboards.read_at | strings' "$DAILY_REPORT" 2>/dev/null)" \
    && age="$(age_hours "$read_at")" && [ "$age" -ge 0 ] && [ "$age" -lt 24 ]; then
    :
  else
    reds="${reds}the daily report has no dashboards block read in the last 24 hours; "
  fi
  if ! grep -q 'board-removed' "$DECISIONS" 2>/dev/null; then
    if ! command -v agent-board >/dev/null 2>&1; then
      incs="${incs}agent-board is not installed; "
    elif ! agent-board status --json 2>/dev/null | jq -e '.status == "on"' >/dev/null 2>&1; then
      reds="${reds}the board is off and decisions.tsv has no board-removed row; "
    fi
  fi
  [ -z "$reds" ] || { red "${reds%; }${incs:+ (also unreadable: ${incs%; })}"; return; }
  [ -z "$incs" ] || { incomplete "${incs%; }"; return; }
}

# 0 open usage gaps. The script itself counts a gap that it cannot read as open.
story_S27() {
  local out total
  out="$(bash "$GAPS_SCRIPT" 2>/dev/null)" || { incomplete "the gap script failed"; return; }
  total="$(awk '$1 == "open_gaps" { print $2 }' <<<"$out")"
  [[ "$total" =~ ^[0-9]+$ ]] || { incomplete "the gap script printed no total"; return; }
  [ "$total" = 0 ] || { red "$total open gaps: $(awk -F'\t' '$2 == "open" { printf "%s%s", s, $1; s = " " }' <<<"$out")"; return; }
}

# The newest skill score record by its ranAt time, as JSON. 1: no record; 2: a
# record cannot be read.
newest_skill_record() {
  local f files=()
  for f in "$SKILL_EVAL_DIR"/*.json; do [ -e "$f" ] && files+=("$f"); done
  [ "${#files[@]}" -gt 0 ] || return 1
  jq -cse 'if all(.[]; type == "object" and (.ranAt | type) == "string") then max_by(.ranAt) else error("no ranAt") end' "${files[@]}" 2>/dev/null || return 2
}

# A person-checked score for 3 skills, at most 35 days old.
story_S28() {
  local r rc age
  r="$(newest_skill_record)"; rc=$?
  [ "$rc" != 1 ] || { red "no saved skill score in $SKILL_EVAL_DIR"; return; }
  [ "$rc" = 0 ] || { incomplete "a skill score record in $SKILL_EVAL_DIR cannot be read"; return; }
  age="$(age_hours "$(jq -r '.ranAt | sub("\\.[0-9]+Z$"; "Z")' <<<"$r")")" || { incomplete "the newest skill score has no readable time"; return; }
  [ "$age" -ge 0 ] && [ "$age" -le $((35 * 24)) ] || { red "the newest skill score is over 35 days old"; return; }
  jq -e '.summary | type == "object" and (.skills | type == "array" and length >= 3)
    and (.repeats_per_case | type == "number" and . >= 3) and (.gain_points | type) == "number"
    and .interval != null and .pass3 != null' <<<"$r" >/dev/null 2>&1 \
    || { red "the newest record has no score for 3 skills with 3 tries, gain, interval and pass^3"; return; }
  jq -e '.grader | type == "object" and .labels_by == "person" and (.labels | type == "number" and . >= 30)
    and (.agreement_pct | type == "number" and . >= 85)' <<<"$r" >/dev/null 2>&1 \
    || { incomplete "the grader is unchecked: it needs 30 labels by a person and 85% agreement"; return; }
}

# "<gain> <reading for the pass line>" of a green S28 record with 60 cases or more.
# Without a low end of the interval above 0, the reading stays under the line of 10.
skill_gain_points() {
  local r
  story_S28 >/dev/null 2>&1 || return 1
  r="$(newest_skill_record)" || return 1
  jq -er 'select([.answers[] | "\(.skill)#\(.id)"] | unique | length >= 60) | .summary.gain_points as $g
    | (.summary.interval | if type == "array" then .[0] elif type == "object" then .low else null end) as $low
    | "\($g) \(if ($low | type) == "number" and $low > 0 then $g else [$g, 9.99] | min end)"' <<<"$r"
}

story_S29() {
  local report n plan reason
  report="$(node "${REVAMP_TOKEN_SCRIPT:-$REVAMP_DIR/token-usage.mjs}" --json 2>/dev/null)" || {
    incomplete "cannot read weekly token use"; return
  }
  reason="$(jq -r '.[0].planReason // empty' <<<"$report" 2>/dev/null)" || reason=""
  case "$reason" in
    "Project counts unavailable."|"Project not known for more than 10% of tokens."|"Project counts disagree with the weekly total.")
      reason=" $reason" ;;
    *) reason="" ;;
  esac
  n="$(jq -er '.[0] | select(.warnings == []) | .tokensPerPR | numbers | select(. >= 0) | ceil' <<<"$report" 2>/dev/null)" || {
    incomplete "weekly evidence missing or stale. Check node revamp/token-usage.mjs$reason"; return
  }
  plan="$(jq -r '.[0].planTokensPerPR | if type == "number" and . >= 0 then ceil else "unknown" end' <<<"$report")"
  if [ "$n" -gt 13000000 ]; then
    red "$n tokens per merged PR in the last week (limit 13000000, plan $plan)$reason"
  else
    echo "$n tokens per merged PR in the last week (plan $plan)$reason"
  fi
}
