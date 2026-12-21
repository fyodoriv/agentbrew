#!/usr/bin/env bash
# shellcheck disable=SC2015,SC2088
# SC2015: each "a && b || c" here has a c that is right whenever a or b fails.
# SC2088: "~/" is written on purpose, as the matrix stores it.
# The required agents run by default for S22. Pass aider explicitly to check it.
#
#   agent-check.sh [--revision <commit>] [agent...]
#
# For each agent (default: all of AGENT_ENVS) it runs one check per tool in
# data/agent-tools.txt and the tasks check, writes an evidence file and appends
# one row to data/agent-matrix.tsv (env, result, date, revision, evidence). The evidence
# file holds:
#   revamp-agent-check: <agent> <revision> pass|fail
#   revamp-tool-check: <agent> <tool> <revision> pass|fail
#   why: <tool> <reason>            (one line per failed tool)
#   why: tool-list <reason>         (no tool to check: the agent fails)
# An agent passes only when its CLI answers and every tool passes. An agent
# that is not installed or needs a login gets a fail row with the reason; it
# is never skipped.
# The tasks check is for replace-list rows X02 to X04, not for S22: it writes
# its own "revamp-tool-check: <agent> tasks ..." line (and a why line on a
# fail), and decides the agent's row only when data/agent-tools.txt lists it.
#
# Each tool is checked where the agent itself reads it:
#   skills       the agent lists its skills (Orca: `orca skills installed`),
#                or a skills folder it reads holds skills with a name and a
#                description (Codex reads ~/.agents/skills too). OpenHands
#                must discover a valid user SKILL.md through its own SDK.
#   handoff,     that skill is in the agent's skills (the same source); for
#   analyze      OpenHands, its SKILL.md front matter also passes the strict
#                AgentSkills rules its CLI loader enforces; for aider, its own
#                `--show-prompts` holds every line of the skill
#   mcp          Kimi Code reports enabled global memory through its local API.
#                Other clients show memory enabled or connected in `mcp list`.
#                A fail names one fixed reason (command failed, timed out, no
#                memory row, not connected) and never quotes server output.
#                A missing row adds the output's shape from counts only: empty
#                output, empty list, other servers only or unknown row shape.
#                Orca runs Claude Code and Codex, so it needs both.
#                aider has no MCP client, so it fails with the reason.
#   guard-hooks  scripts/agent-guard-check.sh passes for the agent
#   rulesync     Rulesync renders a one-rule fixture for the agent's target
#                in a scratch folder
#   tasks        every skill folder of the tasks.md checkout (skills/*/SKILL.md)
#                is in the agent's skills, read as for handoff and analyze
# The checks read the agents' config and write only the evidence files, the
# matrix and scratch folders. Exit 0 when every agent passes, 1 when one
# fails, 64 on a usage error.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=tests/helpers.bash
. "$here/tests/helpers.bash"

EVIDENCE_DIR="${REVAMP_AGENT_EVIDENCE:-$HOME_DIR/.local/state/revamp/agent-matrix}"
GUARD_CHECK="${REVAMP_GUARD_CHECK:-$here/../scripts/agent-guard-check.sh}"
CHECK_TIMEOUT="${REVAMP_AGENT_CHECK_TIMEOUT:-90}"

revision=""
agents=()
while [ $# -gt 0 ]; do
  case "$1" in
    --revision) [ $# -gt 1 ] || { echo "--revision needs a commit" >&2; exit 64; }; revision="$2"; shift 2 ;;
    -*) echo "Unknown option: $1" >&2; exit 64 ;;
    *) agents+=("$1"); shift ;;
  esac
done
[ ${#agents[@]} -gt 0 ] || agents=("${AGENT_ENVS[@]}")
known_agents=("${AGENT_ENVS[@]}" aider)
for a in "${agents[@]}"; do
  case " ${known_agents[*]} " in *" $a "*) ;; *) echo "Unknown agent: $a (known: ${known_agents[*]})" >&2; exit 64 ;; esac
