# Merge the stdout JSON objects of several hook checks into one hook output.
# Input (jq -s): the objects, in check order. Used by hooks/dispatch.sh.
#
# Same rules the agent applies to parallel hooks, made explicit:
#   - text fields (reason, systemMessage, additionalContext, ...) join in order;
#   - a block decision wins, and a permission decision takes the strictest
#     value (deny, then ask, then allow);
#   - "continue": false wins;
#   - updatedInput merges in order, so a later check's key replaces an earlier one;
#   - every other key keeps the last value.

def texts(f): [.[] | f | select(type == "string" and . != "")];
# null, not empty: a missing text must not end the pipeline below.
def joined(f): texts(f) as $t | if ($t | length) > 1 then ($t | join("\n\n")) else null end;
def rank: {"deny": 3, "ask": 2, "allow": 1}[.] // 0;

. as $all
| (reduce $all[] as $o ({}; . * $o))
| (($all | joined(.reason?)) as $v | if $v then .reason = $v else . end)
| (($all | joined(.systemMessage?)) as $v | if $v then .systemMessage = $v else . end)
| (($all | joined(.stopReason?)) as $v | if $v then .stopReason = $v else . end)
| (($all | joined(.hookSpecificOutput?.additionalContext?)) as $v
    | if $v then .hookSpecificOutput.additionalContext = $v else . end)
| (($all | joined(.hookSpecificOutput?.permissionDecisionReason?)) as $v
    | if $v then .hookSpecificOutput.permissionDecisionReason = $v else . end)
| (if ($all | any(.[]; .decision? == "block")) then .decision = "block" else . end)
| (if ($all | any(.[]; .continue? == false)) then .continue = false else . end)
| ($all | texts(.hookSpecificOutput?.permissionDecision?) | max_by(rank)) as $strict
| if $strict != null and ($strict | rank) > 0 then .hookSpecificOutput.permissionDecision = $strict else . end
