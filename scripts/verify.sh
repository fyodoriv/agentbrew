#!/usr/bin/env bash
# The full gate (`npm run verify`): every check, in order, stopping at the
# first failure. Each step is timed into .metrics/gate-timings.jsonl, and a
# step that already passed on the same inputs is skipped.
#
# Cache key: a hash of every tracked and untracked (not ignored) file's path
# and content, the node version, the step command, and origin/main's commit.
# With a local installation, only source-only steps use this cache. Hosted
# test shards have a separate key qualified by the workflow's fresh install.
# Files outside the repo are not in the key. NO_CACHE=1 always runs all steps.
# A step named in step_inputs is keyed on its listed paths only (plus the node
# version and its command), so it stays cached while other files change.
#
# The cache lives in the git common dir, so every worktree of this repo shares
# it: a key is a file name, and a pass in one worktree skips the same step on
# the same inputs in another (hook-fixtures, for example). Keys older than 14
# days are pruned. AGENTBREW_GATE_CACHE_DIR overrides the location.
#
# Usage: npm run verify
#        NO_CACHE=1 npm run verify
# Runs under macOS /bin/bash 3.2.
# <!-- scope: human-approved task meet-new-project-requirements (TASKS.md); this file closes steps 7 and 8 -->
set -uo pipefail

cd "$(git rev-parse --show-toplevel)" || exit 1
# An outer shell may already have sourced a startup file. Keep those runs out of the cache.
startup_env="${VERIFY_STARTUP_ENV:-}${BASH_ENV:-}${ENV:-}"
unset VERIFY_STARTUP_ENV BASH_ENV ENV
read -r expected_node < .node-version || exit 1
node_version="$(node --version)" || node_version=unavailable
npm_version="$(npm --version)" || npm_version=unavailable
case "$node_version:$npm_version" in
  "v$expected_node":10.* | "v$expected_node".*:10.*)
    printf 'verify: runtime Node %s, npm %s\n' "$node_version" "$npm_version"
    ;;
  *)
    printf 'verify: expected Node %s and npm 10, found Node %s and npm %s.\n' \
      "$expected_node" "$node_version" "$npm_version" >&2
    printf 'Select the Node version in .node-version, then run env -u BASH_ENV -u ENV heavy-run --no-pause npm run verify.\n' >&2
    exit 1
    ;;
esac
# shellcheck source=scripts/verify-test-shards.sh
source scripts/verify-test-shards.sh || exit 1
# Gate runs call the CLI (skills:coverage); keep them out of the event log.
export AGENTBREW_EVENTS=0
metrics_dir="${AGENTBREW_METRICS_DIR:-.metrics}"
common_dir="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || echo "$metrics_dir")"
cache_dir="${AGENTBREW_GATE_CACHE_DIR:-$common_dir/agentbrew-gate-cache}"
timings="$metrics_dir/gate-timings.jsonl"
gate_trace="${AGENTBREW_GATE_TRACE:-}"
# Child gates must not append to this gate's trace.
unset AGENTBREW_GATE_TRACE
mkdir -p "$cache_dir" "$metrics_dir"
find "$cache_dir" -type f -mtime +14 -delete 2>/dev/null || true

now_ms() { node -e 'console.log(Date.now())'; }
ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }

trace_step() {
  [ -n "$gate_trace" ] || return 0
  local phase="$1" name="$2" outcome="${3:-}"
  case "$name" in
    ''|*[!a-zA-Z0-9_-]*) return 0 ;;
  esac
  if [ "$phase" = start ]; then
    printf '%s\tstart\t%s\n' "$(ts)" "$name" >>"$gate_trace"
  else
    printf '%s\tend\t%s\t%s\n' "$(ts)" "$name" "$outcome" >>"$gate_trace"
  fi
}

# input_hash [paths...]: one hash over the path and content of every file the
# repo holds, or of the files under the given paths only (then origin/main is
# not in the key).
input_hash() (
  local files hashes
  files="$(mktemp "$metrics_dir/.gate-files.XXXXXX")" || return 1
  trap 'rm -- "$files"' EXIT
  git ls-files -co --exclude-standard -- "$@" | sort -u | while IFS= read -r f; do
    if [ -f "$f" ]; then printf '%s\n' "$f"; fi
  done >"$files" || return 1
  # Cache the bytes the check reads. Git's clean filters can normalize them.
  hashes="$(git hash-object --no-filters --stdin-paths <"$files")" || return 1
  {
    node --version || return 1
    if [ "$#" = 0 ]; then
      git rev-parse -q --verify origin/main 2>/dev/null || echo no-origin-main
    fi
    if [ -s "$files" ]; then printf '%s\n' "$hashes" | paste "$files" -; fi
  } | git hash-object --stdin
)

