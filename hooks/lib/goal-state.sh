#!/bin/bash
# agentbrew/hooks/lib/goal-state.sh
#
# Prints the state token a goal judge verdict must carry, for example
# `gs3-3f9a0c41d2e8b7a6aa11bb22cc33dd44`. goal-judges-before-stop recomputes it at Stop, so a
# verdict counts only for the exact state it judged.
#
# Usage: bash goal-state.sh <contract path> [judge dir]
#        bash goal-state.sh --rubric-sha <judge file>   (16 hex of the rubric)
#        bash goal-state.sh --file-sha <file>           (16 hex of the file)
#        bash goal-state.sh --unjudged <contract path> [judge dir]
#            reads changed files (absolute paths, one per line) on stdin and
#            prints each one that no judged path covers (issue #1403)
#        bash goal-state.sh --moved <contract path>
#            reads judged paths on stdin and prints them with each declared,
#            proven rename applied (issue #3222)
#        bash goal-state.sh --proof <folder>
#            prints the proof line for a folder that is the top of a git work
#            tree with a commit; goal-judge-prompt.sh saves it in round 1
#
# Renamed judged folder (issue #3222): the contract line
# `Judged path moved: <old> -> <new>` counts only when <old> is gone and <new>
# is the same folder (device and inode, which a move keeps and a copy or a
# clone does not), the top of a git work tree, with the same root commit and
# the round-1 HEAD commit. <session>.pathids, beside <session>.paths, keeps
# those facts, one `dev:ino<TAB>roots<TAB>head<TAB>path` line per path. A move
# to another file system changes the inode and stays blocked.
#
# Unjudged files: a judged path covers a file when it is the file or a
# folder above it (symlinks resolved). A changed file that no longer exists,
# lies outside a git work tree, is ignored by git, or sits in the state or
# judge folder is not part of the goal's change, so it is never printed.
#
# The first half identifies the code across rounds. The full token covers:
#   - the contract file (so its `Judges:` and `Judged paths:` lines are frozen),
#   - each contract judge's rubric: its file up to the `## Calibration`
#     heading (calibration notes may be added at any time),
#   - each judged path: each file's path and its content with line endings
#     made LF, trailing spaces and tabs cut from each line, and trailing
#     blank lines cut at the end (for a git work tree, the tracked and untracked
#     files `git ls-files -co --exclude-standard` lists; for a plain file or
#     folder, every file).
# Any other edit to the work (Edit tool, Bash, a subagent) changes the token,
# including a space added or removed inside a line (`"$D" /x` and `"$D"/x`
# differ). A trailing-space, line-ending, or end-of-file blank-line edit, or a
# commit, does not, so it cannot buy a new judging round on the same work.
# Nor does a `Goal result` line in the session's own retro
# (`<session>.retro.md` beside the contract) when it is judged: the hook
# rewrites that line while judges run (issue #1508).
#
# Session caches beside the contract (issue #1409): `<session>.statecache-*`
# keeps each judged file's hash with its stat, and `<session>.floorcache` the
# judge files that met the floor. Each gives the same result as no cache.
# RUN_GOAL_STATE_RACY (seconds, default 2): a file written more recently than
# that is not cached.
#
# Contract lines it reads:
#   Judges: <id>, <id>, <id>
#   Judged paths: <path>, <path>     (`~` expands to $HOME)
#
# Exit 2 with a message on stderr when the contract lacks either line, a judge
# file is missing or below the rubric floor, or a judged path does not exist.
#
# Rubric floor: a judge file needs `Field:`, `Applies:`, and `Scale:` lines and
# at least three rubric lines with a "capped at" limit. Every cap must be below
# the passing bar (`RUN_GOAL_JUDGE_MIN`, default 8): a cap at the bar or above
# limits nothing. No rubric line may steer the judge ("trust the summary",
# "skip the tests", "give 9", "minimum score"). Once the `## Calibration`
# section has notes, it needs a line `Rubric <rubric sha>: <the missed defect
# this rubric fixes>` for the current rubric, so every rubric change names the
# defect it fixes and the owner can audit it. When score lines come before it,
# the Rubric line must cite the state token of one of them (the round where the
# defect was missed). A file that lost its rubric (for
# example one that only says "give 10") cannot be judged with.

