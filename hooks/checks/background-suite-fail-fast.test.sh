#!/bin/bash
# Test fixture for checks/background-suite-fail-fast.sh. Run: bash background-suite-fail-fast.test.sh
set -uo pipefail
SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/background-suite-fail-fast.sh"
FAIL=0
check() { # label expected-exit command background [tool-timeout-ms] [expected-message]
  local input; input=$(jq -nc --arg c "$3" --argjson b "$4" --argjson t "${5:-null}" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:({command:$c,run_in_background:$b} + if $t == null then {} else {timeout:$t} end)}')
  local output got; output=$(echo "$input" | bash "$SCRIPT" 2>&1); got=$?
  if [ "$got" != "$2" ]; then echo "FAIL $1: expected $2, got $got"; FAIL=1; fi
  if [ -n "${6:-}" ] && ! grep -Fq -- "$6" <<<"$output"; then
    echo "FAIL $1: expected message containing '$6', got '$output'"; FAIL=1
  fi
}
# The same suite commands are safe to run in the foreground (#2002).
for suite in "heavy-run --no-pause npm run verify" "npx playwright test" "go test ./..." \
             "npm t" "bun test" "node --test" "cargo test" \
             "npx jest" "pnpm --filter app run test:unit" "bash -c 'npm t'"; do
  check "bg $suite" 2 "$suite" true
  check "fg $suite" 0 "$suite" false
done
check "bg nextest does not limit npm" 2 "cargo nextest run && npm t" true
check "bg nested quoted example" 0 "bash -c 'echo npm t'" true
check "bg checkup" 2 "env -u CI npm run checkup" true
check "bg lookup" 0 "command -v vitest" true
check "bg wrapped pytest" 2 "uv run pytest" true
check "bg unrelated bail" 2 "echo --bail && npm t" true
check "bg second suite unlimited" 2 "go test -failfast ./... && node --test" true
check "bg each suite limited" 0 "go test -failfast ./... && bun test --bail" true
check "bg go failfast" 0 "go test -failfast ./..." true
check "bg playwright max failures" 0 "npx playwright test --max-failures=1" true
check "bg bun bail" 0 "bun test --bail" true
check "bg build only" 0 "npm run verify:build-pipeline" true
check "bg quoted command" 0 "echo 'go test ./...'" true
check "bg playwright report" 0 "npx playwright show-report" true
check "bg pytest blocked" 2 "heavy-run .venv/bin/python -m pytest -q" true
check "bg pytest maxfail ok" 0 "heavy-run .venv/bin/python -m pytest -q --maxfail=50" true
check "bg pytest -x ok" 0 "pytest -q -x tests/" true
check "bg npm test blocked" 2 "npm test" true
check "bg vitest bail ok" 0 "npx vitest run --bail=50" true
check "storm env ok" 0 "REPO_STORM_LIMIT=25 pytest -q" true
check "foreground ok" 0 "pytest -q" false
check "bg non-test ok" 0 "cargo build --release" true
check "pytest-xdist word not matched" 0 "echo pytest-xdist" true

# Quoted descriptions do not start suites or set limits (agentbrew#2001).
check "quoted suite in commit" 0 'npm run build && git commit -m "fix pytest flake"' true
check "quoted flag in test name" 2 'npm test -- -t "renders -x flag"' true
check "quoted bats abort" 2 "bats -f 'accepts --abort here' tests" true
check "quoted nextest example" 0 "echo 'cargo nextest run --nff'" true
check "quoted flag after nextest" 2 "cargo nextest run && pytest -k 'uses --bail'" true

check "quoted limit in comment" 2 "pytest # --bail" true
check "heredoc suite" 0 "cat <<EOF
pytest
EOF" true
check "quoted nextest limit value" 2 'cargo nextest run --max-fail "all"' true
check "quoted nextest profile" 2 'cargo nextest run "--profile=ci"' true
check "quoted nextest override" 0 'cargo nextest run -P ci "--fail-fast"' true
check "quoted bail in nextest chain" 2 "cargo nextest run '--bail' && pytest" true