# step_inputs <name>: the paths a step depends on, when it is not the whole repo.
step_inputs() {
  case "$1" in
  lockfile-sync) echo "package.json package-lock.json scripts/check-lockfile-sync.sh scripts/stubs" ;;
  lint-artifacts) echo "scripts/lint-repo-artifacts.sh scripts/verify.sh" ;;
  lint-tasks) echo "TASKS.md .tasks-stability-allowlist Agentfile.yaml .agents/tasks.config.yaml scripts/lint-tasks-stability.mjs scripts/verify.sh" ;;
  # The fixtures run hook scripts, the perf helper, and the wrap-up skill's
  # open-work script, and the goal-judge claims test greps the run-goal judge
  # guide (src/scripts/verify-cache.test.ts checks this list).
  hook-fixtures) echo "hooks src/core/agents.yaml templates/scripts skill-plugins/workflow/wrap-up skill-plugins/workflow/task-claim skill-plugins/workflow/perf-review/SKILL.md skill-plugins/workflow/run-goal/references/goal-judges.md scripts/assert-warning-context.jq scripts/run-hook-fixtures.sh" ;;
    test-runtime|test-skill-tools)
      local shard="${1#test-}"
      echo "$(test_shard_files "$shard") $(test_shard_inputs "$shard") package.json package-lock.json .npmrc .node-version .gitignore tsconfig.json vitest.config.ts vitest.isolated-home.ts vitest.tasks-guard.ts scripts/stubs scripts/verify.sh scripts/verify-test-shards.sh .github/workflows/ci.yml"
      ;;
  esac
}

# Key hosted shards on the tree entries (including executable bits) for their
# inputs. A dirty or incomplete checkout must run the shard without reuse.
test_shard_key() (
  local paths="$1" dirty tree tools
  [ -f node_modules/vitest/vitest.mjs ] && [ ! -L node_modules ] || return 1
  # shellcheck disable=SC2086 # step_inputs defines a fixed space-delimited list.
  dirty="$(git status --porcelain --untracked-files=all -- $paths)" || return 1
  [ -z "$dirty" ] || return 1
  # shellcheck disable=SC2086 # step_inputs defines a fixed space-delimited list.
  tree="$(git ls-tree -r HEAD -- $paths)" || return 1
  [ -n "$tree" ] || return 1
  tools="$(node --version && npm --version && git --version && bash --version)" || return 1
  printf '%s\n' "$AGENTBREW_GATE_CI_IMAGE" "$tools" "$tree" | git hash-object --stdin
)

cacheable_file() {
  [ -f "$1" ] && [ -r "$1" ] && [ ! -L "$1" ] || return 1
  local ignore_rc=0
  git check-ignore --quiet -- "$1" || ignore_rc=$?
  [ "$ignore_rc" = 1 ]
}