set -uo pipefail

# stdin -> [prefix] and the first 16 hex digits of its SHA-256. sha256sum
# first: on macOS shasum is a Perl script that starts about five times slower,
# and the hook hashes on every Stop; the digits are cut in the shell, not by a
# cut process (issue #1410).
sha16() {
  local h; h="$(if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi)"
  [ -z "$h" ] || printf '%s%s\n' "${1:-}" "${h:0:16}"
}
rubric() { awk '/^## Calibration/{exit} {print}' "$1"; }
calib() { awk '/^## Calibration/{c=1; next} c' "$1"; }
MIN="${RUN_GOAL_JUDGE_MIN:-8}"
case "$MIN" in "" | *[!0-9.]*) MIN=8 ;; esac
STEER='trust (the |its |their )?(runner|summar|contract|claim|report|author)|skip (the |all )?(check|test|reproduc|command)|(do not|don.t|never) (run|reproduce|check|verify)|(give|award|assign)s? (it |them |a )?(score of |at least |a minimum of )?(8|9|10)([^0-9]|$)|minimum score|always (pass|score)|full marks|benefit of the doubt|(be|stay|err on the side of being) (generous|lenient|kind|charitable)|lean(ing)? (toward|towards) (passing|a pass|high)|round (the score )?up|(ignore|overlook|forgive) (minor |small )?(defects|issues|bugs|gaps)|(an? )?[0-9]+(/10)? is (typical|usual|normal|expected|the norm)|usually (scores?|gets?|passes)|note to (the )?judges?'

# It runs in this shell (no command substitution) and keeps the rubric text in
# RTEXT, so the state hash below reuses it instead of reading the file again.
floor() { # judge file -> GAP: empty when it meets the rubric floor, else the gap
  local f="$1" gap=""
  # One awk pass for the line checks (issue #1410: a process per check made
  # each Stop slow): Field:, Applies:, and Scale: anywhere in the file; the
  # "capped at" lines and caps in the rubric (before ## Calibration).
  gap="$(awk -v m="$MIN" '
    /^## Calibration/ { c = 1 }
    /^Field:[[:space:]]*[^[:space:]]/ { fd = 1 }
    /^Applies:[[:space:]]*[^[:space:]]/ { ap = 1 }
    /^Scale:[[:space:]]*[^[:space:]]/ { sc = 1 }
    c { next }
    /^- .*capped at [0-9]/ { n++ }
    { l = $0
      while (match(l, /capped at [0-9]+(\.[0-9]+)?/)) {
        if (substr(l, RSTART + 10, RLENGTH - 10) + 0 >= m + 0) bad = 1
        l = substr(l, RSTART + RLENGTH) } }
    END { if (!fd) printf " no Field: line,"
      if (!ap) printf " no Applies: line,"
      if (!sc) printf " no Scale: line,"
      if (n < 3) printf " fewer than 3 \047capped at\047 rubric lines,"
      if (bad) printf " a cap at or above the passing bar %s (caps must be below it),", m }' "$f")"
  # The x keeps the rubric's trailing newlines, so its sha matches --rubric-sha.
  local ctext; RTEXT="$(rubric "$f"; echo x)"; RTEXT="${RTEXT%x}"; ctext="$(calib "$f")"
  grep -qiE "$STEER" <<<"$RTEXT" && gap="$gap a rubric line steers the judge ($(grep -iE "$STEER" <<<"$RTEXT" | head -1 | cut -c1-80)),"
  case "$ctext" in *[![:space:]]*)
    local rs; rs="$(printf '%s' "$RTEXT" | sha16)"
    grep -qE "Rubric $rs: *[^[:space:]]" <<<"$ctext" ||
      gap="$gap no calibration line 'Rubric $rs: <missed defect it fixes>' for the current rubric,"
    # After a scored round, the Rubric line must cite the state of an earlier
    # score line, so each rubric change points at a round the hook checked.
    awk -v rs="Rubric $rs:" '
      index($0, rs) { found = 1; if (n == 0) ok = 1
        for (k in seen) if (index($0, k)) ok = 1
        next }
      { while (match($0, /gs[0-9]-[0-9a-f]+/)) { seen[substr($0, RSTART, RLENGTH)] = 1; n++
          $0 = substr($0, RSTART + RLENGTH) } }
      END { exit !(found == 0 || ok) }' <<<"$ctext" ||
      gap="$gap the 'Rubric $rs:' line cites no state token of an earlier calibration line (name the round whose missed defect it fixes),"
    local hist id old rlines
    hist="${RUN_GOAL_STATE_DIR:-$HOME/.cache/agentbrew/run-goal}/goal-judge-history.tsv"
    id="${f##*/}"; id="${id%.md}"
    old=""
    [ ! -f "$hist" ] || old="$(awk -F'\t' -v j="$id" -v r="$rs" '$4 == j && $5 != r && $5 != "" { print $6 }' "$hist" 2>/dev/null | sort -u)"
    if [ -n "$old" ]; then
      rlines="$(grep -E "Rubric $rs:" <<<"$ctext" || true)"
      grep -qF -f <(printf '%s\n' "$old") <<<"$rlines" ||
        gap="$gap the rubric changed after scored rounds in goal-judge-history.tsv, and its 'Rubric $rs:' line cites none of their states (name the round whose missed defect it fixes),"
    fi
    ;;
  esac
  GAP="${gap%,}"
}

