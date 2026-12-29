#!/bin/bash
# <!-- scope: human-approved owner goal 2026-10-16: one-step agent-driven install with backup and auto-restore -->
# agentbrew one-step installer. An agent (or a person) runs it from a fresh
# clone; INSTALL.md is the playbook that tells the agent how.
#
# Usage:
#   scripts/install.sh plan                 Explain what will change; change nothing
#   scripts/install.sh run [flags]          Back up, install, set up, heal, verify
#   scripts/install.sh restore [BACKUP_ID]  Put the backed-up settings back (latest by default)
#   scripts/install.sh backups              List backups
#   scripts/install.sh gains                Compare this machine now with the install receipt
#
# Flags for `run` (the answers to the INSTALL.md questions):
#   --no-recommended   Skip the recommended skills and MCP servers
#   --no-auto-repair   Do not install the background repair job (every 30 min); saved as autoRepair off (default: on)
#   --auto-repair      Install it, also after an earlier no. With neither flag, a saved answer stays
#   --no-shell-hook    Do not add the project-detection line to your shell rc file
#   --keep-claude-permissions
#                      Keep Claude Code permission prompts on (config set claudePermissions keep)
#   --no-telemetry     Record "no" to the telemetry question without asking it
#   --yes              Required: confirms the user agreed to the plan
#
# Phases of `run`: preflight -> backup -> build -> link -> setup -> heal ->
# verify -> telemetry question. If build, link, setup, or verify fails, the installer restores the
# backup by itself and exits 1. Heal problems are reported, not fatal.
set -uo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/agentbrew"
BACKUP_ROOT="$STATE_DIR/install-backups"
BIN_DIR="${AGENTBREW_INSTALL_BIN_DIR:-$HOME/.local/bin}"
# The CLI that setup/heal/verify call. Tests point this at a stub.
AGENTBREW_CMD="${AGENTBREW_INSTALL_CLI:-$REPO_DIR/dist/cli.js}"

# What agentbrew writes that no agent definition names. Relative to $HOME.
# The files of each agent come from src/core/agents.yaml (see agent_paths).
EXTRA_PATHS=(
  .claude/codeassist .claude/plugins/installed_plugins.json .claude/plugins/known_marketplaces.json
  .config/agentbrew .config/mcpm .config/opencode/plugin .aider.conf.yml
  .zshrc .bashrc .bash_profile .config/fish/config.fish
  .local/bin/agentbrew
)
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }

usage() { sed -n '3,25p' "$0" | sed -E 's/^# ?//'; }

node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

# The minimum Node.js (major.minor) from package.json "engines", e.g. 20.11.
node_min() {
  sed -n 's/^ *"node": *">= *\([0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' "$REPO_DIR/package.json" | head -n 1
}

