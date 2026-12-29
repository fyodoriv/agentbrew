//! `agentbrew-hook bench --fixtures --json` times hooks the way an agent runs them.
//!
//! The stand-in scripts carry real manifest script names, because the bench
//! takes its hook list from the built-in `hooks/manifest.yaml`.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const BIN: &str = env!("CARGO_BIN_EXE_agentbrew-hook");

struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("agentbrew-hook-bench-test-{name}-{}", std::process::id()));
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

fn bench(dir: &Path, extra: &[&str]) -> Output {
    Command::new(BIN)
        .args(["bench", "--fixtures", "--json"])
        .args(extra)
        .env("AGENTBREW_HOOK_SCRIPTS_DIR", dir)
        // The groups come from this HOME, never from the runner's own settings.
        .env("HOME", dir)
        .output()
        .unwrap()
}

/// The number after `"<key>":` in the first object that has it, after `from`.
fn number_after(json: &str, from: &str, key: &str) -> f64 {
    let start = json.find(from).unwrap_or_else(|| panic!("{from} not in {json}"));
    let tail = &json[start..];
    let at = tail.find(&format!("\"{key}\":")).unwrap() + key.len() + 3;
    let end = tail[at..].find([',', '}']).unwrap();
    tail[at..at + end].parse().unwrap_or_else(|_| panic!("{key} is not a number in {json}"))
}

