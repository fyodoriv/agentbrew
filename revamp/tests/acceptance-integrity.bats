#!/usr/bin/env bats
# Negative and positive controls for the acceptance suite.
# Each test runs the REAL story function (story_SNN from helpers.bash), the
# real replace-list rows, run.sh and dashboard_stories.py against fixtures:
# stub commands first on PATH and small git repos under $BATS_TEST_TMPDIR.
# Exit status of a story: 0 green, 1 red, 2 incomplete.
# Run: heavy-run bats revamp/tests/acceptance-integrity.bats

REAL_DIR="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"

setup() {
  T="$BATS_TEST_TMPDIR"
  unset BASH_ENV ENV
  local jq_bin rg_bin cz_bin py_bin
  jq_bin="$(PATH=/opt/homebrew/bin:/usr/local/bin:$PATH command -v jq)"
  rg_bin="$(command -v rg)"; cz_bin="$(command -v chezmoi || true)"; py_bin="$(command -v python3)"
  mkdir -p "$T/bin" "$T/sys" "$T/home/Library/LaunchAgents" "$T/home/.config" "$T/apps/tooling" "$T/launchd/loaded"
  ln -s "$jq_bin" "$T/sys/jq"; ln -s "$rg_bin" "$T/sys/rg"; ln -s "$py_bin" "$T/sys/python3"
  [ -z "$cz_bin" ] || ln -s "$cz_bin" "$T/sys/chezmoi"
  export PATH="$T/bin:$T/sys:/usr/bin:/bin:/usr/sbin:/sbin"
  export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
  : >"$GIT_CONFIG_GLOBAL"
  export GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture@example.com
  export GIT_COMMITTER_NAME=fixture GIT_COMMITTER_EMAIL=fixture@example.com
  export REVAMP_APPS="$T/apps" REVAMP_HOME="$T/home" REVAMP_REF=HEAD
  export REVAMP_GH_REPOS="fixture/one" REVAMP_TASKS_APPS="app1"
  export REVAMP_MANIFEST="$T/manifest.tsv" REVAMP_DECISIONS="$T/decisions.tsv"
  export REVAMP_LAUNCHD_SNAPSHOT="$T/launchd-before-M7.tsv" REVAMP_DEFAULTS_JSON="$T/defaults.json"
  export FIX="$T"
  cp "$REAL_DIR/replacements.tsv" "$REVAMP_MANIFEST"
  cp "$REAL_DIR/decisions.tsv" "$REVAMP_DECISIONS"
  # shellcheck source=helpers.bash
  source "$REAL_DIR/tests/helpers.bash"
  for r in tooling/agentbrew tooling/dotfiles tooling/tasks.md careerbrew; do mkrepo "$T/apps/$r"; done
  stub_launchctl
}

# ------------------------------------------------------------------ fixtures

stub() { # name; body on stdin
  { echo '#!/bin/bash'; cat; } >"$T/bin/$1"; chmod +x "$T/bin/$1"
}

mkrepo() { # path [file...]: a repo with one commit and a bare origin
  mkdir -p "$1"; git -C "$1" init -q -b main
  echo seed >"$1/README.md"; git -C "$1" add -A; git -C "$1" commit -qm seed
  git init -q --bare "$1.origin.git"; git -C "$1" remote add origin "$1.origin.git"
  git -C "$1" push -q origin main
}

commit_files() { # repo file...: create and commit files
  local r="$1" f; shift
  for f in "$@"; do mkdir -p "$(dirname "$r/$f")"; echo "$f $RANDOM" >"$r/$f"; done
  git -C "$r" add -A; git -C "$r" commit -qm "add $*"
}

tag_all() {
  local r
  for r in tooling/agentbrew tooling/dotfiles tooling/tasks.md careerbrew; do
    git -C "$T/apps/$r" tag pre-revamp-2026-12; git -C "$T/apps/$r" push -q origin pre-revamp-2026-12
  done
}

set_upstream() { # id=value ...: replace the upstream_pr cell of fixture manifest rows
  local pair
  for pair in "$@"; do
    awk -F'\t' -v OFS='\t' -v id="${pair%%=*}" -v v="${pair#*=}" '$1 == id { $6 = v } { print }' \
      "$REVAMP_MANIFEST" >"$T/m.tmp" && mv "$T/m.tmp" "$REVAMP_MANIFEST"
  done
}

stub_gh() { # pr list, issue list and pr view read fixture files; GH_FAIL=1 fails
  stub gh <<'EOF'
[ -z "$GH_FAIL" ] || { echo "error connecting to api.github.com" >&2; exit 1; }
case "$1 $2" in
  "pr list") cat "$FIX/gh-prs.json" ;;
  "issue list") cat "$FIX/gh-issues.json" ;;
  "pr view") s="$(awk -v u="$3" '$1 == u { print $2 }' "$FIX/pr-states")"; printf '{"state":"%s"}\n' "${s:-OPEN}" ;;
  *) exit 1 ;;
esac
EOF
}

stub_launchctl() { # state lives in $T/launchd: loaded/<label> files and a disabled list
  : >"$T/launchd/disabled"
  stub launchctl <<'EOF'
case "$1" in
  print) l="${2##*/}"; [ -e "$FIX/launchd/loaded/$l" ] && { echo "$l = { state = running }"; exit 0; }
         echo "Could not find service \"$l\"" >&2; exit 113 ;;
  print-disabled) echo "disabled services = {"; cat "$FIX/launchd/disabled"; echo "}" ;;
  *) exit 1 ;;
esac
EOF
}

