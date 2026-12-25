#!/usr/bin/env bash
# scripts/add-task.sh — file a properly-formatted task in the repo's
# declared task backend.
#
# Backend: the Agentfile's top-level `task_backend:` (then
# `.agents/tasks.config.yaml`). With `github-issues`, the script runs
# `gh issue create` with the template body and the `tasks.md` and
# `priority/P<N>` labels, and never touches TASKS.md. Otherwise it appends
# to TASKS.md as below. agentbrew itself uses `github-issues`.
#
# Parallel to dotfiles' bin/add-task. Same UX, different TASKS.md format:
# agentbrew uses un-nested metadata rows (`  **Field**: value`) rather
# than dotfiles' nested bullet rows (`  - **Field**: value`).
#
# What it does (and does NOT do):
#   - Generates a unique slug-style ID from the title.
#   - Inserts a properly-formatted entry under `## P<N>`.
#   - Runs `npx vitest run src/docs/tasks-md-output-cadence.test.ts` to
#     confirm format passes the same validator CI uses.
#   - PRINTS the next-steps (git add / commit / push) for you.
#   - Does NOT auto-commit or push — you stay in control of the git ops.
#
# Usage
#   scripts/add-task.sh                              # interactive prompts
#   scripts/add-task.sh --title "Fix X" --priority P1 --tags bug,foo
#   scripts/add-task.sh --help
#
# Flags
#   --title <text>      task title (required if non-interactive)
#   --priority P0..P3   priority section (default P2)
#   --id <slug>         ID override (default: slugified title)
#   --tags <csv>        comma-separated tags
#   --details <text>    free-form description
#   --files <csv>       comma-separated file paths the task touches
#   --acceptance <text> acceptance criteria
#   --hypothesis, --measurement, --success, --pivot, --anchor <text>
#                       required for GitHub Issues, including --dry-run
#   --dry-run           preview the entry (or the gh command) and change nothing
#   --help              this message
#
# Exit codes
#   0  task appended (or dry-run printed)
#   1  validation error (vitest validator failed after write)
#   2  bad args

set -o errexit -o nounset -o pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TASKS_FILE="$REPO_ROOT/TASKS.md"

TITLE=""
PRIORITY="P2"
ID=""
TAGS=""
DETAILS=""
FILES=""
ACCEPTANCE=""
HYPOTHESIS=""
MEASUREMENT=""
SUCCESS=""
PIVOT=""
ANCHOR=""
DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --title)      TITLE="$2"; shift 2 ;;
    --priority)   PRIORITY="$2"; shift 2 ;;
    --id)         ID="$2"; shift 2 ;;
    --tags)       TAGS="$2"; shift 2 ;;
    --details)    DETAILS="$2"; shift 2 ;;
    --files)      FILES="$2"; shift 2 ;;
    --acceptance) ACCEPTANCE="$2"; shift 2 ;;
    --hypothesis) HYPOTHESIS="$2"; shift 2 ;;
    --measurement) MEASUREMENT="$2"; shift 2 ;;
    --success)    SUCCESS="$2"; shift 2 ;;
    --pivot)      PIVOT="$2"; shift 2 ;;
    --anchor)     ANCHOR="$2"; shift 2 ;;
    --dry-run)    DRY_RUN=1; shift ;;
    --help|-h)
      sed -n '/^# Usage/,/^# See/p' "$0" | sed 's/^# //; s/^#//'
      exit 0
      ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

case "$PRIORITY" in
  P0|P1|P2|P3) ;;
  *) echo "--priority must be one of P0 / P1 / P2 / P3 (got: $PRIORITY)" >&2; exit 2 ;;
esac

if [ -z "$TITLE" ] && [ -t 0 ]; then
  read -r -p "Title: " TITLE
fi
if [ -z "$TITLE" ]; then
  echo "--title is required" >&2
  exit 2
fi

