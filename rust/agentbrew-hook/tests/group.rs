//! `agentbrew-hook run-group` must give exactly what `dispatch.sh` gives.
//! These cases need `bash` and `jq`, as the hook scripts do.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_agentbrew-hook");

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap().map(Result::unwrap) {
        if entry.file_type().unwrap().is_file() {
            fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
        }
    }
}

/// The deployed layout: `dispatch.sh`, the check scripts and `lib/` in one folder.
fn deploy(name: &str) -> Scratch {
    let root = std::env::temp_dir().join(format!("agentbrew-hook-group-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let hooks = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../hooks");
    copy_dir(&hooks.join("checks"), &root.join("s"));
    copy_dir(&hooks.join("lib"), &root.join("s/lib"));
    fs::copy(hooks.join("dispatch.sh"), root.join("s/dispatch.sh")).unwrap();
    fs::create_dir_all(root.join("home")).unwrap();
    Scratch(root)
}

#[derive(Debug, PartialEq)]
struct Outcome {
    code: Option<i32>,
    stdout: String,
    stderr: String,
    /// The decision-log rows without their timestamps.
    rows: Vec<String>,
}

fn run(mut command: Command, scratch: &Scratch, env: &[(&str, &str)], event: &str) -> Outcome {
    let log = scratch.0.join("decisions.jsonl");
    let _ = fs::remove_file(&log);
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("HOME", scratch.0.join("home"))
        .env("TMPDIR", &scratch.0)
        .env("AGENTBREW_HOOK_SCRIPTS_DIR", scratch.0.join("s"))
        .env("HOOK_DECISIONS_LOG", &log)
        .envs(env.iter().copied())
        .current_dir(&scratch.0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().unwrap();
    // A hook may exit before it reads its event; that is not a test error.
    let _ = child.stdin.take().unwrap().write_all(event.as_bytes());
    let output = child.wait_with_output().unwrap();
    let rows = fs::read_to_string(&log)
        .unwrap_or_default()
        .lines()
        .map(|row| row.split_once("\",").map_or(row, |(_, rest)| rest).to_string())
        .collect();
    Outcome {
        code: output.status.code(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        rows,
    }
}

fn group(scratch: &Scratch, ids: &[&str], env: &[(&str, &str)], event: &str) -> Outcome {
    let mut command = Command::new(BIN);
    command.arg("run-group").args(ids);
    run(command, scratch, env, event)
}

fn dispatcher(scratch: &Scratch, ids: &[&str], event: &str) -> Outcome {
    let mut command = Command::new("bash");
    command.arg(scratch.0.join("s/dispatch.sh")).args(ids);
    run(command, scratch, &[], event)
}

fn bash_event(command: &str) -> String {
    format!(
        r#"{{"session_id":"s-1","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{{"command":"{command}"}}}}"#
    )
}

const CHECKS: [&str; 4] = ["no-shell-xtrace", "no-git-add-all", "no-commit-no-verify", "poll-loop-hint"];

#[test]
fn a_harmless_command_starts_no_bash() {
    let scratch = deploy("native");
    // With no dispatcher there, a run that needed bash would exit 127.
    fs::remove_file(scratch.0.join("s/dispatch.sh")).unwrap();
    let out = group(&scratch, &CHECKS, &[], &bash_event("ls"));
    assert_eq!((out.code, out.stdout.as_str(), out.stderr.as_str()), (Some(0), "", ""));
    assert_eq!(out.rows.len(), CHECKS.len(), "{:?}", out.rows);
}

#[test]
fn a_group_gives_the_dispatchers_result_and_rows() {
    let scratch = deploy("block");
    for command in ["git add -A", "git commit --no-verify -m x", "ls"] {
        let event = bash_event(command);
        assert_eq!(group(&scratch, &CHECKS, &[], &event), dispatcher(&scratch, &CHECKS, &event), "{command}");
    }
    assert_eq!(group(&scratch, &CHECKS, &[], &bash_event("git add -A")).code, Some(2));
}

#[test]
fn a_check_without_a_script_is_reported_and_the_rest_still_run() {
    let scratch = deploy("missing");
    let ids = ["no-shell-xtrace", "not-deployed", "no-git-add-all"];
    let out = group(&scratch, &ids, &[], &bash_event("git add -A"));
    assert_eq!(out.code, Some(2), "{out:?}");
    assert!(out.stderr.contains("no script for check not-deployed"), "{}", out.stderr);
}

#[test]
fn native_0_asks_no_front() {
    let scratch = deploy("off");
    // With no dispatcher there, only a run that skips the fronts exits 127 here.
    fs::remove_file(scratch.0.join("s/dispatch.sh")).unwrap();
    let out = group(&scratch, &CHECKS, &[("AGENTBREW_HOOK_NATIVE", "0")], &bash_event("ls"));
    assert_eq!(out.code, Some(127), "{out:?}");
    assert!(out.rows.is_empty(), "{:?}", out.rows);
}

#[test]
fn the_native_modes_hold_for_a_group() {
    let scratch = deploy("modes");
    let only = [("AGENTBREW_HOOK_NATIVE", "only")];
    assert_eq!(group(&scratch, &CHECKS, &only, &bash_event("ls")).code, Some(0));
    assert_eq!(group(&scratch, &CHECKS, &only, &bash_event("git add -A")).code, Some(75));
    let off = [("AGENTBREW_HOOK_NATIVE", "0")];
    assert_eq!(group(&scratch, &CHECKS, &off, &bash_event("git add -A")).code, Some(2));
}
