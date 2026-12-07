# shellcheck shell=bash disable=SC2034,SC2015,SC2016,SC2154
# SC2034: read by the .bats files. SC2154: bats sets status and output. SC2015: every "a && b || c"
# here has a c that is right whenever a or b fails. SC2016: jq programs.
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
# (render, backup round trip, chezmoi add/forget) run only inside mktemp dirs.
# Every path and command can be pointed at a fixture with REVAMP_* variables,
# which is how tests/acceptance-integrity.bats runs these same functions.

APPS="${REVAMP_APPS:-$HOME/apps}"
HOME_DIR="${REVAMP_HOME:-$HOME}"
AGENTBREW="${REVAMP_AGENTBREW:-$APPS/tooling/agentbrew}"
DOTFILES="${REVAMP_DOTFILES:-$APPS/tooling/dotfiles}"
TASKSMD="${REVAMP_TASKSMD:-$APPS/tooling/tasks.md}"
CAREERBREW="${REVAMP_CAREERBREW:-$APPS/careerbrew}"
TOOL_REPOS=("$AGENTBREW" "$DOTFILES" "$TASKSMD" "$CAREERBREW")
read -r -a GH_REPOS <<<"${REVAMP_GH_REPOS:-fyodoriv/agentbrew fyodoriv/dotfiles fyodoriv/careerbrew tasksmd/tasks.md}"
read -r -a TASKS_APPS <<<"${REVAMP_TASKS_APPS:-comic-studio sidequest cashcast}"
REVAMP_DIR="$(cd "$(dirname "${BATS_TEST_FILENAME:-${BASH_SOURCE[0]}}")/.." && pwd)"
MANIFEST="${REVAMP_MANIFEST:-$REVAMP_DIR/replacements.tsv}"
DECISIONS="${REVAMP_DECISIONS:-$REVAMP_DIR/decisions.tsv}"
GIT_REF="${REVAMP_REF:-origin/HEAD}"
# LaunchAgent state recorded before M7 (the first launcher removal).
LAUNCHD_SNAPSHOT="${REVAMP_LAUNCHD_SNAPSHOT:-$HOME_DIR/.local/state/revamp/launchd-before-M7.tsv}"
# Labels whose plist must keep WatchPaths after the mise move (X08).
read -r -a WATCH_LABELS <<<"${REVAMP_WATCH_LABELS:-com.dotfiles.pmset-drift-watch}"
# App Store ids that dotfiles-mas-upgrade skips today (Xcode, WhatsApp).
read -r -a MAS_EXCLUDED_IDS <<<"${REVAMP_MAS_EXCLUDED_IDS:-497799835 310633997}"
DEFAULTS_JSON="${REVAMP_DEFAULTS_JSON:-$DOTFILES/data/macos-defaults.json}"
# The four upstream contributions named in milestone M14.
M14_CONTRIBUTIONS=(X07 X08 X14 X26)
# Old npm package = Homebrew formula that must work before its notice ships.
NPM_TO_BREW=(
  agentbrew=fyodoriv/tap/agentbrew
  @tasks-md/cli=fyodoriv/tap/tasks-md
  @tasks-md/lint=fyodoriv/tap/tasks-md
  @tasks-md/parser=fyodoriv/tap/tasks-md
  tasks-mcp=fyodoriv/tap/tasks-md
)
MANIFEST_HEADER=$'id\tverdict\trepo\tpath\tcheck\tupstream_pr\tkind\tfallback'

red() { echo "RED: $*" >&2; return 1; }
incomplete() { echo "INCOMPLETE: $*" >&2; return 2; }
missing() { red "$@"; }
last_line() { printf '%s' "${1##*$'\n'}" | cut -c1-120; }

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

scratch() { mktemp -d "${TMPDIR:-/tmp}/revamp.XXXXXX" 2>/dev/null || incomplete "cannot make a scratch folder"; }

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