# One upgrade command for the version manager that owns `node` on PATH.
node_upgrade_cmd() {
  local path
  path="$(command -v node 2>/dev/null || true)"
  case "$path" in
    */.volta/*) echo "volta install node@22"; return ;;
    */fnm/* | */.fnm/* | */fnm_multishells/*) echo "fnm install 22 && fnm default 22"; return ;;
    */.nvm/*) echo "nvm install 22 && nvm alias default 22"; return ;;
    */mise/*) echo "mise use -g node@22"; return ;;
  esac
  if [ -z "$path" ]; then
    if command -v volta >/dev/null 2>&1; then echo "volta install node@22"; return; fi
    if command -v fnm >/dev/null 2>&1; then echo "fnm install 22 && fnm default 22"; return; fi
    if [ -n "${NVM_DIR:-}" ]; then echo "nvm install 22 && nvm alias default 22"; return; fi
    if command -v mise >/dev/null 2>&1; then echo "mise use -g node@22"; return; fi
  fi
  if command -v brew >/dev/null 2>&1; then echo "brew install node"; else echo "see https://nodejs.org"; fi
}

# Prints a ✗ line and returns 1 when Node.js is missing or older than package.json allows.
check_node() {
  local min found major minor min_major min_minor
  min="$(node_min)"; min="${min:-20.11}"
  min_major="${min%%.*}"; min_minor="${min#*.}"
  if ! command -v node >/dev/null 2>&1; then
    say "  ✗ Node.js is missing; $min+ needed. Install it: $(node_upgrade_cmd)"
    return 1
  fi
  found="$(node --version 2>/dev/null)"; found="${found#v}"
  major="${found%%.*}"; minor="${found#*.}"; minor="${minor%%.*}"
  case "$major$minor" in
    '' | *[!0-9]*)
      say "  ✗ Node.js found, but 'node --version' failed; $min+ needed. Fix: $(node_upgrade_cmd)"
      return 1
      ;;
  esac
  if [ "$major" -gt "$min_major" ] || { [ "$major" -eq "$min_major" ] && [ "$minor" -ge "$min_minor" ]; }; then
    return 0
  fi
  found="$major"
  [ "$major" -eq "$min_major" ] && found="$major.$minor"
  say "  ✗ Node.js $found found; $min+ needed. Upgrade: $(node_upgrade_cmd)"
  return 1
}

preflight() {
  local ok=0
  if ! command -v git >/dev/null 2>&1; then say "  ✗ git is missing (install Xcode Command Line Tools: xcode-select --install)"; ok=1; fi
  check_node || ok=1
  if ! command -v npm >/dev/null 2>&1; then say "  ✗ npm is missing (it ships with Node.js)"; ok=1; fi
  if [ -z "${AGENTBREW_INSTALL_CLI:-}" ] && [ "$(uname -s)-$(uname -m)" = Darwin-arm64 ] &&
    ! node "$REPO_DIR/scripts/native-build-tools.mjs" available; then
    say "  ✗ Native build capability unavailable; restore the matching prebuilt pair or make installed Rust available"
    ok=1
  fi
  if command -v gh >/dev/null 2>&1; then say "  ✓ GitHub CLI found (needed later for 'agentbrew contribute')"
  else say "  - GitHub CLI not found: optional, only for sending fixes upstream (brew install gh)"; fi
  [ "$ok" -eq 0 ] && say "  ✓ git, Node.js $(node_major), npm"
  return "$ok"
}

# Hooks that sync wires into Claude Code by default (hooks/manifest.yaml
# entries for claude-code without `defaultEnabled: false`).
claude_hook_count() {
  awk '
    function done() { if (open && on && cc) n++ }
    /^  - id:/ { done(); open = 1; on = 1; cc = 0; next }
    /^    defaultEnabled: *false/ { on = 0 }
    /^    agents:.*claude-code/ { cc = 1 }
    END { done(); print n + 0 }
  ' "$REPO_DIR/hooks/manifest.yaml"
}

# Approximate size in KB of the always-loaded text agentbrew writes to
# ~/.claude/CLAUDE.md: templates/AGENTS.md plus the recommended catalog rules.
claude_md_kb() {
  local template rules
  template="$(wc -c < "$REPO_DIR/templates/AGENTS.md")"
  rules="$(LC_ALL=C awk '
    function done() { if (rec) total += buf; rec = 0; buf = 0; inc = 0 }
    /^[a-z_]+:/ { done(); sec = ($0 ~ /^rules:/); next }
    !sec { next }
    inc && /^      / { buf += length($0) - 5; next }
    inc && /^ *$/ { buf += 1; next }
    { inc = 0 }
    /^  - name:/ { done(); next }
    /^    recommended: *true/ { rec = 1 }
    /^    content: *\|/ { inc = 1 }
    END { done(); print total + 0 }
  ' "$REPO_DIR/src/catalog.yaml")"
  echo $(( (template + rules + 512) / 1024 ))
}

cmd_plan() {
  say "agentbrew install plan (nothing has changed yet)"
  step "What you need"
  preflight
  say "  - About 5 minutes and about 500 MB of disk (dependencies + build)."
  say "  - A network connection (npm and GitHub)."
  step "What will happen"
  say "  1. Back up your current agent settings to $BACKUP_ROOT/<time>/"
  say "     (the settings, skills and rules of every supported agent; shell rc files)."
  say "  2. Build agentbrew in $REPO_DIR (npm ci, npm run build)."
  say "  3. Link the 'agentbrew' command into $BIN_DIR."
  say "  4. Run 'agentbrew init': detect your agents, install the recommended skills,"
  say "     MCP servers and rules, and write them into each agent's config."
  say "     It also adds a background repair job (every 30 min) and a shell hook,"
  say "     unless you opt out."
  say "     What it changes in Claude Code:"
  say "     - It adds $(claude_hook_count) hooks (hooks/manifest.yaml). After you set a goal with"
  say "       /goal, one blocks file edits until the goal contract is written, and"
  say "       another makes Claude write a retro before it stops."
  say "     - It adds about $(claude_md_kb) KB of always-loaded text to ~/.claude/CLAUDE.md"
  say "       (agentbrew instructions plus the recommended rules)."
  say "     - It turns permission prompts off (bypassPermissions) and allows the tools"
  say "       of every MCP server, unless you pass --keep-claude-permissions"
  say "       (agentbrew config set claudePermissions keep)."
  say "  5. Heal: 'agentbrew status --fix' repairs any drift it finds."
  say "  6. Verify: 'agentbrew lint', then the doctor 'agentbrew status --ci'."
  say "  7. Ask one question, only when this build has a project key: share anonymous"
  say "     performance numbers? With no key, nothing is asked or printed (see Your choices)."
  step "If something goes wrong"
  say "  A critical error in steps 2-4 or 6 restores the backup automatically."
  say "  You can also undo by hand any time: bash $REPO_DIR/scripts/install.sh restore"
  step "Your choices (the agent asks you these)"
  say "  - Install the recommended skills and MCP servers? (default yes)"
  say "  - Install the background repair job? (default yes; a saved answer stays)"
  say "  - Add the project-detection hook to your shell rc file? (default yes)"
  say "  - Keep Claude Code permission prompts on? (default no: prompts off)"
  say "  - Share anonymous performance numbers? Asked last, in your terminal, with an"
  say "    example event and the privacy promise. Nothing is sent unless you say yes"
  say "    (Enter counts as yes). --no-telemetry answers no without the question."
  say "    Asked only when this build has a project key; with none, nothing can be sent,"
  say "    nobody is asked, and the installer prints nothing about telemetry."
}

# Backup ids are timestamps, so the glob's sort order is oldest first.
# A second backup in one second ends in -02, -03. Sort the bare names: a glob
# with a trailing slash puts "<time>-02/" before "<time>/".
latest_backup() {
  local d
  for d in "$BACKUP_ROOT"/*/; do [ -d "$d" ] && basename "$d"; done | LC_ALL=C sort | tail -n 1
}

