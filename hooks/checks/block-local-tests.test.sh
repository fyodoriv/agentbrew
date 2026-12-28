#!/bin/bash
# Test fixture for checks/block-local-tests.sh. Run: bash block-local-tests.test.sh
set -uo pipefail
SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/block-local-tests.sh"
FAIL=0
TMP="$(mktemp -d "${TMPDIR:-/tmp}/block-local-tests.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
# A fake agentbrew checkout (the two marker files) and a plain folder.
CHECKOUT="$TMP/agentbrew"
OTHER="$TMP/other"
mkdir -p "$CHECKOUT/hooks" "$CHECKOUT/src/hooks" "$CHECKOUT/sub" "$OTHER"
: > "$CHECKOUT/hooks/manifest.yaml"
: > "$CHECKOUT/src/hooks/manifest.ts"
unset AGENTBREW_ALLOW_LOCAL_TESTS HOOK_BYPASS_BLOCK_LOCAL_TESTS

check() { # expected-exit command [cwd] [env assignment]
  local input got
  input=$(jq -nc --arg c "$2" --arg d "${3:-$CHECKOUT}" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$c},cwd:$d}')
  if [ -n "${4:-}" ]; then
    env "$4" bash "$SCRIPT" <<<"$input" >/dev/null 2>&1; got=$?
  else
    echo "$input" | bash "$SCRIPT" >/dev/null 2>&1; got=$?
  fi
  if [ "$got" != "$1" ]; then echo "FAIL: expected $1, got $got: $2 (cwd ${3:-checkout})"; FAIL=1; fi
}

# Direct test runs are blocked in a checkout.
for c in "npx vitest run src/x.test.ts" "vitest" "npm test" "npm t" "npm run test:all" \
         "npm run test:real-e2e" "npm run verify" "npm run verify:changed" "npm run check:oss" \
         "pnpm test" "yarn test:all" "node --test scripts/x.test.mjs" "npx playwright test" \
         "bash scripts/verify.sh" "bash scripts/run-hook-fixtures.sh" "heavy-run npm run verify" \
         "heavy-run --no-pause npm run verify" "go test ./..." "cargo test" "pytest" "jest" "bats suite.bats" \
         "NO_CACHE=1 npm run verify" "npm run lint && npm test" "cd sub && npx vitest run" \
         "npm --prefix . run test:all" "npm test | tail -5" \
         "npm run checkup" "bash scripts/checkup.sh" "env -u CI npm test" "env --unset CI -u NO_CACHE npx vitest run" \
         "command npm test" "command -p vitest"; do
  check 2 "$c"
done

# Launchers: xargs, find -exec, npx, npm exec, pnpm dlx, bash -c, eval.
for c in "ls src | xargs npx vitest run" "xargs -n1 -I{} npx vitest run {}" "ls | xargs --replace vitest {}" \
         "find src -name '*.test.ts' -exec npx vitest run {} +" "find . -execdir vitest {} \\;" \
         "npx vitest" "npm exec vitest" "npm exec -- vitest run" "npm x vitest" \
         "npm exec -c 'vitest run'" "npx -c 'npm test'" "pnpm dlx vitest run" "pnpm exec vitest" \
         "bash -c 'npm run test:all'" "npx -p @vitest/x vitest" "yarn vitest" "pnpm vitest run" \
         "bun test" "npx tsx --test x.ts" "sh -c \"npx vitest run\"" "eval npm test" "eval 'npm run verify'"; do
  check 2 "$c"
done

# A command that names the checkout folder is blocked from any session folder.
check 2 "cd $CHECKOUT && npm test" "$OTHER"

# Allowed: lint, typecheck, build, read-only commands, one hook's own fixture.
for c in "npm run lint" "npm run lint:changed" "npx tsc --noEmit" "npm run typecheck" "npm run build" \
         "shellcheck hooks/checks/block-local-tests.sh" "rg vitest src" "cat src/x.test.ts" \
         "ls | xargs rg vitest" "find . -exec rg vitest {} +" "npm exec biome check src" \
         "pnpm dlx prettier ." "npx -c 'tsc --noEmit'" "git commit -m 'npm test'" \
         "echo 'npm test' | xargs echo" "vitest --version" "npx vitest list" \
         "bash hooks/checks/block-local-tests.test.sh" "gh pr checks 1 --watch" "npm run verify:build-pipeline" "yarn biome check src" \
         "bash scripts/local-gate.sh 2076" "scripts/local-gate.sh 2076 --repo fyodoriv/agentbrew" \
         "command -v vitest" "command -V npm test" "command -v vitest && echo found"; do
  check 0 "$c"