plist_with_watchpaths() { # path
  cat >"$1" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.dotfiles.pmset-drift-watch</string>
<key>ProgramArguments</key><array><string>/bin/echo</string><string>drift</string></array>
<key>WatchPaths</key><array><string>/Library/Preferences/com.apple.PowerManagement.plist</string></array>
</dict></plist>
EOF
}

upkeep_fixture() { # baseline gross per week, then 4 current "gross bot revamp" triples
  local b="$1"; shift
  local weeks="" i
  for i in 1 2 3 4 5 6 7 8; do
    weeks="$weeks{\"week\":\"2026-W$((30 + i))\",\"gross\":$b,\"bot\":0,\"revamp\":0,\"self_made\":$b,\"baseline\":true},"
  done
  i=0
  while [ $# -gt 0 ]; do
    i=$((i + 1))
    weeks="$weeks{\"week\":\"2026-W$((40 + i))\",\"gross\":$1,\"bot\":$2,\"revamp\":$3,\"self_made\":$(($1 - $2 - $3))},"
    shift 3
  done
  echo "{\"weeks\":[${weeks%,}]}" >"$T/upkeep.json"
  stub upkeep-report <<'EOF'
cat "$FIX/upkeep.json"
EOF
}

mac_good() { # every Mac row of S13 done, with upstream PRs merged
  local d="$T/apps/tooling/dotfiles" la="$T/home/Library/LaunchAgents" r
  commit_files "$d" lib/doctor.sh Brewfile.core dot_config/topgrade.toml.tmpl
  echo 'chezmoi verify --exclude=scripts' >"$d/lib/doctor.sh"; git -C "$d" commit -qam doctor
  for r in tooling/agentbrew tooling/dotfiles tooling/tasks.md careerbrew; do
    git config --global --add maintenance.repo "$T/apps/$r"
  done
  printf '<plist><dict><key>ProgramArguments</key><array><string>git</string><string>for-each-repo</string><string>--config=maintenance.repo</string></array></dict></plist>\n' \
    >"$la/org.git-scm.git.hourly.plist"
  plist_with_watchpaths "$la/com.dotfiles.pmset-drift-watch.plist"
  touch "$T/launchd/loaded/com.dotfiles.pmset-drift-watch"
  printf '\t"com.dotfiles.mcp-memory" => disabled\n' >"$T/launchd/disabled"
  printf 'com.dotfiles.mcp-memory\tabsent\tunloaded\tdisabled\t-\n' >"$REVAMP_LAUNCHD_SNAPSHOT"
  stub mise <<<'echo "mise 2026.12.4"'
  stub topgrade <<<'echo "topgrade 18.0.0"'
  stub brew <<'EOF'
case "$1" in --prefix) echo "$FIX/brew" ;; bundle) exit 0 ;; *) exit 1 ;; esac
EOF
  echo '[{"domain":"com.apple.dock","key":"autohide","type":"bool","value":true},{"domain":"com.apple.dock","key":"tilesize","type":"int","value":36}]' >"$REVAMP_DEFAULTS_JSON"
  printf 'com.apple.dock autohide 1\ncom.apple.dock tilesize 36\n' >"$T/defaults.db"
  stub defaults <<'EOF'
[ "$1" = read ] || exit 1
v="$(awk -v d="$2" -v k="$3" '$1 == d && $2 == k { print $3 }' "$FIX/defaults.db")"
[ -n "$v" ] || exit 1; echo "$v"
EOF
  printf '[mas]\nexclude = [497799835, 310633997]\n' >"$T/home/.config/topgrade.toml"
  set_upstream X08=https://github.com/jdx/mise/pull/1 X14=https://github.com/topgrade-rs/topgrade/pull/2
  printf 'https://github.com/jdx/mise/pull/1 MERGED\nhttps://github.com/topgrade-rs/topgrade/pull/2 MERGED\n' >"$T/pr-states"
  stub_gh
}

ollama_good() {
  stub curl <<<'echo "{\"version\":\"0.40.19\"}"'
  stub lsof <<<'echo 1067'
  stub ps <<'EOF'
case "$*" in
  *ppid=*) echo " 910" ;;
  *"-p 910"*) echo "/Applications/Ollama.app/Contents/MacOS/Ollama" ;;
  *) echo "/Applications/Ollama.app/Contents/Resources/ollama" ;;
esac
EOF
}

restic_stub() { # mode: good | norestore
  echo "$1" >"$T/restic-mode"
  stub restic <<'EOF'
repo="$RESTIC_REPOSITORY"
case "$1" in
  init) mkdir -p "$repo" ;;
  backup) mkdir -p "$repo/snap"; cp -R "${@: -1}" "$repo/snap/" ; echo "${@: -1}" >"$repo/src" ;;
  restore) [ "$(cat "$FIX/restic-mode")" = good ] || exit 0
           t="$4"; s="$(cat "$repo/src")"; mkdir -p "$t$(dirname "$s")"; cp -R "$repo/snap/$(basename "$s")" "$t$s" ;;
esac
EOF
}

# ------------------------------------------------------- runner integrity

tap_fixture() { # prints a full 19-story TAP; $1 = optional awk filter
  local ids
  ids="$(sed -n 's/^| \(S[0-9][0-9]*\) |.*/\1/p' "$REAL_DIR/STORIES.md")"
  echo "1..$(grep -c . <<<"$ids")"
  awk '{ n++; print "not ok " n " " $1 " story"; print "# RED: fixture reason " $1 }' <<<"$ids"
}

stub_bats() { # TAP from $T/tap, exit code $1
  stub bats <<EOF
cat "$T/tap"; exit ${1:-1}
EOF
}