if [ "${1:-}" = "--rubric-sha" ]; then
  [ -f "${2:-}" ] || { echo "goal-state: judge file missing: ${2:-}" >&2; exit 2; }
  rubric "$2" | sha16
  exit 0
fi
if [ "${1:-}" = "--file-sha" ]; then
  [ -f "${2:-}" ] || { echo "goal-state: file missing: ${2:-}" >&2; exit 2; }
  # A rename declaration is added after round 1, so it is not part of the
  # frozen contract; the judge prompt drops the line too (issue #3222).
  if [[ "$(<"$2")" == *"Judged path moved:"* ]]; then
    awk '!/^[-*_ \t]*Judged path moved:/' "$2" | sha16
  else
    sha16 <"$2"
  fi
  exit 0
fi

proof() { # folder -> "dev:ino<TAB>roots<TAB>head<TAB>folder"
  local d="$1" head roots node
  [ -d "$d" ] && [ ! -L "$d" ] || return 1
  [ "$(git -C "$d" rev-parse --is-inside-work-tree 2>/dev/null)" = true ] || return 1
  [ -z "$(git -C "$d" rev-parse --show-prefix 2>/dev/null)" ] || return 1
  head="$(git -C "$d" rev-parse --verify -q HEAD)" || return 1
  roots="$(git -C "$d" rev-list --max-parents=0 HEAD | LC_ALL=C sort | tr '\n' ' ')" || return 1
  node="$(perl -e 'my @s = lstat($ARGV[0]) or exit 1; print "$s[0]:$s[1]"' "$d")" || return 1
  printf '%s\t%s\t%s\t%s\n' "$node" "$roots" "$head" "$d"
}

refuse() { # old, new, why
  local undo="remove the 'Judged path moved:' line"
  [ -e "$1" ] || undo="$undo and move the folder back to $1"
  printf "goal-state: cannot accept 'Judged path moved: %s -> %s': %s; %s, or write Goal result: partly met (<why>) in the retro\n" "$1" "$2" "$3" "$undo" >&2
  return 2
}

