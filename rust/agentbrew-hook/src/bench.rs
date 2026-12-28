//! `agentbrew-hook bench --fixtures`: time every hook the way an agent runs it.
//!
//! Each hook in `hooks/manifest.yaml` (built into the binary) gets one fixture
//! event that fits its event and matcher. The bench starts this binary as
//! `agentbrew-hook run <script>` with that event on stdin and times the whole
//! child process. So a hook that starts `bash` is timed with that start, and a
//! hook whose native front answers is timed without it. The report says which
//! hooks the binary answered.
//! It also times each dispatcher group, with the command sync wrote.
//! Contract: docs/hook-protocol.md "Benchmark".

use crate::native::{EXIT_UNDECIDED, MODE_ENV};
use crate::registered::Group;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

/// The hook list that `agentbrew sync` deploys from, fixed at build time.
const MANIFEST: &str = include_str!("../../../hooks/manifest.yaml");

/// The smallest run count whose two guarded medians in a row repeat within
/// 20% on an idle machine. Measured values: docs/hook-protocol.md "Benchmark".
pub const DEFAULT_RUNS: u32 = 5;
pub const MAX_RUNS: u32 = 100;

/// A hook that runs longer than this is stopped and timed at this limit.
const RUN_TIMEOUT: Duration = Duration::from_secs(10);
const POLL: Duration = Duration::from_micros(100);

/// Events that fire on every turn or tool call, so they add to agent latency.
const PER_CALL_EVENTS: [&str; 7] =
    ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionDenied", "UserPromptSubmit", "Stop", "SubagentStop"];

/// Events that fire once per session. Their hooks may start background work
/// (a context measure, a memory sync), so the bench does not run them.
const SESSION_EVENTS: [&str; 4] = ["SessionStart", "SessionEnd", "PreCompact", "Notification"];

#[derive(Debug, Clone, PartialEq)]
pub struct Options {
    pub json: bool,
    pub runs: u32,
    /// Refuse to run when the 1-minute load average is above this.
    pub max_load: Option<f64>,
}

