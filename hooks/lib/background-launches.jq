# agentbrew/hooks/lib/background-launches.jq
#
# Shared transcript filter: which background launches are still running.
# Used by goal-wait-needs-background, goal-retro-before-stop and
# verify-before-completion (agentbrew issues 1563, 1564, 1565).
#
# Use: hook_jq -s -L "$__HOOK_LIB_DIR" --argjson maxage 7200 \
#        'include "background-launches"; background_launches($maxage)' <transcript>
#
# Input: the transcript rows (slurped). Output:
#   {launched: <all background launches seen>,
#    running: [{id, name, command, task}]}
#
# A launch is a tool result that says "Async agent launched" (Agent/Task) or
# "Command running in background with ID: <id>" (Bash with
# run_in_background: true). It is finished when:
#   - a task notice names its tool-use id. Notices arrive as `user` rows,
#     `attachment` rows (`queued_command`, text in `.attachment.prompt`) or
#     `queue-operation` rows (`.content`). Only text that starts with
#     `<task-notification>` counts, so a quoted marker never finishes a launch;
#   - a TaskStop/KillShell/KillBash call stopped its task id, or the newest
#     `task_status` attachment row for its task id has an end status
#     (completed, failed, killed, stopped, cancelled, error); or
#   - it is older than $maxage seconds (a lost notice must not hold forever).
#     A launch with no readable timestamp stays running.

def texts:
  if type == "string" then .
  elif type == "array" then map(texts) | join("\n")
  elif type == "object" then ((.text // .content // "") | texts)
  else "" end;

def background_launches($maxage):
  . as $rows
  | [ $rows[] | select(.type == "assistant") | .message.content[]?
      | select(.type == "tool_use" and (.id | type == "string")) ] as $uses
  | ([ $uses[] | select(.name == "Agent" or .name == "Task" or .name == "Bash")
      | {key: .id, value: {name, background: (.input.run_in_background == true),
                           command: ((.input.command // .input.description // "") | tostring)}} ]
     | from_entries) as $calls
  | ([ $uses[] | select(.name == "TaskStop" or .name == "KillShell" or .name == "KillBash")
      | {key: .id, value: ((.input.task_id // .input.shell_id // .input.bash_id // .input.id // "") | tostring)} ]
     | from_entries) as $stops
  | [ $rows[] | select(.type == "user") | (.timestamp // null) as $ts | .message.content | arrays | .[]
      | select(.type? == "tool_result" and .is_error != true and (.tool_use_id | type == "string"))
      | . + {ts: $ts} ] as $results
  | ([ $results[] | $stops[.tool_use_id] // empty | select(. != "") ]
     + ([ $rows[] | select(.type == "attachment" and .attachment.type? == "task_status")
          | .attachment | {task: (.taskId // "" | tostring), status: (.status // "" | tostring)} ]
        | group_by(.task) | map(last) | map(select(.task != "" and (.status | test("^(completed|failed|killed|stopped|cancell?ed|error)$")))) | map(.task))) as $stopped
  | ([ $results[]
       | $calls[.tool_use_id] as $call | select($call != null)
       | (.content | texts) as $text
       | if ($call.name == "Agent" or $call.name == "Task") and ($text | test("^\\s*Async agent launched")) then
           {id: .tool_use_id, ts, name: $call.name, command: $call.command,
            task: (($text | capture("agentId: (?<t>[A-Za-z0-9_-]+)").t)? // "")}
         elif $call.name == "Bash" and $call.background
              and ($text | test("^\\s*Command running in background with ID: [A-Za-z0-9_-]+")) then
           {id: .tool_use_id, ts, name: $call.name, command: $call.command,
            task: ($text | capture("with ID: (?<t>[A-Za-z0-9_-]+)").t)}
         else empty end ] | unique_by(.id)) as $launched
  | ([ ($rows[] | select(.type == "user") | .message.content | select(type == "string")),
       ($rows[] | select(.type == "user") | .message.content | arrays | .[]
        | select(.type? == "text") | .text // "" | tostring),
       ($rows[] | select(.type == "attachment" and .attachment.type? == "queued_command")
        | .attachment.prompt // "" | tostring),
       ($rows[] | select(.type == "queue-operation") | .content // "" | tostring)
     | select(test("^\\s*<task-notification>"))
     | scan("<tool-use-id>([^<]+)</tool-use-id>") | .[0] ] | unique) as $done
  | {launched: ($launched | length),
     running: [ $launched[]
       | select((.id as $i | $done | index($i)) == null)
       | select(.task == "" or (.task as $k | $stopped | index($k)) == null)
       | select((.ts | tostring | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601? // null) as $at
                | $at == null or (now - $at) < $maxage)
       | {id, name, command, task} ]};
