# Read raw lines in both passes so a partial write loses only that row.
def transcript_rows: inputs | fromjson? | objects;

def blocks: .message.content? | arrays | .[] | objects;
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

def edits_code_path:
  .type == "tool_use" and (.name == "Write" or .name == "Edit") and
  (.input.file_path | strings | test("\\.(ts|tsx|js|jsx|py|sh|go|rs|java|rb|cpp|c|h)$"));

# The hook passes `outside`: edited paths that are in no git working tree
# (scratch scripts in /tmp, $TMPDIR, ~/.cache). No gate applies to them.
def edits_code:
  edits_code_path and
  (.input.file_path as $path | ($ARGS.named.outside // []) | any(.[]; . == $path) | not);

def local_gate:
  test("^(?:" +
    "(?:npm|yarn|pnpm)\\s+(?:test|run\\s+(?:test|verify|build|check|lint|typecheck))|" +
    "npx\\s+(?:vitest|jest|tsc|biome)|tsc\\s+--noEmit|pytest|shellcheck|bats|" +
    "go\\s+test|cargo\\s+(?:test|check)|(?:bash\\s+)?(?:\\./)?scripts/check\\.sh|" +
    "(?:make\\s+(?:test|check)|node\\s+--test|python3?\\s+-m\\s+(?:pytest|unittest)|" +
    "bash\\s+(?:(?:\\./)?scripts/run-hook-fixtures\\.sh|[A-Za-z0-9_./~+@%-]+\\.test\\.sh))(?=\\s|$)|" +
    "uv\\s+run\\s+(?:pytest|ruff\\s+check|pyright)" +
    ")\\b");

# One leading `cd <plain path> &&` is allowed; any other compound is not.
# One trailing `| tail -N` or `| head -N` (with an optional `2>&1`) is allowed
# only for a hosted run watch: a pipe hides the exit status, so only the
# success line that the watch must print can prove the run passed.
def trailing_cut: "\\s+(?:2>&1\\s*)?\\|\\s*(?:tail|head)\\s+-(?:n\\s*)?[0-9]+\\s*$";

def gate:
  if type == "string" then sub("^\\s*cd\\s+[A-Za-z0-9_./~+@:,%=-]+\\s+&&\\s+"; "") else . end |
  (type == "string" and test(trailing_cut)) as $cut |
  if $cut then sub(trailing_cut; "") else . end |
  if type != "string" or test("[;&|\\n\\r]|\\s(?:--help|-h|--version|--dry-run|--list|--list-tests)(?:\\s|$)") then null
  else
    sub("^\\s*(?:[A-Za-z_][A-Za-z0-9_]*=\\S+\\s+)*"; "") |
    sub("^(?:timeout\\s+\\S+\\s+|heavy-run\\s+(?:--(?:exclusive|no-pause)\\s+)?)+";
      "") |
    if test("^gh\\s+run\\s+watch\\s+[0-9]+(?:\\s|$)") and
       test("\\s--exit-status(?:=true)?(?:\\s|$)") and
       (test("\\s--exit-status=(?!true(?:\\s|$))") | not) then
      {run: capture("^gh\\s+run\\s+watch\\s+(?<id>[0-9]+)").id}
    elif test("^(?:bash\\s+)?\\S*ci-watch-fail-fast\\.sh\\s") and test("\\s[0-9]{6,}(?:\\s|$)") then
      {run: capture("\\s(?<id>[0-9]{6,})(?:\\s|$)").id}
    elif local_gate then
      {}
    else null end
  end |
  if $cut and (.run? == null) then null else . end;

def result_text:
  if type == "string" then .
  elif type == "array" then map(.text? // "" | strings) | join("\n")
  else "" end;

def passed($gate):
  (.content | result_text) as $text |
  .is_error != true and
  ($text | test("^\\s*(?:PreToolUse hook (?:refused|denied)|Tool use was rejected|Command running in background|Command timed out|Exit code [1-9][0-9]*)\\b"; "i") | not) and
  ($gate.run == null or
    ($text | test("(?m)^Run [^\\r\\n]* \\(" + $gate.run + "\\) (?:has already )?completed with \\x27success\\x27\\s*$")));

if ($ARGS.named.mode // "") == "edited-paths" then
  transcript_rows | blocks | select(edits_code_path) | .input.file_path
else
reduce transcript_rows as $row
  ({edits: 0, checks: {}};
    if $row | starts_turn then {edits: 0, checks: {}}
    else reduce ($row | blocks) as $entry (.;
      if any($entry | edits_code; .) then .edits += 1 | .paths[$entry.input.file_path] = true
      elif $entry.type == "tool_use" and $entry.name == "Bash" and
           ($entry.id | type) == "string" and $entry.id != "" then
        if .checks[$entry.id] != null then .checks[$entry.id] = {duplicate: true}
        else
          .checks[$entry.id] = {
            gate: (if $entry.input.run_in_background == true then null else $entry.input.command | gate end),
            after_edit: .edits
          }
        end
      elif $entry.type == "tool_result" and ($entry.tool_use_id | type) == "string" and
           .checks[$entry.tool_use_id] != null then
        .checks[$entry.tool_use_id] |= (
          if .has_result then {duplicate: true}
          else . as $attempt |
            .has_result = true |
            .passed = ($attempt.gate != null and ($entry | passed($attempt.gate)))
          end)
      else . end)
    end)
| .edits as $edits
# Keep the current turn's paths for the pending watch check.
| ([$edits, ([.checks[] | select(.passed and .after_edit == $edits)] | length)] | @tsv),
  ((.paths // {}) | keys[])
end
