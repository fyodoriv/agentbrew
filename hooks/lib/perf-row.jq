# agentbrew/hooks/lib/perf-row.jq
#
# Builds one agent perf log row from a Claude Code hook payload.
# Used by hooks/checks/perf-record.sh. Events: PostToolUse and
# PostToolUseFailure (tool row), PreToolUse (attempt row), PermissionDenied
# (denied row), UserPromptSubmit (turn row). Tool and attempt rows of a
# background Agent or Task launch add "bg": true. Output is three lines:
#   1. the payload cwd (the shell maps it to a project name)
#   2. the UTC month (YYYY-MM), which names the log file
#   3. the row as JSON, without its leading "{" and without "project"
# Other events produce no output.
#
# Privacy: the row keeps only a step key. After the program name it keeps
# only known words ($words, from step-words.json) and plain long flags; a
# path keeps only a script file name; anything else is <arg>.
# src/metrics/step-key.ts holds the same rule for saved rows and --share.

def word_ok: test("^(-{1,2})?[A-Za-z0-9][A-Za-z0-9._:@+-]{0,39}$");

def tokenish:
  (length >= 20 and test("[0-9]"))
  or test("^(ghp_|gho_|ghs_|github_pat_|sk-|xox[a-z]-|AKIA)");

def clean_word:
  sub("[);&|]+$"; "")
  | if test("/") then
    (split("/") | last) as $base
    | if ($base | test("^[A-Za-z0-9][A-Za-z0-9._-]{0,39}\\.(sh|bash|mjs|cjs|js|ts|py|rb)$"))
      then $base else "<path>" end
  elif test("=") then (split("=")[0] | if word_ok then . + "=" else "<arg>" end)
  elif tokenish then "<redacted>"
  elif word_ok then .
  else "<arg>" end;

# Drop prefixes that hide the real command: "(", "cd X &&", VAR=value,
# env/nice/time/nohup/command/exec/timeout wrappers and their flags.
def strip:
  if test("^[({]\\s*") then sub("^[({]\\s*"; "") | strip
  elif test("^cd\\s+[^;&|]*?\\s*(&&|;)\\s*") then sub("^cd\\s+[^;&|]*?\\s*(&&|;)\\s*"; "") | strip
  elif test("^[A-Za-z_][A-Za-z0-9_]*=(\"[^\"]*\"|'[^']*'|\\S*)\\s+") then
    sub("^[A-Za-z_][A-Za-z0-9_]*=(\"[^\"]*\"|'[^']*'|\\S*)\\s+"; "") | strip
  elif test("^(\\S*/)?(env|nice|time|nohup|command|exec|timeout)\\s+") then
    sub("^(\\S*/)?(env|nice|time|nohup|command|exec|timeout)\\s+"; "") | strip
  elif test("^-[unCSks]\\s+\\S+\\s+") then sub("^-[unCSks]\\s+\\S+\\s+"; "") | strip
  elif test("^-\\S*\\s+") then sub("^-\\S*\\s+"; "") | strip
  elif test("^[0-9]+[smhd]?\\s+") then sub("^[0-9]+[smhd]?\\s+"; "") | strip
  else . end;

# Key one simple command (no ;, &&, ||, or | left in it).
def unquote: if test("^\"[^\"]*\"$") or test("^'[^']*'$") then .[1:-1] else . end;

def cmd_word:
  unquote
  | if test("/") then
      (split("/") | last) as $base
      | if ($base | word_ok) then ($base | clean_word) else "<path>" end
    else clean_word end;

