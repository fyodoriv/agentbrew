include "transcript-rows";
# Read raw lines in both passes so a partial write loses only that row.
def transcript_rows: inputs | fromjson? | objects;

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

def code_edit_path:
  select(.type == "tool_use") |
  if .name == "NotebookEdit" then .input.notebook_path
  elif .name == "Write" or .name == "Edit" or .name == "MultiEdit" then .input.file_path
  else empty end |
  strings | select(test("\\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|sh|go|rs|java|rb|cpp|c|h|swift|kt|kts|scala|php|cs|m|mm|ipynb)$"));

# Issue 1542: `python` can have a path, such as a virtual environment's.
def python_check: "(?:[A-Za-z0-9_./~+@%-]*/)?python3?\\s+-m\\s+(?:pytest|unittest)";

# Only known `uv run` flags can stand before the tool. An unknown flag could
# take the next word as its value and hide what really runs.
def uv_flags:
  "(?:\\s+(?:--(?:frozen|locked|no-sync|all-extras|all-groups|all-packages|isolated|no-project|offline|no-dev|exact|no-cache|quiet)|-q|" +
  "(?:--(?:project|directory|python|extra|group|only-group|no-group|package|with|with-editable|with-requirements|env-file)|-p)" +
  "(?:\\s+|=)(?!-)[A-Za-z0-9_./~+@:,=%\\[\\]-]+))*";

def local_gate:
  # Accept plain Clippy arguments so quoting or expansion cannot hide --fix.
  (test("^cargo\\s+clippy(?:\\s+[A-Za-z0-9_./~+@:,=%-]+)*\\s*$") and
    (test("\\s--fix(?:[=\\s]|$)") | not)) or
  test("^(?:" +
    "(?:npm|yarn|pnpm)\\s+(?:test|run\\s+(?:test|verify|build|check|lint|typecheck|checkup(?=\\s|$)))|" +
    "npx\\s+(?:vitest|jest|tsc|biome)|tsc\\s+--noEmit|pytest|shellcheck|bats|" +
    "go\\s+test|cargo\\s+(?:test|check)|(?:bash\\s+)?(?:\\./)?scripts/check\\.sh|" +
    "(?:make\\s+(?:test|check|lint|lint-full|test-all|test-changed|verify|ci)|node\\s+--test|" + python_check + "|" +
    "bash\\s+(?:(?:\\./)?scripts/(?:run-hook-fixtures|verify|verify-changed|local-gate|checkup)\\.sh|[A-Za-z0-9_./~+@%-]+\\.test\\.sh))(?=\\s|$)|" +
    "uv\\s+run" + uv_flags + "\\s+(?:pytest|ruff\\s+check|pyright|" + python_check + "(?=\\s|$))" +
    ")\\b");

# The folders that `uv run` flags point to. The hook checks that they are in
# the repository of the edits.
def uv_folders:
  [capture("^uv\\s+run(?<flags>" + uv_flags + ")\\s+").flags |
   scan("(?:^|\\s)--(?:directory|project)(?:\\s+|=)(\\S+)") | .[0]];

# Arguments of a repository gate. An option could turn the run into a listing.
def plain_words: "(?:\\s+[A-Za-z0-9_][A-Za-z0-9_.:=/-]*)*\\s*$";

