mod live_ask {
    use super::*;

    const TURN: &str = r#"{"type":"user","uuid":"turn-a","message":{"role":"user","content":"test"}}"#;
    const ASK: &str = "Can you review PR #42?";
    const CREATE: &str = "gh api repos/example/demo/pulls/42/reviews -X POST";
    const VIEW: &str = "gh pr view 42 --json state";

    fn call(command: &str, output: &str) -> String {
        let output = json_str(output);
        format!(
            r#"{{"type":"assistant","message":{{"content":[{{"type":"tool_use","id":"a","name":"Bash","input":{{"command":"{command}"}}}}]}}}}
{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"a","content":{output}}}]}}}}"#
        )
    }

    fn check(rows: &str, question: Option<&str>) -> bool {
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
        let result = decide(id, &[("XDG_STATE_HOME", dir.to_str().unwrap())], &event);
        fs::remove_dir_all(dir).unwrap();
        result.is_ok_and(|d| d.block.is_some())
    }

    #[test]
    fn pending_review() {
        assert!(check(&call(CREATE, r#"{"state":"PENDING","id":7}"#), None));
    }

    #[test]
    fn missing_probe() {
        assert!(check("", Some(ASK)));
    }

    #[test]
    fn merged_target() {
        assert!(check(&call(VIEW, r#"{"state":"MERGED"}"#), Some(ASK)));
    }

    #[test]
    fn valid_transcripts() {
        let mut elapsed = Vec::new();
        let mut blocks = 0;
        for n in 1..=200 {
            let rows = call(&format!("gh pr view {n} --json state"), r#"{"state":"OPEN"}"#);
            let question = format!("Please review PR #{n}?");
            let start = std::time::Instant::now();
            blocks += usize::from(check(&rows, Some(&question)));
            blocks += usize::from(check(&rows, None));
            elapsed.push(start.elapsed());
        }
        elapsed.sort();
        eprintln!("false blocks {blocks}/200, paired p95 {:?}", elapsed[189]);
        assert_eq!(blocks, 0);
        assert!(elapsed[189].as_millis() < 50);
    }
}