# nextest stops on failure by default, but a profile can change that (agentbrew#2003).
check "bg nextest default" 0 "cargo nextest run" true
check "bg wrapped nextest" 0 "heavy-run cargo nextest run --workspace" true
check "bg nextest opt-out" 2 "cargo nextest run --no-fail-fast" true
check "bg nextest quoted opt-out" 2 "cargo nextest run '--no-fail-fast'" true
check "bg nextest opt-out alias" 2 "cargo nextest run --nff" true
check "bg nextest unlimited" 2 "cargo nextest run --max-fail=all" true
check "bg nextest profile" 2 "cargo nextest run --profile ci" true
check "bg nextest profile equals" 2 "cargo nextest run --profile=ci" true
check "bg nextest short profile" 2 "cargo nextest run -P ci" true
check "bg nextest env profile" 2 "NEXTEST_PROFILE=ci cargo nextest run" true
check "bg nextest explicit override" 0 "cargo nextest run --profile ci --fail-fast" true
check "bg nextest numeric limit" 0 "cargo nextest run -P ci --max-fail 3" true
check "bg cargo test still blocked" 2 "cargo test" true
check "bg nextest does not exempt pytest" 2 "cargo nextest run && pytest" true
check "bg nextest mention does not exempt pytest" 2 "pytest -k 'cargo nextest run'" true
check "bg nextest limit belongs to nextest" 2 "cargo nextest run --fail-fast && pytest" true
check "bg nextest profile needs its own limit" 2 "pytest -x && cargo nextest run --profile ci" true
check "bg nextest opt-out in chain" 2 "cargo nextest run && cargo nextest run --no-fail-fast" true
check "fg nextest opt-out" 0 "cargo nextest run --no-fail-fast" false
msg=$(jq -nc '{tool_name:"Bash",tool_input:{command:"cargo nextest run --no-fail-fast",run_in_background:true}}' | bash "$SCRIPT" 2>&1 >/dev/null)
for want in 'cargo nextest' '--no-fail-fast' '--fail-fast'; do
  grep -Fq -- "$want" <<<"$msg" || { echo "FAIL: nextest message lacks: $want"; FAIL=1; }
done

# bats stops on its first failure with --abort (agentbrew#1697: a background heavy-run bats --abort was blocked).
check "bats trace is not a limit" 2 "bats -x x.bats" true
check "bats trace with a pytest argument" 2 "heavy-run bats -x pytest x.bats" true
check "wrapper flag before pytest" 2 "bash -x pytest" true
check "pytest positional argument" 2 "pytest -- -x" true
check "pytest exit first" 0 "pytest -x" true
check "pytest module exit first" 0 "heavy-run python -m pytest -x" true
check "quoted pytest filter" 2 "pytest -k '-x'" true
check "other suite with -x" 2 "npx vitest run -x" true
check "continued bats abort" 0 $'heavy-run bats \\\n  --abort x.bats' true
check "bats pipe filter" 0 "heavy-run bats --filter 'a|b' --abort x.bats" true
check "bats semicolon filter" 0 'heavy-run bats --filter "a;b" --abort x.bats' true
check "bats flag as filter text" 2 "bats --filter '--abort' x.bats" true
check "abort in another command" 2 "bats x.bats && echo --abort" true
check "bg bats abort ok" 0 "heavy-run bats --abort revamp/tests/acceptance-integrity.bats" true
check "bg bats abort after path ok" 0 "bats revamp/tests/acceptance-integrity.bats --abort" true
check "bg bats blocked" 2 "heavy-run bats revamp/tests/acceptance-integrity.bats" true
check "abort outside bats blocked" 2 "git rebase --abort; pytest -q" true
check "abort for other tool blocked" 2 "npx vitest run --abort" true

