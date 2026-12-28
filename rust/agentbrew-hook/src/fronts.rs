//! The native front of each hook: its allow and bypass paths that need no
//! child process, plus retry and live question checks.
//!
//! Each function follows its script in `hooks/checks/` line by line up to the
//! first step that needs `perl`, `python`, `git` or a transcript. From there
//! it returns `Stop::Fallback` and the script runs. The four Stop hooks that
//! read a transcript also scan it (`scan.rs`), to rule out a finding. Where a script
//! tests a regular expression, the front tests a simpler condition that is
//! true only when the expression cannot match. So a front may send a harmless
//! call to the script, but it never allows a call the script would stop.
//!
//! The reason texts are the scripts' own. `scripts/run-hook-fixtures.sh` with
//! `HOOK_FIXTURES_NATIVE` set compares every front with its script on every
//! fixture event.

use crate::json::Value;
use crate::native::{pin, silent, Block, Cx, Decision, Front, Step, Stop, Vars};
use crate::{retry, scan};
use std::fs;
use std::io::Read;
use std::path::Path;

fn done<T>(decision: Decision) -> Step<T> {
    Err(Stop::Done(decision))
}

fn fallback<T>() -> Step<T> {
    Err(Stop::Fallback)
}

// ── Text helpers ────────────────────────────────────────────────────────────

const BLANKS: [char; 2] = [' ', '\t'];
const SPACES: [char; 3] = [' ', '\t', '\n'];
const QUOTES: [char; 3] = ['\'', '"', '\\'];

fn any_in(text: &str, words: &[&str]) -> bool {
    words.iter().any(|word| text.contains(word))
}

fn ends_in(text: &str, ends: &[&str]) -> bool {
    ends.iter().any(|end| text.ends_with(end))
}

fn without(text: &str, drop: &[char]) -> String {
    text.chars().filter(|c| !drop.contains(c)).collect()
}

/// The glob `*a*b*c*`: the parts in order, without overlap.
fn seq(text: &str, parts: &[&str]) -> bool {
    let mut rest = text;
    for part in parts {
        match rest.find(part) {
            Some(at) => rest = &rest[at + part.len()..],
            None => return false,
        }
    }
    true
}

/// `word` directly before a space, tab or newline.
fn word_then_space(text: &str, word: &str) -> bool {
    text.match_indices(word).any(|(at, _)| text[at + word.len()..].starts_with(SPACES))
}

/// `gh`, whitespace, then one of `firsts` or a flag (`-R`, `--repo`, ...) that
/// the script's global-flag pattern lets stand before the subcommand. False
/// means that no `gh <first> ...` command can be in the text.
fn gh_then(text: &str, firsts: &[&str]) -> bool {
    text.match_indices("gh").any(|(at, _)| {
        let rest = &text[at + 2..];
        let word = rest.trim_start_matches(SPACES);
        word.len() < rest.len() && (word.starts_with('-') || firsts.iter().any(|first| word.starts_with(first)))
    })
}

fn is_file(path: &str) -> bool {
    fs::metadata(path).is_ok_and(|meta| meta.is_file())
}

