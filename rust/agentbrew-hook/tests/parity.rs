//! `agentbrew-hook run <id>` must behave exactly like `bash <id>.sh`.
//!
//! The parity cases run real hook scripts from `hooks/checks/` both ways on
//! the same hook event and compare exit code, stdout and stderr byte for byte.
//! They need `bash` and `jq`, as the hook scripts do.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_agentbrew-hook");

/// A scratch folder owned by one test; removed when the test ends.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("agentbrew-hook-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Scratch(dir)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn checks_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../hooks/checks").canonicalize().unwrap()
}

/// Run a command with the hook event on stdin and a scratch home and decision log.
fn run_with_event(mut command: Command, scratch: &Path, event: &[u8]) -> Output {
    let mut child = command
        .env("HOME", scratch)
        .env("HOOK_DECISIONS_LOG", scratch.join("hook-decisions.jsonl"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let event = event.to_vec();
    // Write from a thread: a script that echoes a large event would fill the
    // stdout pipe while this side still writes. A script may also exit before
    // it reads all of stdin; that is not a test error.
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&event);
    });
    let output = child.wait_with_output().unwrap();
    writer.join().unwrap();
    output
}

fn direct(dir: &Path, id: &str, scratch: &Path, event: &[u8]) -> Output {
    let mut command = Command::new("bash");
    command.arg(dir.join(format!("{id}.sh")));
    run_with_event(command, scratch, event)
}

fn through_binary(dir: &Path, id: &str, scratch: &Path, event: &[u8]) -> Output {
    let mut command = Command::new(BIN);
    command.args(["run", id]).env("AGENTBREW_HOOK_SCRIPTS_DIR", dir);
    run_with_event(command, scratch, event)
}

/// Both ways give the same result; returns it for extra checks.
fn assert_parity(id: &str, event: &str, expected_exit: i32) -> Output {
    let scratch = Scratch::new(&format!("parity-{id}-{expected_exit}"));
    let dir = checks_dir();
    let want = direct(&dir, id, &scratch.0, event.as_bytes());
    let got = through_binary(&dir, id, &scratch.0, event.as_bytes());
    assert_eq!(want.status.code(), Some(expected_exit), "{id}: the direct run is the baseline");
    assert_eq!(got.status.code(), want.status.code(), "{id}: exit code");
    assert_eq!(
        String::from_utf8_lossy(&got.stdout),
        String::from_utf8_lossy(&want.stdout),
        "{id}: stdout"
    );
    assert_eq!(
        String::from_utf8_lossy(&got.stderr),
        String::from_utf8_lossy(&want.stderr),
        "{id}: stderr"
    );
    got
}

fn write_event(content: &str) -> String {
    format!(
        r#"{{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{{"file_path":"/tmp/foo.ts","content":"{content}"}}}}"#
    )
}

fn bash_event(command: &str) -> String {
    format!(r#"{{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{{"command":"{command}"}}}}"#)
}

#[test]
fn parity_code_no_timestamps_blocks_and_allows() {
    // Built from parts, so this file itself holds no dated comment.
    let dated = format!("// {}-05-27 added the foo\\nexport const foo = 1;", 2026);
    let blocked = assert_parity("code-no-timestamps", &write_event(&dated), 2);
    assert!(!blocked.stderr.is_empty(), "a block explains itself on stderr");
    assert_parity("code-no-timestamps", &write_event("export const foo = 1;"), 0);
}

#[test]
fn parity_no_git_add_all_blocks_and_allows() {
    let blocked = assert_parity("no-git-add-all", &bash_event("git add -A"), 2);
    assert!(!blocked.stderr.is_empty(), "a block explains itself on stderr");
    assert_parity("no-git-add-all", &bash_event("git add src/cli.ts"), 0);
}

#[test]
fn parity_git_strip_agent_attribution_warns() {
    // The hook warns on trailers that name an agent tool; built from parts so
    // this file holds no such trailer.
    let trailer = ["Co-Authored", "-By: Claude <noreply@anthropic.com>"].concat();
    for command in [
        format!("git commit -m \\\"fix: x\\n\\n{trailer}\\\""),
        format!("git commit -m \\\"fix: x\\\" -m \\\"{trailer}\\\""),
    ] {
        let warned = assert_parity("git-strip-agent-attribution", &bash_event(&command), 0);
        assert!(!warned.stderr.is_empty(), "a warning reaches stderr");
    }
}

/// A stand-in hook script in a scratch scripts folder.
fn scripts_with(scratch: &Path, id: &str, body: &str) -> PathBuf {
    let dir = scratch.join("scripts");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join(format!("{id}.sh")), body).unwrap();
    dir
}

#[test]
fn the_event_reaches_the_script_unchanged() {
    let scratch = Scratch::new("stdin");
    let dir = scripts_with(&scratch.0, "echo-event", "cat\nexit 2\n");
    // Larger than a pipe buffer, with bytes that are not valid UTF-8.
    let mut event: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
    event.extend_from_slice(b"\xff\xfe\n");
    let out = through_binary(&dir, "echo-event", &scratch.0, &event);
    assert_eq!(out.status.code(), Some(2));
    assert_eq!(out.stdout, event);
}