# Issue 1489: a gate that only the repository itself defines. It counts only
# when the hook reads that the repository defines it and has no hosted CI.
def repo_gate:
  (capture("^(?:bash\\s+)?(?:\\./)?(?<name>scripts/(?:gate|ci|test)\\.sh)" + plain_words) | .kind = "script"),
  (capture("^(?:(?:npm|pnpm|yarn)\\s+run\\s+(?<name>gate|ci)|" +
           "(?:pnpm|yarn)\\s+(?<bare>gate|verify)|pnpm\\s+(?<pnpm>check))" + plain_words) |
     {kind: "package", name: (.name // .bare // .pnpm)}),
  (select(test("^make\\s+gate\\s*$")) | {kind: "make", name: "gate"});

# One leading `cd <plain path> &&` is allowed; any other compound is not.
# One trailing `| tail -N` or `| head -N` (with an optional `2>&1`) is allowed
# only for a hosted run watch: a pipe hides the exit status, so only the
# success line that the watch must print can prove the run passed.
def trailing_cut: "\\s+(?:2>&1\\s*)?\\|\\s*(?:tail|head)\\s+-(?:n\\s*)?[0-9]+\\s*$";

def leading_cd: "^\\s*cd\\s+(?<dir>[A-Za-z0-9_./~+@:,%=-]+)\\s+&&\\s+";
def without_leading_cd:
  if type == "string" then sub(leading_cd; "") else . end;
def cd_folder:
  if type == "string" then first(capture(leading_cd).dir) // "" else "" end;

def gate:
  (type == "string" and test(trailing_cut)) as $cut |
  if $cut then sub(trailing_cut; "") else . end |
  if type == "string" then sub("[ \\t]+2>&1[ \\t]*\\z"; "") else . end |
  if type != "string" or test("[;&|\\n\\r]|\\s(?:--help|-h|--version|-V|--dry-run|--list|--list-tests|--list-only|--collect-only|--co|--fixtures|--fixtures-per-test|--setup-plan|--markers|--show-files|--show-settings|--exit-zero)(?:[=\\s]|$)") then null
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
      uv_folders as $folders | if $folders == [] then {} else {at: $folders} end
    else first({repo: repo_gate}) // null end
  end |
  if $cut and (.run? == null) then null else . end;

def result_text:
  if type == "string" then .
  elif type == "array" then map(.text? // "" | strings) | join("\n")
  else "" end;

# Only host notices can finish a queued check. A quoted notice in tool
# output or an ordinary message cannot turn a launch into proof.
def completed_check:
  select(.isSidechain != true) |
  (if .type == "user" and .origin.kind? == "task-notification" then
     .message.content | result_text
   elif .type == "attachment" and .attachment.type? == "queued_command"
        and .attachment.commandMode == "task-notification" then .attachment.prompt
   else empty end) |
  strings | select(test("^\\s*<task-notification>")) |
  select(test("<status>completed</status>")) |
  select(test("<summary>[^<]*completed \\(exit code 0\\)</summary>\\s*</task-notification>")) |
  {task: capture("<task-id>(?<id>[A-Za-z0-9_-]+)</task-id>").id,
   call: capture("<tool-use-id>(?<id>[^<]+)</tool-use-id>").id};

def passed($gate):
  (.content | result_text) as $text |
  .is_error != true and
  ($text | test("^\\s*(?:PreToolUse hook (?:refused|denied)|Tool use was rejected|Command running in background|Command timed out|Exit code [1-9][0-9]*)\\b"; "i") | not) and
  ($gate.run == null or
    ($text | test("(?m)^Run [^\\r\\n]* \\(" + $gate.run + "\\) (?:has already )?completed with \\x27success\\x27\\s*$")));

if ($ARGS.named.mode // "") == "edited-paths" then
  transcript_rows | blocks | code_edit_path
else
# `last` names the latest counted edit: it tells one open point from the next.
# A count cannot: it drops when the folder of an edit is removed.
reduce transcript_rows as $row
  ({edits: 0, checks: {}};
    if $row | starts_turn then {edits: 0, checks: {}}
    else
      reduce ($row | completed_check) as $done (.;
        if .checks[$done.call].task == $done.task then .checks[$done.call].passed = true
        else . end) |
      reduce ($row | blocks) as $entry (.;
      ($entry | code_edit_path // null) as $path |
      # The hook excludes scratch paths outside any Git working tree.
      if $path != null and (($ARGS.named.outside // []) | index($path) == null) then
        .edits += 1 | .last = ($entry.id // "\(.edits)") | .paths[$path] = true
      elif $entry.type == "tool_use" and $entry.name == "Bash" and
           ($entry.id | type) == "string" and $entry.id != "" then
        ($entry.input.command | without_leading_cd) as $command |
        ($entry.input.run_in_background == true) as $background |
        ($command | gate) as $gate |
        .checks[$entry.id] as $attempt |
        if $attempt == null then
          .checks[$entry.id] = {command: (if $gate == null then null else $command end), gate: $gate,
            background: $background, after_edit: .edits, cwd: ($row.cwd // ""), cd: ($entry.input.command | cd_folder)}
        elif $gate == null or $attempt.gate != $gate or $attempt.command != $command or
             $attempt.background != $background or $attempt.after_edit != .edits then
          .checks[$entry.id] = {duplicate: true}
        else .checks[$entry.id].cd |= (if . == "" then $entry.input.command | cd_folder else . end)
        end
      elif $entry.type == "tool_result" and ($entry.tool_use_id | type) == "string" and
           .checks[$entry.tool_use_id] != null then
        .checks[$entry.tool_use_id] |= (
          if .has_result then {duplicate: true}
          else . as $attempt |
            .has_result = true |
            if $attempt.background then
              # A hosted watch still needs its own success line.
              if $attempt.gate != null and $attempt.gate.run == null and $entry.is_error != true then
                .task = (($entry.content | result_text |
                  capture("^\\s*Command running in background with ID: (?<id>[A-Za-z0-9_-]+)(?:\\.|\\s|$)").id) // null)
              else . end
            else .passed = ($attempt.gate != null and ($entry | passed($attempt.gate)))
            end
          end)
      else . end)
    end)
| .edits as $edits
| [.checks[] | select(.passed and .after_edit == $edits)] as $passed
# One line for each passed check that needs facts: the hook reads them.
| if ($ARGS.named.mode // "") == "folder-checks" then
    $passed[] | select(.gate.repo or .gate.at) |
    [.cwd, .cd] + (if .gate.at then ["uv", (.gate.at | join(" "))] else [.gate.repo.kind, .gate.repo.name] end) |
    join("\u001f")
  else
    # Keep the current turn's paths for the pending watch check.
    ([$edits, ([$passed[] | select((.gate.repo or .gate.at) | not)] | length), .last] | @tsv),
    ((.paths // {}) | keys[])
  end
end
