# Ignore partial lines at either end. Only host result records identify
# finished calls. A message or a copy of a tool request is not a result.
def finished:
  if .type == "user" then
    .message.content? as $content |
    [$content | arrays | .[] | objects | select(.type == "tool_result")] as $results |
    if ($results | length) > 0 then $results[].tool_use_id
    elif .isMeta or .isCompactSummary or .origin.kind? == "task-notification" then empty
    else
      # A real prompt clears the previous turn. Host notifications do not.
      [$content | strings, (arrays | .[] | objects | select(.type == "text") | .text | strings)] |
      if length > 0 and (first | test("^\\s*<task-notification>") | not) then null else empty end
    end
  elif .type == "response_item" then
    .payload | objects |
    if .type == "message" and .role == "user" then null
    else select(.type | strings | endswith("_call_output")) | .call_id end
  else empty end;

(reduce (inputs | fromjson? | objects | finished) as $id ($place; $id)) as $last |
{timestamp: $timestamp, hookId: $hookId, decision: $decision, reason: $reason}
+ (if $toolName != "" then {toolName: $toolName} else {} end)
+ (if $event != "" then {event: $event} else {} end)
+ (if $latencyMs != "" then {latencyMs: ($latencyMs | tonumber)} else {} end)
+ (if $sessionId != "" and ($sessionId | test("[[:cntrl:]]") | not) then {sessionId: $sessionId} else {} end)
+ (if ($last | type == "string" and test("^[A-Za-z0-9_-]{1,256}\\z")) then {placeId: $last} else {} end)