@test "runner integrity: missing bats exits non-zero and keeps the old verdicts" {
  echo keep >"$T/out.tsv"
  run bash "$REAL_DIR/run.sh" "$T/out.tsv"
  [ "$status" -eq 2 ]
  [ "$(cat "$T/out.tsv")" = keep ]
}

@test "runner integrity: bats that dies without TAP exits non-zero" {
  : >"$T/tap"; stub_bats 127; echo keep >"$T/out.tsv"
  run bash "$REAL_DIR/run.sh" "$T/out.tsv"
  [ "$status" -eq 3 ]
  [ "$(cat "$T/out.tsv")" = keep ]
}

@test "runner integrity: truncated TAP exits non-zero" {
  tap_fixture | head -11 >"$T/tap"; stub_bats 1
  run bash "$REAL_DIR/run.sh" "$T/out.tsv"
  [ "$status" -eq 3 ]
  [ ! -e "$T/out.tsv" ]
}

@test "runner integrity: duplicate story id exits non-zero" {
  tap_fixture | sed 's/ S02 story/ S01 story/' >"$T/tap"; stub_bats 1
  run bash "$REAL_DIR/run.sh" "$T/out.tsv"
  [ "$status" -eq 4 ]
}

@test "runner integrity: missing story id exits non-zero" {
  tap_fixture | sed 's/ S19 story/ S20 story/' >"$T/tap"; stub_bats 1
  run bash "$REAL_DIR/run.sh" "$T/out.tsv"
  [ "$status" -eq 4 ]
}

@test "runner integrity: complete run keeps 19 verdicts; skip and incomplete are never green" {
  tap_fixture | awk '
    / S01 story/ { sub(/^not ok/, "ok"); print; next }
    / S02 story/ { sub(/^not ok/, "ok"); print $0 " # skip no gh"; next }
    /RED: fixture reason S03/ { print "# INCOMPLETE: gh could not list"; next }
    { print }' >"$T/tap"
  stub_bats 1
  run bash "$REAL_DIR/run.sh" "$T/out.tsv"
  [ "$status" -eq 0 ]
  [ "$(tail -n +2 "$T/out.tsv" | wc -l | tr -d ' ')" -eq 19 ]
  grep -q $'^S01\tgreen\t' "$T/out.tsv"
  grep -q $'^S02\tincomplete\tskipped' "$T/out.tsv"
  grep -q $'^S03\tincomplete\tincomplete: gh could not list' "$T/out.tsv"
  grep -q $'^S04\tred\tfixture reason S04' "$T/out.tsv"
  grep -q '^bats_exit=1$' "$T/out.tsv.receipt"
  grep -q '^command=' "$T/out.tsv.receipt"
  grep -q '^revision=' "$T/out.tsv.receipt"
  grep -q '^tap_plan=1..19$' "$T/out.tsv.receipt"
  grep -q '^green=1$' "$T/out.tsv.receipt"
}

# --------------------------------------------------------------------- S01

@test "S01 positive: tags on every origin pass" {
  tag_all
  run story_S01
  [ "$status" -eq 0 ]
}

@test "S01 false success: one repo without the tag is red" {
  tag_all; git -C "$T/apps/careerbrew.origin.git" tag -d pre-revamp-2026-12 >/dev/null
  run story_S01
  [ "$status" -eq 1 ]; [[ "$output" == *"careerbrew"* ]]
}

@test "S01 unavailable evidence: an unreachable origin is incomplete" {
  tag_all; git -C "$T/apps/tooling/dotfiles" remote set-url origin "$T/nowhere.git"
  run story_S01
  [ "$status" -eq 2 ]; [[ "$output" == *INCOMPLETE* ]]
}

@test "S01 unavailable evidence: a missing repo is incomplete, not skipped" {
  rm -rf "$T/apps/tooling/tasks.md"
  run story_S01
  [ "$status" -eq 2 ]
}

# --------------------------------------------------------------------- S02

@test "S02 positive: one eval-only commit per skill per week passes" {
  commit_files "$T/apps/tooling/agentbrew" skills/run-goal/evals/evals.json
  run story_S02
  [ "$status" -eq 0 ]
}

@test "S02 false success: two eval-only commits in one week are red" {
  commit_files "$T/apps/tooling/agentbrew" skills/run-goal/evals/a.json
  commit_files "$T/apps/tooling/agentbrew" skills/run-goal/evals/b.json
  run story_S02
  [ "$status" -eq 1 ]; [[ "$output" == *"2 eval-only"* ]]
}

@test "S02 unavailable evidence: a failed git history read is incomplete" {
  export REVAMP_REF=refs/heads/no-such-branch; source "$REAL_DIR/tests/helpers.bash"
  run story_S02
  [ "$status" -eq 2 ]
}

# ----------------------------------------------------------------- S03, S04

@test "S03 positive: eight complete weeks with all columns pass" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  run story_S03
  [ "$status" -eq 0 ]
}

@test "S03 false success: eight weeks with seven null weeks are red" {
  echo '{"weeks":[{"week":"w1","gross":5,"bot":0,"revamp":0,"self_made":5},null,null,null,null,null,null,null]}' >"$T/upkeep.json"
  stub upkeep-report <<<'cat "$FIX/upkeep.json"'
  run story_S03
  [ "$status" -eq 1 ]; [[ "$output" == *"no number"* ]]
}

@test "S03 false success: a missing report command is red, not green" {
  run story_S03
  [ "$status" -eq 1 ]
}

@test "S04 net upkeep: a 76% cut on gross minus bot passes" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  run story_S04
  [ "$status" -eq 0 ]
}

