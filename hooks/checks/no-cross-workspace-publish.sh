#!/bin/bash
# agentbrew/hooks/checks/no-cross-workspace-publish.sh
#
# **Hook**: no-cross-workspace-publish
# **Event**: PreToolUse on Bash
# **Verdict**: block
# **Source rule**: docs/hook-protocol.md "Cross-workspace publishing" + dotfiles bin/gh
#
# Blocks publishing outside the session's workspace before the shell runs:
#   - `gh pr create --repo <other>` (or a PR from a repo outside the workspace)
#   - `gh repo fork` (it creates a new repo under your account)
#   - `git push` to a remote whose repo is not the pushed repo's `origin`,
#     or from a repo outside the workspace
#
# The workspace root is $CLAUDE_PROJECT_DIR, else the hook payload `cwd`.
#
# **Approval**: the user approves one target in the current session. The
# agent then sets AGENT_PUBLIC_WRITE_APPROVAL to a value that includes
# `repo=<owner/repo>` (in the agent's environment or as a prefix on the
# command). This is the same variable the dotfiles gh wrapper reads. Repos
# listed in ~/.config/agent-gh-allowlist.txt ($AGENT_GH_ALLOWLIST_FILE) pass
# `gh pr create` and `git push` without approval, as in the wrapper.
#
# **Bypass**: `HOOK_BYPASS_NO_CROSS_WORKSPACE_PUBLISH=1` without machine policy.

set -euo pipefail

