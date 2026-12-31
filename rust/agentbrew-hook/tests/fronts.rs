//! A native front must give exactly what its hook script gives.
//!
//! Each case runs one event through the binary with `AGENTBREW_HOOK_NATIVE=only`.
//! When the front answers, the real script from `hooks/checks/` runs on the
//! same event, and exit code, stdout, stderr and decision-log rows (the
//! timestamp apart) must be the same. When the front steps aside there is
//! nothing to compare: the script decides. The hook fixtures give the same
//! check on every fixture event (`HOOK_FIXTURES_NATIVE`, docs/hook-protocol.md
//! "Native fronts"). These cases need `bash` and `jq`, as the hook scripts do.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};

const BIN: &str = env!("CARGO_BIN_EXE_agentbrew-hook");
const UNDECIDED: i32 = 75;

static NEXT: AtomicU32 = AtomicU32::new(0);

/// A scratch folder with a home and a working folder; removed on drop.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("agentbrew-hook-fronts-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("home")).unwrap();
        fs::create_dir_all(dir.join("work")).unwrap();
        Scratch(dir.canonicalize().unwrap())
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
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

#[derive(Debug, PartialEq)]
struct Outcome {
    code: Option<i32>,
    stdout: String,
    stderr: String,
    /// The decision-log rows without their timestamps.
    rows: Vec<String>,
}

/// One run with a clean environment, so the caller's shell cannot change a verdict.
fn run(mut command: Command, scratch: &Scratch, log: &str, env: &[(&str, &str)], event: &[u8]) -> Outcome {
    let log = scratch.path(log);
    let _ = fs::remove_file(&log);
    let work = scratch.path("work");
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("HOME", scratch.path("home"))
        .env("TMPDIR", std::env::temp_dir())
        .env("PWD", &work)
        .env("HOOK_DECISIONS_LOG", &log)
        .envs(env.iter().copied())
        .current_dir(&work)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let bytes = event.to_vec();
    // A hook may exit before it reads its event; that is not a test error.
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&bytes);
    });
    let output = child.wait_with_output().unwrap();
    writer.join().unwrap();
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

fn native_in(dir: &Path, id: &str, scratch: &Scratch, env: &[(&str, &str)], event: &[u8]) -> Outcome {
    let mut command = Command::new(BIN);
    command.args(["run", id]);
    let dir = dir.to_str().unwrap();
    let mut all = vec![("AGENTBREW_HOOK_NATIVE", "only"), ("AGENTBREW_HOOK_SCRIPTS_DIR", dir)];
    all.extend_from_slice(env);
    run(command, scratch, "native.jsonl", &all, event)
}

fn script(id: &str, scratch: &Scratch, env: &[(&str, &str)], event: &[u8]) -> Outcome {
    let mut command = Command::new("bash");
    command.arg(checks_dir().join(format!("{id}.sh")));
    run(command, scratch, "script.jsonl", env, event)
}

/// What a case expects from the front.
#[derive(Clone, Copy, PartialEq)]
enum Front {
    /// The front must answer. The bench fixture events are of this kind.
    Answers,
    /// The script must decide: the event can end in a block or a warning.
    StepsAside,
    /// Either; an answer must be the script's answer.
    May,
}

