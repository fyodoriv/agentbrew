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

/// A limit that a loaded test runner can meet: the deadline is 8 s.
const LIMIT: u32 = 10;

/// A home with the command in Claude's settings under a limit of `timeout` seconds.
fn scratch(name: &str, args: &[&str], timeout: u32) -> Scratch {
    scratch_on("PreToolUse", name, args, timeout)
}

fn scratch_on(event: &str, name: &str, args: &[&str], timeout: u32) -> Scratch {
    let root = std::env::temp_dir().join(format!("agentbrew-hook-late-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(root.join(".claude")).unwrap();
    fs::create_dir_all(root.join(".config/dotfiles/hooks")).unwrap();
    let command = format!("{BIN} {}", args.join(" "));
    let settings = format!(
        r#"{{"hooks":{{"{event}":[{{"matcher":"Bash","hooks":[{{"type":"command","command":"{command}","timeout":{timeout}}}]}}]}}}}"#
    );
    fs::write(root.join(".claude/settings.json"), settings).unwrap();
    Scratch(root)
}

fn script(path: PathBuf, body: &str) {
    fs::write(&path, format!("#!/bin/bash\n{body}\n")).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
}

/// A hook that hangs with a child of its own, and records both pids.
const HANG: &str = r#"sleep 60 & echo "$$ $!" >"$HOME/pids"; wait"#;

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

const EVENT: &str = r#"{"session_id":"s-1","tool_use_id":"t1","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"x"}}"#;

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
    let scratch = scratch("block", &args, LIMIT);
    script(scratch.0.join("no-git-add-all.sh"), HANG);
    let (out, took) = run(&scratch, &args, EVENT);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(2), "{stderr}");
    assert!(stderr.contains("'no-git-add-all' did not answer in 8 s"), "{stderr}");
    assert!(stderr.contains("Write tool"), "{stderr}");
    assert!(took < Duration::from_secs(40), "{took:?}");
    assert_no_process_left(&scratch);
    let row = log(&scratch);
    assert!(row.contains(r#""hookId":"no-git-add-all","decision":"block","reason":"late: "#), "{row}");
    assert!(row.contains(r#""sessionId":"s-1""#), "{row}");
    assert!(row.contains(r#""placeId":"t1""#), "{row}");
}

fn late_shell_guard(name: &str, command: &str) {
    let args = ["run-dotfiles", "bash-hooks"];
    let scratch = scratch(name, &args, LIMIT);
    let event = format!(
        r#"{{"session_id":"bad\tid","tool_use_id":"bad/id","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{{"command":"{command}"}}}}"#
    );
    let path = scratch.0.join(".config/dotfiles/hooks/bash-hooks.sh");
    script(path.clone(), "exit 0");
    assert_eq!(run(&scratch, &args, &event).0.status.code(), Some(0));

    script(path, HANG);
    let (out, _) = run(&scratch, &args, &event);
    assert_eq!(out.status.code(), Some(2));
    let message = String::from_utf8_lossy(&out.stderr);
    assert!(message.contains("No step ran"));
    assert!(message.contains("one step per call"));
    assert!(message.contains("Write tool"));
    assert!(message.contains("then run it alone: bash <script-file>"));
    assert!(message.contains("agentbrew report --title 'slow guard' --body-file <file> --dry-run"));
    assert!(!message.contains("Try again"));
    assert!(!message.contains(command));
    let row = log(&scratch);
    assert!(!row.contains("sessionId") && !row.contains("placeId"), "{row}");
    assert_no_process_left(&scratch);
}

#[test]
fn a_late_guard_refuses_an_isolated_interpreter_call() {
    late_shell_guard("isolated", "python3 -I -c 'pass'");
}

#[test]
fn a_late_guard_refuses_the_whole_sequence() {
    late_shell_guard("sequence", "true && true");
}

#[test]
fn a_late_group_names_the_check_that_hung() {
    let args = ["run-group", "no-shell-xtrace", "no-git-add-all"];
    let scratch = scratch("group", &args, LIMIT);
    let hooks = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../hooks");
    fs::copy(hooks.join("dispatch.sh"), scratch.0.join("dispatch.sh")).unwrap();
    script(scratch.0.join("no-shell-xtrace.sh"), "exit 0");
    script(scratch.0.join("no-git-add-all.sh"), HANG);
    let (out, _) = run(&scratch, &args, EVENT);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(2), "{stderr}");
    assert!(stderr.contains("check 'no-git-add-all'"), "{stderr}");
    assert_no_process_left(&scratch);
}

#[test]
fn a_late_advice_hook_only_says_so() {
    let args = ["run", "gh-pr-body-attribution"];
    let scratch = scratch("advice", &args, LIMIT);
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
fn a_stop_guard_keeps_its_verdict_up_to_the_agents_limit() {
    let args = ["run", "no-git-add-all"];
    let scratch = scratch_on("Stop", "stop", &args, LIMIT);
    script(scratch.0.join("no-git-add-all.sh"), "sleep 9; echo no >&2; exit 2");
    let (out, _) = run(&scratch, &args, r#"{"hook_event_name":"Stop"}"#);
    assert_eq!(out.status.code(), Some(2), "{}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(out.stderr, b"no\n");
}

#[test]
fn a_child_in_its_own_group_does_not_hold_the_output_open() {
    let args = ["run", "no-git-add-all"];
    let scratch = scratch("escaped", &args, LIMIT);
    // `set -m` gives the background job its own process group, as `timeout` does.
    script(scratch.0.join("no-git-add-all.sh"), r#"set -m; sleep 60 & echo "$!" >"$HOME/escaped"; wait"#);
    // `run` returns when both outputs are closed.
    let (out, took) = run(&scratch, &args, EVENT);
    let pid = fs::read_to_string(scratch.0.join("escaped")).unwrap();
    let _ = Command::new("kill").arg(pid.trim()).status();
    assert_eq!(out.status.code(), Some(2), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(took < Duration::from_secs(40), "{took:?}");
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
