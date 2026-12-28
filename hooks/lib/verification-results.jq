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

# A word that turns a run into a listing, a dry run, a fix or a skip of the tests.
def unless_flag($flags): "(?![^\\n]*\\s(?:" + $flags + ")(?:[=\\s]|$))";

# Every command that counts as a check: the one list. `name` is the text the
# stop message prints (null when an earlier name covers the entry).
def known_checks: [
  {name: "npm/yarn/pnpm test or run test|verify|build|check|lint|typecheck|checkup",
   re: "(?:npm|yarn|pnpm)\\s+(?:test|run\\s+(?:test|verify|build|check|lint|typecheck|checkup(?=\\s|$)))\\b"},
  {name: "npx vitest|jest|tsc|biome, tsc --noEmit", re: "(?:npx\\s+(?:vitest|jest|tsc|biome)|tsc\\s+--noEmit)\\b"},
  {name: "npx eslint",
   re: ("npx\\s+eslint" + unless_flag("--fix|--init|--print-config|--env-info|--inspect-config") + "(?=\\s|$)")},
  {name: "npx playwright test", re: "npx\\s+playwright\\s+test(?=\\s|$)"},
  {name: "bun test, deno test", re: ("(?:bun|deno)" + unless_flag("--no-run") + "\\s+test(?=\\s|$)")},
  {name: "pytest, python -m pytest|unittest", re: ("(?:pytest\\b|" + python_check + "(?=\\s|$))")},
  {name: "poetry run or uv run pytest|ruff check",
   re: ("uv\\s+run" + uv_flags + "\\s+(?:pytest|ruff\\s+check" + unless_flag("--fix|--fix-only") + "|pyright|" + python_check + "(?=\\s|$))\\b")},
  {name: null,
   re: ("poetry\\s+run\\s+(?:pytest|mypy|ruff\\s+check" + unless_flag("--fix|--fix-only") + "|" + python_check + ")(?=\\s|$)")},
  {name: "tox",
   re: ("tox" + unless_flag("-l|-a|--listenvs|--listenvs-all|--notest|--showconfig|list|config|quickstart|devenv") + "(?=\\s|$)")},
  {name: "ruff check, mypy", re: ("(?:ruff\\s+check|mypy)" + unless_flag("--fix|--fix-only") + "(?=\\s|$)")},
  {name: "go test, go vet", re: ("(?:go\\s+test\\b|go\\s+vet" + unless_flag("-n") + "(?=\\s|$))")},
  # Accept plain Clippy arguments so quoting or expansion cannot hide --fix.
  {name: "cargo test|check|clippy|nextest run",
   re: ("(?:cargo\\s+(?:test|check)\\b|cargo\\s+clippy" + unless_flag("--fix") + "(?:\\s+[A-Za-z0-9_./~+@:,=%-]+)*\\s*$|" +
        "cargo\\s+nextest\\s+run" + unless_flag("--no-run") + "(?=\\s|$))")},
  {name: "swift test",
   re: ("swift\\s+test" + unless_flag("-l|list|--list-tests|--show-bin-path|--show-codecov-path|--show-code-coverage-path") + "(?=\\s|$)")},
  {name: "xcodebuild test",
   re: ("xcodebuild" + unless_flag("-showBuildSettings|-showTestPlans|-showdestinations|-list|-enumerate-tests") +
        "\\s+(?:[^\\n]*\\s)?test(?:-without-building)?(?=\\s|$)")},
  {name: "gradlew test",
   re: ("(?:\\./)?gradlew?" + unless_flag("-x|--exclude-task|-m") +
        "\\s+(?:(?:clean|-\\S+)\\s+)*(?::|(?::?[A-Za-z0-9_-]+:)+)?(?:test|check)(?=\\s|$)")},
  {name: "mvn test",
   re: ("(?:\\./)?mvnw?(?![^\\n]*(?:skipTests|maven\\.test\\.skip)(?!=false(?:\\s|$)))" +
        "\\s+(?:(?:clean|(?:-f|-pl|-P)\\s+[^\\s-]\\S*|-\\S+)\\s+)*(?:test|verify|integration-test)(?=\\s|$)")},
  {name: "dotnet test", re: ("dotnet\\s+test" + unless_flag("-t|--list-tests") + "(?=\\s|$)")},
  {name: "rspec", re: ("(?:bundle\\s+exec\\s+|(?:\\./)?bin/)?rspec" + unless_flag("-v|--init") + "(?=\\s|$)")},
  {name: "phpunit",
   re: ("(?:php\\s+)?(?:(?:\\./)?vendor/bin/)?phpunit" +
        unless_flag("--list-suites|--list-groups|--list-test-files|--generate-configuration|--migrate-configuration|--check-version|--atleast-version") +
        "(?=\\s|$)")},
  {name: "sbt test", re: "sbt(?:\\s+clean)?\\s+\"?test(?:Only)?(?=[\\s\"]|$)"},
  {name: "ctest", re: ("ctest" + unless_flag("-N|--list-presets|--show-only|--print-labels") + "(?=\\s|$)")},
  {name: "make test|check|lint|verify|ci",
   re: "make\\s+(?:test|check|lint|lint-full|test-all|test-changed|verify|ci)(?=\\s|$)\\b"},
  {name: "node --test, bats, shellcheck", re: "(?:node\\s+--test(?=\\s|$)|bats\\b|shellcheck\\b)"},
  {name: "bash <file>.test.sh, or scripts/check.sh|verify.sh|run-hook-fixtures.sh",
   re: ("(?:(?:bash\\s+)?(?:\\./)?scripts/check\\.sh\\b|" +
        "bash\\s+(?:(?:\\./)?scripts/(?:run-hook-fixtures|verify|verify-changed|local-gate|checkup)\\.sh|[A-Za-z0-9_./~+@%-]+\\.test\\.sh)(?=\\s|$))")}
];