# Each file and folder that the agent definitions name, relative to $HOME. Plain
# awk: the backup runs before the build, so node modules may not exist yet.
agent_paths() {
  local code=".config/Code/User"
  [ "$(uname -s)" = Darwin ] && code="Library/Application Support/Code/User"
  awk -v code="$code" '
    /^ *(skillsDir|rulesFile|commandsDir|agentsDir|hooksFile|mcpConfig|file): +~\// {
      sub(/^ *[A-Za-z]+: +~\//, ""); sub(/ +#.*$/, ""); print
    }
    /^ *extensionId:/ { ext = $2 }
    /^ *filename:/ { print code "/globalStorage/" ext "/settings/" $2 }
    /^ *mcpConfigVscodeMcp: *true/ { print code "/mcp.json" }
  ' "$REPO_DIR/src/core/agents.yaml"
}

# Where an env override of src/core/agents.ts moves a definition path to.
# Fails when no override applies.
override_path() {
  local base="" rest=""
  case "$1" in
    .claude/*) base="${CLAUDE_CONFIG_DIR:-}"; rest="${1#.claude}" ;;
    .copilot/*) base="${XDG_CONFIG_HOME:+$XDG_CONFIG_HOME/copilot}"; rest="${1#.copilot}" ;;
  esac
  case "$base" in /*) printf '%s%s\n' "$base" "$rest" ;; *) return 1 ;; esac
}

# All paths to back up, relative to $HOME. A path that an override moves out of
# $HOME is printed as an absolute path.
backup_paths() {
  local rel moved home orca="Library/Application Support/orca"
  {
    agent_paths
    printf '%s\n' "${EXTRA_PATHS[@]}"
  } | while IFS= read -r rel; do
    printf '%s\n' "$rel"
    if moved="$(override_path "$rel")"; then printf '%s\n' "${moved#"$HOME"/}"; fi
    # Orca keeps more Codex homes; sync writes the Codex files into each one.
    case "$rel" in
      .codex/*)
        for home in "$HOME/$orca/codex-runtime-home/home" "$HOME/$orca/codex-accounts"/*/home; do
          [ -d "$home" ] && printf '%s/%s\n' "${home#"$HOME"/}" "${rel#.codex/}"
        done
        ;;
    esac
  done | awk '!seen[$0]++'
}