__HOOK_DIR="${BASH_SOURCE[0]%/*}"
[[ "${BASH_SOURCE[0]}" == */* ]] || __HOOK_DIR=.
# Resolve lib/ — sibling in source layout (agentbrew/hooks/checks/foo.sh → ../lib/),
# subdir in deploy layout (~/.claude/codeassist/hooks-scripts/foo.sh → ./lib/).
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="no-cross-workspace-publish"

POLICY=/etc/agentbrew/publish.conf
managed=0
if [[ -s "$POLICY" ]]; then
  managed=1
elif [ "${HOOK_BYPASS_NO_CROSS_WORKSPACE_PUBLISH:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_NO_CROSS_WORKSPACE_PUBLISH=1"
fi

INPUT="$(read_hook_stdin)"
export HOOK_EVENT_NAME
HOOK_EVENT_NAME="$(json_get "$INPUT" '.hook_event_name')"
export HOOK_TOOL_NAME
HOOK_TOOL_NAME="$(json_get "$INPUT" '.tool_name')"

if [ "$HOOK_TOOL_NAME" != "Bash" ]; then
  verdict_bypass "$HOOK_ID" "tool $HOOK_TOOL_NAME is not Bash"
fi

COMMAND="$(json_get "$INPUT" '.tool_input.command')"
if [ -z "$COMMAND" ]; then
  verdict_bypass "$HOOK_ID" "no command to check"
fi

# Let the command walk handle option and wrapper parsing for both CLIs.
if [[ "$managed" == 1 && "$COMMAND" != *git* && "$COMMAND" != *gh* ]]; then
  verdict_allow "$HOOK_ID" "no publishing command"
elif [[ "$managed" == 0 && "$COMMAND" != *push* && ( "$COMMAND" != *gh* ||
  ( "$COMMAND" != *create* && "$COMMAND" != *fork* ) ) ]]; then
  verdict_allow "$HOOK_ID" "no publishing command"
fi

START_DIR="$(json_get "$INPUT" '.cwd')"
[ -n "$START_DIR" ] || START_DIR="$(pwd -P)"
WORKSPACE_ROOT="${CLAUDE_PROJECT_DIR:-$START_DIR}"
WORKSPACE_ROOT="$(cd "$WORKSPACE_ROOT" 2>/dev/null && pwd -P || printf '%s' "$WORKSPACE_ROOT")"

# Only the hook payload identifies a session. Never take a grant from the command.
if [[ "$managed" == 1 ]]; then
  session="$(json_get "$INPUT" '.session_id')"
fi

check_policy() {
  local message tool="$1" remotes="$2"
  shift 2
  if ! message="$(hook_python "$__HOOK_LIB_DIR/publish-policy.py" "$POLICY" "$session" "$tool" "$@" <<<"$remotes" 2>/dev/null)"; then
    message="Publishing is blocked because the machine settings could not be checked, so ask the administrator to inspect $POLICY."
  fi
  if [[ -n "$message" ]]; then
    HOOK_REPORT_ONLY_FILE=/dev/null verdict_block "$HOOK_ID" "$message"
  fi
}

# Keep origin first for implicit targets. Git expands URL rewrites here.
checkout_urls() {
  local name
  "$@" remote get-url origin 2>/dev/null || true
  while IFS= read -r name; do
    "$@" remote get-url --all "$name" 2>/dev/null || true
    "$@" remote get-url --push --all "$name" 2>/dev/null || true
  done < <("$@" remote 2>/dev/null)
}

# repo_slug URL_OR_SLUG: prints "owner/repo" in lower case.
repo_slug() {
  local value="${1%/}"
  value="${value%.git}"
  value="${value##*:}"
  value="$(printf '%s' "$value" | awk -F/ '{ if (NF >= 2) print $(NF-1) "/" $NF; else print $0 }')"
  printf '%s' "$value" | tr '[:upper:]' '[:lower:]'
}

# origin_slug DIR [GIT OPTIONS...]: slug of the repository's origin, or empty.
origin_slug() {
  local dir="$1" url
  shift
  url="$(git -C "$dir" "$@" remote get-url origin 2>/dev/null || true)"
  [ -n "$url" ] && repo_slug "$url"
  return 0
}

# inside_workspace DIR: workspace path or another checkout of the same repo.
inside_workspace() {
  local dir workspace_common dir_common
  dir="$(cd "$1" 2>/dev/null && pwd -P)" || return 1
  if [ "$dir" = "$WORKSPACE_ROOT" ] || [ "${dir#"$WORKSPACE_ROOT"/}" != "$dir" ]; then
    return 0
  fi

  # An inherited override can make unrelated directories look identical.
  [ -z "${GIT_DIR:-}${GIT_COMMON_DIR:-}${GIT_WORK_TREE:-}" ] || return 1

  # Linked worktrees share a Git directory. Run both lookups in parallel
  # and compare absolute paths so separate repos named .git stay distinct.
  {
    dir_common="$(git -C "$dir" rev-parse --path-format=absolute --git-common-dir </dev/null 2>/dev/null)" || return 1
    IFS= read -r workspace_common || return 1
  } < <(git -C "$WORKSPACE_ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
  [ "$workspace_common" -ef "$dir_common" ]
}

# approved SLUG APPROVAL: the approval token names SLUG.
approved() {
  local slug="$1"
  local approval="$2"
  [ -n "$approval" ] || return 1
  approval="$(printf '%s' "$approval" | tr '[:upper:]' '[:lower:]')"
  grep -qE "(^|[[:space:]])repo=([^[:space:]]*[/:])?${slug}(\.git)?([[:space:]]|$)" <<<"$approval"
}

# allowlisted SLUG: SLUG is listed in the per-machine agent PR allowlist.
allowlisted() {
  local slug="$1"
  local file="${AGENT_GH_ALLOWLIST_FILE:-$HOME/.config/agent-gh-allowlist.txt}"
  local line
  [ -f "$file" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"
    line="${line//[[:space:]]/}"
    [ -n "$line" ] || continue
    [ "$(repo_slug "$line")" = "$slug" ] && return 0
  done <"$file"
  return 1
}

# Return for this target only. Later publishes still need their own checks.
deny() {
  local slug="$1"
  local reason="$2"
  local allow_list="${3:-yes}"
  if approved "$slug" "$SEG_APPROVAL"; then
    return 0
  fi
  if [ "$allow_list" = "yes" ] && [ -n "$slug" ] && allowlisted "$slug"; then
    return 0
  fi
  verdict_block "$HOOK_ID" "$reason Publishing outside this workspace needs the user's approval in this session.
Ask the user. After a clear yes, run the command with AGENT_PUBLIC_WRITE_APPROVAL='repo=${slug:-<owner/repo>}' set.
Bypass: HOOK_BYPASS_NO_CROSS_WORKSPACE_PUBLISH=1."
}

# Resolve repository flags once for both the machine and workspace checks.
check_gh_target() {
  local dir="$1"
  local family="$2" action="$3"
  shift 3
  local -a args=("$@")
  local target="" here
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --repo | -R) [ "$#" -ge 2 ] || break; target="$2"; shift ;;
      --repo=* | -R=*) target="${1#*=}" ;;
      -R?*) target="${1#-R}" ;;
      -a | --assignee | --attach | -B | --base | -b | --body | -F | --body-file | -H | --head | \
        -l | --label | -m | --milestone | -p | --project | --recover | -r | --reviewer | -T | --template | -t | --title)
        case "$managed:$family:$action:$1" in
          1:pr:merge:-r | 1:pr:merge:-m | 1:pr:review:-a | 1:pr:review:-r) shift; continue ;;
        esac
        # A flag-like argument can be a title, body, or other option value.
        [ "$#" -ge 2 ] || break
        shift
        ;;
      --) break ;;
    esac
    shift
  done
  if [[ "$managed" == 1 ]]; then
    check_policy gh "$(checkout_urls git -C "$dir")" \
      "${target:-$SEG_REPO}" "$SEG_HOST" "$family" "$action" ${args[@]+"${args[@]}"}
  fi
  [[ "$family $action" == "pr create" ]] || return 0
  here="$(origin_slug "$dir")"
  if [ -z "$target" ]; then
    inside_workspace "$dir" && return 0
    deny "$here" "gh pr create runs in $dir, outside the workspace $WORKSPACE_ROOT."
    return 0
  fi
  target="$(repo_slug "$target")"
  if [ "$target" = "$here" ] && inside_workspace "$dir"; then
    return 0
  fi
  deny "$target" "gh pr create targets $target, not this workspace's repo (${here:-unknown})."
}

# check_gh_repo_fork DIR ARGS...
check_gh_repo_fork() {
  local dir="$1"
  shift
  local target=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --remote-name | --org | --fork-name) shift ;;
      -*) ;;
      *) [ -n "$target" ] || target="$1" ;;
    esac
    shift
  done
  [ -n "$target" ] || target="$(origin_slug "$dir")"
  target="$(repo_slug "$target")"
  deny "$target" "gh repo fork creates a new repo from ${target:-this repo}." no
}

# check_gh_command DIR ARGS...
check_gh_command() {
  local dir="$1"
  shift
  local family=""
  local -a repo_options=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --repo | -R)
        [ "$#" -ge 2 ] || return 0
        repo_options+=("$1" "$2")
        shift
        ;;
      --repo=* | -R?*) repo_options+=("$1") ;;
      pr | issue | release | repo)
        [[ "$managed" == 1 && -z "$family" ]] || break
        family="$1"
        ;;
      --) return 0 ;;
      -*) ;;
      *) break ;;
    esac
    shift
  done
  if [[ -n "$family" ]]; then
    set -- "$family" "$@"
  fi
  if [[ "$managed" == 1 || "${1:-} ${2:-}" == "pr create" ]]; then
    check_gh_target "$dir" "${1:-}" "${2:-}" ${repo_options[@]+"${repo_options[@]}"} "${@:3}"
  fi
  if [[ "${1:-} ${2:-}" == "repo fork" ]]; then
    check_gh_repo_fork "$dir" "${@:3}"
  fi
}

# check_git_command DIR ARGS...
check_git_command() {
  local dir="$1"
  shift
  local git_dir="" work_tree="" path
  local -a settings=(git)
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -C)
        [ "$#" -ge 2 ] || return 0
        case "$2" in
          "") ;;
          /*) dir="$2" ;;
          *) dir="$dir/$2" ;;
        esac
        shift
        ;;
      -c)
        [ "$#" -ge 2 ] || return 0
        settings+=(-c "$2")
        shift
        ;;
      -p | --paginate | -P | --no-pager) ;;
      --git-dir | --work-tree)
        [ "$#" -ge 2 ] || return 0
        if [ "$1" = "--git-dir" ]; then git_dir="$2"; else work_tree="$2"; fi
        shift
        ;;
      --git-dir=*) git_dir="${1#*=}" ;;
      --work-tree=*) work_tree="${1#*=}" ;;
      *) break ;;
    esac
    shift
  done
  local action="${1:-}"
  [[ "$action" == push || ( "$managed" == 1 && "$action" == commit ) ]] || return 0
  shift

  local -a location=()
  [ -z "$git_dir" ] || location+=("--git-dir=$git_dir")
  [ -z "$work_tree" ] || location+=("--work-tree=$work_tree")
  if [[ "$managed" == 1 ]]; then
    check_policy git "$(checkout_urls "${settings[@]}" -C "$dir" ${location[@]+"${location[@]}"})" "$action"
    [[ "$action" == push ]] || return 0
  fi
  local remote="" url target here branch
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -o | --push-option | --receive-pack | --exec) shift ;;
      --repo=*) remote="${1#--repo=}" ;;
      --repo) if [[ "$managed" == 1 ]]; then remote="${2:-}"; break; fi ;;
      -*) ;;
      *) remote="$1"; break ;;
    esac
    shift
  done
  # Compare against the configured origin before applying transient -c settings.
  here="$(origin_slug "$dir" ${location[@]+"${location[@]}"})"
  settings+=(-C "$dir" ${location[@]+"${location[@]}"})
  for path in "$dir" "$git_dir" "$work_tree"; do
    [ -n "$path" ] || continue
    if [ "$path" != "$dir" ] && [[ "$path" != /* ]]; then path="$dir/$path"; fi
    if ! inside_workspace "$path"; then
      deny "$here" "git push uses $path, outside the workspace $WORKSPACE_ROOT."
    fi
  done
  if [ -z "$remote" ]; then
    branch="$("${settings[@]}" symbolic-ref --short -q HEAD 2>/dev/null || true)"
    remote="$("${settings[@]}" config "branch.$branch.pushRemote" 2>/dev/null ||
      "${settings[@]}" config remote.pushDefault 2>/dev/null ||
      "${settings[@]}" config "branch.$branch.remote" 2>/dev/null || echo origin)"
  fi
  if [[ "$managed" == 1 ]]; then
    # Git can push to several URLs, even when the command names one remote.
    local destination
    while IFS= read -r destination; do
      check_policy git "$destination" push
    done < <("${settings[@]}" remote get-url --push --all "$remote" 2>/dev/null ||
      "${settings[@]}" -c "remote.agentbrew-target.url=$remote" remote get-url --push --all agentbrew-target 2>/dev/null ||
      printf '%s\n' "$remote")
  fi
  case "$remote" in
    *://* | *@*:* | */*) url="$remote" ;;
    *) url="$("${settings[@]}" remote get-url --push "$remote" 2>/dev/null || true)" ;;
  esac
  [ -n "$url" ] || return 0
  target="$(repo_slug "$url")"
  [ "$target" = "$here" ] && return 0
  deny "$target" "git push targets $target, not this repo's origin (${here:-unknown})."
}