@test "S04 net upkeep: baseline 100, 24 self-made and 10 revamp events is a 66% cut and misses 75%" {
  upkeep_fixture 25 10 1 3 10 1 3 9 1 2 9 1 2
  run story_S04
  [ "$status" -eq 1 ]
  [[ "$output" == *"cut 66%"* ]]
  [[ "$output" == *"self-made 24 + revamp 10"* ]]
}

@test "S04 net upkeep: a negative event count is rejected" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 -6 0 1
  run story_S04
  [ "$status" -eq 1 ]; [[ "$output" == *"negative"* ]]
}

@test "S04 net upkeep: an incomplete week is rejected" {
  upkeep_fixture 25 6 0 1 6 0 1 6 0 1 6 0 1
  jq '.weeks[3].revamp = null' "$T/upkeep.json" >"$T/u2" && mv "$T/u2" "$T/upkeep.json"
  run story_S04
  [ "$status" -eq 1 ]; [[ "$output" == *"no number for revamp"* ]]
}

# --------------------------------------------------------------------- S05

pr_body() { jq -n --arg b "$1" '[{number: 7, body: $b}]' >"$T/gh-prs.json"; }

@test "S05 positive: Closes #N and two distinct judges at 8+ pass" {
  pr_body $'Closes #12\n\nJudge: alpha\nScore: 9/10\n\nJudge: beta\nScore: 8/10'; stub_gh
  run story_S05
  [ "$status" -eq 0 ]
}

@test "S05 false success: the same judge counted twice is red" {
  pr_body $'Closes #12\nJudge: alpha\nScore: 9/10\nJudge: alpha\nScore: 9/10'; stub_gh
  run story_S05
  [ "$status" -eq 1 ]; [[ "$output" == *"distinct judges"* ]]
}

@test "S05 false success: unnamed judge text twice is red" {
  pr_body $'Closes #12\njudge 8\njudge 8'; stub_gh
  run story_S05
  [ "$status" -eq 1 ]
}

@test "S05 unavailable evidence: a failed GitHub read is incomplete" {
  pr_body 'x'; stub_gh; export GH_FAIL=1
  run story_S05
  [ "$status" -eq 2 ]
}

@test "S05 unavailable evidence: no gh is incomplete" {
  run story_S05
  [ "$status" -eq 2 ]
}

# --------------------------------------------------------------------- S06

issue_body() { jq -n --arg b "$1" '[{number: 3, body: $b}]' >"$T/gh-issues.json"; }
FULL_ISSUE=$'**Hypothesis**: faster\n**Measurement**: bench\n**Success**: 10ms\n**Pivot**: 30ms\n**Anchor**: PR 1'

@test "S06 positive: five filled fields, no TASKS.md and a native check pass" {
  issue_body "$FULL_ISSUE"; stub_gh; stub tasks-md <<<'exit 0'
  run story_S06
  [ "$status" -eq 0 ]
}

@test "S06 false success: five empty field headings are red" {
  issue_body $'**Hypothesis**:\n**Measurement**:\n**Success**:\n**Pivot**:\n**Anchor**:'; stub_gh; stub tasks-md <<<'exit 0'
  run story_S06
  [ "$status" -eq 1 ]; [[ "$output" == *"#3"* ]]
}

@test "S06 false success: an Issue Form field left as _No response_ is red" {
  issue_body $'### Hypothesis\n\nx\n\n### Measurement\n\n_No response_\n\n### Success\n\ny\n\n### Pivot\n\nz\n\n### Anchor\n\nw'
  stub_gh; stub tasks-md <<<'exit 0'
  run story_S06
  [ "$status" -eq 1 ]; [[ "$output" == *"Measurement"* ]]
}

@test "S06 unavailable evidence: a failed issue read is incomplete" {
  issue_body "$FULL_ISSUE"; stub_gh; export GH_FAIL=1
  run story_S06
  [ "$status" -eq 2 ]
}

@test "S06 false success: a tracked TASKS.md is red" {
  commit_files "$T/apps/tooling/dotfiles" TASKS.md
  run story_S06
  [ "$status" -eq 1 ]
}

# --------------------------------------------------------------------- S07

@test "S07 positive: the app lints TASKS.md with native tasks-md" {
  mkrepo "$T/apps/app1"; commit_files "$T/apps/app1" TASKS.md scripts/check.sh
  echo 'tasks-md lint TASKS.md' >"$T/apps/app1/scripts/check.sh"
  stub tasks-md <<<'exit 0'
  run story_S07
  [ "$status" -eq 0 ]
}

@test "S07 unavailable evidence: a missing app is incomplete, not green" {
  stub tasks-md <<<'exit 0'
  run story_S07
  [ "$status" -eq 2 ]
}

@test "S07 false success: an app still calling the npm package is red" {
  mkrepo "$T/apps/app1"; commit_files "$T/apps/app1" TASKS.md scripts/check.sh
  echo 'npx @tasks-md/lint TASKS.md; tasks-md lint TASKS.md' >"$T/apps/app1/scripts/check.sh"
  stub tasks-md <<<'exit 0'
  run story_S07
  [ "$status" -eq 1 ]
}

# --------------------------------------------------------------------- S08

brew_hook() { # file to install as agentbrew-hook
  mkdir -p "$T/brew/bin"; cp "$1" "$T/brew/bin/agentbrew-hook"; chmod +x "$T/brew/bin/agentbrew-hook"
  export PATH="$T/brew/bin:$PATH"
  stub brew <<'EOF'
case "$1" in --prefix) echo "$FIX/brew" ;; list) exit 0 ;; *) exit 1 ;; esac
EOF
}

@test "S08 positive: a brew-installed native executable passes" {
  brew_hook /bin/echo
  run story_S08
  [ "$status" -eq 0 ]
}

