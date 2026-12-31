//! Native fronts: the binary gives a hook's cheap allow and bypass verdicts
//! itself, so the common tool call starts no `bash`.
//!
//! A front never changes a command. Native review and probe reminders use
//! a turn marker. Other verdicts mirror the script. On uncertain events it
//! steps aside and the script runs on the same stdin. A front is also
//! bound to the exact script and library files it was checked against
//! (`pins.rs`): when a deployed file differs, the script runs.
//! Contract: docs/hook-protocol.md "Native fronts".

use crate::json::{self, Value};
use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Seek, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// `0` turns the fronts off. `only` never starts a script: an event that no
/// front answers exits with [`EXIT_UNDECIDED`]. The parity run and the bench use it.
pub const MODE_ENV: &str = "AGENTBREW_HOOK_NATIVE";

/// The exit code of `AGENTBREW_HOOK_NATIVE=only` when the script must decide.
pub const EXIT_UNDECIDED: u8 = 75;

/// One hook file and the hash it had when its fronts were checked (`pins.rs`).
pub struct Pin {
    pub name: &'static str,
    pub hash: u64,
}

/// FNV-1a. It detects a changed file; it is not a security check, because
/// whoever can change a deployed hook script already controls the hook.
pub const fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    let mut i = 0;
    while i < bytes.len() {
        hash ^= bytes[i] as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        i += 1;
    }
    hash
}

/// A [`Pin`] for a file below `hooks/`. The path can be given in parts.
macro_rules! pin {
    ($($part:literal),+) => {
        $crate::native::Pin {
            name: concat!($($part),+),
            hash: $crate::pins::reviewed(concat!($($part),+)),
        }
    };
}
pub(crate) use pin;

/// What a front logs and returns. The exit code is always 0.
#[derive(Debug, Clone, PartialEq)]
pub struct Decision {
    pub decision: &'static str,
    pub reason: String,
    pub tool: String,
    pub event: String,
    pub session: String,
    /// False for a hook that exits 0 without a decision row.
    pub log: bool,
    /// What a block writes and prints. Only [`answer`] acts on it, so a front
    /// that is only asked leaves no trace.
    pub block: Option<Box<Block>>,
}

/// A block and its retry history or single-use turn marker.
#[derive(Debug, Clone, PartialEq)]
pub struct Block {
    pub once: bool,
    pub file: PathBuf,
    /// The new content of `file`.
    pub state: String,
    /// The text for the agent.
    pub reason: String,
}

fn prune_asked(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let cutoff = SystemTime::now() - Duration::from_secs(7 * 86_400);
    for entry in entries.flatten() {
        if entry.path().extension().is_some_and(|ext| ext == "asked")
            && entry.metadata().is_ok_and(|m| m.is_file() && m.len() == 0 && m.modified().is_ok_and(|t| t < cutoff))
        {
            let _ = fs::remove_file(entry.path());
        }
    }
}

impl Block {
    /// The state first, then the message, as the script does. A state write
    /// failure only means one more reminder later.
    fn act(&self, event: &str) -> bool {
        if self.once {
            let Some(dir) = self.file.parent() else { return false };
            if fs::create_dir_all(dir).and_then(|()| fs::File::create_new(&self.file)).is_err() {
                return false;
            }
            prune_asked(dir);
            if event == "PreToolUse" {
                let _ = writeln!(
                    io::stdout(),
                    r#"{{"hookSpecificOutput":{{"hookEventName":"PreToolUse","additionalContext":{}}}}}"#,
                    jq_str(&self.reason)
                );
                return true;
            }
        } else {
            if let (Some(dir), Some(name)) = (self.file.parent(), self.file.file_name()) {
                let mut part = name.to_os_string();
                part.push(format!(".{}", std::process::id()));
                let part = dir.join(part);
                let _ = fs::create_dir_all(dir)
                    .and_then(|()| fs::write(&part, &self.state))
                    .and_then(|()| fs::rename(&part, &self.file));
            }
        }
        let _ = writeln!(io::stdout(), "{{\"decision\":\"block\",\"reason\":{}}}", jq_str(&self.reason));
        true
    }
}

/// Why a front stops early: the script must decide, or the verdict is ready.
#[derive(Debug, PartialEq)]
pub enum Stop {
    Fallback,
    Done(Decision),
}

pub type Step<T> = Result<T, Stop>;