done
[ -n "$revision" ] || revision="$(git -C "$here/.." rev-parse HEAD)"
[[ "$revision" =~ ^[0-9a-f]{7,40}$ ]] || { echo "Not a commit id: $revision" >&2; exit 64; }
[ "$(head -1 "$AGENT_MATRIX" 2>/dev/null)" = $'env\tresult\tdate\trevision\tevidence' ] \
  || { echo "agent-check: the matrix header is wrong: $AGENT_MATRIX" >&2; exit 64; }
# Read the tool list once: a stream (a process substitution) is empty on a
# second read, and the loop would then pass an agent with 0 of 0 tools.
tools=()
while read -r tool; do tools+=("$tool"); done < <(agent_tools)

# Stock macOS has no timeout(1); perl stops the command after CHECK_TIMEOUT seconds.
with_timeout() { perl -e 'alarm shift; exec @ARGV or exit 127' "$CHECK_TIMEOUT" "$@"; }

# Run with a time limit; print the output without color codes.
run_cmd() {
  local out rc
  out="$(with_timeout "$@" 2>&1 </dev/null)"; rc=$?
  printf '%s\n' "$out" | sed $'s/\x1b\\[[0-9;]*m//g'
  return "$rc"
}

agent_cli() {
  case "$1" in claude-code) echo claude ;; *) echo "$1" ;; esac
}

# The folders the agent reads skills from (STORIES.md S11), or nothing.
# Codex reads ~/.agents/skills as its user scope, next to ~/.codex/skills:
# `codex debug prompt-input` lists both as skill roots.
skills_dirs() {
  case "$1" in
    claude-code) echo "$HOME_DIR/.claude/skills" ;;
    codex) printf '%s\n' "$HOME_DIR/.codex/skills" "$HOME_DIR/.agents/skills" ;;
    opencode) echo "$HOME_DIR/.config/opencode/skills" ;;
    kimi) echo "$HOME_DIR/.agents/skills" ;;
    openhands) printf '%s\n' "$HOME_DIR/.agents/skills" "$HOME_DIR/.openhands/skills" ;;
  esac
}

