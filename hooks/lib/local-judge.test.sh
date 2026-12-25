#!/bin/bash
# Fixture for hooks/lib/local-judge.sh and local-judge.pl.
# Uses a synthetic loopback HTTP stub with recorded verdicts; no live model needed.
set -euo pipefail

__TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/local-judge-test.XXXXXX")"
SERVER_PID=""
cleanup() {
  [ -z "$SERVER_PID" ] || kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

export HOOK_DECISIONS_LOG="$TMP/decisions.jsonl"
export HOOK_REPORT_ONLY_FILE=/dev/null
export XDG_STATE_HOME="$TMP/state"
unset AGENTBREW_JUDGE_OLLAMA_URL AGENTBREW_JUDGE_MODEL AGENTBREW_JUDGE_TIMEOUT_MS AGENTBREW_JUDGE_MAX_CHARS

PASS=0
FAIL=0
check() {
  if [ "$2" = "$3" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    echo "FAIL: $1 (expected [$2], got [$3])" >&2
  fi
}

# Start a loopback stub that serves model metadata before a recorded chat reply.
with_stub() {
  local mode="$1"
  local port_file="$TMP/port.$mode"
  rm -f "$port_file" "$TMP/request.json"
  /usr/bin/perl -MIO::Socket::INET - "$mode" "$TMP/request.json" "$port_file" <<'PL' &
use strict;
use warnings;
use IO::Socket::INET;
use JSON::PP qw(encode_json);

my ($mode, $capture, $port_file) = @ARGV;
my $srv = IO::Socket::INET->new(LocalAddr => '127.0.0.1', LocalPort => 0, Listen => 1, ReuseAddr => 1) or die $!;
open my $pf, '>', $port_file or die $!;
print $pf $srv->sockport(), "\n";
close $pf;
while (my $conn = $srv->accept()) {
$conn->autoflush(1);
my $raw = '';
while ($raw !~ /\r?\n\r?\n/) {
    my $n = sysread($conn, my $chunk, 4096);
    last unless $n;
    $raw .= $chunk;
}
my ($headers, $body) = split /\r?\n\r?\n/, $raw, 2;
$body //= '';
my ($len) = $headers =~ /Content-Length:\s*(\d+)/i;
$len //= 0;
while (length($body) < $len) {
    my $n = sysread($conn, my $chunk, $len - length($body));
    last unless $n;
    $body .= $chunk;
}
if ($headers =~ m{^POST /api/show\s}) {
    my $status = $mode eq 'show500' ? '500 Internal Server Error' : '200 OK';
    my $info = { model_info => { 'general.architecture' => 'qwen3' } };
    $info->{remote_host} = 'https://example.com' if $mode eq 'remote-host';
    $info->{remote_model} = 'cloud-model' if $mode eq 'remote-model';
    my $metadata = encode_json($info);
    $metadata = 'not JSON' if $mode eq 'show-malformed';
    $metadata = '{}' if $mode eq 'show-empty';
    print $conn "HTTP/1.1 $status\r\nContent-Length: " . length($metadata) . "\r\nConnection: close\r\n\r\n$metadata";
    close $conn;
    next;
}
next unless $headers =~ m{^POST /api/chat\s};
open my $fh, '>', $capture or die $!;
print $fh $body;
close $fh;

if ($mode eq 'slow') {
    sleep 5;
    exit 0;
}
my $inner = '{"verdict":"ALLOW","reason":"short and clear"}';
$inner = '{"verdict":"BLOCK","reason":"unexplained term zorp"}' if $mode eq 'block';
$inner = '{"verdict":"BLOCK","reason":"run-on sentence with no' if $mode eq 'truncated';
$inner = 'not json at all' if $mode eq 'malformed';
$inner = JSON::PP->new->encode({ verdict => 'BLOCK', reason => "Explain \x{201c}term\x{201d}" }) if $mode eq 'unicode';
my $payload = encode_json({ message => { role => 'assistant', content => $inner } });
my $status = $mode eq 'http500' ? '500 Internal Server Error' : '200 OK';
print $conn "HTTP/1.1 $status\r\nContent-Type: application/json\r\nContent-Length: " . length($payload) . "\r\nConnection: close\r\n\r\n$payload";
close $conn;
last;
}
PL
  SERVER_PID=$!
  for _ in $(seq 1 40); do
    [ -s "$port_file" ] && break
    sleep 0.05
  done
  STUB_PORT="$(head -n 1 "$port_file")"
  [ -n "$STUB_PORT" ]
}

# shellcheck source=./stdin-json.sh
source "$__TEST_DIR/stdin-json.sh"
source "$__TEST_DIR/local-judge.sh"

# Observe jq arguments without dumping them. The judged text must only arrive on stdin.
REAL_JQ="${DOTFILES_JQ:-$(command -v jq)}"
export REAL_JQ JQ_ARG_MARKER="$TMP/jq-arg-marker"
cat >"$TMP/jq-spy" <<'SH'
#!/bin/bash
for arg in "$@"; do
  if [[ "$arg" == *TEXT_TO_JUDGE* ]]; then
    touch "$JQ_ARG_MARKER"
  fi
done
exec "$REAL_JQ" "$@"
SH
chmod +x "$TMP/jq-spy"
export DOTFILES_JQ="$TMP/jq-spy"


# 1. Recorded ALLOW verdict + payload contract.
with_stub allow
export HTTP_PROXY=http://127.0.0.1:9 http_proxy=http://127.0.0.1:9 ALL_PROXY=http://127.0.0.1:9 no_proxy="" NO_PROXY=""
AGENTBREW_JUDGE_OLLAMA_URL="http://127.0.0.1:$STUB_PORT" local_judge_run "ask-full-context" "RUBRIC_TEXT" "TEXT_TO_JUDGE"
check "private text absent from jq arguments" "0" "$(test ! -e "$JQ_ARG_MARKER" && echo 0 || echo 1)"
check "recorded ALLOW verdict" "ALLOW" "$LOCAL_JUDGE_VERDICT"
check "recorded ALLOW outcome" "allow" "$LOCAL_JUDGE_OUTCOME"
check "HOOK_LATENCY_MS set" "$LOCAL_JUDGE_MS" "${HOOK_LATENCY_MS:-unset}"
REQ="$(cat "$TMP/request.json")"
check "sends default model" "qwen3:4b" "$(hook_jq -r '.model' <<<"$REQ")"
check "disables thinking" "false" "$(hook_jq -r '.think' <<<"$REQ")"
check "keeps model warm" "10m" "$(hook_jq -r '.keep_alive' <<<"$REQ")"
check "uses JSON schema format" "ALLOW,BLOCK" "$(hook_jq -r '.format.properties.verdict.enum | join(",")' <<<"$REQ")"
check "embeds rubric in system prompt" "true" "$(hook_jq -r '.messages[0].content | contains("RUBRIC_TEXT")' <<<"$REQ")"
check "wraps text as data" "true" "$(hook_jq -r '.messages[1].content | contains("<text>\nTEXT_TO_JUDGE\n</text>")' <<<"$REQ")"
wait "$SERVER_PID" 2>/dev/null || true
SERVER_PID=""

# 2. Recorded BLOCK verdict.
with_stub block
AGENTBREW_JUDGE_OLLAMA_URL="http://127.0.0.1:$STUB_PORT" local_judge_run "ask-full-context" "r" "t"
check "recorded BLOCK verdict" "BLOCK" "$LOCAL_JUDGE_VERDICT"
check "recorded BLOCK reason" "unexplained term zorp" "$LOCAL_JUDGE_REASON"
wait "$SERVER_PID" 2>/dev/null || true
SERVER_PID=""

# Remote and unverified models must never receive a chat request.
for mode in remote-host remote-model show500 show-malformed show-empty; do
  with_stub "$mode"
  AGENTBREW_JUDGE_OLLAMA_URL="http://127.0.0.1:$STUB_PORT" local_judge_run "ask-full-context" "r" "private draft"
  check "$mode fails open" "fail-open" "$LOCAL_JUDGE_OUTCOME"
  check "$mode receives no chat request" "0" "$(test ! -e "$TMP/request.json" && echo 0 || echo 1)"
  kill "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null || true
  SERVER_PID=""
done

with_stub unicode
AGENTBREW_JUDGE_OLLAMA_URL="http://127.0.0.1:$STUB_PORT" local_judge_run "ask-full-context" "r" "t"
check "Unicode verdict is preserved" "BLOCK" "$LOCAL_JUDGE_VERDICT"
check "typographic quotes are preserved" "Explain “term”" "$LOCAL_JUDGE_REASON"
wait "$SERVER_PID" 2>/dev/null || true
SERVER_PID=""

# 3. Incomplete JSON fails open.
with_stub truncated
AGENTBREW_JUDGE_OLLAMA_URL="http://127.0.0.1:$STUB_PORT" local_judge_run "ask-full-context" "r" "t"
check "truncated verdict fails open" "ALLOW" "$LOCAL_JUDGE_VERDICT"
check "truncated reason fails open" "fail-open: malformed-response" "$LOCAL_JUDGE_REASON"
wait "$SERVER_PID" 2>/dev/null || true
SERVER_PID=""

# 4. Malformed and HTTP 500 fail open.
for bad_mode in malformed http500; do
  with_stub "$bad_mode"
  AGENTBREW_JUDGE_OLLAMA_URL="http://127.0.0.1:$STUB_PORT" local_judge_run "ask-full-context" "r" "t"
  check "$bad_mode verdict fails open" "ALLOW" "$LOCAL_JUDGE_VERDICT"
  check "$bad_mode outcome fails open" "fail-open" "$LOCAL_JUDGE_OUTCOME"
  wait "$SERVER_PID" 2>/dev/null || true
  SERVER_PID=""
done

# 5. Slow server hits the 3s hard deadline and fails open.
with_stub slow
START_MS="$(/usr/bin/perl -MTime::HiRes=time -e 'printf "%d", time()*1000')"
AGENTBREW_JUDGE_OLLAMA_URL="http://127.0.0.1:$STUB_PORT" AGENTBREW_JUDGE_TIMEOUT_MS=3000 local_judge_run "ask-full-context" "r" "t"
END_MS="$(/usr/bin/perl -MTime::HiRes=time -e 'printf "%d", time()*1000')"
ELAPSED=$((END_MS - START_MS))
check "slow server fails open" "fail-open" "$LOCAL_JUDGE_OUTCOME"
check "slow server ALLOW verdict" "ALLOW" "$LOCAL_JUDGE_VERDICT"
[ "$ELAPSED" -ge 2900 ] && [ "$ELAPSED" -lt 4200 ]
check "slow server stopped at ~3s (${ELAPSED}ms)" "0" "$?"
kill "$SERVER_PID" 2>/dev/null || true
wait "$SERVER_PID" 2>/dev/null || true
SERVER_PID=""

# 6. Timeout env var above 3000ms is capped at 3000ms.
with_stub slow
AGENTBREW_JUDGE_OLLAMA_URL="http://127.0.0.1:$STUB_PORT" AGENTBREW_JUDGE_TIMEOUT_MS=9000 local_judge_run "ask-full-context" "r" "t"
check "9000ms cap fails open by 3s" "fail-open" "$LOCAL_JUDGE_OUTCOME"
[ "$LOCAL_JUDGE_MS" -le 3300 ]
check "9000ms capped (${LOCAL_JUDGE_MS}ms)" "0" "$?"
kill "$SERVER_PID" 2>/dev/null || true
wait "$SERVER_PID" 2>/dev/null || true
SERVER_PID=""

# 7. Dead server fails open fast.
AGENTBREW_JUDGE_OLLAMA_URL="http://127.0.0.1:9" local_judge_run "ask-full-context" "r" "t"
check "dead server fails open" "fail-open" "$LOCAL_JUDGE_OUTCOME"
check "dead server ALLOW" "ALLOW" "$LOCAL_JUDGE_VERDICT"
[ "$LOCAL_JUDGE_MS" -lt 1000 ]
check "dead server fast (${LOCAL_JUDGE_MS}ms)" "0" "$?"

# 8. Non-loopback URL is refused without network I/O.
AGENTBREW_JUDGE_OLLAMA_URL="http://example.com:11434" local_judge_run "ask-full-context" "r" "t"
check "non-loopback refused" "fail-open: non-loopback-url" "$LOCAL_JUDGE_REASON"

# Many fences that never close must not slow the runner: its time limit starts later.
OPEN_FENCES="$(awk 'BEGIN { for (i = 0; i < 20000; i++) print "~~~x" }')"
AGENTBREW_JUDGE_OLLAMA_URL="http://127.0.0.1:9" local_judge_run "ask-full-context" "r" "$OPEN_FENCES"
check "20000 open fences reach the request" "fail-open: model-check-failed" "$LOCAL_JUDGE_REASON"
[ "$LOCAL_JUDGE_MS" -lt 3000 ]
check "20000 open fences take under 3s (${LOCAL_JUDGE_MS}ms)" "0" "$?"

# 9. Missing runner fails open.
SAVED_DIR="$__LOCAL_JUDGE_LIB_DIR"
__LOCAL_JUDGE_LIB_DIR="$TMP/empty-lib"
local_judge_run "ask-full-context" "r" "t"
check "missing runner fails open" "fail-open: runner-missing" "$LOCAL_JUDGE_REASON"
__LOCAL_JUDGE_LIB_DIR="$SAVED_DIR"

# 10. Perf log holds judge rows without prompt or reply text.
PERF_FILE="$(ls "$XDG_STATE_HOME/agentbrew/judge-perf/"*.jsonl)"
check "perf log exists" "0" "$?"
check "perf rows have no judged text" "0" "$(grep -c 'TEXT_TO_JUDGE\|zorp\|RUBRIC_TEXT' "$PERF_FILE" || true)"
check "perf rows record judge key" "true" "$(hook_jq -s 'any(.[]; .ev == "judge" and .key == "judge:ask-full-context")' "$PERF_FILE")"

if [ "$FAIL" -gt 0 ]; then
  echo "local-judge.test.sh: $FAIL failed, $PASS passed" >&2
  exit 1
fi
echo "local-judge.test.sh: $PASS passed"