if [ -z "$ID" ]; then
  ID=$(printf '%s' "$TITLE" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g; s/^-+//; s/-+$//')
fi

# Read one top-level key from a YAML file (plain scalar values only).
yaml_key() {
  [ -f "$1" ] || return 0
  sed -nE "s/^$2:[[:space:]]*['\"]?([^'\"#[:space:]]+)['\"]?.*$/\\1/p" "$1" | head -n 1
}

BACKEND="$(yaml_key "$REPO_ROOT/Agentfile.yaml" task_backend)"
BACKEND_FILE="$REPO_ROOT/Agentfile.yaml"
if [ -z "$BACKEND" ]; then
  BACKEND="$(yaml_key "$REPO_ROOT/.agents/tasks.config.yaml" task_backend)"
  BACKEND_FILE="$REPO_ROOT/.agents/tasks.config.yaml"
fi
BACKEND="${BACKEND:-tasks-md}"

# The issue template body: the task's field lines, dedented.
build_issue_body() {
  printf -- '- **ID**: %s\n' "$ID"
  if [ -n "$TAGS" ];        then printf -- '- **Tags**: %s\n' "$TAGS";               fi
  if [ -n "$DETAILS" ];     then printf -- '- **Details**: %s\n' "$DETAILS";         fi
  if [ -n "$FILES" ];       then printf -- '- **Files**: %s\n' "$FILES";             fi
  if [ -n "$ACCEPTANCE" ];  then printf -- '- **Acceptance**: %s\n' "$ACCEPTANCE";   fi
  if [ -n "$HYPOTHESIS" ];  then printf -- '- **Hypothesis**: %s\n' "$HYPOTHESIS";   fi
  if [ -n "$MEASUREMENT" ]; then printf -- '- **Measurement**: %s\n' "$MEASUREMENT"; fi
  if [ -n "$SUCCESS" ];     then printf -- '- **Success**: %s\n' "$SUCCESS";         fi
  if [ -n "$PIVOT" ];       then printf -- '- **Pivot**: %s\n' "$PIVOT";             fi
  if [ -n "$ANCHOR" ];      then printf -- '- **Anchor**: %s\n' "$ANCHOR";           fi
}

case "$BACKEND" in
  github-issues)
    for field in HYPOTHESIS MEASUREMENT SUCCESS PIVOT ANCHOR; do
      value="${!field}"
      if [[ ! "$value" =~ ^[[:blank:]]*[*]{0,2}[[:blank:]]*[^[:space:]*_] ]]; then
        printf 'Missing or blank field: --%s\n' "$(printf '%s' "$field" | tr '[:upper:]' '[:lower:]')" >&2
        exit 2
      fi
    done
    GH_ARGS=(issue create --title "$TITLE" --body "$(build_issue_body)" --label tasks.md --label "priority/$PRIORITY")
    GH_REPO="$(yaml_key "$BACKEND_FILE" repo)"
    if [ -n "$GH_REPO" ]; then GH_ARGS+=(--repo "$GH_REPO"); fi
    if [ "$DRY_RUN" -eq 1 ]; then
      echo "Would run: gh issue create --title \"$TITLE\" --label tasks.md --label priority/$PRIORITY${GH_REPO:+ --repo $GH_REPO}"
      echo "Body:"
      build_issue_body | sed 's/^/  /'
      exit 0
    fi
    url="$(gh "${GH_ARGS[@]}")"
    printf '%s\n' "$url"
    # Work machine only; always exits 0, so a label never fails the filing.
    labeller="$(dirname "$0")/../hooks/lib/work-machine-label.sh"
    if [ -f "$labeller" ]; then bash "$labeller" label "${url##*$'\n'}"; fi
    echo "✓ filed a GitHub issue: $TITLE (id=$ID). Claim it: task-claim skill (task-claim.mjs claim <N>), then gh issue edit <N> --add-assignee @me"
    exit 0
    ;;
  tasks-md) ;;
  *)
    echo "task_backend '$BACKEND' is not supported by this script. File the task in that backend." >&2
    exit 2
    ;;