# Full-run CI waits, foreground or background (PR 1373: a job had failed while the agent still waited).
check "pr 1373 run watch blocked" 2 "timeout 1800 gh run watch 46110246456 --repo fyodoriv/agentbrew --interval 60 --exit-status" false
check "bg run watch blocked" 2 "gh run watch 46110246456 --exit-status" true
check "run watch no exit-status blocked" 2 "gh run watch 46110246456" false
check "pr checks watch blocked" 2 "gh pr checks 1373 --repo fyodoriv/agentbrew --watch" true
check "pr checks watch with global repo flag blocked" 2 "gh -R fixture/repo pr checks 42 --watch" true
check "pr checks explicit watch disabled is one-shot" 0 "gh -R example/project pr checks 42 --watch=false" false
check "pr checks explicit watch enabled is blocked" 2 "gh -R example/project pr checks 42 --watch=true" false
check "pr checks watch fail-fast blocked" 2 "gh pr checks 1373 --watch --fail-fast" false
check "chained run watch blocked" 2 "cd repo && gh run watch 46110246456 --exit-status" false
check "one-shot pr checks ok" 0 "gh pr checks 1373 --repo fyodoriv/agentbrew --json bucket" false
check "run view ok" 0 "gh run view 46110246456 --log-failed" false
check "watcher ok" 0 "bash ~/.claude/codeassist/hooks-scripts/lib/ci-watch-fail-fast.sh 46110246456 --repo fyodoriv/agentbrew" true 2700000
check "watcher rest ok" 0 "bash hooks/lib/ci-watch-fail-fast.sh --rest 1373" false
check "quoted mention ok" 0 "git commit -m 'stop using gh run watch'" false
# Review of #2831: the wait is `gh` in command position, behind any wrapper or launcher.
for wait in \
  'gh -R example/project run watch 1' \
  'gh --repo=example/project run watch 1' \
  "bash -c 'gh run watch 1'" \
  'eval "gh run watch 1"' \
  'out=$(gh run watch 1)' \
  'echo start `gh run watch 1`' \
  'echo ci-watch-fail-fast; gh run watch 1' \
  'bash hooks/lib/ci-watch-fail-fast.sh --help && gh pr checks 5 --watch' \
  'GH_X=1 env -u CI timeout -k 10 "$T" gh run watch 1' \
  '/opt/homebrew/bin/gh run watch 1' \
  'if gh run watch 1; then echo ok; fi' \
  '{ gh run watch 1; }' \
  'gh pr checks ${PR} --watch'; do
  check "wait blocked: $wait" 2 "$wait" false
done
for read in \
  'gh run watch --help' \
  'gh pr checks --watch -h' \
  'echo gh run watch' \
  'rg gh run watch' \
  'grep -n gh pr checks --watch' \
  "bash -c 'echo gh run watch'"; do
  check "no wait: $read" 0 "$read" false
done