/// The 1-minute load average, or None when the system does not report it.
/// Linux has `/proc/loadavg`; macOS answers `sysctl -n vm.loadavg`.
pub fn load_average() -> Option<f64> {
    if let Ok(text) = fs::read_to_string("/proc/loadavg") {
        return parse_load(&text);
    }
    let out = Command::new("/usr/sbin/sysctl")
        .args(["-n", "vm.loadavg"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    parse_load(&String::from_utf8_lossy(&out.stdout))
}

/// The first number in `/proc/loadavg` (`0.52 0.58 ...`) or `vm.loadavg`
/// (`{ 0.52 0.58 ... }`).
pub fn parse_load(text: &str) -> Option<f64> {
    let first = text.split_whitespace().map(|w| w.trim_matches(['{', '}'])).find(|w| !w.is_empty())?;
    first.parse().ok().filter(|v: &f64| v.is_finite() && *v >= 0.0)
}

/// Why the bench must not run at this load, or Ok when it may. A busy
/// machine gives a noisy median, so a set limit with an unknown load refuses.
pub fn load_guard(load: Option<f64>, max_load: Option<f64>) -> Result<(), String> {
    let Some(max) = max_load else { return Ok(()) };
    match load {
        None => Err(format!("cannot read the load average, so --max-load {max} cannot be checked")),
        Some(load) if load > max => Err(format!(
            "the 1-minute load average is {load:.2}, over --max-load {max}; \
             a busy machine gives a noisy median, so run the bench when the machine is quieter"
        )),
        Some(_) => Ok(()),
    }
}

/// One hook entry from the manifest.
#[derive(Debug, Clone, PartialEq)]
pub struct Hook {
    pub id: String,
    pub event: String,
    pub matcher: Option<String>,
    /// The deployed script name without `.sh`: the `run <id>` argument.
    pub script: String,
    /// `block`, `warn`, `mutate` or `allow`.
    pub verdict: String,
}

/// Reads the `- id:` entries and their `event`, `matcher`, `script` and `verdict` fields.
pub fn parse_manifest(text: &str) -> Vec<Hook> {
    let mut hooks: Vec<Hook> = Vec::new();
    let mut current: Option<Hook> = None;
    let mut flush = |entry: Option<Hook>| {
        if let Some(hook) = entry.filter(|hook| !hook.event.is_empty() && !hook.script.is_empty()) {
            hooks.push(hook);
        }
    };
    for line in text.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with('#') {
            continue;
        }
        if let Some(id) = trimmed.strip_prefix("- id:") {
            flush(current.take());
            current = Some(Hook {
                id: value(id),
                event: String::new(),
                matcher: None,
                script: String::new(),
                verdict: String::new(),
            });
            continue;
        }
        let Some(entry) = current.as_mut() else { continue };
        if let Some(v) = trimmed.strip_prefix("event:") {
            entry.event = value(v);
        } else if let Some(v) = trimmed.strip_prefix("matcher:") {
            entry.matcher = Some(value(v));
        } else if let Some(v) = trimmed.strip_prefix("verdict:") {
            entry.verdict = value(v);
        } else if let Some(v) = trimmed.strip_prefix("script:") {
            let path = value(v);
            let name = path.rsplit('/').next().unwrap_or(&path);
            entry.script = name.strip_suffix(".sh").unwrap_or(name).to_string();
        }
    }
    flush(current);
    hooks
}

/// A YAML scalar without its trailing comment and quotes.
fn value(raw: &str) -> String {
    let raw = raw.split(" #").next().unwrap_or(raw).trim();
    raw.trim_matches(|c| c == '\'' || c == '"').to_string()
}

pub fn manifest_hooks() -> Vec<Hook> {
    parse_manifest(MANIFEST)
}

/// The tool a fixture names: the first matcher choice, else Bash, the tool an
/// agent calls most.
pub fn fixture_tool(matcher: Option<&str>) -> String {
    let first = matcher.and_then(|m| m.split('|').next()).map(str::trim).unwrap_or("");
    let tool = first.trim_end_matches(".*");
    if tool.is_empty() || tool == "*" {
        "Bash".to_string()
    } else {
        tool.to_string()
    }
}

pub fn json_str(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn tool_input(tool: &str, work: &Path) -> String {
    match tool {
        "Bash" => r#"{"command":"git status","description":"Show working tree status"}"#.to_string(),
        "Write" => {
            let file = json_str(&work.join("src/example.ts").display().to_string());
            format!(r#"{{"file_path":{file},"content":"export const example = 1;\n"}}"#)
        }
        "Edit" | "MultiEdit" => {
            let file = json_str(&work.join("src/example.ts").display().to_string());
            format!(r#"{{"file_path":{file},"old_string":"1;","new_string":"2;"}}"#)
        }
        "NotebookEdit" => {
            let file = json_str(&work.join("example.ipynb").display().to_string());
            format!(r#"{{"notebook_path":{file},"new_source":"print(1)"}}"#)
        }
        "Grep" | "Glob" => r#"{"pattern":"example","path":"."}"#.to_string(),
        _ => "{}".to_string(),
    }
}

/// The hook event for one hook, or None when its event has no fixture.
pub fn fixture_event(hook: &Hook, work: &Path, transcript: &Path) -> Option<String> {
    let common = format!(
        r#""session_id":"agentbrew-hook-bench","transcript_path":{},"cwd":{},"hook_event_name":{}"#,
        json_str(&transcript.display().to_string()),
        json_str(&work.display().to_string()),
        json_str(&hook.event),
    );
    let tool = fixture_tool(hook.matcher.as_deref());
    let call = format!(r#""tool_name":{},"tool_input":{}"#, json_str(&tool), tool_input(&tool, work));
    let rest = match hook.event.as_str() {
        "PreToolUse" => call,
        "PostToolUse" => format!(r#"{call},"tool_response":{{"stdout":"","stderr":"","interrupted":false}}"#),
        "PostToolUseFailure" => format!(r#"{call},"error":"Exit code 1""#),
        "PermissionDenied" => format!(r#"{call},"reason":"denied by the bench fixture""#),
        "UserPromptSubmit" => r#""prompt":"Summarize the README.""#.to_string(),
        "Stop" | "SubagentStop" => r#""stop_hook_active":false"#.to_string(),
        _ => return None,
    };
    Some(format!("{{{common},{rest}}}"))
}

/// Why a hook is not timed, or None when it is.
pub fn skip_reason(hook: &Hook, scripts_dir: &Path) -> Option<String> {
    if SESSION_EVENTS.contains(&hook.event.as_str()) {
        return Some(format!("{} runs once per session and may start background work", hook.event));
    }
    if !PER_CALL_EVENTS.contains(&hook.event.as_str()) {
        return Some(format!("no fixture for event {}", hook.event));
    }
    if !scripts_dir.join(format!("{}.sh", hook.script)).is_file() {
        return Some("script not deployed".to_string());
    }
    None
}

pub fn median(values: &[f64]) -> f64 {
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let n = sorted.len();
    match n {
        0 => f64::NAN,
        _ if n % 2 == 1 => sorted[n / 2],
        _ => (sorted[n / 2 - 1] + sorted[n / 2]) / 2.0,
    }
}

/// A scratch folder for the bench: its HOME, working folder and logs.
struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Sample {
    ms: f64,
    exit: Option<i32>,
    timed_out: bool,
}

struct Env<'a> {
    exe: &'a Path,
    scripts_dir: &'a Path,
    home: &'a Path,
    work: &'a Path,
    log: &'a Path,
}

/// What one timed run starts.
#[derive(Clone, Copy)]
enum Target<'a> {
    /// `<this binary> run <script>`.
    Hook(&'a str),
    /// A group command, through a shell as an agent runs it.
    Group(&'a str),
}

/// One timed run: from spawn to exit, so binary start and bash start count.
/// `mode` is the `AGENTBREW_HOOK_NATIVE` value of the run.
fn time_once(env: &Env, target: Target, event: &[u8], mode: Option<&str>) -> std::io::Result<Sample> {
    let mut command = match target {
        Target::Hook(script) => {
            let mut command = Command::new(env.exe);
            command.args(["run", script]);
            command
        }
        Target::Group(text) => {
            let mut command = Command::new("sh");
            command.args(["-c", text]);
            command
        }
    };
    match mode {
        Some(mode) => command.env(MODE_ENV, mode),
        None => command.env_remove(MODE_ENV),
    };
    let start = Instant::now();
    let mut child = command
        .current_dir(env.work)
        .env("AGENTBREW_HOOK_SCRIPTS_DIR", env.scripts_dir)
        .env("HOME", env.home)
        .env("HOOK_DECISIONS_LOG", env.log)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        // A hook may exit before it reads stdin; that is not a bench error.
        let _ = stdin.write_all(event);
    }
    loop {
        if let Some(status) = child.try_wait()? {
            let ms = start.elapsed().as_secs_f64() * 1000.0;
            return Ok(Sample { ms, exit: status.code(), timed_out: false });
        }
        if start.elapsed() >= RUN_TIMEOUT {
            let _ = child.kill();
            let _ = child.wait();
            let ms = RUN_TIMEOUT.as_secs_f64() * 1000.0;
            return Ok(Sample { ms, exit: None, timed_out: true });
        }
        thread::sleep(POLL);
    }
}

pub struct HookResult {
    pub hook: Hook,
    pub tool: Option<String>,
    pub median_ms: f64,
    pub min_ms: f64,
    pub max_ms: f64,
    pub exit: Option<i32>,
    pub timed_out: bool,
    /// True when the binary's native front answered the fixture event.
    pub native: bool,
}

/// `timed` runs after one untimed run that warms the file cache.
struct Timing {
    median_ms: f64,
    min_ms: f64,
    max_ms: f64,
    exit: Option<i32>,
    timed_out: bool,
}

fn time_runs(env: &Env, target: Target, event: &[u8], runs: u32, mode: Option<&str>) -> std::io::Result<Timing> {
    let mut samples = Vec::with_capacity(runs as usize);
    for _ in 0..runs {
        samples.push(time_once(env, target, event, mode)?);
    }
    let ms: Vec<f64> = samples.iter().map(|s| s.ms).collect();
    Ok(Timing {
        median_ms: median(&ms),
        min_ms: ms.iter().copied().fold(f64::INFINITY, f64::min),
        max_ms: ms.iter().copied().fold(0.0, f64::max),
        exit: samples.last().and_then(|s| s.exit),
        timed_out: samples.iter().any(|s| s.timed_out),
    })
}

pub struct GroupResult {
    pub group: Group,
    pub median_ms: f64,
    pub min_ms: f64,
    pub max_ms: f64,
    pub exit: Option<i32>,
    pub timed_out: bool,
    /// True when the binary answered every check of the group: no bash started.
    pub native: bool,
}

pub struct Report {
    pub scripts_dir: PathBuf,
    pub runs: u32,
    pub timed: Vec<HookResult>,
    pub skipped: Vec<(Hook, String)>,
    /// Each dispatcher group of the settings file, slowest first.
    pub groups: Vec<GroupResult>,
    /// The 1-minute load average when the bench started and when it ended.
    pub load_before: Option<f64>,
    pub load_after: Option<f64>,
}

impl Report {
    /// The median of the per-hook medians, so each hook weighs the same.
    pub fn median_ms(&self) -> f64 {
        median(&self.timed.iter().map(|r| r.median_ms).collect::<Vec<_>>())
    }

    /// How many hooks the binary answered without their script.
    pub fn native_count(&self) -> usize {
        self.timed.iter().filter(|r| r.native).count()
    }
}

pub fn run_bench(
    exe: &Path,
    scripts_dir: &Path,
    hooks: Vec<Hook>,
    registered: Vec<Group>,
    runs: u32,
    load_before: Option<f64>,
) -> std::io::Result<Report> {
    let root = std::env::temp_dir().join(format!("agentbrew-hook-bench-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let scratch = Scratch(root);
    let home = scratch.0.join("home");
    let work = scratch.0.join("work");
    fs::create_dir_all(&home)?;
    fs::create_dir_all(work.join("src"))?;
    let transcript = scratch.0.join("transcript.jsonl");
    fs::write(&transcript, "")?;
    let log = scratch.0.join("hook-decisions.jsonl");
    let env = Env { exe, scripts_dir, home: &home, work: &work, log: &log };
    // `AGENTBREW_HOOK_NATIVE=0` times the scripts alone, for a comparison.
    let fronts_off = std::env::var_os(MODE_ENV).is_some_and(|mode| mode == "0");
    let mode = fronts_off.then_some("0");

    let mut timed = Vec::new();
    let mut skipped = Vec::new();
    for hook in hooks {
        if let Some(reason) = skip_reason(&hook, scripts_dir) {
            skipped.push((hook, reason));
            continue;
        }
        let Some(event) = fixture_event(&hook, &work, &transcript) else {
            skipped.push((hook.clone(), format!("no fixture for event {}", hook.event)));
            continue;
        };
        // One untimed run warms the file cache, as an agent's second call is.
        let target = Target::Hook(&hook.script);
        time_once(&env, target, event.as_bytes(), mode)?;
        // One more untimed run asks if the front answers this event by itself.
        let native = !fronts_off
            && time_once(&env, target, event.as_bytes(), Some("only"))?.exit != Some(i32::from(EXIT_UNDECIDED));
        let time = time_runs(&env, target, event.as_bytes(), runs, mode)?;
        let tool =
            matches!(hook.event.as_str(), "PreToolUse" | "PostToolUse" | "PostToolUseFailure" | "PermissionDenied")
                .then(|| fixture_tool(hook.matcher.as_deref()));
        timed.push(HookResult {
            median_ms: time.median_ms,
            min_ms: time.min_ms,
            max_ms: time.max_ms,
            exit: time.exit,
            timed_out: time.timed_out,
            native,
            tool,
            hook,
        });
    }
    timed.sort_by(|a, b| b.median_ms.total_cmp(&a.median_ms));
    let mut groups = Vec::new();
    for group in registered {
        // A group is timed like a hook: its event, its matcher, one fixture.
        let as_hook = Hook {
            id: group.checks.join(" "),
            event: group.event.clone(),
            matcher: group.matcher.clone(),
            script: String::new(),
            verdict: String::new(),
        };
        let fixture = (!SESSION_EVENTS.contains(&group.event.as_str()))
            .then(|| fixture_event(&as_hook, &work, &transcript))
            .flatten();
        let Some(event) = fixture else {
            skipped.push((as_hook, format!("a group on {} is not timed", group.event)));
            continue;
        };
        let target = Target::Group(&group.command);
        time_once(&env, target, event.as_bytes(), mode)?;
        // Only `run-group` can answer a whole group without bash.
        let native = !fronts_off
            && !group.command.starts_with("bash ")
            && time_once(&env, target, event.as_bytes(), Some("only"))?.exit == Some(0);
        let time = time_runs(&env, target, event.as_bytes(), runs, mode)?;
        groups.push(GroupResult {
            median_ms: time.median_ms,
            min_ms: time.min_ms,
            max_ms: time.max_ms,
            exit: time.exit,
            timed_out: time.timed_out,
            native,
            group,
        });
    }
    groups.sort_by(|a, b| b.median_ms.total_cmp(&a.median_ms));
    let load_after = load_average();
    Ok(Report { scripts_dir: scripts_dir.to_path_buf(), runs, timed, skipped, groups, load_before, load_after })
}

fn ms(value: f64) -> String {
    format!("{value:.2}")
}

fn load_json(load: Option<f64>) -> String {
    load.map_or("null".to_string(), ms)
}

fn load_text(load: Option<f64>) -> String {
    load.map_or("unknown".to_string(), ms)
}

pub fn to_json(report: &Report) -> String {
    let hooks: Vec<String> = report
        .timed
        .iter()
        .map(|r| {
            format!(
                r#"{{"id":{},"script":{},"event":{},"tool":{},"median_ms":{},"min_ms":{},"max_ms":{},"exit":{},"timed_out":{},"native":{}}}"#,
                json_str(&r.hook.id),
                json_str(&r.hook.script),
                json_str(&r.hook.event),
                r.tool.as_deref().map_or("null".to_string(), json_str),
                ms(r.median_ms),
                ms(r.min_ms),
                ms(r.max_ms),
                r.exit.map_or("null".to_string(), |c| c.to_string()),
                r.timed_out,
                r.native,
            )
        })
        .collect();
    let skipped: Vec<String> = report
        .skipped
        .iter()
        .map(|(h, reason)| format!(r#"{{"id":{},"reason":{}}}"#, json_str(&h.id), json_str(reason)))
        .collect();
    let groups: Vec<String> = report
        .groups
        .iter()
        .map(|r| {
            let checks: Vec<String> = r.group.checks.iter().map(|id| json_str(id)).collect();
            format!(
                r#"{{"event":{},"matcher":{},"checks":[{}],"median_ms":{},"min_ms":{},"max_ms":{},"exit":{},"timed_out":{},"native":{}}}"#,
                json_str(&r.group.event),
                r.group.matcher.as_deref().map_or("null".to_string(), json_str),
                checks.join(","),
                ms(r.median_ms),
                ms(r.min_ms),
                ms(r.max_ms),
                r.exit.map_or("null".to_string(), |c| c.to_string()),
                r.timed_out,
                r.native,
            )
        })
        .collect();
    format!(
        "{{\"median_ms\":{},\"hooks_timed\":{},\"hooks_native\":{},\"runs_per_fixture\":{},\"load_1m_before\":{},\"load_1m_after\":{},\"scripts_dir\":{},\"hooks\":[{}],\"groups\":[{}],\"skipped\":[{}]}}\n",
        ms(report.median_ms()),
        report.timed.len(),
        report.native_count(),
        report.runs,
        load_json(report.load_before),
        load_json(report.load_after),
        json_str(&report.scripts_dir.display().to_string()),
        hooks.join(","),
        groups.join(","),
        skipped.join(","),
    )
}

pub fn to_text(report: &Report) -> String {
    let mut out = format!(
        "median {} ms over {} hooks ({} runs each; each time is one whole `agentbrew-hook run`)\n\
         the binary answered {} of them itself; the others started bash\n\
         1-minute load average: {} before, {} after\n",
        ms(report.median_ms()),
        report.timed.len(),
        report.runs,
        report.native_count(),
        load_text(report.load_before),
        load_text(report.load_after),
    );
    if !report.timed.is_empty() {
        out.push_str("slowest first:\n");
        for r in &report.timed {
            let note = if r.timed_out { " (timed out)" } else { "" };
            let how = if r.native { "native" } else { "bash" };
            out.push_str(&format!("  {:>8} ms  {how:<6}  {} ({}){note}\n", ms(r.median_ms), r.hook.id, r.hook.event));
        }
    }
    if !report.groups.is_empty() {
        out.push_str("dispatcher groups, as sync wrote them, slowest first:\n");
        for r in &report.groups {
            let note = if r.timed_out { " (timed out)" } else { "" };
            let how = if r.native { "native" } else { "bash" };
            out.push_str(&format!(
                "  {:>8} ms  {how:<6}  {} {} ({} checks){note}\n",
                ms(r.median_ms),
                r.group.event,
                r.group.matcher.as_deref().unwrap_or("*"),
                r.group.checks.len(),
            ));
        }
    }
    if !report.skipped.is_empty() {
        out.push_str(&format!("skipped {}:\n", report.skipped.len()));
        for (h, reason) in &report.skipped {
            out.push_str(&format!("  {}: {reason}\n", h.id));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "\
# a comment with - id: fake
hooks:
  - id: no-git-add-all
    description: Block git add -A
    event: PreToolUse
    matcher: Bash
    script: checks/no-git-add-all.sh
    defaultEnabled: false  # opt-in
  - id: perf-record-turn
    event: UserPromptSubmit
    script: checks/perf-record.sh
  - id: gdoc
    event: PreToolUse
    matcher: 'mcp__drive__.*|mcp__other__.*'
    script: checks/gdoc.sh
  - id: no-script
    event: Stop
";

    #[test]
    fn parses_manifest_entries() {
        let hooks = parse_manifest(SAMPLE);
        assert_eq!(hooks.len(), 3, "{hooks:?}");
        assert_eq!(
            hooks[0],
            Hook {
                id: "no-git-add-all".into(),
                event: "PreToolUse".into(),
                matcher: Some("Bash".into()),
                script: "no-git-add-all".into(),
                verdict: String::new(),
            }
        );
        assert_eq!(hooks[1].script, "perf-record");
        assert_eq!(hooks[1].matcher, None);
        assert_eq!(hooks[2].matcher.as_deref(), Some("mcp__drive__.*|mcp__other__.*"));
    }

    #[test]
    fn every_manifest_hook_is_timed_or_skipped_as_session_level() {
        let hooks = manifest_hooks();
        assert!(hooks.len() > 10, "the built-in manifest has hooks");
        let work = Path::new("/w");
        for hook in &hooks {
            let event = &hook.event;
            if SESSION_EVENTS.contains(&event.as_str()) {
                continue;
            }
            assert!(PER_CALL_EVENTS.contains(&event.as_str()), "{}: event {event} has no fixture", hook.id);
            let fixture = fixture_event(hook, work, Path::new("/t.jsonl")).unwrap();
            assert!(fixture.contains(&format!(r#""hook_event_name":"{event}""#)), "{fixture}");
        }
    }

    #[test]
    fn the_fixture_tool_follows_the_matcher() {
        assert_eq!(fixture_tool(Some("Bash")), "Bash");
        assert_eq!(fixture_tool(Some("Write|Edit")), "Write");
        assert_eq!(fixture_tool(Some("Bash|Grep|Glob")), "Bash");
        assert_eq!(fixture_tool(Some("mcp__drive__.*|mcp__x__.*")), "mcp__drive__");
        assert_eq!(fixture_tool(None), "Bash");
        assert_eq!(fixture_tool(Some("*")), "Bash");
    }

    #[test]
    fn fixtures_name_the_tool_and_paths() {
        let hook = |event: &str, matcher: Option<&str>| Hook {
            id: "x".into(),
            event: event.into(),
            matcher: matcher.map(Into::into),
            script: "x".into(),
            verdict: String::new(),
        };
        let work = Path::new("/scratch/work \"q\"");
        let t = Path::new("/scratch/t.jsonl");
        let write = fixture_event(&hook("PreToolUse", Some("Write|Edit")), work, t).unwrap();
        assert!(write.contains(r#""tool_name":"Write""#), "{write}");
        assert!(write.contains(r#"/scratch/work \"q\"/src/example.ts"#), "paths are escaped: {write}");
        let post = fixture_event(&hook("PostToolUse", Some("Bash")), work, t).unwrap();
        assert!(post.contains(r#""tool_response""#), "{post}");
        let stop = fixture_event(&hook("Stop", None), work, t).unwrap();
        assert!(stop.contains(r#""stop_hook_active":false"#) && !stop.contains("tool_name"), "{stop}");
        let prompt = fixture_event(&hook("UserPromptSubmit", None), work, t).unwrap();
        assert!(prompt.contains(r#""prompt""#), "{prompt}");
        assert_eq!(fixture_event(&hook("SessionStart", None), work, t), None);
    }

    #[test]
    fn session_hooks_and_missing_scripts_are_skipped() {
        let dir = Path::new("/no/such/dir");
        let session = Hook {
            id: "s".into(),
            event: "SessionStart".into(),
            matcher: None,
            script: "s".into(),
            verdict: String::new(),
        };
        assert!(skip_reason(&session, dir).unwrap().contains("once per session"));
        let missing =
            Hook { id: "m".into(), event: "Stop".into(), matcher: None, script: "m".into(), verdict: String::new() };
        assert_eq!(skip_reason(&missing, dir).as_deref(), Some("script not deployed"));
        let future = Hook {
            id: "f".into(),
            event: "Elicitation".into(),
            matcher: None,
            script: "f".into(),
            verdict: String::new(),
        };
        assert!(skip_reason(&future, dir).unwrap().contains("no fixture"));
    }

    #[test]
    fn median_of_odd_even_and_unsorted() {
        assert_eq!(median(&[3.0, 1.0, 2.0]), 2.0);
        assert_eq!(median(&[4.0, 1.0, 3.0, 2.0]), 2.5);
        assert!(median(&[]).is_nan());
    }

    #[test]
    fn the_load_average_parses_on_linux_and_macos() {
        assert_eq!(parse_load("0.52 0.58 0.59 1/389 12345\n"), Some(0.52));
        assert_eq!(parse_load("{ 81.62 40.14 25.09 }\n"), Some(81.62));
        assert_eq!(parse_load(""), None);
        assert_eq!(parse_load("{ }"), None);
        assert_eq!(parse_load("high"), None);
        assert_eq!(parse_load("-1 0 0"), None);
    }

    #[test]
    fn the_load_guard_refuses_a_busy_or_unknown_machine() {
        assert_eq!(load_guard(Some(90.0), None), Ok(()), "no limit, no guard");
        assert_eq!(load_guard(None, None), Ok(()));
        assert_eq!(load_guard(Some(3.9), Some(4.0)), Ok(()));
        assert_eq!(load_guard(Some(4.0), Some(4.0)), Ok(()), "the limit itself may run");
        let busy = load_guard(Some(34.5), Some(4.0)).unwrap_err();
        assert!(busy.contains("34.50") && busy.contains("--max-load 4"), "{busy}");
        let unknown = load_guard(None, Some(4.0)).unwrap_err();
        assert!(unknown.contains("cannot read the load average"), "{unknown}");
    }

    #[test]
    fn json_strings_are_escaped() {
        assert_eq!(json_str("a\"b\\c\nd\u{1}"), r#""a\"b\\c\nd\u0001""#);
    }
}
