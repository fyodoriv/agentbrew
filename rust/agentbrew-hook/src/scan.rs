//! Transcript scans for the four Stop hooks that read one.
//!
//! Each scan answers one question: can the hook script find anything in this
//! session transcript? `true` means "it cannot", and the front may then give
//! the script's allow or bypass verdict. Every doubt is `false`, and the script
//! runs: a line that this strict reader cannot parse, a shape that would make
//! the script's `jq` or Python fail, or a match on a condition that is wider
//! than the script's own.

use crate::json::{self, Value};

/// Rows of a session file that are not blank, first to last.
fn lines(text: &[u8]) -> impl DoubleEndedIterator<Item = &[u8]> {
    // Only the blanks that `jq` skips: a form feed is not one of them.
    text.split(|&b| b == b'\n').filter(|line| !line.iter().all(|b| matches!(b, b' ' | b'\t' | b'\r')))
}

fn holds(line: &[u8], word: &str) -> bool {
    line.windows(word.len()).any(|window| window == word.as_bytes())
}

/// True when the line may hold the JSON string `"word"`: as typed, or with
/// ASCII written as `\u00XX`.
fn may_name(line: &[u8], words: &[&str]) -> bool {
    holds(line, "\\u00") || words.iter().any(|word| holds(line, word))
}

fn text(value: Option<&Value>) -> Option<&str> {
    match value {
        Some(Value::Str(text)) => Some(text),
        _ => None,
    }
}

/// `jq`'s `x // false`: anything but a missing value, `null` and `false`.
fn truthy(value: Option<&Value>) -> bool {
    !matches!(value, None | Some(Value::Null | Value::Bool(false)))
}

/// `turn_row` of `lib/transcript-rows.jq`.
fn is_turn_row(row: &Value) -> bool {
    matches!(row.get("type"), None | Some(Value::Null)) || matches!(text(row.get("type")), Some("user" | "assistant"))
}

fn content(row: &Value) -> Option<&Value> {
    row.get("message")?.get("content")
}

/// The object items of `.message.content`, for any row.
fn any_blocks(row: &Value) -> impl Iterator<Item = &Value> {
    let items: &[Value] = match content(row) {
        Some(Value::Array(items)) => items,
        _ => &[],
    };
    items.iter().filter(|item| matches!(item, Value::Object(_)))
}

/// `blocks` of `lib/transcript-rows.jq`: the items of a turn row.
fn blocks(row: &Value) -> impl Iterator<Item = &Value> {
    any_blocks(row).filter(|_| is_turn_row(row))
}

fn kind(block: &Value) -> &str {
    text(block.get("type")).unwrap_or("")
}

/// `.text | strings` of one `text` block.
fn block_text(block: &Value) -> Option<&str> {
    (kind(block) == "text").then(|| text(block.get("text")))?
}

/// `host_row` of the two turn readers: a task notice or a compaction summary.
fn is_host_row(row: &Value) -> bool {
    if row.get("isCompactSummary") == Some(&Value::Bool(true)) {
        return true;
    }
    if row.get("origin").and_then(|origin| text(origin.get("kind"))) == Some("task-notification") {
        return true;
    }
    let first = match content(row) {
        Some(Value::Str(said)) => Some(said.as_str()),
        _ => any_blocks(row).find_map(block_text),
    };
    first.is_some_and(|said| said.trim_start().starts_with("<task-notification>"))
}

/// `starts_turn`: a message from the person.
fn starts_turn(row: &Value) -> bool {
    if text(row.get("type")) != Some("user") || truthy(row.get("isMeta")) || is_host_row(row) {
        return false;
    }
    matches!(content(row), Some(Value::Str(_)))
        || (blocks(row).any(|block| kind(block) == "text") && !blocks(row).any(|block| kind(block) == "tool_result"))
}

/// True when `clear` holds for each row after the last message from the person.
/// Rows are read newest first, one at a time, so memory holds one parsed row.
/// A row that does not parse is `false`.
fn turn_is<'a>(rows: &mut impl Iterator<Item = &'a [u8]>, clear: impl Fn(&Value) -> bool) -> bool {
    for line in rows {
        let Some(row) = json::parse(line) else { return false };
        if starts_turn(&row) {
            return true;
        }
        if !clear(&row) {
            return false;
        }
    }
    true
}

