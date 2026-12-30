#!/usr/bin/env bash
# shellcheck disable=SC2015,SC2088
# SC2015: each "a && b || c" here has a c that is right whenever a or b fails.
# SC2088: "~/" is written on purpose, as the receipts store it.
# Rehearse the two restores that story S23 reads (STORIES.md, "Restore
# rehearsal"). Everything restores into scratch folders. The script never
# writes a live config, and never loads, unloads or deletes a LaunchAgent.
#
#   restore-rehearsal.sh config [--prune]
#     With --prune, remove superseded sets only after all targets pass.
#     For each RESTORE_TARGETS entry that exists in the home folder:
#       1. clone it (APFS clonefile), so the copy is frozen at one moment;
#       2. archive the clone to <backup dir>/agent-config-<date>/<name>.tar.gz;
#       3. restore the archive into a scratch home;
#       4. compare the restore with the clone: the same paths, types, modes,
#          link targets and file contents (sha256).
#     Appends one row per target to RESTORE_RECEIPT (no header):
#       target <TAB> identical (yes|no) <TAB> date <TAB> archive <TAB> sha256
#     Exit 0 when every target is identical, 1 when one is not, 2 on an error.
#
#   restore-rehearsal.sh launchd-plan
#     Prints the expected LaunchAgent state. Revoked rows stay off.
#
#   restore-rehearsal.sh launchd
#     Rehearses against the before-M7 snapshot and any applicable policy.
#     Requires the original snapshot on the personal profile. Other profiles
#     can take a first snapshot of the configured prefixes when none exists.
#     Restores the dotfiles undo bundle in scratch space and checks plist
#     sources for allowed labels. Compares actual state without changing it.
#     The personal profile appends a receipt separate from the historical one.
#     There a job may differ, or be new, when the declared-changes file names it
#     (removed, edited or added), and only when the historical receipt has a pass
#     for the same snapshot. The receipt counts the accepted changes.
#
# Output names targets and counts only; paths that differ go to a log file
# next to the archives. The archives hold credentials: they stay on this Mac,
# in a folder only the owner can read.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=tests/helpers.bash
. "$here/tests/helpers.bash"

BACKUP_DIR="${REVAMP_BACKUP_DIR:-$HOME_DIR/.local/state/revamp/backups}"
DOTFILES_BUNDLE_RECEIPT="${REVAMP_DOTFILES_BUNDLE_RECEIPT:-$HOME_DIR/.local/state/revamp/dotfiles-bundle.tsv}"
read -r -a LAUNCHD_PREFIXES <<<"${REVAMP_LAUNCHD_PREFIXES:-com.dotfiles. com.agentbrew.}"