# A SKILL.md with a name and a description in its front matter.
valid_skill() { # file [name]
  [ -r "$1" ] || return 1
  awk -v want="${2:-}" '
    NR == 1 && $0 != "---" { exit 1 }
    NR > 1 && $0 == "---" { done = 1; exit }
    /^name:/ { n = $2; gsub(/["\047]/, "", n) }
    /^description:/ { d = 1 }
    END { exit !(done && n != "" && d && (want == "" || n == want)) }' "$1"
}

# OpenHands discovers <dir>/<name>/SKILL.md with Skill.load(strict=True):
# PyYAML must parse the front matter, name must be a string of 1-64 lowercase
# letters, digits and single hyphens matching the folder, description must be a
# non-empty string, and an inline triggers value must be a list. A file that
# breaks these is skipped by OpenHands even though valid_skill accepts it.
# Prints a fixed reason and returns 1 when OpenHands would skip the skill.
valid_openhands_skill() { # file name
  [ -r "$1" ] || { echo "$2 skill has no readable SKILL.md"; return 1; }
  awk -v want="$2" '
    function trim(s) { gsub(/^[ \t]+|[ \t]+$/, "", s); return s }
    function fail(msg) { print msg; failed = 1; exit 1 }
    function unquote(s, q, i, n) {
      s = trim(s); q = substr(s, 1, 1); n = length(s)
      if (q != "\"" && q != "\047") { sub(/[ \t]+#.*/, "", s); return trim(s) }
      for (i = 2; i <= n; i++) {
        if (q == "\"" && substr(s, i, 1) == "\\") { i++; continue }
        if (substr(s, i, 1) == q) {
          if (q == "\047" && substr(s, i + 1, 1) == "\047") { i++; continue }
          return substr(s, 2, i - 2)
        }
      }
      return s
    }
    function valid_quoted(s, i, n, c) {
      n = length(s); c = substr(s, 1, 1)
      if (n < 2 || (c != "\"" && c != "\047")) return 0
      for (i = 2; i <= n; i++) {
        if (c == "\"" && substr(s, i, 1) == "\\") { i++; continue }
        if (substr(s, i, 1) == c) {
          if (c == "\047" && substr(s, i + 1, 1) == "\047") { i++; continue }
          return substr(s, i + 1) ~ /^[ \t]*(#.*)?$/
        }
      }
      return 0
    }
    function valid_flow(s, i, n, c, q, depth) {
      n = length(s); q = ""; depth = 0
      for (i = 1; i <= n; i++) {
        c = substr(s, i, 1)
        if (q == "\"") {
          if (c == "\\") i++
          else if (c == "\"") q = ""
          continue
        }
        if (q == "\047") {
          if (c == "\047" && substr(s, i + 1, 1) == "\047") i++
          else if (c == "\047") q = ""
          continue
        }
        if (c == "\"" || c == "\047") { q = c; continue }
        if (c == "#") break
        if (c == "[" || c == "{") depth++
        else if (c == "]" || c == "}") { depth--; if (depth < 0 || (depth == 0 && trim(substr(s, i + 1)) !~ /^(#.*)?$/)) return 0 }
      }
      return q == "" && depth == 0
    }
    function bad_inline(s) {
      s = trim(s)
      if (s == "" || substr(s, 1, 1) == "#") return 0
      if (substr(s, 1, 1) == "\"" || substr(s, 1, 1) == "\047") return !valid_quoted(s)
      if (substr(s, 1, 1) == "[" || substr(s, 1, 1) == "{") return !valid_flow(s)
      sub(/[ \t]+#.*/, "", s)
      return index(s, ": ") > 0 || s ~ /:$/
    }
    NR == 1 {
      sub(/\r$/, "")
      if ($0 != "---") fail("front matter must start with ---")
      next
    }
    {
      sub(/\r$/, "")
      if ($0 == "---") {
        if (in_block && !block_text) fail("description must not be empty")
        done = 1; exit
      }
      if (in_block) {
        if ($0 ~ /^[ \t]*$/) next
        if ($0 ~ /^[ \t]/) {
          if ($0 ~ /^[ \t]*\t/) fail("front matter is not valid YAML")
          if (trim($0) != "") block_text = 1
          next
        }
        in_block = 0
        if (!block_text) fail("description must not be empty")
      }
      if ($0 ~ /^[ \t]*\t/) fail("front matter is not valid YAML")
      if ($0 ~ /^[ \t]/) next
      if ($0 !~ /^[A-Za-z0-9_-]+:/) fail("front matter is not valid YAML")
      key = $0; sub(/:.*/, "", key)
      val = $0; sub(/^[A-Za-z0-9_-]+:[ \t]*/, "", val)
      raw = trim(val)
      if (key == "name") {
        if (bad_inline(val)) fail("front matter is not valid YAML")
        if (raw ~ /^(y|Y|yes|Yes|YES|n|N|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF|null|Null|NULL|~)$/)
          fail("name must be a 1-64 character lowercase hyphenated string")
        name = unquote(val)
        if (name !~ /^[a-z0-9]+(-[a-z0-9]+)*$/ || length(name) > 64)
          fail("name must be a 1-64 character lowercase hyphenated string")
        if (name != want) fail("name does not match its skill folder")
        seen_name = 1
      } else if (key == "description") {
        seen_desc = 1
        if (raw ~ /^[>|][+-]?[0-9]?([ \t]+#.*)?$/) {
          in_block = 1; block_text = 0; next
        }
        if (bad_inline(val)) fail("front matter is not valid YAML")
        if (raw == "" || raw ~ /^(null|Null|NULL|~)$/ || substr(raw, 1, 1) == "#" ||
            substr(raw, 1, 1) == "[" || substr(raw, 1, 1) == "{" || unquote(val) == "")
          fail("description must be a non-empty string")
      } else if (key == "triggers") {
        if (bad_inline(val)) fail("front matter is not valid YAML")
        if (raw != "" && substr(raw, 1, 1) != "#" && substr(raw, 1, 1) != "[")
          fail("triggers must be a list")
      } else if (bad_inline(val)) {
        fail("front matter is not valid YAML")
      }
    }
    END {
      if (failed) exit 1
      if (!done) { print "front matter is not closed"; exit 1 }
      if (!seen_name) { print "front matter has no name"; exit 1 }
      if (!seen_desc) { print "front matter has no description"; exit 1 }
    }
  ' "$1"
}

check_openhands_skill() { # skill
  local dir why first=""
  while IFS= read -r dir; do
    [ -e "$dir/$1/SKILL.md" ] || continue
    if why="$(valid_openhands_skill "$dir/$1/SKILL.md" "$1")"; then
      return 0
    fi
    [ -n "$first" ] || first="$why"
  done < <(skills_dirs openhands)
  if [ -n "$first" ]; then echo "$first"; else echo "no $1 skill in ~/.agents/skills or ~/.openhands/skills"; fi
  return 1
}

# aider has no skill loader. It loads each file in the read: list of
# ~/.aider.conf.yml into every chat, and `aider --show-prompts` prints that
# prompt, read-only files included, without calling a model. Prints the prompt
# with the role prefixes removed; runs in a scratch folder so aider writes nothing.
aider_prompt() {
  local t out rc
  t="$(scratch)" || { echo "no scratch folder"; return 1; }
  out="$(cd "$t" && HOME="$HOME_DIR" run_cmd aider --show-prompts --no-git --no-gitignore \
    --no-analytics --no-check-update --no-show-release-notes --no-show-model-warnings \
    --no-pretty --no-fancy-input --no-detect-urls --no-notifications \
    --chat-history-file /dev/null --input-history-file /dev/null --model gpt-4o)"; rc=$?
  rm -rf "$t"
  [ "$rc" -eq 0 ] || { echo "aider --show-prompts failed: $(last_line "$out")"; return 1; }
  printf '%s\n' "$out" | sed -E 's/^(SYSTEM|USER|ASSISTANT) ?//'
}

# 0 when every non-empty line of the skill file is a line of the prompt.
skill_in_prompt() { # prompt-file skill-file
  awk 'function trim(s) { gsub(/^[ \t]+|[ \t\r]+$/, "", s); return s }
    NR == FNR { seen[trim($0)] = 1; next }
    trim($0) != "" && !(trim($0) in seen) { miss = 1; exit }
    END { exit miss }' "$1" "$2"
}

check_aider_skill() { # skill [prompt]
  local ref="$HOME_DIR/.agents/skills/$1/SKILL.md" prompt="${2:-}"
  valid_skill "$ref" "$1" || { echo "no valid $1 skill in ~/.agents/skills to compare with aider's prompt"; return 1; }
  [ $# -gt 1 ] || prompt="$(aider_prompt)" || { echo "$prompt"; return 1; }
  skill_in_prompt <(printf '%s\n' "$prompt") "$ref" \
    || { echo "aider's prompt does not hold the $1 skill (list its SKILL.md under read: in ~/.aider.conf.yml)"; return 1; }
}

# Use the launcher's interpreter to query the same SDK that OpenHands uses
# for user skills. The SDK output can contain local paths, so keep it private.
check_openhands_skills() {
  local launcher interpreter argument extra rc=0
  launcher="$(command -v openhands)"
  read -r interpreter argument extra <"$launcher"
  case "$interpreter" in
    '#!/usr/bin/env') interpreter="$(command -v "$argument")"; argument="" ;;
    '#!'*) interpreter="${interpreter#\#!}" ;;
    *) interpreter="" ;;
  esac
  if [[ ! "${interpreter##*/}" =~ ^python([0-9]+(\.[0-9]+)?)?$ || ! -x "$interpreter" || -n "$argument$extra" ]]; then
    echo "OpenHands skill discovery is unavailable for this launcher"; return 1
  fi

  HOME="$HOME_DIR" with_timeout "$interpreter" -I -c '
from pathlib import Path

from openhands.sdk.skills import load_user_skills

roots = {Path.home() / config / "skills" for config in (".agents", ".openhands")}
for skill in load_user_skills():
    if not (skill.is_agentskills_format and skill.name and skill.description and skill.source):
        continue
    source = Path(skill.source)
    if source.name == "SKILL.md" and source.parent.parent in roots:
        raise SystemExit(0)
raise SystemExit(3)
' >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) return 0 ;;
    3) echo "OpenHands did not discover a valid user skill" ;;
    142) echo "OpenHands user skill loader timed out after ${CHECK_TIMEOUT}s" ;;
    *) echo "OpenHands user skill loader failed with exit $rc" ;;
  esac
  return 1
}

# aider 0.86 has no MCP client (agentbrew#2155). Ask aider itself, so a release
# that adds one shows up here instead of staying hidden behind a fixed reason.
check_aider_mcp() {
  local help
  help="$(run_cmd aider --help)" || { echo "aider --help failed: $(last_line "$help")"; return 1; }
  if grep -qiE -- '--[a-z-]*mcp' <<<"$help"; then
    echo "aider --help lists an MCP option, but this check cannot verify a memory connection in aider yet"
  else
    echo "aider has no MCP client (aider --help lists no MCP option)"
  fi
  return 1
}

# What Orca lists or aider's prompt holds: read once for many skills.
skill_listing() { # agent
  local out
  case "$1" in
    orca) out="$(run_cmd orca skills installed)" || { echo "orca skills installed failed"; return 1; } ;;
    aider) out="$(aider_prompt)" || { echo "$out"; return 1; } ;;
    *) return 0 ;;
  esac
  printf '%s\n' "$out"
}

# Prints a reason and returns 1 when the tool fails. The listing is the
# skill_listing output, when the caller already has it.
check_skill_named() { # agent skill [listing]
  local dir out
  case "$1" in
    orca)
      if [ $# -gt 2 ]; then out="$3"; else out="$(skill_listing orca)" || { echo "$out"; return 1; }; fi
      grep -qE "^$2 \(" <<<"$out" || { echo "orca does not list $2"; return 1; }
      ;;
    aider) check_aider_skill "$2" ${3+"$3"} ;;
    openhands) check_openhands_skill "$2" ;;
    *)
      while IFS= read -r dir; do
        valid_skill "$dir/$2/SKILL.md" "$2" && return 0
      done < <(skills_dirs "$1")
      echo "no valid $2 skill in the agent's skills folder"; return 1
      ;;
  esac
}

check_skills() { # agent
  local dir out f found
  case "$1" in
    orca)
      out="$(run_cmd orca skills installed)" || { echo "orca skills installed failed"; return 1; }
      grep -qE '^[A-Za-z0-9_.:-]+ \(' <<<"$out" || { echo "orca lists no skills"; return 1; }
      ;;
    openhands) check_openhands_skills ;;
    aider)
      [ -r "$HOME_DIR/.aider.conf.yml" ] || { echo "no ~/.aider.conf.yml, so aider does not read AGENTS.md"; return 1; }
      grep -qE 'AGENTS\.md' "$HOME_DIR/.aider.conf.yml" || { echo "~/.aider.conf.yml does not read AGENTS.md"; return 1; }
      ;;
    *)
      found=no
      while IFS= read -r dir; do
        [ -d "$dir" ] || continue
        found=yes
        for f in "$dir"/*/SKILL.md; do valid_skill "$f" && return 0; done
      done < <(skills_dirs "$1")
      if [ "$found" = no ]; then echo "no skills folder"; else echo "no valid skill in the skills folder"; fi
      return 1
      ;;
  esac
}

# The shape of `mcp list` output that has no memory row, from counts only:
# non-blank lines, "No MCP servers configured" notices, status rows (a line
# with a whole server status word) and other lines. It never quotes a line.
# OpenCode 2.x asks its running server for the list and prints the notice
# with exit 0 when that server reports no servers.
mcp_list_shape() { # output
  local lines notice status kind
  lines="$(grep -c '[^[:space:]]' <<<"$1")"
  notice="$(grep -ciE '^[[:space:]]*No MCP servers configured' <<<"$1")"
  status="$(grep -iE '(^|[^[:alpha:]])(connected|disconnected|enabled|disabled|failed|needs authentication|pending)([^[:alpha:]]|$)' <<<"$1" \
    | grep -civE '^[[:space:]]*No MCP servers configured')"
  if [ "$lines" -eq 0 ]; then kind="empty output"
  elif [ "$notice" -gt 0 ]; then kind="empty list"
  elif [ "$status" -gt 0 ]; then kind="other servers only"
  else kind="unknown row shape"; fi
  echo "$kind ($lines lines: $notice no-servers notice, $status status rows, $((lines - notice - status)) other)"
}

# 0 when the CLI's own `mcp list` shows memory enabled or connected. Otherwise
# it prints one of four fixed reasons: the command failed, timed out, lists no
# memory row, or shows the row not connected. A reason never quotes the output,
# which can hold server endpoints; a missing row adds only its shape counts.
mcp_memory_on() { # cli
  local out rc row
  out="$(run_cmd "$1" mcp list)"; rc=$?
  # perl's alarm ends the command with SIGALRM: exit 128 + 14.
  [ "$rc" -ne 142 ] || { echo "\`$1 mcp list\` timed out after ${CHECK_TIMEOUT}s"; return 1; }
  [ "$rc" -eq 0 ] || { echo "\`$1 mcp list\` failed with exit $rc"; return 1; }
  if [ "$1" = openhands ]; then
    row="$(grep -E '^[[:space:]]*• memory \[' <<<"$out")"
  else
    row="$(grep -iE '^[^[:alnum:]]*memory[: ]' <<<"$out")"
  fi
  [ -n "$row" ] || { echo "\`$1 mcp list\` lists no memory server: $(mcp_list_shape "$out")"; return 1; }
  if [ "$1" = openhands ]; then
    grep -qE '^[[:space:]]*• memory \[✓ enabled\][[:space:]]*$' <<<"$row" && return 0
  else
    # Whole words only: "disconnected" and "not connected" stay red.
    grep -iE '(^|[^[:alpha:]])(connected|enabled)([^[:alpha:]]|$)' <<<"$row" \
      | grep -qviE 'not (connected|enabled)' && return 0
  fi
  echo "\`$1 mcp list\` shows the memory server not connected or enabled"; return 1
}

check_mcp() { # agent
  case "$1" in
    kimi)
      python3 "$here/kimi-mcp.py" "$CHECK_TIMEOUT" || {
        if [ "$?" -eq 1 ]; then echo "Kimi does not show global memory enabled"
        else echo "Kimi MCP API unavailable"; fi
        return 1
      } ;;
    claude-code | codex | opencode | openhands) mcp_memory_on "$(agent_cli "$1")" ;;
    orca)
      local cli why
      for cli in claude codex; do
        why="$(mcp_memory_on "$cli")" || { echo "Orca runs $cli, and $why"; return 1; }
      done ;;
    aider) check_aider_mcp ;;
    *) echo "no MCP check for this agent yet"; return 1 ;;
  esac
}

check_guard() { # agent
  local out
  out="$(bash "$GUARD_CHECK" --revision "$revision" "$1" 2>&1 </dev/null)"
  grep -qxF "revamp-tool-check: $1 guard-hooks $revision pass" <<<"$out" || { echo "the guard fixture failed"; return 1; }
}

rulesync_targets() {
  case "$1" in
    claude-code) echo claudecode ;;
    codex) echo codexcli ;;
    opencode) echo opencode ;;
    orca) echo claudecode,codexcli ;;
    kimi | openhands | aider) echo agentsmd ;;
  esac
}

check_rulesync() { # agent
  local t
  command -v rulesync >/dev/null 2>&1 || { echo "rulesync is not installed"; return 1; }
  t="$(scratch)" || { echo "no scratch folder"; return 1; }
  mkdir -p "$t/proj/.rulesync/rules" "$t/home"
  printf -- '---\nroot: true\ntargets: ["*"]\n---\nrule-agent-check\n' >"$t/proj/.rulesync/rules/overview.md"
  local target reason=""
  target="$(rulesync_targets "$1")"
  if ! (cd "$t/proj" && HOME="$t/home" with_timeout rulesync generate --targets "$target" --features rules >/dev/null 2>&1); then
    reason="rulesync generate failed for $target"
  elif [ "$target" = agentsmd ]; then
    # The shared root rule must be in the file the agent reads.
    grep -qxF 'rule-agent-check' "$t/proj/AGENTS.md" 2>/dev/null \
      || reason="rulesync did not render the complete rule in AGENTS.md for $1"
  elif ! grep -rqs --exclude-dir=.rulesync rule-agent-check "$t/proj"; then
    reason="rulesync did not render a rule for $target"
  fi
  rm -rf "$t"
  [ -z "$reason" ] || { echo "$reason"; return 1; }
}

# The task skills (replace-list rows X02 to X04): each skill folder of the
# tasks.md checkout must be in the agent's skills. Names every missing skill
# and the reason for the first one.
check_tasks() { # agent
  local f name listing why first="" missing="" total=0 bad=0
  listing="$(skill_listing "$1")" || { echo "$listing"; return 1; }
  for f in "$TASKSMD"/skills/*/SKILL.md; do
    [ -e "$f" ] || continue
    name="$(basename "$(dirname "$f")")"
    total=$((total + 1))
    why="$(check_skill_named "$1" "$name" "$listing")" && continue
    bad=$((bad + 1)); missing="$missing $name"
    [ -n "$first" ] || first="${why##*$'\n'}"
  done
  # No skill to look for is a fail, never a pass for 0 of 0 skills.
  [ "$total" -gt 0 ] || { echo "tasks.md has no plain skill folders (skills/*/SKILL.md)"; return 1; }
  [ "$bad" -eq 0 ] || { echo "$bad of $total tasks.md skills are not in the agent's skills (${missing# }): $first"; return 1; }
}

