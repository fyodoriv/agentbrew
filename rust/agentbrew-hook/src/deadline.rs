//! The runner's own time limit. An agent ignores a hook that passes its limit
//! and runs the tool call without a check, so the runner must end first.
//!
//! The limit is the `timeout` of this command in Claude Code's settings. The
//! runner stops before it: it kills the hook's process group and, for a guard,
//! exits 2. Only a `PreToolUse` command has a deadline: a late hook there lets
//! the tool call run unchecked. Every other command runs as before.
//! Contract: docs/hook-protocol.md "Late hooks".

use crate::json::{self, Value};
use crate::{bench, native};
use std::env;
use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::PathBuf;
use std::process::{Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

/// The dispatcher writes the id of the check it runs to this file.
const PROGRESS_ENV: &str = "AGENTBREW_HOOK_PROGRESS";

/// The limit Claude Code gives a command hook that sets none.
const DEFAULT_LIMIT: f64 = 600.0;

/// The most time kept between the runner's deadline and the agent's limit.
const MARGIN: Duration = Duration::from_secs(10);

const SIGHUP: i32 = 1;
const SIGINT: i32 = 2;
const SIGKILL: i32 = 9;
const SIGTERM: i32 = 15;

extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
    fn signal(signum: i32, handler: usize) -> usize;
    fn _exit(status: i32) -> !;
}

/// The process group of the running hook, for the signal handler.
static GROUP: AtomicI32 = AtomicI32::new(0);

/// The hook has its own process group, so a signal to the runner goes on to it.
extern "C" fn pass_on(signum: i32) {
    let group = GROUP.load(Ordering::SeqCst);
    // SAFETY: `kill` and `_exit` are async-signal-safe.
    unsafe {
        if group > 0 {
            kill(-group, signum);
        }
        _exit(128 + signum);
    }
}

fn signal_group(group: i32, signum: i32) {
    // SAFETY: a negative pid names a process group; a gone group is an error we ignore.
    unsafe {
        kill(-group, signum);
    }
}

/// The only event with a deadline.
const EVENT: &str = "PreToolUse";

/// The settings entry of this command.
#[derive(Debug, PartialEq)]
pub struct Limit {
    pub limit: Duration,
}

impl Limit {
    /// The limit minus 10 s, or minus a fifth of a short limit.
    pub fn deadline(&self) -> Duration {
        self.limit - MARGIN.min(self.limit / 5)
    }
}

fn items(value: Option<&Value>) -> &[Value] {
    match value {
        Some(Value::Array(items)) => items,
        _ => &[],
    }
}

/// True when `command` calls `agentbrew-hook` with exactly `args`. A wrapper
/// in front of the binary does not change that.
fn calls_us(command: &str, args: &[String]) -> bool {
    let words: Vec<&str> = command.split_whitespace().collect();
    let Some(at) = words.len().checked_sub(args.len() + 1) else { return false };
    words[at].rsplit('/').next() == Some("agentbrew-hook") && words[at + 1..].iter().zip(args).all(|(a, b)| a == b)
}

/// The shortest limit of the `PreToolUse` entries that run this command. An
/// async hook has none: the agent does not wait for it. Another event keeps the
/// agent's own limit, so its late verdict still counts.
pub fn limit_in(settings: &str, args: &[String]) -> Option<Limit> {
    let root = json::parse(settings.as_bytes())?;
    items(root.get("hooks").and_then(|events| events.get(EVENT)))
        .iter()
        .flat_map(|entry| items(entry.get("hooks")))
        .filter(|hook| {
            matches!(hook.get("command"), Some(Value::Str(command)) if calls_us(command, args))
                && hook.get("async") != Some(&Value::Bool(true))
        })
        .filter_map(|hook| {
            let seconds = match hook.get("timeout") {
                Some(Value::Number(seconds)) if *seconds > 0.0 => *seconds,
                _ => DEFAULT_LIMIT,
            };
            Duration::try_from_secs_f64(seconds).ok()
        })
        .min()
        .map(|limit| Limit { limit })
}

/// The limit of the command that started this process.
pub fn limit() -> Option<Limit> {
    let args: Vec<String> = env::args_os().skip(1).map(OsString::into_string).collect::<Result<_, _>>().ok()?;
    let set = |name: &str| env::var_os(name).filter(|value| !value.is_empty());
    let config = set("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| set("HOME").map(|home| PathBuf::from(home).join(".claude")))?;
    limit_in(&fs::read_to_string(config.join("settings.json")).ok()?, &args)
}

/// True when one of the hooks can block. An id that the built-in manifest does
/// not know, such as a dotfiles hook, counts as a guard: fail closed.
fn holds_guard(ids: &[String], manifest: &[bench::Hook]) -> bool {
    ids.iter().any(|id| {
        let mut entries = manifest.iter().filter(|hook| &hook.script == id).peekable();
        entries.peek().is_none() || entries.any(|hook| hook.verdict == "block")
    })
}

/// A private empty file for the dispatcher's progress.
fn progress_file() -> Option<PathBuf> {
    let path = env::temp_dir().join(format!("agentbrew-hook-progress-{}", std::process::id()));
    let _ = fs::remove_file(&path);
    OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path).ok()?;
    Some(path)
}