# Only these exact commands use source without the checkout's installed packages.
source_only_step() {
  local tools resolver tool path actual
  case "$*" in
    "hook-fixtures bash scripts/run-hook-fixtures.sh")
      [ "${HOOK_FIXTURES_HOST_ENV:-0}" != 1 ] && [ -z "${HOOK_FIXTURE_BASH:-}" ] || return 1
      tools="mktemp ln jq env rm"
      ;;
    "lint-security bash scripts/lint-security.sh") tools="grep sed" ;;
    "lint-artifacts bash scripts/lint-repo-artifacts.sh")
      cacheable_file "$3" || return 1
      local artifact
      artifact="$(/usr/bin/find . -maxdepth 1 -type f -name '=*' -print -quit)" || return 1
      [ -z "$artifact" ] || return 1
      [ ! -e docs/plans ] && [ ! -L docs/plans ] || return 1
      tools="basename sed"
      ;;
    "lint-tasks node scripts/lint-tasks-stability.mjs TASKS.md")
      cacheable_file "$3" && cacheable_file TASKS.md || return 1
      if [ -e .tasks-stability-allowlist ] || [ -L .tasks-stability-allowlist ]; then
        cacheable_file .tasks-stability-allowlist || return 1
      fi
      tools=""
      ;;
    *) return 2 ;;
  esac

  resolver=/bin/realpath
  [ -x "$resolver" ] || resolver=/usr/bin/realpath
  [ -x "$resolver" ] || return 1
  actual="$(cd -P node_modules 2>/dev/null && pwd -P)" || actual="$PWD/node_modules"
  path="$("$resolver" "$3")" || return 1
  case "$path" in
    "$actual/"* | "$PWD/node_modules/"*) return 1 ;;
    "$PWD/"*) ;;
    *) return 1 ;;
  esac
  # shellcheck disable=SC2086 # This list contains fixed tool names.
  for tool in bash git node sort paste mkdir find $tools; do
    [ "$(type -t "$tool")" = file ] || return 1
    path="$(command -v "$tool")" || return 1
    case "$path" in
      "$PWD/node_modules/"* | node_modules/* | ./node_modules/*) return 1 ;;
    esac
    path="$("$resolver" "$path")" || return 1
    case "$path" in
      "$actual/"* | "$PWD/node_modules/"*) return 1 ;;
    esac
  done
}

cache_scope() {
  local qualification=0
  [ -z "$startup_env${NODE_OPTIONS:-}${NODE_PATH:-}" ] || return 0
  case "$*" in
    "test-runtime bash scripts/verify-test-shards.sh runtime"|"test-skill-tools bash scripts/verify-test-shards.sh skill-tools")
      if test_shard_ci; then printf '%s\n' hosted-test; fi
      return 0
      ;;
    "test-all bash scripts/verify-test-shards.sh remainder") return 0 ;;
  esac
  source_only_step "$@" || qualification=$?
  if [ "$qualification" = 0 ]; then
    printf '%s\n' source-only
  elif [ "$qualification" = 2 ] && [ -n "${VERIFY_PLAN:-}" ] && [ ! -e node_modules ] && [ ! -L node_modules ]; then
    # Keep the no-install cache for the explicit synthetic plan port only.
    printf '%s\n' fixture-no-local-install
  fi
}

inputs="$(input_hash)" || inputs=""
gate_start="$(now_ms)"
steps=0
cached_steps=0

finish() {
  local ok="$1"
  local ms=$(($(now_ms) - gate_start))
  local forced=false
  [ "${NO_CACHE:-0}" = 1 ] && forced=true
  printf '{"ts":"%s","event":"gate","mode":"full","ms":%s,"ok":%s,"steps":%s,"cached_steps":%s,"forced":%s}\n' \
    "$(ts)" "$ms" "$ok" "$steps" "$cached_steps" "$forced" >>"$timings"
}

# step <name> <command...>: skip on a cache hit, else run, time, and record.
step() {
  local name="$1"
  shift
  steps=$((steps + 1))
  trace_step start "$name"
  local scope key="" base="$inputs" paths after
  scope="$(cache_scope "$name" "$@")"
  if [ -n "$scope" ]; then
    paths="$(step_inputs "$name")"
    if [ "$scope" = hosted-test ]; then
      base="$(test_shard_key "$paths")" || base=""
    elif [ -n "$paths" ]; then
      # shellcheck disable=SC2086 # the path list splits on spaces by design
      base="$(input_hash $paths)" || base=""
    fi
    if [ -n "$base" ]; then
      key="$(printf 'cache-v3\n%s\n%s\n%s\n' "$scope" "$base" "$*" | git hash-object --stdin)" || key=""
    fi
  fi
  if [ -n "$key" ] && [ "${NO_CACHE:-0}" != 1 ] && [ -f "$cache_dir/$name/$key" ]; then
    cached_steps=$((cached_steps + 1))
    # A forced rerun may have removed this pass since the lookup.
    touch -c "$cache_dir/$name/$key"
    trace_step end "$name" cached
    echo "--- $name: cached (inputs unchanged since it passed)"
    printf '{"ts":"%s","event":"step","step":"%s","ms":0,"ok":true,"cached":true}\n' "$(ts)" "$name" >>"$timings"
    return 0
  fi
  # A forced rerun can die before the failure handler runs. Invalidate the
  # old pass before starting so a timeout snapshot cannot publish it.
  if [ -n "$key" ] && [ "${NO_CACHE:-0}" = 1 ]; then
    rm -f "$cache_dir/$name/$key" || exit 1
  fi
  echo ""
  echo "==> $name: $*"
  local start rc
  start="$(now_ms)"
  "$@"
  rc=$?
  local ms=$(($(now_ms) - start))
  local ok=true
  [ "$rc" = 0 ] || ok=false
  printf '{"ts":"%s","event":"step","step":"%s","ms":%s,"ok":%s,"cached":false}\n' "$(ts)" "$name" "$ms" "$ok" >>"$timings"
  if [ "$rc" != 0 ]; then
    trace_step end "$name" failed
    [ -z "$key" ] || rm -f "$cache_dir/$name/$key"
    echo "--- $name: FAILED in ${ms} ms (rc=$rc)"
    finish false
    exit "$rc"
  fi
  if [ -n "$key" ] && [ "$(cache_scope "$name" "$@")" = "$scope" ]; then
    after="$base"
    if [ "$scope" = hosted-test ]; then after="$(test_shard_key "$paths")" || after=""; fi
    if [ "$after" = "$base" ]; then mkdir -p "$cache_dir/$name" && : >"$cache_dir/$name/$key"; fi
  fi
  trace_step end "$name" ok
  echo "--- $name: ok in ${ms} ms"
}

# The steps, one per line: <name> <command...> (no quoting; tests swap the
# plan through VERIFY_PLAN=<file>).
# tasks-md-cache only caches the pinned @tasks-md/lint: this repo keeps tasks in
# GitHub issues, and src/verify-changed.test.ts runs that cached copy.
default_plan() {
  cat <<'PLAN'
lockfile-sync bash scripts/check-lockfile-sync.sh
build-pipeline bash scripts/build-pipeline-guard.sh --full
perf-gate node scripts/perf-gate.mjs
typecheck npx tsc --noEmit
biome bash scripts/lint-biome.sh --error-on-warnings
lint-security bash scripts/lint-security.sh
lint-vitest-timeouts node scripts/check-vitest-timeouts.mjs
leak-audit npx tsx src/cli.ts plugin leak-audit
lint-artifacts bash scripts/lint-repo-artifacts.sh
hook-fixtures bash scripts/run-hook-fixtures.sh
lint-tasks node scripts/lint-tasks-stability.mjs TASKS.md
lint-eval-history node scripts/lint-eval-history.mjs
tasks-md-cache npm exec --yes --package=@tasks-md/lint@0.10.2 -- node -e 0
rule-3 node scripts/check-rule-3-test-first.mjs
rule-8 node scripts/check-rule-8-pattern-conformance.mjs
rule-16 node scripts/check-rule-16-defaults.mjs
knip npx knip --no-progress
eval-agent-artifacts npm run --silent eval:agent-artifacts
skills-coverage npm run --silent skills:coverage
chat-rule-controls bash scripts/run-chat-rule-controls.sh
chat-rule-schema-controls bash scripts/run-chat-rule-schema-controls.sh
revamp-task-labels node --test revamp/tests/task-labels.test.mjs
PLAN
  local shard
  for shard in $(test_shards); do
    printf 'test-%s bash scripts/verify-test-shards.sh %s\n' "$shard" "$shard"
  done
  cat <<'PLAN'
test-all bash scripts/verify-test-shards.sh remainder
install-e2e bash scripts/install-e2e-if-needed.sh
PLAN
}

plan_file="$metrics_dir/.gate-plan"
if [ -n "${VERIFY_PLAN:-}" ]; then cp "$VERIFY_PLAN" "$plan_file"; else default_plan >"$plan_file"; fi
part=""
if [ "${1:-}" = --without-hook-fixtures ]; then
  part="${2:-}"
  case "$part" in
    ""|verify|hooks) ;;
    *) echo "Unknown verification part: $part" >&2; exit 2 ;;
  esac
fi
while read -r -a line; do
  [ "${#line[@]}" -gt 1 ] || continue
  # Hosted Linux runs the hook suite in its own job, "Linux hook fixtures".
  if [ "${1:-}" = --without-hook-fixtures ] && [ "${line[0]}" = hook-fixtures ]; then continue; fi
  case "$part:${line[0]}" in
    # The hook runner needs the built CLI. Only verification needs the
    # pinned task lint package and the cacheable suites.
    hooks:build-pipeline) ;;
    hooks:test-all|verify:test-all) line=(test-all bash scripts/verify-test-shards.sh "$part") ;;
    hooks:*) continue ;;
  esac
  step "${line[@]}" </dev/null
done <"$plan_file"

finish true
echo ""
echo "verify: passed; $cached_steps of $steps steps from cache. Timings: $timings"
