#!/bin/bash
# Test fixture for checks/start-refused-caught.sh. Run: bash start-refused-caught.test.sh
set -uo pipefail
SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/start-refused-caught.sh"
FAIL=0
check() { # label expected-exit command stdout background
  local input; input=$(jq -nc --arg c "$3" --arg o "$4" --argjson b "$5" '{hook_event_name:"PostToolUse",tool_name:"Bash",tool_input:{command:$c,run_in_background:$b},tool_response:{stdout:$o,stderr:""}}')
  local got; echo "$input" | bash "$SCRIPT" >/dev/null 2>&1; got=$?
  if [ "$got" != "$2" ]; then echo "FAIL $1: expected $2, got $got"; FAIL=1; fi
}
check "lock-held refill caught" 2 "sidequest gifts refill --for dad" '{"state":"running","since":"12:01"} refill started' false
check "already running caught" 2 "scripts/ship.sh" "ship: another run is already running for this branch" false
check "lock held caught" 2 "nohup worker start &" "error: lock held by pid 4121" false
check "bg task refusal caught" 2 "node job.js" "could not acquire lock" true
check "help for a launch" 0 "worker start --help" "already running" false
check "forwarded help still launches" 2 "npm run dev -- --help" "already running" false
check "launch refused" 2 "worker start" "already running" false
check "print a launcher" 0 "bat scripts/ship.sh" "already running" false
check "search then head" 0 "rg -n 'nohup' scripts/ship.sh | head" "already running" false
check "cat then head" 0 "cat scripts/ship.sh | head -50" "already running" false
check "revision then sed" 0 "git show HEAD:scripts/ship.sh | sed -n 1,80p" "already running" false
check "quoted search" 0 "rg -n 'nohup|setsid' scripts/ship.sh" "already running" false
check "quoted search then head" 0 "rg -n 'nohup|setsid' scripts/ship.sh | head" "already running" false
check "double quoted search" 0 'grep -E "refill|ship.sh" notes.md' "already running" false
check "quoted git pattern" 0 "git log --grep='ship.sh|refill'" "already running" false
check "quoted separators" 0 "grep 'refill && start; run' notes.md" "already running" false
check "quoted newline" 0 "rg 'refill
start' notes.md" "already running" false
check "count lines" 0 "cat scripts/ship.sh | wc -l" "already running" false
check "unique lines" 0 "cat scripts/ship.sh | sort | uniq" "already running" false
check "format lines" 0 "cat scripts/ship.sh | cut -f1 | tr a b | awk '{print}' | column -t" "already running" false
check "read fallback" 0 "cat scripts/ship.sh || true" "already running" false
check "pipeline fallback" 0 "rg 'refill|start' notes.md | sort | uniq -c | head || true" "already running" false
check "launch fallback" 2 "cat scripts/ship.sh || worker start" "already running" false
check "launch with fallback" 2 "npm run dev || true" "already running" false
check "launch after pattern" 2 "rg 'nohup|setsid' notes.md | worker start" "already running" false
check "quoted substitution" 2 'cat "$(scripts/ship.sh)"' "already running" false
check "launch in pipeline" 2 "cat notes | scripts/ship.sh | head" "already running" false
check "launch before head" 2 "scripts/ship.sh | head" "already running" false
check "substitution in reader" 2 "cat notes | head -n \$(scripts/ship.sh)" "already running" false
check "launch after printing" 2 "cat notes && scripts/ship.sh" "already running" false
check "quoted example" 0 "echo 'npm run dev'" "already running" false
check "dev refusal caught" 2 "npm run dev" "already running" false
check "help before launch" 2 "worker start --help && worker start" "already running" false
check "start after read caught" 2 "gh run list && npm run dev" "lock held" false
check "start after tests caught" 2 $'npm run test\nnpm run dev' "already running" false
check "test-like launcher caught" 2 "npm run test-server" "lock held" false
check "CI log" 0 "gh run view 123456789 --log-failed" "while the lock is held" false
check "CI list" 0 "gh run list" "another run is still running" false
check "CI watch" 0 "gh run watch 123456789" "lock held" false
check "test name" 0 "npm run test" "reports already running" false
check "test with args" 0 "npm run test -- --run" "lock held" false
check "real start ok" 0 "sidequest gifts refill --for dad" '{"state":"started","pid":5512}' false
check "grep of a log ok" 0 "grep -n 'already running' app.log" "12: already running" false
check "non-start ok" 0 "ls -la" "already running" false
check "pnpm tests" 0 "pnpm run test" "already running" false
check "yarn tests" 0 "yarn run test" "already running" false
check "bun tests" 0 "bun run test" "already running" false
check "nested start caught" 2 "gh run view \$(npm run dev)" "lock held" false
# An agent's tool-activity record shows its own call as running; nothing refused to start.
check "tool record, JSON lines" 0 "orca worker start --task t" '{"kind":"tool","name":"Bash","state":"completed"}
{"kind":"tool","name":"Bash","state":"running"}' false
check "tool record, nested and indented" 0 "orca worker start --task t" $'{\n  "entries": [\n    {\n      "kind": "tool",\n      "name": "Bash",\n      "state": "running"\n    }\n  ],\n  "limited": true\n}' false
check "launcher state beside a tool record" 2 "sidequest gifts refill" '{"kind":"tool","name":"Bash","state":"running"}
{"state":"running","since":"12:01"}' false
check "launcher state in a list" 2 "sidequest gifts refill" '{"runs":[{"state":"running","pid":1}]}' false
check "launcher state with a kind" 2 "sidequest gifts refill" '{"kind":"refill","state":"running"}' false
check "refusal text beside a tool record" 2 "npm run dev" '{"kind":"tool","name":"Bash","state":"running"} lock held' false
[ "$FAIL" = 0 ] && echo "start-refused-caught: all passed"
exit $FAIL
