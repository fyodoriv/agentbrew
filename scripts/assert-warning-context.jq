# Run with jq -se --arg event NAME. Reject empty output and extra verdicts.
length == 1 and (.[0].hookSpecificOutput |
  .hookEventName == $event and
  (.additionalContext | type == "string" and test("^\\[hook .+ WARN\\] .")))