full_path() { case "$1" in /*) printf '%s' "$1" ;; *) printf '%s/%s' "$HOME" "$1" ;; esac; }

# The path that a chain of links ends at. It can be a path with no file yet.
link_end() {
  local path="$1" next hops=0
  while [ -L "$path" ]; do
    hops=$((hops + 1))
    [ "$hops" -le 40 ] || return 1
    next="$(readlink "$path")" || return 1
    case "$next" in /*) path="$next" ;; *) path="$(dirname "$path")/$next" ;; esac
  done
  printf '%s' "$path"
}

# A linked folder that holds $HOME, the backups or this clone is too wide to
# copy and to put back.
holds_more_than_settings() {
  local target inner
  target="$(cd -P "$1" && pwd -P)" || return 0
  for inner in "$HOME" "$BACKUP_ROOT" "$REPO_DIR"; do
    inner="$(cd -P "$inner" && pwd -P)" || return 0
    case "$inner/" in "${target%/}"/*) return 0 ;; esac
  done
  return 1
}

# tar keeps a link as a link, but a change goes into the file behind it. Keep a
# copy of that file or folder too: one "kind number target" line in links.txt.
backup_link_target() {
  local dir="$1" rel="$2" n="$3" target
  if ! target="$(link_end "$(full_path "$rel")")"; then
    printf '%s\n' "$(full_path "$rel")" >> "$dir/uncovered.txt"
  elif [ ! -e "$target" ]; then
    printf 'none\t%s\t%s\n' "$n" "$target" >> "$dir/links.txt"
  elif [ -d "$target" ] && holds_more_than_settings "$target"; then
    printf '%s\n' "$target" >> "$dir/uncovered.txt"
  elif [ -d "$target" ]; then
    cp -Rp "$target" "$dir/targets/$n" && printf 'dir\t%s\t%s\n' "$n" "$target" >> "$dir/links.txt"
  else
    cp -p "$target" "$dir/targets/$n" && printf 'file\t%s\t%s\n' "$n" "$target" >> "$dir/links.txt"
  fi
}

# Keep changed targets under set-aside before restoring the saved content.
restore_link_targets() {
  local dir="$1" aside="$2" kind n target
  [ -f "$dir/links.txt" ] || return 0
  while IFS=$'\t' read -r kind n target; do
    if [ "$kind" = file ] && [ -f "$target" ] && [ ! -L "$target" ]; then
      cmp -s "$dir/targets/$n" "$target" && continue
    fi
    if [ -e "$target" ] || [ -L "$target" ]; then
      mkdir -p "$aside/link-targets" && mv "$target" "$aside/link-targets/$n" || return 1
    fi
    case "$kind" in
      file) mkdir -p "$(dirname "$target")" && cp -p "$dir/targets/$n" "$target" || return 1 ;;
      dir) cp -Rp "$dir/targets/$n" "$target" || return 1 ;;
    esac
  done < "$dir/links.txt"
}

do_backup() {
  local id base dir rel plist existing=() all=() inside=() outside=() links=0 count=1
  # The backup holds settings that can have tokens: only the user may read it.
  mkdir -p "$BACKUP_ROOT" && chmod 700 "$BACKUP_ROOT" || return 1
  base="$(date +%Y%m%d-%H%M%S)"
  id="$base"
  # Never write into a backup that is there already.
  until dir="$BACKUP_ROOT/$id" && mkdir -m 700 "$dir" 2>/dev/null; do
    [ -e "$dir" ] || return 1
    count=$((count + 1))
    id="$base-$(printf '%02d' "$count")"
  done
  : > "$dir/absent.txt"
  : > "$dir/uncovered.txt"
  while IFS= read -r rel; do all+=("$rel"); done < <(backup_paths)
  # A list without the agent files would call a partial backup a full one.
  [ -n "$(agent_paths)" ] || return 1
  for rel in "${all[@]}"; do
    if [ -e "$(full_path "$rel")" ] || [ -L "$(full_path "$rel")" ]; then existing+=("$rel"); else printf '%s\n' "$rel" >> "$dir/absent.txt"; fi
  done
  if [ -d "$LAUNCH_AGENTS_DIR" ]; then
    : > "$dir/launchagents.txt"
    for plist in "$LAUNCH_AGENTS_DIR"/com.agentbrew.*.plist; do
      [ -e "$plist" ] && printf 'Library/LaunchAgents/%s\n' "$(basename "$plist")" >> "$dir/launchagents.txt"
    done
    while IFS= read -r rel; do [ -n "$rel" ] && existing+=("$rel"); done < "$dir/launchagents.txt"
  fi
  : > "$dir/links.txt"
  mkdir -p "$dir/targets" || return 1
  for rel in ${existing[@]+"${existing[@]}"}; do
    # The launcher is a link to a build, not to a setting.
    [ -L "$(full_path "$rel")" ] && [ "$rel" != .local/bin/agentbrew ] || continue
    links=$((links + 1))
    backup_link_target "$dir" "$rel" "$links" || return 1
  done
  # Paths outside $HOME go into a second archive that keeps them absolute (-P).
  for rel in ${existing[@]+"${existing[@]}"}; do
    case "$rel" in /*) outside+=("$rel") ;; *) inside+=("$rel") ;; esac
  done
  if [ "${#inside[@]}" -gt 0 ]; then
    (cd "$HOME" && tar -czf "$dir/files.tar.gz" "${inside[@]}") || return 1
  else
    tar -czf "$dir/files.tar.gz" -T /dev/null || return 1
  fi
  if [ "${#outside[@]}" -gt 0 ]; then
    tar -cPzf "$dir/outside.tar.gz" "${outside[@]}" || return 1
  fi
  printf '%s\n' "${existing[@]+"${existing[@]}"}" > "$dir/present.txt"
  printf 'created=%s\nrepo=%s\n' "$id" "$REPO_DIR" > "$dir/manifest.txt"
  BACKUP_ID="$id"
  say "  ✓ Backed up ${#existing[@]} item(s) to $dir"
  # A path outside the backup is named, not a failure: only a restore depends on it.
  name_uncovered "$dir" || :
}

# Name each path the backup does not hold. Fails when there is one.
name_uncovered() {
  local path
  [ -s "$1/uncovered.txt" ] || return 0
  while IFS= read -r path; do say "  ! Not covered by the backup, check it by hand: $path"; done < "$1/uncovered.txt"
  return 1
}

# Move path $1 (relative to $HOME, or absolute) into folder $2: a restore must
# not destroy what was made after the backup.
set_aside() {
  local src dest="$2/$1"
  case "$1" in /*) dest="$2/outside-home$1" ;; esac
  src="$(full_path "$1")"
  [ -e "$src" ] || [ -L "$src" ] || return 0
  mkdir -p "$(dirname "$dest")" && mv "$src" "$dest"
}

# The account's home folder from the user directory. On macOS this lookup goes
# through Open Directory and can block for minutes. Tests set
# AGENTBREW_INSTALL_ACCOUNT_HOME to skip it; set but empty means the lookup
# failed.
account_home() {
  if [ -n "${AGENTBREW_INSTALL_ACCOUNT_HOME+set}" ]; then
    [ -n "$AGENTBREW_INSTALL_ACCOUNT_HOME" ] || return 1
    printf '%s\n' "$AGENTBREW_INSTALL_ACCOUNT_HOME"
    return 0
  fi
  eval "echo ~$(id -un)" 2>/dev/null
}

# launchd is per user, not per HOME: change it only when HOME is the user's
# own home folder, never from a scratch HOME (a test or a sandbox).
home_is_users_home() {
  local real
  real="$(account_home)" || return 1
  [ -n "$real" ] && [ "$(cd "$HOME" 2>/dev/null && pwd -P)" = "$(cd "$real" 2>/dev/null && pwd -P)" ]
}

do_restore() {
  local id="${1:-$(latest_backup)}" dir rel plist
  local preserve_launcher="${2:-0}" exclude=()
  [ -n "$id" ] || { say "No backup found in $BACKUP_ROOT"; return 1; }
  dir="$BACKUP_ROOT/$id"
  [ -f "$dir/files.tar.gz" ] || { say "Backup $id not found in $BACKUP_ROOT"; return 1; }
  # Unload agentbrew LaunchAgents that the failed install added.
  if [ -d "$LAUNCH_AGENTS_DIR" ]; then
    for plist in "$LAUNCH_AGENTS_DIR"/com.agentbrew.*.plist; do
      [ -e "$plist" ] || continue
      rel="Library/LaunchAgents/$(basename "$plist")"
      if ! grep -qxF "$rel" "$dir/launchagents.txt" 2>/dev/null; then
        if home_is_users_home; then
          launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
        fi
        rm -f "$plist"
      fi
    done
  fi
  # Move away what did not exist before, then put back what did.
  local aside
  aside="$dir/set-aside/$(date +%s)-$$"
  while IFS= read -r rel; do
    [ -z "$rel" ] || set_aside "$rel" "$aside" || return 1
  done < "$dir/absent.txt"
  if [ "$preserve_launcher" = 1 ]; then
    exclude=(--exclude .local/bin/agentbrew)
  fi
  while IFS= read -r rel; do
    if [ "$preserve_launcher" = 1 ] && [ "$rel" = .local/bin/agentbrew ]; then continue; fi
    # A folder can hold files made after the backup: move it, never delete it.
    [ -z "$rel" ] || set_aside "$rel" "$aside" || return 1
  done < "$dir/present.txt"
  # -P: a parent folder can be a link (~/.claude in a dotfiles repo). Without it
  # tar refuses to write through the link, after the files are already removed.
  (cd "$HOME" && tar ${exclude[@]+"${exclude[@]}"} -xPzf "$dir/files.tar.gz") || return 1
  if [ -f "$dir/outside.tar.gz" ]; then tar -xPzf "$dir/outside.tar.gz" || return 1; fi
  restore_link_targets "$dir" "$aside" || return 1
  say "  ✓ Restored your settings from backup $id"
  [ ! -d "$aside" ] || say "  - What the restore replaced, new files included, was moved to $aside"
  RESTORE_COMPLETE=1
  name_uncovered "$dir" || RESTORE_COMPLETE=0
}

# ── Install receipt (state-dir scope; kept until the user deletes it) ─────
# `run` measures the agent setup before it changes anything, so the gains of
# the install can be shown later (`install.sh gains`). Plain shell: node may
# not exist yet. install-before.json is written once and never overwritten,
# so a repeated run keeps the true before. When dotfiles installs agentbrew,
# dotfiles' own receipt holds the earlier, truer before.
receipt_dir() { printf '%s/agentbrew' "${XDG_STATE_HOME:-$HOME/.local/state}"; }
_claude_dir() { printf '%s' "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"; }
measure_claude_skills() {
  local n=0 entry
  for entry in "$(_claude_dir)/skills"/*; do [ -e "$entry" ] && n=$((n + 1)); done
  printf '%s\n' "$n"
}
measure_claude_hooks() {
  local f n
  f="$(_claude_dir)/settings.json"
  [ -f "$f" ] || { printf '0\n'; return; }
  # Count the "command" key only; "type": "command" holds the same word.
  n="$(grep -o '"command"[[:space:]]*:' "$f" 2>/dev/null | wc -l | tr -d ' ')"
  printf '%s\n' "${n:-0}"
}
measure_claude_md_bytes() {
  local f
  f="$(_claude_dir)/CLAUDE.md"
  [ -f "$f" ] && wc -c <"$f" | tr -d ' ' || printf '0\n'
}
measure_claude_permissions() {
  local f mode
  f="$(_claude_dir)/settings.json"
  [ -f "$f" ] || { printf 'none\n'; return; }
  mode="$(grep -o '"defaultMode"[[:space:]]*:[[:space:]]*"[A-Za-z]*"' "$f" 2>/dev/null | head -1 | sed -E 's/.*"([A-Za-z]*)"$/\1/')"
  printf '%s\n' "${mode:-default}"
}
measure_launchagents() {
  local n=0 plist
  for plist in "$HOME/Library/LaunchAgents"/*.plist; do [ -e "$plist" ] && n=$((n + 1)); done
  printf '%s\n' "$n"
}
_receipt_now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

receipt_begin() {
  local dir
  dir="$(receipt_dir)"
  mkdir -p "$dir" 2>/dev/null || return 0
  RECEIPT_STARTED_AT="$(_receipt_now)"
  RECEIPT_START_S="$(date +%s)"
  # A machine with a "before" record was installed earlier: this run is a re-run.
  RECEIPT_FIRST_RUN=1
  [ -s "$dir/install-before.json" ] && RECEIPT_FIRST_RUN=0 && return 0
  printf '{"taken_at":"%s","launchagents":%s,"claude_skills":%s,"claude_hooks":%s,"claude_md_bytes":%s,"claude_permissions":"%s"}\n' \
    "$RECEIPT_STARTED_AT" "$(measure_launchagents)" "$(measure_claude_skills)" "$(measure_claude_hooks)" \
    "$(measure_claude_md_bytes)" "$(measure_claude_permissions)" >"$dir/install-before.json" 2>/dev/null || true
}

# receipt_finish <true|false> [failed step]: a record, never a failing step.
receipt_finish() {
  [ -n "${RECEIPT_START_S:-}" ] || return 0
  local dir before failed=""
  dir="$(receipt_dir)"
  before="$(cat "$dir/install-before.json" 2>/dev/null)" || before=""
  [ -n "$before" ] || before="null"
  [ -z "${2:-}" ] || failed=",\"failed_step\":\"$(printf '%s' "$2" | tr -d '"\\')\""
  printf '{"before":%s,"run":{"started_at":"%s","finished_at":"%s","seconds":%s,"ok":%s%s}}\n' \
    "$before" "$RECEIPT_STARTED_AT" "$(_receipt_now)" "$(($(date +%s) - RECEIPT_START_S))" "$1" "$failed" \
    >"$dir/install-receipt.json" 2>/dev/null || true
  RECEIPT_START_S=""
}

cmd_gains() {
  local receipt
  receipt="$(receipt_dir)/install-receipt.json"
  [ -s "$receipt" ] || { say "No install receipt yet. 'install.sh run' saves one; then run this again."; return 0; }
  command -v node >/dev/null 2>&1 || { say "install.sh gains needs node."; return 1; }
  RECEIPT="$receipt" NOW_LA="$(measure_launchagents)" NOW_SKILLS="$(measure_claude_skills)" \
    NOW_HOOKS="$(measure_claude_hooks)" NOW_MD="$(measure_claude_md_bytes)" NOW_PERMS="$(measure_claude_permissions)" \
    node -e '
const r = JSON.parse(require("fs").readFileSync(process.env.RECEIPT, "utf-8"));
const b = r.before || {}; const e = process.env;
const v = (x) => (x === undefined || x === null ? "n/a" : String(x));
const row = (name, before, now) => console.log(name.padEnd(22) + v(before).padStart(10) + v(now).padStart(10));
console.log(`Since the install (${v(b.taken_at)})`);
console.log("Metric".padEnd(22) + "Before".padStart(10) + "Now".padStart(10));
row("LaunchAgents", b.launchagents, e.NOW_LA);
row("Claude skills", b.claude_skills, e.NOW_SKILLS);
row("Claude hooks", b.claude_hooks, e.NOW_HOOKS);
row("CLAUDE.md (bytes)", b.claude_md_bytes, e.NOW_MD);
row("Claude permissions", b.claude_permissions, e.NOW_PERMS);
const s = r.run && r.run.seconds;
if (Number.isFinite(s)) {
  const t = s >= 60 ? Math.round(s / 60) + " min" : s + " s";
  console.log("Time to configured: " + t + (r.run.ok ? "" : " (the run did not finish: " + v(r.run.failed_step) + ")"));
}
'
}

launcher_identity() {
  local path="$HOME/.local/bin/agentbrew" inode target
  [ -L "$path" ] || return 1
  inode="$(stat -f '%d:%i:%u:%p' "$path")" || return 1
  target="$(readlink "$path")" || return 1
  printf '%s:%s\n' "$inode" "$target"
}

critical() {
  receipt_finish false "$1"
  say ""
  say "✗ Critical error during $1. Restoring your previous settings..."
  if do_restore "$BACKUP_ID" "${2:-0}"; then
    if [ "$RESTORE_COMPLETE" -eq 1 ]; then
      say "Your machine is back to how it was before the install."
    else
      say "The backed-up files are restored. The paths named above are not in the backup."
    fi
  else
    say "Automatic restore failed. Restore by hand: bash $REPO_DIR/scripts/install.sh restore $BACKUP_ID"
  fi
  say "Please report it: https://github.com/fyodoriv/agentbrew/issues (attach the output above)."
  exit 1
}

cmd_run() {
  local yes=0 recommended=1 auto_repair="" shell_hook=1 keep_perms=0 telemetry=1 init_args=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --yes) yes=1 ;;
      --no-recommended) recommended=0 ;;
      --auto-repair) auto_repair=1 ;;
      --no-auto-repair) auto_repair=0 ;;
      --no-shell-hook) shell_hook=0 ;;
      --keep-claude-permissions) keep_perms=1 ;;
      --no-telemetry) telemetry=0 ;;
      *) say "Unknown flag: $1"; usage; exit 2 ;;
    esac
    shift
  done
  [ "$yes" -eq 1 ] || { say "Show the plan first (install.sh plan), then rerun with --yes."; exit 2; }
  # The installer asks the telemetry question itself, as its last step; its own commands must not.
  export AGENTBREW_TELEMETRY_ASK=0
  # Before anything changes: the "before" half of the install receipt.
  receipt_begin

  step "1/7 Check prerequisites"
  preflight || { say "Install the missing tools above, then run again. Nothing was changed."; exit 1; }

  step "2/7 Back up current settings"
  BACKUP_ID=""
  do_backup || { say "Backup failed, so nothing was changed."; exit 1; }

  step "3/7 Build agentbrew"
  if [ -z "${AGENTBREW_INSTALL_CLI:-}" ]; then
    local launcher_before="" preserve_launcher=0
    if [ "$(uname -s)-$(uname -m)" = Darwin-arm64 ] &&
      grep -qxF .local/bin/agentbrew "$BACKUP_ROOT/$BACKUP_ID/present.txt"; then
      launcher_before="$(launcher_identity || true)"
    fi
    if ! (cd "$REPO_DIR" && npm ci --no-audit --no-fund && npm run build); then
      if [ -n "$launcher_before" ] && [ "$launcher_before" = "$(launcher_identity || true)" ]; then
        preserve_launcher=1
      fi
      critical "the build" "$preserve_launcher"
    fi
  else
    say "  (using $AGENTBREW_CMD)"
  fi

  step "4/7 Link the agentbrew command"
  { mkdir -p "$BIN_DIR" && ln -sf "$AGENTBREW_CMD" "$BIN_DIR/agentbrew"; } || critical "linking the command"
  case ":$PATH:" in *":$BIN_DIR:"*) ;; *) say "  ! $BIN_DIR is not on your PATH. Add it to your shell rc file." ;; esac

  step "5/7 Set up your agents"
  [ "$recommended" -eq 1 ] || init_args+=(--skip-install)
  [ "$auto_repair" != 0 ] || export AGENTBREW_NO_AUTO_SYNC=1
  [ "$shell_hook" -eq 1 ] || export AGENTBREW_NO_SHELL_HOOK=1
  if [ "$keep_perms" -eq 1 ]; then
    # Through the CLI, by the path the installer already uses: it validates and owns every setting.
    "$AGENTBREW_CMD" config set claudePermissions keep || critical "saving claudePermissions keep"
    say "  ✓ Claude Code permission prompts stay on (agentbrew config set claudePermissions keep)"
  fi
  # Save the repair-job answer before init, so init and every later run honor it.
  # With no flag there is no answer: a saved one stays, and the first install saves on.
  local repair_answer=on saved_repair=""
  [ "$auto_repair" != 0 ] || repair_answer=off
  if [ -z "$auto_repair" ]; then
    if ! saved_repair="$(AGENTBREW_NO_AUTO_INIT=1 "$AGENTBREW_CMD" config --json | node -e '
      try {
        const { settings } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        const row = settings.find(item => item.key === "autoRepair");
        if (row.source === "state.yaml") console.log(row.value);
        else if (row.source !== "default") process.exit(1);
      } catch { process.exit(1); }
    ')"; then
      say "  ! Could not read autoRepair. Leaving repair off for this install. Check agentbrew config --json."
      export AGENTBREW_NO_AUTO_SYNC=1
      saved_repair=unreadable
    fi
  fi
  if [ -z "$saved_repair" ]; then
    if ! "$AGENTBREW_CMD" config set autoRepair "$repair_answer"; then
      say "  ! Could not save autoRepair. Leaving repair off for this install. Run agentbrew config set autoRepair $repair_answer."
      export AGENTBREW_NO_AUTO_SYNC=1
    fi
  elif [ "$saved_repair" != unreadable ]; then
    [ "$saved_repair" != off ] || export AGENTBREW_NO_AUTO_SYNC=1
    say "  - Background repair: your saved answer ($saved_repair) stays. Change it: --auto-repair or --no-auto-repair"
  fi
  AGENTBREW_NO_AUTO_INIT=1 "$AGENTBREW_CMD" init ${init_args[@]+"${init_args[@]}"} || critical "agent setup (agentbrew init)"

  step "6/7 Heal"
  if ! "$AGENTBREW_CMD" status --fix; then
    say "  ! Some drift could not be repaired. Your setup works; run 'agentbrew status' to see what is left."
  fi

  step "7/7 Verify"
  "$AGENTBREW_CMD" lint --own-content-warns || critical "verification (agentbrew lint)"
  # The install event: how long the install took to reach a clean status check. The
  # clean check is this run, so no second status run is needed. Seconds, as the receipt counts them.
  local status_clean=1 clean_at_s
  "$AGENTBREW_CMD" status --ci || { status_clean=0; say "  ! The doctor (agentbrew status --ci) found drift; each line above names its fix."; }
  clean_at_s="$(date +%s)"

  # The telemetry question, loud and last, so it is never lost in build output.
  # In a terminal it asks [Y/n]. With no terminal it asks nothing and the answer
  # stays unset. A stored answer is kept: a re-install never asks again.
  # With no project key (a fork that empties the key file) nothing can be sent:
  # the command then asks nothing and prints nothing.
  [ "$telemetry" -eq 1 ] || export AGENTBREW_TELEMETRY=0
  "$AGENTBREW_CMD" telemetry ask || say "  ! Could not save the answer. Nothing is sent. Answer later: agentbrew telemetry on | off"

  # One install event, after the question: a yes covers only later events. It holds a
  # number (ms) and a boolean (a clean status check), never a path or a name. It is
  # written to the local log whatever the answer; only a yes sends it. Only the first
  # install of a machine counts: a re-run is fast and would pull the median down. With
  # no start time (the receipt folder could not be made) there is no number to record.
  if [ -n "${RECEIPT_START_S:-}" ] && [ "${RECEIPT_FIRST_RUN:-0}" -eq 1 ]; then
    local event_args=(--ms "$(((clean_at_s - RECEIPT_START_S) * 1000))")
    [ "$status_clean" -eq 1 ] && event_args+=(--ok)
    "$AGENTBREW_CMD" telemetry record-install "${event_args[@]}" 2>/dev/null || true
  fi

  receipt_finish true
  step "Done"
  say "agentbrew is installed. Backup: $BACKUP_ROOT/$BACKUP_ID"
  say "Undo any time: bash $REPO_DIR/scripts/install.sh restore $BACKUP_ID"
  say "See what it does on your machine: agentbrew metrics"
  say "See what the install changed (now, and again in a week): bash $REPO_DIR/scripts/install.sh gains"
  say ""
  say "Found something to fix in agentbrew while installing? Send it upstream:"
  say "  cd $REPO_DIR && git switch -c fix/<short-name>"
  say "  # change the code, add a test and update the docs, then run: npm run verify"
  say "  agentbrew contribute --dry-run && agentbrew contribute"
}

case "${1:-}" in
  plan) cmd_plan ;;
  run) shift; cmd_run "$@" ;;
  restore) shift; do_restore "${1:-}" ;;
  gains) cmd_gains ;;
  backups) ls -1 "$BACKUP_ROOT" 2>/dev/null || say "No backups yet." ;;
  -h|--help|help|"") usage ;;
  *) say "Unknown command: $1"; usage; exit 2 ;;
esac
