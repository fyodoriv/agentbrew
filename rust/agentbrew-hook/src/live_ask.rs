//! Reconstruct pending reviews and current-turn probes from completed tool calls.
//! The transcript is the session ledger. Never execute its contents.
use crate::json::{self, Value};
use crate::scan::{self, text};
use std::collections::{BTreeMap, HashMap};

fn field<'a>(v: &'a Value, key: &str) -> &'a str {
    text(v.get(key)).unwrap_or_default()
}

fn id(v: &Value, key: &str) -> Option<String> {
    match v.get(key)? {
        Value::Number(n) if *n > 0. && n.fract() == 0. => Some(n.to_string()),
        Value::Str(s) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

fn number(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

// Select a command head without interpreting quoted text or heredoc data.
fn command_words(command: &str) -> Vec<&str> {
    let mut start = 0;
    let mut quote = None;
    let mut chars = command.char_indices();
    let mut heredoc = false;
    while let Some((i, c)) = chars.next() {
        match c {
            '\\' if quote != Some('\'') => {
                chars.next();
            }
            _ if quote == Some(c) => quote = None,
            _ if quote.is_some() => {}
            '\'' | '"' => quote = Some(c),
            '<' if command[i..].starts_with("<<") => heredoc = true,
            '|' | ';' | '\n' | '&' if c != '&' || command[i..].starts_with("&&") => {
                let part = &command[start..i];
                let mut words = part.split_whitespace();
                if matches!(
                    (words.next(), words.next()),
                    (Some("gh"), Some("api" | "pr"))
                        | (Some("git"), Some("branch"))
                        | (Some("record" | "scripts/record" | "./scripts/record"), _)
                ) {
                    return part.split_whitespace().collect();
                }
                if c == '\n' && heredoc {
                    return Vec::new();
                }
                if c == '&' {
                    chars.next();
                }
                start = i + if c == '&' { 2 } else { 1 };
            }
            _ => {}
        }
    }
    command[start..].split_whitespace().collect()
}

fn targets(questions: &Value, bare: bool) -> Vec<String> {
    let mut found = Vec::new();
    if let Value::Array(items) = questions {
        for item in items {
            let question = field(item, "question");
            if !bare
                && question
                    .to_ascii_lowercase()
                    .split_whitespace()
                    .any(|w| matches!(w, "create" | "new" | "make" | "recreate"))
            {
                continue;
            }
            let mut prev = String::new();
            let mut pull = false;
            for word in field(item, "question").split_whitespace() {
                let word = word.trim_matches(|c: char| ".,?!:()[]'\"`".contains(c));
                let n = word.strip_prefix('#').unwrap_or(word);
                if number(n) && (prev == "pr" || (pull && prev == "request") || (bare && word.starts_with('#'))) {
                    found.push(format!("pr {n}"));
                } else if let Some((_, n)) = word.rsplit_once("/pull/").filter(|(_, n)| number(n)) {
                    found.push(format!("pr {n}"));
                } else if matches!(prev.as_str(), "branch" | "tab" | "draft")
                    && !word.is_empty()
                    && (number(word)
                        || word.contains('/')
                        || word.contains('-') && word.bytes().any(|b| b.is_ascii_digit())
                        || word.contains('_')
                        || word == "main"
                        || word.len() < 200 && field(item, "question").contains(&format!("`{word}`")))
                {
                    found.push(format!("{prev} {word}"));
                }
                pull = prev == "pull";
                prev = word.to_ascii_lowercase();
            }
        }
    }
    found
}

#[derive(Clone, Copy)]
enum Status {
    Live,
    Gone,
    Unknown,
}

#[derive(Default)]
pub struct Ledger {
    calls: HashMap<String, (String, Value)>,
    pending: BTreeMap<(String, String), String>,
    probes: HashMap<String, Status>,
    turn: String,
}

impl Ledger {
    fn review(&mut self, repo: String, pr: String, review: Option<String>, method: &str, result: &Value) {
        if !number(&pr) || repo.starts_with('/') || repo.ends_with('/') {
            return;
        }
        match method {
            "create" if field(result, "state").eq_ignore_ascii_case("pending") => {
                if let Some(key) = id(result, "id") {
                    self.pending.insert((repo, key), pr);
                }
            }
            "submit" | "delete" => {
                self.pending.retain(|(r, k), p| r != &repo || *p != pr || review.as_ref().is_some_and(|key| key != k));
            }
            _ => {}
        }
    }

    fn api(&mut self, args: &[&str], result: &Value) {
        let Some(path) =
            args.iter().map(|s| s.trim_matches(['\'', '"']).trim_start_matches('/')).find(|s| s.starts_with("repos/"))
        else {
            return;
        };
        let parts: Vec<_> = path.split('/').collect();
        if let ["repos", _, _, "pulls", pr] = parts.as_slice() {
            self.probes.insert(format!("pr {pr}"), status(field(result, "state"), false));
            return;
        }
        let ["repos", owner, repo, "pulls", pr, "reviews", tail @ ..] = parts.as_slice() else { return };
        let method = match tail {
            [] if !args.iter().any(|a| a.starts_with("event=")) => "create",
            [_, "events"] => "submit",
            [_] if args.contains(&"DELETE") => "delete",
            _ => return,
        };
        self.review(format!("{owner}/{repo}"), pr.to_string(), tail.first().map(|s| s.to_string()), method, result);
    }

    fn complete(&mut self, name: &str, input: &Value, block: &Value) {
        let content = block.get("content").unwrap_or(&Value::Null);
        let raw = match content {
            Value::Array(a) => a.first().map(|v| field(v, "text")).unwrap_or_default(),
            _ => field(block, "content"),
        }
        .trim();
        let parsed = json::parse(raw.as_bytes());
        let result = parsed.as_ref().unwrap_or(content);
        let error = matches!(block.get("is_error"), Some(Value::Bool(true))) || result.get("error").is_some();
        if name == "AskUserQuestion" && !error {
            for target in targets(input.get("questions").unwrap_or(&Value::Null), true) {
                self.pending.retain(|_, pr| target != format!("pr {pr}"));
            }
        } else if name.starts_with("mcp__") && name.ends_with("__pull_request_read") {
            if let Some(pr) = id(input, "pullNumber") {
                self.probes.insert(format!("pr {pr}"), status(field(result, "state"), error));
            }
        } else if name.starts_with("mcp__") && !error {
            let method = match name.rsplit("__").next().unwrap_or_default() {
                "pull_request_review_write" => field(input, "method"),
                "create_pending_pull_request_review" | "create_pull_request_review" => "create",
                "submit_pending_pull_request_review" => "submit",
                "delete_pending_pull_request_review" => "delete",
                _ => return,
            };
            let Some(pr) = id(input, "pullNumber").or_else(|| id(input, "pull_number")) else { return };
            let repo = format!("{}/{}", field(input, "owner"), field(input, "repo"));
            if method == "create"
                && number(&pr)
                && raw.to_ascii_lowercase().trim_end_matches('.') == "pending pull request created"
            {
                self.pending.insert((repo, format!("call-{}", field(block, "tool_use_id"))), pr);
            } else {
                self.review(repo, pr, id(input, "reviewId"), method, result);
            }
        } else if name == "Bash" {
            let cmd = field(input, "command").replace("\\\n", "");
            let args = command_words(&cmd);
            let (target, state) = match args.as_slice() {
                ["gh", "api", args @ ..] if !error => return self.api(args, result),
                ["gh", "pr", "view", target, ..] => {
                    let n = target.rsplit('/').next().unwrap_or_default();
                    if !number(n) {
                        return;
                    }
                    let state = text(result.get("state")).unwrap_or(raw);
                    (format!("pr {n}"), state)
                }
                ["record" | "scripts/record" | "./scripts/record", kind, target, "--", _, ..] => {
                    (format!("{kind} {}", target.trim_start_matches('#')), raw)
                }
                ["git", "branch", "--list", branch] => {
                    (format!("branch {branch}"), if raw.is_empty() { "unknown" } else { "live" })
                }
                _ => return,
            };
            self.probes.insert(target, status(state, error));
        }
    }
}

fn status(state: &str, error: bool) -> Status {
    if error {
        return Status::Unknown;
    }
    match state.to_ascii_lowercase().as_str() {
        "open" | "live" => Status::Live,
        "merged" | "closed" | "gone" | "deleted" => Status::Gone,
        _ => Status::Unknown,
    }
}

impl Ledger {
    pub fn observe(&mut self, index: usize, row: &Value) -> Option<()> {
        let Some(message) = row.get("message") else { return Some(()) };
        let role = text(row.get("type")).unwrap_or_else(|| field(message, "role"));
        if !matches!(role, "user" | "assistant") {
            return Some(());
        }
        let content = message.get("content")?;
        if scan::starts_turn(row) {
            self.turn = id(row, "uuid").unwrap_or_else(|| format!("row-{index}"));
            self.probes.clear();
            self.calls.clear();
        }
        let Value::Array(items) = content else { return Some(()) };
        for block in items {
            match (role, field(block, "type")) {
                ("assistant", "tool_use") => {
                    self.calls.insert(id(block, "id")?, (field(block, "name").to_owned(), block.get("input")?.clone()));
                }
                ("user", "tool_result") => {
                    if let Some((name, input)) = self.calls.remove(&id(block, "tool_use_id")?) {
                        self.complete(&name, &input, block);
                    }
                }
                _ => {}
            }
        }
        Some(())
    }

    pub fn reminder(self, questions: Option<&Value>) -> Option<(String, String)> {
        let wanted = questions.map(|q| targets(q, false));
        if self.turn.is_empty() {
            return None;
        }
        // PreToolUse may already see the question it is deciding.
        if self.calls.values().any(|(name, _)| name != "AskUserQuestion") {
            return None;
        }
        if let Some(wanted) = wanted {
            let reason = wanted.iter().find_map(|target| match self.probes.get(target) {
                None => Some(match target.strip_prefix("pr ") {
                    Some(n) => format!("Run gh pr view {n} --json state before asking about PR #{n}."),
                    None => format!("Check {target} live this turn before asking."),
                }),
                Some(Status::Gone) => Some(format!("Skip this question. The probe shows {target} is gone.")),
                _ => None,
            })?;
            Some((format!("{}:{reason}", self.turn), reason))
        } else {
            let prs = self.pending.values().map(|n| format!("PR #{n}")).collect::<Vec<_>>();
            if prs.is_empty() {
                return None;
            }
            let key = format!("{:?}", self.pending.keys());
            Some((
                key,
                format!(
                    "Check whether the review on {} is still pending. If so, ask the user before stopping.",
                    prs.join(", ")
                ),
            ))
        }
    }
}
