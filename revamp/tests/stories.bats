#!/usr/bin/env bats
# Acceptance checks for the tooling revamp, one per story in ../STORIES.md.
# They are red on purpose until the revamp delivers each story.
# Run: bash revamp/run.sh

load helpers

@test "S01 undo tag pre-revamp-2026-12 is on origin in all four repos" {
  for r in "${TOOL_REPOS[@]}"; do
    need_repo "$r"
    git -C "$r" ls-remote --tags origin pre-revamp-2026-12 2>/dev/null | grep -q . \
      || missing "no pre-revamp-2026-12 tag on origin of $(basename "$r")"
  done
}

@test "S02 a good goal ends without edits: at most one eval-only commit per skill per week" {
  need_repo "$AGENTBREW"
  worst="$(eval_only_worst_week "$AGENTBREW")"
  [ "${worst:-0}" -le 1 ] || missing "a skill got $worst eval-only commits in one week (last 4 weeks)"
}

@test "S03 weekly upkeep report has 8 weeks and the gross, bot, revamp, self_made columns" {
  command -v upkeep-report >/dev/null || missing "no upkeep-report command"
  out="$(upkeep-report --json)" || missing "upkeep-report --json failed"
  echo "$out" | jq -e '(.weeks | length) >= 8' >/dev/null || missing "report has under 8 weeks"
  echo "$out" | jq -e '.weeks[0] | has("gross") and has("bot") and has("revamp") and has("self_made")' >/dev/null \
    || missing "report misses one of gross, bot, revamp, self_made"
}

@test "S04 self-made upkeep in the last 4 weeks is at most 25% of the baseline" {
  command -v upkeep-report >/dev/null || missing "no upkeep-report command"
  out="$(upkeep-report --json)" || missing "upkeep-report --json failed"
  base="$(echo "$out" | jq -r '.baseline.self_made_per_4w')"
  now="$(echo "$out" | jq -r '.last_4w.self_made')"
  awk -v n="$now" -v b="$base" 'BEGIN{exit !(b > 0 && n <= b * 0.25)}' \
    || missing "self-made upkeep: last 4 weeks $now, baseline per 4 weeks $base, target <= 25%"
}

@test "S05 every PR merged in 14 days closes an issue and records two judge scores of 8+" {
  command -v gh >/dev/null || skip "no gh"
  bad=0
  for repo in "${GH_REPOS[@]}"; do
    while IFS=$'\t' read -r num body; do
      [ -n "$num" ] || continue
      echo "$body" | grep -qiE '(closes|fixes|resolves) #[0-9]+' || { echo "$repo#$num: no Closes #N" >&2; bad=$((bad+1)); }
      [ "$(echo "$body" | grep -oiE 'judge[^|]{0,40}(score)?[: ]+(8|9|10)\b' | wc -l)" -ge 2 ] \
        || { echo "$repo#$num: no two judge scores of 8+" >&2; bad=$((bad+1)); }
    done < <(merged_prs "$repo" 14)
  done
  [ "$bad" -eq 0 ] || missing "$bad problems in recently merged PRs"
}

@test "S06 tooling tasks live only in GitHub Issues, with all five fields filled" {
  command -v gh >/dev/null || skip "no gh"
  for r in "${TOOL_REPOS[@]}"; do
    need_repo "$r"
    ! git -C "$r" ls-files --error-unmatch TASKS.md >/dev/null 2>&1 || missing "$(basename "$r") still tracks TASKS.md"
  done
  bad=0
  for repo in "${GH_REPOS[@]}"; do
    while IFS= read -r body; do
      for f in Hypothesis Measurement Success Pivot Anchor; do
        echo "$body" | grep -qE "\*\*$f\*\*:? *[^ ]|$f: *[^ ]|### $f *\\\\n+[^#\\\\ ]" || { bad=$((bad+1)); break; }
      done
    done < <(gh issue list -R "$repo" --label tasks.md --state open --limit 200 --json body --jq '.[].body | gsub("\n";"\\n")' 2>/dev/null)
  done
  [ "$bad" -eq 0 ] || missing "$bad open tasks.md issues miss a field"
  command -v tasks-md >/dev/null || missing "no native tasks-md check for issue bodies"
}

@test "S07 apps that keep TASKS.md lint it with the native tasks-md, not npm" {
  for app in comic-studio sidequest cashcast; do
    r="$APPS/$app"
    [ -d "$r" ] || continue
    [ -f "$r/TASKS.md" ] || continue
    ! rg -q --hidden -g '!node_modules' -g '!.git' -g '!TASKS.md' -g '!*lock*' '@tasks-md/|tasks-mcp|npx +tasks-md' "$r" \
      || missing "$app still calls the npm tasks.md packages"
    command -v tasks-md >/dev/null || missing "no native tasks-md on PATH"
    (cd "$r" && tasks-md lint TASKS.md >/dev/null) || missing "tasks-md lint fails in $app"
  done
}

@test "S08 brew installs the first native tool, agentbrew-hook" {
  brew list --formula fyodoriv/tap/agentbrew-hook >/dev/null 2>&1 \
    || missing "fyodoriv/tap/agentbrew-hook is not installed through Homebrew"
  is_native "$(command -v agentbrew-hook)" || missing "agentbrew-hook is not a native binary"
}