@test "S08 false success: a shared library is not the native executable" {
  lib="$(ls /opt/homebrew/lib/*.dylib /usr/local/lib/*.dylib 2>/dev/null | head -1)"
  [ -n "$lib" ] || lib=/usr/lib/dyld
  brew_hook "$lib"
  run story_S08
  [ "$status" -eq 1 ]
}

@test "S08 false success: a script is not the native executable" {
  printf '#!/bin/sh\necho hi\n' >"$T/script"; brew_hook "$T/script"
  run story_S08
  [ "$status" -eq 1 ]
}

@test "S08 unavailable evidence: no brew is incomplete" {
  run story_S08
  [ "$status" -eq 2 ]
}

# --------------------------------------------------------------------- S09

npm_stub() { # deprecation text
  echo "$1" >"$T/npm-dep"
  stub npm <<<'[ -z "$NPM_FAIL" ] || exit 1; cat "$FIX/npm-dep"'
}

@test "S09 positive: notice names brew and the formula is installed" {
  npm_stub 'Moved: brew install fyodoriv/tap/agentbrew or fyodoriv/tap/tasks-md'
  stub brew <<<'exit 0'
  run story_S09
  [ "$status" -eq 0 ]
}

@test "S09 false success: a notice that names brew while brew fails is premature" {
  npm_stub 'Moved: brew install fyodoriv/tap/agentbrew or fyodoriv/tap/tasks-md'
  stub brew <<<'exit 1'
  run story_S09
  [ "$status" -eq 1 ]; [[ "$output" == *premature* ]]
}

@test "S09 unavailable evidence: a failed npm read is incomplete" {
  npm_stub x; stub brew <<<'exit 0'; export NPM_FAIL=1
  run story_S09
  [ "$status" -eq 2 ]
}

# --------------------------------------------------------------------- S10

hooks_cfg() { mkdir -p "$T/home/.claude"; echo "$1" >"$T/home/.claude/settings.json"; }
GOOD_HOOKS='{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"agentbrew-hook run x"}]}]}}'

@test "S10 positive: every hook runs agentbrew-hook under 10 ms" {
  hooks_cfg "$GOOD_HOOKS"; stub agentbrew-hook <<<'echo "{\"median_ms\": 3.1}"'
  run story_S10
  [ "$status" -eq 0 ]
}

@test "S10 false success: invalid hook config is not green" {
  hooks_cfg '{"hooks": ['; stub agentbrew-hook <<<'echo "{\"median_ms\": 3.1}"'
  run story_S10
  [ "$status" -ne 0 ]
}

@test "S10 false success: a failed benchmark is red" {
  hooks_cfg "$GOOD_HOOKS"; stub agentbrew-hook <<<'exit 1'
  run story_S10
  [ "$status" -eq 1 ]
}

@test "S10 unavailable evidence: missing settings are incomplete" {
  run story_S10
  [ "$status" -eq 2 ]
}

# --------------------------------------------------------------------- S11

skills_fixture() {
  local d
  for d in .claude/skills .codex/skills .config/opencode/skills .agents/skills; do
    mkdir -p "$T/home/$d/demo"; echo x >"$T/home/$d/demo/SKILL.md"
  done
}

@test "S11 positive: every skill everywhere and aider read: AGENTS.md" {
  skills_fixture; printf 'read:\n  - AGENTS.md\n' >"$T/home/.aider.conf.yml"
  run story_S11
  [ "$status" -eq 0 ]
}

@test "S11 false success: an aider comment that mentions AGENTS.md is red" {
  skills_fixture; printf '# read: AGENTS.md\nmodel: x\n' >"$T/home/.aider.conf.yml"
  run story_S11
  [ "$status" -eq 1 ]
}

@test "S11 unavailable evidence: no skills folder is incomplete" {
  run story_S11
  [ "$status" -eq 2 ]
}

# --------------------------------------------- S12 replacement behavior (X07)

rulesync_stub() { # mode: good | fail | empty | clobber
  echo "$1" >"$T/rulesync-mode"
  stub rulesync <<'EOF'
m="$(cat "$FIX/rulesync-mode")"
case "$m" in
  fail) exit 42 ;;
  empty) exit 0 ;;
  clobber) echo overwritten >"$HOME/.claude/CLAUDE.md" ;;
esac
sed -n '5p' .rulesync/rules/overview.md >CLAUDE.md
EOF
}

x07_merged() {
  set_upstream X07=https://github.com/dyoshikawa/rulesync/pull/9
  echo "https://github.com/dyoshikawa/rulesync/pull/9 MERGED" >"$T/pr-states"; stub_gh
}

@test "S12 replacement behavior: Rulesync renders into staging and keeps the hand edit" {
  x07_merged; rulesync_stub good
  run story_S12
  [ "$status" -eq 0 ]
}

@test "S12 replacement behavior: a renderer that always fails is red even with the delegates gone" {
  x07_merged; rulesync_stub fail
  run story_S12
  [ "$status" -eq 1 ]
}

@test "S12 replacement behavior: a renderer that writes nothing is red" {
  x07_merged; rulesync_stub empty
  run story_S12
  [ "$status" -eq 1 ]
}

@test "S12 replacement behavior: a renderer that overwrites a hand edit is red" {
  x07_merged; rulesync_stub clobber
  run story_S12
  [ "$status" -eq 1 ]; [[ "$output" == *"hand-edited"* ]]
}

@test "S12 replacement behavior: a tracked delegate keeps X07 red" {
  x07_merged; rulesync_stub good; commit_files "$T/apps/tooling/agentbrew" src/sync/rules-delegate.ts
  run story_S12
  [ "$status" -eq 1 ]
}

# ------------------------------------------------------ S13 Mac cutover rows

