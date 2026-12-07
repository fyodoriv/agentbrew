# shellcheck disable=SC2034  # variables are read by stories.bats
# Shared helpers for the tooling revamp acceptance checks.
# Every check is read-only: it reads repos, installed files, GitHub and npm,
# and never writes outside $BATS_TEST_TMPDIR.

APPS="${REVAMP_APPS:-$HOME/apps}"
AGENTBREW="${REVAMP_AGENTBREW:-$APPS/tooling/agentbrew}"
DOTFILES="${REVAMP_DOTFILES:-$APPS/tooling/dotfiles}"
TASKSMD="${REVAMP_TASKSMD:-$APPS/tooling/tasks.md}"
CAREERBREW="${REVAMP_CAREERBREW:-$APPS/careerbrew}"
TOOL_REPOS=("$AGENTBREW" "$DOTFILES" "$TASKSMD" "$CAREERBREW")
GH_REPOS=(fyodoriv/agentbrew fyodoriv/dotfiles fyodoriv/careerbrew tasksmd/tasks.md)
REVAMP_DIR="$(cd "$(dirname "${BATS_TEST_FILENAME:-$0}")/.." && pwd)"

# Fail with one plain sentence that says what is still missing.
missing() {
  echo "RED: $*" >&2
  return 1
}

need_repo() {
  [ -e "$1/.git" ] || skip "repo not found: $1"
}

is_native() {
  [ -n "$1" ] && file -L "$1" | grep -q 'Mach-O'
}

# Merged PRs in the last N days as "number<TAB>body on one line".
merged_prs() {
  gh pr list -R "$1" --state merged --limit 200 --search "merged:>=$(date -v-"$2"d +%F)" \
    --json number,body --jq '.[] | [.number, (.body | gsub("\n"; " "))] | @tsv' 2>/dev/null
}

# Highest number of eval-only commits one skill got in one ISO week,
# over the last 4 weeks. An eval-only commit changes files under one evals/ folder only.
eval_only_worst_week() {
  git -C "$1" log origin/HEAD --no-merges --since="4 weeks ago" --format='@%ad' --date=format:'%G-%V' --name-only \
    | awk '
      /^@/ { flush(); wk = substr($0, 2); n = 0; skill = ""; ok = 1; next }
      NF   { n++; if ($0 !~ /\/evals\//) ok = 0; s = $0; sub(/\/evals\/.*/, "", s); if (skill == "") skill = s; else if (s != skill) ok = 0 }
      function flush() { if (wk != "" && n > 0 && ok) c[skill " " wk]++ }
      END  { flush(); m = 0; for (k in c) if (c[k] > m) m = c[k]; print m }'
}

# Run the read-only check of one replacements.tsv row; also require its old path gone.
row_passes() {
  local id verdict repo path check _rest
  while IFS=$'\t' read -r id verdict repo path check _rest; do
    [ "$id" = "$1" ] || continue
    if [ -n "$path" ] && [ "$path" != "-" ] && [ "$repo" != "-" ]; then
      ! git -C "$APPS/$repo" ls-files --error-unmatch "$path" >/dev/null 2>&1 || return 1
    fi
    [ -z "$check" ] || [ "$check" = "-" ] || bash -c "$check" >/dev/null 2>&1 || return 1
    return 0
  done < "$REVAMP_DIR/replacements.tsv"
  echo "row $1 not found" >&2
  return 1
}
