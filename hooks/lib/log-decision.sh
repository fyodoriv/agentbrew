#!/bin/bash
# shellcheck shell=bash
# agentbrew/hooks/lib/log-decision.sh
#
# Telemetry primitive for the hooks layer. Every hook decision (allow /
# block / warn / mutate / bypass) gets logged as a JSON line to
# ~/.cache/agentbrew/hook-decisions.jsonl. This is the event-source-of-
# truth for:
#   - Phase 3 rule decommissioning: a hook with zero block events in 7
#     days probably isn't firing on real violations — investigate before
#     removing its corresponding rule from shared-rules.md.
#   - Cron auto-heal: read the snapshot to know which hooks are unhealthy.
#   - User self-audit: `tail -f ~/.cache/agentbrew/hook-decisions.jsonl |
#     jq` shows what the agent is doing in real-time.
#
# Log shape (one JSON object per line):
#   { "timestamp": ISO-8601 with millisecond precision,
#     "hookId": "code-no-timestamps",
#     "decision": "allow|block|warn|mutate|bypass|would-block",
#       (would-block: a block in the hook's report-only week; the call ran)
#     "reason": "...",
#     "toolName": "Edit" | "Bash" | ... (when available),
#     "event": "PreToolUse" | ... (when available),
#     "latencyMs": int (when measurable),
#     "placeId": "..." (optional call ID on block, would-block or chat-facts allow),
#     "sessionId": "..." (when known) }
#
# sessionId comes from HOOK_SESSION_ID, else from `.session_id` in the
# hook's INPUT variable (every check reads stdin into INPUT). Rows from a
# real agent session carry it; fixture runs pipe fake JSON without it, so
# `agentbrew metrics` counts only rows with a sessionId.
#
# HOOK_DECISIONS_LOG overrides the log file path. The fixture runner and
# hook tests point it at a temp file. Without it, a check run from a source
# checkout (hooks/checks sits beside this lib; a deployed tree has none) is a
# test or a hand run, not a chat, so it writes no row.
#
# Rotate on a new UTC day or at 90 MB. Same-day rotations use numbered parts.
# Delete archives with no write for over 30 days. Readers read both forms.
# The native writer (rust/agentbrew-hook/src/native.rs) does the same.

set -euo pipefail

__LOG_LIB_DIR="${BASH_SOURCE[0]%/*}"
[[ "${BASH_SOURCE[0]}" == */* ]] || __LOG_LIB_DIR=.
__LOG_LIB_DIR="$(CDPATH='' cd -- "${__LOG_LIB_DIR:-/}" && pwd)"
# shellcheck source=./bootstrap-endpoint-path.sh
source "$__LOG_LIB_DIR/bootstrap-endpoint-path.sh"

__LOG_FILE="${HOOK_DECISIONS_LOG:-${HOME}/.cache/agentbrew/hook-decisions.jsonl}"
__LOG_DIR="${__LOG_FILE%/*}"
[[ "$__LOG_FILE" == */* ]] || __LOG_DIR=.
__LOG_DIR="${__LOG_DIR:-/}"

# Ensure the log dir exists. Done lazily on the first call.
__ensure_log_dir() {
  if [ ! -d "$__LOG_DIR" ]; then
    mkdir -p "$__LOG_DIR" 2>/dev/null || true
  fi
}

