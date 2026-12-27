include "transcript-rows";
# A host row is a user row the host writes, not the person: a task notice
# (`origin.kind`, or text that starts with `<task-notification>`) or a
# compaction summary. It does not start a new turn (issue 1984).
def host_row:
  (.isCompactSummary // false) == true or
  ((.origin | type) == "object" and .origin.kind == "task-notification") or
  ([.message.content | strings, (arrays | .[] | objects | select(.type == "text") | .text | strings)]
   | first // "" | test("^\\s*<task-notification>"));
def starts_turn:
  .type == "user" and (.isMeta // false | not) and (host_row | not) and
  ((.message.content | type) == "string" or
    (([blocks | select(.type == "text")] | length) > 0 and
     ([blocks | select(.type == "tool_result")] | length) == 0));

def text: if type == "string" then . elif type == "array" then map(.text? // "") | join(" ") else "" end;
def valid_tool_name: (strings | test("\\A[A-Za-z_][A-Za-z0-9_.:-]{0,127}\\z")) // false;
def safe_name: if valid_tool_name then . else "unnamed tool" end;
# A guard (a PreToolUse hook or a plugin), auto mode or a permission rule
# refused the call before it ran, so there is nothing to retry (issues 2656 and
# 2746). Only the start of the text counts: output can quote these words.
# A call the host never started is the same: the tool was missing, or the turn
# paused first.
def refusal:
  test("\\A(?:PreToolUse:[A-Za-z0-9_.-]+ hook error:"
    + "|Subagent spawn denied by a plugin:"
    + "|Permission for this (?:action|command|tool use) (?:was|has been) denied"
    + "|Permission to use [A-Za-z_][A-Za-z0-9_.:-]*(?: with command [\\s\\S]*?)? has been denied"
    + "|(?:<tool_use_error>)?(?:Error: )?No such tool available"
    + "|(?:<tool_use_error>)?Tool call skipped:"
    + "|(?:<tool_use_error>)?File is in a directory that is denied by your permission settings\\.)");
# A Bash command made only of read-only checks (search, list, compare, show)
# changes nothing. With a normal answer exit it leaves nothing to retry (issue
# 2686). Any other exit, and anything this list does not name, still counts.
def probe_segment:
  gsub("^\\s+|\\s+$"; "")
  | sub("^(?:(?:if|then|elif|else|while|until|do|!)(?:\\s+|$))+"; "")
  | (test("&") | not) and (
      . == "" or
      test("^(?:done|fi|for\\s+[A-Za-z_]\\w*(?:\\s+in(?:\\s+[^\\s]+)*)?|[A-Za-z_]\\w*=[^\\s]*)$") or
      test("^(?:done|fi)\\s+<\\s*[^\\s]+$") or
      test("^(?:cd|ls|cat|head|tail|grep|wc|cut|tr|jq|echo|printf|stat|diff|cmp|test|\\[\\[?|pwd|which|date|true)(?:\\s|$)") or
      (test("^rg(?:\\s|$)") and (test("\\s--pre(?:[=\\s]|$)") | not)) or
      (test("^sort(?:\\s|$)") and (test("\\s(?:-[A-Za-z]*o|--output|--compress-program)") | not)) or
      test("^uniq(?:\\s+-[^\\s]*)*$") or
      (test("^sedrange(?:\\s|$)") and (test("\\s-") | not)) or
      test("^command\\s+-[vV]\\s") or
      (test("^git(?:\\s+-C\\s+[^\\s]+|\\s+--no-pager)*\\s+(?:grep|show|log|diff|status|rev-parse|ls-tree|ls-files|ls-remote|merge-base|merge-tree|blame|cat-file)(?:\\s|$)")
        and (test("\\s(?:-O|--open-files-in-pager|--ext-diff|--output)") | not)) or
      (test("^gh(?:\\s+(?:-R|--repo)(?:\\s+|=)[^\\s]+)?\\s+(?:pr\\s+(?:view|checks|diff|list)|issue\\s+(?:view|list)|run\\s+(?:view|list))(?:\\s|$)")
        and (test("\\s(?:--web|-w)(?:\\s|$)") | not)));
def read_only_probe:
  .name == "Bash" and (.input.command? | type == "string") and
  (.input.command
   # A substitution, process substitution or heredoc can run anything.
   | (test("\\$\\(|`|<\\(|>\\(|<<") | not) and
     (gsub("\\\\\\n"; " ")
      | gsub("\\bsed\\s+-n\\s+(?:'[0-9,$]+p'|\"[0-9,$]+p\"|[0-9,]+p)(?=\\s|$)"; "sedrange")
      # Quoted and escaped text is data.
      | gsub("'[^']*'|\"(?:\\\\.|[^\"\\\\])*\"|\\\\."; "Q")
      | (test("['\"]") | not) and
        (gsub("(?<![^\\s;])#[^\\n]*"; "")
         | gsub("(?:[0-9]?>&[0-9]|(?:&|[0-9])?>\\s*/dev/null)(?=\\s|;|\\||&|$)"; " ")
         | (test(">") | not) and ([splits("&&|\\|\\||;|\\||\\n") | probe_segment] | all))));
def unique_by_id: group_by(.id) | map(select(length == 1) | .[0]) | INDEX(.id);
def same_action($f):
  .name == $f.name and (.name | valid_tool_name)
  and ($f.input | type == "object") and (.input | type == "object")
  and .input == $f.input;

# Input runs newest first. A true marker proves we found a real prompt.
# Restore row order without reversing the blocks within a message.
[label $stop | inputs | objects
 | if starts_turn then true, break $stop
   else [blocks | select(.type == "tool_use" or .type == "tool_result")] | select(length > 0)
   end]
| select(last == true)
| [ .[:-1] | reverse[] | .[] ] as $blocks
| [ $blocks[] | select(.type == "tool_use") | select(.id | strings | length > 0) ] as $calls
| ($calls | unique_by_id) as $unique_calls
| [ $blocks[] | select(.type == "tool_result") | select(.tool_use_id | strings | length > 0)
    | . as $r | ($r.content | text) as $t
    | { id: $r.tool_use_id,
        denied: ($t | test("\\buser (?:doesn.t want to proceed|denied)\\b|\\btool use was rejected by the user\\b"; "i")),
        refused: (($r.is_error // false) and ($t | refusal)),
        # Exit 1 is the "no match" or "differs" answer; 8 is pending checks.
        normal: ($t | test("\\AExit code [18](?![0-9])")),
        failed: (($r.is_error // false) or
          (($unique_calls[$r.tool_use_id].name | type == "string" and startswith("mcp__"))
           and ($t | test("not connected|timed out|ECONNREFUSED|connection refused"; "i")))) } ] as $results
| ($results | unique_by_id) as $unique_results
| [ $calls | to_entries[] | .key as $i | .value as $c
    | select($unique_calls[$c.id] != null)
    | $unique_results[$c.id] as $r
    | select($r != null) | { i: $i, id: $c.id, name: $c.name, input: $c.input, failed: $r.failed, denied: $r.denied, refused: $r.refused, normal: $r.normal } ] as $done
| [ $done[] | select(.failed and ((.denied or .refused or (.normal and read_only_probe)) | not)) | . as $f
    | select(any($reported | split("\n")[]; . == $f.id) | not)
    | select(any($done[];
        .i > $f.i and same_action($f) and (.denied or (.failed | not))) | not) ]
| if length == 0 then empty else
    # A retry gets a fresh ID. Use earlier failures for advice only.
    ([ .[] | . as $f | select(any($done[];
        .i < $f.i and .failed and ((.denied or .refused) | not) and same_action($f)))
      | .name | safe_name ] | unique) as $repeated |
    { ids: map(.id),
      reason: ("Unresolved tool failures this turn: "
        + (map(.name | safe_name) | unique | join(", "))
        + ". Verify any uncertain outcome first. If the result was expected, report it without retrying. "
        + (if ($repeated | length) > 0 then
             "Same input failed again for " + ($repeated | join(", "))
             + ". Do not repeat the unchanged call. "
           else "" end)
        + "Retry only after fixing the cause and only if the action is authorized and safe to repeat. Otherwise report the blocker.") }
  end