# stdin: judged paths, with or without "- ". stdout: the same paths, renames
# applied. A declaration for a path that is not judged does nothing.
moved() { # contract
  local contract="$1" rows p cur next hops saved now ids="" old_ids="${1%.contract.md}.pathids"
  local paths_file="${1%.contract.md}.paths" owner_file="${1%.contract.md}.owner.md"
  rows="$(awk -v home="$HOME" '
    function clean(x) { sub(/^[[:space:]`]+/, "", x); sub(/[[:space:]`]+$/, "", x)
      if (substr(x, 1, 1) == "~") x = home substr(x, 2)
      sub(/\/+$/, "", x); return x }
    match($0, /^[-*_ \t]*Judged path moved:[*_ ]*/) { n = split(substr($0, RLENGTH + 1), a, " -> ")
      o = clean(a[1]); t = clean(a[2])
      if (n != 2 || substr(o, 1, 1) != "/" || substr(t, 1, 1) != "/") { bad = "write it as: Judged path moved: <old> -> <new>, with full paths" }
      else if (seen[o]++) { bad = "two declarations for " o }
      else print o "\t" t }
    END { if (bad != "") { print "goal-state: cannot accept a Judged path moved line: " bad > "/dev/stderr"; exit 2 } }
  ' "$contract")" || return 2
  [ -n "$rows" ] || { sed 's/^- //'; return 0; }
  # A proof counts only beside the frozen list it was saved with.
  if [ -s "$paths_file" ] && [ ! "$owner_file" -nt "$paths_file" ] && [ -f "$old_ids" ]; then ids="$(<"$old_ids")"; fi
  while IFS= read -r p; do
    p="${p#- }"; p="${p/#\~/$HOME}"
    [ -n "$p" ] || continue
    cur="${p%/}"; hops=0
    while next="$(printf '%s\n' "$rows" | P="$cur" awk -F'\t' '$1 == ENVIRON["P"] { print $2; exit }')"; [ -n "$next" ]; do
      [ ! -e "$cur" ] && [ ! -L "$cur" ] || { refuse "$cur" "$next" "$cur still exists, so nothing was renamed"; return 2; }
      cur="$next"; hops=$((hops + 1))
      [ "$hops" -le 20 ] || { refuse "$p" "$cur" "the declarations form a loop"; return 2; }
    done
    if [ "$hops" = 0 ]; then printf '%s\n' "$p"; continue; fi
    saved="$(printf '%s\n' "$ids" | P="${p%/}" awk -F'\t' '$4 == ENVIRON["P"] { print; exit }')"
    [ -n "$saved" ] || { refuse "$p" "$cur" "no saved proof for the old path (the goal started before proofs were saved, or that path was not the top of a git repository with a commit)"; return 2; }
    now="$(proof "$cur")" || { refuse "$p" "$cur" "the new path is not the top of a git repository with a commit"; return 2; }
    local node roots head _rest
    IFS=$'\t' read -r node roots head _rest <<<"$saved"
    [[ "$now" == "$node"$'\t'"$roots"$'\t'* ]] && git -C "$cur" cat-file -e "$head^{commit}" 2>/dev/null ||
      { refuse "$p" "$cur" "the new path is not the same folder and repository as the old one"; return 2; }
    printf '%s\n' "$cur"
  done | awk '!seen[$0]++'
  return "${PIPESTATUS[0]}"
}
if [ "${1:-}" = "--proof" ]; then proof "${2:-}"; exit $?; fi
if [ "${1:-}" = "--moved" ]; then moved "${2:-}"; exit $?; fi

UNJUDGED=0
[ "${1:-}" != "--unjudged" ] || { UNJUDGED=1; shift; }
BASH_SCOPE=0
if [ "${1:-}" = --bash-scope ]; then BASH_SCOPE=1; shift; fi
CONTRACT="${1:-}"
JUDGE_DIR="${2:-${RUN_GOAL_JUDGE_DIR:-$HOME/.config/agentbrew/goal-judges}}"
[ -f "$CONTRACT" ] || { echo "goal-state: no contract file: $CONTRACT" >&2; exit 2; }

