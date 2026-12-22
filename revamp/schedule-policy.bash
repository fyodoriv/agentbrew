# shellcheck shell=bash disable=SC2034
# Sourced by the acceptance helpers after the local settings are loaded.
MAC_PROFILE="${REVAMP_MAC_PROFILE:-}"
LAUNCHD_POLICY="${REVAMP_LAUNCHD_POLICY:-$HOME_DIR/.local/state/revamp/launchd-policy-2026-12-20.tsv}"
GIT_MAINTENANCE_RECEIPT="${REVAMP_GIT_MAINTENANCE_RECEIPT:-$HOME_DIR/.local/state/revamp/git-maintenance.tsv}"
LAUNCHD_POLICY_RECEIPT="${REVAMP_LAUNCHD_POLICY_RECEIPT:-$HOME_DIR/.local/state/revamp/launchd-restore-policy.tsv}"
# Job changes since the before-M7 snapshot that a person or a merged change declared.
LAUNCHD_CHANGES="${REVAMP_LAUNCHD_CHANGES:-$HOME_DIR/.local/state/revamp/launchd-changes-since-M7.tsv}"
PERSONAL_POLICY_DATE=2026-12-20
GIT_TIMER_LABELS=(org.git-scm.git.hourly org.git-scm.git.daily org.git-scm.git.weekly com.dotfiles.git-maintain)

schedule_profile_ok() {
  [ -z "$REVAMP_SETTINGS_ERROR" ] || { incomplete "$REVAMP_SETTINGS_ERROR"; return; }
  if [ "$MAC_PROFILE" != personal ] && { [ -e "$LAUNCHD_POLICY" ] || [ -L "$LAUNCHD_POLICY" ]; }; then
    incomplete "set REVAMP_MAC_PROFILE=personal for the local schedule policy"
    return
  fi
  return 0
}

git_timers_off() {
  local label rc la="$HOME_DIR/Library/LaunchAgents"
  for label in "${GIT_TIMER_LABELS[@]}"; do
    if [ -e "$la/$label.plist" ] || [ -L "$la/$label.plist" ]; then
      red "independent Git maintenance timer $label is installed"
      return
    fi
    launchd_loaded "$label"; rc=$?
    case "$rc" in
      1) ;;
      0) red "independent Git maintenance timer $label is loaded"; return ;;
      *) incomplete "launchctl cannot read $label"; return ;;
    esac
  done
}

check_personal_git_maintenance() {
  git_timers_off || return
  local start week=604800 lower older required=1
  start="$(jq -nr --arg date "$PERSONAL_POLICY_DATE" '$date + "T00:00:00Z" | fromdateiso8601')" \
    || { incomplete "cannot read the personal schedule policy date"; return; }
  [ "$STORY_NOW" -ge "$start" ] || { incomplete "the personal schedule policy has not started"; return; }
  lower=$((STORY_NOW - week))
  [ "$lower" -ge "$start" ] || lower=$((start - 1))
  older=$((STORY_NOW - 2 * week))
  [ "$older" -lt "$start" ] || required=2
  [ -r "$GIT_MAINTENANCE_RECEIPT" ] \
    || { red "no local-only maintenance pass receipt"; return; }
  awk -F '\t' -v now="$STORY_NOW" -v start="$start" -v lower="$lower" \
    -v older="$older" -v required="$required" '
    NR == 1 { if ($0 != "completed_epoch\tmode") bad = 1; next }
    NF != 2 || $1 !~ /^[0-9]+$/ || $2 != "local-only" { bad = 1; next }
    $1 >= start && $1 <= now {
      if ($1 > lower) recent = 1
      else if ($1 > older || $1 == start) prior = 1
    }
    END {
      if (NR == 0 || bad) exit 2
      if (!recent || (required == 2 && !prior)) exit 1
    }' "$GIT_MAINTENANCE_RECEIPT"
  case "$?" in
    0) ;;
    1) red "no local-only maintenance pass in at least one of the last $required eligible seven-day intervals" ;;
    *) incomplete "the local-only maintenance receipt cannot be read or is malformed" ;;
  esac
}