/// The values a hook script holds in `HOOK_TOOL_NAME`, `HOOK_EVENT_NAME` and
/// `INPUT` when it logs. An empty value is left out of the row.
#[derive(Debug, Default, Clone)]
pub struct Vars {
    pub tool: String,
    pub event: String,
    pub session: String,
}

impl Vars {
    fn decide(&self, decision: &'static str, reason: impl Into<String>) -> Decision {
        Decision {
            decision,
            reason: reason.into(),
            tool: self.tool.clone(),
            event: self.event.clone(),
            session: self.session.clone(),
            log: true,
            block: None,
        }
    }

    pub fn allow(&self, reason: impl Into<String>) -> Decision {
        self.decide("allow", reason)
    }

    pub fn bypass(&self, reason: impl Into<String>) -> Decision {
        self.decide("bypass", reason)
    }

    pub fn block(&self, reason: &'static str, block: Block) -> Decision {
        Decision { block: Some(Box::new(block)), ..self.decide("block", reason) }
    }
}

/// A silent `exit 0`, for a hook that leaves before it loads the log library.
pub fn silent() -> Decision {
    Decision {
        decision: "allow",
        reason: String::new(),
        tool: String::new(),
        event: String::new(),
        session: String::new(),
        log: false,
        block: None,
    }
}

pub type EnvFn<'a> = &'a dyn Fn(&str) -> Option<OsString>;

/// What a front may read: the environment and the hook event.
pub struct Cx<'a> {
    env: EnvFn<'a>,
    pub raw: &'a [u8],
    root: Option<Value>,
}

impl<'a> Cx<'a> {
    pub fn new(env: EnvFn<'a>, raw: &'a [u8]) -> Self {
        // `read -d ''` ends at a NUL byte; such an event goes to the script.
        let root = if raw.contains(&0) { None } else { json::parse(raw) };
        let root = root.filter(|value| matches!(value, Value::Object(_)));
        Cx { env, raw, root }
    }

    /// An environment value as `${NAME:-}` gives it: unset is empty.
    pub fn env(&self, name: &str) -> Step<String> {
        match (self.env)(name) {
            None => Ok(String::new()),
            Some(value) => value.into_string().map_err(|_| Stop::Fallback),
        }
    }

    /// The script handles its own bypass switch.
    pub fn no_bypass(&self, name: &str) -> Step<()> {
        if self.env(name)? == "1" {
            return Err(Stop::Fallback);
        }
        Ok(())
    }

    pub fn root(&self) -> Step<&Value> {
        self.root.as_ref().ok_or(Stop::Fallback)
    }

    /// The raw JSON value at a path: `Null` when a key is missing.
    pub fn value(&self, path: &[&str]) -> Step<&Value> {
        const NULL: &Value = &Value::Null;
        let mut current = self.root()?;
        for key in path {
            current = match current {
                Value::Object(_) => current.get(key).unwrap_or(NULL),
                Value::Null => NULL,
                // `jq` fails here and the script reads an empty value.
                _ => return Err(Stop::Fallback),
            };
        }
        Ok(current)
    }

    /// A string as `json_get "$INPUT" '.a.b'` gives it: missing, `null` and
    /// `false` are empty, and trailing newlines are gone. Any other type, and
    /// any text outside plain ASCII, goes to the script.
    pub fn s(&self, path: &[&str]) -> Step<String> {
        text_of(self.value(path)?)
    }

    /// `json_get "$INPUT" '.a // .b // ""'`: the first value that is not
    /// `null` or `false`.
    pub fn first(&self, paths: &[&[&str]]) -> Step<String> {
        for path in paths {
            let value = self.value(path)?;
            if !matches!(value, Value::Null | Value::Bool(false)) {
                return text_of(value);
            }
        }
        Ok(String::new())
    }

    /// The `sessionId` that `log_decision` reads from `INPUT`.
    pub fn session(&self) -> Step<String> {
        self.s(&["session_id"])
    }

    /// The home folder, which bash always has.
    pub fn home(&self) -> Step<String> {
        let home = self.env("HOME")?;
        if home.is_empty() {
            return Err(Stop::Fallback);
        }
        Ok(home)
    }