# Prints MERGED, CLOSED, OPEN or PENDING. Returns 2 when GitHub cannot be read.
contribution_state() {
  case "$1" in
    pending) echo PENDING; return 0 ;;
    https://github.com/*/pull/[0-9]*) ;;
    *) echo "upstream_pr is neither pending nor a PR link: $1"; return 2 ;;
  esac
  command -v gh >/dev/null 2>&1 || { echo "gh is not installed"; return 2; }
  local out state
  out="$(gh pr view "$1" --json state 2>&1)" || { echo "gh could not read $1: $(last_line "$out")"; return 2; }
  state="$(jq -r '.state // empty' <<<"$out" 2>/dev/null)"
  case "$state" in MERGED | CLOSED | OPEN) echo "$state" ;; *) echo "gh gave no PR state for $1"; return 2 ;; esac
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
# the check passes, or when the PR is CLOSED and the row's fallback passes.
row_eval() {
  manifest_ok 2>/dev/null || { echo "replace list missing or malformed"; return 2; }
  local id="$1" line verdict repo path check upstream kind fallback state rc r
  line="$(manifest_row "$id")"
  [ -n "$line" ] || { echo "$id: not in the replace list"; return 1; }
  IFS=$'\t' read -r _ verdict repo path check upstream kind fallback <<<"$line"
  if [ -n "$upstream" ] && [ "$upstream" != "-" ]; then
    state="$(contribution_state "$upstream")"; rc=$?
    [ "$rc" -eq 0 ] || { echo "$id: $state"; return 2; }
    case "$state" in
      PENDING) echo "$id: upstream PR not filed yet"; return 1 ;;
      OPEN) echo "$id: upstream PR still open ($upstream)"; return 1 ;;
      CLOSED) run_check "$id (upstream declined; fallback)" "$fallback"; return ;;
    esac
  fi
  if [ -n "$path" ] && [ "$path" != "-" ] && [ "$repo" != "-" ]; then
    r="$APPS/$repo"
    [ -d "$r" ] && git -C "$r" rev-parse --git-dir >/dev/null 2>&1 \
      || { echo "$id: repo not found: $r"; return 2; }
    ! git -C "$r" ls-files --error-unmatch -- "$path" >/dev/null 2>&1 \
      || { echo "$id: $repo/$path is still tracked"; return 1; }
  fi
  run_check "$id" "$check"
}

# Evaluate several rows; RED or INCOMPLETE summary with one detail line per row.
rows_story() { # label ids...
  local label="$1" id why rc reds="" incs=""
  shift
  for id in "$@"; do
    why="$(row_eval "$id")"; rc=$?
    case "$rc" in
      0) ;;
      2) incs="$incs $id"; echo "  $why" >&2 ;;
      *) reds="$reds $id"; echo "  $why" >&2 ;;
    esac
  done
  [ -z "$incs" ] || { incomplete "$label: cannot check$incs"; return; }
  [ -z "$reds" ] || { red "$label: rows not done:$reds"; return; }
}

# ------------------------------------------------------------ behavior checks
# Each one is called from a replacements.tsv check or fallback cell.

check_git_maintenance() { # X01
  local regs r want got missing="" la="$HOME_DIR/Library/LaunchAgents" plist
  regs="$(git config --global --get-all maintenance.repo 2>/dev/null)" \
    || { red "no repo is registered for git maintenance"; return; }
  for r in "${TOOL_REPOS[@]}"; do
    want="$(cd "$r" 2>/dev/null && pwd -P)" || { incomplete "repo not found: $r"; return; }
    got=0
    while IFS= read -r line; do
      [ "$(cd "$line" 2>/dev/null && pwd -P)" = "$want" ] && got=1
    done <<<"$regs"
    [ "$got" -eq 1 ] || missing="$missing $(basename "$r")"
  done
  [ -z "$missing" ] || { red "not registered for git maintenance:$missing"; return; }
  plist="$la/org.git-scm.git.hourly.plist"
  [ -r "$plist" ] || { red "git maintenance has no scheduler (no $plist)"; return; }
  grep -q 'for-each-repo' "$plist" || { red "the scheduler plist does not run git for-each-repo"; return; }
  [ ! -e "$la/com.dotfiles.git-maintain.plist" ] || { red "the old git-maintain LaunchAgent is still installed"; return; }
}

check_skill_folders() { # X02, X03
  compgen -G "$TASKSMD/skills/*/SKILL.md" >/dev/null || { red "tasks.md has no plain skill folders (skills/*/SKILL.md)"; return; }
}

check_skills_call_gh() { # X04
  check_skill_folders || return
  grep -rqs 'gh issue' "$TASKSMD/skills" || { red "tasks.md skills do not call gh issue"; return; }
}

check_issue_body_lint() { # X06
  compgen -G "$TASKSMD/.github/ISSUE_TEMPLATE/*.yml" >/dev/null || { red "tasks.md has no Issue Forms"; return; }
  command -v tasks-md >/dev/null 2>&1 || { red "no native tasks-md"; return; }
  local t
  t="$(scratch)" || return
  printf '### Hypothesis\n\nfaster\n\n### Measurement\n\nbench\n\n### Success\n\n10ms\n\n### Pivot\n\n30ms\n\n### Anchor\n\nPR 1\n' >"$t/good.md"
  printf '### Hypothesis\n\nfaster\n\n### Measurement\n\n_No response_\n\n### Success\n\n10ms\n\n### Pivot\n\n30ms\n\n### Anchor\n\nPR 1\n' >"$t/bad.md"
  tasks-md check-issue "$t/good.md" >/dev/null 2>&1 || { red "tasks-md check-issue rejected a complete issue body"; return; }
  ! tasks-md check-issue "$t/bad.md" >/dev/null 2>&1 || { red "tasks-md check-issue accepted a blank Measurement"; return; }
}

