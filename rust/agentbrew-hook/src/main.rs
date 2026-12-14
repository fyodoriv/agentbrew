//! agentbrew-hook: one native entry point for agentbrew's agent hooks.
//!
//! `agentbrew-hook run <id>` replaces itself with `bash <scripts-dir>/<id>.sh`.
//! The hook script inherits stdin, stdout, stderr and the environment, so it
//! reads the same hook event and gives the same verdict as a direct call.
//! Contract: docs/hook-protocol.md "Native entry point".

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
  agentbrew-hook --version   Print the version.
  agentbrew-hook --help      Print this help.

Scripts folder: $AGENTBREW_HOOK_SCRIPTS_DIR, else ~/.claude/codeassist/hooks-scripts.
Exit codes: the hook's own; 64 for a usage error; 127 when the script or bash is missing.
";

#[derive(Debug, PartialEq)]
enum Action {
    Help,
    Version,
    Run(String),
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
        [] => Err("no command given".to_string()),
        [other, ..] => Err(format!("unknown command: {other:?}")),
    }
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

fn run(id: &str) -> ExitCode {
    let override_dir = env::var_os(SCRIPTS_DIR_ENV);
    let home = env::var_os("HOME");
    let Some(dir) = scripts_dir(override_dir.as_deref(), home.as_deref()) else {
        return fail(EXIT_NOT_FOUND, &format!("HOME is not set; set {SCRIPTS_DIR_ENV}"));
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
    fn rejects_wrong_arguments() {
        assert!(parse_args(&args(&[])).is_err());
        assert!(parse_args(&args(&["run"])).is_err());
        assert!(parse_args(&args(&["run", "a", "b"])).is_err());
        assert!(parse_args(&args(&["bench"])).is_err());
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