#[test]
fn prints_a_numeric_median_and_skips_what_is_not_deployed() {
    let scratch = Scratch::new("median");
    fs::write(scratch.0.join("no-git-add-all.sh"), "cat >/dev/null\nexit 0\n").unwrap();
    let out = bench(&scratch.0, &["--runs", "2"]);
    let json = String::from_utf8_lossy(&out.stdout);
    assert_eq!(out.status.code(), Some(0), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(json.starts_with("{\"median_ms\":"), "{json}");
    assert!(number_after(&json, "{", "median_ms") > 0.0);
    assert_eq!(number_after(&json, "{", "hooks_timed"), 1.0);
    assert_eq!(number_after(&json, "{", "runs_per_fixture"), 2.0);
    assert!(
        json.contains(r#""id":"no-git-add-all","script":"no-git-add-all","event":"PreToolUse","tool":"Bash""#),
        "{json}"
    );
    // A stand-in is not the script the binary was built from, so no front answers.
    assert!(json.contains(r#""timed_out":false,"native":false}"#), "{json}");
    assert_eq!(number_after(&json, "{", "hooks_native"), 0.0);
    assert!(json.contains(r#""reason":"script not deployed""#), "{json}");
    assert!(json.contains("once per session"), "session hooks are skipped: {json}");
}

#[test]
fn the_time_includes_the_whole_script_and_bash_start() {
    let scratch = Scratch::new("honest");
    fs::write(scratch.0.join("no-git-add-all.sh"), "sleep 0.05\n").unwrap();
    let out = bench(&scratch.0, &["--runs", "1"]);
    let json = String::from_utf8_lossy(&out.stdout);
    assert_eq!(out.status.code(), Some(0), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(number_after(&json, "{", "median_ms") >= 50.0, "{json}");
}

#[test]
fn each_hook_gets_the_fixture_event_for_its_event_and_matcher() {
    let scratch = Scratch::new("events");
    let seen = scratch.0.join("seen");
    fs::create_dir_all(&seen).unwrap();
    // Each stand-in keeps the last event it read, outside the bench HOME.
    let keep = |name: &str| format!("cat >\"$BENCH_SEEN/{name}.json\"\n");
    for name in ["no-git-add-all", "code-no-timestamps", "a-pr-is-not-ready", "goal-set-loads-run-goal"] {
        fs::write(scratch.0.join(format!("{name}.sh")), keep(name)).unwrap();
    }
    let out = Command::new(BIN)
        .args(["bench", "--fixtures", "--json", "--runs", "1"])
        .env("AGENTBREW_HOOK_SCRIPTS_DIR", &scratch.0)
        .env("BENCH_SEEN", &seen)
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(0), "{}", String::from_utf8_lossy(&out.stderr));
    let read = |name: &str| fs::read_to_string(seen.join(format!("{name}.json"))).unwrap();
    let bash = read("no-git-add-all");
    assert!(bash.contains(r#""hook_event_name":"PreToolUse""#) && bash.contains(r#""tool_name":"Bash""#), "{bash}");
    let write = read("code-no-timestamps");
    assert!(write.contains(r#""tool_name":"Write""#) && write.contains(r#""file_path""#), "{write}");
    let stop = read("a-pr-is-not-ready");
    assert!(stop.contains(r#""hook_event_name":"Stop""#), "{stop}");
    let prompt = read("goal-set-loads-run-goal");
    assert!(prompt.contains(r#""hook_event_name":"UserPromptSubmit""#), "{prompt}");
}

#[test]
fn real_hook_scripts_run_in_the_deploy_layout() {
    let scratch = Scratch::new("real");
    let hooks = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../hooks");
    fs::create_dir_all(scratch.0.join("lib")).unwrap();
    for entry in fs::read_dir(hooks.join("lib")).unwrap() {
        let path = entry.unwrap().path();
        if path.is_file() {
            fs::copy(&path, scratch.0.join("lib").join(path.file_name().unwrap())).unwrap();
        }
    }
    for id in ["no-git-add-all", "code-no-timestamps", "git-strip-agent-attribution"] {
        fs::copy(hooks.join(format!("checks/{id}.sh")), scratch.0.join(format!("{id}.sh"))).unwrap();
    }
    let out = bench(&scratch.0, &["--runs", "2"]);
    let json = String::from_utf8_lossy(&out.stdout);
    assert_eq!(out.status.code(), Some(0), "{}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(number_after(&json, "{", "hooks_timed"), 3.0, "{json}");
    // The binary answers each harmless fixture itself, with no bash start.
    assert_eq!(number_after(&json, "{", "hooks_native"), 3.0, "{json}");
    assert_eq!(json.matches(r#""native":true"#).count(), 3, "{json}");
    for id in ["no-git-add-all", "code-no-timestamps", "git-strip-agent-attribution"] {
        let from = format!("\"id\":\"{id}\"");
        // The fixtures are harmless calls, so each real hook allows them.
        assert_eq!(number_after(&json, &from, "exit"), 0.0, "{id}: {json}");
        assert!(number_after(&json, &from, "median_ms") > 0.0, "{id}");
    }
}

#[test]
fn no_deployed_scripts_fails_with_a_fix() {
    let scratch = Scratch::new("empty");
    let out = bench(&scratch.0, &[]);
    assert_eq!(out.status.code(), Some(127));
    assert!(out.stdout.is_empty());
    assert!(String::from_utf8_lossy(&out.stderr).contains("agentbrew sync"));
}

#[test]
fn text_output_lists_the_slowest_hook_first() {
    let scratch = Scratch::new("text");
    // Put the slower hook later in manifest order so an unsorted report fails.
    fs::write(scratch.0.join("code-no-timestamps.sh"), "exit 0\n").unwrap();
    fs::write(scratch.0.join("no-git-add-all.sh"), "sleep 0.03\n").unwrap();
    let out = Command::new(BIN)
        .args(["bench", "--runs", "5"])
        .env("AGENTBREW_HOOK_SCRIPTS_DIR", &scratch.0)
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    assert_eq!(out.status.code(), Some(0), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(text.starts_with("median "), "{text}");
    assert!(text.contains("the binary answered 0 of them itself"), "{text}");
    let slow = text.find("no-git-add-all").unwrap();
    let fast = text.find("code-no-timestamps").unwrap();
    assert!(slow < fast, "{text}");
}

#[test]
fn the_fronts_can_be_turned_off_for_a_comparison() {
    let scratch = Scratch::new("off");
    let hooks = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../hooks");
    fs::create_dir_all(scratch.0.join("lib")).unwrap();
    for entry in fs::read_dir(hooks.join("lib")).unwrap() {
        let path = entry.unwrap().path();
        if path.is_file() {
            fs::copy(&path, scratch.0.join("lib").join(path.file_name().unwrap())).unwrap();
        }
    }
    fs::copy(hooks.join("checks/no-git-add-all.sh"), scratch.0.join("no-git-add-all.sh")).unwrap();
    let out = Command::new(BIN)
        .args(["bench", "--fixtures", "--json", "--runs", "1"])
        .env("AGENTBREW_HOOK_SCRIPTS_DIR", &scratch.0)
        .env("AGENTBREW_HOOK_NATIVE", "0")
        .output()
        .unwrap();
    let json = String::from_utf8_lossy(&out.stdout);
    assert_eq!(out.status.code(), Some(0), "{}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(number_after(&json, "{", "hooks_native"), 0.0, "{json}");
    assert_eq!(number_after(&json, "\"id\":\"no-git-add-all\"", "exit"), 0.0, "{json}");
}

#[test]
fn the_report_records_the_load_average_and_a_high_limit_runs() {
    let scratch = Scratch::new("load");
    fs::write(scratch.0.join("no-git-add-all.sh"), "exit 0\n").unwrap();
    let out = bench(&scratch.0, &["--runs", "1", "--max-load", "100000"]);
    let json = String::from_utf8_lossy(&out.stdout);
    assert_eq!(out.status.code(), Some(0), "{}", String::from_utf8_lossy(&out.stderr));
    // Linux and macOS both report it, so a reader can tell a busy run.
    assert!(number_after(&json, "{", "load_1m_before") >= 0.0, "{json}");
    assert!(number_after(&json, "{", "load_1m_after") >= 0.0, "{json}");
    let text = Command::new(BIN)
        .args(["bench", "--runs", "1"])
        .env("AGENTBREW_HOOK_SCRIPTS_DIR", &scratch.0)
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&text.stdout).contains("1-minute load average: "), "{text:?}");
}

#[test]
fn a_bad_max_load_is_a_usage_error() {
    let scratch = Scratch::new("badload");
    let out = bench(&scratch.0, &["--max-load", "0"]);
    assert_eq!(out.status.code(), Some(64));
    assert!(String::from_utf8_lossy(&out.stderr).contains("--max-load takes a number above 0"));
}

#[test]
fn each_dispatcher_group_in_the_settings_is_timed_as_written() {
    let scratch = Scratch::new("groups");
    fs::write(scratch.0.join("no-git-add-all.sh"), "exit 0\n").unwrap();
    fs::write(scratch.0.join("dispatch.sh"), "sleep 0.05\n").unwrap();
    fs::create_dir_all(scratch.0.join(".claude")).unwrap();
    let dispatcher = scratch.0.join("dispatch.sh").display().to_string();
    let settings = format!(
        r#"{{"hooks":{{"PreToolUse":[{{"matcher":"Bash","hooks":[{{"command":"bash {dispatcher} a b"}}]}}],
            "SessionStart":[{{"hooks":[{{"command":"bash {dispatcher} c d"}}]}}]}}}}"#
    );
    fs::write(scratch.0.join(".claude/settings.json"), settings).unwrap();
    let out = bench(&scratch.0, &["--runs", "1"]);
    let json = String::from_utf8_lossy(&out.stdout);
    assert_eq!(out.status.code(), Some(0), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(json.contains(r#""groups":[{"event":"PreToolUse","matcher":"Bash","checks":["a","b"],"#), "{json}");
    assert!(number_after(&json, r#""groups""#, "median_ms") >= 50.0, "{json}");
    assert!(json.contains(r#""exit":0,"timed_out":false,"native":false}],"skipped""#), "{json}");
    assert!(json.contains("a group on SessionStart is not timed"), "{json}");
}