/// A session id that is safe in a file name, as the goal hooks test it.
fn usable_session(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `${NAME:-$HOME/<rest>}`.
fn env_or_home(cx: &Cx, name: &str, rest: &str) -> Step<String> {
    let value = cx.env(name)?;
    if !value.is_empty() {
        return Ok(value);
    }
    Ok(format!("{}/{rest}", cx.home()?))
}

fn goal_state_dir(cx: &Cx) -> Step<String> {
    env_or_home(cx, "RUN_GOAL_STATE_DIR", ".cache/agentbrew/run-goal")
}

// ── Shared openings ─────────────────────────────────────────────────────────

const EVENT: u8 = 1;
const TOOL: u8 = 2;

/// The rows of a hook that reads its event into `INPUT`.
fn input_vars(cx: &Cx) -> Step<Vars> {
    Ok(Vars { session: cx.session()?, ..Vars::default() })
}

/// The opening of a Bash hook: which of `HOOK_EVENT_NAME` and `HOOK_TOOL_NAME`
/// it sets, its "not Bash" bypass (`{}` is the tool name) and its
/// "empty command" bypass. Returns the command.
fn bash_command(cx: &Cx, vars: &mut Vars, sets: u8, not_bash: &str, empty: Option<&str>) -> Step<String> {
    if sets & EVENT != 0 {
        vars.event = cx.s(&["hook_event_name"])?;
    }
    let tool = cx.s(&["tool_name"])?;
    if sets & TOOL != 0 {
        vars.tool = tool.clone();
    }
    if tool != "Bash" {
        return done(vars.bypass(not_bash.replace("{}", &tool)));
    }
    let command = cx.s(&["tool_input", "command"])?;
    if let Some(reason) = empty.filter(|_| command.is_empty()) {
        return done(vars.bypass(reason));
    }
    Ok(command)
}

/// The opening of a Write or Edit hook. Returns the tool and the file path.
fn edit_target(cx: &Cx, vars: &mut Vars, bypass_env: &str, tools: &[&str], not_tool: &str) -> Step<(String, String)> {
    cx.no_bypass(bypass_env)?;
    *vars = input_vars(cx)?;
    vars.event = cx.s(&["hook_event_name"])?;
    vars.tool = cx.s(&["tool_name"])?;
    if !tools.contains(&vars.tool.as_str()) {
        return done(vars.bypass(format!("tool {} is not {not_tool}", vars.tool)));
    }
    Ok((vars.tool.clone(), cx.s(&["tool_input", "file_path"])?))
}

/// The text a Write or Edit adds, or the hook's "no content" bypass.
fn new_text(cx: &Cx, vars: &Vars, tool: &str, empty: &str) -> Step<String> {
    let key = if tool == "Write" { "content" } else { "new_string" };
    let text = cx.s(&["tool_input", key])?;
    if text.is_empty() {
        return done(vars.bypass(empty));
    }
    Ok(text)
}

const WRITE_EDIT: [&str; 2] = ["Write", "Edit"];
const DOC_ENDS: [&str; 7] = [".md", ".markdown", ".txt", ".json", ".yaml", ".yml", ".toml"];

// ── PreToolUse and PostToolUse on Bash ──────────────────────────────────────

fn no_shell_xtrace(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_NO_SHELL_XTRACE")?;
    let mut vars = input_vars(cx)?;
    let command = bash_command(cx, &mut vars, 0, "not Bash", None)?;
    // Every tracing pattern needs an `x`. Without a heredoc, it also needs
    // `xtrace`, or `set` or `sh` before whitespace, in the command as typed.
    let traced = command.contains('x')
        && (command.contains("<<")
            || command.contains("xtrace")
            || word_then_space(&command, "set")
            || word_then_space(&command, "sh"));
    if traced {
        return fallback();
    }
    Ok(vars.allow("no shell tracing"))
}

/// The start pattern of start-refused-caught, for one line.
fn names_a_start(line: &str) -> bool {
    if any_in(line, &["nohup", "setsid", "disown", "refill", "ship.sh", "claude -p"]) {
        return true;
    }
    let detached = line.match_indices('&').any(|(at, _)| {
        let rest = line[at + 1..].trim_start_matches(BLANKS);
        rest.is_empty() || rest.starts_with(';')
    });
    detached
        || ["start", "run", "launch", "spawn"].iter().any(|word| {
            line.match_indices(word).any(|(at, _)| {
                let after = &line[at + word.len()..];
                line[..at].ends_with(BLANKS) && (after.is_empty() || after.starts_with(BLANKS))
            })
        })
}

/// The read pattern of start-refused-caught, for one line.
fn starts_with_a_read(line: &str) -> bool {
    const READS: [&str; 12] =
        ["rg", "grep", "cat", "less", "head", "tail", "sed", "jq", "git log", "git show", "git diff", "git grep"];
    let line = line.trim_start_matches(BLANKS);
    READS.iter().any(|read| line.strip_prefix(read).is_some_and(|rest| rest.starts_with(BLANKS)))
}

fn start_refused_caught(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_START_REFUSED_CAUGHT")?;
    let mut vars = input_vars(cx)?;
    let command = bash_command(cx, &mut vars, 0, "not Bash", None)?;
    if !command.split('\n').any(names_a_start) && cx.s(&["tool_input", "run_in_background"])? != "true" {
        return Ok(vars.allow("not a start"));
    }
    if command.split('\n').any(starts_with_a_read) {
        return Ok(vars.allow("a read"));
    }
    fallback()
}

fn background_suite_fail_fast(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_BACKGROUND_SUITE_FAIL_FAST")?;
    let mut vars = input_vars(cx)?;
    let command = bash_command(cx, &mut vars, 0, "not Bash", None)?;
    // The CI-wait block needs the word `watch`; the suite checks need a
    // background run.
    if command.contains("watch") || cx.s(&["tool_input", "run_in_background"])? == "true" {
        return fallback();
    }
    Ok(vars.allow("foreground"))
}

fn detached_start_needs_watch(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_DETACHED_START_NEEDS_WATCH")?;
    let mut vars = input_vars(cx)?;
    let command = bash_command(cx, &mut vars, 0, "not Bash", None)?;
    if cx.s(&["tool_input", "run_in_background"])? == "true" {
        return Ok(vars.allow("harness tracks it"));
    }
    // With no `&` and no heredoc, the script tests the command with its
    // quotes and backslashes removed, or with quoted text replaced.
    let detaches = command.contains('&')
        || command.contains("<<")
        || any_in(&without(&command, &QUOTES), &["nohup", "setsid", "disown", "coproc"]);
    if detaches {
        return fallback();
    }
    Ok(vars.allow("no detach"))
}

/// The command as `git-staging.py` could join it: quotes, backslashes and
/// line breaks removed. A git action word must be in this text.
fn joined(command: &str) -> String {
    without(command, &['\'', '"', '\\', '\n'])
}

fn no_commit_no_verify(cx: &Cx) -> Step<Decision> {
    let mut vars = input_vars(cx)?;
    let command = bash_command(cx, &mut vars, EVENT | TOOL, "tool {} is not Bash", Some("no command to check"))?;
    if command.contains("git") && joined(&command).contains("commit") {
        return fallback();
    }
    Ok(vars.allow("no commit hook skip detected"))
}

fn no_git_add_all(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_NO_GIT_ADD_ALL")?;
    let mut vars = input_vars(cx)?;
    let command = bash_command(cx, &mut vars, EVENT | TOOL, "tool {} is not Bash", Some("no command to check"))?;
    if command.contains("git") && any_in(&joined(&command), &["add", "commit"]) {
        return fallback();
    }
    Ok(vars.allow("no add-all pattern detected"))
}

fn no_force_push_protected(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_NO_FORCE_PUSH_PROTECTED")?;
    let mut vars = input_vars(cx)?;
    let command = bash_command(cx, &mut vars, EVENT | TOOL, "tool {} is not Bash", Some("no command to check"))?;
    if command.contains("git") && joined(&command).contains("push") {
        return fallback();
    }
    Ok(vars.allow("no force-push flag detected"))
}

fn git_strip_agent_attribution(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_GIT_STRIP_AGENT_ATTRIBUTION")?;
    if !cx.env("MINSKY_PIPELINE")?.is_empty() {
        return fallback();
    }
    let mut vars = input_vars(cx)?;
    let command = bash_command(cx, &mut vars, EVENT | TOOL, "tool {} is not Bash", Some("no command"))?;
    if command.contains("commit") {
        return fallback();
    }
    Ok(vars.bypass("not git commit"))
}

/// A hook that leaves with a bypass unless the command can hold `gh <first>`.
fn gh_gate(cx: &Cx, bypass_env: &str, sets: u8, firsts: &[&str], not_gh: &str) -> Step<Decision> {
    cx.no_bypass(bypass_env)?;
    let mut vars = input_vars(cx)?;
    let command = bash_command(cx, &mut vars, sets, "tool {} is not Bash", Some("no command"))?;
    if gh_then(&command, firsts) {
        return fallback();
    }
    Ok(vars.bypass(not_gh))
}

const PR: [&str; 1] = ["pr"];
const PR_OR_ISSUE: [&str; 2] = ["pr", "issue"];
const NOT_PR_WRITE: &str = "not gh pr create/edit";

fn gh_pr_body_attribution(cx: &Cx) -> Step<Decision> {
    gh_gate(cx, "HOOK_BYPASS_GH_PR_BODY_ATTRIBUTION", EVENT | TOOL, &PR_OR_ISSUE, "not gh pr/issue body command")
}

fn gh_pr_body_requires_rationale(cx: &Cx) -> Step<Decision> {
    gh_gate(cx, "HOOK_BYPASS_GH_PR_BODY_REQUIRES_RATIONALE", EVENT | TOOL, &PR, NOT_PR_WRITE)
}

fn gh_pr_body_requires_validation(cx: &Cx) -> Step<Decision> {
    gh_gate(cx, "HOOK_BYPASS_GH_PR_BODY_REQUIRES_VALIDATION", TOOL, &PR, NOT_PR_WRITE)
}

fn gh_pr_body_requires_docs(cx: &Cx) -> Step<Decision> {
    gh_gate(cx, "HOOK_BYPASS_GH_PR_BODY_REQUIRES_DOCS", TOOL, &PR, NOT_PR_WRITE)
}

fn gh_pr_body_no_review_response(cx: &Cx) -> Step<Decision> {
    gh_gate(cx, "HOOK_BYPASS_GH_PR_BODY_NO_REVIEW_RESPONSE", EVENT | TOOL, &PR, NOT_PR_WRITE)
}

fn gh_pr_body_related_prs_not_first(cx: &Cx) -> Step<Decision> {
    gh_gate(cx, "HOOK_BYPASS_GH_PR_BODY_RELATED_PRS_NOT_FIRST", TOOL, &PR, NOT_PR_WRITE)
}

fn gh_pr_agent_artifacts_require_tests(cx: &Cx) -> Step<Decision> {
    gh_gate(cx, "HOOK_BYPASS_GH_PR_AGENT_ARTIFACTS_REQUIRE_TESTS", TOOL, &PR, NOT_PR_WRITE)
}

fn gh_pr_skill_requires_evals(cx: &Cx) -> Step<Decision> {
    gh_gate(cx, "HOOK_BYPASS_GH_PR_SKILL_REQUIRES_EVALS", TOOL, &PR, NOT_PR_WRITE)
}

fn env_correct_urls(cx: &Cx) -> Step<Decision> {
    gh_gate(cx, "HOOK_BYPASS_ENV_CORRECT_URLS", EVENT | TOOL, &PR_OR_ISSUE, "not gh pr/issue create/edit")
}

fn manual_test_steps_start_at_app_url(cx: &Cx) -> Step<Decision> {
    gh_gate(cx, "HOOK_BYPASS_MANUAL_TEST_STEPS_START_AT_APP_URL", EVENT | TOOL, &PR, NOT_PR_WRITE)
}

fn cross_team_code_batch(cx: &Cx) -> Step<Decision> {
    gh_gate(cx, "HOOK_BYPASS_CROSS_TEAM_CODE_BATCH", EVENT | TOOL, &PR, "not gh pr create")
}

/// The rows of a script that keeps its event in `input`: no session.
fn lowercase_input_vars(cx: &Cx) -> Step<Vars> {
    Ok(Vars { event: cx.s(&["hook_event_name"])?, tool: cx.s(&["tool_name"])?, ..Vars::default() })
}

fn pr_merge_preflight(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_PR_MERGE_PREFLIGHT")?;
    let vars = lowercase_input_vars(cx)?;
    if vars.event != "PreToolUse" || vars.tool != "Bash" {
        return Ok(vars.bypass("not a Bash pre-tool event"));
    }
    let screen = without(&cx.s(&["tool_input", "command"])?, &QUOTES);
    if seq(&screen, &["gh", "pr", "merge"]) {
        return fallback();
    }
    Ok(vars.allow("no pull request merge to check"))
}

/// A value that the script reads as one line of a list of lines.
fn one_line(cx: &Cx, path: &[&str]) -> Step<String> {
    if matches!(cx.value(path)?, Value::Str(text) if text.contains('\n')) {
        return fallback();
    }
    cx.s(path)
}

fn no_binary_screenshots(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_NO_BINARY_SCREENSHOTS")?;
    let mut vars = input_vars(cx)?;
    // The script reads three values as three lines of one string, and takes
    // the trailing empty lines off before it splits them.
    let lines = format!(
        "{}\n{}\n{}",
        one_line(cx, &["hook_event_name"])?,
        one_line(cx, &["tool_name"])?,
        cx.s(&["tool_input", "command"])?
    );
    let lines = lines.trim_end_matches('\n');
    let (event, rest) = lines.split_once('\n').unwrap_or((lines, lines));
    let (tool, command) = rest.split_once('\n').unwrap_or((rest, rest));
    vars.event = event.to_string();
    vars.tool = tool.to_string();
    if tool != "Bash" {
        return Ok(vars.bypass(format!("tool {tool} is not Bash")));
    }
    if command.is_empty() {
        return Ok(vars.bypass("no command"));
    }
    if command.contains("git") && command.contains("add") {
        return fallback();
    }
    Ok(vars.bypass("not git add"))
}

fn poll_loop_hint(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_POLL_LOOP_HINT")?;
    let mut vars = input_vars(cx)?;
    vars.event = cx.s(&["hook_event_name"])?;
    vars.tool = cx.s(&["tool_name"])?;
    if vars.tool != "Bash" {
        return Ok(vars.bypass(format!("tool {} is not Bash", vars.tool)));
    }
    if cx.s(&["tool_input", "run_in_background"])? == "true" {
        return Ok(vars.bypass("already run in the background"));
    }
    let command = cx.s(&["tool_input", "command"])?;
    if !command.contains("sleep") {
        return Ok(vars.bypass("no sleep"));
    }
    fallback()
}

fn shell_assignment(word: &str) -> bool {
    word.split_once('=').is_some_and(|(name, _)| {
        let mut bytes = name.bytes();
        bytes.next().is_some_and(|byte| byte == b'_' || byte.is_ascii_alphabetic())
            && bytes.all(|byte| byte == b'_' || byte.is_ascii_alphanumeric())
    })
}

// The shell helper handles quoting and ambiguous syntax. The native screen
// only skips calls on which it can rule out a posting command.
fn might_post_draft(command: &str) -> bool {
    command.contains(['\'', '"', '\\', '$', '`', '#', '<', '>', '(', ')', '{', '}'])
        || command.split(['\n', ';', '&', '|']).any(|part| {
            let executable = part.split_ascii_whitespace().find(|word| !shell_assignment(word));
            matches!(executable, Some("gh" | "slack" | "chat" | "send-message"))
        })
}

fn judge_draft_as_user(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_JUDGE_DRAFT_AS_USER")?;
    let mut vars = input_vars(cx)?;
    vars.event = cx.s(&["hook_event_name"])?;
    vars.tool = cx.s(&["tool_name"])?;
    match vars.tool.as_str() {
        "Bash" => {
            let command = cx.s(&["tool_input", "command"])?;
            if command.is_empty() {
                return Ok(vars.bypass("no command"));
            }
            let chat_draft = command.rsplit_once("draft").is_some_and(|(prefix, _)| any_in(prefix, &["chat", "slack"]));
            if !(chat_draft || any_in(&command, &["comment", "review", "send", "post", "reply"]))
                || !might_post_draft(&command)
            {
                return Ok(vars.bypass("not a post-as-user command"));
            }
            fallback()
        }
        tool if tool.starts_with("mcp__") => fallback(),
        _ => Ok(vars.bypass("not Bash or MCP")),
    }
}

/// True when a guarded pattern of no-destructive-commands can match.
fn names_a_guarded_command(screen: &str) -> bool {
    const PAIRS: [&[&str]; 7] = [
        &["stash", "drop"],
        &["stash", "clear"],
        &["repo", "delete"],
        &["pr", "merge", "admin"],
        &["rm", "--recursive"],
        &["rm", "--force"],
        &["npm", "publish"],
    ];
    // `*rm*-[fRr]*` and `*rm*-[A-Za-z]*[fRr]*`: an `rm`, later a `-`, later
    // one of `f`, `R`, `r`.
    let forced_rm = screen.find("rm").is_some_and(|at| {
        let rest = &screen[at + 2..];
        rest.find('-').is_some_and(|dash| rest[dash + 1..].contains(['f', 'R', 'r']))
    });
    forced_rm || PAIRS.iter().any(|parts| seq(screen, parts))
}

fn no_destructive_commands(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_NO_DESTRUCTIVE_COMMANDS")?;
    let vars = lowercase_input_vars(cx)?;
    if vars.tool != "Bash" {
        return Ok(vars.bypass("tool is not Bash"));
    }
    let screen = without(&cx.s(&["tool_input", "command"])?, &QUOTES);
    if names_a_guarded_command(&screen) {
        return fallback();
    }
    Ok(vars.allow("no guarded command to check"))
}

/// The search-command pattern of no-home-crawl, for one line.
fn names_a_search(line: &str) -> bool {
    let bytes = line.as_bytes();
    ["rg", "grep", "ag", "ug", "ugrep", "fd", "find"].iter().any(|word| {
        line.match_indices(word).any(|(at, _)| {
            let free = at == 0 || !(bytes[at - 1].is_ascii_alphanumeric() || matches!(bytes[at - 1], b'_' | b'-'));
            let rest = &line[at + word.len()..];
            free && (rest.is_empty() || rest.starts_with([' ', '\t', '"', '\'']))
        })
    })
}

fn no_home_crawl(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_NO_HOME_CRAWL")?;
    cx.no_bypass("AGENTBREW_ALLOW_HOME_SEARCH")?;
    let mut vars = input_vars(cx)?;
    vars.tool = cx.s(&["tool_name"])?;
    match vars.tool.as_str() {
        "Bash" => {
            let command = cx.s(&["tool_input", "command"])?;
            if command.is_empty() {
                return Ok(vars.bypass("no command to check"));
            }
            if command.split('\n').any(names_a_search) {
                return fallback();
            }
            Ok(vars.allow("no search command"))
        }
        "Grep" | "Glob" => fallback(),
        tool => Ok(vars.bypass(format!("tool {tool} is not Bash, Grep, or Glob"))),
    }
}

fn no_cross_workspace_publish(cx: &Cx) -> Step<Decision> {
    let managed = fs::metadata("/etc/agentbrew/publish.conf").is_ok_and(|file| file.len() > 0);
    if !managed {
        cx.no_bypass("HOOK_BYPASS_NO_CROSS_WORKSPACE_PUBLISH")?;
    }
    let mut vars = input_vars(cx)?;
    let command = bash_command(cx, &mut vars, EVENT | TOOL, "tool {} is not Bash", Some("no command to check"))?;
    // Match the script's screen and let it parse flags, quotes, and wrappers.
    if managed {
        if any_in(&command, &["git", "gh"]) {
            return fallback();
        }
    } else if command.contains("push") || (command.contains("gh") && any_in(&command, &["create", "fork"])) {
        return fallback();
    }
    Ok(vars.allow("no publishing command"))
}

fn block_local_tests(cx: &Cx) -> Step<Decision> {
    if cx.env("AGENTBREW_ALLOW_LOCAL_TESTS")? == "1" || cx.env("HOOK_BYPASS_BLOCK_LOCAL_TESTS")? == "1" {
        return Ok(silent());
    }
    // The script tests the raw event text before it loads any library.
    const WORDS: [&[u8]; 9] =
        [b"test", b"verify", b"check:oss", b"hook-fixtures", b"checkup", b"npm", b"yarn", b"jest", b"bats"];
    let named = |word: &[u8]| cx.raw.windows(word.len()).any(|window| window == word);
    if cx.raw.contains(&0) || WORDS.iter().any(|word| named(word)) {
        return fallback();
    }
    Ok(silent())
}

fn async_human_comms_blocks(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_ASYNC_HUMAN_COMMS_BLOCKS")?;
    let mut vars = input_vars(cx)?;
    vars.event = cx.s(&["hook_event_name"])?;
    vars.tool = cx.s(&["tool_name"])?;
    if ["Read", "Grep", "Glob", "TodoWrite", "NotebookRead", "AskUserQuestion"].contains(&vars.tool.as_str()) {
        return Ok(vars.bypass(format!("tool {} (always allowed)", vars.tool)));
    }
    if ends_in(&cx.s(&["tool_input", "file_path"])?, &["/ask_human.md", "/ASK_HUMAN.md"]) {
        return Ok(vars.bypass("writing ask_human.md itself (always allowed)"));
    }
    // The working folder and up to four folders above it, but never `/`.
    let mut dir = cx.cwd()?;
    for _ in 0..5 {
        if is_file(&format!("{dir}/ask_human.md")) {
            return fallback();
        }
        let parent = match dir.rfind('/') {
            Some(0) | None => "/".to_string(),
            Some(at) => dir[..at].to_string(),
        };
        if parent == dir || parent == "/" {
            break;
        }
        dir = parent;
    }
    Ok(vars.bypass("no ask_human.md in cwd or ancestors"))
}

// ── Write and Edit ──────────────────────────────────────────────────────────

/// A date from year 2020 to 2099 at the start of `text`, as the pattern of
/// code-no-timestamps reads one.
fn starts_with_a_date(text: &[u8]) -> bool {
    text.len() >= 10
        && text[..2] == *b"20"
        && (b'2'..=b'9').contains(&text[2])
        && text[3].is_ascii_digit()
        && text[4] == b'-'
        && matches!(text[5], b'0' | b'1')
        && text[6].is_ascii_digit()
        && text[7] == b'-'
        && (b'0'..=b'3').contains(&text[8])
        && text[9].is_ascii_digit()
}

/// A line that the dated-comment patterns of code-no-timestamps may match: a
/// comment mark (`//`, `#`, `/*`, `*`), then a date anywhere later in the
/// line. This is wider than the script, which then decides.
fn has_a_dated_comment(line: &str) -> bool {
    let bytes = line.as_bytes();
    let mark = (0..bytes.len()).find(|&at| match bytes[at] {
        b'#' | b'*' => true,
        b'/' => bytes.get(at + 1) == Some(&b'/'),
        _ => false,
    });
    mark.is_some_and(|mark| (mark + 1..bytes.len()).any(|at| starts_with_a_date(&bytes[at..])))
}

/// The test and fixture paths that code-no-timestamps skips (its second `case`).
fn is_a_test_or_fixture_path(path: &str) -> bool {
    const PARTS: [&str; 10] = [
        ".test.",
        ".spec.",
        "_test.",
        "/test_",
        "/test/",
        "/tests/",
        "/__tests__/",
        "/fixtures/",
        "/__fixtures__/",
        "/testdata/",
    ];
    any_in(path, &PARTS) || path.ends_with(".bats")
}

fn code_no_timestamps(cx: &Cx) -> Step<Decision> {
    let mut vars = Vars::default();
    let (tool, path) = edit_target(cx, &mut vars, "HOOK_BYPASS_CODE_NO_TIMESTAMPS", &WRITE_EDIT, "Write|Edit")?;
    if ends_in(&path, &DOC_ENDS)
        || ends_in(&path, &[".mdx", ".rst"])
        || any_in(&path, &["CHANGELOG", "HISTORY", "RELEASE"])
    {
        return Ok(vars.bypass(format!("file {path} legitimately tracks dates")));
    }
    if is_a_test_or_fixture_path(&path) {
        return Ok(vars.bypass(format!("file {path} is a test or fixture")));
    }
    // An Edit that keeps a dated comment from old_string is allowed by the
    // script, so any dated comment here goes to the script.
    let text = new_text(cx, &vars, &tool, "no content to check")?;
    if text.split('\n').any(has_a_dated_comment) {
        return fallback();
    }
    Ok(vars.allow("no timestamps in content"))
}

fn is_blank(line: &str) -> bool {
    line.trim_start_matches(BLANKS).is_empty()
}

fn is_comment(line: &str) -> bool {
    let line = line.trim_start_matches(BLANKS);
    line.starts_with("//") || line.starts_with('#') || line.starts_with("/*") || line.starts_with('*')
}

/// The awk program of comment-adjacency: a comment line, one blank line, then
/// a declaration. As in awk, a blank first line counts as "after a comment".
fn has_an_orphaned_comment(text: &str) -> bool {
    const DECLARES: [&str; 9] = ["export", "function", "const", "let", "var", "class", "type", "interface", "async"];
    let (mut last_comment, mut blank_line, mut blank_after_comment) = (0usize, 0usize, false);
    for (index, line) in text.split('\n').enumerate() {
        let number = index + 1;
        if is_comment(line) {
            last_comment = number;
            continue;
        }
        if is_blank(line) {
            if number == last_comment + 1 {
                blank_after_comment = true;
                blank_line = number;
            }
            continue;
        }
        let code = line.trim_start_matches(BLANKS);
        let declares = DECLARES.iter().any(|word| code.strip_prefix(word).is_some_and(|rest| rest.starts_with(BLANKS)));
        if declares && blank_after_comment && number == blank_line + 1 {
            return true;
        }
        blank_after_comment = false;
    }
    false
}

fn comment_adjacency(cx: &Cx) -> Step<Decision> {
    let mut vars = Vars::default();
    let (tool, path) = edit_target(cx, &mut vars, "HOOK_BYPASS_COMMENT_ADJACENCY", &WRITE_EDIT, "Write|Edit")?;
    if ends_in(&path, &DOC_ENDS) || path.ends_with(".lock") || any_in(&path, &[".test.", ".spec."]) {
        return Ok(vars.bypass(format!("{path} out of scope")));
    }
    let text = new_text(cx, &vars, &tool, "no content")?;
    if has_an_orphaned_comment(&text) {
        return fallback();
    }
    Ok(vars.allow("no orphaned comment pattern detected"))
}

fn is_test_path(path: &str) -> bool {
    any_in(path, &[".test.", ".spec.", "/__tests__/", "/tests/", "/test/"]) || path.ends_with(".bats")
}

fn comment_brevity_in_tests(cx: &Cx) -> Step<Decision> {
    let mut vars = Vars::default();
    let (_, path) = edit_target(cx, &mut vars, "HOOK_BYPASS_COMMENT_BREVITY_IN_TESTS", &WRITE_EDIT, "Write|Edit")?;
    if is_test_path(&path) {
        return fallback();
    }
    Ok(vars.bypass(format!("{path} not a test file")))
}

fn comment_proportionality(cx: &Cx) -> Step<Decision> {
    let mut vars = Vars::default();
    let (tool, path) = edit_target(cx, &mut vars, "HOOK_BYPASS_COMMENT_PROPORTIONALITY", &["Write"], "Write")?;
    if ends_in(&path, &DOC_ENDS)
        || path.ends_with(".lock")
        || any_in(&path, &[".test.", ".spec.", "/__tests__/", "/tests/"])
    {
        return Ok(vars.bypass(format!("{path} out of scope")));
    }
    let text = new_text(cx, &vars, &tool, "no content")?;
    let (total, blank) = (text.split('\n').count(), text.split('\n').filter(|line| is_blank(line)).count());
    let nonblank = (total - blank).max(1);
    if nonblank >= 20 {
        return fallback();
    }
    Ok(vars.bypass(format!("file too small ({nonblank} nonblank lines)")))
}

fn tests_adapt_to_production(cx: &Cx) -> Step<Decision> {
    let mut vars = Vars::default();
    let (tool, path) = edit_target(cx, &mut vars, "HOOK_BYPASS_TESTS_ADAPT_TO_PRODUCTION", &WRITE_EDIT, "Write|Edit")?;
    let rooted = format!("/{path}");
    if is_test_path(&rooted) || any_in(&rooted, &["/__mocks__/", "/mocks/", "/fixtures/", ".stories."]) {
        return Ok(vars.bypass(format!("{path} is a test file (out of scope)")));
    }
    if ends_in(&path, &DOC_ENDS) || path.ends_with(".lock") {
        return Ok(vars.bypass(format!("{path} not a code file")));
    }
    let text = new_text(cx, &vars, &tool, "no content")?;
    // Every wrapper or test branch the script can block contains one of these.
    if any_in(&text, &["ForTest", "__test", "Spy", "Until", "NODE_ENV"]) {
        return fallback();
    }
    Ok(vars.allow("no test-accommodation wrappers in diff"))
}

fn pending_internal_work_needs_ticket(cx: &Cx) -> Step<Decision> {
    let mut vars = Vars::default();
    let (tool, path) =
        edit_target(cx, &mut vars, "HOOK_BYPASS_PENDING_INTERNAL_WORK_NEEDS_TICKET", &WRITE_EDIT, "Write|Edit")?;
    if any_in(&path, &[".test.", ".spec.", "/__tests__/", "/tests/", "CHANGELOG"])
        || ends_in(&path, &DOC_ENDS)
        || path.ends_with("TASKS.md")
    {
        return Ok(vars.bypass(format!("{path} out of scope (test/docs/config)")));
    }
    let text = new_text(cx, &vars, &tool, "no content")?;
    if any_in(&text, &PENDING_MARKS) {
        return fallback();
    }
    Ok(vars.allow(format!("no {} in diff", PENDING_MARKS.join("/"))))
}

/// The words that mark pending work.
const PENDING_MARKS: [&str; 4] = ["TODO", "FIXME", "HACK", "XXX"];

fn selectors_pure(cx: &Cx) -> Step<Decision> {
    let mut vars = Vars::default();
    let (_, path) = edit_target(cx, &mut vars, "HOOK_BYPASS_SELECTORS_PURE", &WRITE_EDIT, "Write|Edit")?;
    if any_in(&path, &[".test.", ".spec.", "/__tests__/"]) {
        return Ok(vars.bypass("test file \u{2014} mocking allowed"));
    }
    if ends_in(&path, &SELECTOR_ENDS) || path.contains("selectors/") {
        return fallback();
    }
    Ok(vars.bypass("not a selector file"))
}

/// The file endings `selectors-pure.sh` treats as selector files.
const SELECTOR_ENDS: [&str; 12] = [
    ".selector.ts",
    ".selector.tsx",
    ".selector.js",
    ".selector.jsx",
    "selectors.ts",
    "selectors.tsx",
    "selectors.js",
    "selectors.jsx",
    "Selectors.ts",
    "Selectors.tsx",
    "Selectors.js",
    "Selectors.jsx",
];

fn skill_names_user_facing_verbs(cx: &Cx) -> Step<Decision> {
    let mut vars = Vars::default();
    let (_, path) = edit_target(cx, &mut vars, "HOOK_BYPASS_SKILL_NAMES_USER_FACING_VERBS", &WRITE_EDIT, "Write|Edit")?;
    if ends_in(&path, &["/SKILL.md", "/skill.md"]) {
        return fallback();
    }
    Ok(vars.bypass(format!("{path} not a SKILL.md")))
}

/// The Python opening of the two TASKS.md hooks: any event that is not an
/// Edit or Write of a `TASKS.md` file on `event` is outside them.
fn tasks_md(cx: &Cx, event: &str) -> Step<Decision> {
    let vars = input_vars(cx)?;
    let root = cx.root()?;
    let is =
        |key: &str, wanted: &[&str]| matches!(root.get(key), Some(Value::Str(text)) if wanted.contains(&text.as_str()));
    let names_tasks = match root.get("tool_input").and_then(|input| input.get("file_path")) {
        Some(Value::Str(path)) => path.contains("TASKS.md"),
        _ => false,
    };
    if is("hook_event_name", &[event]) && is("tool_name", &WRITE_EDIT) && names_tasks {
        return fallback();
    }
    Ok(vars.bypass("outside task file edit events"))
}

fn tasks_md_backend_guard(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_TASKS_MD_BACKEND_GUARD")?;
    if cx.s(&["hook_event_name"]).as_deref() == Ok("PreToolUse")
        && cx.s(&["tool_name"]).as_deref() == Ok("Bash")
        && cx.s(&["tool_input", "command"]).is_ok_and(|command| {
            let command = command.to_ascii_lowercase();
            ["gh", "issue", "tasks.md"].into_iter().all(|word| command.contains(word))
        })
    {
        return fallback();
    }
    tasks_md(cx, "PreToolUse")
}

fn tasks_md_lint_on_edit(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_TASKS_MD_LINT_ON_EDIT")?;
    tasks_md(cx, "PostToolUse")
}

// ── MCP tools ───────────────────────────────────────────────────────────────

/// The Google Drive tool gate of the two gdoc hooks. Returns the tool name.
fn drive_tool(cx: &Cx, vars: &mut Vars, bypass_env: &str) -> Step<String> {
    cx.no_bypass(bypass_env)?;
    *vars = input_vars(cx)?;
    vars.event = cx.s(&["hook_event_name"])?;
    vars.tool = cx.s(&["tool_name"])?;
    let drive = ["mcp__company-google-drive-mcp__", "mcp__google-drive-mcp__", "mcp__drive__"];
    if !drive.iter().any(|prefix| vars.tool.starts_with(prefix)) {
        return done(vars.bypass(format!("tool {} is not a google-drive MCP call", vars.tool)));
    }
    Ok(vars.tool.clone())
}

fn gdoc_surgical_edit_only(cx: &Cx) -> Step<Decision> {
    let mut vars = Vars::default();
    let tool = drive_tool(cx, &mut vars, "HOOK_BYPASS_GDOC_SURGICAL_EDIT_ONLY")?;
    if any_in(&tool, &["update", "write", "replace", "batchUpdate", "createDoc"]) {
        return fallback();
    }
    Ok(vars.bypass(format!("{tool} is not a write/update operation")))
}

fn gdoc_comment_preservation(cx: &Cx) -> Step<Decision> {
    let mut vars = Vars::default();
    let tool = drive_tool(cx, &mut vars, "HOOK_BYPASS_GDOC_COMMENT_PRESERVATION")?;
    let lower = tool.to_ascii_lowercase();
    if any_in(&tool, &["resolveComment", "deleteComment", "updateComment", "removeReply"])
        || any_in(&lower, &["batchupdate", "replacetext", "deletecontentrange"])
    {
        return fallback();
    }
    Ok(vars.allow(format!("tool {tool} doesn't modify comments")))
}

fn jira_no_grandchildren(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_JIRA_NO_GRANDCHILDREN")?;
    let mut vars = input_vars(cx)?;
    vars.event = cx.s(&["hook_event_name"])?;
    vars.tool = cx.s(&["tool_name"])?;
    let creates = [
        "mcp__jira-mcp__create_issue",
        "mcp__jira-mcp__create_subtask",
        "mcp__atlassian__createJiraIssue",
        "mcp__atlassian__createSubtask",
    ];
    if !creates.contains(&vars.tool.as_str()) {
        return Ok(vars.bypass(format!("tool {} is not a jira create-issue MCP call", vars.tool)));
    }
    let parent = cx.first(&[&["tool_input", "parent"], &["tool_input", "parentKey"], &["tool_input", "parent_key"]])?;
    if !parent.is_empty() {
        return fallback();
    }
    Ok(vars.bypass("no parent specified (standalone or attached via different field)"))
}

// ── Goal state, Stop and UserPromptSubmit ───────────────────────────────────

/// The session id of a goal hook, or its "no usable session id" verdict.
fn goal_session(vars: &Vars) -> Step<&str> {
    if !usable_session(&vars.session) {
        return done(vars.allow("no usable session id"));
    }
    Ok(&vars.session)
}

fn has_contract(cx: &Cx, session: &str) -> Step<bool> {
    Ok(is_file(&format!("{}/{session}.contract.md", goal_state_dir(cx)?)))
}

fn transcript_file(cx: &Cx) -> Step<Option<String>> {
    let path = cx.s(&["transcript_path"])?;
    Ok(Some(path).filter(|path| !path.is_empty() && is_file(path)))
}

fn goal_retro_before_stop(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_GOAL_RETRO_BEFORE_STOP")?;
    let vars = input_vars(cx)?;
    if has_contract(cx, goal_session(&vars)?)? {
        return fallback();
    }
    Ok(vars.allow("no active goal contract"))
}

fn goal_wait_needs_background(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_GOAL_WAIT_NEEDS_BACKGROUND")?;
    let vars = input_vars(cx)?;
    if !has_contract(cx, goal_session(&vars)?)? {
        return Ok(vars.allow("no active goal contract"));
    }
    if transcript_file(cx)?.is_some() {
        return fallback();
    }
    Ok(vars.allow("no transcript"))
}

fn goal_judges_before_stop(cx: &Cx) -> Step<Decision> {
    let vars = input_vars(cx)?;
    if has_contract(cx, goal_session(&vars)?)? {
        return fallback();
    }
    // With no contract file, the script checks whether matching transcript
    // rows came from a native goal command or status update.
    if let Some(path) = transcript_file(cx)? {
        let bytes = fs::read(&path).map_err(|_| Stop::Fallback)?;
        let text = std::str::from_utf8(&bytes).map_err(|_| Stop::Fallback)?;
        if any_in(text, &["<command-name>/goal</command-name>", "\"goal_status\""]) {
            return fallback();
        }
    }
    Ok(vars.allow("no active goal contract"))
}

fn goal_contract_before_edit(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_GOAL_CONTRACT_BEFORE_EDIT")?;
    let vars = input_vars(cx)?;
    let tool = cx.s(&["tool_name"])?;
    if !["Write", "Edit", "MultiEdit", "NotebookEdit"].contains(&tool.as_str()) {
        return Ok(vars.allow("not a file edit"));
    }
    let session = goal_session(&vars)?;
    let state = goal_state_dir(cx)?;
    let judges = env_or_home(cx, "RUN_GOAL_JUDGE_DIR", ".config/agentbrew/goal-judges")?;
    // A write to a goal file or a judge file has its own verdicts.
    let path = cx.s(&["tool_input", "file_path"])?;
    if path.starts_with(&format!("{state}/")) || path.starts_with(&format!("{judges}/")) {
        return fallback();
    }
    if is_file(&format!("{state}/{session}.pending")) {
        return fallback();
    }
    Ok(vars.allow("no pending goal contract"))
}

fn goal_set_loads_run_goal(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_GOAL_SET_LOADS_RUN_GOAL")?;
    let vars = input_vars(cx)?;
    let prompt = cx.s(&["prompt"])?;
    let prompt = prompt.trim_start_matches(SPACES);
    if prompt == "/goal" {
        return Ok(vars.allow("goal status check"));
    }
    if prompt.strip_prefix("/goal").is_some_and(|rest| rest.starts_with(SPACES)) {
        return fallback();
    }
    Ok(vars.allow("not a goal prompt"))
}

fn next_task_open_work_first(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_NEXT_TASK_OPEN_WORK_FIRST")?;
    let vars = input_vars(cx)?;
    let prompt = cx.s(&["prompt"])?;
    let first_line = prompt.trim_start_matches(SPACES).split('\n').next().unwrap_or("").to_ascii_lowercase();
    let asks = ["/next-task", "next-task", "next task"]
        .iter()
        .any(|ask| first_line.strip_prefix(ask).is_some_and(|rest| rest.is_empty() || rest.starts_with(' ')));
    if asks {
        return fallback();
    }
    Ok(vars.allow("not a next-task prompt"))
}

fn always_on_watch_stop(cx: &Cx) -> Step<Decision> {
    // The script never reads its event, and sets the event name itself.
    let vars = Vars { event: "Stop".to_string(), ..Vars::default() };
    if cx.env("ALWAYS_ON_STOP_GUARD")? == "off" {
        return Ok(vars.bypass("disabled"));
    }
    if cx.env("ALWAYS_ON_DIR")?.is_empty() || cx.env("ALWAYS_ON_PROJECTS")?.is_empty() {
        if is_file(&format!("{}/.config/agentbrew/always-on-watch.json", cx.home()?)) {
            return fallback();
        }
        return Ok(vars.bypass("not enrolled"));
    }
    fallback()
}

fn perf_task_review(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_PERF_TASK_REVIEW")?;
    cx.no_bypass("MINSKY_PIPELINE")?;
    let vars = input_vars(cx)?;
    if cx.s(&["stop_hook_active"])? == "true" {
        return Ok(vars.bypass("stop_hook_active"));
    }
    if vars.session.is_empty() {
        return Ok(vars.bypass("no session_id"));
    }
    if is_file(&env_or_home(cx, "AGENTBREW_PERF_HELPER", ".config/agentbrew/scripts/agent-perf.mjs")?) {
        return fallback();
    }
    Ok(vars.bypass("agent-perf.mjs not deployed"))
}

/// The count of reported call IDs that the state file keeps.
const KEEP_IDS: usize = 200;

/// A larger transcript goes to the script, so a scan has a bounded size.
const SCAN_LIMIT: u64 = 64 * 1024 * 1024;

/// Steps aside unless `clear` rules out every finding in the transcript.
fn scan_transcript(path: &str, clear: fn(&[u8]) -> bool) -> Step<()> {
    if clear(&read_transcript(path)?) {
        return Ok(());
    }
    fallback()
}

fn read_transcript(path: &str) -> Step<Vec<u8>> {
    let mut bytes = Vec::new();
    // One byte over the limit shows a file that is too large, or still growing.
    let read = fs::File::open(path).and_then(|file| file.take(SCAN_LIMIT + 1).read_to_end(&mut bytes));
    if read.is_ok() && bytes.len() as u64 <= SCAN_LIMIT {
        return Ok(bytes);
    }
    fallback()
}

fn retry_failed_before_stop(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_RETRY_FAILED_BEFORE_STOP")?;
    let vars = input_vars(cx)?;
    if cx.s(&["stop_hook_active"])? == "true" {
        return Ok(vars.bypass("stop_hook_active"));
    }
    let Some(path) = transcript_file(cx)? else { return Ok(vars.bypass("no transcript")) };
    let state = env_or_home(cx, "XDG_STATE_HOME", ".local/state")?;
    let file = format!("{state}/agentbrew/retry-failed-before-stop/{}", cksum_name(path.as_bytes()));
    let seen = seen_calls(&file)?;
    let Some(report) = retry::check(&read_transcript(&path)?, &seen)? else {
        return Ok(vars.allow("no unreported failures"));
    };
    // The report-only week of a block is the script's to log.
    let table = env_or_home(cx, "HOOK_REPORT_ONLY_FILE", ".config/agentbrew/hook-report-only.tsv")?;
    if is_file(&table) {
        let table = fs::read(&table).map_err(|_| Stop::Fallback)?;
        if table.windows(24).any(|part| part == b"retry-failed-before-stop") {
            return fallback();
        }
    }
    // The newest IDs, after the ones already there.
    let ids = report.ids.iter().map(String::as_str).filter(|id| !id.contains('\n'));
    let all: Vec<&str> = seen.split('\n').chain(ids).filter(|id| !id.is_empty()).collect();
    let state = all[all.len().saturating_sub(KEEP_IDS)..].iter().map(|id| format!("{id}\n")).collect();
    let block = Block { file: file.into(), state, reason: report.reason, once: false };
    Ok(vars.block("asked to check unresolved tool failures", block))
}

/// The state file: the call IDs already reported. A missing file is empty.
fn seen_calls(file: &str) -> Step<String> {
    if !Path::new(file).exists() {
        return Ok(String::new());
    }
    if !is_file(file) {
        return fallback();
    }
    let seen = fs::read_to_string(file).map_err(|_| Stop::Fallback)?;
    // `grep` in the script reads a file with a NUL byte as binary.
    if seen.contains('\0') {
        return fallback();
    }
    Ok(seen)
}

/// The name the script builds with `cksum | tr`: the POSIX CRC and the length.
fn cksum_name(bytes: &[u8]) -> String {
    let add = |crc: u32, byte: u8| {
        (0..8).fold(crc ^ (u32::from(byte) << 24), |crc, _| {
            (crc << 1) ^ if crc & 0x8000_0000 == 0 { 0 } else { 0x04c1_1db7 }
        })
    };
    let mut crc = bytes.iter().fold(0, |crc, &byte| add(crc, byte));
    let mut length = bytes.len();
    while length > 0 {
        crc = add(crc, (length & 0xff) as u8);
        length >>= 8;
    }
    format!("{}-{}", !crc, bytes.len())
}

/// The count of blocks of owner-review-pr-needs-ask, which the script removes
/// when nothing is left to ask.
fn owner_review_counter(cx: &Cx, session: &str) -> Step<String> {
    let session = if usable_session(session) { session } else { "unknown" };
    let state = env_or_home(cx, "XDG_STATE_HOME", ".local/state")?;
    Ok(format!("{state}/agentbrew/owner-review-pr-needs-ask/{session}.blocks"))
}

fn live_reminder(cx: &Cx, vars: &Vars, ledger: crate::live_ask::Ledger, questions: Option<&Value>) -> Step<()> {
    if !usable_session(&vars.session) {
        return Ok(());
    }
    let Some((key, reason)) = ledger.reminder(questions) else { return Ok(()) };
    let id = if questions.is_some() { "skill-scoped-limits" } else { "owner-review-pr-needs-ask" };
    let table = env_or_home(cx, "HOOK_REPORT_ONLY_FILE", ".config/agentbrew/hook-report-only.tsv")?;
    if is_file(&table) && fs::read_to_string(table).map_or(true, |s| s.contains(id)) {
        return Ok(());
    }
    let state = env_or_home(cx, "XDG_STATE_HOME", ".local/state")?;
    let file = format!("{state}/agentbrew/{id}/{}.{}.asked", vars.session, cksum_name(key.as_bytes()));
    if is_file(&file) {
        return Ok(());
    }
    let block = Block { file: file.into(), state: String::new(), reason, once: true };
    let mut decision = vars.block("check pending review or live target", block);
    if questions.is_some() {
        decision.decision = "warn";
    }
    decision.event = cx.s(&["hook_event_name"])?;
    done(decision)
}

fn owner_review_pr_needs_ask(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_OWNER_REVIEW_PR_NEEDS_ASK")?;
    let vars = input_vars(cx)?;
    let Some(path) = transcript_file(cx)? else { return Ok(vars.bypass("no transcript")) };
    let counter = owner_review_counter(cx, &vars.session)?;
    let bytes = read_transcript(&path)?;
    let mut ledger = crate::live_ask::Ledger::default();
    let mut valid = cx.s(&["stop_hook_active"])? != "true";
    let clear = scan::owner_review_rows(&bytes, |index, row| {
        valid = valid && ledger.observe(index, row).is_some();
    })
    .ok_or(Stop::Fallback)?;
    if valid {
        live_reminder(cx, &vars, ledger, None)?;
    }
    if !clear {
        return fallback();
    }
    // As the script's `rm -f`: a missing counter is not an error.
    let _ = fs::remove_file(counter);
    Ok(vars.allow("every owner-review PR was put to the owner"))
}

/// The opening of a-pr-is-not-ready and verify-before-completion: both end in a
/// bypass when the transcript holds nothing that they check.
fn stop_with_transcript(cx: &Cx, bypass_env: &str, clear: fn(&[u8]) -> bool, nothing: &str) -> Step<Decision> {
    cx.no_bypass(bypass_env)?;
    if !cx.env("MINSKY_PIPELINE")?.is_empty() {
        return fallback();
    }
    let mut vars = input_vars(cx)?;
    vars.event = cx.s(&["hook_event_name"])?;
    if vars.event != "Stop" {
        return Ok(vars.bypass("not a Stop event"));
    }
    let Some(path) = transcript_file(cx)? else {
        return Ok(vars.bypass("no transcript path (best-effort)"));
    };
    scan_transcript(&path, clear)?;
    Ok(vars.bypass(nothing))
}

fn a_pr_is_not_ready(cx: &Cx) -> Step<Decision> {
    stop_with_transcript(
        cx,
        "HOOK_BYPASS_A_PR_IS_NOT_READY",
        scan::no_pr_command,
        "no gh pr create/ready/merge/edit in this session",
    )
}

fn verify_before_completion(cx: &Cx) -> Step<Decision> {
    stop_with_transcript(
        cx,
        "HOOK_BYPASS_VERIFY_BEFORE_COMPLETION",
        scan::no_code_edit_this_turn,
        "no code-file edits this turn",
    )
}

// ── Hooks added after the first fronts (#2794) ──────────────────────────────

/// The command without quotes, backslashes and line continuations: the text a
/// shell word is read from.
fn unquoted(command: &str) -> String {
    without(&command.replace("\\\n", ""), &QUOTES)
}

/// How Python reads a JSON value as a condition. Numbers, lists and objects go
/// to the script.
fn truthy(cx: &Cx, path: &[&str]) -> Step<bool> {
    match cx.value(path)? {
        Value::Null => Ok(false),
        Value::Bool(value) => Ok(*value),
        Value::Str(text) => Ok(!text.is_empty()),
        _ => fallback(),
    }
}

fn is_empty_file(path: &str) -> bool {
    fs::metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() == 0)
}