/// The file endings that `verification-results.jq` counts as code.
const CODE_ENDS: [&str; 26] = [
    "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "py", "sh", "go", "rs", "java", "rb", "cpp", "c", "h",
    "swift", "kt", "kts", "scala", "php", "cs", "m", "mm", "ipynb",
];

fn is_code_path(path: &str) -> bool {
    // `$` in the script's pattern also matches before a final newline.
    path.trim_end_matches('\n').rsplit_once('.').is_some_and(|(_, end)| CODE_ENDS.contains(&end))
}

/// A user row whose `message` is not an object. The script's `jq` fails on it.
fn breaks_turn_reader(row: &Value) -> bool {
    text(row.get("type")) == Some("user") && !matches!(row.get("message"), None | Some(Value::Null | Value::Object(_)))
}

fn edits_no_code(row: &Value) -> bool {
    blocks(row).filter(|block| kind(block) == "tool_use").all(|block| {
        let key = match text(block.get("name")) {
            Some("Bash") => {
                let command = block.get("input").and_then(|input| text(input.get("command")));
                return command.is_some_and(|s| !s.contains('>') && !s.contains("tee"));
            }
            Some("NotebookEdit") => "notebook_path",
            Some("Write" | "Edit" | "MultiEdit") => "file_path",
            _ => return true,
        };
        match block.get("input") {
            None | Some(Value::Null) => true,
            Some(input @ Value::Object(_)) => !text(input.get(key)).is_some_and(is_code_path),
            Some(_) => false,
        }
    })
}

/// verify-before-completion: no code file was edited in this turn.
pub fn no_code_edit_this_turn(transcript: &[u8]) -> bool {
    let mut rows = lines(transcript).rev();
    if !turn_is(&mut rows, |row| !breaks_turn_reader(row) && edits_no_code(row)) {
        return false;
    }
    // The script reads the earlier turns too. Of those, parse only the rows
    // that can hold a text `message`.
    rows.filter(|line| holds(line, "\"message\":\"") || holds(line, "\"message\": \""))
        .all(|line| json::parse(line).is_some_and(|row| !breaks_turn_reader(&row)))
}

/// The texts that mark a failed MCP call in `retry-failed-before-stop.jq`.
const UNREACHABLE: [&str; 4] = ["not connected", "timed out", "econnrefused", "connection refused"];

/// The text of a tool result, as the script's `text` function joins it.
fn result_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::Str(said)) => said.clone(),
        Some(Value::Array(items)) => {
            items.iter().map(|item| text(item.get("text")).unwrap_or("")).collect::<Vec<_>>().join(" ")
        }
        _ => String::new(),
    }
}

/// retry-failed-before-stop: no tool result of this turn can count as failed.
pub fn no_failed_call_this_turn(transcript: &[u8]) -> bool {
    // The script reads only the rows that hold these bytes.
    let mut rows = lines(transcript).rev().filter(|line| holds(line, "\"message\""));
    turn_is(&mut rows, |row| {
        blocks(row).filter(|block| kind(block) == "tool_result").all(|block| {
            // The `i` flag of the script's pattern also reads U+017F as `s`.
            let said = result_text(block.get("content")).replace('\u{17f}', "s").to_ascii_lowercase();
            !truthy(block.get("is_error")) && !UNREACHABLE.iter().any(|mark| said.contains(mark))
        })
    })
}

/// The Bash commands of one row. `None` when one is not a string.
fn commands(row: &Value) -> Option<Vec<&str>> {
    any_blocks(row)
        .filter(|block| kind(block) == "tool_use" && text(block.get("name")) == Some("Bash"))
        .filter_map(|block| block.get("input")?.get("command"))
        .map(|command| text(Some(command)))
        .collect()
}