@test "S13 Mac cutover: positive control with every row done" {
  [ -e "$T/sys/chezmoi" ] || { echo "chezmoi is needed for this control" >&2; false; }
  mac_good
  run story_S13
  echo "$output"
  [ "$status" -eq 0 ]
}

@test "S13 Mac cutover: an unrelated git maintenance registration is red" {
  mac_good; : >"$GIT_CONFIG_GLOBAL"; git config --global --add maintenance.repo /unrelated
  run row_eval X01
  [ "$status" -eq 1 ]; [[ "$output" == *"not registered"* ]]
}

@test "S13 Mac cutover: an absent git maintenance scheduler is red" {
  mac_good; rm "$T/home/Library/LaunchAgents/org.git-scm.git.hourly.plist"
  run row_eval X01
  [ "$status" -eq 1 ]; [[ "$output" == *scheduler* ]]
}

@test "S13 Mac cutover: the old git-maintain LaunchAgent still installed is red" {
  mac_good; touch "$T/home/Library/LaunchAgents/com.dotfiles.git-maintain.plist"
  run row_eval X01
  [ "$status" -eq 1 ]
}

@test "S13 Mac cutover: a rendered plist that lost WatchPaths is red" {
  mac_good; plutil -remove WatchPaths "$T/home/Library/LaunchAgents/com.dotfiles.pmset-drift-watch.plist"
  run row_eval X08
  [ "$status" -eq 1 ]; [[ "$output" == *WatchPaths* ]]
}

@test "S13 Mac cutover: mise that always fails is red" {
  mac_good; stub mise <<<'exit 42'
  run row_eval X08
  [ "$status" -eq 1 ]
}

@test "S13 Mac cutover: a job disabled before M7 and enabled now is red" {
  mac_good; printf '\t"com.dotfiles.mcp-memory" => enabled\n' >"$T/launchd/disabled"
  run row_eval X08
  [ "$status" -eq 1 ]; [[ "$output" == *"was disabled"* ]]
}

@test "S13 Mac cutover: no LaunchAgent snapshot from before M7 is incomplete" {
  mac_good; rm "$REVAMP_LAUNCHD_SNAPSHOT"
  run row_eval X08
  [ "$status" -eq 2 ]
}

@test "S13 Mac cutover: a missing preference is red" {
  mac_good; printf 'com.apple.dock tilesize 36\n' >"$T/defaults.db"
  run row_eval X13
  [ "$status" -eq 1 ]; [[ "$output" == *"differ"* ]]
}

@test "S13 Mac cutover: lost mas exclusions are red" {
  mac_good; printf '[mas]\nexclude = [497799835]\n# 310633997\n' >"$T/home/.config/topgrade.toml"
  run row_eval X14
  [ "$status" -eq 1 ]; [[ "$output" == *310633997* ]]
}

@test "S13 Mac cutover: deleted scripts with no working replacement are red" {
  mac_good; stub topgrade <<<'exit 42'
  run row_eval X19
  [ "$status" -eq 1 ]
}

@test "S13 enrollment choice: Q2 copies passes after a chezmoi add/forget round trip" {
  [ -e "$T/sys/chezmoi" ] || { echo "chezmoi is needed for this control" >&2; false; }
  printf 'id\tanswer\tsource\nQ2\ta (copies)\towner\n' >"$REVAMP_DECISIONS"
  run row_eval X10
  [ "$status" -eq 0 ]
}

@test "S13 enrollment choice: Q2 copies with the scripts still tracked is red" {
  printf 'id\tanswer\tsource\nQ2\ta (copies)\towner\n' >"$REVAMP_DECISIONS"
  commit_files "$T/apps/tooling/dotfiles" bin/dotfiles-add
  run row_eval X10
  [ "$status" -eq 1 ]
}

@test "S13 enrollment choice: Q2 links passes when both scripts stay and parse" {
  printf 'id\tanswer\tsource\nQ2\tb (links)\towner\n' >"$REVAMP_DECISIONS"
  commit_files "$T/apps/tooling/dotfiles" bin/dotfiles-add bin/dotfiles-unmanage
  printf '#!/bin/bash\necho ok\n' | tee "$T/apps/tooling/dotfiles/bin/dotfiles-add" >"$T/apps/tooling/dotfiles/bin/dotfiles-unmanage"
  chmod +x "$T/apps/tooling/dotfiles/bin/dotfiles-add" "$T/apps/tooling/dotfiles/bin/dotfiles-unmanage"
  run row_eval X10
  [ "$status" -eq 0 ]
}

@test "S13 enrollment choice: no Q2 answer is red" {
  printf 'id\tanswer\tsource\n' >"$REVAMP_DECISIONS"
  run row_eval X10
  [ "$status" -eq 1 ]; [[ "$output" == *Q2* ]]
}

@test "S13 Mac cutover: a missing dotfiles repo is incomplete" {
  mac_good; rm -rf "$T/apps/tooling/dotfiles"
  run story_S13
  [ "$status" -eq 2 ]
}

# -------------------------------------------------------- Mac rollback

@test "Mac rollback: restored LaunchAgent state equal to the snapshot passes" {
  touch "$T/home/Library/LaunchAgents/com.agentbrew.ollama.plist" "$T/launchd/loaded/com.agentbrew.ollama"
  printf '\t"com.dotfiles.ollama" => disabled\n' >"$T/launchd/disabled"
  launchd_state com.agentbrew.ollama com.dotfiles.ollama >"$T/snap"
  run launchd_rollback_ok "$T/snap"
  [ "$status" -eq 0 ]
}