fn text_field(event: &[u8], key: &str) -> String {
    match json::parse(event).as_ref().and_then(|root| root.get(key)) {
        Some(Value::Str(text)) => text.clone(),
        _ => String::new(),
    }
}

/// Copies one output of the hook to the runner's own, and says when it ends.
/// The agent then waits only for the runner: a child that left the hook's
/// process group cannot hold the agent's pipes open.
fn forward(from: Option<impl Read + Send + 'static>, mut to: impl Write + Send + 'static, ended: mpsc::Sender<()>) {
    thread::spawn(move || {
        if let Some(mut from) = from {
            // A reader that is gone is not an error.
            let _ = io::copy(&mut from, &mut to).and_then(|_| to.flush());
        }
        ended.send(())
    });
}

/// Runs `command` with `event` on its stdin and ends at the deadline. `ids`
/// are the hooks the command runs.
pub fn run(mut command: Command, event: Vec<u8>, ids: &[String], limit: &Limit, started: Instant) -> ExitCode {
    let progress = progress_file();
    if let Some(path) = &progress {
        command.env(PROGRESS_ENV, path);
    }
    // The script takes this process's place when there is time: same stdio.
    let mut piped = None;
    match crate::replay_file(&event) {
        Ok(file) => {
            command.stdin(Stdio::from(file));
        }
        Err(_) => {
            command.stdin(Stdio::piped());
            piped = Some(event.clone());
        }
    }
    // A command that two events share has a deadline on `PreToolUse` only.
    let name = text_field(&event, "hook_event_name");
    let deadline = (name.is_empty() || name == EVENT).then(|| limit.deadline());
    command.process_group(0).stdout(Stdio::piped()).stderr(Stdio::piped());
    for signum in [SIGHUP, SIGINT, SIGTERM] {
        // SAFETY: the handler calls only async-signal-safe functions.
        unsafe {
            signal(signum, pass_on as *const () as usize);
        }
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return crate::fail(crate::EXIT_NOT_FOUND, &format!("cannot start the hook: {error}"));
        }
    };
    let group = i32::try_from(child.id()).unwrap_or(0);
    GROUP.store(group, Ordering::SeqCst);
    if let (Some(mut stdin), Some(input)) = (child.stdin.take(), piped) {
        // A thread: a hook that never reads must not hold up the deadline.
        thread::spawn(move || stdin.write_all(&input));
    }
    let (ended, output) = mpsc::channel();
    forward(child.stdout.take(), io::stdout(), ended.clone());
    forward(child.stderr.take(), io::stderr(), ended);
    let (send, done) = mpsc::channel();
    thread::spawn(move || send.send(child.wait()));
    let left = || deadline.map(|deadline| deadline.saturating_sub(started.elapsed()));
    let waited = match left() {
        Some(left) => done.recv_timeout(left).ok(),
        None => done.recv().ok(),
    };
    let late = match waited {
        Some(Ok(status)) => {
            // Wait for the rest of the output, but never past the deadline.
            for _ in 0..2 {
                let _ = match left() {
                    Some(left) => output.recv_timeout(left).ok(),
                    None => output.recv().ok(),
                };
            }
            remove(progress.as_deref());
            return ExitCode::from(crate::exit_byte(status.code(), status.signal()));
        }
        Some(Err(error)) => {
            remove(progress.as_deref());
            return crate::fail(crate::EXIT_NOT_FOUND, &format!("cannot wait for the hook: {error}"));
        }
        None => progress
            .as_deref()
            .and_then(|path| fs::read_to_string(path).ok())
            .filter(|id| crate::is_hook_id(id))
            .unwrap_or_else(|| ids.join(" ")),
    };
    signal_group(group, SIGTERM);
    let _ = done.recv_timeout(Duration::from_secs(1).min((limit.limit - limit.deadline()) / 2));
    signal_group(group, SIGKILL);
    remove(progress.as_deref());
    report(&late, ids, &event, limit)
}

fn remove(path: Option<&std::path::Path>) {
    if let Some(path) = path {
        let _ = fs::remove_file(path);
    }
}