# A watcher that may outlive the tool limit keeps running: the hook raises the timeout.
check_raised() { # label expected-timeout-ms command [tool-timeout-ms]
  local input out got
  input=$(jq -nc --arg c "$3" --argjson t "${4:-null}" '{command:$c,run_in_background:true,description:"d"} + if $t == null then {} else {timeout:$t} end')
  out=$(jq -nc --argjson i "$input" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:$i}' | bash "$SCRIPT" 2>/dev/null); got=$?
  if [ "$got" != 0 ] || ! jq -e --argjson i "$input" --argjson ms "$2" \
      '.hookSpecificOutput | .updatedInput == ($i + {timeout:$ms}) and (has("permissionDecision") | not)' <<<"$out" >/dev/null 2>&1; then
    echo "FAIL $1: expected timeout $2, got rc=$got out='$out'"; FAIL=1
  fi
}
# A background watcher must not outlive the tool's background limit (agentbrew#1656: a watcher with
# a 2700 s limit was stopped at the tool's default 1800 s, before the macOS job ended).
W="bash hooks/lib/ci-watch-fail-fast.sh"
check_raised "bg watcher wrapper over default blocked" 2700000 "timeout 2700 $W 1373 --repo fyodoriv/agentbrew"
check "bg watcher wrapper with tool limit ok" 0 "timeout 2700 $W 1373 --repo fyodoriv/agentbrew" true 2700000
check_raised "bg watcher wrapper over tool limit blocked" 2700000 "timeout 2700 $W --rest 1373" 600000
check_raised "bg watcher flag over default blocked" 3600000 "$W 1373 --timeout 3600"
check_raised "bg watcher flag= over default blocked" 3600000 "$W --timeout=3600 1373"
check "bg watcher flag with tool limit ok" 0 "$W 1373 --timeout 3600" true 3600000
check "bg watcher short flag ok" 0 "$W 1373 --timeout=600" true
check "bg watcher short wrapper ok" 0 "timeout 1800 $W 1373" true
check_raised "bg watcher minutes wrapper blocked" 2700000 "timeout 45m $W 1373"
check "bg watcher wrapper capped by flag ok" 0 "timeout 3600 $W 1373 --timeout 900" true
check "fg watcher wrapper ok" 0 "timeout 2700 $W 1373" false
check "other command timeout not matched" 0 "timeout 2700 sleep 1; $W 1373 --timeout 600" true
# agentbrew#1861: a timeout belongs to its own command.
check_raised "wrapper on previous line ignored" 2700000 "timeout 600 git fetch
$W 1373"
check_raised "flag on following line ignored" 2700000 "$W 1373
some-tool --timeout 60"
check_raised "wrapper before semicolon ignored" 2700000 "timeout 600 git fetch; $W 1373"
check_raised "raise uses the watcher flag" 900000 "$W 1373 --timeout 900
some-tool --timeout 3600" 600000
check_raised "sequential watchers share the tool budget" 5400000 "$W 1373 && $W 1374"
check "watcher over the longest tool limit blocked" 2 "$W 1373 --timeout 9000" true 600000 "may run 9000 s"
check "watcher flag on continued line applies" 0 "$W 1373 "$'\\\n'"  --timeout 600" true
# agentbrew#1791: a plain watcher has the same 2700 s default limit as the wrapped one, so it gets the same verdict.
check_raised "bg plain watcher over default blocked" 2700000 "$W 1373 --repo fyodoriv/agentbrew"
check "bg plain watcher with tool limit ok" 0 "$W 1373 --repo fyodoriv/agentbrew" true 2700000
check_raised "bg plain rest watcher over default blocked" 2700000 "cd repo && $W --rest 1373"
# agentbrew#1803: a watcher on a later line, after an env prefix, or in a subshell is still a watcher.
check_raised "bg watcher on second line blocked" 2700000 "cd repo
$W 1373 --repo x/y"
check_raised "bg watcher after env blocked" 2700000 "env GH_X=1 $W 1373"
check_raised "bg watcher after var prefix blocked" 2700000 "GH_X=1 GH_Y=2 $W 1373"
check_raised "bg watcher in subshell blocked" 2700000 "($W 1373)"
check_raised "bg watcher in command substitution blocked" 2700000 "out=\$($W 1373)"
check "bg watcher on second line with tool limit ok" 0 "cd repo
$W 1373" true 2700000
check "bg read of watcher on second line not a watcher" 0 "cd repo
cat hooks/lib/ci-watch-fail-fast.sh" true
check "bg watcher test file not a watcher" 0 "bash hooks/lib/ci-watch-fail-fast.test.sh" true
check "bg read of watcher not a watcher" 0 "cat hooks/lib/ci-watch-fail-fast.sh" true
check "fg plain watcher ok" 0 "$W 1373 --repo fyodoriv/agentbrew" false
msg=$(jq -nc --arg c "$W 1373 --timeout 9000" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$c,run_in_background:true}}' | bash "$SCRIPT" 2>&1 >/dev/null)
for want in '9000 s' '1800 s' '7200000' '--timeout'; do
  grep -Fq -- "$want" <<<"$msg" || { echo "FAIL: background limit message lacks: $want"; FAIL=1; }
done