check_rulesync_render() { # X07: render into staging, never touch hand edits
  command -v rulesync >/dev/null 2>&1 || { red "rulesync is not installed"; return; }
  local t marker
  t="$(scratch)" || return; marker="revamp-render-fixture-$RANDOM"
  mkdir -p "$t/proj/.rulesync/rules" "$t/home/.claude"
  printf -- '---\nroot: true\ntargets: ["*"]\n---\n%s\n' "$marker" >"$t/proj/.rulesync/rules/overview.md"
  printf 'hand edit\n' >"$t/home/.claude/CLAUDE.md"; cp "$t/home/.claude/CLAUDE.md" "$t/hand-before"
  (cd "$t/proj" && HOME="$t/home" rulesync generate --targets claudecode --features rules >/dev/null 2>&1) \
    || { red "rulesync generate failed on a one-rule fixture"; return; }
  grep -rqs --exclude-dir=.rulesync "$marker" "$t/proj" || { red "rulesync rendered no rule file"; return; }
  cmp -s "$t/hand-before" "$t/home/.claude/CLAUDE.md" || { red "rulesync changed a hand-edited file outside staging"; return; }
}

check_watchpaths() { # X08: mise runs, and the rendered LaunchAgents keep their triggers
  command -v mise >/dev/null 2>&1 && mise --version >/dev/null 2>&1 || { red "mise is missing or does not run"; return; }
  check_watchpaths_kept
}

check_watchpaths_kept() { # plists keep WatchPaths, jobs load, disabled jobs stay disabled
  local la="$HOME_DIR/Library/LaunchAgents" label plist uid
  uid="$(id -u)"
  for label in "${WATCH_LABELS[@]}"; do
    plist="$la/$label.plist"
    [ -r "$plist" ] || { red "$label: no rendered plist"; return; }
    plutil -extract WatchPaths json -o - "$plist" 2>/dev/null | grep -q '"' \
      || { red "$label: rendered plist lost WatchPaths"; return; }
    launchctl print "gui/$uid/$label" >/dev/null 2>&1 || { red "$label is not loaded"; return; }
  done
  launchd_disabled_kept || return
}

check_enrollment_choice() { # X10: owner question Q2
  case "$(decision Q2)" in
    a)
      local f
      for f in bin/dotfiles-add bin/dotfiles-unmanage; do
        ! git -C "$DOTFILES" ls-files --error-unmatch -- "$f" >/dev/null 2>&1 \
          || { red "Q2 is copies, but $f is still tracked"; return; }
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

chezmoi_tmp() { # dir -> prints nothing; sets CZ array for an isolated chezmoi
  mkdir -p "$1/src" "$1/dst/home" "$1/cfg"; : >"$1/cfg/chezmoi.toml"
  CZ=(chezmoi --config "$1/cfg/chezmoi.toml" --persistent-state "$1/cfg/state.boltdb" --source "$1/src" --destination "$1/dst/home" --no-tty)
}

check_chezmoi_add_forget() {
  command -v chezmoi >/dev/null 2>&1 || { red "chezmoi is not installed"; return; }
  local t
  t="$(scratch)" || return; chezmoi_tmp "$t"
  echo keep >"$t/dst/home/.revamp-fixture"
  HOME="$t/dst/home" "${CZ[@]}" add "$t/dst/home/.revamp-fixture" >/dev/null 2>&1 || { red "chezmoi add failed"; return; }
  [ -f "$t/src/dot_revamp-fixture" ] || { red "chezmoi add made no source copy"; return; }
  [ ! -L "$t/dst/home/.revamp-fixture" ] || { red "chezmoi add left a link, not a copy"; return; }
  HOME="$t/dst/home" "${CZ[@]}" forget --force "$t/dst/home/.revamp-fixture" >/dev/null 2>&1 || { red "chezmoi forget failed"; return; }
  [ ! -e "$t/src/dot_revamp-fixture" ] || { red "chezmoi forget kept the source copy"; return; }
  [ -f "$t/dst/home/.revamp-fixture" ] || { red "chezmoi forget removed the live file"; return; }
}