die() { echo "restore-rehearsal: $*" >&2; exit 2; }
tilde() { case "$1" in "$HOME_DIR"/*) printf '~/%s' "${1#"$HOME_DIR"/}" ;; *) printf '%s' "$1" ;; esac; }

# One line per path under <root>/<rel>: type, mode and link target; then one
# sha256 line per regular file. Sockets cannot be archived and are left out.
tree_manifest() { # root rel
  (
    cd "$1" || exit 2
    find "$2" ! -type s -print0 | sort -z | xargs -0 stat -f '%HT %Lp %N%SY' || exit 2
    find "$2" -type f -print0 | sort -z | xargs -0 shasum -a 256 || exit 2
  )
}

# cp reports sockets it skips and files that vanished while it ran (a live
# agent writes its folder). Any other cp error fails the rehearsal.
clone_target() { # target dest-root log
  local err
  mkdir -p "$2/$(dirname "$1")" || return 2
  err="$(cp -cRp "$HOME_DIR/$1" "$2/$1" 2>&1)" && return 0
  printf '%s\n' "$err" >>"$3"
  awk '
    length($0) && !/is a socket \(not copied\)|No such file or directory/ { failed = 1 }
    END { exit failed }
  ' <<<"$err" || return 2
}

# Use the same winner per target as S23, including targets deferred today.
# Only unlink known rehearsal files in direct, dated children of BACKUP_DIR.
prune_config() {
  local rows latest dir day target ar name stem suffix used before removed=0
  rows="$(cat "$RESTORE_RECEIPT")" || die "cannot read the receipt"
  awk -F'\t' 'NF != 5 || !$1 || !$4 || !$5 || ($2 != "yes" && $2 != "no") { exit 1 }' \
    <<<"$rows" || die "malformed receipt"
  latest="$(newest_row /dev/stdin 1 <<<"header"$'\n'"$rows")" || die "cannot select newest receipts"
  [ -n "$latest" ] || die "no newest receipts"

  while IFS=$'\t' read -r _ _ day ar _; do
    is_day "$day" || die "invalid receipt date"
    [ ! -L "${ar/#\~/$HOME_DIR}" ] || die "receipt archive is a symlink"
  done <<<"$latest"

  for dir in "$BACKUP_DIR"/agent-config-*; do
    [ -d "$dir" ] && [ ! -L "$dir" ] || continue
    day="${dir##*/agent-config-}"
    is_day "$day" && [[ "$day" < "$TODAY" ]] || continue
    used=no
    while IFS=$'\t' read -r _ _ _ ar _; do
      ar="${ar/#\~/$HOME_DIR}"
      if [ "${ar%/*}" -ef "$dir" ]; then used=yes; break; fi
    done <<<"$latest"
    [ "$used" = no ] || continue

    before=$removed
    while IFS=$'\t' read -r target _ _ ar _; do
      ar="${ar/#\~/$HOME_DIR}"
      [ "${ar%/*}" -ef "$dir" ] && [ -f "$ar" ] || continue
      name="${target#.}"
      name="${name//\//-}"
      stem="${ar##*/}"
      [[ "$stem" == *.tar.gz ]] || continue
      stem="${stem%.tar.gz}"
      if [ "$stem" != "$name" ]; then
        suffix="${stem#"$name"_}"
        [[ "$stem" = "$name"_* && "$suffix" =~ ^[0-9]{6}$ && "$suffix" != 000000 ]] || continue
      fi
      rm -f "$dir/$stem.tar.gz" "$dir/$stem.diff" || die "cannot prune archive"
      removed=$((removed + 1))
    done <<<"$rows"
    # Leave any unrelated files alone, even inside a rehearsal folder.
    if [ "$removed" -gt "$before" ]; then
      rm -f "$dir/rehearsal.log" || die "cannot prune log"
      rmdir "$dir" 2>/dev/null || true
    fi
  done
  echo "config restore: pruned $removed archives"
}