struct Case {
    event: String,
    env: Vec<(&'static str, String)>,
    front: Front,
}

fn case(front: Front, event: impl Into<String>) -> Case {
    Case { event: event.into(), env: Vec::new(), front }
}

/// Runs every case for one hook and returns one line per failure.
fn check_hook(id: &str, cases: &[Case], prepare: &(dyn Fn(&Scratch) + Sync)) -> Vec<String> {
    let scratch = Scratch::new();
    prepare(&scratch);
    let dir = checks_dir();
    let mut failures = Vec::new();
    for case in cases {
        let env: Vec<(&str, &str)> = case.env.iter().map(|(name, value)| (*name, value.as_str())).collect();
        let native = native_in(&dir, id, &scratch, &env, case.event.as_bytes());
        let label = format!("{id} on {} {:?}", case.event, case.env);
        if native.code == Some(UNDECIDED) {
            if case.front == Front::Answers {
                failures.push(format!("{label}: the front must answer"));
            }
            if !native.stdout.is_empty() || !native.stderr.is_empty() || !native.rows.is_empty() {
                failures.push(format!("{label}: a front that steps aside must leave no trace: {native:?}"));
            }
            continue;
        }
        if case.front == Front::StepsAside {
            failures.push(format!("{label}: the script must decide, the front gave {native:?}"));
            continue;
        }
        let real = script(id, &scratch, &env, case.event.as_bytes());
        if native != real {
            failures.push(format!("{label}:\n  native {native:?}\n  script {real:?}"));
        }
    }
    failures
}

/// Checks each hook on its own thread; a script run is slow.
fn check_all(
    hooks: &[&str],
    cases_for: &(dyn Fn(&str, &Scratch) -> Vec<Case> + Sync),
    prepare: &(dyn Fn(&Scratch) + Sync),
) {
    let failures: Vec<String> = std::thread::scope(|scope| {
        let threads: Vec<_> = hooks
            .iter()
            .map(|id| {
                scope.spawn(move || {
                    let probe = Scratch::new();
                    check_hook(id, &cases_for(id, &probe), prepare)
                })
            })
            .collect();
        threads.into_iter().flat_map(|thread| thread.join().unwrap()).collect()
    });
    assert!(failures.is_empty(), "{} difference(s):\n{}", failures.len(), failures.join("\n"));
}

fn nothing(_: &Scratch) {}

/// A JSON string.
fn js(text: &str) -> String {
    let mut out = String::from("\"");
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// A Bash call as the agent sends it. The description holds text outside
/// ASCII: a field that no hook reads must not change a verdict.
fn bash_call(command: &str) -> String {
    format!(
        r#"{{"session_id":"s-1","transcript_path":"/nonexistent/t.jsonl","cwd":"/w","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{{"command":{},"description":"café ☕ naïve"}}}}"#,
        js(command)
    )
}

const BASH_HOOKS: [&str; 28] = [
    "async-human-comms-blocks",
    "background-suite-fail-fast",
    "block-local-tests",
    "cross-team-code-batch",
    "detached-start-needs-watch",
    "env-correct-urls",
    "gh-pr-agent-artifacts-require-tests",
    "gh-pr-body-attribution",
    "gh-pr-body-no-review-response",
    "gh-pr-body-related-prs-not-first",
    "gh-pr-body-requires-docs",
    "gh-pr-body-requires-rationale",
    "gh-pr-body-requires-validation",
    "gh-pr-skill-requires-evals",
    "git-strip-agent-attribution",
    "judge-draft-as-user",
    "manual-test-steps-start-at-app-url",
    "no-binary-screenshots",
    "no-commit-no-verify",
    "no-cross-workspace-publish",
    "no-destructive-commands",
    "no-force-push-protected",
    "no-git-add-all",
    "no-home-crawl",
    "no-shell-xtrace",
    "poll-loop-hint",
    "pr-merge-preflight",
    "start-refused-caught",
];

fn bash_cases(_: &str, _: &Scratch) -> Vec<Case> {
    let mut cases = vec![case(Front::Answers, bash_call("git status"))];
    for command in [
        "ls -la",
        "",
        "echo 'git add -A'",
        "npm run build",
        "echo done &",
        "gh issue list",
        "gh pr view 5",
        "rm notes.txt",
        "until false; do echo x; done",
        "git log --oneline | grep fix",
        "sleep 5\n\n",
        "cat <<EOF\nset -x\nEOF",
        "git  add  src/cli.ts",
        "echo \"a\tb\" > out.txt",
    ] {
        cases.push(case(Front::May, bash_call(command)));
    }
    for event in [
        r#"{}"#,
        r#"{"hook_event_name":"PreToolUse","tool_name":"Read","tool_input":{"file_path":"/w/a.ts"}}"#,
        r#"{"session_id":"s-1","hook_event_name":"PreToolUse","tool_name":"Grep","tool_input":{"pattern":"x","path":"."}}"#,
        r#"{"session_id":"s-1","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{}}"#,
        r#"{"session_id":"s-1","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":null}}"#,
        r#"{"session_id":"s 1/..","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"pwd"}}"#,
        r#"{"session_id":"s-1","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git status","run_in_background":true}}"#,
        r#"{"session_id":"s-1","hook_event_name":"PostToolUse","tool_name":"Bash","tool_input":{"command":"git status"},"tool_response":{"stdout":"","stderr":"","interrupted":false}}"#,
        r#"{"session_id":"s-1","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git status"},"tool_name":"Read"}"#,
        r#"{"tool_name":"Bash","tool_input":"git status"}"#,
        r#"{"tool_name":["Bash"],"tool_input":{"command":"git status"}}"#,
        "not json",
        "",
    ] {
        cases.push(case(Front::May, event));
    }
    cases
}

#[test]
fn bash_hooks_answer_as_their_scripts() {
    check_all(&BASH_HOOKS, &bash_cases, &nothing);
}

#[test]
fn pending_human_comms_allows_questions_and_leaves_blocks_to_the_script() {
    let cases = [
        case(Front::Answers, r#"{"hook_event_name":"PreToolUse","tool_name":"AskUserQuestion","tool_input":{}}"#),
        case(Front::StepsAside, bash_call("cat ask_human.md")),
    ];
    let failures = check_hook("async-human-comms-blocks", &cases, &|scratch| {
        fs::write(scratch.path("work/ask_human.md"), "---\nstatus: PeNdInG\n---\n").unwrap();
    });
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// Commands that can end in a block or a warning: the script must decide.
#[test]
fn a_command_a_hook_may_stop_reaches_its_script() {
    let cases: [(&str, &[&str]); 17] = [
        ("no-git-add-all", &["git add -A", "git add .", "git commit -am x", "git a\"d\"d -A", "git ad\\\nd -A"]),
        ("no-commit-no-verify", &["git commit --no-verify -m x", "git commit -n -m x", "git 'com'mit -n"]),
        ("no-force-push-protected", &["git push --force origin main", "git push -f origin main"]),
        ("git-strip-agent-attribution", &["git commit -m x"]),
        ("no-shell-xtrace", &["bash -x run.sh", "set -x", "set -o xtrace", "sh -c 'set -x; ls'"]),
        ("detached-start-needs-watch", &["sleep 5 &", "nohup server", "no\\hup server", "setsid x", "x; disown"]),
        ("background-suite-fail-fast", &["gh run watch 1", "gh pr checks 5 --watch"]),
        (
            "gh-pr-body-requires-docs",
            &[
                "gh pr create --body x",
                "cd x && gh  pr edit 5 --body y",
                "gh\tpr create",
                "gh -R o/r pr create --body x",
                "gh --repo o/r pr edit 5 --body y",
                "gh --repo=o/r pr create --body x",
                "gh pr -R o/r create --body x",
                "timeout 60 gh pr create --body-file body.md",
                "env X=1 gh pr edit 5 -F body.md",
            ],
        ),
        ("gh-pr-body-attribution", &["gh issue comment 5 --body x", "gh pr comment 5 --body x"]),
        ("no-binary-screenshots", &["git add shot.png"]),
        ("pr-merge-preflight", &["gh pr merge 5", "g\\h p'r' merge 5"]),
        (
            "no-destructive-commands",
            &[
                "rm -rf build",
                "rm -v -f build",
                "git stash drop",
                "gh repo delete x",
                "npm publish",
                "gh pr merge 5 --admin",
                "cd repo && env FOO=1 git stash drop",
            ],
        ),
        ("no-home-crawl", &["rg needle ~", "cd x && find / -name y", "grep -r x ~"]),
        ("no-cross-workspace-publish", &["git push origin x", "gh pr create", "gh repo fork"]),
        ("block-local-tests", &["npx vitest run", "npm run verify", "npm test", "npm run checkup"]),
        ("poll-loop-hint", &["until gh run view 1; do sleep 5; done", "while true; do sleep 1; done", "sleep 90"]),
        (
            "judge-draft-as-user",
            &["gh pr comment 1 --body 'hi'", "gh issue comment 2 -b 'hi'", "gh pr review 3 --approve"],
        ),
    ];
    let hooks: Vec<&str> = cases.iter().map(|(id, _)| *id).collect();
    let cases_for = |id: &str, _: &Scratch| -> Vec<Case> {
        let (_, commands) = cases.iter().find(|(hook, _)| *hook == id).unwrap();
        commands.iter().map(|command| case(Front::StepsAside, bash_call(command))).collect()
    };
    check_all(&hooks, &cases_for, &nothing);
}

fn assert_draft_reaches_runner(command: &str) {
    let scratch = Scratch::new();
    let checks = checks_dir();
    let mut native = Command::new(BIN);
    native.args(["run", "judge-draft-as-user"]);
    let outcome = run(
        native,
        &scratch,
        "draft.jsonl",
        &[("AGENTBREW_HOOK_SCRIPTS_DIR", checks.to_str().unwrap()), ("AGENTBREW_JUDGE_OLLAMA_URL", "fixture-disabled")],
        bash_call(command).as_bytes(),
    );
    assert_eq!(outcome.code, Some(0), "{command}: {outcome:?}");
    // The runner produces an allow decision when it refuses the fixture URL.
    // A bypass means the draft never reached it.
    assert!(outcome.rows.iter().any(|row| row.contains(r#""reason":"fail-open""#)), "{command}: {outcome:?}");
}

#[test]
fn a_draft_with_an_assignment_reaches_the_runner() {
    assert_draft_reaches_runner("NO_COLOR=1 gh pr comment 12 --body=ABC-123");
}

#[test]
fn a_draft_with_an_output_redirect_reaches_the_runner() {
    for redirect in [">/dev/null", "2>&1", "2>/dev/null"] {
        assert_draft_reaches_runner(&format!("gh pr comment 12 --body 'Fix ABC-123' {redirect}"));
    }
}

fn edit_call(tool: &str, path: &str, text: &str) -> String {
    let key = if tool == "Write" { "content" } else { "new_string" };
    format!(
        r#"{{"session_id":"s-1","transcript_path":"/nonexistent/t.jsonl","cwd":"/w","hook_event_name":"PreToolUse","tool_name":{},"tool_input":{{"file_path":{},{}:{}}}}}"#,
        js(tool),
        js(path),
        js(key),
        js(text)
    )
}

const EDIT_HOOKS: [&str; 12] = [
    "async-human-comms-blocks",
    "code-no-timestamps",
    "comment-adjacency",
    "comment-brevity-in-tests",
    "comment-proportionality",
    "goal-contract-before-edit",
    "pending-internal-work-needs-ticket",
    "selectors-pure",
    "skill-names-user-facing-verbs",
    "tasks-md-backend-guard",
    "tasks-md-lint-on-edit",
    "tests-adapt-to-production",
];

fn edit_cases(id: &str, scratch: &Scratch) -> Vec<Case> {
    let file = scratch.path("work/src/example.ts");
    let file = file.to_str().unwrap();
    let small = "export const example = 1;\n";
    let mut cases = vec![case(Front::Answers, edit_call("Write", file, small))];
    if id == "tests-adapt-to-production" {
        for path in ["/w/src/__mocks__/api.ts", "mocks/handlers.ts", "src/fixtures/data.ts", "src/api.stories.tsx"] {
            cases.push(case(Front::Answers, edit_call("Write", path, small)));
        }
        cases.push(case(Front::Answers, edit_call("Edit", file, "export const useMockApi = true;")));
    }
    let long = "const a = 1;\n".repeat(25);
    let spaced = "a\n\n  \n\t\nb\n";
    for (tool, path, text) in [
        ("Edit", file, "2;"),
        ("MultiEdit", file, ""),
        ("NotebookEdit", "/w/example.ipynb", "print(1)"),
        ("Write", file, ""),
        ("Write", file, long.as_str()),
        ("Write", file, spaced),
        ("Write", file, "\n\n"),
        ("Write", file, "// about a\nconst a = 1;\n\nlet b = 2;\n"),
        ("Write", file, "x = 1\n\nconst a = 1;"),
        ("Write", "/w/README.md", "# Title\n"),
        ("Write", "/w/docs/CHANGELOG", "v1\n"),
        ("Write", "/w/src/a.spec.tsx", "it('x', () => {});\n"),
        ("Write", "/w/tests/helper.ts", "export const h = 1;\n"),
        ("Write", "/w/src/a.lock", "x\n"),
        ("Write", "/w/src/notes.txt", "x\n"),
        ("Write", "/w/src/state/thing.ts", "export const pick = (s) => s.a;\n"),
        ("Write", "/w/src/selectors/__tests__/a.ts", "fetch('/x');\n"),
        ("Write", "/w/src/userSelectors.js", "export const at = (s) => new Date();\n"),
        ("Write", "/w/skills/SKILL.md.bak", "name: x\n"),
        ("Edit", "/w/src/a.py", "x = 1\n"),
        ("Write", "", "x"),
    ] {
        cases.push(case(Front::May, edit_call(tool, path, text)));
    }
    cases
        .push(case(Front::May, r#"{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":7}}"#));
    cases.push(case(Front::May, r#"{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":[]}"#));
    cases.push(case(
        Front::May,
        r#"{"hook_event_name":"PostToolUse","tool_name":"Edit","tool_input":{"file_path":"/w/a.ts"}}"#,
    ));
    cases.push(case(Front::May, r#"{"session_id":"s-1","hook_event_name":"PreToolUse","tool_name":"Read","tool_input":{"file_path":"/w/a.ts"}}"#));
    cases
}

#[test]
fn edit_hooks_answer_as_their_scripts() {
    check_all(&EDIT_HOOKS, &edit_cases, &nothing);
}

/// Text or a file that can end in a block or a warning: the script must decide.
#[test]
fn an_edit_a_hook_may_stop_reaches_its_script() {
    // Built from parts, so that this file passes the hooks it tests.
    let day = ["20", "26-05-27"].concat();
    let dated = format!("// {day} added\nconst a = 1;");
    let wrapper = ["export function reset", "ForTest() {}"].concat();
    let mark = ["// TO", "DO later"].concat();
    let cases: [(&str, &str, &str); 10] = [
        ("code-no-timestamps", "/w/a.ts", dated.as_str()),
        ("comment-adjacency", "/w/a.ts", "// about a\n\nconst a = 1;"),
        ("comment-adjacency", "/w/a.ts", "\nexport const a = 1;"),
        ("comment-brevity-in-tests", "/w/a.spec.ts", "it('x', () => {});"),
        ("tests-adapt-to-production", "/w/a.ts", wrapper.as_str()),
        ("tests-adapt-to-production", "/w/a.ts", "if (process.env.NODE_ENV === 'test') reset();"),
        ("pending-internal-work-needs-ticket", "/w/a.ts", mark.as_str()),
        ("selectors-pure", "/w/a.selector.ts", "Date.now()"),
        ("skill-names-user-facing-verbs", "/w/skills/x/SKILL.md", "name: x"),
        ("tasks-md-backend-guard", "/w/TASKS.md", "- [ ] x"),
    ];
    let hooks: Vec<&str> =
        cases.iter().map(|(id, _, _)| *id).collect::<std::collections::BTreeSet<_>>().into_iter().collect();
    let cases_for = |id: &str, _: &Scratch| -> Vec<Case> {
        cases
            .iter()
            .filter(|(hook, _, _)| *hook == id)
            .map(|(_, path, text)| case(Front::StepsAside, edit_call("Write", path, text)))
            .collect()
    };
    check_all(&hooks, &cases_for, &nothing);
}

const STOP_HOOKS: [&str; 9] = [
    "a-pr-is-not-ready",
    "always-on-watch-stop",
    "goal-judges-before-stop",
    "goal-retro-before-stop",
    "goal-wait-needs-background",
    "owner-review-pr-needs-ask",
    "perf-task-review",
    "retry-failed-before-stop",
    "verify-before-completion",
];

fn stop_cases(_: &str, scratch: &Scratch) -> Vec<Case> {
    let empty = scratch.path("work/transcript.jsonl");
    let empty = js(empty.to_str().unwrap());
    let mut cases = vec![
        case(
            Front::Answers,
            format!(
                r#"{{"session_id":"s-1","transcript_path":{empty},"cwd":"/w","hook_event_name":"Stop","stop_hook_active":false}}"#
            ),
        ),
        case(
            Front::Answers,
            r#"{"session_id":"s-1","transcript_path":"/nonexistent/t.jsonl","cwd":"/w","hook_event_name":"Stop","stop_hook_active":false}"#,
        ),
    ];
    for event in [
        r#"{"session_id":"s-1","hook_event_name":"Stop","stop_hook_active":true}"#,
        r#"{"session_id":"s-1","hook_event_name":"SubagentStop"}"#,
        r#"{"hook_event_name":"Stop","transcript_path":""}"#,
        r#"{"session_id":"a b","hook_event_name":"Stop"}"#,
        r#"{"session_id":"../x","hook_event_name":"Stop","transcript_path":null}"#,
        r#"{"session_id":7,"hook_event_name":"Stop"}"#,
        r#"{}"#,
        "",
    ] {
        cases.push(case(Front::May, event));
    }
    let mut off = case(Front::May, r#"{"hook_event_name":"Stop"}"#);
    off.env.push(("ALWAYS_ON_STOP_GUARD", "off".to_string()));
    cases.push(off);
    let mut pipeline = case(Front::May, r#"{"session_id":"s-1","hook_event_name":"Stop"}"#);
    pipeline.env.push(("MINSKY_PIPELINE", "1".to_string()));
    cases.push(pipeline);
    cases
}

#[test]
fn stop_hooks_answer_as_their_scripts() {
    check_all(&STOP_HOOKS, &stop_cases, &|scratch| fs::write(scratch.path("work/transcript.jsonl"), "").unwrap());
}

const SCAN_HOOKS: [&str; 4] =
    ["a-pr-is-not-ready", "owner-review-pr-needs-ask", "retry-failed-before-stop", "verify-before-completion"];

fn said(role: &str, content: &str) -> String {
    format!(r#"{{"type":"{role}","message":{{"role":"{role}","content":{content}}}}}"#)
}

fn tool_use(name: &str, input: &str) -> String {
    said("assistant", &format!(r#"[{{"type":"tool_use","id":"t1","name":"{name}","input":{input}}}]"#))
}

fn tool_result(extra: &str, text: &str) -> String {
    said("user", &format!(r#"[{{"type":"tool_result","tool_use_id":"t1"{extra},"content":{}}}]"#, js(text)))
}

/// A Stop event on a transcript with these rows, written to `name`.
fn stop_on(scratch: &Scratch, name: &str, rows: &[String]) -> String {
    let file = scratch.path("work").join(name);
    fs::write(&file, rows.iter().map(|row| format!("{row}\n")).collect::<String>()).unwrap();
    format!(
        r#"{{"session_id":"s-1","transcript_path":{},"cwd":"/w","hook_event_name":"Stop","stop_hook_active":false}}"#,
        js(file.to_str().unwrap())
    )
}

#[test]
fn a_transcript_with_nothing_to_check_is_answered_as_the_script_does() {
    let files = Scratch::new();
    let go = said("user", r#""go""#);
    let done = said("assistant", r#"[{"type":"text","text":"Done."}]"#);
    let read = tool_use("Read", r#"{"file_path":"/w/a.ts"}"#);
    let note = tool_use("Write", r#"{"file_path":"/w/README.md","content":"x"}"#);
    let sessions: [Vec<String>; 4] = [
        vec![go.clone(), done.clone()],
        vec![go.clone(), tool_use("Bash", r#"{"command":"git status"}"#), tool_result("", "clean"), done.clone()],
        vec![go.clone(), read, tool_result(r#","is_error":false"#, "a"), done.clone()],
        vec![go, note, tool_result("", "ok"), done],
    ];
    let events: Vec<String> =
        sessions.iter().enumerate().map(|(n, rows)| stop_on(&files, &format!("clear-{n}.jsonl"), rows)).collect();
    check_all(&SCAN_HOOKS, &|_, _| events.iter().map(|event| case(Front::Answers, event.clone())).collect(), &nothing);
}

#[test]
fn a_transcript_with_a_possible_finding_reaches_the_script() {
    let files = Scratch::new();
    let go = said("user", r#""go""#);
    let edit = tool_use("Edit", r#"{"file_path":"/w/a.ts","old_string":"1","new_string":"2"}"#);
    let pr = tool_use("Bash", r#"{"command":"gh pr create --title x --body 'needs owner review'"}"#);
    let waiting = vec![go.clone(), said("assistant", r#"[{"type":"text","text":"Ready for review."}]"#)];
    let numbered = tool_use("Bash", r#"{"command":"ls"}"#).replace(r#""id":"t1""#, r#""id":5"#);
    let plain = r#"{"type":"user","message":"hi"}"#.to_string();
    let cases: [(&str, Vec<String>); 6] = [
        ("owner-review-pr-needs-ask", vec![go.clone(), numbered]),
        ("verify-before-completion", vec![plain]),
        ("verify-before-completion", vec![go.clone(), edit]),
        ("a-pr-is-not-ready", vec![go.clone(), pr.clone()]),
        ("owner-review-pr-needs-ask", vec![go, pr]),
        ("owner-review-pr-needs-ask", waiting),
    ];
    for (n, (id, rows)) in cases.iter().enumerate() {
        let event = stop_on(&files, &format!("finding-{n}.jsonl"), rows);
        let scratch = Scratch::new();
        let answer = native_in(&checks_dir(), id, &scratch, &[], event.as_bytes());
        assert_eq!(answer.code, Some(UNDECIDED), "{id} {n}: {answer:?}");
        assert!(answer.rows.is_empty(), "{id} {n}: {answer:?}");
    }
}

/// The reported call IDs of every transcript, as one text.
fn reported(scratch: &Scratch) -> String {
    let dir = scratch.path("home/.local/state/agentbrew/retry-failed-before-stop");
    let Ok(entries) = fs::read_dir(&dir) else { return String::new() };
    let mut files: Vec<PathBuf> = entries.map(|entry| entry.unwrap().path()).collect();
    files.sort();
    files
        .iter()
        .map(|file| format!("{}:{}", file.file_name().unwrap().to_string_lossy(), fs::read_to_string(file).unwrap()))
        .collect()
}

#[test]
fn a_failed_call_is_reported_by_the_front_as_the_script_reports_it() {
    let files = Scratch::new();
    let go = said("user", r#""go""#);
    let call = |id: &str, name: &str, input: &str| {
        said("assistant", &format!(r#"[{{"type":"tool_use","id":"{id}","name":"{name}","input":{input}}}]"#))
    };
    let result = |id: &str, extra: &str, text: &str| {
        said("user", &format!(r#"[{{"type":"tool_result","tool_use_id":"{id}"{extra},"content":{}}}]"#, js(text)))
    };
    let bad = r#","is_error":true"#;
    let make = r#"{"command":"make check","timeout":5}"#;
    let turns: [Vec<String>; 7] = [
        vec![call("a1", "Bash", make), result("a1", bad, "Exit code 2: boom \u{2717}")],
        vec![
            call("b1", "Bash", make),
            result("b1", bad, "Exit code 2"),
            call("b2", "Bash", make),
            result("b2", bad, "Exit code 2"),
        ],
        vec![call("c1", "mcp__x__status", "{}"), result("c1", "", "Request Timed Out")],
        vec![
            call("d1", "Edit", r#"{"file_path":"/w/a.ts"}"#),
            result("d1", bad, "String not found"),
            call("d2", "Bash", r#"{"command":"make lint"}"#),
            result("d2", bad, "Permission to use Bash has been denied."),
        ],
        vec![
            call("e1", "Bash", r#"{"command":"grep -rn \"a > b\" src | head -3"}"#),
            result("e1", bad, "Exit code 1"),
            call("e2", "Bash", r#"{"command":"./deploy.sh > out.txt"}"#),
            result("e2", bad, "Exit code 1"),
        ],
        vec![
            call("f1", "Bash", make),
            result("f1", bad, "Exit code 2"),
            call("f2", "Bash", make),
            result("f2", "", "ok"),
            call("f3", "bad name", "{}"),
            result("f3", bad, "boom"),
        ],
        // A row with an escaped "message" key does not start a new turn for either form.
        vec![
            call("g1", "Bash", make),
            result("g1", bad, "Exit code 2"),
            go.replace("\"message\"", "\"mess\\u0061ge\""),
            said("assistant", r#"[{"type":"text","text":"Done."}]"#),
        ],
    ];
    for (n, turn) in turns.into_iter().enumerate() {
        let rows: Vec<String> = std::iter::once(go.clone()).chain(turn).collect();
        let event = stop_on(&files, &format!("failed-{n}.jsonl"), &rows);
        let (native_side, script_side) = (Scratch::new(), Scratch::new());
        // The second Stop finds the calls already reported.
        for stop in 1..=2 {
            let native = native_in(&checks_dir(), "retry-failed-before-stop", &native_side, &[], event.as_bytes());
            let real = script("retry-failed-before-stop", &script_side, &[], event.as_bytes());
            assert_eq!(native, real, "turn {n}, stop {stop}");
            assert_eq!(native.stdout.contains(r#""decision":"block""#), stop == 1, "turn {n}: {native:?}");
            assert_eq!(reported(&native_side), reported(&script_side), "turn {n}, stop {stop}");
        }
    }
}

/// `count` failed calls with the IDs `id<from>` and up.
fn failures(from: usize, count: usize) -> Vec<String> {
    (from..from + count)
        .flat_map(|n| {
            let id = format!("id{n}");
            [tool_use("Bash", r#"{"command":"make"}"#), tool_result(r#","is_error":true"#, "boom")]
                .map(|row| row.replace("\"t1\"", &format!("\"{id}\"")))
        })
        .collect()
}

#[test]
fn the_state_file_keeps_the_newest_ids_as_the_script_does() {
    let files = Scratch::new();
    let (native_side, script_side) = (Scratch::new(), Scratch::new());
    let mut rows = vec![said("user", r#""go""#)];
    for from in [0, 150] {
        rows.extend(failures(from, 150));
        let event = stop_on(&files, "many.jsonl", &rows);
        let native = native_in(&checks_dir(), "retry-failed-before-stop", &native_side, &[], event.as_bytes());
        let real = script("retry-failed-before-stop", &script_side, &[], event.as_bytes());
        assert!(native.rows.iter().any(|line| line.contains(&format!(r#""placeId":"id{}""#, from + 149))));
        assert_eq!(native.code, Some(0), "{native:?}");
        assert_eq!(native, real, "from {from}");
        assert_eq!(reported(&native_side), reported(&script_side), "from {from}");
    }
    let kept = reported(&native_side);
    assert_eq!(kept.lines().count(), 200, "{kept}");
    assert!(kept.ends_with("id299\n") && !kept.contains("id99\n"), "{kept}");
}

#[test]
fn a_state_folder_that_cannot_be_written_still_blocks_as_the_script_does() {
    let files = Scratch::new();
    let mut rows = vec![said("user", r#""go""#)];
    rows.extend(failures(0, 1));
    let event = stop_on(&files, "locked.jsonl", &rows);
    let (native_side, script_side) = (Scratch::new(), Scratch::new());
    // A file where the folder belongs: no user, root included, can create it.
    for side in [&native_side, &script_side] {
        fs::create_dir_all(side.path("home/.local/state")).unwrap();
        fs::write(side.path("home/.local/state/agentbrew"), "").unwrap();
    }
    for stop in 1..=2 {
        let native = native_in(&checks_dir(), "retry-failed-before-stop", &native_side, &[], event.as_bytes());
        let real = script("retry-failed-before-stop", &script_side, &[], event.as_bytes());
        assert_eq!(native, real, "stop {stop}");
        assert!(native.stdout.contains(r#""decision":"block""#), "stop {stop}: {native:?}");
    }
}

/// The group runner leaves a block to the dispatcher, which asks the front.
#[test]
fn a_block_through_the_dispatcher_front_is_the_scripts_block() {
    let files = Scratch::new();
    let mut rows = vec![said("user", r#""go""#)];
    rows.extend(failures(0, 1));
    let event = stop_on(&files, "dispatch.jsonl", &rows);
    let (front_side, script_side) = (Scratch::new(), Scratch::new());
    // A front that records the exit code of the program: 0 means it answered.
    // A child process writes it, so no test thread holds it open for writing.
    let front = front_side.path("front");
    let codes = front_side.path("codes");
    let text = format!("#!/bin/sh\n\"{BIN}\" \"$@\"\nrc=$?\necho $rc >>\"{}\"\nexit $rc\n", codes.display());
    let made = Command::new("sh")
        .args(["-c", r#"printf '%s' "$1" >"$2" && chmod 755 "$2""#, "sh", &text])
        .arg(&front)
        .status()
        .unwrap();
    assert!(made.success());
    let dispatch = checks_dir().join("../dispatch.sh");
    let mut command = Command::new("bash");
    command.arg(dispatch).arg("--front").arg(&front).arg("retry-failed-before-stop");
    let through = run(command, &front_side, "front.jsonl", &[], event.as_bytes());
    let real = script("retry-failed-before-stop", &script_side, &[], event.as_bytes());
    assert_eq!(fs::read_to_string(&codes).unwrap(), "0\n");
    assert!(through.stdout.contains(r#""decision":"block""#), "{through:?}");
    assert_eq!(through, real);
    assert_eq!(reported(&front_side), reported(&script_side));
}

/// Text on which `jq` and this program could differ goes to the script.
#[test]
fn a_doubtful_failed_call_reaches_the_script() {
    let go = said("user", r#""go""#);
    let failed = tool_result(r#","is_error":true"#, "boom");
    let float = tool_use("Bash", r#"{"command":"make","timeout":1.5}"#);
    let twice = [float.clone(), failed.clone(), float.replace("t1", "t2"), failed.replace("t1", "t2")];
    let week = Scratch::new();
    let table = week.path("report-only.tsv");
    fs::write(&table, "hook\tsince\tuntil\nretry-failed-before-stop\t2026-01-01\t2099-01-01\n").unwrap();
    let report_only = [("HOOK_REPORT_ONLY_FILE", table.to_str().unwrap())];
    let plain_failure = [tool_use("Bash", r#"{"command":"make"}"#), failed.clone()];
    // A number that an `f64` rounds to 1: `jq` says the two calls differ.
    let long = tool_use("Bash", r#"{"command":"make","n":1.0000000000000000001}"#);
    let short = tool_use("Bash", r#"{"command":"make","n":1}"#).replace("t1", "t2");
    let rounded = [long, failed.clone(), short, tool_result("", "ok").replace("t1", "t2")];
    let cases = [(&twice[..], &[][..]), (&plain_failure[..], &report_only[..]), (&rounded[..], &[][..])];
    for (n, (turn, env)) in cases.into_iter().enumerate() {
        let rows: Vec<String> = std::iter::once(go.clone()).chain(turn.iter().cloned()).collect();
        let scratch = Scratch::new();
        let event = stop_on(&scratch, "doubt.jsonl", &rows);
        let answer = native_in(&checks_dir(), "retry-failed-before-stop", &scratch, env, event.as_bytes());
        assert_eq!(answer.code, Some(UNDECIDED), "{n}: {answer:?}");
        assert!(answer.rows.is_empty() && answer.stdout.is_empty(), "{n}: {answer:?}");
        assert_eq!(reported(&scratch), "", "{n}");
    }
    // The group runner prints nothing: the dispatcher asks the front again.
    let rows: Vec<String> = std::iter::once(go).chain(plain_failure).collect();
    let scratch = Scratch::new();
    let event = stop_on(&scratch, "group.jsonl", &rows);
    let mut command = Command::new(BIN);
    command.args(["run-group", "retry-failed-before-stop"]);
    let dir = checks_dir();
    let env = [("AGENTBREW_HOOK_NATIVE", "only"), ("AGENTBREW_HOOK_SCRIPTS_DIR", dir.to_str().unwrap())];
    let answer = run(command, &scratch, "group.jsonl.log", &env, event.as_bytes());
    assert_eq!(answer.code, Some(UNDECIDED), "{answer:?}");
    assert!(answer.rows.is_empty() && answer.stdout.is_empty(), "{answer:?}");
    assert_eq!(reported(&scratch), "");
}

/// Blank rows do not change a scan, so only the size sends this one to the script.
#[test]
fn a_transcript_over_the_size_limit_reaches_the_script() {
    let scratch = Scratch::new();
    let event = stop_on(&scratch, "big.jsonl", &[]);
    fs::write(scratch.path("work/big.jsonl"), vec![b'\n'; 64 * 1024 * 1024 + 1]).unwrap();
    for id in SCAN_HOOKS {
        let answer = native_in(&checks_dir(), id, &scratch, &[], event.as_bytes());
        assert_eq!(answer.code, Some(UNDECIDED), "{id}: {answer:?}");
    }
}

#[test]
fn an_answer_on_owner_review_clears_the_block_count() {
    let scratch = Scratch::new();
    let counter = scratch.path("home/.local/state/agentbrew/owner-review-pr-needs-ask/s-1.blocks");
    fs::create_dir_all(counter.parent().unwrap()).unwrap();
    fs::write(&counter, "2 #5\n").unwrap();
    let event = stop_on(&scratch, "t.jsonl", &[]);
    let answer = native_in(&checks_dir(), "owner-review-pr-needs-ask", &scratch, &[], event.as_bytes());
    assert_eq!(answer.code, Some(0), "{answer:?}");
    assert!(!counter.exists());
}

#[test]
fn an_active_goal_reaches_the_script() {
    let goal = |id: &str, _: &Scratch| -> Vec<Case> {
        let event = r#"{"session_id":"s-1","hook_event_name":"Stop","tool_name":"Write","tool_input":{"file_path":"/w/a.ts","content":"x"}}"#;
        let _ = id;
        vec![case(Front::StepsAside, event)]
    };
    let with_state = |scratch: &Scratch| {
        let state = scratch.path("home/.cache/agentbrew/run-goal");
        fs::create_dir_all(&state).unwrap();
        fs::write(state.join("s-1.contract.md"), "# Goal\n").unwrap();
        fs::write(state.join("s-1.pending"), "").unwrap();
    };
    let hooks = ["goal-retro-before-stop", "goal-judges-before-stop", "goal-contract-before-edit"];
    check_all(&hooks, &goal, &with_state);
}

fn prompt_cases(_: &str, _: &Scratch) -> Vec<Case> {
    let prompt = |text: &str| {
        format!(r#"{{"session_id":"s-1","cwd":"/w","hook_event_name":"UserPromptSubmit","prompt":{}}}"#, js(text))
    };
    let mut cases = vec![case(Front::Answers, prompt("Summarize the README."))];
    for text in
        ["", "next-tasks", "/goals", "  /goal\n", "/goal", "what is the next task?", "\n\nhello\n/goal x", "goal"]
    {
        cases.push(case(Front::May, prompt(text)));
    }
    cases.push(case(Front::May, r#"{"session_id":"s-1","prompt":null}"#));
    cases.push(case(Front::May, r#"{"prompt":{"text":"/goal x"}}"#));
    cases
}

#[test]
fn prompt_hooks_answer_as_their_scripts() {
    check_all(&["goal-set-loads-run-goal", "next-task-open-work-first"], &prompt_cases, &nothing);
}

#[test]
fn a_goal_or_next_task_prompt_reaches_the_script() {
    let prompt = |text: &str| format!(r#"{{"session_id":"s-1","prompt":{}}}"#, js(text));
    let cases_for = |id: &str, _: &Scratch| -> Vec<Case> {
        let asks: &[&str] = if id == "goal-set-loads-run-goal" {
            &["/goal ship it", "/goal\tx", " \n/goal\nx"]
        } else {
            &["/next-task", " \n/Next-Task now", "next task please", "NEXT-TASK"]
        };
        asks.iter().map(|ask| case(Front::StepsAside, prompt(ask))).collect()
    };
    check_all(&["goal-set-loads-run-goal", "next-task-open-work-first"], &cases_for, &nothing);
}

fn mcp_cases(_: &str, _: &Scratch) -> Vec<Case> {
    let call = |tool: &str, input: &str| {
        format!(
            r#"{{"session_id":"s-1","cwd":"/w","hook_event_name":"PreToolUse","tool_name":{},"tool_input":{input}}}"#,
            js(tool)
        )
    };
    let mut cases = Vec::new();
    for tool in [
        "mcp__drive__",
        "mcp__google-drive-mcp__",
        "mcp__atlassian__",
        "mcp__jira-mcp__",
        "mcp__drive__getDoc",
        "mcp__google-drive-mcp__listComments",
        "mcp__jira-mcp__create_issue",
        "mcp__atlassian__createJiraIssue",
        "mcp__jira-mcp__search",
        "Bash",
        "",
    ] {
        cases.push(case(Front::May, call(tool, "{}")));
        cases.push(case(Front::May, call(tool, r#"{"parent":null,"parentKey":false,"summary":"x"}"#)));
    }
    cases.push(case(Front::May, call("mcp__jira-mcp__create_issue", r#"{"parent":{"key":"PROJ-1"}}"#)));
    cases
}

#[test]
fn mcp_hooks_answer_as_their_scripts() {
    check_all(&["gdoc-comment-preservation", "gdoc-surgical-edit-only", "jira-no-grandchildren"], &mcp_cases, &nothing);
}

#[test]
fn a_bypass_switch_reaches_the_script() {
    let cases_for = |id: &str, _: &Scratch| -> Vec<Case> {
        let mut bypass = case(Front::StepsAside, bash_call("git status"));
        let name: &'static str = match id {
            "no-git-add-all" => "HOOK_BYPASS_NO_GIT_ADD_ALL",
            "no-shell-xtrace" => "HOOK_BYPASS_NO_SHELL_XTRACE",
            _ => "HOOK_BYPASS_POLL_LOOP_HINT",
        };
        bypass.env.push((name, "1".to_string()));
        let mut named = case(Front::StepsAside, bash_call("git status"));
        named.env.push(("HOOK_TOOL_NAME", "Other".to_string()));
        vec![bypass, named]
    };
    check_all(&["no-git-add-all", "no-shell-xtrace", "poll-loop-hint"], &cases_for, &nothing);
}

/// A copy of the hook scripts in the deploy layout: `lib/` beside the scripts.
fn deployed_copy(scratch: &Scratch) -> PathBuf {
    let dir = scratch.path("scripts");
    fs::create_dir_all(dir.join("lib")).unwrap();
    let checks = checks_dir();
    for (from, to) in [(checks.clone(), dir.clone()), (checks.join("../lib"), dir.join("lib"))] {
        for entry in fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            if entry.file_type().unwrap().is_file() {
                fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
            }
        }
    }
    dir
}

#[test]
fn a_front_answers_only_for_the_files_it_was_built_from() {
    let scratch = Scratch::new();
    let dir = deployed_copy(&scratch);
    let event = bash_call("git status");
    let answer = native_in(&dir, "no-git-add-all", &scratch, &[], event.as_bytes());
    assert_eq!(answer.code, Some(0), "the deploy layout is known: {answer:?}");
    assert_eq!(answer.rows.len(), 1);

    // An overlay or another release changed the script: the script decides.
    let script = dir.join("no-git-add-all.sh");
    let mut changed = fs::read(&script).unwrap();
    changed.extend_from_slice(b"# changed\n");
    fs::write(&script, &changed).unwrap();
    let aside = native_in(&dir, "no-git-add-all", &scratch, &[], event.as_bytes());
    assert_eq!(aside.code, Some(UNDECIDED));
    assert!(aside.rows.is_empty());

    // A changed library stops every front that loads it.
    let other = native_in(&dir, "no-shell-xtrace", &scratch, &[], event.as_bytes());
    assert_eq!(other.code, Some(0));
    fs::write(dir.join("lib/verdict.sh"), "exit 2\n").unwrap();
    let aside = native_in(&dir, "no-shell-xtrace", &scratch, &[], event.as_bytes());
    assert_eq!(aside.code, Some(UNDECIDED));
}

#[test]
fn an_answer_starts_no_other_program() {
    let scratch = Scratch::new();
    let dir = checks_dir();
    let event = bash_call("git status");
    // With an empty PATH there is no bash and no jq to start.
    let no_tools = [("PATH", "/nonexistent")];
    let answer = native_in(&dir, "no-git-add-all", &scratch, &no_tools, event.as_bytes());
    assert_eq!(answer.code, Some(0), "{answer:?}");
    assert_eq!(
        answer.rows,
        [
            r#""hookId":"no-git-add-all","decision":"allow","reason":"no add-all pattern detected","toolName":"Bash","event":"PreToolUse","sessionId":"s-1"}"#
        ]
    );

    // `AGENTBREW_HOOK_NATIVE=0` turns the fronts off: the script must start, and cannot.
    let off = [("PATH", "/nonexistent"), ("AGENTBREW_HOOK_NATIVE", "0")];
    let needs_bash = native_in(&dir, "no-git-add-all", &scratch, &off, event.as_bytes());
    assert_eq!(needs_bash.code, Some(127), "{needs_bash:?}");
    assert!(needs_bash.rows.is_empty());
}

#[test]
fn the_script_gets_the_event_the_front_has_read() {
    let scratch = Scratch::new();
    let dir = checks_dir();
    // Larger than a pipe buffer: the front reads it all, then the script must too.
    let filler = "x".repeat(300_000);
    let event = bash_call(&format!("echo {filler}; git add -A"));
    let mut through = Command::new(BIN);
    through.args(["run", "no-git-add-all"]);
    let scripts = [("AGENTBREW_HOOK_SCRIPTS_DIR", dir.to_str().unwrap())];
    let got = run(through, &scratch, "native.jsonl", &scripts, event.as_bytes());
    let want = script("no-git-add-all", &scratch, &[], event.as_bytes());
    assert_eq!(want.code, Some(2), "the direct run is the baseline: {}", want.stderr);
    assert_eq!(got, want);
}

#[test]
fn a_hook_with_no_front_is_undecided_in_only_mode() {
    let scratch = Scratch::new();
    let aside = native_in(&checks_dir(), "perf-record", &scratch, &[], b"{}");
    assert_eq!(aside.code, Some(UNDECIDED));
    assert!(aside.stdout.is_empty() && aside.stderr.is_empty() && aside.rows.is_empty());
}

/// Commands that skill-scoped-limits reads only after it rebuilds them.
#[test]
fn a_rebuilt_command_reaches_the_skill_limits_script() {
    let cases_for = |_: &str, _: &Scratch| -> Vec<Case> {
        let mut cases: Vec<Case> =
            ["en>&1v", "print>&2env", "env\\x", "tsc --wa>&1tch", "tsc -->&1-watch", "e<&->&1nv", "np>&1m i"]
                .iter()
                .map(|command| case(Front::StepsAside, bash_call(command)))
                .collect();
        cases.push(case(Front::Answers, bash_call("git status 2>&1")));
        cases.push(case(
            Front::May,
            r#"{"session_id":"s-1","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":true}}"#,
        ));
        cases
    };
    check_all(&["skill-scoped-limits"], &cases_for, &nothing);
}

#[test]
fn a_skill_call_in_the_transcript_reaches_the_skill_limits_script() {
    let files = Scratch::new();
    let plain = tool_use("Skill", r#"{"skill":"review"}"#);
    let escaped = plain.replace(r#""Skill""#, r#""\u0053kill""#);
    for (name, row) in [("plain.jsonl", plain), ("escaped.jsonl", escaped)] {
        let file = files.path("work").join(name);
        fs::write(&file, format!("{row}\n")).unwrap();
        let transcript = js(file.to_str().unwrap());
        let call = |tool: &str| {
            format!(
                r#"{{"session_id":"s-1","transcript_path":{transcript},"hook_event_name":"PreToolUse","tool_name":"{tool}","tool_input":{{"file_path":"/w/a.ts","content":"x"}}}}"#
            )
        };
        let mut question = case(Front::StepsAside, call("AskUserQuestion"));
        question.env.push(("AGENTBREW_UNATTENDED", "1".to_string()));
        let cases = [case(Front::StepsAside, call("Edit")), case(Front::StepsAside, call("Write")), question];
        let failures = check_hook("skill-scoped-limits", &cases, &nothing);
        assert!(failures.is_empty(), "{name}: {}", failures.join("\n"));
    }
}

/// A transcript with rows, or a reply that is not short: the script must decide.
#[test]
fn a_stop_with_text_to_read_reaches_the_later_stop_scripts() {
    let files = Scratch::new();
    let rows = [said("user", r#""go""#), said("assistant", r#"[{"type":"text","text":"Done."}]"#)];
    let with_rows = stop_on(&files, "rows.jsonl", &rows);
    let long = format!(
        r#"{{"session_id":"s-1","hook_event_name":"Stop","stop_hook_active":false,"last_assistant_message":{}}}"#,
        js(&"word ".repeat(30))
    );
    for (id, event) in [
        ("closeout-before-stop", with_rows.clone()),
        ("judge-plain-language-stop", with_rows),
        ("judge-plain-language-stop", long),
    ] {
        let scratch = Scratch::new();
        let answer = native_in(&checks_dir(), id, &scratch, &[], event.as_bytes());
        assert_eq!(answer.code, Some(UNDECIDED), "{id}: {answer:?}");
        assert!(answer.rows.is_empty(), "{id}: {answer:?}");
    }
}

#[test]
fn pin_check_reports_only_affected_fronts_without_running_scripts() {
    let scratch = Scratch::new();
    let dir = deployed_copy(&scratch);
    let check = |sources: &[String]| {
        let output = Command::new(BIN).args(["pins", "--check"]).arg(&dir).args(sources).output().unwrap();
        assert!(output.status.success(), "{output:?}");
        String::from_utf8(output.stdout).unwrap()
    };
    assert_eq!(check(&[]), "");
    let overlay = scratch.path("override.sh");
    fs::write(&overlay, "exit 2\n").unwrap();
    assert_eq!(check(&[format!("no-git-add-all={}", overlay.display())]), "no-git-add-all\n");
    fs::write(dir.join("no-git-add-all.sh"), "exit 2\n").unwrap();
    assert_eq!(check(&[]), "no-git-add-all\n");
    fs::write(dir.join("lib/verdict.sh"), "exit 2\n").unwrap();
    let affected = check(&[]);
    assert!(affected.lines().any(|id| id == "block-local-tests"));
    assert_eq!(affected.lines().filter(|id| *id == "no-git-add-all").count(), 1);
}
