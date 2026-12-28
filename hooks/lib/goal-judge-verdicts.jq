# Used by hooks/checks/goal-judges-before-stop.sh with
# `jq -R -r -n --argjson canon <{judge id: canonical prompt}> --arg lib <hook lib dir> --arg contract <contract path>
# --arg mode <all|g|t> [--arg contract_sha <current contract hash>]`. Mode g prints only the G row (the hook runs it on the
# grep-selected, line-numbered transcript rows, so the full transcript is
# parsed once). Mode t prints only the T row.
# Input: a Claude Code transcript, read as raw lines (a torn last line is
# skipped, not fatal). Repeating the current condition keeps its verdicts.
# When a contract hash is supplied, earlier panels on that contract also
# count toward the round cap.
# Output, tab-separated:
#   G <active> <owner text, base64> <ended> <final state> <start line>
#               active is 1 when the last `/goal` command with an argument
#               set a goal (not clear/stop/...); the owner text is that
#               argument, read from the transcript the runner cannot edit;
#               ended is 1 when a host `goal_status` attachment with met or
#               failed true follows the latest goal start; the final state is
#               the State of the last judge prompt before that row.
#               The start line is the original transcript line number.
#   B <cwd>     distinct Bash working directories since the latest goal start
#   R <n>       judge launches (background) with no completion yet; only
#               a launch whose prompt is the exact official prompt counts
#   P <tool_use_id> <judge> <rubric sha> <state> <contract sha>
#               one per judge call whose prompt has the GOAL-JUDGE-PROMPT
#               header, in transcript order (rounds, frozen set, rubrics, and
#               contract)
#   H <n>       number of distinct named judges called on one state in one
#               earlier goal scope, using the current contract hash
#   V <tool_use_id> <judge> <score> <cache> <state> <model> <prompt_ok> <type_ok> <messaged> <header_ok> <vendor>
#   T <family>  the runner's model family (its last turn), so the hook can
#               keep the runner's own model from holding a judge majority
#   M <tool_use_id>   a result with more than one verdict block (ignored)
#   J <tool_use_id> <judge> <state> <report, base64>
#               one report per judge call, quoting the most detailed copy of
#               its first verdict
#   D <tool_use_id> [<blocker title, base64>]
#               a missing label (no title) or one labelled blocker
#   O <tool_use_id> <state> <model> <type_ok> <messaged> <tools> <prompt, base64>
#               one per overseer call (GOAL-OVERSEER-PROMPT header)
#   Q <tool_use_id> <judge> <score>
#               a ruling from the overseer's last GOAL-OVERSEER-VERDICT block
#               (Q: overseer id, judge, score, reason given 1/0;
#                W: overseer id, the block's State: value, its Blockers: count
#                or "-" when the block has no Blockers: line)
#   U <tool_use_id>   an unofficial judge run: an Agent/Task call without the
#               header, or a Bash call that starts a model (`claude -p`,
#               `codex exec`, `ollama run`, `llm`, or an Ollama HTTP call, in
#               command position), whose result or notification holds a
#               filled-in verdict for a contract judge (Judge:, Score: N).
#               A review that only quotes the template produces no verdict, so
#               it never counts.
#
# Only Agent/Task results, their background notifications, and the results
# of official Codex judge runs carry verdicts. An official Codex judge run is
# a foreground Bash call whose whole command is
#   [timeout N] codex exec [-m|-s|-C|--color <v>] [-c model=<v>]
#     [-c model_reasoning_effort=<v>] [--skip-git-repo-check] [--ephemeral]
#     [-] [2>/dev/null] <<'TAG'
#   <the judge prompt, starting GOAL-JUDGE-PROMPT>
#   TAG
# (a quoted tag, so the shell passes the body unchanged). It is read like an
# Agent judge call on model family "codex"; identical verdict blocks in its
# output (Codex logs the final message to stderr and prints it to stdout)
# count once. Any other `codex exec` with a verdict stays unofficial.
# Notifications are read from user rows, `attachment` rows (queued_command
# prompt), and `queue-operation` rows. prompt_ok is 1 when the call's prompt
# equals $canon[judge] (outer whitespace aside). model is the Agent `model`,
# else (none, empty, or "inherit") the calling turn's model, reduced to its
# family (opus, sonnet, ...). type_ok is 1 only for no `subagent_type` or
# `general-purpose`: a fork shares the runner's context, and a custom agent
# type brings its own system prompt that could steer the score. messaged is
# 1 when a SendMessage went to the judge's agent id (from its launch result)
# or name: a message can steer a running judge.

