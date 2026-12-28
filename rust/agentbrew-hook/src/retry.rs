//! `lib/retry-failed-before-stop.jq` without `jq`: the failed calls of the
//! newest turn that no later call resolved and that were not reported yet.
//!
//! Each function follows the definition of the same name in the `jq` program.
//! Text or a shape that this reader and `jq` could see in different ways is
//! `Stop::Fallback`, and the script decides.

use crate::json::{self, Value};
use crate::native::{Step, Stop};
use crate::scan::{blocks, breaks_turn_reader, holds, kind, lines, starts_turn, text, truthy};

/// What one block says: the call IDs to remember and the reason text.
#[derive(Debug, PartialEq)]
pub struct Report {
    pub ids: Vec<String>,
    pub reason: String,
}

/// One call of the turn with its one result.
struct Done<'a> {
    id: &'a str,
    name: Option<&'a Value>,
    input: Option<&'a Value>,
    failed: bool,
    denied: bool,
    refused: bool,
}

/// `None` when the hook has nothing to report. `reported` is the state file.
pub fn check(transcript: &[u8], reported: &str) -> Step<Option<Report>> {
    let turn = newest_turn(transcript)?;
    let done = done_calls(&turn)?;
    let mut selected = Vec::new();
    for (at, call) in done.iter().enumerate() {
        if !call.failed || call.denied || call.refused || read_only_call(call)? {
            continue;
        }
        if reported.split('\n').any(|id| id == call.id) {
            continue;
        }
        let mut resolved = false;
        for later in &done[at + 1..] {
            resolved = resolved || (same_action(later, call)? && (later.denied || !later.failed));
        }
        if !resolved {
            selected.push((at, call));
        }
    }
    if selected.is_empty() {
        return Ok(None);
    }
    // A retry gets a fresh ID. Use earlier failures for advice only.
    let mut names = Vec::new();
    let mut repeated = Vec::new();
    for &(at, call) in &selected {
        names.push(safe_name(call.name));
        for earlier in &done[..at] {
            if earlier.failed && !earlier.denied && !earlier.refused && same_action(earlier, call)? {
                repeated.push(safe_name(call.name));
                break;
            }
        }
    }
    for list in [&mut names, &mut repeated] {
        list.sort_unstable();
        list.dedup();
    }
    let again = if repeated.is_empty() {
        String::new()
    } else {
        format!("Same input failed again for {}. Do not repeat the unchanged call. ", repeated.join(", "))
    };
    Ok(Some(Report {
        ids: selected.iter().map(|(_, call)| call.id.to_string()).collect(),
        reason: format!(
            "Unresolved tool failures this turn: {}. Verify any uncertain outcome first. If the result was \
             expected, report it without retrying. {again}Retry only after fixing the cause and only if the action \
             is authorized and safe to repeat. Otherwise report the blocker.",
            names.join(", ")
        ),
    }))
}

/// The `tool_use` and `tool_result` blocks after the last message from the
/// person, first to last. Empty when the transcript holds no such message.
fn newest_turn(transcript: &[u8]) -> Step<Vec<Value>> {
    // The script reads only the rows that hold these bytes, newest first.
    let mut turn: Vec<Vec<Value>> = Vec::new();
    for line in lines(transcript).rev().filter(|line| holds(line, "\"message\"")) {
        let row = json::parse(line).ok_or(Stop::Fallback)?;
        if !matches!(row, Value::Object(_)) {
            continue;
        }
        if breaks_turn_reader(&row) {
            return Err(Stop::Fallback);
        }
        if starts_turn(&row) {
            return Ok(turn.into_iter().rev().flatten().collect());
        }
        turn.push(blocks(&row).filter(|block| matches!(kind(block), "tool_use" | "tool_result")).cloned().collect());
    }
    Ok(Vec::new())
}

/// The non-empty string at `key`.
fn id_of<'a>(block: &'a Value, key: &str) -> Option<&'a str> {
    text(block.get(key)).filter(|id| !id.is_empty())
}