# The dated delta records the eight retired jobs. Expand opt-outs through the
# concrete label mappings before using them in a restore or handover.
revoked_launchd_labels() {
  local labels old
  [ -f "$LAUNCHD_POLICY" ] && [ -r "$LAUNCHD_POLICY" ] \
    || { incomplete "no dated LaunchAgent policy delta at $LAUNCHD_POLICY"; return; }
  labels="$(awk -F '\t' -v date="$PERSONAL_POLICY_DATE" '
    NR == 1 { if ($0 != "date\tlabel") bad = 1; next }
    NF != 2 || $1 != date || $2 !~ /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/ || seen[$2]++ { bad = 1; next }
    { print $2 }
    END { if (NR != 9 || bad) exit 1 }
  ' "$LAUNCHD_POLICY")" || { incomplete "the LaunchAgent policy delta needs eight unique labels dated $PERSONAL_POLICY_DATE"; return; }
  [ -f "$LABEL_MAP" ] && [ -r "$LABEL_MAP" ] \
    || { incomplete "no LaunchAgent label map at $LABEL_MAP"; return; }
  labels="$(awk -F '\t' -v revoked="${labels//$'\n'/ }" -v timers="${GIT_TIMER_LABELS[*]}" '
    BEGIN {
      n = split(revoked, ls, " ")
      for (i = 1; i <= n; i++) off[ls[i]] = 1
      n = split(timers, ls, " ")
      for (i = 1; i <= n; i++) off[ls[i]] = 1
    }
    NR == 1 {
      if ($0 != "old_label\tnew_label\twatch_paths\tprogram_arguments") bad = 1
      next
    }
    NF != 4 || $1 !~ /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/ || seen[$1]++ ||
      ($2 != "pending" && ($2 !~ /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/ || $1 == $2)) { bad = 1; next }
    $2 != "pending" { replacements[$1] = $2 }
    $1 == "com.dotfiles.pmset-drift-watch" && $2 == "pending" { pending_watcher = 1 }
    END {
      if (NR < 2 || bad) exit 1
      do {
        changed = 0
        for (old in replacements) {
          new = replacements[old]
          if ((old in off) && !(new in off)) { off[new] = 1; changed = 1 }
        }
      } while (changed)
      if (pending_watcher && ("com.dotfiles.pmset-drift-watch" in off)) exit 1
      for (label in off) print label
    }
  ' "$LABEL_MAP")" || { incomplete "the policy needs a valid label map and must keep the pending power watcher"; return; }
  for old in com.agentbrew.mcp-memory com.agentbrew.mcp-memory-maintain "$MAINTAIN_LABEL"; do
    if grep -qxF "$old" <<<"$labels"; then
      incomplete "the policy cannot retire the shared memory service or its daily backup job ($old)"
      return
    fi
  done
  LC_ALL=C sort <<<"$labels"
}

# The declared changes as "label<TAB>state<TAB>source" rows. No file declares nothing.
# Returns 2 for a malformed file, a duplicate or revoked label, or a date
# before the snapshot (the day the snapshot file was last written).
launchd_declared_changes() { # revoked labels (one per line), historical snapshot
  [ -e "$LAUNCHD_CHANGES" ] || [ -L "$LAUNCHD_CHANGES" ] || return 0
  [ -f "$LAUNCHD_CHANGES" ] && [ -r "$LAUNCHD_CHANGES" ] \
    || { incomplete "the declared LaunchAgent changes cannot be read: $LAUNCHD_CHANGES"; return; }
  local since rows day
  since="$(date -r "$2" +%F 2>/dev/null)" || { incomplete "cannot read the date of the snapshot"; return; }
  rows="$(awk -F '\t' -v since="$since" -v revoked="${1//$'\n'/ }" '
    BEGIN { n = split(revoked, ls, " "); for (i = 1; i <= n; i++) off[ls[i]] = 1 }
    NR == 1 { if ($0 != "date\tlabel\tstate\tsource") { print "the header is not date, label, state, source"; bad = 1; exit } next }
    NF != 4 || $3 !~ /^(removed|edited|added)$/ || $2 !~ /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/ ||
      $4 !~ /^([A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+#[0-9]+$/ { print "line " NR " is malformed"; bad = 1; exit }
    seen[$2]++ { print $2 " is declared twice"; bad = 1; exit }
    $2 in off { print $2 " is revoked and cannot be declared"; bad = 1; exit }
    $1 < since { print $2 " is dated before the snapshot (" since ")"; bad = 1; exit }
    { print $1 "\t" $2 "\t" $3 "\t" $4 }
    END { if (!bad && NR == 0) { print "the file is empty"; bad = 1 } exit bad }
  ' "$LAUNCHD_CHANGES")" || { incomplete "declared LaunchAgent changes: $rows"; return; }
  while IFS=$'\t' read -r day _; do
    [ -z "$day" ] || is_day "$day" || { incomplete "declared LaunchAgent changes: $day is not a date"; return; }
  done <<<"$rows"
  [ -z "$rows" ] || cut -f2,3,4 <<<"$rows"
}

# Apply the delta to a copy of the historical state. Include off rows even for
# jobs absent from the original snapshot, so rehearsal checks those too.
launchd_restore_plan() { # historical snapshot -> policy-adjusted expected state
  [ -r "$1" ] || { incomplete "no LaunchAgent snapshot at $1"; return; }
  valid_launchd_snapshot "$1" || { red "empty or malformed LaunchAgent snapshot at $1"; return; }
  schedule_profile_ok || return
  if [ "$MAC_PROFILE" != personal ]; then
    cat "$1"
    return
  fi
  local revoked
  revoked="$(revoked_launchd_labels)" || return
  awk -F '\t' -v revoked="${revoked//$'\n'/ }" '
    BEGIN {
      n = split(revoked, labels, " ")
      for (i = 1; i <= n; i++) off[labels[i]] = 1
    }
    !($1 in off) { print }
    END { for (i = 1; i <= n; i++) printf "%s\tabsent\tunloaded\trevoked\t-\t-\n", labels[i] }
  ' "$1"
}

launchd_revocations_off() { # one revoked label per line
  [ -n "$1" ] || return 0
  local now label plist loaded state
  # shellcheck disable=SC2086 # Validated labels contain no whitespace or glob characters.
  now="$(launchd_state $1)" || { incomplete "launchctl cannot be read"; return; }
  while IFS=$'\t' read -r label plist loaded state _; do
    if [ "$plist" != absent ] || [ "$loaded" != unloaded ] || [ "$state" = enabled ]; then
      red "$label is revoked but remains installed, loaded or explicitly enabled"
      return
    fi
  done <<<"$now"
}

launchd_policy_hash() { # policy-adjusted expected state
  local delta map changes=""
  delta="$(shasum -a 256 <"$LAUNCHD_POLICY")" || return
  map="$(shasum -a 256 <"$LABEL_MAP")" || return
  if [ -e "$LAUNCHD_CHANGES" ]; then changes="$(shasum -a 256 <"$LAUNCHD_CHANGES")" || return; fi
  printf '%s\n' "$delta" "$map" "$1" ${changes:+"$changes"} | shasum -a 256 | cut -d' ' -f1
}