# Walk the command one simple command at a time. `cd DIR` and `git -C DIR`
# change the directory that later commands run in.
CUR_DIR="$START_DIR"
current_repo="${GH_REPO:-}"
current_host="${GH_HOST:-}"
# The shared lexer keeps substitutions in their argument slots and returns
# their commands separately. Never evaluate a word to get its value.
structured=0
if [[ "$managed" == 1 && ( "$COMMAND" == *'$('* || "$COMMAND" == *'<<'* || "$COMMAND" == *'`'* ) ]]; then
  structured=1
  if ! SEGMENTS="$(hook_python "$__HOOK_LIB_DIR/publish-policy.py" --words <<<"$COMMAND" 2>/dev/null)"; then
    HOOK_REPORT_ONLY_FILE=/dev/null verdict_block "$HOOK_ID" "The publish check could not read this command, so separate it into simple commands."
  fi
else
  SEGMENTS="$(MANAGED="$managed" perl -0777 -pe '
  my $raw = $_;
  my $fallback;
  s{
    (\x24\x27(?:\\.|[^\x27\\])*\x27|\x27[^\x27]*\x27|"(?:\\.|[^"\\])*"|\\.)
    | ((?:^|(?<=[\s;&|()]))\#[^\n]*|(?<!<)<<(?!<)|\x60)
    | (&&|\|\||;|\||\$\(|[()]|(?<![<>])&(?![>&]))
  }{
    my ($literal, $complex, $separator) = ($1, $2, $3);
    $fallback = 1 if defined($complex) ||
      (defined($literal) && $literal =~ /^"(?:\\.|[^"\\\$\x60]|\$(?!\())*(?:\$\(|\x60)/s);
    if (defined($separator) && $separator eq "&" && !$ENV{MANAGED}) {
      "&";
    } elsif (defined($literal)) {
      $literal =~ tr/\n/\t/;
      $literal;
    } else {
      "\n";
    }
  }gsex;
  if ($fallback) {
    $_ = $raw;
    s/&&|\|\||;|\||\$\(|[()]/\n/g;
    s/(?<![<>])&(?![>&])/\n/g if $ENV{MANAGED};
  }
' <<<"$COMMAND")"
fi
# Read literal quoted options as single words, without evaluating shell input.
WORD_RE="^[[:space:]]*(([^[:space:]\"']|\"[^\"]*\"|'[^']*')+)"
QUOTED_WORD_RE="^([^\"']*=)?(\"(.*)\"|'(.*)')$"
while IFS= read -r segment; do
  words=()
  if [[ "$structured" == 1 ]]; then
    IFS=$'\037' read -r -a words <<<"$segment"
  else
    remaining="$segment"
    while [[ "$remaining" =~ $WORD_RE ]]; do
      word="${BASH_REMATCH[1]}"
      remaining="${remaining#"${BASH_REMATCH[0]}"}"
      words+=("$word")
    done
  fi
  [ "${#words[@]}" -gt 0 ] || continue
  # Reserved words introduce commands only when unquoted.
  if [[ "$managed" == 1 ]]; then
    while [ "${#words[@]}" -gt 0 ]; do
      case "${words[0]}" in
        if | then | elif | else | while | until | do | "{" | "!")
          words=("${words[@]:1}")
          ;;
        *) break ;;
      esac
    done
    [ "${#words[@]}" -gt 0 ] || continue
  fi
  for i in "${!words[@]}"; do
    if [[ "$structured" == 0 && "${words[$i]}" =~ $QUOTED_WORD_RE ]]; then
      words[i]="${BASH_REMATCH[1]:-}${BASH_REMATCH[3]:-}${BASH_REMATCH[4]:-}"
    fi
  done
  SEG_APPROVAL="${AGENT_PUBLIC_WRITE_APPROVAL:-}"
  SEG_REPO="$current_repo"
  SEG_HOST="$current_host"
  # Strip simple wrappers and assignments. Keep approval for this command.
  while [ "${#words[@]}" -gt 0 ]; do
    case "${words[0]}" in
      command | env)
        words=("${words[@]:1}")
        if [ "${words[0]:-}" = "--" ]; then words=("${words[@]:1}"); fi
        continue
        ;;
    esac
    [[ "${words[0]}" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]] || break
    if [[ "${words[0]}" == AGENT_PUBLIC_WRITE_APPROVAL=* ]]; then
      SEG_APPROVAL="${words[0]#*=}"
    elif [[ "${words[0]}" == GH_REPO=* ]]; then
      SEG_REPO="${words[0]#*=}"
    elif [[ "${words[0]}" == GH_HOST=* ]]; then
      SEG_HOST="${words[0]#*=}"
    fi
    words=("${words[@]:1}")
  done
  if [ "${#words[@]}" -eq 0 ]; then
    current_repo="$SEG_REPO"
    current_host="$SEG_HOST"
    continue
  fi
  case "${words[0]}" in
    cd)
      target_dir="${words[1]:-$HOME}"
      target_dir="${target_dir/#\~/$HOME}"
      if [ "${target_dir#/}" = "$target_dir" ]; then target_dir="$CUR_DIR/$target_dir"; fi
      CUR_DIR="$target_dir"
      ;;
    export)
      for assignment in "${words[@]:1}"; do
        case "$assignment" in
          GH_REPO=*) current_repo="${assignment#*=}" ;;
          GH_HOST=*) current_host="${assignment#*=}" ;;
        esac
      done
      ;;
    gh | */gh)
      [[ "${words[0]}" == gh || "$managed" == 1 ]] || continue
      check_gh_command "$CUR_DIR" "${words[@]:1}"
      ;;
    git | */git)
      check_git_command "$CUR_DIR" "${words[@]:1}"
      ;;
  esac
done <<<"$SEGMENTS"

verdict_allow "$HOOK_ID" "all publish checks passed"