/// `unique_by_id`: the one block of `id`, when exactly one has it.
fn only<'a>(all: &[(&str, &'a Value)], id: &str) -> Option<&'a Value> {
    let mut with_id = all.iter().filter(|(other, _)| *other == id);
    let first = with_id.next()?;
    with_id.next().is_none().then_some(first.1)
}

fn done_calls(turn: &[Value]) -> Step<Vec<Done<'_>>> {
    let pick = |wanted: &str, key: &str| -> Vec<(&str, &Value)> {
        turn.iter()
            .filter(|block| kind(block) == wanted)
            .filter_map(|block| Some((id_of(block, key)?, block)))
            .collect()
    };
    let calls = pick("tool_use", "id");
    let results = pick("tool_result", "tool_use_id");
    let mut judged = Vec::new();
    for &(id, result) in &results {
        let said = result_text(result.get("content"))?;
        let flagged = truthy(result.get("is_error"));
        let name = only(&calls, id).and_then(|call| text(call.get("name")));
        let unreachable = name.is_some_and(|name| name.starts_with("mcp__")) && unreachable(&said);
        judged.push((id, (flagged || unreachable, denied(&said)?, flagged && refusal(&said))));
    }
    let mut done = Vec::new();
    for &(id, call) in &calls {
        let mut own = judged.iter().filter(|(other, _)| *other == id);
        let (Some(&(_, (failed, denied, refused))), None) = (own.next(), own.next()) else { continue };
        if only(&calls, id).is_some() {
            done.push(Done { id, name: call.get("name"), input: call.get("input"), failed, denied, refused });
        }
    }
    Ok(done)
}

/// `def text`: the content of a result as one string.
fn result_text(content: Option<&Value>) -> Step<String> {
    match content {
        Some(Value::Str(said)) => Ok(said.clone()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item.get("text") {
                None | Some(Value::Null | Value::Bool(false)) => Ok(""),
                Some(Value::Str(said)) => Ok(said.as_str()),
                Some(_) => Err(Stop::Fallback),
            })
            .collect::<Step<Vec<_>>>()
            .map(|parts| parts.join(" ")),
        _ => Ok(String::new()),
    }
}

/// Lower case as the `i` flag of `jq` reads it for these patterns: U+017F is `s`.
fn folded(said: &str) -> String {
    said.replace('\u{17f}', "s").to_ascii_lowercase()
}

fn unreachable(said: &str) -> bool {
    let said = folded(said);
    ["not connected", "timed out", "econnrefused", "connection refused"].iter().any(|mark| said.contains(mark))
}