# Rotate before an append. An empty argument samples the size and sets the
# caller's local timestamp in the same process that checks the log.
__rotate_log() {
  local stamp="$1" today="${1%%T*}" first="" result
  local limit=90000000
  if [ -n "$stamp" ]; then
    [ -s "$__LOG_FILE" ] && [ ! -L "$__LOG_FILE" ] || return 0
    IFS= read -r first 2>/dev/null <"$__LOG_FILE" || true
    [[ "$first" != '{"timestamp":"'"$today"* ]] || return 0
  fi
  # Lock the file itself. Another writer may have moved it while we waited.
  result="$(perl -MFcntl=:flock -MPOSIX=strftime -e '
    use strict;
    my ($path, $stamp, $limit, $dir) = @ARGV;
    $stamp ||= strftime("%Y-%m-%dT%H:%M:%S.000Z", gmtime);
    print "$stamp\n";
    my $today = substr($stamp, 0, 10);
    open my $file, "<", $path or exit;
    flock $file, LOCK_EX or exit;
    my @open = stat $file;
    my @live = lstat $path;
    exit unless @open && @live && -f _ && $live[7]
        && $open[0] == $live[0] && $open[1] == $live[1];
    my $prefix = qq({"timestamp":"$today);
    read $file, my $first, length($prefix);
    my $same_day = defined($first) && $first eq $prefix;
    exit if $same_day && $live[7] < $limit;
    (my $stem = $path) =~ s/\.jsonl$//;
    my $part = 0;
    my $archive = "$stem.$today.jsonl";
    while ($same_day || lstat $archive) {
        $same_day = 0;
        $archive = "$stem.$today." . ++$part . ".jsonl";
    }
    exit unless rename($path, $archive);
    close $file;
    my $base = $stem =~ s{.*/}{}r;
    my $cutoff = time - 30 * 86400;
    opendir my $folder, $dir or exit;
    for my $name (readdir $folder) {
        next unless $name =~ /\A\Q$base\E\.\d{4}-\d{2}-\d{2}(?:\.\d+)?\.jsonl\z/;
        my $entry = "$dir/$name";
        my @info = lstat $entry;
        unlink $entry if @info && -f _ && $info[9] < $cutoff;
    }
  ' "$__LOG_FILE" "$stamp" "$limit" "$__LOG_DIR" 2>/dev/null)" || return 0
  [ -n "$stamp" ] || timestamp="$result"
}

# Set the caller's local timestamp. About one in 50 appends uses Perl instead
# of date, so a size sample adds no process to an ordinary write.
__prepare_log_append() {
  timestamp=""
  if [ -s "$__LOG_FILE" ] && [ ! -L "$__LOG_FILE" ]; then
    if [[ -n "${HOOK_DECISIONS_LOG:-}" && "${HOOK_DECISIONS_TEST_CHECK_SIZE:-}" == 1 ]] || (( RANDOM < 655 )); then
      __rotate_log ""
      [ -z "$timestamp" ] || return 0
    fi
  fi
  if [ -n "${1:-}" ]; then
    timestamp="$1"
  else
    timestamp="$(date -u +"%Y-%m-%dT%H:%M:%S.000Z" 2>/dev/null || date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null)" || timestamp=""
  fi
  [ -z "$timestamp" ] || __rotate_log "$timestamp"
}

__log_off() {
  [ -z "${HOOK_DECISIONS_LOG:-}" ] && [ -d "$__LOG_LIB_DIR/../checks" ]
}

# Chat facts records the completed turn on its successful Stop row.
__log_needs_place() {
  [[ "$2" == block || "$2" == would-block || ( "$1" == chat-facts && "$2" == allow ) ]]
}

# Append a decision to the log. All fields except hookId, decision, and
# reason are optional; populated from env vars set by the calling hook
# script (HOOK_TOOL_NAME, HOOK_EVENT_NAME, HOOK_LATENCY_MS).
#
# Usage: log_decision "hookId" "decision" "reason"
log_decision() {
  ! __log_off || return 0
  __ensure_log_dir
  local hook_id="$1"
  local decision="$2"
  local reason="${3:-}"

  local timestamp stamp=""

  # Build the JSON line via jq -nc (compact, single-line, escaped). Falling
  # back to printf if jq isn't available — log lines may be ugly but the
  # hook itself stays functional.
  local jq_bin="${DOTFILES_JQ:-$(command -v jq 2>/dev/null || true)}"
  local session_id="${HOOK_SESSION_ID:-}"
  local place="" stop="" transcript="" meta="" session="" event="${HOOK_EVENT_NAME:-}"
  if [ -n "${INPUT:-}" ] && [ -n "$jq_bin" ]; then
    if __log_needs_place "$hook_id" "$decision"; then
      # Reuse the session lookup for the UTC stamp to offset the tail read. Keep the path local to this invocation.
      meta="$("$jq_bin" -r '
        def field: if type == "string" and (test("[[:cntrl:]]") | not) then . else "" end;
        [(now | strftime("%Y-%m-%dT%H:%M:%S.000Z")), (.session_id | field),
         (if .hook_event_name == "Stop" then "" else (.tool_use_id | field | select(test("^[A-Za-z0-9_-]{1,256}\\z"))) // "" end),
         (if .hook_event_name == "Stop" then "Stop" else "" end),
         (if .hook_event_name == "Stop" then .transcript_path | field else "" end)]
        | join("\u001f")' <<<"$INPUT" 2>/dev/null)" || meta=""
      IFS=$'\037' read -r stamp session place stop transcript <<<"$meta" || true
      event="${stop:-$event}"
      session_id="${session_id:-$session}"
    elif [ -z "$session_id" ]; then
      session_id="$("$jq_bin" -r '.session_id // empty' <<<"$INPUT" 2>/dev/null || true)"
    fi
  fi
  __prepare_log_append "$stamp"
  # Redirect stderr first so a failed append cannot print a shell error.
  if [ -n "$jq_bin" ]; then
    if [[ "$transcript" == /* && -f "$transcript" ]]; then
      tail -c 65536 "$transcript" 2>/dev/null | __append_decision_row || true
    else
      __append_decision_row </dev/null || true
    fi
  else
    # jq missing — write a minimal line. Better some data than none.
    printf '{"timestamp":"%s","hookId":"%s","decision":"%s","reason":"%s"}\n' \
      "$timestamp" "$hook_id" "$decision" "${reason//\"/\\\"}" 2>/dev/null >> "$__LOG_FILE" || true
  fi
}

# Use log_decision's locals. Only Stop events supply transcript bytes on stdin.
__append_decision_row() {
  "$jq_bin" -Rnc \
    --arg timestamp "$timestamp" \
    --arg hookId "$hook_id" \
    --arg decision "$decision" \
    --arg reason "$reason" \
    --arg toolName "${HOOK_TOOL_NAME:-}" \
    --arg event "$event" \
    --arg latencyMs "${HOOK_LATENCY_MS:-}" \
    --arg sessionId "$session_id" \
    --arg place "$place" \
    -f "$__LOG_LIB_DIR/log-decision.jq" 2>/dev/null >> "$__LOG_FILE"
}