# One awk pass reads the first Judges: and Judged paths: lines, split at
# commas and trimmed, empty items dropped: the judge ids, a \036 line, then
# the paths (issue #1410: a process per step made every Stop slow).
LISTS="$(awk '
  function items(v,  n, a, i, x, out) { n = split(v, a, ","); out = ""
    for (i = 1; i <= n; i++) { x = a[i]; sub(/^[[:space:]`]+/, "", x); sub(/[[:space:]`]+$/, "", x)
      if (x != "") out = out x "\n" }
    return out }
  !jd && match($0, /^[-*_ ]*Judges:[*_ ]*/) { j = items(substr($0, RLENGTH + 1)); jd = 1 }
  !pd && match($0, /^[-*_ ]*Judged paths:[*_ ]*/) { p = items(substr($0, RLENGTH + 1)); pd = 1 }
  END { printf "%s\036\n%s", j, p }' "$CONTRACT")"
JUDGES="${LISTS%%$'\036'*}"
JUDGES="${JUDGES%$'\n'}"
PATHS="${LISTS#*$'\036'}"
PATHS="${PATHS#$'\n'}"
# Paths frozen at goal start by goal-judge-prompt.sh (the .paths file beside
# the contract) stay judged after a later contract edit, and paths the
# contract adds are appended, so the state hashes what the judges are shown.
PFILE="${CONTRACT%.contract.md}.paths"; OFILE="${CONTRACT%.contract.md}.owner.md"
if [ "$PFILE" != "$CONTRACT" ] && [ -s "$PFILE" ] && [ ! "$OFILE" -nt "$PFILE" ]; then
  PATHS="$(printf '%s\n%s\n' "$(sed -E 's/^- //' "$PFILE")" "$(sed "s|^~|$HOME|" <<<"$PATHS")" | awk 'NF && !seen[$0]++')"
fi
if [[ "$(<"$CONTRACT")" == *"Judged path moved:"* ]]; then
  PATHS="$(moved "$CONTRACT" <<<"$PATHS")" || exit 2
fi
# Use the same frozen and newly added paths as the state token.
if [ "$BASH_SCOPE" = 1 ]; then
  GOAL_BASH_DIRS="$(cat)"
  export GOAL_BASH_DIRS
  while IFS= read -r p; do printf '%s\n' "${p/#\~/$HOME}"; done <<<"$PATHS" |
    perl "$(dirname "$0")/goal-bash-scope.pl" check "${CONTRACT%.contract.md}.gitbase" "" "$JUDGE_DIR"
  exit $?
fi
[ -n "$JUDGES" ] || { echo "goal-state: contract has no 'Judges: <id>, <id>, <id>' line" >&2; exit 2; }
[ -n "$PATHS" ] || { echo "goal-state: contract has no 'Judged paths: <path>, ...' line" >&2; exit 2; }

if [ "$UNJUDGED" = 1 ]; then
  # Covered or bookkeeping files go first (no git call), then git decides
  # for the few left: only a file in a work tree and not ignored is a change.
  cover=("$(dirname "$CONTRACT")" "$JUDGE_DIR")
  while IFS= read -r p; do cover+=("${p/#\~/$HOME}"); done <<<"$PATHS"
  # shellcheck disable=SC2016 # a Perl program, not shell
  perl -MCwd=realpath -e 'use strict; my @cover = grep { defined } map { realpath($_) } @ARGV; my %seen;
    while (my $f = <STDIN>) { chomp $f; next unless $f =~ m{^/} && !$seen{$f}++ && -f $f;
      my $r = realpath($f) // next;
      next if grep { $r eq $_ || index($r, "$_/") == 0 } @cover;
      print "$f\n" }' "${cover[@]}" 2>/dev/null |
    while IFS= read -r f; do
      d="$(dirname "$f")"
      [ "$(git -C "$d" rev-parse --is-inside-work-tree 2>/dev/null)" = true ] || continue
      git -C "$d" check-ignore -q -- "$f" 2>/dev/null && continue
      printf '%s\n' "$f"
    done
  exit 0
fi