done

# Allowed: test runs outside an agentbrew checkout.
check 0 "npm test" "$OTHER"
check 0 "npx vitest run" "$OTHER"

# The folder where the test runs decides, not the session folder or a folder
# that another command reads.
mkdir -p "$TMP/my-other"
for c in "cd $OTHER && npm test" "cd $OTHER; npx vitest run" "cd ../other && npm run verify" \
         "cd $OTHER && npm test | tail -5"; do
  check 0 "$c"
done
check 0 "git -C $CHECKOUT log -1 --oneline; npm test" "$OTHER"
check 0 "git -C $CHECKOUT status && npx vitest run" "$OTHER"
# Still refused: the test runs, or may run, in a checkout.
for c in "cd $OTHER/missing; npm test" "cd $OTHER/missing && true; npm test" "(cd $OTHER && true); npm test" \
         "true && cd $OTHER; npm test" "cd $OTHER | cat; npm test" "cd $OTHER & npm test" \
         "cd $OTHER && cd $CHECKOUT && npm test" "cd $OTHER && cd - && npm test" "cd $OTHER && popd; npm test" \
         "cd \"\$REPO\" && npm test" "cd $OTHER && npm --prefix $CHECKOUT test" "cd $OTHER || npm test" \
         "cd $OTHER && bash -c 'cd $CHECKOUT && npm test'"; do
  check 2 "$c"
done
check 2 "npm --prefix $CHECKOUT test" "$OTHER"
check 2 "git -C $OTHER log -1; npm test"
check 2 "env -C $CHECKOUT npm test" "$OTHER"
check 2 "env -C $CHECKOUT bash -c 'npm test'" "$OTHER"
# The braced home variable names the same folder as the plain one.
for c in 'cd ${HOME}/agentbrew && npm test' 'cd "${HOME}/agentbrew" && npm test' \
         'npm --prefix ${HOME}/agentbrew test' 'npm --prefix "${HOME}/agentbrew" test'; do
  check 2 "$c" "$OTHER" "HOME=$TMP"
done

# Opt-out from the hook's own environment.
check 0 "npm test" "$CHECKOUT" "AGENTBREW_ALLOW_LOCAL_TESTS=1"
check 0 "npm test" "$CHECKOUT" "HOOK_BYPASS_BLOCK_LOCAL_TESTS=1"
# Setting it in the command text does not opt out.
check 2 "AGENTBREW_ALLOW_LOCAL_TESTS=1 npm test"

# The block message points at a CI watch by run ID, not a racy PR-checks watch.
msg=$(jq -nc --arg d "$CHECKOUT" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:"npm test"},cwd:$d}' | bash "$SCRIPT" 2>&1 >/dev/null)
for want in 'bash scripts/local-gate.sh <pr-number>' 'gh run list --repo fyodoriv/agentbrew --workflow CI --commit "$(git rev-parse HEAD)"' \
            'ci-watch-fail-fast.sh <run-id> --repo fyodoriv/agentbrew'; do
  grep -Fq -- "$want" <<<"$msg" || { echo "FAIL: block message lacks: $want"; FAIL=1; }
done
# Hosted CI is the merge check; the local gate is only an optional second opinion (#2098).
grep -Fq 'BLOCKED: agentbrew tests run on hosted CI (the merge check), not ad hoc.' <<<"$msg" \
  || { echo "FAIL: block message does not name hosted CI as the merge check"; FAIL=1; }
if grep -Fq 'or in the local gate' <<<"$msg"; then echo "FAIL: block message offers the local gate as a merge route"; FAIL=1; fi
if grep -Fq -- '--watch' <<<"$(grep -F 'gh pr checks' <<<"$msg")"; then echo "FAIL: block message still suggests gh pr checks --watch"; FAIL=1; fi

[ "$FAIL" = 0 ] && echo "block-local-tests: all passed"
exit $FAIL