include "goal-command";

def texts: if type == "string" then . elif type == "array" then map(texts) | join("\n")
  elif type == "object" then ((.text // .content // "") | texts) else "" end;
def trim: gsub("^\\s+|\\s+$"; "");
def family: ascii_downcase as $m
  | first(("opus", "sonnet", "haiku", "fable") as $f | select($m | contains($f)) | $f) // $m;
# The model family of the last main-thread assistant turn in an array of rows.
def runner_family: [ .[] | select(.type == "assistant" and (.isSidechain // false | not)) | .message.model // empty | strings
  | select(. != "<synthetic>") ] | last // "" | family;
# Drop `sh -n <file>` / `bash -n <file>` segments: a syntax check runs nothing.
def nocheck: gsub("(?<s>^|[;&|\n])[ \t]*(ba|z)?sh[ \t]+-n[ \t][^;&|\n]*"; "\(.s)");
def header($k): (capture("(?m)^" + $k + ":[ \t]*(?<v>[^\r\n]*)").v // "") | trim;
def judge_prompt: test("^\\s*GOAL-JUDGE-PROMPT v[0-9]");
def judge_id: if judge_prompt then (header("Judge-Id") | ascii_downcase) else "" end;
# Require the deployed script, foreground execution and a literal heredoc.
def hosted_body:
  select(.name == "Bash" and (.input.run_in_background? != true))
  | (.input.command // "" | strings)
  | ("bash '" + $lib + "/goal-judge-hosted.sh' <<'EOF'\n") as $prefix
  | select(startswith($prefix) and endswith("\nEOF"))
  | .[($prefix | length):-4]
  | select(judge_prompt and (split("\n") | all(. != "EOF")));
# A tag inside the body ends the heredoc and would run the rest as commands.
def direct_codex_body:
  if .name == "Bash" and (.input.run_in_background? != true) then
    ((.input.command // "") | tostring
     | capture("^\\s*(?:timeout[ \t]+[0-9]+[smhd]?[ \t]+)?codex[ \t]+exec(?:[ \t]+(?:(?:-m|--model|-s|--sandbox|-C|--cd|--color)[ \t]+[A-Za-z0-9._/~:+-]+|-c[ \t]+'?(?:model_reasoning_effort|model)=\"?[A-Za-z0-9._-]+\"?'?|--skip-git-repo-check|--ephemeral))*(?:[ \t]+-)?(?:[ \t]+2>[ \t]*/dev/null)?[ \t]+<<[ \t]*(?:'(?<a>[A-Za-z_][A-Za-z0-9_]*)'|\"(?<b>[A-Za-z_][A-Za-z0-9_]*)\")[ \t]*\n(?<body>[\\s\\S]*?)\n(?<end>[A-Za-z_][A-Za-z0-9_]*)[ \t]*\\s*$")
     | (.a // .b) as $tag
     | select(.end == $tag and (.body | split("\n") | any(. == $tag) | not))
     | .body | select(judge_prompt))
  else empty end;
def codex_body: hosted_body, direct_codex_body;
# A field line in a verdict block; tolerates list, quote, and bold marks.
def f($k): "[ \t>*_-]*" + $k + "[*_]*:[*_ \t]*([^\r\n<*_][^\r\n<]*?)[*_ \t]*(?:\r?\n|(?=<)|$)";
# The harness appends usage to a foreground result or puts it outside
# the result in a task notification. Match the entire trailer in either case.
def overseer_tools:
  (if startswith("<task-notification>") then
     split("</result>") | last | capture("^(?<note>\\s*<usage>[\\s\\S]*</usage>)\\s*</task-notification>\\s*\\z").note
   else . end
   | capture("(?:^|\\n)\\s*<usage>\\s*(?:" +
       "(?:<(?<token>[a-zA-Z0-9_]+_tokens)>[0-9]+</\\k<token>>\\s*)?<tool_uses>(?<xml>[0-9]+)</tool_uses>(?:\\s*<duration_ms>[0-9]+</duration_ms>)?" +
       "|(?:[a-zA-Z0-9_]+_tokens:[ \\t]*[0-9]+\\s+)?tool_uses:[ \\t]*(?<plain>[0-9]+)(?:\\s+duration_ms:[ \\t]*[0-9]+)?" +
       ")\\s*</usage>\\s*\\z")
   | (.xml // .plain) | select(test("^[1-9][0-9]*$"))) // "0";
def judge_verdicts:
  [ scan("[*_]*GOAL-JUDGE-VERDICT[*_]*[ \t]*\r?\n" + f("Judge") + f("Score") + f("Cache") + f("State"))
    | map(trim | gsub("^`|`$"; "")) ];
def judge_report:
  (capture("<result>(?<body>[\\s\\S]*?)</result>").body // .)
  | split("GOAL-JUDGE-VERDICT")[0] | trim;
def defect_rows($id):
  judge_report | split("\n")
  | map(gsub("\\*\\*|__"; "") | trim) as $lines
  | [ $lines[] | capture("^(?:(?:#+|[-*+]|[0-9]+[.)])[ \\t]+)*(?<kind>blocker|follow-up)(?:[ \\t]*\\((?:high|low)\\))?[ \\t]*[:–—][ \\t]*(?<title>.*)$"; "i") ] as $labels
  | if ($labels | length) == 0 and ($lines | any(ascii_downcase == "no defects found.") | not) then
      ["D", $id] | @tsv
    else
      $labels[] | select((.kind | ascii_downcase) == "blocker")
      | (.title | ascii_downcase | gsub("\\s+"; " ") | trim) as $title
      | select($title != "")
      | ["D", $id, ($title | @base64)] | @tsv
    end;

def goal_ended:
  .type == "attachment" and (.attachment | type) == "object" and .attachment.type == "goal_status"
  and (.attachment.met == true or .attachment.failed == true);

# A clear command or host end closes the goal. Keep its start so Stop can
# check the finished goal until another condition is set.
def goal_scope($all):
  reduce (range(0; $all | length) as $i | $all[$i]
          | if goal_ended then {end: $i} else {start: $i, args: goal_args} end) as $event
    ({condition: "", starts: [], end: null};
     if $event.end != null then
       .end = $event.end
     elif ($event.args | ascii_downcase | IN("clear", "stop", "off", "reset", "none", "cancel")) then
       .condition = ""
     elif .end != null or .condition != $event.args then
       .condition = $event.args | .starts += [$event.start] | .end = null
     else . end);

(if $mode == "g" then
    [ inputs | capture("^(?<line>[0-9]+):(?<json>.*)$")
      | {line: (.line | tonumber), row: (.json | fromjson?)} ]
  else [] end) as $selected
| (if $mode == "g" then [$selected[].row] else [inputs | fromjson?] end) as $all
| (if $mode == "t" then {} else goal_scope($all) end) as $scope
# Only a guard error for this tool id proves a launch never started.
| ([$all[] | select(.type == "user") | .message.content | arrays | .[]
    | select(.type? == "tool_result" and .is_error == true)
    | select((.content | texts) | test("^(PreToolUse:(Agent|Task) hook error: *)?\\[?agent-usage-guard(\\]|:)"))
    | {key: .tool_use_id, value: true}] | from_entries) as $denied
| $scope.starts as $goal_starts
| ($goal_starts | last // 0) as $start
| (if $scope.condition == "" then 0 else 1 end) as $active
| if $mode == "t" then
  # Mode t prints only the T row, from the rows on stdin (the hook runs it on
  # the rows appended since its cached parse; an empty family keeps the cache's).
  "T\t\($all | runner_family)"
elif $mode == "g" then
  # The host ends a native goal with a goal_status row whose met or failed is
  # true. The last such row after the latest goal start ends the goal; the
  # state of the last judge prompt before it is the goal's final judged state.
  $scope.end as $end
  | (if $end == null then "" else
      [ $all[$start:$end][] | select(.type == "assistant") | .message.content[]? | select(.type? == "tool_use")
        | if .name == "Agent" or .name == "Task" then (select($denied[.id] != true) | .input.prompt | strings) else codex_body end
        | select(judge_prompt and judge_id != "") | header("State") | select(test("^[A-Za-z0-9_.-]+$")) ]
      | last // "" end) as $frozen
  | (if ($goal_starts | length) == 0 then 1 else $selected[$start].line end) as $start_line
  | ["G", $active, ($scope.condition | @base64), (if $end == null then 0 else 1 end), $frozen, $start_line] | @tsv
else
  $all[$start:] as $rows
| ([ $rows[] | select(.type == "user") | .message.content | arrays | .[]
     | select(.type? == "tool_result") | {id: .tool_use_id, text: (.content | texts)} ]) as $results
| ($results | map({key: .id, value: .text}) | from_entries) as $rtext
| ([ $rows[] | select(.type == "assistant") | (.message.model // "inherit") as $turn
     | .message.content[]? | select(.type == "tool_use")
     | ([codex_body] | first) as $cx
     | select($cx != null or ((.name == "Agent" or .name == "Task") and $denied[.id] != true))
     | (if $cx != null then $cx else ((.input.prompt // "") | tostring) end) as $p
     | ((.input.model // "") | tostring) as $m
     | {key: .id, value: {
         prompt: $p,
         judge: ($p | judge_id),
         overseer: ($cx == null and ($p | test("^\\s*GOAL-OVERSEER-PROMPT v[0-9]"))),
         rubric: ($p | header("Rubric-SHA")), state: ($p | header("State")),
         contract: ($p | header("Contract-SHA")),
         model: (if $cx != null then "codex"
           else ((if $m == "" or ($m | ascii_downcase) == "inherit" then $turn else $m end) | tostring | family) end),
         typeok: (if $cx != null or ((.input.subagent_type // "") | IN("", "general-purpose")) then "1" else "0" end),
         name: (if $cx != null then "" else ((.input.name // "") | tostring) end),
         codex: ($cx != null),
         vendor: (if $cx != null then (if ([hosted_body] | length) == 1 then "openai" else "direct" end)
                  elif .name == "Agent" or .name == "Task" then "agent" else "unknown" end),
         bg: (.input.run_in_background? == true) }} ]
   | from_entries) as $agents
| ([ $rows[] | select(.type == "assistant") | .message.content[]? | select(.type == "tool_use")
     | select(.name == "SendMessage") | (.input.to // "") | tostring | select(. != "") ] | unique) as $sent
| ([ $rows[]
     | if .type == "user" then (.message.content | if type == "string" then . else empty end)
       elif .type == "attachment" then (.attachment.prompt // .attachment.content // empty | texts)
       elif .type == "queue-operation" then (.content // empty | texts)
       else empty end
     | select(test("<task-notification>"))
     | {id: ((capture("<tool-use-id>(?<id>[^<]+)</tool-use-id>").id) // ""),
        task: ((capture("<task-id>(?<t>[^<]+)</task-id>").t) // ""), text: .} ]) as $raw
# A resumed agent's later notification can carry only its task-id; bind it
# to the tool-use-id an earlier notification of the same task named.
| ([ $raw[] | select(.id != "" and .task != "") | {key: .task, value: .id} ] | from_entries) as $task2id
| ([ $raw[] | .id = (if .id == "" then ($task2id[.task] // "") else .id end) | del(.task) ]) as $notes
| ($results + $notes | map(select(.id != ""))
   | group_by(.id) | map({key: .[0].id, value: (map(.text) | join("\n"))}) | from_entries) as $outs
| ("[*_]*GOAL-JUDGE-VERDICT[*_]*[ \t]*\r?\n" + f("Judge") + "[ \t>*_-]*Score[*_]*:[*_ \t]*[0-9]") as $filled
| ([ $rows[] | select(.type == "assistant") | .message.content[]? | select(.type == "tool_use")
     | select(($outs[.id] // "") | any(scan($filled);
         (.[0] | trim | gsub("^`|`$"; "") | ascii_downcase) as $id | $canon[$id] != null))
     | select(
         ((.name == "Agent" or .name == "Task")
           and ($agents[.id].overseer | not)
           and ((((.input.prompt // "") | tostring) | test("^\\s*GOAL-JUDGE-PROMPT v[0-9]") | not)
                or $agents[.id].judge == ""))
         or (.name == "Bash" and $agents[.id] == null and ((.input.command // "") | tostring | contains("goal-judge-hosted.sh")))
         or (.name == "Bash" and $agents[.id] == null
           and (((.input.command // "") | tostring) | nocheck
                | test("(^|[;&|(`{\n]|\\$\\()[ \t]*(([A-Za-z_][A-Za-z0-9_]*=[^ \t]*|env|nohup|exec|time|command|sudo|timeout[ \t]+[^ \t]+)[ \t]+)*(claude[ \t]+([^;&|]*[ \t])?(-p|--print)|codex[ \t]+exec|ollama[ \t]+(run|generate)|llm)([^A-Za-z0-9_-]|$)|(curl|xh|http|wget)[^;&|]*(11434|/api/(generate|chat))"))))
     | .id ]) as $unofficial
# Only judge calls can excuse a Stop: a launch is a judge call run in the
# background, or a judge call whose result starts with the launch line.
| def official_prompt($a): ($a.judge != "") and ($canon[$a.judge] != null)
    and (($a.prompt | trim) == ($canon[$a.judge] | trim));
  ([ ($agents | to_entries[] | select(.value.bg and (official_prompt(.value) or .value.overseer)) | .key),
     ($results[] | select($agents[.id] != null and official_prompt($agents[.id]))
       | select(.text | test("^\\s*Async agent launched")) | .id) ] | unique) as $launched
| ([ $notes[] | .id ] | unique) as $done
| ([ $results[] | select(($agents[.id].judge // "") != "" or ($agents[.id].overseer // false))
     | {key: .id, value: ((.text | capture("agentId:[ \t]*(?<a>[A-Za-z0-9_-]+)").a) // "")} ] | from_entries) as $agentid
| ($rows | runner_family) as $runner
| ([ ($results + $notes)[] | select($agents[.id] != null and ($agents[.id].overseer | not))
     | .id as $oid
     | . + {verdicts: (.text | judge_verdicts | if $agents[$oid].codex then unique else . end)} ] | to_entries) as $judge_outputs
# Keep the same verdict that Stop reads first for this call. A repeat can
# supply more report text only if all four verdict fields match.
| (reduce ($judge_outputs[] | select(.value.verdicts | length == 1)) as $entry ({};
    $entry.value as $output
    | .[$output.id] as $report
    | ($output.text | judge_report | length) as $length
    | if $report == null then
        .[$output.id] = {index: $entry.key, verdict: $output.verdicts[0], text: $output.text, length: $length}
      elif $output.verdicts[0] == $report.verdict and $length > $report.length then
        .[$output.id] |= . + {text: $output.text, length: $length}
      else . end)) as $judge_reports
| "G\t\($active)\t\($scope.condition | @base64)",
  "T\t\($runner)",
  ([ $rows[] | select(.type == "assistant") | .cwd as $cwd
     | .message.content[]? | select(.type? == "tool_use" and .name == "Bash")
     | (.input.cwd // .input.workdir // $cwd // "") | strings | select(test("[\\r\\n\\t]") | not) ]
   | unique[] | "B\t\(.)"),
  "R\t\(($launched - $done) | length)",
  ( $unofficial[] | "U\t\(.)" ),
  ( ($ARGS.named.contract_sha // "") as $current_sha
    | select($current_sha != "")
    | ([0] + $goal_starts | unique) as $bounds
    | range(0; ($bounds | length) - 1) as $i
    | [ $all[$bounds[$i]:$bounds[$i+1]][]
        | select(.type == "assistant") | .message.content[]? | select(.type == "tool_use")
        | if .name == "Agent" or .name == "Task" then (select($denied[.id] != true) | .input.prompt | strings) else codex_body end
        | select(judge_prompt and header("Contract-SHA") == $current_sha)
        | {judge: judge_id, state: header("State")}
        | select($canon[.judge] != null and .state != "") ]
    | group_by(.state)[] | map(.judge) | unique | ["H", length] | @tsv ),
  ( $agents | to_entries[] | select(.value.judge != "")
    | ["P", .key, .value.judge, .value.rubric, .value.state, .value.contract] | @tsv ),
  # O: one per overseer call; Q: its rulings, from the last verdict block in
  # its output (the overseer may quote judge blocks before its own).
  ( $agents | to_entries[] | select(.value.overseer)
    | .key as $id | .value as $call
    | (($agentid[$id] // "") as $aid
       | (($aid != "" and ($sent | index($aid)) != null)
          or ($call.name != "" and ($sent | index($call.name)) != null))) as $msg
    | ($outs[$id] // "") as $out
    # Use the last message alone. An async launch result precedes the notification.
    | (([ $notes[] | select(.id == $id) | .text ] | last) // $rtext[$id] // ""
       | overseer_tools) as $tools
    | (["O", $id, $call.state, $call.model, $call.typeok, (if $msg then "1" else "0" end), $tools, ($call.prompt | @base64)] | @tsv),
      ( ($out | [splits("GOAL-OVERSEER-VERDICT")] | if length > 1 then last else "" end)
        | ( [ scan("(?m)^[ \t>*_-]*Ruling[ \t]+([A-Za-z0-9_.-]+)[*_]*:[*_ \t]*([0-9]+(?:\\.[0-9]+)?)[ \t]*/[ \t]*10[*_ \t]*(?:[-:\u2013\u2014][ \t]*)?([^\n]*)") ][]
            | (.[2] | gsub("^\\s+|\\s+$"; "")) as $why
            | ["Q", $id, (.[0] | ascii_downcase), .[1],
               (if ($why | length) >= 2 and ($why | startswith("<") | not) then ($why | length | tostring) else "0" end)] | @tsv ),
          ( ([ scan("(?m)^[ \t>*_-]*Blockers[*_]*:[*_ \t]*([0-9]+)") ][0][0] // "-") as $blockers
            | [ scan("(?m)^[ \t>*_-]*State:[*_ \t]*([A-Za-z0-9_.-]+)") ][0][0] // ""
            | ["W", $id, ., $blockers] | @tsv ) ) ),
  ( $judge_outputs[] | .key as $index | .value
    | .id as $id | $agents[$id] as $call | .verdicts as $v
    | if ($v | length) > 1 then "M\t\($id)"
      elif ($v | length) == 1 then
        $v[0] as $x
        | ($x[1] | capture("^(?<n>[0-9]+(\\.[0-9]+)?)[ \t]*/[ \t]*10$").n // "bad") as $score
        | ($x[0] | ascii_downcase) as $judge
        | ((($call.prompt | trim) == (($canon[$judge] // "") | trim)) and ($canon[$judge] != null)) as $ok
        | (($agentid[$id] // "") as $aid
           | (($aid != "" and ($sent | index($aid)) != null)
              or ($call.name != "" and ($sent | index($call.name)) != null))) as $msg
        | ["V", $id, $judge, $score, $x[2], $x[3], $call.model, (if $ok then "1" else "0" end), $call.typeok,
           (if $msg then "1" else "0" end),
           # Header bound to this verdict's own judge and state: an official
           # run of an earlier round (for the score history).
           (if ($call.prompt | test("^\\s*GOAL-JUDGE-PROMPT v[0-9]"))
               and ($call.prompt | contains("\nJudge-Id: " + $judge + "\n"))
               and ($call.prompt | contains("\nState: " + $x[3] + "\n")) then "1" else "0" end), $call.vendor] | @tsv,
          # Keep one J row at the first verdict's position, even when a later
          # copy had more detail.
          (if $judge_reports[$id].index == $index then
             (["J", $id, $judge, $x[3], ($judge_reports[$id].text | trim | @base64)] | @tsv),
             ($judge_reports[$id].text | defect_rows($id))
           else empty end)
      else empty end )
  end