@test "Mac rollback: a job left unloaded after the undo is red" {
  touch "$T/home/Library/LaunchAgents/com.agentbrew.ollama.plist" "$T/launchd/loaded/com.agentbrew.ollama"
  launchd_state com.agentbrew.ollama >"$T/snap"
  rm "$T/launchd/loaded/com.agentbrew.ollama"
  run launchd_rollback_ok "$T/snap"
  [ "$status" -eq 1 ]
}

@test "Mac rollback: a disabled override not restored is red" {
  printf '\t"com.dotfiles.ollama" => disabled\n' >"$T/launchd/disabled"
  launchd_state com.dotfiles.ollama >"$T/snap"
  : >"$T/launchd/disabled"
  run launchd_rollback_ok "$T/snap"
  [ "$status" -eq 1 ]
}

@test "Mac rollback: changed loaded arguments are red" {
  plist_with_watchpaths "$T/home/Library/LaunchAgents/com.dotfiles.pmset-drift-watch.plist"
  launchd_state com.dotfiles.pmset-drift-watch >"$T/snap"
  plutil -replace ProgramArguments -json '["/bin/echo","other"]' "$T/home/Library/LaunchAgents/com.dotfiles.pmset-drift-watch.plist"
  run launchd_rollback_ok "$T/snap"
  [ "$status" -eq 1 ]
}

# --------------------------------------------------------------------- S14

@test "S14 positive: no launcher of ours and the app owns the port" {
  ollama_good
  run story_S14
  [ "$status" -eq 0 ]
}

@test "S14 false success: an unrelated HTTP responder is red" {
  ollama_good; stub curl <<<'echo not-ollama'
  run story_S14
  [ "$status" -eq 1 ]; [[ "$output" == *"not as Ollama"* ]]
}

@test "S14 false success: a listener owned by another process is red" {
  ollama_good
  stub ps <<<'echo /usr/local/bin/ollama'
  run story_S14
  [ "$status" -eq 1 ]; [[ "$output" == *"not the Ollama app"* ]]
}

@test "S14 false success: a launcher plist still installed is red" {
  ollama_good; touch "$T/home/Library/LaunchAgents/com.agentbrew.ollama.plist"
  run story_S14
  [ "$status" -eq 1 ]
}

@test "S14 unavailable evidence: an unreadable LaunchAgents folder is incomplete" {
  ollama_good; rm -rf "$T/home/Library/LaunchAgents"
  run story_S14
  [ "$status" -eq 2 ]
}

# ------------------------------------------------ S15 replacement behavior (X09)

@test "S15 replacement behavior: no Python and a restic round trip pass" {
  restic_stub good; commit_files "$T/apps/careerbrew" crates/vault/src/backup.rs
  echo 'Command::new("restic")' >"$T/apps/careerbrew/crates/vault/src/backup.rs"
  run story_S15
  [ "$status" -eq 0 ]
}

@test "S15 replacement behavior: restic that cannot restore is red" {
  restic_stub norestore; commit_files "$T/apps/careerbrew" crates/vault/src/backup.rs
  echo 'Command::new("restic")' >"$T/apps/careerbrew/crates/vault/src/backup.rs"
  run story_S15
  [ "$status" -eq 1 ]; [[ "$output" == *"same bytes"* ]]
}

@test "S15 replacement behavior: no restic at all is red" {
  run story_S15
  [ "$status" -eq 1 ]
}

# --------------------------------------------------------------------- S16

parity() { commit_files "$T/apps/careerbrew" docs/job-search-parity.md; printf '%s\n' "$@" >"$T/apps/careerbrew/docs/job-search-parity.md"; }

@test "S16 positive: a parity record with pass rows only passes" {
  parity '| feature | result |' '| feeds | pass |'
  run story_S16
  [ "$status" -eq 0 ]
}

@test "S16 unavailable evidence: an unreadable parity record is incomplete" {
  parity '| feeds | pass |'; rm "$T/apps/careerbrew/docs/job-search-parity.md"
  run story_S16
  [ "$status" -eq 2 ]
}

@test "S16 false success: a parity record with no rows is red" {
  parity '# empty'
  run story_S16
  [ "$status" -eq 1 ]
}

@test "S16 false success: a fail row is red" {
  parity '| feeds | pass |' '| alerts | fail |'
  run story_S16
  [ "$status" -eq 1 ]
}

# ------------------------------------------ S17 contribution outcome/lifecycle

four_prs() { # state for X07 X08 X14 X26
  set_upstream X07=https://github.com/a/r/pull/7 X08=https://github.com/a/r/pull/8 \
    X14=https://github.com/a/r/pull/14 X26=https://github.com/a/r/pull/26
  printf 'https://github.com/a/r/pull/7 %s\nhttps://github.com/a/r/pull/8 %s\nhttps://github.com/a/r/pull/14 %s\nhttps://github.com/a/r/pull/26 %s\n' \
    "$1" "$2" "$3" "$4" >"$T/pr-states"
  stub_gh
}

@test "S17 contribution lifecycle: the real replace list tracks all four M14 contributions" {
  for id in X07 X08 X14 X26; do
    v="$(awk -F'\t' -v id="$id" '$1 == id { print $6 }' "$REAL_DIR/replacements.tsv")"
    [ -n "$v" ] && [ "$v" != "-" ]
    f="$(awk -F'\t' -v id="$id" '$1 == id { print $8 }' "$REAL_DIR/replacements.tsv")"
    [ -n "$f" ] && [ "$f" != "-" ]
  done
}

@test "S17 contribution outcome: four merged PRs pass and are reported as landed" {
  four_prs MERGED MERGED MERGED MERGED
  run story_S17
  [ "$status" -eq 0 ]; [[ "$output" == *"landed: X07 X08 X14 X26"* ]]
}