@test "S09 old npm packages are deprecated with a message that names brew" {
  for p in agentbrew @tasks-md/cli @tasks-md/lint @tasks-md/parser tasks-mcp; do
    dep="$(npm view "$p" deprecated 2>/dev/null)"
    echo "$dep" | grep -qi 'brew' || missing "npm package $p has no deprecation notice that names brew"
  done
}

@test "S10 every Claude hook runs agentbrew-hook, median under 10 ms" {
  cfg="$HOME/.claude/settings.json"
  [ -f "$cfg" ] || skip "no Claude settings"
  other="$(jq -r '.hooks // {} | to_entries[] | .value[] | .hooks[] | .command' "$cfg" | grep -vc 'agentbrew-hook' || true)"
  [ "$other" -eq 0 ] || missing "$other Claude hook commands do not run agentbrew-hook"
  ms="$(agentbrew-hook bench --fixtures --json | jq -r '.median_ms')"
  awk -v m="$ms" 'BEGIN{exit !(m < 10)}' || missing "hook median is $ms ms; budget is 10 ms"
}

@test "S11 every Claude skill reaches Codex, OpenCode and ~/.agents; aider reads AGENTS.md" {
  src="$HOME/.claude/skills"
  [ -d "$src" ] || skip "no Claude skills folder"
  gaps=0
  for s in "$src"/*/; do
    n="$(basename "$s")"
    for d in "$HOME/.codex/skills" "$HOME/.config/opencode/skills" "$HOME/.agents/skills"; do
      [ -e "$d/$n/SKILL.md" ] || { echo "missing $n in $d" >&2; gaps=$((gaps+1)); }
    done
  done
  [ "$gaps" -eq 0 ] || missing "$gaps skill copies missing across agents"
  grep -qs 'AGENTS.md' "$HOME/.aider.conf.yml" || missing "~/.aider.conf.yml does not read AGENTS.md"
}

@test "S12 Rulesync renders rules and commands; our delegates are gone" {
  row_passes X07 || missing "replace-list row X07 (Rulesync render-only) is not done"
}

@test "S13 stock tools look after the Mac" {
  bad=""
  for id in X01 X08 X10 X13 X14 X17 X18 X19; do row_passes "$id" || bad="$bad $id"; done
  [ -z "$bad" ] || missing "replace-list rows not done:$bad"
}

@test "S14 exactly one Ollama owner" {
  n="$(ls "$HOME/Library/LaunchAgents" 2>/dev/null | grep -ci 'ollama' || true)"
  [ "$n" -eq 0 ] || missing "$n LaunchAgents of ours still start Ollama"
  curl -fsS --max-time 3 http://127.0.0.1:11434/api/version >/dev/null || missing "Ollama API does not answer on 11434"
}

@test "S15 careerbrew has no Python, and backups use restic" {
  need_repo "$CAREERBREW"
  n="$(git -C "$CAREERBREW" ls-files '*.py' | wc -l | tr -d ' ')"
  [ "$n" -eq 0 ] || missing "careerbrew still tracks $n Python files"
  row_passes X09 || missing "backups do not run through restic yet (row X09)"
}

@test "S16 job search has a parity record before any replacement" {
  need_repo "$CAREERBREW"
  f="$(git -C "$CAREERBREW" ls-files | grep -iE 'job-?search.*parity|parity.*job-?search' | head -1)"
  [ -n "$f" ] || missing "careerbrew has no job-search parity record"
  ! grep -qiE '\|\s*fail\s*\|' "$CAREERBREW/$f" || missing "parity record $f still has fail rows"
}

@test "S17 every CONTRIBUTE item has an upstream PR that is merged or closed" {
  bad=0
  while IFS=$'\t' read -r id verdict _ _ _ pr kind; do
    [ "$verdict" = "CONTRIBUTE" ] || [ "$verdict" = "MERGE" ] || continue
    [ "$kind" = "core" ] || continue
    case "$pr" in https://github.com/*/pull/*) ;; *) echo "$id: no upstream PR" >&2; bad=$((bad+1)); continue ;; esac
    st="$(gh pr view "$pr" --json state --jq .state 2>/dev/null)"
    [ "$st" = "MERGED" ] || [ "$st" = "CLOSED" ] || { echo "$id: $pr is $st" >&2; bad=$((bad+1)); }
  done < "$REVAMP_DIR/replacements.tsv"
  [ "$bad" -eq 0 ] || missing "$bad upstream contributions not landed or closed"
}

@test "S18 every core row of the replace list is done" {
  bad=""
  while IFS=$'\t' read -r id _ _ _ _ _ kind; do
    [ "$kind" = "core" ] || continue
    row_passes "$id" || bad="$bad $id"
  done < "$REVAMP_DIR/replacements.tsv"
  [ -z "$bad" ] || missing "core rows not done:$bad"
}

@test "S19 plans live in issues: no docs/plans files in agentbrew or dotfiles" {
  for r in "$AGENTBREW" "$DOTFILES"; do
    need_repo "$r"
    n="$(git -C "$r" ls-files 'docs/plans/*' | wc -l | tr -d ' ')"
    [ "$n" -eq 0 ] || missing "$(basename "$r") still tracks $n files in docs/plans"
  done
}
