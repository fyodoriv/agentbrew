#!/usr/bin/env bash
# Only suites with reviewed inputs are listed here. Everything else runs in
# the remainder, including newly added tests and tests that use live state.

test_shards() { echo "runtime skill-tools"; }

test_shard_files() {
  case "$1" in
    runtime)
      echo "src/catalog/index-source.test.ts src/core/telemetry-race.test.ts src/mcp/mcp-git-install.test.ts src/mcp/mcp-git-ref.test.ts src/mcp/mcp-git.test.ts src/mcp/probe.test.ts src/plugins/claude-native.test.ts src/sync/pull-source-caches.test.ts"
      ;;
    skill-tools)
      echo "src/skills/pre-register-checker.test.ts src/skills/watch-issues.test.ts src/skills/wrap-up-open-work.test.ts"
      ;;
  esac
}

test_shard_inputs() {
  case "$1" in
    # CLI imports cross src/ areas. Include the runtime assets and build helpers.
    runtime) echo "src scripts hooks templates agents commands skill-plugins .agents" ;;
    skill-tools) echo "skill-plugins/workflow/pre-register skill-plugins/workflow/watch-issues skill-plugins/workflow/wrap-up" ;;
  esac
}

# Only the Linux workflow supplies the image ID after a fresh npm ci. Keep
# local installs and self-hosted runners out of this cache namespace.
test_shard_ci() {
  [ "${GITHUB_ACTIONS:-}" = true ] &&
    [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] &&
    [ -n "${AGENTBREW_GATE_CI_IMAGE:-}" ]
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -eu
  shard="$1"
  export VERIFY_BUILT_CLI_STATUS=1
  unset VERIFY_TEST_FILES
  if [ "$shard" = hooks ] || [ "$shard" = verify ]; then
    set --
    for area in $(test_shards); do
      set -- "$@" "$(test_shard_files "$area")"
    done
    # Only the two hosted Linux remainder jobs opt into concurrent files.
    if [ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] && [ "${RUNNER_OS:-}" = Linux ]; then
      exec node scripts/verify-test-part.mjs "$shard" "$@" --run-hosted
    fi
    files="$(node scripts/verify-test-part.mjs "$shard" "$@")"
    exec env VERIFY_TEST_FILES="$files" node node_modules/vitest/vitest.mjs run
  fi
  if [ "$shard" = remainder ]; then
    set --
    for area in $(test_shards); do
      for file in $(test_shard_files "$area"); do
        set -- "$@" --exclude "$file"
      done
    done
    exec npx vitest run "$@"
  fi
  files="$(test_shard_files "$shard")"
  [ -n "$files" ] || exit 2
  if test_shard_ci; then
    # Use fixed test settings and the workflow's installed tools. Inherited
    # Git, npm, proxy and test overrides must not change a cached result.
    exec env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 TZ=UTC CI=true GITHUB_ACTIONS=true \
      GIT_CONFIG_NOSYSTEM=1 DO_NOT_TRACK=1 AGENTBREW_EVENTS=0 VERIFY_BUILT_CLI_STATUS=1 \
      VERIFY_TEST_FILES="$files" node node_modules/vitest/vitest.mjs run
  fi
  exec env VERIFY_TEST_FILES="$files" node node_modules/vitest/vitest.mjs run
fi