fn has_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|window| window == needle)
}

/// `text` without each `>&1` or `<&-`, as the script's `[<>]&[0-9-]+` removes
/// them. The text on the two sides then joins.
fn without_fd_redirects(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(['<', '>']) {
        let (head, tail) = rest.split_at(at);
        out.push_str(head);
        let target = tail[1..].strip_prefix('&');
        let after = target.map(|target| target.trim_start_matches(|c: char| c.is_ascii_digit() || c == '-'));
        match (target, after) {
            (Some(target), Some(after)) if after.len() < target.len() => rest = after,
            _ => {
                out.push_str(&tail[..1]);
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn has_a_limit_word(text: &str) -> bool {
    // `--watch`, the installers and `npm run dev`, then the credential reads.
    any_in(text, &["--watch", "npm", "yarn", "bun", "pip", "brew", "printenv", "security"])
        || (text.contains("auth") && text.contains("token"))
        || (text.contains('$') && any_in(text, &["echo", "printf"]))
        || text.split(|c: char| c.is_ascii_whitespace() || ";&|()<>{}".contains(c)).any(|word| word == "env")
}

/// Words that a shell limit of skill-scoped-limits needs in the command. The
/// script turns each backslash pair into a space, so such a command goes to it.
/// It then removes the descriptor redirects, so the words are tested both ways.
fn may_hit_a_shell_limit(command: &str) -> bool {
    if command.contains('\\') {
        return true;
    }
    let text = without(command, &QUOTES);
    has_a_limit_word(&text) || has_a_limit_word(&without_fd_redirects(&text))
}

/// A skill limit comes from a `Skill` call in the transcript.
fn no_skill_call(cx: &Cx) -> Step<()> {
    let Some(path) = transcript_file(cx)? else { return Ok(()) };
    // A `\u00` escape can spell the name in other bytes.
    scan_transcript(&path, |bytes| !has_bytes(bytes, b"\"Skill\"") && !has_bytes(bytes, b"\\u00"))
}

fn skill_scoped_limits(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_SKILL_SCOPED_LIMITS")?;
    let vars = input_vars(cx)?;
    if cx.s(&["hook_event_name"])? == "PreToolUse" {
        match cx.s(&["tool_name"])?.as_str() {
            "Bash" => {
                // The script fails on a command that is `true`.
                if matches!(cx.value(&["tool_input", "command"])?, Value::Bool(true))
                    || may_hit_a_shell_limit(&cx.s(&["tool_input", "command"])?)
                {
                    return fallback();
                }
            }
            "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => no_skill_call(cx)?,
            "AskUserQuestion" => {
                if cx.env("AGENTBREW_UNATTENDED")? == "1" || cx.env("CLAUDE_CODE_ENTRYPOINT")?.starts_with("sdk") {
                    no_skill_call(cx)?
                }
                if let Some(path) = transcript_file(cx)? {
                    if let Ok(bytes) = read_transcript(&path) {
                        let mut ledger = crate::live_ask::Ledger::default();
                        let complete = scan::lines(&bytes).enumerate().all(|(i, line)| {
                            crate::json::parse(line).and_then(|row| ledger.observe(i, &row)).is_some()
                        });
                        if complete {
                            live_reminder(cx, &vars, ledger, Some(cx.value(&["tool_input", "questions"])?))?;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    Ok(vars.allow("no active limit matched"))
}

/// Words that a command rule of `banned-items.tsv` needs, in lower case. The
/// last one is not a rule: the script reads a heredoc with more care.
const BANNED_WORDS: [&str; 13] = [
    "x.ai",
    "x.com",
    "twitter.com",
    "windsurf",
    "devin",
    "augment",
    "auggie",
    "lm-studio",
    "lmstudio",
    "mlx",
    "chrom",
    "osascript",
    "<<",
];

/// The ends of the paths that a config rule of `banned-items.tsv` reads.
const BANNED_CONFIGS: [&str; 7] =
    ["Agentfile.yaml", "Agentfile.yml", "opencode.json", "opencode.jsonc", "config.toml", ".mcp.json", "agents.yaml"];

fn banned_items(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_BANNED_ITEMS")?;
    let vars = input_vars(cx)?;
    if matches!(cx.value(&["tool_input"])?, Value::Object(_)) {
        match cx.s(&["tool_name"])?.as_str() {
            "Bash" => {
                let text = unquoted(&cx.s(&["tool_input", "command"])?).to_ascii_lowercase();
                let install = text.contains("agentbrew") && any_in(&text, &["add", "install"]);
                if install || any_in(&text, &BANNED_WORDS) {
                    return fallback();
                }
            }
            "Write" | "Edit" if ends_in(&cx.s(&["tool_input", "file_path"])?, &BANNED_CONFIGS) => return fallback(),
            _ => {}
        }
    }
    Ok(vars.allow("no banned item matched"))
}

fn closeout_before_stop(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_CLOSEOUT_BEFORE_STOP")?;
    let mut vars = input_vars(cx)?;
    vars.event = "Stop".to_string();
    let quiet = "no new closeout reminder";
    if cx.s(&["hook_event_name"])? != "Stop"
        || truthy(cx, &["stop_hook_active"])?
        || truthy(cx, &["agent_id"])?
        || truthy(cx, &["agent_transcript_path"])?
        || !(usable_session(&vars.session) && vars.session.len() <= 128)
    {
        return Ok(vars.allow(quiet));
    }
    // With no path, or a `~` path, the script decides.
    if !matches!(cx.value(&["transcript_path"])?, Value::Str(_)) {
        return fallback();
    }
    let path = cx.s(&["transcript_path"])?;
    if path.starts_with('~') {
        return fallback();
    }
    if path.split('/').any(|part| part == "subagents") || !is_file(&path) {
        return Ok(vars.allow(quiet));
    }
    // The script cannot map an empty file.
    if is_empty_file(&path) {
        return Ok(vars.bypass("closeout evidence unavailable"));
    }
    fallback()
}

/// Exits without a row for an event in which owner-text-warnings.py can find
/// nothing: a reply with no number holds no bare reference, and an edit with
/// none of these words adds no scope and no registry owner.
fn owner_text_warnings(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_OWNER_TEXT_WARNINGS")?;
    match cx.s(&["hook_event_name"])?.as_str() {
        "Stop" => match cx.value(&["last_assistant_message"])? {
            Value::Str(reply) if reply.chars().any(char::is_numeric) => fallback(),
            Value::Str(_) => Ok(silent()),
            _ => {
                let path = cx.s(&["transcript_path"])?;
                if path.is_empty() || is_empty_file(&path) {
                    return Ok(silent());
                }
                fallback()
            }
        },
        "PostToolUse" => {
            let key = match cx.s(&["tool_name"])?.as_str() {
                "Write" => "content",
                "Edit" => "new_string",
                _ => return Ok(silent()),
            };
            if !matches!(cx.value(&["tool_input"])?, Value::Object(_)) {
                return Ok(silent());
            }
            let new = cx.s(&["tool_input", key])?.to_ascii_lowercase();
            if any_in(&new, &["global", "singleton", "symbol"]) {
                return fallback();
            }
            Ok(silent())
        }
        _ => Ok(silent()),
    }
}

fn issue_work_machine_label(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_ISSUE_WORK_MACHINE_LABEL")?;
    let mut vars = input_vars(cx)?;
    vars.event = "PostToolUse".to_string();
    if cx.s(&["tool_name"])? != "Bash" {
        return Ok(vars.bypass("not Bash"));
    }
    let command = cx.s(&["tool_input", "command"])?;
    if command.contains("gh") && command.contains("issue") && any_in(&command, &["create", "new"]) {
        return fallback();
    }
    Ok(vars.allow("no issue create"))
}

fn gh_pr_body_file_shared_tmp(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_GH_PR_BODY_FILE_SHARED_TMP")?;
    let mut vars = input_vars(cx)?;
    let command = bash_command(cx, &mut vars, TOOL, "tool {} is not Bash", Some("no command"))?;
    if any_in(&command.replace("\\\n", ""), &["gh ", "gh\t"]) {
        return fallback();
    }
    Ok(vars.bypass("no gh command"))
}

fn judge_plain_language_stop(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_JUDGE_PLAIN_LANGUAGE_STOP")?;
    let mut vars = input_vars(cx)?;
    vars.event = cx.s(&["hook_event_name"])?;
    if cx.s(&["stop_hook_active"])? == "true" {
        return Ok(vars.bypass("stop_hook_active"));
    }
    let reply = cx.s(&["last_assistant_message"])?;
    if reply.is_empty() {
        let Some(path) = transcript_file(cx)? else { return Ok(vars.bypass("no transcript")) };
        if is_empty_file(&path) {
            return Ok(vars.bypass("no assistant text"));
        }
        return fallback();
    }
    // At most 25 words and three sentence ends give no sentence over 25 words
    // and no paragraph over four sentences.
    if reply.split_ascii_whitespace().count() <= 25 && reply.matches(['.', '!', '?']).count() <= 3 {
        return Ok(vars.bypass("sentence-length prefilter passed"));
    }
    fallback()
}

fn judge_ask_full_context(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_JUDGE_ASK_FULL_CONTEXT")?;
    let mut vars = input_vars(cx)?;
    vars.event = cx.s(&["hook_event_name"])?;
    vars.tool = cx.s(&["tool_name"])?;
    if vars.tool != "AskUserQuestion" {
        return Ok(vars.bypass("not AskUserQuestion"));
    }
    match cx.value(&["tool_input", "questions"])? {
        Value::Null => {}
        Value::Array(questions) if questions.is_empty() => {}
        _ => return fallback(),
    }
    Ok(vars.bypass("no questions"))
}

/// The `rules_targets` and `hook_targets` lists of generated-targets.sh.
const GENERATED_TARGETS: [&str; 14] = [
    ".claude/CLAUDE.md",
    ".augment/guidelines.md",
    ".codex/AGENTS.md",
    ".gemini/GEMINI.md",
    ".copilot/AGENTS.md",
    ".config/opencode/AGENTS.md",
    ".config/amp/AGENTS.md",
    ".config/goose/AGENTS.md",
    ".cline/AGENTS.md",
    ".roo/AGENTS.md",
    ".kilocode/AGENTS.md",
    ".firebender/AGENTS.md",
    ".claude/settings.json",
    ".codex/hooks.json",
];

fn generated_targets(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_GENERATED_TARGETS")?;
    let mut vars = input_vars(cx)?;
    vars.event = cx.s(&["hook_event_name"])?;
    vars.tool = cx.s(&["tool_name"])?;
    if !WRITE_EDIT.contains(&vars.tool.as_str()) {
        return Ok(vars.bypass(format!("tool {} is not Write|Edit", vars.tool)));
    }
    let mut path = cx.s(&["tool_input", "file_path"])?;
    if path.is_empty() {
        return Ok(vars.bypass("no file path"));
    }
    let home = cx.home()?;
    if let Some(rest) = path.strip_prefix("~/") {
        path = format!("{home}/{rest}");
    } else if !path.starts_with('/') {
        return Ok(vars.bypass("relative path is not a user-level target"));
    }
    if GENERATED_TARGETS.iter().any(|target| path == format!("{home}/{target}")) {
        return fallback();
    }
    Ok(vars.bypass(format!("{path} is not a generated target")))
}

fn pr_merge_review_record(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_PR_MERGE_REVIEW_RECORD")?;
    let vars = lowercase_input_vars(cx)?;
    if vars.event != "PreToolUse" || vars.tool != "Bash" {
        return Ok(vars.bypass("not a Bash pre-tool event"));
    }
    let screen = without(&cx.s(&["tool_input", "command"])?, &QUOTES);
    if seq(&screen, &["gh", "pr", "merge"]) || seq(&screen, &["gh", "api", "pulls/", "/merge"]) {
        return fallback();
    }
    Ok(vars.allow("no pull request merge to check"))
}

fn doc_hygiene(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_DOC_HYGIENE")?;
    let mut vars = input_vars(cx)?;
    vars.event = cx.s(&["hook_event_name"])?;
    vars.tool = cx.s(&["tool_name"])?;
    if !WRITE_EDIT.contains(&vars.tool.as_str()) {
        return Ok(vars.bypass(format!("tool {} is not Write|Edit", vars.tool)));
    }
    if cx.s(&["tool_input", "file_path"])?.ends_with(".md") {
        return fallback();
    }
    Ok(vars.bypass("not a markdown file"))
}

fn issue_assignee_claim(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_ISSUE_ASSIGNEE_CLAIM")?;
    let vars = input_vars(cx)?;
    if has_bytes(cx.raw, b"-assignee") {
        return fallback();
    }
    Ok(vars.allow("no assignee change"))
}

fn review_ask_reminder(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_REVIEW_ASK_REMINDER")?;
    let vars = input_vars(cx)?;
    if has_bytes(cx.raw, b"--add-reviewer") {
        return fallback();
    }
    Ok(vars.bypass("no reviewer flag"))
}

fn pr_merge_guard(cx: &Cx) -> Step<Decision> {
    cx.no_bypass("HOOK_BYPASS_PR_MERGE_GUARD")?;
    let mut vars = input_vars(cx)?;
    let event: Vec<u8> = cx.raw.iter().copied().filter(|b| !matches!(b, b'\'' | b'"' | b'\\')).collect();
    if !has_bytes(&event, b"gh") {
        return Ok(vars.allow("no gh command to check"));
    }
    vars.event = cx.s(&["hook_event_name"])?;
    vars.tool = cx.s(&["tool_name"])?;
    if vars.event != "PreToolUse" || vars.tool != "Bash" {
        return Ok(vars.bypass("not a Bash pre-tool event"));
    }
    let screen = without(&cx.s(&["tool_input", "command"])?, &QUOTES);
    let checked: [&[&str]; 4] =
        [&["gh", "pr", "merge"], &["gh", "api", "merge"], &["merge", "gh", "api"], &["gh", "pr", "comment"]];
    if checked.iter().any(|parts| seq(&screen, parts)) {
        return fallback();
    }
    Ok(vars.allow("no pull request merge or comment to check"))
}

// ── Registry ────────────────────────────────────────────────────────────────

macro_rules! front {
    ($id:literal, $run:ident) => {
        front!($id, $run, [], true)
    };
    ($id:literal, $run:ident, [$($lib:literal),*]) => {
        front!($id, $run, [$($lib),*], true)
    };
    ($id:literal, $run:ident, [$($lib:literal),*], $reads_stdin:literal) => {
        Front {
            id: $id,
            script: pin!("checks/", $id, ".sh"),
            libs: &[$(pin!("lib/", $lib)),*],
            reads_stdin: $reads_stdin,
            run: $run,
        }
    };
}

/// Every hook with a native front, sorted by id. A hook that is not here
/// always runs its script.
pub const FRONTS: &[Front] = &[
    front!("a-pr-is-not-ready", a_pr_is_not_ready, ["pr-command-target.py"]),
    front!("always-on-watch-stop", always_on_watch_stop, ["always-on-watch-stop.py"], false),
    front!("async-human-comms-blocks", async_human_comms_blocks),
    front!(
        "background-suite-fail-fast",
        background_suite_fail_fast,
        [
            "ci-watch-fail-fast.sh",
            "ci-watch-pr-rows.jq",
            "ci-watch-targets.py",
            "gh-pr-body-from-command.sh",
            "shell-code-only.pl",
            "test-suite.sh"
        ]
    ),
    front!("banned-items", banned_items, ["banned-items.py", "banned-items.tsv", "destructive-command.py"]),
    front!(
        "block-local-tests",
        block_local_tests,
        ["ci-watch-fail-fast.sh", "ci-watch-pr-rows.jq", "ci-watch-targets.py", "test-suite.sh"]
    ),
    front!("closeout-before-stop", closeout_before_stop, ["closeout-before-stop.py"]),
    front!("code-no-timestamps", code_no_timestamps),
    front!("comment-adjacency", comment_adjacency),
    front!("comment-brevity-in-tests", comment_brevity_in_tests),
    front!("comment-proportionality", comment_proportionality),
    front!("cross-team-code-batch", cross_team_code_batch, ["gh-pr-body-from-command.sh", "shell-code-only.pl"]),
    front!("detached-start-needs-watch", detached_start_needs_watch, ["detached-start.py"]),
    front!("doc-hygiene", doc_hygiene),
    front!("env-correct-urls", env_correct_urls, ["gh-pr-body-from-command.sh", "shell-code-only.pl"]),
    front!("gdoc-comment-preservation", gdoc_comment_preservation),
    front!("gdoc-surgical-edit-only", gdoc_surgical_edit_only),
    front!("generated-targets", generated_targets, ["generated-targets.jq"]),
    front!(
        "gh-pr-agent-artifacts-require-tests",
        gh_pr_agent_artifacts_require_tests,
        ["gh-pr-body-from-command.sh", "shell-code-only.pl"]
    ),
    front!(
        "gh-pr-body-attribution",
        gh_pr_body_attribution,
        ["gh-pr-body-from-command.sh", "shell-code-only.pl", "strip-agent-attribution.sh"]
    ),
    front!(
        "gh-pr-body-file-shared-tmp",
        gh_pr_body_file_shared_tmp,
        ["gh-pr-body-from-command.sh", "shell-code-only.pl"]
    ),
    front!(
        "gh-pr-body-no-review-response",
        gh_pr_body_no_review_response,
        ["gh-pr-body-from-command.sh", "shell-code-only.pl"]
    ),
    front!(
        "gh-pr-body-related-prs-not-first",
        gh_pr_body_related_prs_not_first,
        ["gh-pr-body-from-command.sh", "shell-code-only.pl"]
    ),
    front!("gh-pr-body-requires-docs", gh_pr_body_requires_docs, ["gh-pr-body-from-command.sh", "shell-code-only.pl"]),
    front!(
        "gh-pr-body-requires-rationale",
        gh_pr_body_requires_rationale,
        ["gh-pr-body-from-command.sh", "shell-code-only.pl"]
    ),
    front!(
        "gh-pr-body-requires-validation",
        gh_pr_body_requires_validation,
        ["gh-pr-body-from-command.sh", "shell-code-only.pl"]
    ),
    front!(
        "gh-pr-skill-requires-evals",
        gh_pr_skill_requires_evals,
        ["gh-pr-body-from-command.sh", "shell-code-only.pl"]
    ),
    front!(
        "git-strip-agent-attribution",
        git_strip_agent_attribution,
        ["git-staging.py", "strip-agent-attribution.sh"]
    ),
    front!("goal-contract-before-edit", goal_contract_before_edit),
    front!(
        "goal-judges-before-stop",
        goal_judges_before_stop,
        [
            "goal-bash-scope.pl",
            "goal-command.jq",
            "goal-judge-hosted.py",
            "goal-judge-hosted.sh",
            "goal-judge-path.awk",
            "goal-judge-prompt.sh",
            "goal-judge-verdicts.jq",
            "goal-overseer-prompt.sh",
            "goal-state.sh",
            "goal-transcript-state.pl"
        ]
    ),
    front!("goal-retro-before-stop", goal_retro_before_stop, ["background-launches.jq", "goal-command.jq"]),
    front!(
        "goal-set-loads-run-goal",
        goal_set_loads_run_goal,
        [
            "goal-bash-scope.pl",
            "goal-command.jq",
            "goal-judge-hosted.py",
            "goal-judge-hosted.sh",
            "goal-judge-path.awk",
            "goal-judge-prompt.sh",
            "goal-judge-verdicts.jq",
            "goal-overseer-prompt.sh",
            "goal-state.sh",
            "goal-transcript-state.pl"
        ]
    ),
    front!("goal-wait-needs-background", goal_wait_needs_background, ["background-launches.jq", "goal-command.jq"]),
    front!("issue-assignee-claim", issue_assignee_claim, ["issue-assignee-claim.py"]),
    front!("issue-work-machine-label", issue_work_machine_label, ["work-machine-label.sh"]),
    front!("jira-no-grandchildren", jira_no_grandchildren),
    front!("judge-ask-full-context", judge_ask_full_context, ["local-judge.sh", "local-judge.pl"]),
    front!(
        "judge-draft-as-user",
        judge_draft_as_user,
        ["draft-glossary.json", "draft-post-command.py", "local-judge.sh", "local-judge.pl"]
    ),
    front!(
        "judge-plain-language-stop",
        judge_plain_language_stop,
        ["local-judge.sh", "local-judge.pl", "plain-language-prefilter.pl"]
    ),
    front!(
        "manual-test-steps-start-at-app-url",
        manual_test_steps_start_at_app_url,
        ["gh-pr-body-from-command.sh", "shell-code-only.pl"]
    ),
    front!("next-task-open-work-first", next_task_open_work_first),
    front!("no-binary-screenshots", no_binary_screenshots, ["git-staging.py"]),
    front!("no-commit-no-verify", no_commit_no_verify, ["git-staging.py"]),
    front!("no-cross-workspace-publish", no_cross_workspace_publish, ["detached-start.py", "publish-policy.py"]),
    front!("no-destructive-commands", no_destructive_commands, ["destructive-command.py"]),
    front!("no-force-push-protected", no_force_push_protected, ["git-staging.py", "git"]),
    front!("no-git-add-all", no_git_add_all, ["git-staging.py"]),
    front!("no-home-crawl", no_home_crawl, ["no-home-crawl.py"]),
    front!("no-shell-xtrace", no_shell_xtrace),
    front!(
        "owner-review-pr-needs-ask",
        owner_review_pr_needs_ask,
        ["gh-pr-body-from-command.sh", "shell-code-only.pl"]
    ),
    front!("owner-text-warnings", owner_text_warnings, ["owner-text-warnings.py"]),
    front!("pending-internal-work-needs-ticket", pending_internal_work_needs_ticket),
    front!("perf-task-review", perf_task_review),
    front!(
        "poll-loop-hint",
        poll_loop_hint,
        ["ci-watch-fail-fast.sh", "ci-watch-pr-rows.jq", "ci-watch-targets.py", "shell-code-only.pl", "test-suite.sh"]
    ),
    front!(
        "pr-merge-guard",
        pr_merge_guard,
        ["pr-merge-guard.py", "merge-guard.py", "destructive-command.py", "pr-review.mjs", "risky-paths.tsv"]
    ),
    front!("pr-merge-preflight", pr_merge_preflight, ["pr-command-target.py"]),
    front!(
        "pr-merge-review-record",
        pr_merge_review_record,
        ["merge-guard.py", "destructive-command.py", "pr-review.mjs", "pr-merge-guard.py", "risky-paths.tsv"]
    ),
    front!("retry-failed-before-stop", retry_failed_before_stop, ["retry-failed-before-stop.jq", "transcript-rows.jq"]),
    front!("review-ask-reminder", review_ask_reminder, ["review_ask_event.py", "pr-command-target.py"]),
    front!("selectors-pure", selectors_pure),
    front!("skill-names-user-facing-verbs", skill_names_user_facing_verbs),
    front!("skill-scoped-limits", skill_scoped_limits, ["skill-scoped-limits.py", "shell-code-only.pl"]),
    front!("start-refused-caught", start_refused_caught),
    front!(
        "tasks-md-backend-guard",
        tasks_md_backend_guard,
        ["banned-items.py", "banned-items.tsv", "destructive-command.py"]
    ),
    front!("tasks-md-lint-on-edit", tasks_md_lint_on_edit),
    front!("tests-adapt-to-production", tests_adapt_to_production),
    front!(
        "verify-before-completion",
        verify_before_completion,
        [
            "ci-watch-fail-fast.sh",
            "ci-watch-pr-rows.jq",
            "ci-watch-targets.py",
            "transcript-rows.jq",
            "verification-results.jq"
        ]
    ),
];

pub fn find(id: &str) -> Option<&'static Front> {
    FRONTS.iter().find(|front| front.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;
    include!("live_ask_tests.rs");

    #[test]
    fn the_state_file_name_is_the_one_of_cksum() {
        assert_eq!(cksum_name(b""), "4294967295-0");
        assert_eq!(cksum_name(b"123456789"), "930766865-9");
    }
    use crate::bench::json_str;
    use std::collections::HashMap;
    use std::ffi::OsString;

    /// A date that the timestamp hook reads as one. It is built in parts so
    /// that the same hook accepts this file.
    const DAY: &str = concat!("20", "26-05-27");

    /// Runs one front on an event with the given environment.
    fn decide(id: &str, env: &[(&str, &str)], event: &str) -> Step<Decision> {
        let mut map: HashMap<String, OsString> =
            env.iter().map(|(name, value)| ((*name).to_string(), OsString::from(value))).collect();
        map.entry("HOME".to_string()).or_insert_with(|| OsString::from("/nonexistent-home"));
        let env = move |name: &str| map.get(name).cloned();
        let front = find(id).unwrap_or_else(|| panic!("no front for {id}"));
        match (front.run)(&Cx::new(&env, event.as_bytes())) {
            Err(Stop::Done(decision)) => Ok(decision),
            other => other,
        }
    }

    fn bash(command: &str) -> String {
        let command = json_str(command);
        format!(
            r#"{{"session_id":"s-1","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{{"command":{command}}}}}"#
        )
    }

    fn write(path: &str, content: &str) -> String {
        let (path, content) = (json_str(path), json_str(content));
        format!(
            r#"{{"session_id":"s-1","hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{{"file_path":{path},"content":{content}}}}}"#
        )
    }

    /// The reason of a native verdict, or None when the script must decide.
    fn reason(id: &str, event: &str) -> Option<String> {
        decide(id, &[], event).ok().map(|decision| decision.reason)
    }

    #[test]
    fn ids_are_unique_and_sorted() {
        let ids: Vec<&str> = FRONTS.iter().map(|front| front.id).collect();
        let mut sorted = ids.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(ids, sorted);
    }

    #[test]
    fn a_harmless_command_is_decided_with_the_scripts_reason() {
        let event = bash("git status");
        for (id, want) in [
            ("no-git-add-all", "no add-all pattern detected"),
            ("no-commit-no-verify", "no commit hook skip detected"),
            ("no-force-push-protected", "no force-push flag detected"),
            ("git-strip-agent-attribution", "not git commit"),
            ("no-shell-xtrace", "no shell tracing"),
            ("detached-start-needs-watch", "no detach"),
            ("background-suite-fail-fast", "foreground"),
            ("gh-pr-body-requires-docs", "not gh pr create/edit"),
            ("gh-pr-body-attribution", "not gh pr/issue body command"),
            ("cross-team-code-batch", "not gh pr create"),
            ("no-binary-screenshots", "not git add"),
            ("poll-loop-hint", "no sleep"),
            ("pr-merge-preflight", "no pull request merge to check"),
            ("no-destructive-commands", "no guarded command to check"),
            ("no-home-crawl", "no search command"),
            ("no-cross-workspace-publish", "no publishing command"),
            ("start-refused-caught", "not a start"),
        ] {
            assert_eq!(reason(id, &event).as_deref(), Some(want), "{id}");
        }
    }

    #[test]
    fn a_command_the_script_may_stop_always_reaches_the_script() {
        for (id, command) in [
            ("no-git-add-all", "git add -A"),
            ("no-git-add-all", "git a\"d\"d ."),
            ("no-git-add-all", "git ad\\\nd ."),
            ("no-git-add-all", "git commit -am x"),
            ("no-commit-no-verify", "git commit --no-verify -m x"),
            ("no-commit-no-verify", "git 'com'mit -n"),
            ("no-force-push-protected", "git push --force origin main"),
            ("no-force-push-protected", "git push -f origin main"),
            ("no-force-push-protected", "git push origin +HEAD:main"),
            ("no-force-push-protected", "git -C repo push -uf origin main"),
            ("git-strip-agent-attribution", "git commit -m x"),
            ("no-shell-xtrace", "bash -x run.sh"),
            ("no-shell-xtrace", "set -x"),
            ("no-shell-xtrace", "set -o xtrace"),
            ("no-shell-xtrace", "cat <<EOF\nx\nEOF"),
            ("detached-start-needs-watch", "sleep 5 &"),
            ("detached-start-needs-watch", "nohup server"),
            ("detached-start-needs-watch", "no\\hup server"),
            ("detached-start-needs-watch", "no''hup server"),
            ("background-suite-fail-fast", "gh run watch 1"),
            ("background-suite-fail-fast", "gh pr checks 5 --watch"),
            ("background-suite-fail-fast", "gh -R o/r pr checks 5 --watch"),
            ("gh-pr-body-requires-docs", "gh pr create --body x"),
            ("gh-pr-body-requires-docs", "cd x && gh  pr edit 5"),
            ("gh-pr-body-requires-docs", "gh\tpr create"),
            ("gh-pr-body-requires-docs", "gh -R o/r pr create --body x"),
            ("gh-pr-body-requires-docs", "gh --repo=o/r pr edit 5 --body y"),
            ("gh-pr-body-attribution", "gh issue comment 5 --body x"),
            ("cross-team-code-batch", "gh pr create --title x"),
            ("cross-team-code-batch", "gh --repo=o/r pr create --title x"),
            ("no-binary-screenshots", "git add shot.png"),
            ("poll-loop-hint", "until gh run view; do sleep 5; done"),
            ("poll-loop-hint", "for i in 1 2; do sleep 60; done"),
            ("poll-loop-hint", "sleep 600; gh pr checks 1"),
            ("pr-merge-preflight", "gh pr merge 5"),
            ("pr-merge-preflight", "gh -R github.com/o/r pr merge 5"),
            ("pr-merge-preflight", "g\\h p'r' merge"),
            ("no-destructive-commands", "rm -rf build"),
            ("no-destructive-commands", "rm -v -f build"),
            ("no-destructive-commands", "git stash drop"),
            ("no-destructive-commands", "gh repo delete x"),
            ("no-destructive-commands", "npm publish"),
            ("no-destructive-commands", "gh pr merge 5 --admin"),
            ("no-home-crawl", "rg needle ~"),
            ("no-home-crawl", "cd x && find . -name y"),
            ("no-home-crawl", "'fd' x"),
            ("no-cross-workspace-publish", "git push origin x"),
            ("no-cross-workspace-publish", "git -c push.default=current push upstream"),
            ("no-cross-workspace-publish", "git --no-pager push upstream x"),
            ("no-cross-workspace-publish", "command git push upstream x"),
            ("no-cross-workspace-publish", "env GIT_TERMINAL_PROMPT=0 /usr/bin/git push upstream x"),
            ("no-cross-workspace-publish", "gh pr create"),
            ("no-cross-workspace-publish", "gh -R other/app pr create"),
            ("no-cross-workspace-publish", "'gh' --repo=other/app pr create"),
            ("no-cross-workspace-publish", "gh repo fork"),
            ("no-cross-workspace-publish", "gh --help=false repo fork other/app"),
            ("start-refused-caught", "bin/server start"),
            ("start-refused-caught", "nohup x"),
            ("start-refused-caught", "x &"),
            ("start-refused-caught", "x & ; y"),
        ] {
            assert_eq!(decide(id, &[], &bash(command)), Err(Stop::Fallback), "{id}: {command}");
        }
    }

    #[test]
    fn text_that_a_locale_could_read_differently_reaches_the_script() {
        for command in ["git status \u{a0}", "git status\r", "echo caf\u{e9}"] {
            assert_eq!(decide("no-git-add-all", &[], &bash(command)), Err(Stop::Fallback), "{command:?}");
        }
        assert_eq!(decide("no-git-add-all", &[], "not json"), Err(Stop::Fallback));
        assert_eq!(decide("no-git-add-all", &[], r#"{"tool_name":7}"#), Err(Stop::Fallback));
    }

    #[test]
    fn a_bypass_switch_reaches_the_script() {
        let event = bash("git status");
        for id in ["no-git-add-all", "no-destructive-commands", "pr-merge-preflight", "tasks-md-lint-on-edit"] {
            let switch = format!("HOOK_BYPASS_{}", id.replace('-', "_").to_uppercase());
            assert_eq!(decide(id, &[(&switch, "1")], &event), Err(Stop::Fallback), "{id}");
        }
        let env = [("MINSKY_PIPELINE", "1")];
        assert_eq!(decide("git-strip-agent-attribution", &env, &event), Err(Stop::Fallback));
    }

    #[test]
    fn the_row_holds_what_the_script_has_set() {
        let event = bash("git status");
        let row = |id: &str| {
            let decision = decide(id, &[], &event).unwrap();
            (decision.decision, decision.tool, decision.event, decision.session)
        };
        let text = |a: &str, b: &str, c: &str| (a.to_string(), b.to_string(), c.to_string());
        let (tool, event_name, session) = text("Bash", "PreToolUse", "s-1");
        assert_eq!(row("no-git-add-all"), ("allow", tool.clone(), event_name.clone(), session.clone()));
        assert_eq!(row("gh-pr-body-requires-docs"), ("bypass", tool.clone(), String::new(), session.clone()));
        assert_eq!(row("no-shell-xtrace"), ("allow", String::new(), String::new(), session));
        assert_eq!(row("no-destructive-commands"), ("allow", tool, event_name, String::new()));
    }

    #[test]
    fn another_tool_gets_the_scripts_bypass() {
        let event = r#"{"hook_event_name":"PreToolUse","tool_name":"Read","tool_input":{}}"#;
        assert_eq!(reason("no-git-add-all", event).as_deref(), Some("tool Read is not Bash"));
        assert_eq!(reason("no-shell-xtrace", event).as_deref(), Some("not Bash"));
        assert_eq!(reason("no-destructive-commands", event).as_deref(), Some("tool is not Bash"));
        assert_eq!(reason("pr-merge-preflight", event).as_deref(), Some("not a Bash pre-tool event"));
        assert_eq!(reason("no-home-crawl", event).as_deref(), Some("tool Read is not Bash, Grep, or Glob"));
        assert_eq!(reason("code-no-timestamps", event).as_deref(), Some("tool Read is not Write|Edit"));
        assert_eq!(reason("comment-proportionality", event).as_deref(), Some("tool Read is not Write"));
        assert_eq!(reason("async-human-comms-blocks", event).as_deref(), Some("tool Read (always allowed)"));
        assert_eq!(reason("goal-contract-before-edit", event).as_deref(), Some("not a file edit"));
        assert_eq!(reason("tasks-md-backend-guard", event).as_deref(), Some("outside task file edit events"));
        let grep = r#"{"tool_name":"Grep","tool_input":{"path":"~"}}"#;
        assert_eq!(decide("no-home-crawl", &[], grep), Err(Stop::Fallback));
    }

    #[test]
    fn task_backend_guard_only_delegates_possible_task_issue_commands() {
        let pr = r#"{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"gh pr view 42"}}"#;
        assert_eq!(reason("tasks-md-backend-guard", pr).as_deref(), Some("outside task file edit events"));
        let task = r#"{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"gh issue create -l TASKS.md"}}"#;
        assert_eq!(decide("tasks-md-backend-guard", &[], task), Err(Stop::Fallback));
    }

    #[test]
    fn no_binary_screenshots_splits_its_three_lines_as_the_script_does() {
        // An empty command leaves two lines, so the tool name is read as the command.
        let empty = r#"{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":""}}"#;
        assert_eq!(reason("no-binary-screenshots", empty).as_deref(), Some("not git add"));
        let only_event = r#"{"hook_event_name":"PreToolUse"}"#;
        assert_eq!(reason("no-binary-screenshots", only_event).as_deref(), Some("tool PreToolUse is not Bash"));
        assert_eq!(reason("no-binary-screenshots", "{}").as_deref(), Some("tool  is not Bash"));
        let two_lines = r#"{"hook_event_name":"Pre\n","tool_name":"Bash","tool_input":{"command":"ls"}}"#;
        assert_eq!(decide("no-binary-screenshots", &[], two_lines), Err(Stop::Fallback));
    }

    #[test]
    fn write_hooks_follow_the_file_and_the_text() {
        let code = write("/w/src/example.ts", "export const example = 1;\n");
        assert_eq!(reason("code-no-timestamps", &code).as_deref(), Some("no timestamps in content"));
        assert_eq!(reason("comment-adjacency", &code).as_deref(), Some("no orphaned comment pattern detected"));
        assert_eq!(reason("comment-brevity-in-tests", &code).as_deref(), Some("/w/src/example.ts not a test file"));
        assert_eq!(reason("comment-proportionality", &code).as_deref(), Some("file too small (1 nonblank lines)"));
        assert_eq!(
            reason("tests-adapt-to-production", &code).as_deref(),
            Some("no test-accommodation wrappers in diff")
        );
        let no_marks = format!("no {} in diff", PENDING_MARKS.join("/"));
        assert_eq!(reason("pending-internal-work-needs-ticket", &code), Some(no_marks));
        assert_eq!(reason("selectors-pure", &code).as_deref(), Some("not a selector file"));
        assert_eq!(reason("skill-names-user-facing-verbs", &code).as_deref(), Some("/w/src/example.ts not a SKILL.md"));

        let doc = write("/w/README.md", &format!("# {DAY}\n"));
        assert_eq!(reason("code-no-timestamps", &doc).as_deref(), Some("file /w/README.md legitimately tracks dates"));
        let mdx = write("/w/docs/release.mdx", &format!("{{/* {DAY} */}}\n"));
        assert_eq!(
            reason("code-no-timestamps", &mdx).as_deref(),
            Some("file /w/docs/release.mdx legitimately tracks dates")
        );
        for path in ["/w/src/a.test.ts", "/w/revamp/tests/a.bats", "/w/x.bats", "/w/pkg/a_test.go", "/w/fixtures/a.ts"]
        {
            let dated = write(path, &format!("// {DAY} fixture\n"));
            let expected = format!("file {path} is a test or fixture");
            assert_eq!(reason("code-no-timestamps", &dated), Some(expected), "{path}");
        }
        let latest = write("/w/src/latest.ts", &format!("// {DAY} fix\n"));
        assert_eq!(decide("code-no-timestamps", &[], &latest), Err(Stop::Fallback));
        assert_eq!(reason("comment-adjacency", &doc).as_deref(), Some("/w/README.md out of scope"));
        assert_eq!(reason("tests-adapt-to-production", &doc).as_deref(), Some("/w/README.md not a code file"));
        assert_eq!(
            reason("pending-internal-work-needs-ticket", &doc).as_deref(),
            Some("/w/README.md out of scope (test/docs/config)")
        );

        let test = write("/w/src/a.test.ts", "it('x', () => {});\n");
        assert_eq!(reason("selectors-pure", &test).as_deref(), Some("test file \u{2014} mocking allowed"));
        let selector_test = write("/w/src/selectors/__tests__/a.ts", "fetch('/x');\n");
        assert_eq!(reason("selectors-pure", &selector_test).as_deref(), Some("test file \u{2014} mocking allowed"));
        assert_eq!(
            reason("tests-adapt-to-production", &test).as_deref(),
            Some("/w/src/a.test.ts is a test file (out of scope)")
        );
        assert_eq!(decide("comment-brevity-in-tests", &[], &test), Err(Stop::Fallback));

        let empty = write("/w/src/a.ts", "");
        assert_eq!(reason("code-no-timestamps", &empty).as_deref(), Some("no content to check"));
        assert_eq!(reason("comment-adjacency", &empty).as_deref(), Some("no content"));
    }

    #[test]
    fn write_hooks_send_a_possible_finding_to_the_script() {
        let wrapper = concat!("export function reset", "ForTest() {}");
        let mark = format!("// {} later", PENDING_MARKS[0]);
        for (id, path, content) in [
            ("comment-adjacency", "/w/a.ts", "// about a\n\nconst a = 1;"),
            ("comment-adjacency", "/w/a.ts", "\nexport const a = 1;"),
            ("tests-adapt-to-production", "/w/a.ts", wrapper),
            ("pending-internal-work-needs-ticket", "/w/a.ts", mark.as_str()),
            ("selectors-pure", "/w/a.selector.ts", "Date.now()"),
            ("selectors-pure", "/w/src/userSelectors.js", "new Date()"),
            ("skill-names-user-facing-verbs", "/w/skills/x/SKILL.md", "name: x"),
            ("tasks-md-backend-guard", "/w/TASKS.md", "- [ ] x"),
        ] {
            assert_eq!(decide(id, &[], &write(path, content)), Err(Stop::Fallback), "{id}: {content:?}");
        }
        for content in [format!("// {DAY} added\nconst a = 1;"), format!("x = 1  #\t{DAY}"), format!("/* {DAY} */")] {
            assert_eq!(
                decide("code-no-timestamps", &[], &write("/w/a.ts", &content)),
                Err(Stop::Fallback),
                "{content:?}"
            );
        }
        let long = "const a = 1;\n".repeat(20);
        assert_eq!(decide("comment-proportionality", &[], &write("/w/a.ts", &long)), Err(Stop::Fallback));
    }

    #[test]
    fn dated_comments_and_orphaned_comments_match_the_scripts_patterns() {
        assert!(has_a_dated_comment(&format!("// {DAY} x")));
        assert!(has_a_dated_comment(concat!("code(); #   20", "99-19-39")));
        assert!(has_a_dated_comment(&format!(" * {DAY}")));
        assert!(has_a_dated_comment(&format!("//{DAY}")));
        assert!(has_a_dated_comment(&format!("  // Last updated {DAY} by the agent")));
        assert!(has_a_dated_comment(&format!("const z = 1; // As of {DAY} the API")));
        assert!(!has_a_dated_comment(concat!("// 20", "19-05-27")));
        assert!(!has_a_dated_comment(&format!("const d = '{DAY}';")));
        assert!(!has_a_dated_comment(concat!("// 20", "26-25-27")));
        assert!(has_an_orphaned_comment("# note\n\nfunction f() {}"));
        assert!(!has_an_orphaned_comment("# note\nfunction f() {}"));
        assert!(!has_an_orphaned_comment("# note\n\n\nfunction f() {}"));
        assert!(!has_an_orphaned_comment("# note\n\nreturn 1"));
        assert!(!has_an_orphaned_comment("x = 1\n\nconst a = 1;"));
    }

    #[test]
    fn prompt_hooks_follow_the_first_words() {
        let prompt = |text: &str| format!(r#"{{"session_id":"s-1","prompt":{}}}"#, json_str(text));
        assert_eq!(
            reason("next-task-open-work-first", &prompt("Summarize the README.")).as_deref(),
            Some("not a next-task prompt")
        );
        assert_eq!(
            reason("next-task-open-work-first", &prompt("next-tasks")).as_deref(),
            Some("not a next-task prompt")
        );
        for ask in ["/next-task", " \n/Next-Task now", "next task please", "NEXT-TASK"] {
            assert_eq!(decide("next-task-open-work-first", &[], &prompt(ask)), Err(Stop::Fallback), "{ask:?}");
        }
        assert_eq!(reason("goal-set-loads-run-goal", &prompt("hello")).as_deref(), Some("not a goal prompt"));
        assert_eq!(reason("goal-set-loads-run-goal", &prompt("/goals")).as_deref(), Some("not a goal prompt"));
        assert_eq!(reason("goal-set-loads-run-goal", &prompt("  /goal\n")).as_deref(), Some("goal status check"));
        for ask in ["/goal ship it", "/goal\tx", "/goal\nx"] {
            assert_eq!(decide("goal-set-loads-run-goal", &[], &prompt(ask)), Err(Stop::Fallback), "{ask:?}");
        }
    }

    #[test]
    fn stop_hooks_leave_early_without_goal_or_transcript() {
        let stop = r#"{"session_id":"s-1","hook_event_name":"Stop","transcript_path":"/nonexistent/t.jsonl","stop_hook_active":false}"#;
        assert_eq!(reason("goal-retro-before-stop", stop).as_deref(), Some("no active goal contract"));
        assert_eq!(reason("goal-wait-needs-background", stop).as_deref(), Some("no active goal contract"));
        assert_eq!(reason("goal-judges-before-stop", stop).as_deref(), Some("no active goal contract"));
        assert_eq!(reason("retry-failed-before-stop", stop).as_deref(), Some("no transcript"));
        assert_eq!(reason("owner-review-pr-needs-ask", stop).as_deref(), Some("no transcript"));
        assert_eq!(reason("a-pr-is-not-ready", stop).as_deref(), Some("no transcript path (best-effort)"));
        assert_eq!(reason("verify-before-completion", stop).as_deref(), Some("no transcript path (best-effort)"));
        assert_eq!(reason("perf-task-review", stop).as_deref(), Some("agent-perf.mjs not deployed"));
        assert_eq!(reason("always-on-watch-stop", stop).as_deref(), Some("not enrolled"));

        let odd = r#"{"session_id":"a b","hook_event_name":"PreToolUse"}"#;
        assert_eq!(reason("goal-retro-before-stop", odd).as_deref(), Some("no usable session id"));
        assert_eq!(reason("a-pr-is-not-ready", odd).as_deref(), Some("not a Stop event"));
        let active = r#"{"session_id":"s-1","stop_hook_active":true}"#;
        assert_eq!(reason("retry-failed-before-stop", active).as_deref(), Some("stop_hook_active"));
        assert_eq!(reason("perf-task-review", "{}").as_deref(), Some("no session_id"));

        let enrolled = [("ALWAYS_ON_DIR", "/d"), ("ALWAYS_ON_PROJECTS", "p")];
        assert_eq!(decide("always-on-watch-stop", &enrolled, ""), Err(Stop::Fallback));
        let home = std::env::temp_dir().join(format!("watch-front-{}", std::process::id()));
        fs::create_dir_all(home.join(".config/agentbrew")).unwrap();
        fs::write(home.join(".config/agentbrew/always-on-watch.json"), "{}").unwrap();
        let from_file = [("HOME", home.to_str().unwrap())];
        assert_eq!(decide("always-on-watch-stop", &from_file, ""), Err(Stop::Fallback));
        fs::remove_dir_all(home).unwrap();
        let off = [("ALWAYS_ON_STOP_GUARD", "off")];
        assert_eq!(decide("always-on-watch-stop", &off, "").unwrap().reason, "disabled");
    }

    #[test]
    fn mcp_hooks_follow_the_tool_name() {
        let call = |tool: &str, input: &str| {
            format!(r#"{{"hook_event_name":"PreToolUse","tool_name":"{tool}","tool_input":{input}}}"#)
        };
        let read = call("mcp__drive__getDoc", "{}");
        assert_eq!(
            reason("gdoc-surgical-edit-only", &read).as_deref(),
            Some("mcp__drive__getDoc is not a write/update operation")
        );
        assert_eq!(
            reason("gdoc-comment-preservation", &read).as_deref(),
            Some("tool mcp__drive__getDoc doesn't modify comments")
        );
        let other = call("Bash", "{}");
        assert_eq!(
            reason("gdoc-surgical-edit-only", &other).as_deref(),
            Some("tool Bash is not a google-drive MCP call")
        );
        assert_eq!(
            reason("jira-no-grandchildren", &other).as_deref(),
            Some("tool Bash is not a jira create-issue MCP call")
        );
        for tool in ["mcp__drive__batchUpdate", "mcp__drive__resolveComment", "mcp__drive__REPLACETEXT"] {
            assert_eq!(decide("gdoc-comment-preservation", &[], &call(tool, "{}")), Err(Stop::Fallback), "{tool}");
        }
        assert_eq!(decide("gdoc-surgical-edit-only", &[], &call("mcp__drive__updateDoc", "{}")), Err(Stop::Fallback));
        let alone = call("mcp__jira-mcp__create_issue", r#"{"issueType":"Sub-task"}"#);
        assert_eq!(
            reason("jira-no-grandchildren", &alone).as_deref(),
            Some("no parent specified (standalone or attached via different field)")
        );
        let child = call("mcp__jira-mcp__create_issue", r#"{"parent_key":"PROJ-1"}"#);
        assert_eq!(decide("jira-no-grandchildren", &[], &child), Err(Stop::Fallback));
    }

    #[test]
    fn block_local_tests_is_silent_or_steps_aside() {
        let quiet = decide("block-local-tests", &[], &bash("git status")).unwrap();
        assert!(!quiet.log);
        assert_eq!(decide("block-local-tests", &[], &bash("npx vitest run")), Err(Stop::Fallback));
        assert_eq!(decide("block-local-tests", &[], &bash("npm run verify")), Err(Stop::Fallback));
        assert_eq!(decide("block-local-tests", &[], &bash("npm run checkup")), Err(Stop::Fallback));
        for command in ["npm t", "pnpm t", "yarn t", "jest", "bats suite.bats"] {
            assert_eq!(decide("block-local-tests", &[], &bash(command)), Err(Stop::Fallback));
        }
        let allowed =
            decide("block-local-tests", &[("AGENTBREW_ALLOW_LOCAL_TESTS", "1")], &bash("npx vitest run")).unwrap();
        assert!(!allowed.log);
    }

    #[test]
    fn judge_draft_as_user_bypasses_non_posts_and_steps_aside_for_posts() {
        assert_eq!(reason("judge-draft-as-user", &bash("git status")).as_deref(), Some("not a post-as-user command"));
        assert_eq!(
            reason("judge-draft-as-user", &bash("gh pr create --draft")).as_deref(),
            Some("not a post-as-user command")
        );
        assert_eq!(decide("judge-draft-as-user", &[], &bash("gh pr view 5 --json comments")), Err(Stop::Fallback));
        for command in [
            "gh pr comment 1 --body 'hi'",
            "gh issue comment 2 -b 'hi'",
            "gh pr review 3 --approve",
            "slack send --text 'hi'",
            "chat draft --text hello",
        ] {
            assert_eq!(decide("judge-draft-as-user", &[], &bash(command)), Err(Stop::Fallback), "{command}");
        }
        for sep in ["\n", ";", "&&", "||", "|"] {
            let command = format!("cd work{sep}chat send -m review");
            assert_eq!(decide("judge-draft-as-user", &[], &bash(&command)), Err(Stop::Fallback), "{command}");
        }
        let bypassed =
            decide("judge-draft-as-user", &[("HOOK_BYPASS_JUDGE_DRAFT_AS_USER", "1")], &bash("gh pr comment 1"));
        assert_eq!(bypassed, Err(Stop::Fallback));
        let mcp_read = r#"{"session_id":"s-1","hook_event_name":"PreToolUse","tool_name":"mcp__memory__memory_search","tool_input":{"query":"x"}}"#;
        assert_eq!(decide("judge-draft-as-user", &[], mcp_read), Err(Stop::Fallback));
        let mcp_post = r#"{"session_id":"s-1","hook_event_name":"PreToolUse","tool_name":"mcp__slack__send_message","tool_input":{"text":"hi"}}"#;
        assert_eq!(decide("judge-draft-as-user", &[], mcp_post), Err(Stop::Fallback));
    }

    #[test]
    fn a_quiet_event_of_a_later_hook_is_decided() {
        let event = bash("git status");
        for (id, want) in [
            ("banned-items", "no banned item matched"),
            ("gh-pr-body-file-shared-tmp", "no gh command"),
            ("issue-assignee-claim", "no assignee change"),
            ("issue-work-machine-label", "no issue create"),
            ("pr-merge-guard", "no gh command to check"),
            ("pr-merge-review-record", "no pull request merge to check"),
            ("review-ask-reminder", "no reviewer flag"),
            ("skill-scoped-limits", "no active limit matched"),
        ] {
            assert_eq!(reason(id, &event).as_deref(), Some(want), "{id}");
        }
        let code = write("/w/src/example.ts", "export const example = 1;\n");
        assert_eq!(reason("generated-targets", &code).as_deref(), Some("/w/src/example.ts is not a generated target"));
        assert_eq!(reason("doc-hygiene", &code).as_deref(), Some("not a markdown file"));
        assert_eq!(reason("skill-scoped-limits", &code).as_deref(), Some("no active limit matched"));
        assert_eq!(reason("banned-items", &code).as_deref(), Some("no banned item matched"));
        let ask = r#"{"hook_event_name":"PreToolUse","tool_name":"AskUserQuestion","tool_input":{}}"#;
        assert_eq!(reason("judge-ask-full-context", ask).as_deref(), Some("no questions"));
        let short = r#"{"hook_event_name":"Stop","last_assistant_message":"Done. All is green."}"#;
        assert_eq!(reason("judge-plain-language-stop", short).as_deref(), Some("sentence-length prefilter passed"));
        assert!(!decide("owner-text-warnings", &[], short).unwrap().log);
        let subagent = r#"{"session_id":"s-1","hook_event_name":"Stop","agent_id":"a"}"#;
        assert_eq!(reason("closeout-before-stop", subagent).as_deref(), Some("no new closeout reminder"));
    }

    #[test]
    fn an_event_a_later_hook_may_act_on_reaches_the_script() {
        for (id, command) in [
            ("banned-items", "curl https://api.x.ai/v1"),
            ("banned-items", "osa''script -e 'activate'"),
            ("banned-items", "open -a 'Google Chrome'"),
            ("banned-items", "agentbrew add skill --git x"),
            ("gh-pr-body-file-shared-tmp", "gh pr create -F /tmp/body"),
            ("issue-assignee-claim", "gh issue edit 5 --add-assignee @me"),
            ("issue-work-machine-label", "gh issue create -t x"),
            ("pr-merge-guard", "gh pr merge 5"),
            ("pr-merge-guard", "g\\h pr comment 5 -b x"),
            ("pr-merge-guard", "gh api -X PUT repos/o/r/pulls/5/merge"),
            ("pr-merge-review-record", "gh api repos/o/r/pulls/5/merge"),
            ("review-ask-reminder", "gh pr edit 5 --add-reviewer x"),
            ("skill-scoped-limits", "tsc --wat\\\nch"),
            ("skill-scoped-limits", "env 2>&1"),
            ("skill-scoped-limits", "echo \"$API_KEY\""),
            ("skill-scoped-limits", "gh auth  token"),
            ("skill-scoped-limits", "uv pip install x"),
        ] {
            assert_eq!(decide(id, &[], &bash(command)), Err(Stop::Fallback), "{id}: {command}");
        }
        for (id, path) in [
            ("banned-items", "/w/.mcp.json"),
            ("doc-hygiene", "/w/README.md"),
            ("generated-targets", "~/.claude/CLAUDE.md"),
        ] {
            assert_eq!(decide(id, &[], &write(path, "x")), Err(Stop::Fallback), "{id}: {path}");
        }
        let post = write("/w/a.ts", "const singleton = 1;").replace("PreToolUse", "PostToolUse");
        assert_eq!(decide("owner-text-warnings", &[], &post), Err(Stop::Fallback));
        let numbered = r#"{"hook_event_name":"Stop","last_assistant_message":"Fixed 12."}"#;
        assert_eq!(decide("owner-text-warnings", &[], numbered), Err(Stop::Fallback));
        let ask = r#"{"tool_name":"AskUserQuestion","tool_input":{"questions":[{}]}}"#;
        assert_eq!(decide("judge-ask-full-context", &[], ask), Err(Stop::Fallback));
    }

    #[test]
    fn the_command_helpers_match_their_patterns() {
        assert!(gh_then("gh pr create", &["pr"]));
        assert!(gh_then("x; gh \n pr", &["pr"]));
        assert!(gh_then("gh -R o/r pr create", &["pr"]));
        assert!(gh_then("gh --repo=o/r pr create", &["pr"]));
        assert!(!gh_then("ghpr create", &["pr"]));
        assert!(!gh_then("gh issue list", &["pr"]));
        assert!(!gh_then("high risk", &["pr"]));
        assert!(seq("a gh b pr c merge", &["gh", "pr", "merge"]));
        assert!(!seq("merge pr gh", &["gh", "pr", "merge"]));
        assert!(names_a_search("grep x"));
        assert!(names_a_search("a | rg"));
        assert!(names_a_search("\"find\" ."));
        assert!(!names_a_search("git status"));
        assert!(!names_a_search("my-grep x"));
        assert!(!names_a_search("finder"));
        assert!(names_a_start("x &"));
        assert!(names_a_start("x &;"));
        assert!(names_a_start("npm run build"));
        assert!(!names_a_start("x && y"));
        assert!(!names_a_start("restart"));
        assert!(!names_a_start("run"));
        assert!(starts_with_a_read("  git log -1"));
        assert!(!starts_with_a_read("gitlog"));
        assert!(names_a_guarded_command("rm -rf x"));
        assert!(names_a_guarded_command("rm x -y f"));
        assert!(!names_a_guarded_command("rm x"));
        assert!(!names_a_guarded_command("git status"));
    }
}
