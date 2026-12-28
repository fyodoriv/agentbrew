//! agentbrew-hook: one native entry point for agentbrew's agent hooks.
//!
//! `agentbrew-hook run <id>` first asks the hook's native front (`fronts.rs`)
//! for a verdict. A front gives only the allow and bypass verdicts that need
//! no child process. For every other event the binary replaces itself with
//! `bash <scripts-dir>/<id>.sh`. The script gets the same stdin, stdout,
//! stderr and environment, so it gives the same verdict as a direct call.
//! `agentbrew-hook bench --fixtures` times every hook on a fixture event.
//! Contract: docs/hook-protocol.md "Native entry point" and "Native fronts".

mod bench;
mod deadline;
mod fronts;
mod group;
mod json;
mod lazy_mcp;
mod native;
mod pins;
mod registered;
mod retry;
mod scan;

use std::env;
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Seek, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::time::Instant;

/// The release job sets AGENTBREW_HOOK_VERSION to the release tag's version.
const VERSION: &str = match option_env!("AGENTBREW_HOOK_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

/// `scripts/build-agentbrew-hook.sh` cannot run a file it cross-builds, so it
/// reads the file's version from these bytes: `agentbrew-hook-version=<v>;`.
#[used]
static VERSION_MARK: [u8; VERSION_MARK_LEN] = version_mark();
const VERSION_MARK_PREFIX: &[u8] = b"agentbrew-hook-version=";
const VERSION_MARK_LEN: usize = VERSION_MARK_PREFIX.len() + VERSION.len() + 1;

const fn version_mark() -> [u8; VERSION_MARK_LEN] {
    let mut mark = [b';'; VERSION_MARK_LEN];
    let mut i = 0;
    while i < VERSION_MARK_PREFIX.len() {
        mark[i] = VERSION_MARK_PREFIX[i];
        i += 1;
    }
    let mut j = 0;
    while j < VERSION.len() {
        mark[i + j] = VERSION.as_bytes()[j];
        j += 1;
    }
    mark
}

/// Overrides the folder that holds the deployed hook scripts.
const SCRIPTS_DIR_ENV: &str = "AGENTBREW_HOOK_SCRIPTS_DIR";

/// Where `agentbrew sync` deploys hook scripts, below the home folder.
const DEFAULT_SCRIPTS_DIR: [&str; 3] = [".claude", "codeassist", "hooks-scripts"];

// Exit 2 means "block" to an agent, so this binary never uses it for its own errors.
const EXIT_USAGE: u8 = 64;
const EXIT_NOT_FOUND: u8 = 127;
/// `bench --max-load` on a busy machine: try again later (EX_TEMPFAIL).
const EXIT_BUSY: u8 = 75;

const USAGE: &str = "\
agentbrew-hook: one native entry point for agentbrew's agent hooks

Usage:
  agentbrew-hook lazy-mcp [--npm-bin <name>] <command> [args...]
                             Start a stdio MCP server on first use.
  agentbrew-hook run <id>    Run the hook <id> on the hook event from stdin. The
                             binary gives a cheap allow or bypass verdict itself,
                             and the block of retry-failed-before-stop; for every
                             other event it runs the script <id>.sh.
                             The output and exit code are the hook's own.
  agentbrew-hook run-group <id>...
                             Run the checks of one dispatcher group in order.
                             The binary answers each leading check that it can.
                             From the first check that needs its script, the
                             dispatcher dispatch.sh runs the rest.
  agentbrew-hook run-dotfiles <id>
                             Execute ~/.config/dotfiles/hooks/<id>.sh directly
                             with its own interpreter.
  agentbrew-hook bench [--fixtures] [--json] [--runs <n>] [--max-load <n>]
                             Time every hook, and every dispatcher group in
                             ~/.claude/settings.json, on a fixture event. Print the
                             median (default 5 runs each) and the load average.
                             --max-load refuses to run, with exit 75, when the
                             1-minute load average is above <n>.
  agentbrew-hook pins --check <dir> [id=source ...]
                             List deployed hooks with stale pins, or check the
                             given sources against the libraries in <dir>/lib.
  agentbrew-hook --version   Print the version.
  agentbrew-hook --help      Print this help.

A PreToolUse hook that nears the time limit of its command in
~/.claude/settings.json is stopped before Claude Code gives up on it. A guard
then exits 2.

Scripts folder: $AGENTBREW_HOOK_SCRIPTS_DIR, else ~/.claude/codeassist/hooks-scripts.
AGENTBREW_HOOK_NATIVE=0 always runs the script. AGENTBREW_HOOK_NATIVE=only never
runs it: an event that needs the script exits 75.
Exit codes: the hook's own; 64 for a usage error; 127 when the script or bash is missing
(for bench: when no hook script is deployed).
";

#[derive(Debug, PartialEq)]
enum Action {
    Help,
    Version,
    Run(String),
    RunGroup(Vec<String>),
    RunDotfiles(String),
    Bench(bench::Options),
    Pins(PathBuf, Vec<(String, PathBuf)>),
}

/// What the arguments ask for, or why they are wrong.
fn parse_args(args: &[OsString]) -> Result<Action, String> {
    let words: Vec<&str> = args.iter().map(|arg| arg.to_str().unwrap_or("")).collect();
    match words.as_slice() {
        ["--help" | "-h"] => Ok(Action::Help),
        ["--version" | "-V"] => Ok(Action::Version),
        ["run", id] if is_hook_id(id) => Ok(Action::Run((*id).to_string())),
        ["run-dotfiles", id] if is_hook_id(id) => Ok(Action::RunDotfiles((*id).to_string())),
        ["run-dotfiles", ..] => Err("run-dotfiles takes one hook id".to_string()),
        ["run", id] => Err(format!("not a hook id: {id:?}")),
        ["run", ..] => Err("run takes one hook id".to_string()),
        ["run-group", ids @ ..] if !ids.is_empty() && ids.iter().all(|id| is_hook_id(id)) => {
            Ok(Action::RunGroup(ids.iter().map(ToString::to_string).collect()))
        }
        ["run-group", ..] => Err("run-group takes one or more hook ids".to_string()),
        ["pins", "--check", dir, sources @ ..] if !dir.is_empty() => {
            let mut files = Vec::new();
            for source in sources {
                let Some((id, path)) = source.split_once('=') else {
                    return Err("expected id=source".into());
                };
                if !is_hook_id(id) || path.is_empty() {
                    return Err("invalid hook source".into());
                }
                files.push((id.to_string(), PathBuf::from(path)));
            }
            Ok(Action::Pins(PathBuf::from(*dir), files))
        }
        ["bench", flags @ ..] => parse_bench(flags).map(Action::Bench),
        [] => Err("no command given".to_string()),
        [other, ..] => Err(format!("unknown command: {other:?}")),
    }
}

/// `--fixtures` names the only input today, the built-in fixture events.
fn parse_bench(flags: &[&str]) -> Result<bench::Options, String> {
    let mut options = bench::Options { json: false, runs: bench::DEFAULT_RUNS, max_load: None };
    let mut rest = flags.iter();
    while let Some(flag) = rest.next() {
        match *flag {
            "--fixtures" => {}
            "--json" => options.json = true,
            "--runs" => {
                let n = rest.next().ok_or("--runs takes a number")?;
                options.runs = n
                    .parse()
                    .ok()
                    .filter(|n| (1..=bench::MAX_RUNS).contains(n))
                    .ok_or_else(|| format!("--runs takes 1 to {}, not {n:?}", bench::MAX_RUNS))?;
            }
            "--max-load" => {
                let n = rest.next().ok_or("--max-load takes a number")?;
                let max = n
                    .parse::<f64>()
                    .ok()
                    .filter(|n| n.is_finite() && *n > 0.0)
                    .ok_or_else(|| format!("--max-load takes a number above 0, not {n:?}"))?;
                options.max_load = Some(max);
            }
            other => return Err(format!("unknown bench flag: {other:?}")),
        }
    }
    Ok(options)
}

/// A hook id names one script in the scripts folder, so it must not be a path.
fn is_hook_id(id: &str) -> bool {
    let mut chars = id.chars();
    chars.next().is_some_and(|first| first.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// The folder that holds the hook scripts: the override, else the deploy folder.
fn scripts_dir(override_dir: Option<&OsStr>, home: Option<&OsStr>) -> Option<PathBuf> {
    if let Some(dir) = override_dir.filter(|dir| !dir.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    let home = home.filter(|home| !home.is_empty())?;
    Some(DEFAULT_SCRIPTS_DIR.iter().fold(PathBuf::from(home), |path, part| path.join(part)))
}

fn script_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.sh"))
}

fn fail(code: u8, message: &str) -> ExitCode {
    // A closed stderr must not turn an error into a panic.
    let _ = writeln!(io::stderr(), "agentbrew-hook: {message}");
    ExitCode::from(code)
}

fn env_scripts_dir() -> Result<PathBuf, ExitCode> {
    let override_dir = env::var_os(SCRIPTS_DIR_ENV);
    let home = env::var_os("HOME");
    scripts_dir(override_dir.as_deref(), home.as_deref())
        .ok_or_else(|| fail(EXIT_NOT_FOUND, &format!("HOME is not set; set {SCRIPTS_DIR_ENV}")))
}

/// Dotfiles hooks choose their interpreter by shebang. Never use a deployed
/// script or a native front with the same ID.
fn run_dotfiles(id: &str) -> ExitCode {
    if env::var_os(native::MODE_ENV).as_deref() == Some(OsStr::new("only")) {
        return ExitCode::from(native::EXIT_UNDECIDED);
    }
    let Some(home) = env::var_os("HOME").map(PathBuf::from).filter(|path| path.is_absolute()) else {
        return fail(EXIT_NOT_FOUND, "run-dotfiles needs an absolute HOME");
    };
    let script = script_path(&home.join(".config/dotfiles/hooks"), id);
    if let Some(limit) = deadline::limit() {
        if script.is_file() {
            let started = Instant::now();
            let event = deadline::read_event(None);
            return deadline::run(Command::new(&script), event, &[id.to_string()], &limit, started);
        }
    }
    let error = Command::new(&script).exec();
    fail(EXIT_NOT_FOUND, &format!("cannot start {}: {error}", script.display()))
}

fn run(id: &str) -> ExitCode {
    let dir = match env_scripts_dir() {
        Ok(dir) => dir,
        Err(code) => return code,
    };
    let script = script_path(&dir, id);
    if !script.is_file() {
        return fail(
            EXIT_NOT_FOUND,
            &format!("no hook script {}; run `agentbrew sync` to deploy it", script.display()),
        );
    }
    let mode = native_mode();
    let mut read = None;
    if mode != "0" {
        if let Some(front) = fronts::find(id) {
            match native::attempt(front, &script) {
                native::Attempt::Exit(code) => return ExitCode::from(code),
                native::Attempt::Fallback(stdin) => read = stdin,
            }
        }
        if mode == "only" {
            return ExitCode::from(native::EXIT_UNDECIDED);
        }
    }
    start_bash(&[script.into_os_string()], read, &[id.to_string()])
}

fn native_mode() -> String {
    env::var_os(native::MODE_ENV).and_then(|mode| mode.into_string().ok()).unwrap_or_default()
}

/// Replaces this process with `bash <args>`: a hook script, or the dispatcher.
/// `args` starts with that script. `read` is the stdin that a front has taken;
/// bash gets it again. `ids` are the hooks that bash runs. A command with a
/// known time limit keeps this process as the parent ([`deadline`]).
fn start_bash(args: &[OsString], read: Option<Vec<u8>>, ids: &[String]) -> ExitCode {
    let mut bash = Command::new("bash");
    bash.args(args);
    if let Some(limit) = deadline::limit() {
        let started = Instant::now();
        return deadline::run(bash, deadline::read_event(read), ids, &limit, started);
    }
    let script = Path::new(&args[0]);
    match read {
        None => {}
        Some(input) if input.is_empty() => {
            bash.stdin(Stdio::null());
        }
        Some(input) => match replay_file(&input) {
            Ok(file) => {
                bash.stdin(Stdio::from(file));
            }
            Err(_) => return pipe_script(bash, script, &input),
        },
    }
    // exec returns only when it fails: on success bash takes over this process.
    let error = bash.exec();
    fail(EXIT_NOT_FOUND, &format!("cannot start bash for {}: {error}", script.display()))
}

/// The hook event in a file that has no name any more, open at its start. A
/// file keeps `exec`: no process stays between the agent and the script.
fn replay_file(input: &[u8]) -> io::Result<File> {
    let dir = env::temp_dir();
    let mut last = io::Error::other("no attempt");
    for attempt in 0..4u32 {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.subsec_nanos());
        let path = dir.join(format!("agentbrew-hook-{}-{nanos}-{attempt}", std::process::id()));
        // `create_new` refuses a path that exists, a symlink included.
        match OpenOptions::new().read(true).write(true).create_new(true).mode(0o600).open(&path) {
            Ok(mut file) => {
                let removed = fs::remove_file(&path);
                file.write_all(input)?;
                file.rewind()?;
                removed?;
                return Ok(file);
            }
            Err(error) => last = error,
        }
    }
    Err(last)
}

/// The slow way, for a machine with no usable temp folder: stay as the
/// parent, write the event to a pipe and pass the script's exit code on.
fn pipe_script(mut bash: Command, script: &Path, input: &[u8]) -> ExitCode {
    let mut child = match bash.stdin(Stdio::piped()).spawn() {
        Ok(child) => child,
        Err(error) => return fail(EXIT_NOT_FOUND, &format!("cannot start bash for {}: {error}", script.display())),
    };
    if let Some(mut stdin) = child.stdin.take() {
        // A script that stops reading early is not an error.
        let _ = stdin.write_all(input);
    }
    match child.wait() {
        Ok(status) => ExitCode::from(exit_byte(status.code(), status.signal())),
        Err(error) => fail(EXIT_NOT_FOUND, &format!("cannot wait for {}: {error}", script.display())),
    }
}

/// The exit code a shell reports: the code, or 128 plus the signal.
fn exit_byte(code: Option<i32>, signal: Option<i32>) -> u8 {
    let value = code.unwrap_or_else(|| 128 + signal.unwrap_or(0));
    u8::try_from(value & 0xff).unwrap_or(1)
}

fn run_bench(options: &bench::Options) -> ExitCode {
    let dir = match env_scripts_dir() {
        Ok(dir) => dir,
        Err(code) => return code,
    };
    let exe = match env::current_exe() {
        Ok(exe) => exe,
        Err(error) => return fail(EXIT_NOT_FOUND, &format!("cannot find this binary: {error}")),
    };
    let load = bench::load_average();
    if let Err(problem) = bench::load_guard(load, options.max_load) {
        return fail(EXIT_BUSY, &problem);
    }
    // The groups sync wrote for this user; no file means no group to time.
    let settings = env::var_os("HOME").map(|home| PathBuf::from(home).join(".claude/settings.json"));
    let groups = settings
        .and_then(|path| fs::read_to_string(path).ok())
        .map_or_else(Vec::new, |text| registered::groups(&text, &dir));
    let report = match bench::run_bench(&exe, &dir, bench::manifest_hooks(), groups, options.runs, load) {
        Ok(report) => report,
        Err(error) => return fail(EXIT_NOT_FOUND, &format!("bench failed: {error}")),
    };
    if report.timed.is_empty() {
        return fail(
            EXIT_NOT_FOUND,
            &format!("no hook scripts to time in {}; run `agentbrew sync` to deploy them", dir.display()),
        );
    }
    let text = if options.json { bench::to_json(&report) } else { bench::to_text(&report) };
    let _ = io::stdout().write_all(text.as_bytes());
    ExitCode::SUCCESS
}

fn check_pins(dir: &Path, sources: &[(String, PathBuf)]) -> ExitCode {
    if !dir.is_dir() {
        return fail(EXIT_NOT_FOUND, "hook directory not found");
    }
    let lib = dir.join("lib");
    for front in fronts::FRONTS {
        let stale = if sources.is_empty() {
            let script = script_path(dir, front.id);
            script.exists() && !native::pins_match(front, &script)
        } else {
            let Some((_, path)) = sources.iter().find(|(id, _)| id == front.id) else { continue };
            !native::pins_match_in(front, path, &lib)
        };
        if stale {
            let _ = writeln!(io::stdout(), "{}", front.id);
        }
    }
    ExitCode::SUCCESS
}

fn main() -> ExitCode {
    let args: Vec<OsString> = env::args_os().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "lazy-mcp") {
        return lazy_mcp::run(&args[1..]);
    }
    match parse_args(&args) {
        Ok(Action::Help) => {
            let _ = io::stdout().write_all(USAGE.as_bytes());
            ExitCode::SUCCESS
        }
        Ok(Action::Version) => {
            let _ = writeln!(io::stdout(), "{VERSION}");
            ExitCode::SUCCESS
        }
        Ok(Action::Run(id)) => run(&id),
        Ok(Action::RunGroup(ids)) => group::run(&ids),
        Ok(Action::RunDotfiles(id)) => run_dotfiles(&id),
        Ok(Action::Pins(dir, sources)) => check_pins(&dir, &sources),
        Ok(Action::Bench(options)) => run_bench(&options),
        Err(problem) => {
            let _ = writeln!(io::stderr(), "agentbrew-hook: {problem}\n\n{USAGE}");
            ExitCode::from(EXIT_USAGE)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(words: &[&str]) -> Vec<OsString> {
        words.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_each_command() {
        assert_eq!(parse_args(&args(&["--help"])), Ok(Action::Help));
        assert_eq!(parse_args(&args(&["-h"])), Ok(Action::Help));
        assert_eq!(parse_args(&args(&["--version"])), Ok(Action::Version));
        assert_eq!(parse_args(&args(&["-V"])), Ok(Action::Version));
        assert_eq!(parse_args(&args(&["run", "no-git-add-all"])), Ok(Action::Run("no-git-add-all".to_string())));
        assert_eq!(parse_args(&args(&["run-group", "a", "b"])), Ok(Action::RunGroup(vec!["a".into(), "b".into()])));
    }

    #[test]
    fn parses_bench_flags() {
        let default = bench::Options { json: false, runs: bench::DEFAULT_RUNS, max_load: None };
        assert_eq!(parse_args(&args(&["bench"])), Ok(Action::Bench(default.clone())));
        assert_eq!(parse_args(&args(&["bench", "--fixtures"])), Ok(Action::Bench(default)));
        assert_eq!(
            parse_args(&args(&["bench", "--fixtures", "--json", "--runs", "9"])),
            Ok(Action::Bench(bench::Options { json: true, runs: 9, max_load: None }))
        );
        assert_eq!(
            parse_args(&args(&["bench", "--max-load", "4"])),
            Ok(Action::Bench(bench::Options { json: false, runs: bench::DEFAULT_RUNS, max_load: Some(4.0) }))
        );
    }

    #[test]
    fn rejects_wrong_arguments() {
        assert!(parse_args(&args(&[])).is_err());
        assert!(parse_args(&args(&["run"])).is_err());
        assert!(parse_args(&args(&["run", "a", "b"])).is_err());
        assert!(parse_args(&args(&["run-group"])).is_err());
        assert!(parse_args(&args(&["run-group", "a", "../b"])).is_err());
        assert!(parse_args(&args(&["run-group", "--front", "a"])).is_err());
        assert!(parse_args(&args(&["bench", "--runs"])).is_err());
        assert!(parse_args(&args(&["bench", "--runs", "0"])).is_err());
        assert!(parse_args(&args(&["bench", "--runs", "x"])).is_err());
        assert!(parse_args(&args(&["bench", "--slow"])).is_err());
        assert!(parse_args(&args(&["bench", "--max-load"])).is_err());
        assert!(parse_args(&args(&["bench", "--max-load", "0"])).is_err());
        assert!(parse_args(&args(&["bench", "--max-load", "-1"])).is_err());
        assert!(parse_args(&args(&["bench", "--max-load", "inf"])).is_err());
        assert!(parse_args(&args(&["bench", "--max-load", "x"])).is_err());
        assert!(parse_args(&args(&["--version", "extra"])).is_err());
    }

    #[test]
    fn a_hook_id_is_never_a_path() {
        for id in ["no-git-add-all", "a", "perf_record", "x9"] {
            assert!(is_hook_id(id), "{id}");
        }
        for id in ["", ".", "..", "../x", "a/b", "/etc/passwd", "-x", "_x", "a.sh", "a b", "é"] {
            assert!(!is_hook_id(id), "{id}");
            assert!(parse_args(&args(&["run", id])).is_err(), "{id}");
        }
    }

    #[test]
    fn the_override_wins_over_the_home_folder() {
        let dir = scripts_dir(Some(OsStr::new("/scratch/hooks")), Some(OsStr::new("/home/me")));
        assert_eq!(dir, Some(PathBuf::from("/scratch/hooks")));
    }

    #[test]
    fn the_default_is_the_deploy_folder_below_home() {
        let expected = PathBuf::from("/home/me/.claude/codeassist/hooks-scripts");
        assert_eq!(scripts_dir(None, Some(OsStr::new("/home/me"))), Some(expected.clone()));
        // An empty override is the same as none.
        assert_eq!(scripts_dir(Some(OsStr::new("")), Some(OsStr::new("/home/me"))), Some(expected));
    }

    #[test]
    fn no_home_and_no_override_gives_no_folder() {
        assert_eq!(scripts_dir(None, None), None);
        assert_eq!(scripts_dir(None, Some(OsStr::new(""))), None);
    }

    #[test]
    fn the_script_is_the_id_plus_sh() {
        assert_eq!(script_path(Path::new("/d"), "no-git-add-all"), PathBuf::from("/d/no-git-add-all.sh"));
    }

    #[test]
    fn own_error_codes_never_mean_block() {
        assert_ne!(EXIT_USAGE, 2);
        assert_ne!(EXIT_NOT_FOUND, 2);
    }

    #[test]
    fn the_version_mark_holds_the_version() {
        assert_eq!(VERSION_MARK, *format!("agentbrew-hook-version={VERSION};").as_bytes());
    }

    #[test]
    fn the_version_is_a_release_version() {
        let parts: Vec<&str> = VERSION.split('.').collect();
        assert_eq!(parts.len(), 3, "{VERSION}");
        assert!(parts.iter().all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit())));
    }
}