/// Says which check was late, records it and gives the exit code: 2 for a
/// guard, which stops the tool call.
fn report(late: &str, ids: &[String], event: &[u8], limit: &Limit) -> ExitCode {
    let refuse = holds_guard(ids, &bench::manifest_hooks());
    let (seconds, max) = (limit.deadline().as_secs_f64(), limit.limit.as_secs_f64());
    let tool = text_field(event, "tool_name");
    let advice = if late == "bash-hooks" && tool == "Bash" {
        "No step ran. Keep checks enabled. Send one step per call and check each result before continuing. \
         For a long inline script, save it with the Write tool, then run it alone: bash <script-file>. \
         If one short step still times out, save the finding with the Write tool, then run: \
         agentbrew report --title 'slow guard' --body-file <file> --dry-run"
    } else if tool == "Bash" {
        "Try again. If it is refused again, split a large command, and write files with the Write tool."
    } else {
        "Try again. If it is refused again, make the call smaller."
    };
    native::record(
        late,
        &native::Decision {
            decision: if refuse { "block" } else { "warn" },
            reason: format!("late: no answer in {seconds} s (limit {max} s)"),
            tool,
            event: EVENT.to_string(),
            session: text_field(event, "session_id"),
            log: true,
            block: None,
        },
        &text_field(event, "tool_use_id"),
    );
    if refuse {
        let _ = writeln!(
            io::stderr(),
            "agentbrew-hook: the check '{late}' did not answer in {seconds} s (the limit is {max} s), so this call is \
             refused.\n{advice}"
        );
        return ExitCode::from(2);
    }
    let _ = writeln!(io::stderr(), "agentbrew-hook: the check '{late}' did not answer in {seconds} s and was stopped.");
    ExitCode::SUCCESS
}

/// The hook event, when no front has read it.
pub fn read_event(read: Option<Vec<u8>>) -> Vec<u8> {
    read.unwrap_or_else(|| {
        let mut raw = Vec::new();
        // A stdin that fails part way goes on as far as it was read.
        let _ = io::stdin().lock().read_to_end(&mut raw);
        raw
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(text: &str) -> Vec<String> {
        text.split(' ').map(ToString::to_string).collect()
    }

    fn seconds(settings: &str, args: &str) -> Option<(f64, f64)> {
        limit_in(settings, &words(args)).map(|found| (found.limit.as_secs_f64(), found.deadline().as_secs_f64()))
    }

    const SETTINGS: &str = r#"{"hooks":{
      "PreToolUse":[{"matcher":"Bash","hooks":[
        {"command":"/opt/bin/agentbrew-hook run-group a b","timeout":60},
        {"command":"/w/wrap.sh /opt/bin/agentbrew-hook run a","timeout":15},
        {"command":"/opt/bin/agentbrew-hook run-dotfiles d"},
        {"command":"/opt/bin/agentbrew-hook run-group z","timeout":60,"async":true}]}],
      "Stop":[{"hooks":[{"command":"/opt/bin/agentbrew-hook run a","timeout":30}]}]}}"#;

    #[test]
    fn the_deadline_is_below_the_limit_of_the_same_command() {
        assert_eq!(seconds(SETTINGS, "run-group a b"), Some((60.0, 50.0)));
        // The `Stop` entry does not count; a fifth is kept for a short limit.
        assert_eq!(seconds(SETTINGS, "run a"), Some((15.0, 12.0)));
        let stop = r#"{"hooks":{"Stop":[{"hooks":[{"command":"/opt/bin/agentbrew-hook run a","timeout":15}]}]}}"#;
        assert_eq!(seconds(stop, "run a"), None);
        assert_eq!(seconds(SETTINGS, "run-dotfiles d"), Some((600.0, 590.0)));
    }

    #[test]
    fn an_unknown_or_async_command_has_no_limit() {
        for args in ["run-group a", "run-group b", "run-group a b c", "run b", "run-group z"] {
            assert_eq!(seconds(SETTINGS, args), None, "{args}");
        }
        for settings in ["", "{}", "[]"] {
            assert_eq!(seconds(settings, "run a"), None);
        }
    }

    #[test]
    fn a_block_guard_or_an_unknown_hook_is_a_guard() {
        let manifest = bench::parse_manifest(
            "- id: g\n  event: PreToolUse\n  script: checks/g.sh\n  verdict: block\n\
             - id: w\n  event: PreToolUse\n  script: checks/w.sh\n  verdict: warn\n",
        );
        assert!(holds_guard(&words("w g"), &manifest));
        assert!(holds_guard(&words("bash-hooks"), &manifest));
        assert!(!holds_guard(&words("w"), &manifest));
    }
}