/// The person refused the call.
fn denied(said: &str) -> Step<bool> {
    let said = folded(said);
    // (the words before the `.`, the words after it)
    let marks =
        [("user doesn", Some("t want to proceed")), ("user denied", None), ("tool use was rejected by the user", None)];
    for (head, tail) in marks {
        for (at, _) in said.match_indices(head) {
            let mut end = at + head.len();
            if let Some(tail) = tail {
                let mut rest = said[end..].chars();
                let Some(any) = rest.next().filter(|&c| c != '\n') else { continue };
                if !rest.as_str().starts_with(tail) {
                    continue;
                }
                end += any.len_utf8() + tail.len();
            }
            let sides = [said[..at].chars().next_back(), said[end..].chars().next()];
            // Whether a letter outside ASCII ends a word is left to `jq`.
            if sides.iter().flatten().any(|c| !c.is_ascii()) {
                return Err(Stop::Fallback);
            }
            if !sides.iter().flatten().any(|&c| is_word(c)) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// The characters after `prefix` that `[A-Za-z0-9_...]+` takes.
fn after_name<'a>(said: &'a str, extra: &str) -> Option<&'a str> {
    let rest = said.trim_start_matches(|c| is_word(c) || extra.contains(c));
    (rest.len() < said.len()).then_some(rest)
}

/// `def refusal`: a guard or a permission rule stopped the call before it ran.
fn refusal(said: &str) -> bool {
    let guard = said
        .strip_prefix("PreToolUse:")
        .and_then(|rest| after_name(rest, ".-"))
        .is_some_and(|rest| rest.starts_with(" hook error:"));
    let rule = ["command", "action", "tool use"].iter().any(|what| {
        said.strip_prefix("Permission for this ")
            .and_then(|rest| rest.strip_prefix(what))
            .is_some_and(|rest| rest.starts_with(" was denied") || rest.starts_with(" has been denied"))
    });
    let named = said
        .strip_prefix("Permission to use ")
        .filter(|rest| rest.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_'))
        .and_then(|rest| after_name(rest, ".:-"))
        .is_some_and(|rest| {
            rest.starts_with(" has been denied")
                || rest.strip_prefix(" with command ").is_some_and(|rest| rest.contains(" has been denied"))
        });
    let bare = said.strip_prefix("<tool_use_error>");
    let unrun = bare.unwrap_or(said);
    guard
        || rule
        || named
        || said.starts_with("Subagent spawn denied by a plugin:")
        || unrun.strip_prefix("Error: ").unwrap_or(unrun).starts_with("No such tool available")
        || unrun.starts_with("Tool call skipped:")
        || unrun.starts_with("File is in a directory that is denied by your permission settings.")
}

fn valid_tool_name(name: Option<&Value>) -> Option<&str> {
    text(name).filter(|name| {
        name.len() <= 128
            && name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
            && name.chars().all(|c| is_word(c) || ".:-".contains(c))
    })
}

fn safe_name(name: Option<&Value>) -> &str {
    valid_tool_name(name).unwrap_or("unnamed tool")
}

fn same_action(call: &Done, other: &Done) -> Step<bool> {
    let name = valid_tool_name(call.name);
    if name.is_none() || call.name != other.name {
        return Ok(false);
    }
    match (call.input, other.input) {
        (Some(a @ Value::Object(_)), Some(b @ Value::Object(_))) => equal(a, b),
        _ => Ok(false),
    }
}

/// `==` of two `jq` values. A number that a `f64` may not hold as written
/// goes to the script.
fn equal(a: &Value, b: &Value) -> Step<bool> {
    let exact = |n: &f64| n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0;
    Ok(match (a, b) {
        (Value::Number(a), Value::Number(b)) => {
            if !exact(a) || !exact(b) {
                return Err(Stop::Fallback);
            }
            a == b
        }
        (Value::Array(a), Value::Array(b)) => {
            let mut same = a.len() == b.len();
            for (a, b) in a.iter().zip(b) {
                same = same && equal(a, b)?;
            }
            same
        }
        (Value::Object(left), Value::Object(right)) => {
            // Key order does not count, and the last duplicate wins.
            let mut same = right.iter().all(|(key, _)| a.get(key).is_some());
            for (key, _) in left {
                same = same
                    && match (a.get(key), b.get(key)) {
                        (Some(a), Some(b)) => equal(a, b)?,
                        _ => false,
                    };
            }
            same
        }
        _ => a == b,
    })
}

/// `def read_only_call`: a failed read leaves nothing to retry.
fn read_only_call(call: &Done) -> Step<bool> {
    Ok(match text(call.name) {
        Some("Read" | "Grep" | "Glob") => true,
        Some("Bash") => match call.input {
            Some(input @ Value::Object(_)) => match text(input.get("command")) {
                Some(command) => read_only_command(command)?,
                None => false,
            },
            None | Some(Value::Null) => false,
            // The `jq` program drops such a call without a verdict on it.
            Some(_) => return Err(Stop::Fallback),
        },
        _ => false,
    })
}

/// True when a Bash command is made only of checks that change nothing.
fn read_only_command(command: &str) -> Step<bool> {
    // `\s` of `jq` takes more blanks than the three read here.
    if command.chars().any(|c| !matches!(c, ' ' | '\t' | '\n') && (c.is_whitespace() || c.is_control())) {
        return Err(Stop::Fallback);
    }
    // A substitution, process substitution or heredoc can run anything.
    if ["$(", "`", "<(", ">(", "<<"].iter().any(|mark| command.contains(mark)) {
        return Ok(false);
    }
    let joined = command.replace("\\\n", " ");
    let plain = unquote(&sed_ranges(&joined)?);
    if plain.contains(['\'', '"']) {
        return Ok(false);
    }
    let plain = drop_comments(&plain);
    if !crate::native::plain(&plain) {
        return Err(Stop::Fallback);
    }
    let plain = drop_redirects(&plain);
    if plain.contains('>') {
        return Ok(false);
    }
    Ok(plain.replace("&&", "\n").split([';', '|', '\n']).all(probe_segment))
}

const fn blank(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n')
}

/// The end of `sed -n <line range>p` that starts at `at`.
fn sed_range(command: &[u8], at: usize) -> Option<usize> {
    let skip_blanks = |mut i: usize| {
        let from = i;
        while command.get(i).copied().is_some_and(blank) {
            i += 1;
        }
        (i > from).then_some(i)
    };
    let i = skip_blanks(at + command[at..].strip_prefix(b"sed").map(|_| 3)?)?;
    let mut i = skip_blanks(i + command[i..].strip_prefix(b"-n").map(|_| 2)?)?;
    let quote = command.get(i).copied().filter(|b| matches!(b, b'\'' | b'"'));
    i += usize::from(quote.is_some());
    let digits = |b: &u8| b.is_ascii_digit() || *b == b',' || (quote.is_some() && *b == b'$');
    let from = i;
    // The last `p` of an unquoted range is not one of the range characters.
    while command.get(i).is_some_and(digits) {
        i += 1;
    }
    if i == from || command.get(i) != Some(&b'p') {
        return None;
    }
    i += 1;
    if let Some(quote) = quote {
        if command.get(i) != Some(&quote) {
            return None;
        }
        i += 1;
    }
    command.get(i).copied().is_none_or(blank).then_some(i)
}

fn sed_ranges(command: &str) -> Step<String> {
    let bytes = command.as_bytes();
    let mut out = String::new();
    let (mut from, mut at) = (0, 0);
    while at < bytes.len() {
        let before = at.checked_sub(1).map(|i| bytes[i]);
        match sed_range(bytes, at) {
            // Whether a letter outside ASCII ends a word is left to `jq`.
            Some(_) if before.is_some_and(|b| !b.is_ascii()) => return Err(Stop::Fallback),
            Some(end) if !before.is_some_and(|b| is_word(char::from(b))) => {
                out.push_str(&command[from..at]);
                out.push_str("sedrange");
                (from, at) = (end, end);
            }
            _ => at += 1,
        }
    }
    out.push_str(&command[from..]);
    Ok(out)
}

/// Quoted and escaped text is data: each such part becomes `Q`.
fn unquote(command: &str) -> String {
    let mut out = String::with_capacity(command.len());
    let mut rest = command;
    while let Some(c) = rest.chars().next() {
        let after = &rest[c.len_utf8()..];
        let quoted = match c {
            '\'' => after.find('\'').map(|end| &after[end + 1..]),
            '"' => after_double_quote(after),
            '\\' => after.chars().next().filter(|&c| c != '\n').map(|c| &after[c.len_utf8()..]),
            _ => None,
        };
        match quoted {
            Some(next) => {
                out.push('Q');
                rest = next;
            }
            None => {
                out.push(c);
                rest = after;
            }
        }
    }
    out
}

pub(crate) fn after_double_quote(said: &str) -> Option<&str> {
    let mut chars = said.char_indices();
    while let Some((at, c)) = chars.next() {
        match c {
            '"' => return Some(&said[at + 1..]),
            '\\' => {
                chars.next().filter(|&(_, c)| c != '\n')?;
            }
            _ => {}
        }
    }
    None
}

/// A `#` that starts a word, and the rest of its line.
fn drop_comments(command: &str) -> String {
    let mut out = String::with_capacity(command.len());
    let mut before = None;
    let mut comment = false;
    for c in command.chars() {
        comment = c != '\n' && (comment || (c == '#' && matches!(before, None | Some(' ' | '\t' | '\n' | ';'))));
        if !comment {
            out.push(c);
        }
        before = Some(c);
    }
    out
}

/// The end of `2>&1` or `>/dev/null` that starts at `at`.
fn redirect(command: &[u8], at: usize) -> Option<usize> {
    let ends = |end: usize| command.get(end).is_none_or(|&b| blank(b) || matches!(b, b';' | b'|' | b'&'));
    let digit = |i: usize| command.get(i).is_some_and(u8::is_ascii_digit);
    let copy = |i: usize| (command[i..].starts_with(b">&") && digit(i + 2) && ends(i + 3)).then_some(i + 3);
    let null = |i: usize| {
        let mut i = i + command[i..].strip_prefix(b">").map(|_| 1)?;
        while command.get(i).copied().is_some_and(blank) {
            i += 1;
        }
        let end = i + command[i..].strip_prefix(b"/dev/null").map(|_| 9)?;
        ends(end).then_some(end)
    };
    let first = digit(at);
    let with_first = first || command[at] == b'&';
    (first.then(|| copy(at + 1)).flatten())
        .or_else(|| copy(at))
        .or_else(|| with_first.then(|| null(at + 1)).flatten())
        .or_else(|| null(at))
}

/// `command` is plain ASCII here.
fn drop_redirects(command: &str) -> String {
    let bytes = command.as_bytes();
    let mut out = String::new();
    let (mut from, mut at) = (0, 0);
    while at < bytes.len() {
        match redirect(bytes, at) {
            Some(end) => {
                out.push_str(&command[from..at]);
                out.push(' ');
                (from, at) = (end, end);
            }
            None => at += 1,
        }
    }
    out.push_str(&command[from..]);
    out
}

fn ident(word: &str) -> bool {
    word.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && word.chars().all(is_word)
}

/// `def probe_segment`, on the words of one command.
fn probe_segment(segment: &str) -> bool {
    let mut words: Vec<&str> = segment.split([' ', '\t']).filter(|word| !word.is_empty()).collect();
    let keywords = ["if", "then", "elif", "else", "while", "until", "do", "!"];
    let opening = words.iter().take_while(|word| keywords.contains(word)).count();
    words.drain(..opening);
    if words.iter().any(|word| word.contains('&')) {
        return false;
    }
    let Some((&first, rest)) = words.split_first() else { return true };
    let none_starts = |marks: &[&str]| !rest.iter().any(|word| marks.iter().any(|mark| word.starts_with(mark)));
    match first {
        "done" | "fi" => match rest {
            [] => true,
            [file] => file.len() > 1 && file.starts_with('<'),
            ["<", _] => true,
            _ => false,
        },
        "for" => match rest {
            [name] => ident(name),
            [name, "in", ..] => ident(name),
            _ => false,
        },
        "cd" | "ls" | "cat" | "head" | "tail" | "grep" | "wc" | "cut" | "tr" | "jq" | "echo" | "printf" | "stat"
        | "diff" | "cmp" | "test" | "[" | "[[" | "pwd" | "which" | "date" | "true" => true,
        "rg" => !rest.iter().any(|&word| word == "--pre" || word.starts_with("--pre=")),
        "sort" => {
            none_starts(&["--output", "--compress-program"])
                && !rest.iter().any(|word| {
                    word.strip_prefix('-')
                        .is_some_and(|flags| flags.chars().take_while(char::is_ascii_alphabetic).any(|c| c == 'o'))
                })
        }
        "uniq" => rest.iter().all(|word| word.starts_with('-')),
        "sedrange" => none_starts(&["-"]),
        "command" if matches!(rest, ["-v" | "-V", _, ..]) => true,
        "git" => git_reads(rest) && none_starts(&["-O", "--open-files-in-pager", "--ext-diff", "--output"]),
        "gh" => gh_reads(rest) && !rest.iter().any(|&word| word == "--web" || word == "-w"),
        word => rest.is_empty() && word.split_once('=').is_some_and(|(name, _)| ident(name)),
    }
}

fn git_reads(mut words: &[&str]) -> bool {
    loop {
        words = match words {
            ["-C", _, rest @ ..] | ["--no-pager", rest @ ..] => rest,
            _ => break,
        };
    }
    const READS: [&str; 12] = [
        "grep",
        "show",
        "log",
        "diff",
        "status",
        "rev-parse",
        "ls-tree",
        "ls-files",
        "ls-remote",
        "merge-base",
        "merge-tree",
        "blame",
    ];
    words.first().is_some_and(|&word| READS.contains(&word) || word == "cat-file")
}

fn gh_reads(words: &[&str]) -> bool {
    let words = match words {
        ["-R" | "--repo", _, rest @ ..] => rest,
        [flag, rest @ ..]
            if ["-R=", "--repo="].iter().any(|mark| flag.strip_prefix(mark).is_some_and(|x| !x.is_empty())) =>
        {
            rest
        }
        _ => words,
    };
    matches!(
        words,
        ["pr", "view" | "checks" | "diff" | "list", ..] | ["issue", "view" | "list", ..] | ["run", "view" | "list", ..]
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_read_only_command_is_told_from_a_change() {
        for command in [
            "grep -rn \"a > b\" src",
            "cd /x && rg -n 'foo|bar' src 2>/dev/null | head -20",
            "ls missing 2>&1",
            "for f in a b; do\n  grep -c needle \"$f\"\ndone",
            "sed -n '1,40p' missing.txt",
            "sed -n 40p missing.txt",
            "F=a.txt; if grep -q x \"$F\"; then echo yes; else cat \"$F\"; fi",
            "git -C /x --no-pager log origin/main",
            "gh --repo=o/r pr checks 12",
            "command -v jq # a note > here",
            "echo \"\u{2713}\"",
        ] {
            assert_eq!(read_only_command(command), Ok(true), "{command}");
        }
        for command in [
            "make check",
            "grep x a > out",
            "grep x a & ./b",
            "rg --pre ./run x",
            "sort -no out a",
            "uniq a out",
            "sed -i s/a/b/ a",
            "sed -n 'w out' a",
            "git -c core.pager=./run log",
            "git diff --output=out",
            "gh pr view 1 -w",
            "cat <<EOF",
            "echo \"open",
        ] {
            assert_eq!(read_only_command(command), Ok(false), "{command}");
        }
        for command in ["ls\r", "ls \u{a0}", "l\u{e9} -a"] {
            assert_eq!(read_only_command(command), Err(Stop::Fallback), "{command:?}");
        }
    }

    #[test]
    fn a_denial_needs_whole_words() {
        for said in
            ["The user doesn't want to proceed with this", "User denied it", "the tool use was rejected by the user."]
        {
            assert_eq!(denied(said), Ok(true), "{said}");
        }
        for said in ["superuser denied", "user denieds", "boom"] {
            assert_eq!(denied(said), Ok(false), "{said}");
        }
        assert_eq!(denied("\u{e9}user denied"), Err(Stop::Fallback));
    }

    #[test]
    fn a_row_without_the_message_key_starts_no_turn() {
        let go = r#"{"type":"user","message":{"content":"go"}}"#;
        let call =
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Edit","input":{}}]}}"#;
        let failed =
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":true}]}}"#;
        let escaped = go.replace("\"message\"", "\"mess\\u0061ge\"");
        let rows = [go, call, failed, &escaped].join("\n");
        assert!(check(rows.as_bytes(), "").unwrap().is_some());
        assert_eq!(check(rows.as_bytes(), "t1\n"), Ok(None), "already reported");
        assert_eq!(check([call, failed].join("\n").as_bytes(), ""), Ok(None), "no message from the person");
    }
}