check_chezmoi_verify_drift() { # X17
  command -v chezmoi >/dev/null 2>&1 || { red "chezmoi is not installed"; return; }
  local t
  t="$(scratch)" || return; chezmoi_tmp "$t"
  echo a >"$t/src/dot_revamp-drift"
  HOME="$t/dst/home" "${CZ[@]}" apply >/dev/null 2>&1 || { red "chezmoi apply failed in a scratch tree"; return; }
  HOME="$t/dst/home" "${CZ[@]}" verify >/dev/null 2>&1 || { red "chezmoi verify failed on a clean tree"; return; }
  echo b >"$t/dst/home/.revamp-drift"
  ! HOME="$t/dst/home" "${CZ[@]}" verify >/dev/null 2>&1 || { red "chezmoi verify missed a changed file"; return; }
}

check_restic_roundtrip() { # X09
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

check_careerbrew_uses_restic() {
  grep -rqs --include='*.rs' 'restic' "$CAREERBREW/crates" || { red "careerbrew Rust code does not call restic"; return; }
}

check_commit_msg_hook() { # X11
  local h="$DOTFILES/git-hooks/commit-msg" t
  [ -x "$h" ] || { red "no commit-msg hook"; return; }
  grep -q commitlint "$h" || { red "commit-msg hook does not call commitlint"; return; }
  t="$(scratch)" || return; printf 'bad subject\n' >"$t/bad"; printf 'feat: add revamp fixture\n' >"$t/good"
  ! (cd "$t" && "$h" "$t/bad") >/dev/null 2>&1 || { red "commit-msg hook accepted a bad subject"; return; }
  (cd "$t" && "$h" "$t/good") >/dev/null 2>&1 || { red "commit-msg hook rejected a good subject"; return; }
}

check_defaults_applied() { # X13: managed preferences still hold after the move
  [ -r "$DEFAULTS_JSON" ] || { incomplete "managed defaults list not readable: $DEFAULTS_JSON"; return; }
  command -v defaults >/dev/null 2>&1 || { incomplete "defaults is not available"; return; }
  local d k ty v got n=0 bad=0 first=""
  while IFS=$'\t' read -r d k ty v; do
    n=$((n + 1))
    got="$(defaults read "$d" "$k" 2>/dev/null)" || got="<absent>"
    if [ "$ty" = bool ]; then case "$v" in true) v=1 ;; false) v=0 ;; esac; fi
    [ "$got" = "$v" ] || { bad=$((bad + 1)); [ -n "$first" ] || first="$d $k"; }
  done < <(jq -r '.[] | select(.type == "bool" or .type == "int" or .type == "string")
      | select((.currenthost // false | not) and (.expand_vars // false | not))
      | [.domain, .key, .type, (.value | tostring)] | @tsv' "$DEFAULTS_JSON")
  [ "$n" -gt 0 ] || { incomplete "managed defaults list has no plain entries"; return; }
  [ "$bad" -eq 0 ] || { red "$bad of $n managed defaults differ (first: $first)"; return; }
}

check_mas_exclusions() { # X14: topgrade's own mas step skips the same ids
  local cfg="$HOME_DIR/.config/topgrade.toml" body id
  [ -r "$cfg" ] || { red "no topgrade config at $cfg"; return; }
  body="$(grep -v '^[[:space:]]*#' "$cfg")"
  for id in "${MAS_EXCLUDED_IDS[@]}"; do
    grep -q "$id" <<<"$body" || { red "topgrade config does not exclude App Store id $id"; return; }
  done
  ! grep -q 'dotfiles-mas-upgrade' <<<"$body" || { red "topgrade still calls dotfiles-mas-upgrade"; return; }
}

check_mas_script_keeps_ids() { # X14 fallback: our script stays and still skips the ids
  local s="$DOTFILES/bin/dotfiles-mas-upgrade" id
  [ -x "$s" ] || { red "dotfiles-mas-upgrade is gone"; return; }
  for id in "${MAS_EXCLUDED_IDS[@]}"; do
    grep -q "$id" "$s" || { red "dotfiles-mas-upgrade no longer skips $id"; return; }
  done
}

check_ollama_owner() { # X15, S14: the app owns the port and answers as Ollama
  local out pid ppid c1 c2 app=/Applications/Ollama.app/Contents/MacOS/Ollama
  out="$(curl -fsS --max-time 3 http://127.0.0.1:11434/api/version 2>&1)" \
    || { red "Ollama API does not answer on 11434"; return; }
  jq -e '.version | type == "string" and length > 0' <<<"$out" >/dev/null 2>&1 \
    || { red "port 11434 answers, but not as Ollama: $(last_line "$out")"; return; }
  pid="$(lsof -nP -a -iTCP:11434 -sTCP:LISTEN -t 2>/dev/null | head -1)"
  [ -n "$pid" ] || { incomplete "lsof shows no listener on 11434 (no rights to see it?)"; return; }
  ppid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')"
  c1="$(ps -ww -o comm= -p "$pid" 2>/dev/null)"
  c2="$( [ -n "$ppid" ] && ps -ww -o comm= -p "$ppid" 2>/dev/null)"
  [ "$c1" = "$app" ] || [ "$c2" = "$app" ] || { red "port 11434 is owned by ${c1:-pid $pid}, not the Ollama app"; return; }
}

check_brewfiles() { # X18
  local f n=0
  command -v brew >/dev/null 2>&1 || { incomplete "brew is not installed"; return; }
  for f in "$DOTFILES"/Brewfile.*; do
    [ -e "$f" ] || continue
    n=$((n + 1))
    brew bundle list --all --file="$f" >/dev/null 2>&1 || { red "brew bundle cannot read $(basename "$f")"; return; }
  done
  [ "$n" -gt 0 ] || { red "no Brewfile per profile in dotfiles"; return; }
}

# ------------------------------------------------ LaunchAgent state and rollback

# label<TAB>plist present|absent<TAB>loaded|unloaded<TAB>disabled|enabled|default<TAB>args
launchd_state() {
  local uid la dis label plist loaded state args
  uid="$(id -u)"; la="$HOME_DIR/Library/LaunchAgents"
  dis="$(launchctl print-disabled "gui/$uid" 2>/dev/null)" || return 2
  for label in "$@"; do
    plist=absent; args=-
    if [ -e "$la/$label.plist" ]; then
      plist=present
      args="$(plutil -extract ProgramArguments json -o - "$la/$label.plist" 2>/dev/null | tr -d '\n')" || args=-
    fi
    launchctl print "gui/$uid/$label" >/dev/null 2>&1 && loaded=loaded || loaded=unloaded
    state="$(awk -v l="\"$label\"" '$1 == l { print $3 }' <<<"$dis")"
    case "$state" in disabled | true) state=disabled ;; enabled | false) state=enabled ;; *) state=default ;; esac
    printf '%s\t%s\t%s\t%s\t%s\n' "$label" "$plist" "$loaded" "$state" "${args:--}"
  done
}

