# For generated-targets.sh. Input: the hook event. $file: the target's text now.
# True when the Write or Edit leaves every agentbrew block as it is. Sync
# rewrites only those blocks and keeps the text around them.

# The marked blocks, marker lines included. null when there is no block, or
# when the markers do not pair.
def blocks:
  reduce split("\n")[] as $line ({kind: null, block: [], done: [], bad: false};
    ([$line | capture("^<!-- agentbrew:(?<kind>(instructions:)?)(?<edge>start|end) -->")] | first) as $mark
    | if $mark == null then
        if ($line | startswith("<!-- agentbrew:")) then .bad = true
        elif .kind != null then .block += [$line]
        else . end
      elif $mark.edge == "start" then
        if .kind != null then .bad = true else .kind = $mark.kind | .block = [$line] end
      elif .kind == $mark.kind then
        .done += [.block + [$line]] | .kind = null
      else .bad = true end)
  | if .bad or .kind != null or (.done | length) == 0 then null else .done end;

# The texts the file can hold after the call. Empty when that is not known.
def results:
  .tool_name as $tool
  | .tool_input as $input
  | ($input.old_string // "") as $old
  | ($input.new_string // "") as $new
  | if $tool == "Write" then [$input.content // ""]
    elif $old == "" then []
    else ($file | split($old)) as $parts
    | if ($parts | length) < 2 or (($parts | length) > 2 and $input.replace_all != true) then []
      else [$parts | join($new)]
        # An empty replacement can also take the line break after the old text.
        + (if $new == "" and ($old | endswith("\n") | not) then [$file | split($old + "\n") | join("")] else [] end)
      end
    end;

($file | blocks) as $before
| results as $after
| $before != null and ($after | length) > 0 and all($after[]; blocks == $before)
