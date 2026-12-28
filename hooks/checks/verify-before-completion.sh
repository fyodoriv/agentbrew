#!/bin/bash
# agentbrew/hooks/checks/verify-before-completion.sh
#
# **Hook**: verify-before-completion
# **Event**: Stop
# **Verdict**: block
# **Source rule**: docs/shared-rules.md "Verification"
#
# At the end of every agent turn (Stop event), check the transcript for
# evidence that verification was actually run. If the agent modified code
# files with Write, Edit, MultiEdit or NotebookEdit but never completed a
# command of the list `known_checks` in lib/verification-results.jq, BLOCK the Stop — the agent
# can't claim "done" without empirical proof.
#
# **What gets blocked**:
#   - Agent edits 3 .ts files, never runs `tsc` or tests, tries to Stop → block
#   - Agent rewrites a Python module, never runs pytest → block
#   - Agent updates a bash script, never runs `shellcheck` or `bats` → block
#
# **What does NOT get blocked**:
#   - Read-only sessions
#   - Edits outside any git working tree (scratch scripts in /tmp, $TMPDIR,
#     ~/.cache, the agent scratchpad): no repo gate applies to them
#   - Pure docs / markdown sessions (no code-shaped files touched)
#   - An edit that failed, was rejected or was refused (it changed no file)
#   - Listed checks joined with `&&`
#   - A successful foreground check after the latest code edit, also as
#     `cd <path> && <check>` (one leading cd only) or `uv run pytest`,
#     `uv run ruff check`, `uv run pyright`
#   - In a repository with no hosted CI, its own gate, such as `pnpm gate`
#     or `scripts/gate.sh` (no CI config, or GitHub Actions turned off)
#   - An explicit hosted run watch that reports success for the same run ID,
#     also cut by one trailing `| tail -N` or `| head -N` when the visible
#     output keeps the success line (a local check with a pipe never counts:
#     the pipe hides its exit status)
#   - A live ci-watch-fail-fast.sh watch of this worktree's pending HEAD.
#     This allows waiting only. The next Stop checks again.
#
# **Limit**: three blocks until the next code edit, then a warning.
#
# **Bypass**: `HOOK_BYPASS_VERIFY_BEFORE_COMPLETION=1` for the genuinely
# read-only sessions that the heuristic miscategorizes (rare). Or
# explicitly skip with `MINSKY_PIPELINE=1` for orchestrator-driven runs
# that have their own verify gate downstream.
#
# **Turn start**: the last real user message. A task notice or a compaction
# summary is a user row the host writes; it does not start a turn.
#
# **Heuristic**: parses the transcript JSONL file for tool_use entries.
# Counts edits to code files and successful verify results. Best-
# effort — false negatives (allowed when shouldn't be) are preferable to
# false positives (blocked legitimate work). Cron-wired auto-heal could
# tighten this later.

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="verify-before-completion"

