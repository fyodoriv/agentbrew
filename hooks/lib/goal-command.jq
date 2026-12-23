# Claude Code stores native goal starts as local user rows and native clear
# commands as system local_command rows. Pasted tags have neither marker.
def goal_args:
  select(.isSidechain != true)
  | if .type == "user" and .rowSource == "local" and .isMeta != true then
      .message.content
    elif .type == "system" and .subtype == "local_command" then
      .content
    else empty end
  | strings
  | capture("^\\s*<command-name>/goal</command-name>\\s*<command-message>goal</command-message>\\s*<command-args>(?<a>[\\s\\S]*)</command-args>\\s*$").a
  | gsub("^\\s+|\\s+$"; "")
  | select(. != "");
