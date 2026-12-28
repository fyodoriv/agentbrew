# For generated-targets.sh. Input: the hook event. $file: the target's text now.
# True when the Write or Edit leaves every agentbrew block as it is. Sync
# rewrites only those blocks and keeps the text around them.

# The open code fence after this line, or null. The same rules as nextFence in
# src/sync/marker-utils.ts: sync skips the markers inside a closed fence.
def fence($line):
  . as $open
  | if $open == null then
      ([$line | capture("^\\s*(?:(?:[-+*]|[0-9]{1,9}[.)])[ \\t]+)?(?<marks>`{3,}|~{3,})(?<info>[^\r]*)")] | first) as $m
      | if $m == null or (($m.marks | startswith("`")) and ($m.info | contains("`"))) then null else $m.marks end
    else
      ([$line | capture("^\\s*(?<marks>`{3,}|~{3,})(?<info>[^\r]*)")] | first) as $m
      | if $m != null and ($m.marks | startswith($open)) and ($m.info | test("^[ \\t]*$")) then null else $open end
    end;

# The marked blocks, marker lines included, each with the fence it starts in,
# and the fence left open at the end. A fence added or removed around a block
# changes one of these. null when there is no block, or the markers do not pair.
def blocks:
  reduce split("\n")[] as $line ({kind: null, block: [], done: [], bad: false, fence: null, at: null};
    .fence |= fence($line) |
    ([$line | capture("^<!-- agentbrew:(?<kind>(instructions:)?)(?<edge>start|end) -->")] | first) as $mark
    | if $mark == null then
        if ($line | startswith("<!-- agentbrew:")) then .bad = true
        elif .kind != null then .block += [$line]
        else . end
      elif $mark.edge == "start" then
        if .kind != null then .bad = true else .kind = $mark.kind | .block = [$line] | .at = .fence end
      elif .kind == $mark.kind then
        .done += [{at, block: (.block + [$line])}] | .kind = null
      else .bad = true end)
  | if .bad or .kind != null or (.done | length) == 0 then null else {done, fence} end;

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
