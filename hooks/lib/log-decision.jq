# Ignore partial lines at either end. Only host result records identify
# finished calls. A message or a copy of a tool request is not a result.
def finished:
  if .type == "user" then
    .message.content? | arrays | .[] | objects | select(.type == "tool_result") | .tool_use_id
  elif .type == "response_item" then
    .payload | objects | select(.type | strings | endswith("_call_output")) | .call_id
  else empty end;

(reduce (inputs | fromjson? | objects | finished) as $id ($place; $id)) as $last |
{timestamp: $timestamp, hookId: $hookId, decision: $decision, reason: $reason}
+ (if $toolName != "" then {toolName: $toolName} else {} end)
+ (if $event != "" then {event: $event} else {} end)
+ (if $latencyMs != "" then {latencyMs: ($latencyMs | tonumber)} else {} end)
+ (if $sessionId != "" then {sessionId: $sessionId} else {} end)
+ (if ($last | type == "string" and test("^[A-Za-z0-9_-]{1,256}\\z")) then {placeId: $last} else {} end)
