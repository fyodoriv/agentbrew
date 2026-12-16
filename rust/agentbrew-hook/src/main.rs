//! agentbrew-hook: one native entry point for agentbrew's agent hooks.
//!
//! `agentbrew-hook run <id>` replaces itself with `bash <scripts-dir>/<id>.sh`.
//! The hook script inherits stdin, stdout, stderr and the environment, so it
//! reads the same hook event and gives the same verdict as a direct call.
//! `agentbrew-hook bench --fixtures` times every hook on a fixture event.
//! Contract: docs/hook-protocol.md "Native entry point".

mod bench;

use std::env;
use std::ffi::{OsStr, OsString};
use std::io::{self, Write};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

/// The release job sets AGENTBREW_HOOK_VERSION to the release tag's version.
const VERSION: &str = match option_env!("AGENTBREW_HOOK_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

/// Overrides the folder that holds the deployed hook scripts.
const SCRIPTS_DIR_ENV: &str = "AGENTBREW_HOOK_SCRIPTS_DIR";

/// Where `agentbrew sync` deploys hook scripts, below the home folder.
const DEFAULT_SCRIPTS_DIR: [&str; 3] = [".claude", "codeassist", "hooks-scripts"];

// Exit 2 means "block" to an agent, so this binary never uses it for its own errors.
const EXIT_USAGE: u8 = 64;
const EXIT_NOT_FOUND: u8 = 127;

const USAGE: &str = "\
agentbrew-hook: one native entry point for agentbrew's agent hooks

Usage:
  agentbrew-hook run <id>    Run the hook script <id>.sh on the hook event from stdin.
                             Its output and exit code are the hook's own.
  agentbrew-hook bench [--fixtures] [--json] [--runs <n>]
                             Time every hook on a fixture event, bash start
                             included, and print the median (default 5 runs each).
  agentbrew-hook --version   Print the version.
  agentbrew-hook --help      Print this help.

Scripts folder: $AGENTBREW_HOOK_SCRIPTS_DIR, else ~/.claude/codeassist/hooks-scripts.
Exit codes: the hook's own; 64 for a usage error; 127 when the script or bash is missing
(for bench: when no hook script is deployed).
";

#[derive(Debug, PartialEq)]
enum Action {
    Help,
    Version,
    Run(String),
    Bench(bench::Options),
}

/// What the arguments ask for, or why they are wrong.
fn parse_args(args: &[OsString]) -> Result<Action, String> {
    let words: Vec<&str> = args.iter().map(|arg| arg.to_str().unwrap_or("")).collect();
    match words.as_slice() {
        ["--help" | "-h"] => Ok(Action::Help),
        ["--version" | "-V"] => Ok(Action::Version),
        ["run", id] if is_hook_id(id) => Ok(Action::Run((*id).to_string())),
        ["run", id] => Err(format!("not a hook id: {id:?}")),
        ["run", ..] => Err("run takes one hook id".to_string()),
        ["bench", flags @ ..] => parse_bench(flags).map(Action::Bench),
        [] => Err("no command given".to_string()),
        [other, ..] => Err(format!("unknown command: {other:?}")),
    }
}

/// `--fixtures` names the only input today, the built-in fixture events.
fn parse_bench(flags: &[&str]) -> Result<bench::Options, String> {
    let mut options = bench::Options { json: false, runs: bench::DEFAULT_RUNS };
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
    // exec returns only when it fails: on success bash takes over this process.
    let error = Command::new("bash").arg(&script).exec();
    fail(EXIT_NOT_FOUND, &format!("cannot start bash for {}: {error}", script.display()))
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
    let report = match bench::run_bench(&exe, &dir, bench::manifest_hooks(), options.runs) {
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

fn main() -> ExitCode {
    let args: Vec<OsString> = env::args_os().skip(1).collect();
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
        assert_eq!(
            parse_args(&args(&["run", "no-git-add-all"])),
            Ok(Action::Run("no-git-add-all".to_string()))
        );
    }

    #[test]
    fn parses_bench_flags() {
        let default = bench::Options { json: false, runs: bench::DEFAULT_RUNS };
        assert_eq!(parse_args(&args(&["bench"])), Ok(Action::Bench(default.clone())));
        assert_eq!(parse_args(&args(&["bench", "--fixtures"])), Ok(Action::Bench(default)));
        assert_eq!(
            parse_args(&args(&["bench", "--fixtures", "--json", "--runs", "9"])),
            Ok(Action::Bench(bench::Options { json: true, runs: 9 }))
        );
    }

    #[test]
    fn rejects_wrong_arguments() {
        assert!(parse_args(&args(&[])).is_err());
        assert!(parse_args(&args(&["run"])).is_err());
        assert!(parse_args(&args(&["run", "a", "b"])).is_err());
        assert!(parse_args(&args(&["bench", "--runs"])).is_err());
        assert!(parse_args(&args(&["bench", "--runs", "0"])).is_err());
        assert!(parse_args(&args(&["bench", "--runs", "x"])).is_err());
        assert!(parse_args(&args(&["bench", "--slow"])).is_err());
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
    fn the_version_is_a_release_version() {
        let parts: Vec<&str> = VERSION.split('.').collect();
        assert_eq!(parts.len(), 3, "{VERSION}");
        assert!(parts.iter().all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit())));
    }
}