    /// What `$(pwd)` prints. Bash keeps an inherited `PWD` that is an absolute
    /// path to the working folder; for any other `PWD` it asks the system.
    pub fn cwd(&self) -> Step<String> {
        let here = fs::metadata(".").map_err(|_| Stop::Fallback)?;
        let pwd = self.env("PWD")?;
        let names_here = pwd.starts_with('/')
            && fs::metadata(&pwd).is_ok_and(|named| named.dev() == here.dev() && named.ino() == here.ino());
        if names_here {
            // Bash first removes `.`, `..` and empty parts; the script decides then.
            let clean = !pwd.split('/').any(|part| part == "." || part == "..")
                && !pwd.contains("//")
                && (pwd == "/" || !pwd.ends_with('/'));
            return if clean { Ok(pwd) } else { Err(Stop::Fallback) };
        }
        let system = std::env::current_dir().map_err(|_| Stop::Fallback)?;
        system.into_os_string().into_string().map_err(|_| Stop::Fallback)
    }
}

fn text_of(value: &Value) -> Step<String> {
    let text = match value {
        Value::Null | Value::Bool(false) => "",
        Value::Bool(true) => "true",
        Value::Str(text) => text.as_str(),
        _ => return Err(Stop::Fallback),
    };
    if !plain(text) {
        return Err(Stop::Fallback);
    }
    Ok(text.trim_end_matches('\n').to_string())
}

/// Printable ASCII, newline and tab. Other text can match a `[[:space:]]` or
/// a word boundary differently from one locale to the next.
pub fn plain(text: &str) -> bool {
    text.bytes().all(|b| matches!(b, 0x20..=0x7e | b'\n' | b'\t'))
}

/// One native front.
pub struct Front {
    /// The `run <id>` argument: the script name without `.sh`.
    pub id: &'static str,
    pub script: Pin,
    /// The library files the fronted paths load, below `lib/`.
    pub libs: &'static [Pin],
    /// False for a hook that never reads its event.
    pub reads_stdin: bool,
    pub run: fn(&Cx) -> Step<Decision>,
}

/// The libraries every logging hook loads before its first verdict.
pub const LOG_LIBS: [Pin; 5] = [
    pin!("lib/stdin-json.sh"),
    pin!("lib/verdict.sh"),
    pin!("lib/log-decision.sh"),
    pin!("lib/log-decision.jq"),
    pin!("lib/bootstrap-endpoint-path.sh"),
];

fn matches_pin(path: &Path, pin: &Pin) -> bool {
    match fs::read(path) {
        Ok(bytes) => fnv1a(&bytes) == pin.hash,
        Err(_) => false,
    }
}

/// True when the script and its libraries are the files the front was checked against.
pub fn pins_match(front: &Front, script: &Path) -> bool {
    let Some(dir) = script.parent() else { return false };
    // The deploy layout keeps `lib/` beside the scripts; the source layout one up.
    let lib = if dir.join("lib").is_dir() { dir.join("lib") } else { dir.join("../lib") };
    pins_match_in(front, script, &lib)
}

/// Sync can take the script from an overlay but always deploys the canonical libraries.
pub fn pins_match_in(front: &Front, script: &Path, lib: &Path) -> bool {
    if !matches_pin(script, &front.script) {
        return false;
    }
    LOG_LIBS.iter().chain(front.libs).all(|pin| {
        let name = pin.name.rsplit('/').next().unwrap_or(pin.name);
        matches_pin(&lib.join(name), pin)
    })
}

/// Values that `log_decision` would add to the row. A caller that sets them
/// gets the script, so the front never has to copy that logic.
const LOG_OVERRIDES: [&str; 4] = ["HOOK_TOOL_NAME", "HOOK_EVENT_NAME", "HOOK_LATENCY_MS", "HOOK_SESSION_ID"];

pub enum Attempt {
    /// The front answered; exit with this code.
    Exit(u8),
    /// The script must run. `Some` holds the stdin the front has read.
    Fallback(Option<Vec<u8>>),
}

pub fn attempt(front: &Front, script: &Path) -> Attempt {
    let env: EnvFn = &|name| std::env::var_os(name);
    let Some(log) = ready(front, script, env) else { return Attempt::Fallback(None) };
    let mut raw = Vec::new();
    if front.reads_stdin && io::stdin().lock().read_to_end(&mut raw).is_err() {
        return Attempt::Fallback(Some(raw));
    }
    let stdin = front.reads_stdin.then_some(());
    if answer(front, &raw, env, &log, true) {
        return Attempt::Exit(0);
    }
    Attempt::Fallback(stdin.map(|()| raw))
}

