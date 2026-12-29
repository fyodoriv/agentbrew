#!/usr/bin/env bash
# The one gate. Agents run it before they say a change is done.
#   scripts/check.sh        full gate: docs, lint, types, unit tests, e2e (once per PR)
#   scripts/check.sh fast   skips e2e (each commit; keep it under 10 seconds)
# Each step's time goes to .metrics/events.jsonl; scripts/metrics.sh reports it.
#
# Stack-specific step names keep mixed projects from sharing a cache entry.
# Fast yet full: a step that passed is skipped while the repo's inputs are
# unchanged (hash of tracked, staged, unstaged, and untracked files, like the
# nx cache). Any change re-runs every step. NO_CACHE=1 forces a full run (do it
# after a tool upgrade). CHECK_OFFLINE=1 skips steps that need the network.
set -euo pipefail
cd "$(dirname "$0")/.."
mode="${1:-full}"
# Agent sandboxes often block ~/.cache/uv and a root-owned ~/.npm; use a temp cache then.
[ -w "${UV_CACHE_DIR:-$HOME/.cache/uv}" ] || export UV_CACHE_DIR="${TMPDIR:-/tmp}/uv-cache"
[ -w "$HOME/.npm/_cacache" ] || export npm_config_cache="${TMPDIR:-/tmp}/npm-cache"
mkdir -p .metrics/cache

untracked_inputs() {
  local path target
  local -a regular=()
  local has_regular=false
  git ls-files -z --others --exclude-standard | {
    while IFS= read -r -d "" path; do
      if [ -L "$path" ]; then
        # Preserve trailing newlines and hash the separately known guide file.
        [ "$path" = CLAUDE.md ] && [ -f AGENTS.md ] && [ ! -L AGENTS.md ] || return 1
        target="$(readlink -n -- "$path" && printf '\001')" || return 1
        [ "$target" = $'AGENTS.md\001' ] || return 1
        printf 'link\0%s\0%s\0' CLAUDE.md AGENTS.md
        regular+=("./AGENTS.md")
        has_regular=true
      elif [ -f "$path" ]; then
        regular+=("./$path")
        has_regular=true
      else
        return 1
      fi
    done
    if $has_regular; then
      printf '%s\0' "${regular[@]}" | xargs -0 shasum -- 2>/dev/null
    fi
  }
}

key=""
if [ "${NO_CACHE:-0}" != 1 ] && git rev-parse --git-dir >/dev/null 2>&1; then
  if ! key="$( { printf '%s\n' "$mode" && git ls-files -s && git diff && untracked_inputs; } | shasum | cut -c1-16)"; then
    key=""
    echo "check.sh: cache unavailable. Running every check."
  fi
fi

step() {
  # step <name> <command...>: run, time, and log one gate step; skip it on a cache hit.
  name="$1"; shift
  if [ -n "$key" ] && [ "$(cat ".metrics/cache/$name" 2>/dev/null)" = "$key" ]; then
    printf '{"ts":"%s","event":"check.step","name":"%s","seconds":0,"ok":true,"cached":true}\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$name" >> .metrics/events.jsonl
    echo "check.sh: $name cached (inputs unchanged)"
    return
  fi
  start=$(date +%s)
  if "$@"; then okv=true; else okv=false; fi
  secs=$(( $(date +%s) - start ))
  printf '{"ts":"%s","event":"check.step","name":"%s","seconds":%s,"ok":%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$name" "$secs" "$okv" >> .metrics/events.jsonl
  [ "$okv" = true ] || { echo "check.sh: step '$name' failed" >&2; exit 1; }
  [ -z "$key" ] || echo "$key" > ".metrics/cache/$name"
}

step docs scripts/check-docs.sh
if [ "${CHECK_FILENAME_CASE:-0}" = 1 ]; then
  # Git can ignore a rename that changes only case. Read actual filenames.
  key="" step filename-case bash scripts/check-filename-case.sh
fi
if [ "${CHECK_ORPHAN_TESTS:-0}" = 1 ]; then
  key="" step orphan-tests node scripts/check-orphan-tests.mjs
fi
if [ "${CHECK_TEST_PLACEMENT:-0}" = 1 ]; then
  key="" step test-placement node scripts/check-test-placement.mjs
fi
if [ "${CHECK_FAKE_MARKERS:-0}" = 1 ]; then
  key="" step fake-marker node scripts/check-fake-markers.mjs
fi
if command -v gitleaks >/dev/null 2>&1 && git rev-parse -q --verify HEAD >/dev/null; then
  step secrets gitleaks git --no-banner --redact -l warn --log-opts=-20
fi
if [ -f TASKS.md ] && command -v npx >/dev/null 2>&1 && [ "${CHECK_OFFLINE:-0}" != 1 ]; then
  if npx --no-install @tasks-md/lint --help >/dev/null 2>&1 || npm view @tasks-md/lint version >/dev/null 2>&1; then
    step tasks npx -y @tasks-md/lint TASKS.md
  else
    echo "check.sh: tasks lint skipped (offline and not cached)"
  fi
fi

if [ -f package.json ]; then
  pm=npm; [ -f pnpm-lock.yaml ] && pm=pnpm
  step js-lint "$pm" run --if-present lint
  step js-types "$pm" run --if-present typecheck
  step js-unit "$pm" test
fi
if [ -f pyproject.toml ]; then
  step python-format uv run ruff format --check .
  step python-lint uv run ruff check .
  if uv run --quiet pyright --version >/dev/null 2>&1; then step python-types uv run pyright; fi
  step python-unit uv run pytest -q
fi
if [ -f Cargo.toml ]; then
  step rust-format cargo fmt --all --check
  step rust-lint cargo clippy --all-targets -- -D warnings
  step rust-unit cargo test --all
fi

if [ "$mode" != fast ]; then step e2e scripts/e2e.sh; fi
if [ "${CHECK_EVALS:-0}" = 1 ]; then
  [ -x evals/run.sh ] || { echo "check.sh: CHECK_EVALS=1 but evals/run.sh is missing" >&2; exit 1; }
  step evals evals/run.sh
fi
echo "check.sh: $mode gate passed"