rehearse_config() {
  local day dest t base name seq ar frozen restored sum identical rc=0 n=0 bad=0 log
  day="$TODAY"
  is_day "$day" || die "invalid rehearsal date"
  dest="$BACKUP_DIR/agent-config-$day"
  [ ! -L "$dest" ] || die "archive folder is a symlink"
  mkdir -p "$dest" || die "cannot make $(tilde "$dest")"
  chmod 700 "$BACKUP_DIR" "$dest" || die "cannot restrict $(tilde "$dest")"
  mkdir -p "$(dirname "$RESTORE_RECEIPT")" || die "cannot make the receipt folder"
  log="$dest/rehearsal.log"
  : >>"$log"; chmod 600 "$log"
  for t in "${RESTORE_TARGETS[@]}"; do
    [ -e "$HOME_DIR/$t" ] || { echo "$t: not on this Mac, deferred"; continue; }
    n=$((n + 1))
    base="$(printf '%s' "${t#.}" | tr '/' '-')"
    name="$base"
    seq=0
    while [ -e "$dest/$name.tar.gz" ] || [ -L "$dest/$name.tar.gz" ] \
      || [ -e "$dest/$name.diff" ] || [ -L "$dest/$name.diff" ]; do
      seq=$((seq + 1))
      [ "$seq" -le 999999 ] || die "$t: no free archive name"
      printf -v name '%s_%06d' "$base" "$seq"
    done
    ar="$dest/$name.tar.gz"
    frozen="$(scratch)" || die "no scratch folder"
    restored="$(scratch)" || die "no scratch folder"
    clone_target "$t" "$frozen" "$log" || { rm -rf "$frozen" "$restored"; die "$t: cannot clone it (see $(tilde "$log"))"; }
    # Open the output once with noclobber. A concurrent writer may have won the name.
    ( umask 077; set -C; tar --options gzip:compression-level=1 -czf - -C "$frozen" "$t" >"$ar" ) 2>>"$log" \
      || { rm -rf "$frozen" "$restored"; die "$t: cannot archive it (see $(tilde "$log"))"; }
    chmod 600 "$ar"
    sum="$(shasum -a 256 "$ar" | cut -d' ' -f1)"
    tar -xpf "$ar" -C "$restored" 2>>"$log" || { rm -rf "$frozen" "$restored"; die "$t: cannot restore the archive"; }
    identical=no
    tree_manifest "$frozen" "$t" >"$frozen.manifest" 2>>"$log" \
      && tree_manifest "$restored" "$t" >"$restored.manifest" 2>>"$log" \
      || { rm -rf "$frozen" "$restored" "$frozen.manifest" "$restored.manifest"; die "$t: cannot read a tree to compare"; }
    if ( umask 077; set -C; diff "$frozen.manifest" "$restored.manifest" >"$dest/$name.diff" ) 2>>"$log"; then
      identical=yes
      rm -f "$dest/$name.diff"
    else
      bad=$((bad + 1)); rc=1
    fi
    chmod -R u+w "$frozen" "$restored" 2>/dev/null
    rm -rf "$frozen" "$restored" "$frozen.manifest" "$restored.manifest"
    [[ "$sum" =~ ^[[:xdigit:]]{64}$ ]] || die "cannot checksum archive"
    printf '%s\t%s\t%s\t%s\t%s\n' "$t" "$identical" "$day" "$(tilde "$ar")" "$sum" >>"$RESTORE_RECEIPT" \
      || die "cannot write the receipt"
    chmod 600 "$RESTORE_RECEIPT"
    echo "$t: identical=$identical"
  done
  [ "$n" -gt 0 ] || die "none of ${RESTORE_TARGETS[*]} exists in $HOME_DIR"
  echo "config restore: $n targets, $((n - bad)) identical, $bad differ"
  if [ "$rc" -eq 0 ] && [ "${1:-}" = --prune ]; then prune_config; fi
  return "$rc"
}

snapshot_labels() {
  local p
  for p in "${LAUNCHD_PREFIXES[@]}"; do
    find "$HOME_DIR/Library/LaunchAgents" -maxdepth 1 -name "$p*.plist" -exec basename {} .plist \; 2>/dev/null
    launchctl list 2>/dev/null | awk -v p="$p" 'index($3, p) == 1 { print $3 }'
  done | sort -u
}

take_snapshot() {
  local labels tmp
  labels="$(snapshot_labels)"
  [ -n "$labels" ] || die "no LaunchAgent labels start with ${LAUNCHD_PREFIXES[*]}"
  mkdir -p "$(dirname "$LAUNCHD_SNAPSHOT")" || die "cannot make the snapshot folder"
  tmp="$(mktemp "${TMPDIR:-/tmp}/launchd-snapshot.XXXXXX")" || die "no temp file"
  # shellcheck disable=SC2086  # one label per word
  launchd_state $labels >"$tmp" || { rm -f "$tmp"; die "launchctl cannot be read"; }
  valid_launchd_snapshot "$tmp" || { rm -f "$tmp"; die "the snapshot came out malformed"; }
  mv "$tmp" "$LAUNCHD_SNAPSHOT" || die "cannot write the snapshot"
  echo "snapshot: $(wc -l <"$LAUNCHD_SNAPSHOT" | tr -d ' ') labels"
}

# The dotfiles undo bundle restores into a scratch folder with a plist source
# for every com.dotfiles label in the snapshot.
undo_source_ok() {
  local row bundle sum head t label missing=0 total=0
  [ -r "$DOTFILES_BUNDLE_RECEIPT" ] || { echo "no dotfiles bundle receipt" >&2; return 1; }
  row="$(tail -n +2 "$DOTFILES_BUNDLE_RECEIPT" | grep . | tail -1)"
  IFS=$'\t' read -r _ bundle sum head <<<"$row"
  bundle="${bundle/#\~/$HOME_DIR}"
  [ -f "$bundle" ] || { echo "the dotfiles undo bundle is missing" >&2; return 1; }
  [ "$(shasum -a 256 "$bundle" | cut -d' ' -f1)" = "$sum" ] || { echo "the dotfiles undo bundle does not match its checksum" >&2; return 1; }
  t="$(scratch)" || return 1
  git clone -q "$bundle" "$t/dotfiles" 2>/dev/null && git -C "$t/dotfiles" -c advice.detachedHead=false checkout -q "$head" 2>/dev/null \
    || { rm -rf "$t"; echo "the dotfiles undo bundle does not restore" >&2; return 1; }
  while IFS=$'\t' read -r label plist _; do
    case "$label" in com.dotfiles.*) ;; *) continue ;; esac
    [ "$plist" = present ] || continue
    total=$((total + 1))
    [ -e "$t/dotfiles/launchagents/$label.plist.tmpl" ] || [ -e "$t/dotfiles/launchagents/$label.plist" ] \
      || missing=$((missing + 1))
  done <<<"$1"
  rm -rf "$t"
  echo "undo source: $((total - missing)) of $total dotfiles jobs have a plist source"
  [ "$missing" -eq 0 ]
}