# Rollback passes when the current state of every recorded label equals the snapshot.
launchd_rollback_ok() { # snapshot
  [ -r "$1" ] || { incomplete "no LaunchAgent snapshot at $1"; return; }
  local now labels
  labels="$(cut -f1 "$1")"
  # shellcheck disable=SC2086  # one label per word
  now="$(launchd_state $labels)" || { incomplete "launchctl print-disabled failed"; return; }
  diff -u "$1" - <<<"$now" >&2 || { red "LaunchAgent state differs from the snapshot"; return; }
}

# Forward check: no job that was disabled before M7 is enabled now.
launchd_disabled_kept() {
  [ -r "$LAUNCHD_SNAPSHOT" ] || { incomplete "no LaunchAgent snapshot from before M7 at $LAUNCHD_SNAPSHOT"; return; }
  local label now
  while IFS=$'\t' read -r label _ _ state _; do
    [ "$state" = disabled ] || continue
    now="$(launchd_state "$label" | cut -f4)" || { incomplete "launchctl print-disabled failed"; return; }
    [ "$now" = disabled ] || { red "$label was disabled before M7 and is $now now"; return; }
  done <"$LAUNCHD_SNAPSHOT"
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
}

upkeep_json() {
  command -v upkeep-report >/dev/null 2>&1 || { red "no upkeep-report command"; return; }
  local out
  out="$(upkeep-report --json 2>&1)" || { red "upkeep-report --json failed: $(last_line "$out")"; return; }
  jq -e 'type == "object" and (.weeks | type == "array")' >/dev/null 2>&1 <<<"$out" \
    || { red "upkeep-report --json gave no weeks list"; return; }
  printf '%s\n' "$out"
}

# One problem per line: missing or non-number column, negative count, wrong
# self_made, or a week marked incomplete.
WEEK_PROBLEMS_JQ='[.weeks | to_entries[] | .key as $i | .value as $w | ($w.week // "week #\($i + 1)") as $id
  | ( (["gross", "bot", "revamp", "self_made"][] as $f
        | if ($w[$f] | type) != "number" then "\($id) has no number for \($f)"
          elif $w[$f] < 0 then "\($id) has a negative \($f)" else empty end),
      (if ([$w.gross, $w.bot, $w.revamp, $w.self_made] | all(type == "number"))
          and ($w.self_made != $w.gross - $w.bot - $w.revamp)
       then "\($id) self_made is not gross - bot - revamp" else empty end),
      (if $w.complete == false then "\($id) is marked incomplete" else empty end) )] | .[]'