@test "S17 contribution outcome: closed unmerged with a failing fallback is red" {
  four_prs CLOSED CLOSED CLOSED CLOSED
  run story_S17
  [ "$status" -eq 1 ]; [[ "$output" == *"declined and fallback fails"* ]]
}

@test "S17 contribution outcome: closed unmerged is not landed; it passes only with a working fallback" {
  four_prs MERGED MERGED CLOSED MERGED
  commit_files "$T/apps/tooling/dotfiles" bin/dotfiles-mas-upgrade
  printf '#!/bin/bash\n# skips 497799835 and 310633997\n' >"$T/apps/tooling/dotfiles/bin/dotfiles-mas-upgrade"
  chmod +x "$T/apps/tooling/dotfiles/bin/dotfiles-mas-upgrade"
  run story_S17
  [ "$status" -eq 0 ]
  [[ "$output" == *"landed: X07 X08 X26"* ]]
  [[ "$output" == *"declined with a working fallback: X14"* ]]
}

@test "S17 contribution outcome: an open or unfiled PR is red" {
  four_prs MERGED OPEN MERGED MERGED; set_upstream X26=pending
  run story_S17
  [ "$status" -eq 1 ]; [[ "$output" == *"X08"* ]]; [[ "$output" == *"X26"* ]]
}

@test "S17 contribution outcome: an untracked M14 contribution is red" {
  four_prs MERGED MERGED MERGED MERGED; set_upstream X07=-
  run story_S17
  [ "$status" -eq 1 ]; [[ "$output" == *"X07 is not tracked"* ]]
}

@test "S17 unavailable evidence: unreadable GitHub is incomplete" {
  four_prs MERGED MERGED MERGED MERGED; export GH_FAIL=1
  run story_S17
  [ "$status" -eq 2 ]
}

# --------------------------------------------------------------------- S18

@test "S18 positive: a core row whose behavior check passes is done" {
  { head -1 "$REAL_DIR/replacements.tsv"; grep $'^X12\t' "$REAL_DIR/replacements.tsv"; } >"$REVAMP_MANIFEST"
  commit_files "$T/apps/tooling/agentbrew" skill-plugins/workflow/new-project/scripts/scaffold.sh
  stub copier <<<'exit 0'
  run story_S18
  [ "$status" -eq 0 ]
}

@test "S18 false success: a header-only replace list is red" {
  head -1 "$REAL_DIR/replacements.tsv" >"$REVAMP_MANIFEST"
  run story_S18
  [ "$status" -eq 1 ]; [[ "$output" == *"no core rows"* ]]
}

@test "S18 false success: a core row with no check is red" {
  { head -1 "$REAL_DIR/replacements.tsv"; printf 'X99\tWRAP\t-\t-\t-\t-\tcore\t-\n'; } >"$REVAMP_MANIFEST"
  run story_S18
  [ "$status" -eq 1 ]
}

@test "S18 false success: X26 with no upstream PR is red" {
  run row_eval X26
  [ "$status" -eq 1 ]; [[ "$output" == *"not filed"* ]]
}

@test "S18 unavailable evidence: an unreadable replace list is incomplete" {
  rm "$REVAMP_MANIFEST"
  run story_S18
  [ "$status" -eq 2 ]
}

# --------------------------------------------------------------------- S19

@test "S19 positive: no docs/plans files passes" {
  run story_S19
  [ "$status" -eq 0 ]
}

@test "S19 false success: a tracked plan is red" {
  commit_files "$T/apps/tooling/agentbrew" docs/plans/x.md
  run story_S19
  [ "$status" -eq 1 ]
}

@test "S19 unavailable evidence: a failed file listing is incomplete" {
  rm -rf "$T/apps/tooling/dotfiles/.git"
  run story_S19
  [ "$status" -eq 2 ]
}

# ------------------------------------------------------- dashboard refresh

@test "dashboard refresh: one row turned green moves the count 0 to 1 and keeps the baseline" {
  cp "$REAL_DIR/baseline-2026-12-06.tsv" "$T/run.tsv"
  run python3 -I "$REAL_DIR/dashboard_stories.py" "$T/run.tsv" "$REAL_DIR/baseline-2026-12-06.tsv"
  [ "$status" -eq 0 ]
  [ "$(jq .green <<<"$output")" -eq 0 ]
  awk -F'\t' -v OFS='\t' '$1 == "S01" { $2 = "green"; $3 = "" } { print }' "$REAL_DIR/baseline-2026-12-06.tsv" >"$T/run.tsv"
  printf 'finished=2026-12-07 09:00:00 EST\nrevision=abc1234\n' >"$T/run.tsv.receipt"
  run python3 -I "$REAL_DIR/dashboard_stories.py" "$T/run.tsv" "$REAL_DIR/baseline-2026-12-06.tsv"
  [ "$status" -eq 0 ]
  [ "$(jq .green <<<"$output")" -eq 1 ]
  jq -r .kpi <<<"$output" | grep -q '1 of 19'
  jq -r .section <<<"$output" | grep -q 'S01</td><td>As the owner, I can undo the revamp in any repo with one tag</td><td>.*pill pass'
  jq -r .section <<<"$output" | grep -q 'Baseline 2026-12-06: 0 of 19 green'
  jq -r .section <<<"$output" | grep -q 'abc1234'
}

@test "dashboard refresh: a run TSV with a missing story is refused" {
  head -5 "$REAL_DIR/baseline-2026-12-06.tsv" >"$T/run.tsv"
  run python3 -I "$REAL_DIR/dashboard_stories.py" "$T/run.tsv"
  [ "$status" -ne 0 ]
}