esac

# agentbrew TASKS.md format uses un-nested rows. The ID line shape is
# `  **ID**: <slug>` (two spaces of indent, no leading dash).
if grep -qE "^  \*\*ID\*\*: ${ID}\s*$" "$TASKS_FILE" 2>/dev/null; then
  echo "ID '$ID' already exists in $TASKS_FILE" >&2
  echo "Pass --id <unique-slug> to override." >&2
  exit 2
fi

# Build the entry. Use explicit `if` rather than `&&` to avoid set -e
# tripping on empty-var short-circuits.
build_entry() {
  printf -- '- [ ] %s\n' "$TITLE"
  printf -- '  **ID**: %s\n' "$ID"
  if [ -n "$TAGS" ];       then printf -- '  **Tags**: %s\n' "$TAGS";             fi
  if [ -n "$DETAILS" ];    then printf -- '  **Details**: %s\n' "$DETAILS";       fi
  if [ -n "$FILES" ];      then printf -- '  **Files**: %s\n' "$FILES";           fi
  if [ -n "$ACCEPTANCE" ]; then printf -- '  **Acceptance**: %s\n' "$ACCEPTANCE"; fi
  if [ -n "$HYPOTHESIS" ];  then printf -- '  **Hypothesis**: %s\n' "$HYPOTHESIS";   fi
  if [ -n "$MEASUREMENT" ]; then printf -- '  **Measurement**: %s\n' "$MEASUREMENT"; fi
  if [ -n "$SUCCESS" ];     then printf -- '  **Success**: %s\n' "$SUCCESS";         fi
  if [ -n "$PIVOT" ];       then printf -- '  **Pivot**: %s\n' "$PIVOT";             fi
  if [ -n "$ANCHOR" ];      then printf -- '  **Anchor**: %s\n' "$ANCHOR";           fi
}

if [ "$DRY_RUN" -eq 1 ]; then
  echo "Would insert under ## $PRIORITY in $TASKS_FILE:"
  echo ""
  build_entry | sed 's/^/  /'
  exit 0
fi

ENTRY="$(build_entry)"
ENTRY_FILE="$(mktemp)"
trap 'rm -f "$ENTRY_FILE"' EXIT
printf '\n%s\n' "$ENTRY" > "$ENTRY_FILE"

awk -v section="## $PRIORITY" -v insert_file="$ENTRY_FILE" '
  $0 == section {
    print
    getline; print
    while ((getline line < insert_file) > 0) print line
    close(insert_file)
    next
  }
  { print }
' "$TASKS_FILE" > "$TASKS_FILE.tmp"

mv "$TASKS_FILE.tmp" "$TASKS_FILE"

echo "✓ inserted under ## $PRIORITY: $TITLE (id=$ID)"

# Optional: run the TASKS.md output validator if vitest + node_modules
# are available. We skip silently if not — the helper is meant to work
# even on a fresh clone before `npm install` finishes.
if [ -d "$REPO_ROOT/node_modules" ] && command -v npx >/dev/null 2>&1; then
  echo ""
  echo "Running tasks-md output validator…"
  if ! (cd "$REPO_ROOT" && npx vitest run src/docs/tasks-md-output-cadence.test.ts >/dev/null 2>&1); then
    echo ""
    echo "✗ tasks-md output validator failed — check the inserted entry in $TASKS_FILE"
    echo "  Revert: git checkout TASKS.md  (or fix manually)"
    exit 1
  fi
  echo "  ✓ validator passed"
fi

echo ""
echo "Next steps:"
echo "  cd $REPO_ROOT"
echo "  git diff TASKS.md            # review the change"
echo "  git add TASKS.md"
echo "  git commit -m \"docs(tasks): add $PRIORITY task — $TITLE PROJ-123\""
echo "  git push"
echo ""
echo "Push to a feature branch and open a PR on GitHub.com to land it."