if [ "${HOOK_BYPASS_VERIFY_BEFORE_COMPLETION:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_VERIFY_BEFORE_COMPLETION=1"
fi
if [ -n "${MINSKY_PIPELINE:-}" ]; then
  verdict_bypass "$HOOK_ID" "MINSKY_PIPELINE=1 — orchestrator-owned verify"
fi

INPUT="$(read_hook_stdin)"
export HOOK_EVENT_NAME
HOOK_EVENT_NAME="$(json_get "$INPUT" '.hook_event_name')"

# Only fire on Stop event
if [ "$HOOK_EVENT_NAME" != "Stop" ]; then
  verdict_bypass "$HOOK_ID" "not a Stop event"
fi

TRANSCRIPT_PATH="$(json_get "$INPUT" '.transcript_path')"
if [ -z "$TRANSCRIPT_PATH" ] || [ ! -f "$TRANSCRIPT_PATH" ]; then
  verdict_bypass "$HOOK_ID" "no transcript path (best-effort)"
fi

# An edit counts only inside a git working tree. A throwaway script in a
# scratch folder (/tmp, $TMPDIR, ~/.cache, the agent scratchpad) has no gate.
# A path that does not exist yet is judged by its nearest existing folder.
# Only git's own "not a git repository" answer skips an edit. Without git,
# for a relative path, or on any other git error, the edit still counts.
in_no_work_tree() {
  local dir answer
  case "$1" in /*) ;; *) return 1 ;; esac
  dir="$(dirname "$1")"
  while [ ! -d "$dir" ]; do dir="$(dirname "$dir")"; done
  if answer="$(env -u GIT_DIR -u GIT_WORK_TREE LC_ALL=C git -C "$dir" rev-parse --is-inside-work-tree 2>&1)"; then
    return 1
  fi
  case "$answer" in *"not a git repository"*) return 0 ;; *) return 1 ;; esac
}
OUTSIDE='[]'
if command -v git >/dev/null 2>&1; then
  OUTSIDE="$(hook_jq -L "$__HOOK_LIB_DIR" -Rnr --arg mode edited-paths -f "$__HOOK_LIB_DIR/verification-results.jq" "$TRANSCRIPT_PATH" 2>/dev/null |
    sort -u | while IFS= read -r path; do
      if [ -n "$path" ] && in_no_work_tree "$path"; then printf '%s\n' "$path"; fi
    done | hook_jq -Rnc '[inputs]')" || OUTSIDE='[]'
fi

# The parser counts this turn's edits and matches checks to successful results.
COUNTS="$(hook_jq -L "$__HOOK_LIB_DIR" -Rnr --argjson outside "$OUTSIDE" -f "$__HOOK_LIB_DIR/verification-results.jq" "$TRANSCRIPT_PATH" 2>/dev/null)" ||
  verdict_bypass "$HOOK_ID" "could not read the transcript"
IFS=$'\t' read -r CODE_EDITS VERIFY_CMDS LAST_EDIT <<< "$COUNTS"

if [ "$CODE_EDITS" = "0" ]; then
  verdict_bypass "$HOOK_ID" "no code-file edits this turn"
fi

# A launch notice can be missing or stale. Use the watcher's per-process
# marker instead. Recheck liveness even if a hard kill skipped its EXIT trap.
watching_head() {
  local cwd dir head file pid path command
  local paths=()
  cwd="$(json_get "$INPUT" '.cwd')"
  cwd="${cwd:-$PWD}"
  dir="$(git -C "$cwd" rev-parse --absolute-git-dir 2>/dev/null)" || return 1
  head="$(git -C "$cwd" rev-parse --verify HEAD 2>/dev/null)" || return 1
  for file in "$dir/agentbrew-ci-$head-"*; do
    [ -f "$file" ] || continue
    pid="${file##*-}"
    pid="${pid%%.*}"
    [[ "$pid" =~ ^[1-9][0-9]*$ ]] || continue
    command="$(ps -ww -p "$pid" -o command= 2>/dev/null)" || continue
    [[ "$command" =~ (^|/|[[:space:]])ci-watch-fail-fast\.sh[[:space:]] ]] || continue
    # A pending run only covers edits already in this commit.
    while IFS= read -r path; do paths+=("$path"); done <<< "${COUNTS#*$'\n'}"
    git -C "$cwd" --literal-pathspecs ls-files --error-unmatch -- "${paths[@]}" >/dev/null 2>&1 || return 1
    git -C "$cwd" --literal-pathspecs diff --quiet "$head" -- "${paths[@]}" || return 1
    return 0
  done
  return 1
}

# Issue 1489: a repository with no hosted CI has no hosted run to show. There,
# its own gate counts. Each fact comes from Git, the files or GitHub.
repo_git() { env -u GIT_DIR -u GIT_WORK_TREE git -C "$@" 2>/dev/null; }

top_of() { # $1 = a file or folder, which can be gone
  local dir="$1"
  case "$dir" in /*) ;; *) return 1 ;; esac
  while [ ! -d "$dir" ]; do dir="$(dirname "$dir")"; done
  repo_git "$dir" rev-parse --show-toplevel
}

defines_gate() { # $1 = folder, $2 = kind, $3 = name
  case "$2" in
    script) repo_git "$1" ls-files --error-unmatch -- "$3" >/dev/null ;;
    package) hook_jq -e --arg name "$3" '.scripts[$name] | type == "string"' "$1/package.json" >/dev/null 2>&1 ;;
    make) grep -Eq '^gate[[:space:]]*:' "$1/Makefile" 2>/dev/null ;;
    *) return 1 ;;
  esac
}

# Claude Code gives this hook 15 seconds, and a Stop hook that runs out of time
# lets the stop through. So all gh calls share one deadline. The whole process
# group is killed: gh can ignore an alarm signal, and a child can hold the pipe.
CI_BUDGET_SECONDS=6
CI_DEADLINE=0
actions_enabled() { # $1 = host, $2 = owner/repo; prints true or false
  local left=$((CI_DEADLINE - SECONDS))
  [ "$left" -gt 0 ] || return 1
  perl -e '
    my $limit = shift;
    my $pid = fork() // exit 1;
    if (!$pid) { setpgrp(0, 0); exec { $ARGV[0] } @ARGV; exit 127 }
    $SIG{ALRM} = sub { kill "KILL", -$pid, $pid; waitpid $pid, 0; exit 124 };
    alarm $limit;
    waitpid $pid, 0;
    exit($? ? 1 : 0);
  ' "$left" gh api --hostname "$1" "repos/$2/actions/permissions" --jq .enabled 2>/dev/null
}

# Sets CI_STATE to none, hosted or unread. CI_UNREAD says what was not read.
read_hosted_ci() { # $1 = repository root
  local ref file remote url workflows='' remotes=''
  local github='^(https://([^/@]*@)?|ssh://git@|git@)([A-Za-z0-9.-]+)[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$'
  CI_STATE=hosted
  # Deleting a CI file in this turn does not remove it from these commits.
  for file in .gitlab-ci.yml .circleci/config.yml Jenkinsfile azure-pipelines.yml bitbucket-pipelines.yml \
    .travis.yml .buildkite/pipeline.yml .buildkite/pipeline.yaml .drone.yml .woodpecker.yml .woodpecker \
    .cirrus.yml appveyor.yml .appveyor.yml cloudbuild.yaml cloudbuild.yml buildspec.yml azure-pipelines.yaml \
    .gitea/workflows .forgejo/workflows; do
    [ ! -e "$1/$file" ] || return 0
    for ref in HEAD origin/HEAD origin/main origin/master; do
      [ -z "$(repo_git "$1" ls-tree --name-only "$ref" -- "$file")" ] || return 0
    done
  done
  for file in "$1"/.github/workflows/*.yml "$1"/.github/workflows/*.yaml; do
    [ ! -f "$file" ] || workflows=1
  done
  for ref in HEAD origin/HEAD origin/main origin/master; do
    case "$(repo_git "$1" ls-tree --name-only "$ref" -- .github/workflows/)" in *.yml* | *.yaml*) workflows=1 ;; esac
  done
  if [ -z "$workflows" ]; then
    CI_STATE=none
    return 0
  fi
  while IFS= read -r remote; do
    [ -n "$remote" ] || continue
    remotes=1
    url="$(repo_git "$1" config --get "remote.$remote.url")" || url=''
    url="${url%/}"
    url="${url%.git}"
    if ! [[ "$url" =~ $github ]]; then
      CI_STATE=unread CI_UNREAD="the remote \"$remote\" is not a GitHub URL"
      return 0
    fi
    case "$(actions_enabled "${BASH_REMATCH[3]}" "${BASH_REMATCH[4]}")" in
      false) ;;
      true) return 0 ;;
      *)
        CI_STATE=unread CI_UNREAD="cannot read whether GitHub Actions is on for ${BASH_REMATCH[4]}"
        return 0
        ;;
    esac
  done <<< "$(repo_git "$1" remote)"
  if [ -z "$remotes" ]; then
    CI_STATE=unread CI_UNREAD="there is no GitHub remote to read the Actions setting from"
    return 0
  fi
  CI_STATE=none
}

resolve_folder() { # $1 = base folder, $2 = path
  case "$2" in
    '') printf '%s' "$1" ;;
    /*) printf '%s' "$2" ;;
    \~ | \~/*) printf '%s' "$HOME${2#\~}" ;;
    *) [ -n "$1" ] && printf '%s' "$1/$2" ;;
  esac
}

# A check in one repository proves nothing about an edit in another.
covers_edits() { # $1 = repository root
  local path
  while IFS= read -r path; do
    [ "$(top_of "$path")" = "$1" ] || return 1
  done <<< "${COUNTS#*$'\n'}"
}

# Succeeds when a passed check that needs facts proves the edits: `uv run` with
# a folder flag, or a repository gate with no hosted CI. Else GATE_NOTE can hold
# one sentence that says why a passed gate did not count.
GATE_NOTE=''
folder_check_proves() {
  local rows cwd cd kind name dir top folder ok seen='|'
  local folders=()
  rows="$(hook_jq -L "$__HOOK_LIB_DIR" -Rnr --arg mode folder-checks --argjson outside "$OUTSIDE" \
    -f "$__HOOK_LIB_DIR/verification-results.jq" "$TRANSCRIPT_PATH" 2>/dev/null)" || return 1
  CI_DEADLINE=$((SECONDS + CI_BUDGET_SECONDS))
  while IFS=$'\x1f' read -r cwd cd kind name; do
    [ -n "$name" ] || continue
    dir="$(resolve_folder "${cwd:-$(json_get "$INPUT" '.cwd')}" "$cd")" || continue
    top="$(top_of "$dir")" || continue
    covers_edits "$top" || continue
    if [ "$kind" = uv ]; then
      ok=1
      read -r -a folders <<< "$name"
      for folder in "${folders[@]}"; do
        folder="$(resolve_folder "$dir" "$folder")" && [ "$(top_of "$folder")" = "$top" ] || ok=''
      done
      [ -z "$ok" ] || return 0
      continue
    fi
    defines_gate "$dir" "$kind" "$name" || continue
    # One read for each repository.
    case "$seen" in *"|$top|"*) continue ;; esac
    seen="$seen$top|"
    read_hosted_ci "$top"
    case "$CI_STATE" in
      none) return 0 ;;
      hosted) GATE_NOTE=" The passed \"$name\" gate does not count, because this repository has hosted CI." ;;
      *) GATE_NOTE=" The passed \"$name\" gate does not count yet: $CI_UNREAD." ;;
    esac
  done <<< "$rows"
  return 1
}

if [ "$VERIFY_CMDS" = "0" ]; then
  if watching_head; then
    verdict_allow "$HOOK_ID" "not verified yet: a background ci-watch-fail-fast.sh watch is pending for HEAD"
  fi
  if folder_check_proves; then
    verdict_allow "$HOOK_ID" "verified by a check of the edited repository for $CODE_EDITS code edit(s)"
  fi
  CHAT="$(json_get "$INPUT" '.session_id')"
  if [ -n "$GATE_NOTE" ]; then
    NEXT="$GATE_NOTE Do not repeat that gate."
  else
    NAMES="$(hook_jq -L "$__HOOK_LIB_DIR" -nr --arg mode check-names -f "$__HOOK_LIB_DIR/verification-results.jq" 2>/dev/null)" || NAMES=""
    NEXT=" After the last edit, run a project check on its own or joined with &&, without a pipe. Wait for a passing result. These count: $NAMES."
  fi
  verdict_stop_block "$HOOK_ID" "${CHAT:-$TRANSCRIPT_PATH}" "edit $LAST_EDIT" "Verify Before Completion: found $CODE_EDITS code edit(s) and no successful check result.$NEXT For hosted CI, start bash $__HOOK_LIB_DIR/ci-watch-fail-fast.sh <run-id> in the background from the edited worktree. Use the run ID for HEAD, not the PR number. Read the final result before claiming success."
fi

verdict_allow "$HOOK_ID" "verified ($VERIFY_CMDS verify cmd(s) for $CODE_EDITS code edit(s))"