# The historical rehearsal passed for this snapshot.
original_rehearsal_passed() { # snapshot sha256
  [ -r "$LAUNCHD_RESTORE_RECEIPT" ] \
    && awk -F '\t' -v sum="$1" 'NR == 1 { if ($0 != "date\tsnapshot_sha256\tresult") exit; next }
      $2 == sum && $3 == "pass" { found = 1 } END { exit !found }' "$LAUNCHD_RESTORE_RECEIPT"
}

rehearse_launchd() {
  local result=pass sum plan policy_hash row revoked declared="" receipt="$LAUNCHD_RESTORE_RECEIPT"
  local header=$'date\tsnapshot_sha256\tresult'
  schedule_profile_ok || return
  if [ "$MAC_PROFILE" != personal ] && [ ! -s "$LAUNCHD_SNAPSHOT" ]; then take_snapshot; fi
  plan="$(launchd_restore_plan "$LAUNCHD_SNAPSHOT")" || return
  sum="$(shasum -a 256 "$LAUNCHD_SNAPSHOT" | cut -d' ' -f1)"
  if [ "$MAC_PROFILE" = personal ]; then
    policy_hash="$(launchd_policy_hash "$plan")" || die "cannot read the LaunchAgent policy"
    receipt="$LAUNCHD_POLICY_RECEIPT"
    if [ "$receipt" = "$LAUNCHD_RESTORE_RECEIPT" ] || [ "$receipt" -ef "$LAUNCHD_RESTORE_RECEIPT" ]; then
      die "the policy receipt must be separate from the original rehearsal receipt"
    fi
    header+=$'\tpolicy_sha256'
    # A receipt from before the count gets the column; its old rows count as 0.
    if [ -s "$receipt" ] && [ "$(head -1 "$receipt")" = "$header" ]; then
      { printf '%s\tdeclared\n' "$header"; tail -n +2 "$receipt"; } >"$receipt.tmp" && mv "$receipt.tmp" "$receipt" \
        || die "cannot upgrade the receipt"
    fi
    header+=$'\tdeclared'
    revoked="$(revoked_launchd_labels)" || { printf '%s\n' "$revoked"; return 2; }
    declared="$(launchd_declared_changes "$revoked" "$LAUNCHD_SNAPSHOT")" || { printf '%s\n' "$declared"; return 2; }
  fi
  undo_source_ok "$plan" || result=fail
  if [ "$MAC_PROFILE" = personal ]; then
    original_rehearsal_passed "$sum" || { echo "no passing original rehearsal for this snapshot" >&2; result=fail; }
    launchd_rehearsal_matches "$plan" "$declared" "$(snapshot_labels)" || result=fail
  else
    launchd_restore_matches "$plan" || result=fail
  fi
  printf -v row '%s\t%s\t%s' "$TODAY" "$sum" "$result"
  if [ "$MAC_PROFILE" = personal ]; then row+=$'\t'"$policy_hash"$'\t'"$DECLARED_ACCEPTED"; fi
  umask 077
  [ -s "$receipt" ] || printf '%s\n' "$header" >"$receipt" || die "cannot write the receipt"
  [ "$(head -1 "$receipt")" = "$header" ] || die "the existing receipt has the wrong header"
  printf '%s\n' "$row" >>"$receipt" || die "cannot write the receipt"
  echo "launchd restore: $result"
  [ "$result" = pass ]
}

usage() { echo "usage: restore-rehearsal.sh config [--prune] | launchd | launchd-plan" >&2; exit 64; }
case "${1:-}" in
  config)
    [ "$#" -eq 1 ] || { [ "$#" -eq 2 ] && [ "$2" = --prune ]; } || usage
    rehearse_config "${2:-}" ;;
  launchd) [ "$#" -eq 1 ] || usage; rehearse_launchd ;;
  launchd-plan) [ "$#" -eq 1 ] || usage; launchd_restore_plan "$LAUNCHD_SNAPSHOT" ;;
  *) usage ;;
esac
