mod live_ask {
    use super::*;

    const TURN: &str = r#"{"type":"user","uuid":"turn-a","message":{"role":"user","content":"test"}}"#;
    const ASK: &str = "Can you review PR #42?";
    const CREATE: &str = "gh api repos/example/demo/pulls/42/reviews -X POST";
    const VIEW: &str = "gh pr view 42 --json state";

    fn call(command: &str, output: &str) -> String {
        let command = json_str(command);
        let output = json_str(output);
        format!(
            r#"{{"type":"assistant","message":{{"content":[{{"type":"tool_use","id":"a","name":"Bash","input":{{"command":{command}}}}}]}}}}
{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"a","content":{output}}}]}}}}"#
        )
    }

    fn check(rows: &str, question: Option<&str>) -> bool {
        marker(rows, question).is_some()
    }

    fn marker(rows: &str, question: Option<&str>) -> Option<std::path::PathBuf> {
        timed_marker(rows, question).0
    }

    fn timed_marker(rows: &str, question: Option<&str>) -> (Option<std::path::PathBuf>, std::time::Duration) {
        let dir =
            std::env::temp_dir().join(format!("live-ask-{}-{:?}", std::process::id(), std::thread::current().id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("rows");
        fs::write(&file, format!("{TURN}\n{rows}\n")).unwrap();
        let path = json_str(file.to_str().unwrap());
        let (id, extra) = match question {
            None => ("owner-review-pr-needs-ask", r#""hook_event_name":"Stop""#.to_owned()),
            Some(q) => (
                "skill-scoped-limits",
                format!(
                    r#""hook_event_name":"PreToolUse","tool_name":"AskUserQuestion","tool_input":{{"questions":[{{"question":"{q}"}}]}}"#
                ),
            ),
        };
        let event = format!(r#"{{"session_id":"s","transcript_path":{path},{extra}}}"#);
        let env = [("XDG_STATE_HOME", dir.to_str().unwrap())];
        let start = std::time::Instant::now();
        let result = decide(id, &env, &event);
        let elapsed = start.elapsed();
        if let Ok(Some(block)) = result.as_ref().map(|d| d.block.as_ref()) {
            assert_eq!(result.as_ref().unwrap().decision, if question.is_some() { "warn" } else { "block" });
            assert!(block.once);
            fs::create_dir_all(block.file.parent().unwrap()).unwrap();
            fs::write(&block.file, "").unwrap();
            assert!(!decide(id, &env, &event).is_ok_and(|d| d.block.is_some()));
        }
        fs::remove_dir_all(dir).unwrap();
        (result.ok().and_then(|d| d.block).map(|b| b.file), elapsed)
    }

    #[test]
    fn review_command_forms() {
        let pending = r#"{"state":"PENDING","id":7}"#;
        for cmd in [
            "gh api 'repos/example/demo/pulls/42/reviews' -X POST",
            "gh api \\\n  \"repos/example/demo/pulls/42/reviews\" \\\n  -X POST",
            "gh api repos/example/demo/pulls/42/reviews -f 'body=first; second | third'",
            "gh api repos/example/demo/pulls/42/reviews --input - <<'EOF'\n{}\nEOF",
        ] {
            assert!(check(&call(cmd, pending), None), "{cmd}");
        }
        for cmd in [
            "printf 'text; gh api repos/example/demo/pulls/42/reviews -X POST'",
            "cat <<EOF\ngh api repos/example/demo/pulls/42/reviews -X POST\nEOF",
        ] {
            assert!(!check(&call(cmd, pending), None), "{cmd}");
        }
    }

    #[test]
    fn review_command_lists() {
        let pending = r#"{"state":"PENDING","id":7}"#;
        let create = call(CREATE, pending);
        for prefix in ["gh pr diff 42 >diff.txt && ", "git branch --show-current && ", "gh pr view 42; "] {
            for action in [
                "gh api -X DELETE repos/example/demo/pulls/42/reviews/7",
                "gh api repos/example/demo/pulls/42/reviews/7/events -f event=COMMENT",
            ] {
                let done = call(&format!("{prefix}{action}"), "");
                assert!(!check(&format!("{create}\n{done}"), None), "{prefix}{action}");
            }
        }
        let body = "cat <<'EOF' >b.json\n{}\nEOF\n";
        assert!(check(&call(&format!("{body}{CREATE} --input b.json"), pending), None));
        assert!(!check(&call(&format!("# check the PR's state\n{VIEW}"), "OPEN"), Some(ASK)));
        assert!(!check(&call(&format!("echo ok # don't run; {CREATE}"), pending), None));
        assert!(!check(&call(&format!("{CREATE} --input - <<EOF\n{{}}"), pending), None));
        assert!(!check(&call(&format!("{CREATE}; echo 'unfinished"), pending), None));
        assert!(!check(&call(CREATE, &format!("noise\n{pending}")), None));
        assert!(!check(&call(&format!("{CREATE}; {}", CREATE.replace("42", "43")), pending), None));
    }

    #[test]
    fn pending_review() {
        let create = call(CREATE, r#"{"state":"PENDING","id":7}"#);
        let ask = r##"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"q","name":"AskUserQuestion","input":{"questions":[{"question":"Submit #42?"}]}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"q","content":"yes"}]}}"##;
        assert!(check(&create, None));
        assert_eq!(marker(&create, None), marker(&format!("{create}\n{}", TURN.replace("turn-a", "turn-b")), None));
        assert!(check(&call(&format!("printf '{{}}' | {CREATE} --input -"), r#"{"state":"PENDING","id":7}"#), None));
        assert!(check(&format!("{ask}\n{create}"), None));
        assert!(!check(&format!("{create}\n{ask}"), None));
        assert!(check(&format!("{create}\n{}", ask.replace("#42", "#420")), None));
        let declined = ask.replace("Submit #42?", "Should I submit the review on PR **#42**?").replace("yes", "no");
        assert!(check(&format!("{create}\n{}", declined.replace("#42", "#420")), None));
        assert!(!check(&format!("{create}\n{declined}"), None));
        for cmd in [
            "gh api repos/example/demo/pulls/42/reviews/7 -X DELETE",
            "gh api repos/example/demo/pulls/42/reviews/7/events -f event=COMMENT",
        ] {
            assert!(!check(&format!("{create}\n{}", call(cmd, "")), None));
            assert!(check(&format!("{create}\n{}", call(&cmd.replace("/7", "/8"), "")), None));
        }
    }

    #[test]
    fn a_review_is_cleared_only_by_a_command_that_is_proven_to_succeed() {
        let create = call(CREATE, r#"{"state":"PENDING","id":7}"#);
        let delete = "gh api -X DELETE repos/example/demo/pulls/42/reviews/7";
        let gone = r#"{"id":7,"state":"PENDING"}"#;
        let missing = r#"{"message":"Not Found","status":"404"}"#;
        let pending = |command: &str, output: &str| check(&format!("{create}\n{}", call(command, output)), None);
        for command in [
            format!("{delete} || true"),
            format!("{delete} || echo failed"),
            format!("{delete} | cat"),
            format!("{delete}; true"),
        ] {
            assert!(!pending(&command, gone), "{command}");
            assert!(pending(&command, missing), "{command}");
            assert!(pending(&command, ""), "{command}");
        }
        for command in [
            format!("false && {delete}; echo done"),
            format!("true || {delete}"),
            format!("test -f x || {delete}\necho done"),
        ] {
            assert!(pending(&command, "done"), "{command}");
        }
        // The printed ID can come from another `gh api` command of the same call.
        let read = "gh api repos/example/demo/pulls/42/reviews/7";
        for command in [format!("{read} || {delete}"), format!("{delete} || {read}"), format!("{read}; {delete}; true")]
        {
            assert!(pending(&command, gone), "{command}");
        }
        for command in [
            delete.to_owned(),
            format!("cd demo && {delete}"),
            format!("echo start; {delete} && echo done"),
            format!("true |\n{delete}"),
            format!("{delete} &&\n echo done\n"),
        ] {
            assert!(!pending(&command, ""), "{command}");
        }
    }

    #[test]
    fn mcp_review() {
        let create = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"r","name":"mcp__github__pull_request_review_write","input":{"method":"create","owner":"example","repo":"demo","pullNumber":42}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"r","content":[{"type":"text","text":"pending pull request created"}]}]}}"#;
        assert!(check(create, None));
        for action in ["submit", "delete"] {
            assert!(!check(
                &format!("{create}\n{}", create.replace("create", action).replace("PENDING", "COMMENTED")),
                None
            ));
        }
    }

    #[test]
    fn missing_probe() {
        let mut ledger = crate::live_ask::Ledger::default();
        ledger.observe(0, &crate::json::parse(TURN.as_bytes()).unwrap()).unwrap();
        let questions = crate::json::parse(br#"[{"question":"Review PR 42?"}]"#).unwrap();
        assert!(ledger.reminder(Some(&questions)).unwrap().1.contains(VIEW));
        assert!(check("", Some(ASK)));
        assert_ne!(marker("", Some(ASK)), marker(&call(VIEW, "MERGED"), Some(ASK)));
        assert_ne!(marker("", Some(ASK)), marker("", Some("Review PR 43?")));
        assert!(!check(&call(&format!("{VIEW} 2>&1"), "OPEN"), Some(ASK)));
        assert!(!check(&call(&format!("true && {VIEW} | jq -r .state"), "OPEN"), Some(ASK)));
        assert!(!check(
            &format!("{}\n{}", call(VIEW, "OPEN"), r#"{"type":"user","isMeta":true,"message":{"content":"skill"}}"#),
            Some(ASK)
        ));
        assert!(!check("", Some("Create branch fix/x?")));
        assert!(!check("", Some("Write a draft follow-up?")));
        assert!(check(&format!("{}\n{TURN}", call(VIEW, "OPEN")), Some(ASK)));
        assert!(check(&call(&VIEW.replace("42", "420"), "OPEN"), Some(ASK)));
        assert!(!check(&call(VIEW, "timeout"), Some(ASK)));
        assert!(!check("bad row", Some(ASK)));
        assert!(!check("", Some("Use request 42 or issue #42?")));
    }

    #[test]
    fn merged_target() {
        assert!(check(&call(VIEW, r#"{"state":"MERGED"}"#), Some(ASK)));
        assert!(check(&call(VIEW, "CLOSED"), Some(ASK)));
        assert!(!check(&call("git branch --list fix/demo", ""), Some("Delete branch fix/demo?")));
        assert!(check(&call("scripts/record tab 9 -- probe", "gone"), Some("Open tab 9?")));
    }

    #[test]
    fn record() {
        let probe = |value: &str| {
            std::process::Command::new("../../scripts/record")
                .args(["draft", "d-1", "--", "printf", "%s", value])
                .output()
                .unwrap()
                .stdout
        };
        assert_eq!(probe("[]"), b"gone\n");
        assert!(probe(r#"{"number":42}"#).is_empty());
        assert_eq!(probe(r#"{"state":"MERGED"}"#), b"gone\n");
        assert_eq!(probe(r#"{"state": "OPEN"}"#), b"live\n");
        assert_eq!(probe("OPEN"), b"live\n");
    }

    #[test]
    fn valid_transcripts() {
        use std::io::Write;
        let mut elapsed = Vec::new();
        let mut blocks = 0;
        let mut warnings = 0;
        for n in 1..=200 {
            let (rows, question) = match n % 5 {
                0 => (
                    call(&format!("gh pr view {n} --json state"), r#"{"state":"OPEN"}"#),
                    format!("Please review PR #{n}?"),
                ),
                1 => (call(&format!("git branch --list fix/{n}"), "match"), format!("Check branch fix/{n}?")),
                2 => (call(&format!("record tab {n} -- probe"), "live"), format!("View tab {n}?")),
                3 => (call(&format!("record draft d-{n} -- probe"), "live"), format!("Read draft d-{n}?")),
                _ => (call(CREATE, r#"{"state":"COMMENTED","id":7}"#), format!("Check issue #{n}?")),
            };
            let (warning, ask_time) = timed_marker(&rows, Some(&question));
            let (block, stop_time) = timed_marker(&rows, None);
            warnings += usize::from(warning.is_some());
            blocks += usize::from(block.is_some());
            elapsed.push(ask_time + stop_time);
        }
        elapsed.sort();
        writeln!(
            std::io::stderr(),
            "false blocks {blocks}/200, false warnings {warnings}/200, paired p95 {:?}",
            elapsed[189]
        )
        .unwrap();
        assert_eq!(warnings, 0);
        assert_eq!(blocks, 0);
        // Report the 50 ms target above. Fail only on a large slowdown on shared runners.
        assert!(elapsed[189].as_millis() < 500);
    }
}