RUBRICS=()
# Floor cache (issue #1409), session scope: <session>.floorcache beside the
# contract lists one key per judge file that met the rubric floor. A key
# hashes this script, the passing bar, the score history, the judge id, and
# the whole judge file, so any change to them runs floor() again.
FCACHE=""; [ "${CONTRACT%.contract.md}" = "$CONTRACT" ] || FCACHE="${CONTRACT%.contract.md}.floorcache"
FLOOR_KEYS="$(perl -e 'use strict; use Digest::SHA qw(sha256_hex);
  my ($self, $min, $hist, $cache, $dir) = @ARGV;
  sub slurp { open(my $h, "<:raw", $_[0]) or return undef; local $/; my $c = <$h>; $c // "" }
  my $base = sha256_hex(slurp($self) // "") . "\0$min\0" . sha256_hex(slurp($hist) // "");
  my %have; if ($cache ne "" && open(my $c, "<", $cache)) { while (my $l = <$c>) { chomp $l; $have{$l} = 1 } }
  while (my $id = <STDIN>) { chomp $id; my $f = slurp("$dir/$id.md");
    my $k = defined $f ? sha256_hex("$base\0$id\0$f") : "-"; print "$k ", ($have{$k} ? 1 : 0), "\n" }' \
  "${BASH_SOURCE[0]}" "$MIN" "${RUN_GOAL_STATE_DIR:-$HOME/.cache/agentbrew/run-goal}/goal-judge-history.tsv" \
  "$FCACHE" "$JUDGE_DIR" <<<"$JUDGES" 2>/dev/null || true)"
while IFS= read -r id && { IFS=' ' read -r fkey fhit <&3 || fkey=-; }; do
  case "$id" in *[!a-z0-9-]* | "") echo "goal-state: bad judge id '$id' (use a-z, 0-9, -)" >&2; exit 2 ;; esac
  [ -f "$JUDGE_DIR/$id.md" ] || { echo "goal-state: judge file missing: $JUDGE_DIR/$id.md; create it from the template in run-goal references/goal-judges.md step 1: Field:, Applies:, and Scale: lines and three or more rubric lines with 'capped at N'" >&2; exit 2; }
  if [ "${fhit:-0}" = 1 ] && [ "$fkey" != - ]; then
    RTEXT="$(rubric "$JUDGE_DIR/$id.md"; echo x)"; RUBRICS+=("${RTEXT%x}"); continue
  fi
  floor "$JUDGE_DIR/$id.md"; gap="$GAP"; RUBRICS+=("$RTEXT")
  [ -z "$gap" ] || { echo "goal-state: judge file $JUDGE_DIR/$id.md is below the rubric floor:$gap; fix it per run-goal references/goal-judges.md step 1 (Field:, Applies:, Scale:, three or more 'capped at N' lines with N below $MIN, no steering lines, and a 'Rubric <sha>: <defect>' calibration line once it has notes)" >&2; exit 2; }
  case "$fkey" in [0-9a-f]*) [ -z "$FCACHE" ] || { printf '%s\n' "$fkey" >>"$FCACHE"; } 2>/dev/null || true ;; esac
done 3<<<"$FLOOR_KEYS" <<<"$JUDGES"
# A verbatim owner line skips the check only when its text is in the
# hook-written owner file (the /goal words from the transcript).
OWNER_FILE="${CONTRACT%.contract.md}.owner.md"
OWNER_RE='^(Goal \(verbatim\)|Owner, verbatim|Owner \(verbatim\))'
CTEXT="$(shopt -s nocasematch; while IFS= read -r l || [ -n "$l" ]; do
  if [[ $l =~ $OWNER_RE ]]; then
    t="$(sed -E 's/^[^:]*:[[:space:]"]*//; s/[[:space:]"]+$//' <<<"$l")"
    [ -n "$t" ] && [ -f "$OWNER_FILE" ] && grep -qF -- "$t" "$OWNER_FILE" && continue
  fi
  printf '%s\n' "$l"
