//! The dispatcher groups that `agentbrew sync` wrote into Claude Code's
//! settings, for the bench to time as they are.
//!
//! Only the two forms sync writes count, and only with words that need no
//! shell quoting, so the bench never runs another command from that file:
//! `<agentbrew-hook> run-group <id>...` and
//! `bash <scripts folder>/dispatch.sh [--front <binary>] <id>...`. A person's
//! own `dispatch.sh` in another folder is never run.

use crate::json::{self, Value};
use std::path::Path;

#[derive(Debug, Clone, PartialEq)]
pub struct Group {
    pub event: String,
    pub matcher: Option<String>,
    /// The command as sync wrote it.
    pub command: String,
    pub checks: Vec<String>,
}

fn shell_safe(word: &str) -> bool {
    !word.is_empty() && word.bytes().all(|b| b.is_ascii_alphanumeric() || b"_/.+@:-".contains(&b))
}

/// The check ids of a group command, or None for every other command.
pub fn group_checks(command: &str, scripts_dir: &Path) -> Option<Vec<String>> {
    let dispatcher = scripts_dir.join("dispatch.sh");
    let words: Vec<&str> = command.split(' ').collect();
    if !words.iter().all(|word| shell_safe(word)) {
        return None;
    }
    let ids = match words.as_slice() {
        [binary, "run-group", ids @ ..] if binary.rsplit('/').next() == Some("agentbrew-hook") => ids,
        ["bash", script, rest @ ..] if Path::new(script) == dispatcher => match rest {
            ["--front", _, ids @ ..] => ids,
            ids => ids,
        },
        _ => return None,
    };
    (!ids.is_empty() && ids.iter().all(|id| crate::is_hook_id(id)))
        .then(|| ids.iter().map(ToString::to_string).collect())
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    match value.get(key) {
        Some(Value::Str(text)) => Some(text),
        _ => None,
    }
}

fn items(value: Option<&Value>) -> &[Value] {
    match value {
        Some(Value::Array(items)) => items,
        _ => &[],
    }
}

/// Every group command in the text of a Claude Code settings file.
pub fn groups(settings: &str, scripts_dir: &Path) -> Vec<Group> {
    let Some(root) = json::parse(settings.as_bytes()) else { return Vec::new() };
    let Some(Value::Object(events)) = root.get("hooks") else { return Vec::new() };
    let mut found = Vec::new();
    for (event, entries) in events {
        for entry in items(Some(entries)) {
            for hook in items(entry.get("hooks")) {
                let Some(command) = text(hook, "command") else { continue };
                let Some(checks) = group_checks(command, scripts_dir) else { continue };
                found.push(Group {
                    event: event.clone(),
                    matcher: text(entry, "matcher").map(ToString::to_string),
                    command: command.to_string(),
                    checks,
                });
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_both_group_forms_and_nothing_else() {
        let settings = r#"{"hooks":{
          "PreToolUse":[{"matcher":"Bash","hooks":[
            {"type":"command","command":"/opt/bin/agentbrew-hook run-group a b"},
            {"type":"command","command":"/opt/bin/agentbrew-hook run a"},
            {"type":"command","command":"my-own.sh"}]}],
          "Stop":[{"hooks":[
            {"command":"bash /h/s/dispatch.sh --front /opt/bin/agentbrew-hook c d"},
            {"command":"bash /h/s/dispatch.sh e f"}]}]}}"#;
        let found: Vec<_> =
            groups(settings, Path::new("/h/s")).into_iter().map(|g| (g.event, g.matcher, g.checks.join(" "))).collect();
        assert_eq!(
            found,
            [
                ("PreToolUse".to_string(), Some("Bash".to_string()), "a b".to_string()),
                ("Stop".to_string(), None, "c d".to_string()),
                ("Stop".to_string(), None, "e f".to_string()),
            ]
        );
    }

    #[test]
    fn a_command_with_shell_syntax_is_never_a_group() {
        for command in [
            "/opt/bin/agentbrew-hook run-group a; rm -rf x",
            "/opt/bin/agentbrew-hook run-group $(id)",
            "bash /h/dispatch.sh a && true",
            "bash '/h x/dispatch.sh' a",
            "/opt/bin/other run-group a",
            "/opt/bin/agentbrew-hook run-group",
            // A person's own script that has the dispatcher's name.
            "bash /h/proj/dispatch.sh deploy",
        ] {
            assert_eq!(group_checks(command, Path::new("/h")), None, "{command}");
        }
    }

    #[test]
    fn unreadable_settings_give_no_group() {
        for settings in ["", "[]", "{", r#"{"hooks":[]}"#] {
            assert!(groups(settings, Path::new("/h")).is_empty(), "{settings}");
        }
    }
}