check_tool() { # agent tool
  case "$2" in
    skills) check_skills "$1" ;;
    tasks) check_tasks "$1" ;;
    mcp) check_mcp "$1" ;;
    guard-hooks) check_guard "$1" ;;
    rulesync) check_rulesync "$1" ;;
    *) check_skill_named "$1" "$2" ;;
  esac
}

mkdir -p "$EVIDENCE_DIR" || { echo "agent-check: cannot make $EVIDENCE_DIR" >&2; exit 64; }
day="$TODAY"
failed=0
for agent in "${agents[@]}"; do
  ev="$EVIDENCE_DIR/$agent-$day.txt"
  result=pass
  body=""
  cli="$(agent_cli "$agent")"
  broken=""
  if ! command -v "$cli" >/dev/null 2>&1; then
    broken="$cli is not installed on this Mac"
  elif ! out="$(run_cmd "$cli" --version)"; then
    broken="$cli is installed but \`$cli --version\` fails: $(last_line "$out")"
  fi
  for tool in ${tools[@]+"${tools[@]}"}; do
    if [ -n "$broken" ]; then
      why="$broken"
    else
      why="$(check_tool "$agent" "$tool")" && why=""
    fi
    if [ -z "$why" ]; then
      body="${body}revamp-tool-check: $agent $tool $revision pass"$'\n'
    else
      result=fail
      body="${body}revamp-tool-check: $agent $tool $revision fail"$'\n'"why: $tool ${why##*$'\n'}"$'\n'
    fi
  done
  if [ ${#tools[@]} -eq 0 ]; then
    result=fail
    body="why: tool-list no tool to check in $AGENT_TOOLS"$'\n'
  fi
  # The task skills line (X02 to X04). It does not change the S22 result.
  tasks_body=""
  tasks_note=""
  case " ${tools[*]-} " in
    *" tasks "*) ;;
    *)
      if [ -n "$broken" ]; then
        why="$broken"
      else
        why="$(check_tasks "$agent")" && why=""
      fi
      if [ -z "$why" ]; then
        tasks_body="revamp-tool-check: $agent tasks $revision pass"$'\n'
        tasks_note=", task skills pass"
      else
        tasks_body="revamp-tool-check: $agent tasks $revision fail"$'\n'"why: tasks ${why##*$'\n'}"$'\n'
        tasks_note=", task skills fail"
      fi
      ;;
  esac
  { printf 'revamp-agent-check: %s %s %s\n' "$agent" "$revision" "$result"; printf '%s%s' "$body" "$tasks_body"; } >"$ev"
  case "$ev" in "$HOME_DIR"/*) shown="~/${ev#"$HOME_DIR"/}" ;; *) shown="$ev" ;; esac
  printf '%s\t%s\t%s\t%s\t%s\n' "$agent" "$result" "$day" "$revision" "$shown" >>"$AGENT_MATRIX"
  echo "$agent: $result ($(grep -c ' pass$' <<<"$body") of ${#tools[@]} tools pass)$tasks_note"
  [ "$result" = pass ] || failed=1
done
exit "$failed"