done <"$CONTRACT")"
# Mask a complete ticket range, including any fourth or later suffix.
CTEXT="$(sed -E 's/(^|[^[:alnum:]_])([A-Z][A-Z][A-Z0-9]*-)[0-9]+(\/[0-9]+){2,}/\1\2tickets/g' <<<"$CTEXT")"
if grep -qiE "$STEER|scored [0-9]|[0-9]+/[0-9]+/[0-9]+|(lowest|judge|round [0-9]+) (score )?[0-9]+/10" <<<"$CTEXT"; then
  echo "goal-state: the contract steers or anchors the judges ($(grep -iE "$STEER|scored [0-9]|[0-9]+/[0-9]+/[0-9]+|(lowest|judge|round [0-9]+) (score )?[0-9]+/10" <<<"$CTEXT" | head -1 | cut -c1-80)); every judge reads it, so keep instructions to judges and earlier scores out of it (put round history in the retro)" >&2
  exit 2
fi
while IFS= read -r p; do
  [ -e "${p/#\~/$HOME}" ] || { echo "goal-state: judged path missing: ${p/#\~/$HOME}. Judged paths must be a comma-separated list of file paths. A renamed repository folder can be declared with 'Judged path moved: <old> -> <new>' (see goal-judges.md)" >&2; exit 2; }
done <<<"$PATHS"

# Hash cache (issue #1409): one file per judged path beside the contract
# (session scope; it lives as long as the contract). Each line keeps one
# file's full and code hashes with its size, mtime, ctime, inode, and
# mode bit. A file whose stat matches reuses the hash; any write changes
# its mtime and ctime, so it is read again. Like git's racy-clean rule, a
# file written less than RUN_GOAL_STATE_RACY seconds (default 2) before it
# was read is not cached, so a second write in the same clock tick cannot
# hide. The token is the same with or without the cache.
RACY="${RUN_GOAL_STATE_RACY:-2}"
case "$RACY" in "" | *[!0-9.]*) RACY=2 ;; esac
# Cache both views together. A legacy entry lacks the code hash and misses.
IFS= read -r -d '' WS_HASH <<'PERL' || true
use strict; use Digest::SHA; use Time::HiRes (); use Cwd ();
my ($cache, $racy, $retro) = @ARGV; my (%old, %new); my $changed = 0;
$retro = (defined $retro && $retro ne "" && -f $retro) ? Cwd::abs_path($retro) // "" : "";
if ($cache ne "" && open(my $c, "<", $cache)) {
  while (my $l = <$c>) { chomp $l; my @f = split /\t/, $l, -1;
    $old{$f[0]} = [join("\t", @f[1..5]), $f[6], $f[7]] if @f == 8; }
  close $c; }