#[test]
fn the_script_keeps_the_environment_and_gets_no_arguments() {
    let scratch = Scratch::new("env");
    let dir = scripts_with(&scratch.0, "show", "printf '%s|%s' \"$HOOK_BYPASS_SHOW\" \"$#\"\n");
    let mut command = Command::new(BIN);
    command.args(["run", "show"]).env("AGENTBREW_HOOK_SCRIPTS_DIR", &dir).env("HOOK_BYPASS_SHOW", "1");
    let out = run_with_event(command, &scratch.0, b"{}");
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(String::from_utf8_lossy(&out.stdout), "1|0");
}

#[test]
fn the_default_scripts_folder_is_below_home() {
    let scratch = Scratch::new("home");
    let dir = scratch.0.join(".claude/codeassist/hooks-scripts");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("deployed.sh"), "echo deployed\nexit 3\n").unwrap();
    let mut command = Command::new(BIN);
    command.args(["run", "deployed"]).env_remove("AGENTBREW_HOOK_SCRIPTS_DIR");
    let out = run_with_event(command, &scratch.0, b"{}");
    assert_eq!(out.status.code(), Some(3));
    assert_eq!(String::from_utf8_lossy(&out.stdout), "deployed\n");
}

#[test]
fn a_missing_script_fails_open_with_a_fix() {
    let scratch = Scratch::new("missing");
    let dir = scripts_with(&scratch.0, "other", "exit 0\n");
    let out = through_binary(&dir, "not-deployed", &scratch.0, b"{}");
    // 127 is what `bash <missing file>` gives; it is never 2, so it never blocks.
    assert_eq!(out.status.code(), Some(127));
    assert!(out.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("not-deployed.sh"), "{stderr}");
    assert!(stderr.contains("agentbrew sync"), "{stderr}");
}

#[test]
fn a_path_as_the_id_never_runs() {
    let scratch = Scratch::new("traversal");
    let dir = scripts_with(&scratch.0, "inner", "exit 0\n");
    fs::write(scratch.0.join("outside.sh"), "echo escaped\n").unwrap();
    let out = through_binary(&dir, "../outside", &scratch.0, b"{}");
    assert_eq!(out.status.code(), Some(64));
    assert!(out.stdout.is_empty());
}

#[test]
fn version_and_help_print_to_stdout() {
    let version = Command::new(BIN).arg("--version").output().unwrap();
    assert_eq!(version.status.code(), Some(0));
    let expected = option_env!("AGENTBREW_HOOK_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"));
    assert_eq!(String::from_utf8_lossy(&version.stdout), format!("{expected}\n"));

    let help = Command::new(BIN).arg("--help").output().unwrap();
    assert_eq!(help.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&help.stdout).contains("agentbrew-hook run <id>"));
    assert!(String::from_utf8_lossy(&help.stdout).contains("agentbrew-hook run-dotfiles <id>"));

    let usage = Command::new(BIN).output().unwrap();
    assert_eq!(usage.status.code(), Some(64));
    assert!(usage.stdout.is_empty());
}

#[test]
fn dotfiles_exec_preserves_path_interpreter_event_and_verdict() {
    use std::os::unix::fs::PermissionsExt;

    let scratch = Scratch::new("dotfiles with spaces");
    let folder = scratch.0.join(".config/dotfiles/hooks");
    fs::create_dir_all(&folder).unwrap();
    let script = folder.join("block-local-tests.sh");
    fs::write(&script, b"#!/bin/sh\necho \"$$ $0\"\ncat\necho blocked >&2\nexit 2\n").unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
    // A same-name deployed hook and a bash on PATH must both be ignored.
    for name in ["block-local-tests.sh", "bash"] {
        let decoy = scratch.0.join(name);
        fs::write(&decoy, b"#!/bin/sh\nexit 99\n").unwrap();
        fs::set_permissions(&decoy, fs::Permissions::from_mode(0o755)).unwrap();
    }
    let mut child = Command::new(BIN)
        .args(["run-dotfiles", "block-local-tests"])
        .env("HOME", &scratch.0)
        .env("PATH", format!("{}:/bin:/usr/bin", scratch.0.display()))
        .env("AGENTBREW_HOOK_SCRIPTS_DIR", &scratch.0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let pid = child.id();
    let _ = child.stdin.take().unwrap().write_all(b"event");
    let result = child.wait_with_output().unwrap();
    assert_eq!(result.status.code(), Some(2));
    assert_eq!(result.stdout, format!("{pid} {}\nevent", script.display()).as_bytes());
    assert_eq!(result.stderr, b"blocked\n");

    let only = Command::new(BIN)
        .args(["run-dotfiles", "block-local-tests"])
        .env("HOME", &scratch.0)
        .env("AGENTBREW_HOOK_NATIVE", "only")
        .output()
        .unwrap();
    assert_eq!(only.status.code(), Some(75));
    assert!(only.stdout.is_empty());
}

#[test]
fn dotfiles_rejects_paths_and_requires_home() {
    for (id, status) in [("../other", 64), ("/tmp/script", 64), ("check", 127)] {
        let result = Command::new(BIN).args(["run-dotfiles", id]).env_remove("HOME").output().unwrap();
        assert_eq!(result.status.code(), Some(status));
    }
}
