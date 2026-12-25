//! The runner ends before the agent's time limit, so a late guard refuses
//! instead of being ignored.

use std::fs;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_agentbrew-hook");

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// A home with the command in Claude's settings under a limit of `timeout` seconds.
fn scratch(name: &str, args: &[&str], timeout: u32) -> Scratch {
    let root = std::env::temp_dir().join(format!("agentbrew-hook-late-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(root.join(".claude")).unwrap();
    fs::create_dir_all(root.join(".config/dotfiles/hooks")).unwrap();
    let command = format!("{BIN} {}", args.join(" "));
    let settings = format!(
        r#"{{"hooks":{{"PreToolUse":[{{"matcher":"Bash","hooks":[{{"type":"command","command":"{command}","timeout":{timeout}}}]}}]}}}}"#
    );
    fs::write(root.join(".claude/settings.json"), settings).unwrap();
    Scratch(root)
}

fn script(path: PathBuf, body: &str) {
    fs::write(&path, format!("#!/bin/bash\n{body}\n")).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
}

/// A hook that hangs with a child of its own, and records both pids.
const HANG: &str = r#"sleep 30 & echo "$$ $!" >"$HOME/pids"; wait"#;

fn run(scratch: &Scratch, args: &[&str], event: &str) -> (Output, Duration) {
    let started = Instant::now();
    let mut child = Command::new(BIN)
        .args(args)
        .env_remove("CLAUDE_CONFIG_DIR")
        .env("HOME", &scratch.0)
        .env("TMPDIR", &scratch.0)
        .env("AGENTBREW_HOOK_SCRIPTS_DIR", &scratch.0)
        .env("HOOK_DECISIONS_LOG", scratch.0.join("decisions.jsonl"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let _ = child.stdin.take().unwrap().write_all(event.as_bytes());
    let output = child.wait_with_output().unwrap();
    (output, started.elapsed())
}

const EVENT: &str =
    r#"{"session_id":"s-1","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"x"}}"#;

fn assert_no_process_left(scratch: &Scratch) {
    let pids = fs::read_to_string(scratch.0.join("pids")).unwrap();
    for pid in pids.split_whitespace() {
        // A killed process can stay a zombie until its new parent reaps it.
        let gone = (0..50).any(|_| {
            let state = Command::new("ps").args(["-o", "stat=", "-p", pid]).output().unwrap();
            let state = String::from_utf8_lossy(&state.stdout).trim().to_string();
            let gone = state.is_empty() || state.starts_with('Z');
            if !gone {
                std::thread::sleep(Duration::from_millis(100));
            }
            gone
        });
        assert!(gone, "process {pid} is left");
    }
}

fn log(scratch: &Scratch) -> String {
    fs::read_to_string(scratch.0.join("decisions.jsonl")).unwrap_or_default()
}

#[test]
fn a_late_block_guard_refuses_and_leaves_no_process() {
    let args = ["run", "no-git-add-all"];
    let scratch = scratch("block", &args, 2);
    script(scratch.0.join("no-git-add-all.sh"), HANG);
    let (out, took) = run(&scratch, &args, EVENT);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(2), "{stderr}");
    assert!(stderr.contains("'no-git-add-all' did not answer in 1.6 s"), "{stderr}");
    assert!(stderr.contains("Write tool"), "{stderr}");
    assert!(took < Duration::from_secs(10), "{took:?}");
    assert_no_process_left(&scratch);
    let row = log(&scratch);
    assert!(row.contains(r#""hookId":"no-git-add-all","decision":"block","reason":"late: "#), "{row}");
    assert!(row.contains(r#""sessionId":"s-1""#), "{row}");
}

#[test]
fn a_late_dotfiles_hook_refuses() {
    let args = ["run-dotfiles", "bash-hooks"];
    let scratch = scratch("dotfiles", &args, 2);
    script(scratch.0.join(".config/dotfiles/hooks/bash-hooks.sh"), HANG);
    let (out, _) = run(&scratch, &args, EVENT);
    assert_eq!(out.status.code(), Some(2), "{}", String::from_utf8_lossy(&out.stderr));
    assert_no_process_left(&scratch);
}

#[test]
fn a_late_group_names_the_check_that_hung() {
    let args = ["run-group", "no-shell-xtrace", "no-git-add-all"];
    let scratch = scratch("group", &args, 3);
    let hooks = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../hooks");
    fs::copy(hooks.join("dispatch.sh"), scratch.0.join("dispatch.sh")).unwrap();
    script(scratch.0.join("no-shell-xtrace.sh"), "exit 0");
    script(scratch.0.join("no-git-add-all.sh"), HANG);
    let (out, _) = run(&scratch, &args, EVENT);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(2), "{stderr}");
    assert!(stderr.contains("safety hook 'no-git-add-all'"), "{stderr}");
    assert_no_process_left(&scratch);
}

#[test]
fn a_late_advice_hook_only_says_so() {
    let args = ["run", "gh-pr-body-attribution"];
    let scratch = scratch("advice", &args, 2);
    script(scratch.0.join("gh-pr-body-attribution.sh"), HANG);
    let (out, _) = run(&scratch, &args, EVENT);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(0), "{stderr}");
    assert_eq!(stderr.lines().count(), 1, "{stderr}");
    assert!(stderr.contains("'gh-pr-body-attribution'"), "{stderr}");
    assert!(log(&scratch).contains(r#""decision":"warn","reason":"late: "#));
    assert_no_process_left(&scratch);
}

#[test]
fn a_late_guard_on_stop_does_not_refuse() {
    let args = ["run", "no-git-add-all"];
    let scratch = scratch("stop", &args, 2);
    script(scratch.0.join("no-git-add-all.sh"), HANG);
    let (out, _) = run(&scratch, &args, r#"{"hook_event_name":"Stop"}"#);
    assert_eq!(out.status.code(), Some(0), "{}", String::from_utf8_lossy(&out.stderr));
}

#[test]
fn a_fast_guard_gives_its_own_output_and_exit_code() {
    let args = ["run", "no-git-add-all"];
    let scratch = scratch("fast", &args, 60);
    script(scratch.0.join("no-git-add-all.sh"), "cat; echo why >&2; exit 2");
    let (out, took) = run(&scratch, &args, EVENT);
    assert_eq!(out.status.code(), Some(2));
    assert_eq!(out.stdout, EVENT.as_bytes());
    assert_eq!(out.stderr, b"why\n");
    assert!(took < Duration::from_secs(30), "{took:?}");
    assert_eq!(log(&scratch), "");
}