/// `word` with no ASCII letter, digit or `_` directly before or after it.
fn has_word(said: &str, word: &str) -> bool {
    let bytes = said.as_bytes();
    let part = |b: &u8| b.is_ascii_alphanumeric() || *b == b'_';
    said.match_indices(word).any(|(at, _)| {
        !(at > 0 && part(&bytes[at - 1])) && !bytes.get(at + word.len()).is_some_and(part)
    })
}

fn unquoted(command: &str) -> String {
    command.chars().filter(|c| !matches!(c, '\'' | '"' | '\\')).collect()
}

/// a-pr-is-not-ready: no command of the session names `pr` as a word, so
/// `pr-command-target.py` finds no pull request activity.
pub fn no_pr_command(transcript: &[u8]) -> bool {
    // Python reads the whole file as UTF-8 and reports an error otherwise.
    if std::str::from_utf8(transcript).is_err() {
        return false;
    }
    lines(transcript).filter(|line| may_name(line, &["\"Bash\""])).all(|line| {
        let Some(row) = json::parse(line) else { return false };
        if !is_turn_row(&row) {
            return true;
        }
        commands(&row)
            .is_some_and(|all| all.iter().all(|c| !has_word(c, "pr") && !has_word(&unquoted(c), "pr")))
    })
}

/// The text of an assistant message, as `owner-review-pr-needs-ask.sh` reads
/// it. `None` when its `jq` program could fail on the shape.
fn said(content: Option<&Value>) -> Option<String> {
    match content {
        None => Some(String::new()),
        Some(Value::Str(said)) => Some(said.clone()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item.get("text") {
                None | Some(Value::Null | Value::Bool(false)) => Some(""),
                other => text(other),
            })
            .collect::<Option<Vec<_>>>()
            .map(|parts| parts.join(" ")),
        Some(_) => Some(String::new()),
    }
}

/// The shapes on which the `jq` program of owner-review-pr-needs-ask stops: it
/// looks up a Bash call by its id, and joins the texts of a tool result.
fn breaks_owner_reader(block: &Value) -> bool {
    match kind(block) {
        "tool_use" if text(block.get("name")) == Some("Bash") => {
            !matches!(block.get("id"), None | Some(Value::Null | Value::Bool(false) | Value::Str(_)))
        }
        "tool_result" => said(block.get("content")).is_none(),
        _ => false,
    }
}