def script_file: test("^[A-Za-z0-9][A-Za-z0-9._-]{0,39}\\.(sh|bash|mjs|cjs|js|ts|py|rb)$");
def listed($list): . as $w | ($list // []) | index([$w]) != null;
def safe_marker: . == "<arg>" or . == "<path>" or . == "<redacted>";
def long_flag: length <= 32 and test("^--[a-z][a-z0-9]*(-[a-z0-9]+)*$");
def script_name: . as $w | [$w | splits("[:-]")] | all(listed($words[0].scriptWords));

# $b, the word after the program $a, or <arg>.
def second_word($a; $b):
  $words[0] as $k
  | if ($a | listed($k.silent)) then "<arg>"
    elif ($b | safe_marker or long_flag or listed($k.subcommands[$a]))
      or (($a | listed($k.taskRunners)) and ($b | script_name))
      or (($a | listed($k.interpreters)) and ($b | script_file))
      or ($a == "sleep" and ($b | test("^[0-9]{1,5}[smhd]?$")))
      or (($a == "head" or $a == "tail") and ($b | test("^-[0-9]{1,5}$")))
    then $b else "<arg>" end;

# $c, the word after "$a run", or <arg>.
def third_word($a; $c):
  $words[0] as $k
  | if ($c | safe_marker or long_flag or listed($k.afterRun[$a]))
      or (($a | listed($k.packageManagers)) and ($c | script_name))
    then $c else "<arg>" end;

def lint_key: . == "npx biome" or . == "npm run lint:changed";

def simple_key:
  sub("^\\s+"; "") | strip
  | if test("^(\\S*/)?heavy-run(?!\\s+(-h|--help|--status)(\\s|$))\\s+") then
      # Wrapped lint includes any wait for a slot. Keep only the sanitized key.
      sub("^(\\S*/)?heavy-run\\s+"; "") | simple_key
      | if lint_key then "heavy-run " + . else . end
    elif test("^\\$\\([^()]*\\)(\\s|$)") then capture("^\\$\\((?<in>[^()]*)\\)").in | simple_key
    else
      (gsub("\\$\\([^()]*\\)"; "$S") | [splits("\\s+")] | map(select(length > 0))) as $w
      | if ($w | length) == 0 then "Bash"
        else ($w[0] | cmd_word) as $a
          | if ($w | length) == 1 then $a
            else second_word($a; $w[1] | unquote | clean_word) as $b
              | if $b == "run" and ($w | length) > 2 then "\($a) run \(third_word($a; $w[2] | clean_word))"
                else "\($a) \($b)" end
            end
        end
    end;

# Drop unbalanced closing parens left by a subshell: "make check)".
def trim_close:
  if test("\\)\\s*$") and (([scan("\\(")] | length) < ([scan("\\)")] | length))
  then sub("\\)\\s*$"; "") | trim_close else . end;

# Split a command into simple commands. Each part records the operator
# before it: "start", "seq" (; && || & or a newline), or "pipe" (|). Quoted
# text and $(…) stay whole, so a ";" or a newline inside them does not split.
def parts:
  [scan("\"[^\"]*\"|'[^']*'|\\$\\([^()]*\\)|[0-9]*[<>]&[0-9-]*|&>>?|&&|\\|\\||\\|&?|[;&\n]|[^;&|<>\"'$0-9\n]+|.")]
  | reduce .[] as $t ({cur: "", op: "start", out: []};
      if ($t | test("^(&&|\\|\\||;|&|\n)$")) then .out += [{op, text: .cur}] | .cur = "" | .op = "seq"
      elif ($t | test("^\\|&?$")) then .out += [{op, text: .cur}] | .cur = "" | .op = "pipe"
      else .cur += $t end)
  | .out + [{op, text: .cur}]
  | map(.text |= (sub("^[\\s({]+"; "") | sub("[\\s}]+$"; "") | trim_close))
  | map(select(.text | test("^(done|fi|esac|do|then|else)?$") | not))
  | map(.text |= sub("^(do|then|else)\\s+"; ""));

# Drop heredoc bodies: their lines are data, not commands. Keeps the text
# after the "<<TAG" marker on its line ("<<'EOF' > f" keeps "> f").
def strip_heredocs:
  gsub("<<-?\\s*['\"]?(?<tag>[A-Za-z_][A-Za-z0-9_]*)['\"]?(?<rest>[^\n]*)\n[\\s\\S]*?\n[ \t]*\\k<tag>(?=\n|$)"; "\(.rest)");

# Commands that usually cost the most time in a compound line.
def heavy:
  ltrimstr("heavy-run ") |
  test("^(make|npm|npx|pnpm|yarn|bun|node|tsx|deno|vitest|jest|bats|pytest|cargo|go|tsc|docker|gradle|mvn|xcodebuild|swift|uv|pip|pip3|brew|playwright|biome|eslint|knip|bash|sh|zsh)\\b");

# Cheap commands that are never the slow step.
def trivial:
  test("^(cd|echo|printf|true|false|:|export|set|unset|pwd|test|\\[|\\[\\[|<path>|<arg>|Bash)\\b");

# Key the dominant command of a compound or multi-line command. Pipe stages after the first
# are filters (grep, tail, jq) and never win. Among the rest, the first
# known-heavy command wins; else the last non-trivial one; else the first.
# A loop or if header (until/while/for/if) is not a candidate; its keyword
# prefixes the chosen body command ("until sleep 1").
def bash_key:
  ((.tool_input.command // "") | tostring | strip_heredocs | parts) as $p
  | if ($p | length) == 0 then "Bash"
    else
      ($p | map(.text | capture("^(?<kw>until|while|for|if|elif)\\s").kw) | first // null) as $kw
      | [$p[] | select(.op != "pipe") | select(.text | test("^(until|while|for|if|elif)\\s") | not)
         | .text | simple_key] as $c
      | (if ($c | length) == 0 then ($p[0].text | simple_key)
         else ([$c[] | select(heavy)] | first)
           // ([$c[] | select(trivial | not)] | last)
           // $c[0] end) as $k
      | if $kw != null and ($c | length) > 0 then "\($kw) \($k)"
        elif ($k | ltrimstr("heavy-run ") | lint_key) and ([$c[] | select(trivial | not)] | length > 1)
        then "compound " + ($k | ltrimstr("heavy-run "))
        else $k end
    end;

def ext_key($tool):
  ((.tool_input.file_path // .tool_input.notebook_path // "") | tostring | split("/") | last) as $base
  | ($base | if test("\\.[A-Za-z0-9]{1,10}$") then (split(".") | last | ascii_downcase) else "none" end) as $ext
  | "\($tool):\($ext)";

def safe_name: tostring | gsub("[^A-Za-z0-9:_.-]"; "_") | .[0:80];

def step_key:
  (.tool_name // "unknown") as $t
  | if $t == "Bash" then bash_key
    elif ($t | test("^(Edit|Write|Read|MultiEdit|NotebookEdit)$")) then ext_key($t)
    elif $t == "Agent" or $t == "Task" then "agent:" + ((.tool_input.subagent_type // "general-purpose") | safe_name)
    elif $t == "Skill" then "skill:" + ((.tool_input.skill // .tool_input.command // "unknown") | safe_name)
    else ($t | safe_name) end;

# tool_use_id pairs an attempt row with its completion row. It is opaque.
def call_id: (.tool_use_id // "") | tostring | gsub("[^A-Za-z0-9_-]"; "") | .[0:64];

# Only agent_id marks a subagent: the main chat of an `--agent` session also
# sends agent_type. Keep the type, or one fixed word, never the id.
def agent_name:
  if .agent_id == null then null else (.agent_type // "subagent" | safe_name) end;

# A background agent launch returns at once; its completion row (if any)
# arrives when the worker ends, often in a later turn, with the worker's whole
# run time. Both rows say "bg": true, so the reader counts the launch as ran
# and keeps the worker's time out of tool time.
def background_launch:
  ((.tool_name // "") | test("^(Agent|Task)$"))
  and (([.tool_input | objects | .run_in_background] | first) == true);

# Fixed enums only. Missing execution-mode evidence is never inferred as foreground.
def sleep_loop_metadata:
  if .tool_name == "Bash" then
    {sleepLoop: (if (.tool_input.command | type) == "string"
      and (["until-while-sleep-v1", "for-sleep-v1", "not-observed-v1"] | index($ARGS.named.sleep_loop)) != null
      then $ARGS.named.sleep_loop else "unknown-v1" end),
     shellMode: (if .tool_input.run_in_background == true then "background"
       elif .tool_input.run_in_background == false then "foreground" else "unknown" end)}
  else {} end;

(.cwd // "" | tostring) as $cwd
| now as $now
| ($now | todate) as $ts
| ($now | strftime("%Y-%m")) as $month
| ((.session_id // "") | tostring | gsub("[^A-Za-z0-9_-]"; "")) as $sid
| if .hook_event_name == "UserPromptSubmit" then
    $cwd, $month, ({ts: $ts, sid: $sid, ev: "turn"} | tojson | .[1:])
  elif .hook_event_name == "PostToolUse" or .hook_event_name == "PostToolUseFailure" then
    $cwd, $month,
    ({ts: $ts, sid: $sid, tool: ((.tool_name // "unknown") | safe_name),
      ms: (if (.duration_ms | type) == "number" then .duration_ms else null end),
      ok: (.hook_event_name == "PostToolUse"),
      key: step_key, id: call_id, agent: agent_name}
     + sleep_loop_metadata
     + (if background_launch then {bg: true} else {} end)
     | tojson | .[1:])
  elif .hook_event_name == "PreToolUse" or .hook_event_name == "PermissionDenied" then
    $cwd, $month,
    ({ts: $ts, sid: $sid, ev: (if .hook_event_name == "PreToolUse" then "attempt" else "denied" end),
      tool: ((.tool_name // "unknown") | safe_name), key: step_key, id: call_id, agent: agent_name}
     + sleep_loop_metadata
     + (if .hook_event_name == "PreToolUse" and background_launch then {bg: true} else {} end)
     | tojson | .[1:])
  else empty end