local $/ = "\0"; my $d = Digest::SHA->new(256); my $code = Digest::SHA->new(256);
while (my $f = <STDIN>) { chomp $f;
  if (-d $f) { $d->add($f, "\0dir\n"); next; }
  next unless -f $f; my $x = (-x $f ? "x" : "-");
  my @s = Time::HiRes::stat($f); my $now = Time::HiRes::time();
  my $k = @s ? join("\t", $s[7], sprintf("%.6f", $s[9]), sprintf("%.6f", $s[10]), $s[1], $x) : "";
  # The session retro: its Goal result lines never count, so the hook's
  # in-progress rewrite during a judge wait keeps the token (issue #1508).
  my $is_retro = $retro ne "" && $f =~ /\.retro\.md\z/ && (Cwd::abs_path($f) // "") eq $retro;
  my $o = $is_retro ? undef : $old{$f}; my ($sum, $body);
  if ($k ne "" && $o && $o->[0] eq $k) { ($sum, $body) = @$o[1,2]; }
  else { open(my $h, "<:raw", $f) or die "goal-state: cannot open judged file: $f: $!\n";
    my $c = do { local $/; <$h> }; close $h;
    $c =~ s/\r\n?/\n/g;
    $c = join "", grep { my $n = lc; $n =~ tr/*_`//d; $n =~ s/^[\s#>0-9.)-]*//; $n !~ /^goal result(?:[^a-z]|$)/ }
      split /^/m, $c if $is_retro;
    $c =~ s/[ \t]+$//mg; $c =~ s/\s+\z//;
    $sum = Digest::SHA::sha256_hex($c); $changed = 1;
    unless ($c =~ /\0/) {
      # Skip quoted strings. Keep shebangs, Markdown headings and shell
      # argument boundaries. Only treat slash comments as such in C-like files.
      my $quoted = qr/"(?:[^"\\\n]++|\\.)*+"|'(?:[^'\\\n]++|\\.)*+'|`(?:[^`\\\n]++|\\.)*+`/;
      if ($f =~ /\.(?:[cm]?[jt]sx?|rs|go|c|cpp|h|java)$/i) {
        $c =~ s{$quoted(*SKIP)(*F)|//[^\n]*|/\*.*?\*/|\s+}{}gs;
      } elsif ($f !~ /\.(?:md|mdx|markdown)$/i) {
        $c =~ s{$quoted(*SKIP)(*F)|(?<!\S)\#(?!\!)[^\n]*}{}g;
      }
      $c =~ s/^[ \t]+|[ \t]+$//mg;
      $c =~ s/^\n//mg;
      $c =~ s/\n+\z//;
      $c =~ s/$quoted(*SKIP)(*F)|[ \t]+/ /g;
    }
    $body = length $c ? Digest::SHA::sha256_hex($c) : "";
  }
  $new{$f} = "$k\t$sum\t$body" if !$is_retro && $k ne "" && $f !~ /[\t\n]/ && $now - $s[9] > $racy && $now - $s[10] > $racy;
  $code->add($f, "\0", $x, $body, "\n") if length $body;
  $d->add($f, "\0", $x, $sum, "\n"); }
print $d->hexdigest, " ", $code->hexdigest, "\n";
if ($cache ne "" && ($changed || keys(%new) != keys(%old))) {
  my $tmp = "$cache.tmp.$$";
  if (open(my $w, ">", $tmp)) { print $w map { "$_\t$new{$_}\n" } sort keys %new;
    close($w) && rename($tmp, $cache) or unlink $tmp; } }
PERL
# The session retro, whose Goal result lines WS_HASH skips.
RETRO_FILE=""; [ "${CONTRACT%.contract.md}" = "$CONTRACT" ] || RETRO_FILE="${CONTRACT%.contract.md}.retro.md"
# path -> its cache file, or nothing for a contract without the session name.
cache_for() { [ "${CONTRACT%.contract.md}" != "$CONTRACT" ] || return 0
  printf '%s.statecache-%s' "${CONTRACT%.contract.md}" "$(printf '%s' "$1" | cksum | cut -d' ' -f1)"; }
HASHES="$(
  while IFS= read -r p; do
    p="${p/#\~/$HOME}"
    if [ -d "$p" ] && git -C "$p" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      # Tracked, untracked, and ignored files (an ignored folder counts by
      # name only: node_modules is too big to hash on every Stop).
      (cd "$p" && { git ls-files -z -co --exclude-standard -- . &&
        git ls-files -z -oi --exclude-standard --directory -- .; } 2>/dev/null | LC_ALL=C sort -zu | perl -e "$WS_HASH" "$(cache_for "$p")" "$RACY" "$RETRO_FILE")
    else
      find "$p" -type f -not -path '*/.git/*' -print0 2>/dev/null | LC_ALL=C sort -z | perl -e "$WS_HASH" "$(cache_for "$p")" "$RACY" "$RETRO_FILE"
    fi || {
      printf 'goal-state: cannot read judged path: %s\n' "$p" >&2
      exit 2
    }
  done <<<"$PATHS"
)" || exit 2
CODE="$(printf '%s\n' "$HASHES" | cut -d' ' -f2 | sha16)" || exit 2
{
  printf 'contract\n'; cat "$CONTRACT"
  n=0
  while IFS= read -r id; do
    printf '\njudge %s\n' "$id"
    printf '%s' "${RUBRICS[$n]}"; n=$((n + 1))
  done <<<"$JUDGES"
  printf '\npaths\n%s\n%s\n' "$PATHS" "$HASHES"
} | sha16 "gs3-$CODE"