/// owner-review-pr-needs-ask: no command can create or edit a PR, and the last
/// assistant message cannot leave work waiting on a review or an approval.
pub fn no_owner_review_open(transcript: &[u8]) -> bool {
    let mut last = String::new();
    // `jq -s` reads every row, so each one must parse.
    for line in lines(transcript) {
        let Some(row) = json::parse(line) else { return false };
        if !matches!(row, Value::Object(_)) {
            continue;
        }
        if !matches!(row.get("message"), None | Some(Value::Null | Value::Object(_))) {
            return false;
        }
        // A string block makes `.type` fail in the script.
        if let Some(Value::Array(items)) = content(&row) {
            if !items.iter().all(|item| matches!(item, Value::Object(_))) {
                return false;
            }
        }
        if any_blocks(&row).any(breaks_owner_reader) {
            return false;
        }
        let Some(all) = commands(&row) else { return false };
        let writes = |c: &&str| c.contains("gh") && c.contains("pr") && (c.contains("create") || c.contains("edit"));
        if all.iter().any(writes) {
            return false;
        }
        if text(row.get("type")) == Some("assistant") {
            let Some(message) = said(content(&row)) else { return false };
            if !message.is_empty() {
                last = message;
            }
        }
    }
    let last = last.to_ascii_lowercase();
    !last.contains("review") && !last.contains("approval")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bench::json_str;

    fn user(said: &str) -> String {
        format!(r#"{{"type":"user","message":{{"content":{}}}}}"#, json_str(said))
    }

    fn call(name: &str, input: &str) -> String {
        format!(r#"{{"type":"assistant","message":{{"content":[{{"type":"tool_use","id":"t1","name":"{name}","input":{input}}}]}}}}"#)
    }

    fn bash(command: &str) -> String {
        call("Bash", &format!(r#"{{"command":{}}}"#, json_str(command)))
    }

    fn result(extra: &str, said: &str) -> String {
        format!(
            r#"{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"t1"{extra},"content":{}}}]}}}}"#,
            json_str(said)
        )
    }

    fn says(said: &str) -> String {
        format!(r#"{{"type":"assistant","message":{{"content":[{{"type":"text","text":{}}}]}}}}"#, json_str(said))
    }

    fn file(rows: &[String]) -> Vec<u8> {
        rows.iter().map(|row| format!("{row}\n")).collect::<String>().into_bytes()
    }

    #[test]
    fn an_empty_transcript_holds_nothing() {
        // A form feed is not a blank for `jq`.
        assert!(!no_owner_review_open(b"\x0c\n"));
        for scan in [no_code_edit_this_turn, no_failed_call_this_turn, no_pr_command, no_owner_review_open] {
            assert!(scan(b""));
            assert!(scan(b"\n \n"));
            assert!(!scan(b"{\"message\":1,\"name\":\"Bash\"\n"), "a half-written row");
        }
    }

    #[test]
    fn only_the_edits_of_this_turn_count() {
        let edit = call("Edit", r#"{"file_path":"/w/a.ts"}"#);
        assert!(!no_code_edit_this_turn(&file(&[user("go"), edit.clone()])));
        assert!(no_code_edit_this_turn(&file(&[user("go"), edit.clone(), user("thanks"), bash("ls")])));
        assert!(no_code_edit_this_turn(&file(&[user("go"), call("Write", r#"{"file_path":"/w/README.md"}"#)])));
        assert!(!no_code_edit_this_turn(&file(&[call("NotebookEdit", r#"{"notebook_path":"/w/a.ipynb"}"#)])));
        assert!(!no_code_edit_this_turn(&file(&[call("Edit", r#""text""#)])), "jq fails on it");
        // A task notice, a compaction summary, a meta row and a result start no turn.
        for host in [
            user(" <task-notification>done"),
            r#"{"type":"user","isCompactSummary":true,"message":{"content":"s"}}"#.to_string(),
            r#"{"type":"user","origin":{"kind":"task-notification"},"message":{"content":"s"}}"#.to_string(),
            r#"{"type":"user","isMeta":true,"message":{"content":"s"}}"#.to_string(),
            result("", "ok"),
        ] {
            assert!(!no_code_edit_this_turn(&file(&[user("go"), edit.clone(), host.clone()])), "{host}");
        }
    }

    #[test]
    fn a_result_that_may_have_failed_is_left_to_the_script() {
        let turn = |row: String| file(&[user("go"), bash("ls"), row]);
        assert!(no_failed_call_this_turn(&turn(result("", "ok"))));
        assert!(no_failed_call_this_turn(&turn(result(r#","is_error":false"#, "ok"))));
        assert!(!no_failed_call_this_turn(&turn(result(r#","is_error":true"#, "boom"))));
        assert!(!no_failed_call_this_turn(&turn(result("", "Connection Refused"))));
        assert!(!no_failed_call_this_turn(&turn(result("", "not connected"))));
        assert!(no_failed_call_this_turn(&file(&[result(r#","is_error":true"#, "old"), user("next")])));
    }

    #[test]
    fn each_mark_of_an_unreachable_server_counts() {
        for said in ["Request Timed Out", "connect ECONNREFUSED", "econnrefu\u{17f}ed", "connection refu\u{17f}ed"] {
            assert!(!no_failed_call_this_turn(&file(&[user("go"), result("", said)])), "{said}");
        }
    }

    #[test]
    fn a_row_without_the_message_key_starts_no_turn_for_retry() {
        let escaped = user("next").replace("\"message\"", "\"mess\\u0061ge\"");
        let failed = result(r#","is_error":true"#, "boom");
        let rows = [user("go"), bash("false"), failed, escaped, says("Done.")];
        assert!(!no_failed_call_this_turn(&file(&rows)));
    }

    #[test]
    fn a_text_block_beside_a_result_starts_no_turn() {
        let mixed = r#"{"type":"user","message":{"content":[{"type":"text","text":"a"},{"type":"tool_result","tool_use_id":"t1","content":"b"}]}}"#;
        let said = r#"{"type":"user","message":{"content":[{"type":"text","text":"a"}]}}"#;
        let edit = call("Edit", r#"{"file_path":"/w/a.ts"}"#);
        assert!(!no_code_edit_this_turn(&file(&[edit.clone(), mixed.to_string()])));
        assert!(no_code_edit_this_turn(&file(&[edit, said.to_string()])));
    }

    #[test]
    fn a_text_message_is_left_to_the_script() {
        let plain = r#"{"type":"user","message":"hi"}"#.to_string();
        assert!(!no_code_edit_this_turn(&file(std::slice::from_ref(&plain))));
        assert!(!no_code_edit_this_turn(&file(&[plain.clone(), user("go"), says("Done.")])), "an earlier turn");
        assert!(!no_owner_review_open(&file(&[plain])), "not an object");
    }

    #[test]
    fn a_shape_the_owner_review_jq_stops_on_is_left_to_the_script() {
        let number = bash("ls").replace(r#""id":"t1""#, r#""id":5"#);
        assert!(!no_owner_review_open(&file(&[number])));
        let result = r#"{"type":"user","message":{"content":[{"type":"tool_result","content":[{"type":"text","text":{}}]}]}}"#;
        assert!(!no_owner_review_open(&file(&[result.to_string()])));
        let said = r#"{"type":"assistant","message":{"content":[{"type":"text","text":{}}]}}"#;
        assert!(!no_owner_review_open(&file(&[said.to_string()])));
    }

    #[test]
    fn the_code_endings_are_those_of_the_script() {
        let program = include_str!("../../../hooks/lib/verification-results.jq");
        let pattern = program.split_once(r#"test("\\.("#).and_then(|(_, rest)| rest.split_once(")$")).unwrap().0;
        assert_eq!(pattern.split('|').collect::<Vec<_>>(), CODE_ENDS);
        for end in CODE_ENDS {
            for path in [format!("/w/a.{end}"), format!("/w/a.{end}\n")] {
                let edit = call("Edit", &format!(r#"{{"file_path":{}}}"#, json_str(&path)));
                assert!(!no_code_edit_this_turn(&file(&[user("go"), edit])), "{path:?}");
            }
        }
    }

    #[test]
    fn a_pr_command_is_left_to_the_script() {
        for command in ["gh pr create", "g\\h p'r' merge 5", "gh -R o/r pr edit 5", "echo pr", "a;pr|b"] {
            assert!(!no_pr_command(&file(&[bash(command)])), "{command}");
        }
        for command in ["git status", "npm prune", "prettier --write x", "print_pr x", "gh issue list"] {
            assert!(no_pr_command(&file(&[bash(command)])), "{command}");
        }
        // An escaped tool name still counts.
        let escaped = bash("gh pr create").replace("Bash", "\\u0042ash");
        assert!(!no_pr_command(&file(&[escaped])));
        assert!(!no_pr_command(b"\xff\n"));
        // A copy of a message is not a turn row (issue 2524).
        let copy = bash("gh pr create").replace(r#""type":"assistant""#, r#""type":"api-request-blob""#);
        assert!(no_pr_command(&file(&[copy])));
    }

    #[test]
    fn a_pr_write_or_a_waiting_report_is_left_to_the_script() {
        assert!(no_owner_review_open(&file(&[user("go"), bash("gh pr view 5"), says("Done.")])));
        assert!(!no_owner_review_open(&file(&[bash("gh pr create --body x")])));
        assert!(!no_owner_review_open(&file(&[bash("gh -R o/r pr edit 5")])));
        assert!(!no_owner_review_open(&file(&[says("Ready for Review.")])));
        assert!(!no_owner_review_open(&file(&[says("Waiting on your approval")])));
        assert!(no_owner_review_open(&file(&[says("Ready for review."), says("Merged.")])), "only the last one");
        assert!(!no_owner_review_open(&file(&[r#"{"message":{"content":["x"]}}"#.to_string()])), "jq fails on it");
    }
}