/// The decision log, when the front may answer for `script` at all. Checked
/// before stdin is read.
pub fn ready(front: &Front, script: &Path, env: EnvFn) -> Option<PathBuf> {
    if !pins_match(front, script) || LOG_OVERRIDES.iter().any(|name| env(name).is_some_and(|value| !value.is_empty())) {
        return None;
    }
    log_path(env)
}

/// Runs a [`ready`] front on the event. True when it answered: its row is in
/// the log and the hook's exit code is 0. Without `may_print`, a block is no
/// answer and leaves no trace.
pub fn answer(front: &Front, raw: &[u8], env: EnvFn, log: &Path, may_print: bool) -> bool {
    let cx = Cx::new(env, raw);
    match (front.run)(&cx) {
        Ok(decision) | Err(Stop::Done(decision)) => {
            if let Some(block) = &decision.block {
                if !may_print {
                    return false;
                }
                if !block.act(&decision.event) {
                    return true;
                }
            }
            if decision.log {
                // The `hookId` a script logs is its own name.
                let mut decision = decision;
                let place = if decision.decision == "block" { decision_place(&cx, &mut decision.event) } else { None };
                append_log(log, &log_line(front.id, &decision, now_secs(), place.as_deref()));
            }
            true
        }
        Err(Stop::Fallback) => false,
    }
}

/// Appends the runner's own row about `hook_id` to the decision log.
pub fn record(hook_id: &str, decision: &Decision, tool_use_id: &str) {
    if let Some(log) = log_path(&|name| std::env::var_os(name)) {
        let place = checked_id(tool_use_id).filter(|_| decision.decision == "block");
        append_log(&log, &log_line(hook_id, decision, now_secs(), place));
    }
}

/// `${HOOK_DECISIONS_LOG:-$HOME/.cache/agentbrew/hook-decisions.jsonl}`.
fn log_path(env: EnvFn) -> Option<PathBuf> {
    let set = |name: &str| env(name).filter(|value| !value.is_empty());
    if let Some(path) = set("HOOK_DECISIONS_LOG") {
        return Some(PathBuf::from(path));
    }
    set("HOME").map(|home| PathBuf::from(home).join(".cache/agentbrew/hook-decisions.jsonl"))
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_secs())
}

/// `date -u +%Y-%m-%dT%H:%M:%S.000Z` for a Unix time.
pub fn utc_stamp(secs: u64) -> String {
    let (days, rest) = ((secs / 86_400) as i64, secs % 86_400);
    // Days to a civil date, after Howard Hinnant's `civil_from_days`.
    let z = days + 719_468;
    let (era, doe) = (z.div_euclid(146_097), z.rem_euclid(146_097));
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.000Z", rest / 3_600, rest % 3_600 / 60, rest % 60)
}