story_S03() {
  local out n bad
  out="$(upkeep_json)" || return
  n="$(jq '.weeks | length' <<<"$out")"
  [ "$n" -ge 8 ] || { red "report has $n weeks; it needs 8"; return; }
  bad="$(jq -r "$WEEK_PROBLEMS_JQ" <<<"$out" | head -3 | paste -sd ';' -)"
  [ -z "$bad" ] || { red "report weeks are incomplete or invalid: $bad"; return; }
}

# The 75% target counts net upkeep = gross - bot. Revamp and adoption work stay
# in the count: they are upkeep the owner pays for. self_made is recomputed.
story_S04() {
  local out bad nums base now self rev nb nc
  out="$(upkeep_json)" || return
  bad="$(jq -r "$WEEK_PROBLEMS_JQ" <<<"$out" | head -3 | paste -sd ';' -)"
  [ -z "$bad" ] || { red "report weeks are incomplete or invalid: $bad"; return; }
  nums="$(jq -r '[.weeks[] | select(.baseline == true)] as $b
    | [.weeks[] | select(.baseline != true)] | .[-4:] as $c
    | [($b | length), ($c | length),
       ([$b[] | .gross - .bot] | add // 0) / 2,
       ([$c[] | .gross - .bot] | add // 0),
       ([$c[] | .gross - .bot - .revamp] | add // 0),
       ([$c[] | .revamp] | add // 0)] | @tsv' <<<"$out")"
  IFS=$'\t' read -r nb nc base now self rev <<<"$nums"
  [ "$nb" = 8 ] || { red "report has $nb baseline weeks; it needs 8"; return; }
  [ "$nc" = 4 ] || { red "report has $nc weeks after the baseline; it needs 4"; return; }
  awk -v n="$now" -v b="$base" 'BEGIN { exit !(b > 0 && n <= b * 0.25) }' \
    || { red "$(awk -v n="$now" -v b="$base" -v s="$self" -v r="$rev" 'BEGIN {
        printf "net upkeep cut %d%% (last 4 weeks %g = self-made %g + revamp %g, baseline %g per 4 weeks); target 75%%", (b > 0 ? int((1 - n / b) * 100 + 0.5) : 0), n, s, r, b }')"; return; }
}

judges_8plus() { # one PR body on one line -> number of distinct judges with score 8-10
  grep -oiE 'judge:[[:space:]]*[A-Za-z0-9_.@-]+[[:space:]|,;]*score:[[:space:]]*[0-9]+' <<<"$1" \
    | sed -E 's/^[^:]*:[[:space:]]*([^[:space:]|,;]+).*:[[:space:]]*([0-9]+)$/\1 \2/' \
    | awk '$2 >= 8 && $2 <= 10 { k = tolower($1); if (!(k in s)) { s[k] = 1; n++ } } END { print n + 0 }'
}

story_S05() {
  need_cmd gh || return
  local repo json since num body total=0 bad=0
  since="$(date -v-14d +%F)"
  for repo in "${GH_REPOS[@]}"; do
    json="$(gh pr list -R "$repo" --state merged --limit 200 --search "merged:>=$since" --json number,body 2>&1)" \
      || { incomplete "gh could not list merged PRs in $repo: $(last_line "$json")"; return; }
    jq -e 'type == "array"' >/dev/null 2>&1 <<<"$json" || { incomplete "gh gave no PR list for $repo"; return; }
    while IFS=$'\t' read -r num body; do
      [ -n "$num" ] || continue
      total=$((total + 1))
      grep -qiE '(closes|fixes|resolves) +([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)?#[0-9]+' <<<"$body" \
        || { echo "  $repo#$num: no Closes #N" >&2; bad=$((bad + 1)); }
      [ "$(judges_8plus "$body")" -ge 2 ] \
        || { echo "  $repo#$num: fewer than two distinct judges scored 8+" >&2; bad=$((bad + 1)); }
    done < <(jq -r '.[] | [.number, ((.body // "") | gsub("[\r\n\t]+"; " "))] | @tsv' <<<"$json")
  done
  [ "$total" -gt 0 ] || { incomplete "no PR merged in 14 days in ${GH_REPOS[*]}; nothing to check"; return; }
  [ "$bad" -eq 0 ] || { red "$bad problems in $total recently merged PRs"; return; }
}

# Each line: "#N Field" for an open tasks.md issue whose field is missing or blank.
FIELDS_JQ='def has($f):
    test("(?m)^[ \\t>*-]*\\*{0,2}" + $f + "\\*{0,2}[ \\t]*:[ \\t]*\\*{0,2}[ \\t]*[^ \\t\\r\\n*_]")
    or test("(?m)^[ \\t>*-]*\\*{0,2}" + $f + ":\\*{0,2}[ \\t]*[^ \\t\\r\\n*_]")
    or test("(?m)^#{1,6}[ \\t]*" + $f + "[ \\t]*\\r?\\n([ \\t]*\\r?\\n)*[ \\t]*[^#\\s_]");
  .[] | (.body // "") as $b | ["Hypothesis", "Measurement", "Success", "Pivot", "Anchor"][] as $f
  | select(($b | has($f)) | not) | "#\(.number) \($f)"'

story_S06() {
  local r repo json bad="" tracked=""
  for r in "${TOOL_REPOS[@]}"; do
    need_repo "$r" || return
    ! git -C "$r" ls-files --error-unmatch TASKS.md >/dev/null 2>&1 || tracked="$tracked $(basename "$r")"
  done
  [ -z "$tracked" ] || { red "still tracks TASKS.md:$tracked"; return; }
  need_cmd gh || return
  for repo in "${GH_REPOS[@]}"; do
    json="$(gh issue list -R "$repo" --label tasks.md --state open --limit 200 --json number,body 2>&1)" \
      || { incomplete "gh could not list tasks.md issues in $repo: $(last_line "$json")"; return; }
    jq -e 'type == "array"' >/dev/null 2>&1 <<<"$json" || { incomplete "gh gave no issue list for $repo"; return; }
    bad="$bad$(jq -r "$FIELDS_JQ" <<<"$json" | awk -v r="$repo" '{ print " " r $1 "(" $2 ")" }' | sort -u | tr -d '\n')"
  done
  [ -z "$bad" ] || { red "$(wc -w <<<"$bad" | tr -d ' ') blank or missing fields in open tasks.md issues, first:$(cut -d' ' -f1-4 <<<"$bad")"; return; }
  command -v tasks-md >/dev/null 2>&1 || { red "no native tasks-md check for issue bodies"; return; }
}

story_S07() {
  need_cmd rg || return
  local app r rc
  for app in "${TASKS_APPS[@]}"; do
    r="$APPS/$app"
    need_repo "$r" || return
    [ -f "$r/TASKS.md" ] || continue # this app moved to issues
    rg -q --hidden -g '!node_modules' -g '!.git' -g '!TASKS.md' -g '!*lock*' '@tasks-md/|tasks-mcp|npx +tasks-md' "$r"; rc=$?
    case "$rc" in
      0) red "$app still calls the npm tasks.md packages"; return ;;
      1) ;;
      *) incomplete "rg could not search $app"; return ;;
    esac
    rg -q --hidden -g '!node_modules' -g '!.git' -g '!TASKS.md' 'tasks-md +lint' "$r" \
      || { red "$app does not call tasks-md lint in its checks"; return; }
    command -v tasks-md >/dev/null 2>&1 || { red "no native tasks-md on PATH"; return; }
    (cd "$r" && tasks-md lint TASKS.md >/dev/null 2>&1) || { red "tasks-md lint fails in $app"; return; }
  done
}

is_native_exe() { [ -n "$1" ] && file -L "$1" 2>/dev/null | grep -qE 'Mach-O.*executable'; }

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

story_S10() {
  local cfg="$HOME_DIR/.claude/settings.json" cmds total other out ms
  [ -r "$cfg" ] || { incomplete "cannot read $cfg"; return; }
  cmds="$(jq -r '.hooks // {} | to_entries[] | .value[] | .hooks[]? | .command // empty' "$cfg" 2>&1)" \
    || { red "Claude hook settings cannot be parsed: $(last_line "$cmds")"; return; }
  total="$(grep -c . <<<"$cmds")"
  [ "$total" -gt 0 ] || { red "no Claude hook commands found"; return; }
  other="$(grep -vc 'agentbrew-hook' <<<"$cmds")"
  [ "$other" -eq 0 ] || { red "$other of $total Claude hook commands do not run agentbrew-hook"; return; }
  command -v agentbrew-hook >/dev/null 2>&1 || { red "agentbrew-hook is not on PATH"; return; }
  out="$(agentbrew-hook bench --fixtures --json 2>&1)" || { red "agentbrew-hook bench failed: $(last_line "$out")"; return; }
  ms="$(jq -r '.median_ms | numbers' <<<"$out" 2>/dev/null)"
  [ -n "$ms" ] || { red "agentbrew-hook bench gave no median_ms"; return; }
  awk -v m="$ms" 'BEGIN { exit !(m < 10) }' || { red "hook median is $ms ms; budget is 10 ms"; return; }
}

aider_reads_agents_md() {
  [ -r "$1" ] || return 1
  awk '
    /^[[:space:]]*#/ { next }
    { sub(/[[:space:]]+#.*/, "") }
    /^read:/ { inread = 1; v = $0; sub(/^read:[[:space:]]*/, "", v); if (v ~ /AGENTS\.md/) found = 1; next }
    inread && /^[[:space:]]+-/ { if ($0 ~ /AGENTS\.md/) found = 1; next }
    /^[^[:space:]]/ { inread = 0 }
    END { exit !found }' "$1"
}

story_S11() {
  local src="$HOME_DIR/.claude/skills" s n=0 gaps=0 name d
  [ -d "$src" ] && [ -r "$src" ] || { incomplete "cannot read $src"; return; }
  for s in "$src"/*/; do
    [ -e "$s/SKILL.md" ] || continue
    n=$((n + 1)); name="$(basename "$s")"
    for d in "$HOME_DIR/.codex/skills" "$HOME_DIR/.config/opencode/skills" "$HOME_DIR/.agents/skills"; do
      [ -e "$d/$name/SKILL.md" ] || gaps=$((gaps + 1))
    done
  done
  [ "$n" -gt 0 ] || { red "no skills in $src"; return; }
  [ "$gaps" -eq 0 ] || { red "$gaps skill copies missing across agents"; return; }
  aider_reads_agents_md "$HOME_DIR/.aider.conf.yml" || { red "$HOME_DIR/.aider.conf.yml has no read: entry for AGENTS.md"; return; }
}

story_S12() { rows_story "Rulesync render-only (X07)" X07; }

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

story_S16() {
  need_repo "$CAREERBREW" || return
  local files f pass fail
  files="$(git -C "$CAREERBREW" ls-files 2>&1)" || { incomplete "git ls-files failed in careerbrew"; return; }
  f="$(grep -iE 'job-?search.*parity|parity.*job-?search' <<<"$files" | head -1)"
  [ -n "$f" ] || { red "careerbrew has no job-search parity record"; return; }
  [ -r "$CAREERBREW/$f" ] || { incomplete "parity record $f is tracked but not readable"; return; }
  fail="$(grep -ciE '\|[[:space:]]*fail[[:space:]]*\|' "$CAREERBREW/$f")"
  pass="$(grep -ciE '\|[[:space:]]*pass[[:space:]]*\|' "$CAREERBREW/$f")"
  [ "$fail" -eq 0 ] || { red "parity record $f has $fail fail rows"; return; }
  [ "$pass" -gt 0 ] || { red "parity record $f has no pass rows"; return; }
}

# Every row that needs an upstream change: landed (MERGED), or declined (CLOSED)
# with a working fallback. Pending and open PRs are red.
story_S17() {
  manifest_ok || return
  local id line upstream fallback state rc why landed="" declined="" reds="" incs=""
  for id in "${M14_CONTRIBUTIONS[@]}"; do
    line="$(manifest_row "$id")"
    upstream="$(cut -f6 <<<"$line")"
    [ -n "$upstream" ] && [ "$upstream" != "-" ] || { red "M14 contribution $id is not tracked in the replace list"; return; }
  done
  while IFS=$'\t' read -r id _ _ _ _ upstream _ fallback; do
    [ -n "$upstream" ] && [ "$upstream" != "-" ] || continue
    state="$(contribution_state "$upstream")"; rc=$?
    [ "$rc" -eq 0 ] || { incs="$incs $id"; echo "  $id: $state" >&2; continue; }
    case "$state" in
      MERGED) landed="$landed $id" ;;
      CLOSED)
        why="$(run_check "$id fallback" "$fallback")"; rc=$?
        case "$rc" in
          0) declined="$declined $id" ;;
          2) incs="$incs $id"; echo "  $why" >&2 ;;
          *) reds="$reds $id"; echo "  $id: upstream declined and fallback fails: $why" >&2 ;;
        esac ;;
      PENDING) reds="$reds $id"; echo "  $id: upstream PR not filed yet" >&2 ;;
      *) reds="$reds $id"; echo "  $id: upstream PR still open" >&2 ;;
    esac
  done < <(tail -n +2 "$MANIFEST")
  echo "landed:${landed:- none}; declined with a working fallback:${declined:- none}"
  [ -z "$incs" ] || { incomplete "cannot read upstream state for$incs"; return; }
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

story_S19() {
  local r files n
  for r in "$AGENTBREW" "$DOTFILES"; do
    need_repo "$r" || return
    files="$(git -C "$r" ls-files 'docs/plans/*' 2>&1)" || { incomplete "git ls-files failed in $(basename "$r")"; return; }
    n="$(grep -c . <<<"$files")"
    [ "$n" -eq 0 ] || { red "$(basename "$r") still tracks $n files in docs/plans"; return; }
  done
}