for watcher_call in \
  '/bin/bash hooks/lib/ci-watch-fail-fast.sh 1373' \
  'bash "hooks/lib/ci-watch-fail-fast.sh" 1373' \
  'bash "$HOME/.claude/codeassist/hooks-scripts/lib/ci-watch-fail-fast.sh" 1373' \
  'bash -x hooks/lib/ci-watch-fail-fast.sh 1373' \
  'sh hooks/lib/ci-watch-fail-fast.sh 1373' \
  'time bash hooks/lib/ci-watch-fail-fast.sh 1373' \
  'timeout -k 10 3600 bash hooks/lib/ci-watch-fail-fast.sh 1373' \
  'echo start | bash hooks/lib/ci-watch-fail-fast.sh 1373' \
  'if true; then bash hooks/lib/ci-watch-fail-fast.sh 1373; fi' \
  '{ bash hooks/lib/ci-watch-fail-fast.sh 1373; }'; do
  check_raised "bg watcher form: $watcher_call" 2700000 "$watcher_call"
done
check "quoted watcher uses its own limit" 0 'sh "hooks/lib/ci-watch-fail-fast.sh" --timeout=600 1373' true
check "watcher respects a short wrapper with options" 0 "timeout -k 10 600 $W 1373" true
check_raised "redirected watchers still run in sequence" 5400000 "$W 1373 2>&1 && $W 1374"
check_raised "piped watchers overlap" 2700000 "$W 1373 | $W 1374"
check_raised "detached watchers overlap" 2700000 "$W 1373 & $W 1374"
check_raised "separate waits add their own limits" 3000000 "$W 1373 --timeout 1200; $W 1374 --timeout 1800"
check_raised "a short first watcher adds only its own limit" 3300000 "timeout 600 $W 1373 && $W 1374"
check "a timeout around a file read is allowed" 0 "timeout 3600 cat hooks/lib/ci-watch-fail-fast.sh" true
check "watcher name in an echo with an option is allowed" 0 'echo "hooks/lib/ci-watch-fail-fast.sh" --timeout 3600' true
check "watcher name in another tool argument is allowed" 0 'some-tool hooks/lib/ci-watch-fail-fast.sh --timeout=3600' true
check "variable watcher limit uses the default" 2 'bash hooks/lib/ci-watch-fail-fast.sh --timeout "$WATCH_SECONDS" 1373' true "" "may run 2700 s"
check "variable wrapper limit uses the default" 2 'timeout "$WATCH_SECONDS" bash hooks/lib/ci-watch-fail-fast.sh 1373' true "" "may run 2700 s"
check "watcher limit from a backtick" 2 'bash hooks/lib/ci-watch-fail-fast.sh --timeout `echo 9000` 1373' true "" "may run 2700 s"
check "wrapper signal and variable limit" 2 'timeout -s KILL $T bash hooks/lib/ci-watch-fail-fast.sh 1373' true "" "may run 2700 s"
check "shell syntax check is allowed" 0 'bash -n hooks/lib/ci-watch-fail-fast.sh' true
check "combined shell syntax flags are allowed" 0 '/bin/sh -nx "hooks/lib/ci-watch-fail-fast.sh"' true
check "watcher help is allowed" 0 "$W --help" true
check "watcher path after shell inline code is allowed" 0 'bash -c "echo fixture" hooks/lib/ci-watch-fail-fast.sh --timeout 3600' true
check "quoted shell example is allowed" 0 "printf '%s' 'bash hooks/lib/ci-watch-fail-fast.sh --timeout 3600'" true
check "watcher name in a heredoc is allowed" 0 'cat <<EOF
bash hooks/lib/ci-watch-fail-fast.sh --timeout 3600
EOF' true

# The block message names the watcher, its --rest pass, and that the run is not cancelled.
msg=$(jq -nc '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:"gh run watch 1 --exit-status"}}' | bash "$SCRIPT" 2>&1 >/dev/null)
for want in 'ci-watch-fail-fast.sh' '--rest' 'never cancels' 'first failed job' '--rest in the background' 'background timeout at least'; do
  grep -Fq -- "$want" <<<"$msg" || { echo "FAIL: CI block message lacks: $want"; FAIL=1; }
done

[ "$FAIL" = 0 ] && echo "background-suite-fail-fast: all passed"
exit $FAIL