def local_gate: test("^(?:" + ([known_checks[].re] | join("|")) + ")");

def check_names: [known_checks[].name | strings] | join("; ");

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

# One command without its `2>&1`, leading variables, `timeout` and `heavy-run`.
# Null when it is not a string, holds a shell operator, or only lists or helps.
def simple_command:
  if type == "string" then sub("[ \\t]+2>&1[ \\t]*\\z"; "") else . end |
  if type != "string" or test("[;&|\\n\\r]|\\s(?:--help|-h|--version|-V|--dry-run|--list|--list-tests|--list-only|--collect-only|--co|--fixtures|--fixtures-per-test|--setup-plan|--markers|--show-files|--show-settings|--exit-zero)(?:[=\\s]|$)") then null
  else
    sub("^\\s*(?:[A-Za-z_][A-Za-z0-9_]*=\\S+\\s+)*"; "") |
    sub("^(?:timeout\\s+\\S+\\s+|heavy-run\\s+(?:--(?:exclusive|no-pause)\\s+)?)+";
      "")
  end;

# `a && b` passes only when each part passed, so it counts when each part is a
# listed check. Any other operator stays refused.
def chain_gate:
  [split("&&")[] | sub("\\s+\\z"; "") | simple_command] as $parts |
  if all($parts[]; . != null and local_gate) then
    ([$parts[] | uv_folders[]] as $folders | if $folders == [] then {} else {at: $folders} end)
  else null end;

def gate:
  (type == "string" and test(trailing_cut)) as $cut |
  if $cut then sub(trailing_cut; "") else . end |
  if type == "string" and test("&&") then (if $cut then null else chain_gate end)
  else
    simple_command |
    if . == null then null
    elif test("^gh\\s+run\\s+watch\\s+[0-9]+(?:\\s|$)") and
       test("\\s--exit-status(?:=true)?(?:\\s|$)") and
       (test("\\s--exit-status=(?!true(?:\\s|$))") | not) then
      {run: capture("^gh\\s+run\\s+watch\\s+(?<id>[0-9]+)").id}
    elif test("^(?:bash\\s+)?\\S*ci-watch-fail-fast\\.sh\\s") and test("\\s[0-9]{6,}(?:\\s|$)") then
      {run: capture("\\s(?<id>[0-9]{6,})(?:\\s|$)").id}
    elif local_gate then
      uv_folders as $folders | if $folders == [] then {} else {at: $folders} end
    else first({repo: repo_gate}) // null end |
    if $cut and (.run? == null) then null else . end
  end;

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

if ($ARGS.named.mode // "") == "check-names" then check_names
elif ($ARGS.named.mode // "") == "edited-paths" then
  transcript_rows | blocks | code_edit_path
else
# `last` names the latest counted edit: it tells one open point from the next.
# A count cannot: it drops when the folder of an edit is removed.
# `made` holds each edit call of the turn. A failed, rejected or refused edit
# changed no file, so it counts for nothing.
reduce transcript_rows as $row
  ({made: [], checks: {}};
    if $row | starts_turn then {made: [], checks: {}}
    else
      reduce ($row | completed_check) as $done (.;
        if .checks[$done.call].task == $done.task then .checks[$done.call].passed = true
        else . end) |
      reduce ($row | blocks) as $entry (.;
      ($entry | code_edit_path // null) as $path |
      # The hook excludes scratch paths outside any Git working tree.
      if $path != null and (($ARGS.named.outside // []) | index($path) == null) then
        .made += [{id: ($entry.id // "\(.made | length + 1)"), path: $path}]
      elif $entry.type == "tool_use" and $entry.name == "Bash" and
           ($entry.id | type) == "string" and $entry.id != "" then
        ($entry.input.command | without_leading_cd) as $command |
        ($entry.input.run_in_background == true) as $background |
        ($command | gate) as $gate |
        .checks[$entry.id] as $attempt |
        if $attempt == null then
          .checks[$entry.id] = {command: (if $gate == null then null else $command end), gate: $gate,
            background: $background, after_edit: (.made | length), cwd: ($row.cwd // ""), cd: ($entry.input.command | cd_folder)}
        elif $gate == null or $attempt.gate != $gate or $attempt.command != $command or
             $attempt.background != $background or $attempt.after_edit != (.made | length) then
          .checks[$entry.id] = {duplicate: true}
        else .checks[$entry.id].cd |= (if . == "" then $entry.input.command | cd_folder else . end)
        end
      elif $entry.type == "tool_result" and $entry.is_error == true and
           any(.made[]; .id == $entry.tool_use_id) then
        .made |= map(if .id == $entry.tool_use_id then .failed = true else . end)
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
| .made as $made
| [$made[] | select(.failed | not)] as $alive
# A check passes for the turn when no edit that changed a file came after it.
| [.checks[] | select(.passed and (.after_edit as $after | all($made[$after:][]; .failed)))] as $passed
# One line for each passed check that needs facts: the hook reads them.
| if ($ARGS.named.mode // "") == "folder-checks" then
    $passed[] | select(.gate.repo or .gate.at) |
    [.cwd, .cd] + (if .gate.at then ["uv", (.gate.at | join(" "))] else [.gate.repo.kind, .gate.repo.name] end) |
    join("\u001f")
  else
    # Keep the current turn's paths for the pending watch check.
    ([($alive | length), ([$passed[] | select((.gate.repo or .gate.at) | not)] | length), $alive[-1].id] | @tsv),
    ($alive | map(.path) | unique[])
  end
end