/// A JSON string as `jq -c` writes it.
fn jq_str(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            '\r' => out.push_str("\\r"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 || c as u32 == 0x7f => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn checked_id(id: &str) -> Option<&str> {
    ((1..=256).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')))
        .then_some(id)
}

/// Match log-decision.jq. A failed lookup never changes the verdict.
fn decision_place(cx: &Cx, event: &mut String) -> Option<String> {
    use crate::scan::{blocks, kind, lines, text};
    let input = cx.root().ok()?;
    if text(input.get("hook_event_name")) != Some("Stop") {
        return text(input.get("tool_use_id")).and_then(checked_id).map(str::to_owned);
    }
    let path = Path::new(text(input.get("transcript_path"))?);
    if !path.is_absolute() || !path.is_file() {
        return None;
    }
    *event = "Stop".into();
    const LIMIT: u64 = 65536;
    let mut file = fs::File::open(path).ok()?;
    let offset = file.metadata().ok()?.len().saturating_sub(LIMIT);
    file.seek(io::SeekFrom::Start(offset)).ok()?;
    let mut tail = Vec::new();
    file.take(LIMIT).read_to_end(&mut tail).ok()?;
    for row in lines(&tail).rev().filter_map(json::parse) {
        if crate::scan::starts_turn(&row) {
            return None;
        }
        if kind(&row) == "user" {
            if let Some(result) = blocks(&row).filter(|b| kind(b) == "tool_result").last() {
                return text(result.get("tool_use_id")).and_then(checked_id).map(str::to_owned);
            }
        } else if kind(&row) == "response_item" {
            let Some(body) = row.get("payload") else { continue };
            if kind(body) == "message" && text(body.get("role")) == Some("user") {
                return None;
            }
            if kind(body).ends_with("_call_output") {
                return text(body.get("call_id")).and_then(checked_id).map(str::to_owned);
            }
        }
    }
    None
}

/// The row `log_decision` appends: same keys, same order, empty values left out.
pub fn log_line(hook_id: &str, decision: &Decision, secs: u64, place: Option<&str>) -> String {
    let mut line = format!(
        "{{\"timestamp\":{},\"hookId\":{},\"decision\":{},\"reason\":{}",
        jq_str(&utc_stamp(secs)),
        jq_str(hook_id),
        jq_str(decision.decision),
        jq_str(&decision.reason)
    );
    for (key, value) in [("toolName", &decision.tool), ("event", &decision.event), ("sessionId", &decision.session)] {
        if !value.is_empty() && !(key == "sessionId" && value.chars().any(char::is_control)) {
            line.push_str(&format!(",\"{key}\":{}", jq_str(value)));
        }
    }
    if let Some(id) = place {
        line.push_str(&format!(",\"placeId\":{}", jq_str(id)));
    }
    line.push_str("}\n");
    line
}

/// How long a rotated log stays after its last write.
const ROTATED_DAYS: u64 = 30;
const ROTATE_BYTES: u64 = 90_000_000;

/// Every row starts with this many bytes up to the end of its day.
const DAY_PREFIX: usize = "{\"timestamp\":\"YYYY-MM-DD".len();

/// The day and size rotation of `__rotate_log` in `lib/log-decision.sh`.
fn rotate_log(path: &Path, line: &str) {
    let Some(prefix) = line.as_bytes().get(..DAY_PREFIX) else { return };
    let Some(today) = line.get(DAY_PREFIX - 10..DAY_PREFIX) else { return };
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else { return };
    let Ok(mut file) = fs::File::open(path) else { return };
    let Ok(meta) = file.metadata() else { return };
    if !meta.is_file() || meta.len() == 0 {
        return;
    }
    let mut first = Vec::with_capacity(DAY_PREFIX);
    if (&mut file).take(DAY_PREFIX as u64).read_to_end(&mut first).is_err() {
        return;
    }
    let same_day = first == prefix;
    if (same_day && meta.len() < ROTATE_BYTES) || file.lock().is_err() {
        return;
    }
    // A shell or native writer may have moved this inode before we got the lock.
    let Ok(live) = fs::symlink_metadata(path) else { return };
    if meta.dev() != live.dev() || meta.ino() != live.ino() || live.len() == 0 {
        return;
    }
    first.clear();
    if file.rewind().is_err() || (&mut file).take(DAY_PREFIX as u64).read_to_end(&mut first).is_err() {
        return;
    }
    let same_day = first == prefix;
    if same_day && live.len() < ROTATE_BYTES {
        return;
    }
    let stem = name.strip_suffix(".jsonl").unwrap_or(name);
    let mut archive = path.with_file_name(format!("{stem}.{today}.jsonl"));
    if same_day || archive.symlink_metadata().is_ok() {
        for part in 1.. {
            archive = path.with_file_name(format!("{stem}.{today}.{part}.jsonl"));
            if archive.symlink_metadata().is_err() {
                break;
            }
        }
    }
    if fs::rename(path, archive).is_ok() {
        prune_rotated(path, stem);
    }
}

/// `YYYY-MM-DD`, the only names that rotation makes and may delete.
fn is_day(text: &str) -> bool {
    text.len() == 10
        && text.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() })
}

fn prune_rotated(path: &Path, stem: &str) {
    let dir = path.parent().filter(|dir| !dir.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let Ok(entries) = fs::read_dir(dir) else { return };
    let cutoff = SystemTime::now() - Duration::from_secs(ROTATED_DAYS * 86_400);
    for entry in entries.flatten() {
        let name = entry.file_name();
        let day = name.to_str().and_then(|name| name.strip_prefix(stem)?.strip_prefix('.')?.strip_suffix(".jsonl"));
        let dated = day.is_some_and(|suffix| match suffix.split_once('.') {
            Some((day, part)) => is_day(day) && !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()),
            None => is_day(suffix),
        });
        if dated
            && entry
                .metadata()
                .ok()
                .filter(|meta| meta.is_file())
                .and_then(|meta| meta.modified().ok())
                .is_some_and(|at| at < cutoff)
        {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Appends one row. As in the script, a log that cannot be written is not an error.
fn append_log(path: &Path, line: &str) {
    if let Some(dir) = path.parent().filter(|dir| !dir.as_os_str().is_empty()) {
        if !dir.is_dir() {
            let _ = fs::create_dir_all(dir);
        }
    }
    rotate_log(path, line);
    if let Ok(mut file) = OpenOptions::new().append(true).create(true).open(path) {
        let _ = file.write_all(line.as_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_env(_: &str) -> Option<OsString> {
        None
    }

    #[test]
    fn stop_places_end_at_user_messages_on_both_hosts() {
        let path = std::env::temp_dir().join(format!("agentbrew-turn-{}", std::process::id()));
        let raw = format!(r#"{{"hook_event_name":"Stop","transcript_path":{}}}"#, jq_str(path.to_str().unwrap()));
        let cx = Cx::new(&no_env, raw.as_bytes());
        for (result, prompt) in [
            (
                r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1"}]}}"#,
                r#"{"type":"user","message":{"content":[{"type":"text","text":"next"}]}}"#,
            ),
            (
                r#"{"type":"response_item","payload":{"type":"function_call_output","call_id":"t1"}}"#,
                r#"{"type":"response_item","payload":{"type":"message","role":"user"}}"#,
            ),
        ] {
            fs::write(&path, result).unwrap();
            assert_eq!(decision_place(&cx, &mut String::new()).as_deref(), Some("t1"));
            fs::write(&path, format!("{result}\n{prompt}\n")).unwrap();
            assert_eq!(decision_place(&cx, &mut String::new()), None);
        }
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_log_from_an_earlier_day_rotates_once() {
        let dir = std::env::temp_dir().join(format!("agentbrew-rotate-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let log = dir.join("hook-decisions.jsonl");
        let rotated = dir.join("hook-decisions.2026-12-16.jsonl");
        let old = "{\"timestamp\":\"2026-12-15T23:59:59.000Z\"}\n";
        let new = "{\"timestamp\":\"2026-12-16T00:00:00.000Z\"}\n";
        fs::write(&log, old).unwrap();
        append_log(&log, new);
        append_log(&log, new);
        assert_eq!(fs::read_to_string(&rotated).unwrap(), old);
        assert_eq!(fs::read_to_string(&log).unwrap(), format!("{new}{new}"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_large_log_from_today_rotates_into_numbered_parts() {
        let dir = std::env::temp_dir().join(format!("agentbrew-rotate-size-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let log = dir.join("hook-decisions.jsonl");
        let row = "{\"timestamp\":\"2026-12-16T00:00:00.000Z\"}\n";
        for part in 1..=2 {
            fs::write(&log, row).unwrap();
            OpenOptions::new().write(true).open(&log).unwrap().set_len(90_000_000).unwrap();
            std::thread::scope(|scope| {
                scope.spawn(|| append_log(&log, row));
                scope.spawn(|| append_log(&log, row));
            });
            let rotated = dir.join(format!("hook-decisions.2026-12-16.{part}.jsonl"));
            assert!(fs::metadata(rotated).unwrap().len() >= 90_000_000);
            assert_eq!(fs::read_to_string(&log).unwrap(), format!("{row}{row}"));
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn live_ask_prunes_only_expired_markers() {
        let dir = std::env::temp_dir().join(format!("agentbrew-asked-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        for name in ["old.asked", "old.blocks"] {
            fs::File::create(dir.join(name)).unwrap().set_modified(UNIX_EPOCH).unwrap();
        }
        fs::write(dir.join("fresh.asked"), "").unwrap();
        prune_asked(&dir);
        assert!(!dir.join("old.asked").exists());
        assert!(dir.join("old.blocks").exists());
        assert!(dir.join("fresh.asked").exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rotation_deletes_only_old_dated_logs() {
        let dir = std::env::temp_dir().join(format!("agentbrew-prune-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let old = |name: &str| {
            let file = fs::File::create(dir.join(name)).unwrap();
            file.set_modified(UNIX_EPOCH).unwrap();
            dir.join(name)
        };
        let dated = old("hook-decisions.2000-01-01.jsonl");
        let part = old("hook-decisions.2000-01-01.1.jsonl");
        let backup = old("hook-decisions.backup-old.jsonl");
        let fresh = dir.join("hook-decisions.2000-01-02.jsonl");
        fs::write(&fresh, "x").unwrap();
        let near_cutoff = |part, age| {
            let path = dir.join(format!("hook-decisions.2000-01-02.{part}.jsonl"));
            fs::File::create(&path).unwrap().set_modified(SystemTime::now() - Duration::from_secs(age)).unwrap();
            path
        };
        let kept = near_cutoff(1, 30 * 86_400 - 60);
        let expired = near_cutoff(2, 30 * 86_400 + 60);
        prune_rotated(&dir.join("hook-decisions.jsonl"), "hook-decisions");
        assert!(!dated.exists());
        assert!(!part.exists());
        assert!(backup.exists());
        assert!(fresh.exists());
        assert!(kept.exists());
        assert!(!expired.exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_stamp_is_the_utc_date_command_format() {
        assert_eq!(utc_stamp(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(utc_stamp(951_782_400), "2000-02-29T00:00:00.000Z");
        assert_eq!(utc_stamp(1_709_251_199), "2024-02-29T23:59:59.000Z");
        assert_eq!(utc_stamp(1_797_379_200), "2026-12-16T00:00:00.000Z");
        assert_eq!(utc_stamp(4_102_444_799), "2099-12-31T23:59:59.000Z");
    }

    #[test]
    fn the_row_has_the_keys_of_log_decision_in_order() {
        let vars = Vars { tool: "Bash".into(), event: "PreToolUse".into(), session: "s-1".into() };
        assert_eq!(
            log_line("no-git-add-all", &vars.allow("no add-all pattern detected"), 0, None),
            "{\"timestamp\":\"1970-01-01T00:00:00.000Z\",\"hookId\":\"no-git-add-all\",\"decision\":\"allow\",\
             \"reason\":\"no add-all pattern detected\",\"toolName\":\"Bash\",\"event\":\"PreToolUse\",\"sessionId\":\"s-1\"}\n"
        );
        let bare = Vars::default().bypass("tool \"x\\y\"\n is not Bash");
        assert_eq!(
            log_line("h", &bare, 0, None),
            "{\"timestamp\":\"1970-01-01T00:00:00.000Z\",\"hookId\":\"h\",\"decision\":\"bypass\",\
             \"reason\":\"tool \\\"x\\\\y\\\"\\n is not Bash\"}\n"
        );
    }

    #[test]
    fn a_string_is_read_as_json_get_reads_it() {
        let raw = r#"{"a":{"b":"text\n\n","t":true,"f":false,"n":null,"num":1,"obj":{}},"s":"x","u":"café"}"#;
        let cx = Cx::new(&no_env, raw.as_bytes());
        assert_eq!(cx.s(&["a", "b"]), Ok("text".to_string()));
        assert_eq!(cx.s(&["a", "t"]), Ok("true".to_string()));
        assert_eq!(cx.s(&["a", "f"]), Ok(String::new()));
        assert_eq!(cx.s(&["a", "n"]), Ok(String::new()));
        assert_eq!(cx.s(&["a", "missing"]), Ok(String::new()));
        assert_eq!(cx.s(&["missing", "deeper"]), Ok(String::new()));
        assert_eq!(cx.s(&["a", "num"]), Err(Stop::Fallback));
        assert_eq!(cx.s(&["a", "obj"]), Err(Stop::Fallback));
        assert_eq!(cx.s(&["s", "deeper"]), Err(Stop::Fallback), "jq cannot index a string");
        assert_eq!(cx.s(&["u"]), Err(Stop::Fallback), "non-ASCII text goes to the script");
        assert_eq!(cx.first(&[&["a", "n"], &["a", "f"], &["s"]]), Ok("x".to_string()));
        assert_eq!(cx.first(&[&["a", "n"], &["missing"]]), Ok(String::new()));
    }

    #[test]
    fn an_event_that_is_not_one_object_goes_to_the_script() {
        for raw in [&b""[..], b"[]", b"\"text\"", b"{} {}", b"{\"a\":1}\0", b"not json"] {
            let cx = Cx::new(&no_env, raw);
            assert_eq!(cx.s(&["a"]), Err(Stop::Fallback), "{:?}", String::from_utf8_lossy(raw));
        }
    }

    #[test]
    fn the_hash_tells_two_files_apart() {
        assert_eq!(fnv1a(b""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(fnv1a(b"a"), 0xaf63_dc4c_8601_ec8c);
        assert_ne!(fnv1a(b"exit 0\n"), fnv1a(b"exit 2\n"));
    }
}
