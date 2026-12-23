//! The hook files that the native fronts were checked against.
//!
//! A front answers only when the deployed script and its libraries have these
//! hashes. So when a hook script changes, its front stops and the script runs
//! again, until someone checks the front against the new script and puts the
//! new hash here. The first test below fails with the new hash when a file in
//! this tree differs. Contract: docs/hook-protocol.md "Native fronts".

/// A file below `hooks/`, then its FNV-1a hash (`native::fnv1a`).
pub const REVIEWED: &[(&str, u64)] = &[
    ("checks/a-pr-is-not-ready.sh", 0x20a4716b7f929007),
    ("checks/always-on-watch-stop.sh", 0x1b40a0f51ea1c338),
    ("checks/async-human-comms-blocks.sh", 0x6d63350bfa8d07e5),
    ("checks/background-suite-fail-fast.sh", 0x0a4b57ff602cf8c7),
    ("checks/block-local-tests.sh", 0x4dfd5b1cd57134b6),
    ("checks/code-no-timestamps.sh", 0x641aca7abe28937a),
    ("checks/comment-adjacency.sh", 0x1cef37ad4d074ac8),
    ("checks/comment-brevity-in-tests.sh", 0x7b50a624199ec202),
    ("checks/comment-proportionality.sh", 0xc584c856ce30307f),
    ("checks/cross-team-code-batch.sh", 0x7e14b2f6be2250d3),
    ("checks/detached-start-needs-watch.sh", 0x951e066c4623f236),
    ("checks/env-correct-urls.sh", 0x01d76693fa0fe9c1),
    ("checks/gdoc-comment-preservation.sh", 0xef4c6c2de3e2f389),
    ("checks/gdoc-surgical-edit-only.sh", 0xd9d419460cd516f9),
    ("checks/gh-pr-agent-artifacts-require-tests.sh", 0x031161fab1fd3c9a),
    ("checks/gh-pr-body-attribution.sh", 0x3e4c4014547cb2ea),
    ("checks/gh-pr-body-no-review-response.sh", 0xc558b6bf09960979),
    ("checks/gh-pr-body-related-prs-not-first.sh", 0x48258a8555c55ae3),
    ("checks/gh-pr-body-requires-docs.sh", 0xca3ebabcf30444f8),
    ("checks/gh-pr-body-requires-rationale.sh", 0xf93f905b63e234f2),
    ("checks/gh-pr-body-requires-validation.sh", 0xc01c41132fb1e597),
    ("checks/gh-pr-skill-requires-evals.sh", 0x5c8840ad1b5a60cd),
    ("checks/git-strip-agent-attribution.sh", 0x6da1c5fc791ec92e),
    ("checks/goal-contract-before-edit.sh", 0x5bf71c9dd3ca3b78),
    ("checks/goal-judges-before-stop.sh", 0x403d872f8e415b9e),
    ("checks/goal-retro-before-stop.sh", 0xdf90859504a25ee0),
    ("checks/goal-set-loads-run-goal.sh", 0xb9567507d3cc2c3d),
    ("checks/goal-wait-needs-background.sh", 0xea66a65afc0df381),
    ("checks/jira-no-grandchildren.sh", 0xb18e089723cca350),
    ("checks/manual-test-steps-start-at-app-url.sh", 0x98b8b980b4c362d8),
    ("checks/next-task-open-work-first.sh", 0x6ae1ba971893601e),
    ("checks/no-binary-screenshots.sh", 0xb75c6f23c69baefa),
    ("checks/no-commit-no-verify.sh", 0x988370351aad215b),
    ("checks/no-cross-workspace-publish.sh", 0x0a65793d11d310a9),
    ("checks/no-destructive-commands.sh", 0x826522d1bc4cdb87),
    ("checks/no-force-push-protected.sh", 0xcd9a0e68e1b285fb),
    ("checks/no-git-add-all.sh", 0x7c19eecef6eaf98c),
    ("checks/no-home-crawl.sh", 0x601d63a895c2a4fb),
    ("checks/no-shell-xtrace.sh", 0x13e49dfe7a8bcbd2),
    ("checks/owner-review-pr-needs-ask.sh", 0x5ee4458850a2b414),
    ("checks/pending-internal-work-needs-ticket.sh", 0x89fc2aeeccacb619),
    ("checks/perf-task-review.sh", 0x076e0c5e01b87281),
    ("checks/poll-loop-hint.sh", 0x092df7ff1900f93a),
    ("checks/pr-merge-preflight.sh", 0x0230aff5a0bee0f1),
    ("checks/retry-failed-before-stop.sh", 0x4bcb7c6116641aad),
    ("checks/selectors-pure.sh", 0x4baae8a5f31d8f94),
    ("checks/skill-names-user-facing-verbs.sh", 0x6e3c1a629637da68),
    ("checks/start-refused-caught.sh", 0xaf5c9c846b958530),
    ("checks/tasks-md-backend-guard.sh", 0xa2c6343f4e01c667),
    ("checks/tasks-md-lint-on-edit.sh", 0xa4a6885862181f90),
    ("checks/tests-adapt-to-production.sh", 0x8f960948b9e82f46),
    ("checks/verify-before-completion.sh", 0xb0516e99ca7533e7),
    ("lib/always-on-watch-stop.py", 0x9f77d44c2bb91425),
    ("lib/background-launches.jq", 0xc8744ac9f2d5b0bd),
    ("lib/banned-items.py", 0x94b71c579ebe6d5e),
    ("lib/banned-items.tsv", 0x5c68ccce9e05e6d8),
    ("lib/bootstrap-endpoint-path.sh", 0xbaafc89447194314),
    ("lib/ci-watch-fail-fast.sh", 0xc89e87d4d0831557),
    ("lib/destructive-command.py", 0xf874d7b97aecbca5),
    ("lib/gh-pr-body-from-command.sh", 0x37c4e2c134e3cfb2),
    ("lib/git", 0x23541069ece47320),
    ("lib/git-staging.py", 0xd87b1938c752f01f),
    ("lib/goal-bash-scope.pl", 0x8ab88895798174ea),
    ("lib/goal-judge-hosted.py", 0xd18eebcb3ecab47b),
    ("lib/goal-judge-hosted.sh", 0x5e8593740fdce117),
    ("lib/goal-judge-path.awk", 0x902e6514f2aa4e2e),
    ("lib/goal-judge-prompt.sh", 0xafc7ea328b33cbfb),
    ("lib/goal-judge-verdicts.jq", 0xd7d511ec6053843a),
    ("lib/goal-overseer-prompt.sh", 0x321d08569556c7c4),
    ("lib/goal-state.sh", 0xbb5130b710622759),
    ("lib/log-decision.sh", 0xbec84118653508f3),
    ("lib/no-home-crawl.py", 0x70a7bb7d8840eab6),
    ("lib/pr-command-target.py", 0x51c78128c79ce8f4),
    ("lib/retry-failed-before-stop.jq", 0x26ae2496e7442d8d),
    ("lib/shell-code-only.pl", 0x3f6f6fbfad608dfb),
    ("lib/stdin-json.sh", 0x0c3a3a2aae2742a7),
    ("lib/strip-agent-attribution.sh", 0xf3216d1e75a769e1),
    ("lib/test-suite.sh", 0x0c360f17cd0b31c8),
    ("lib/transcript-rows.jq", 0xa7c096bcfc51b003),
    ("lib/verdict.sh", 0xaa3b12be131155f1),
    ("lib/verification-results.jq", 0x3c2c058bd135b651),
];

const fn same(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut i = 0;
    while i < a.len() {
        if a[i] != b[i] {
            return false;
        }
        i += 1;
    }
    true
}

/// The reviewed hash of one file. A name that is not in the table stops the build.
pub const fn reviewed(name: &str) -> u64 {
    let mut i = 0;
    while i < REVIEWED.len() {
        if same(REVIEWED[i].0.as_bytes(), name.as_bytes()) {
            return REVIEWED[i].1;
        }
        i += 1;
    }
    panic!("a front names a hook file that has no reviewed hash in pins.rs")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fronts::FRONTS;
    use crate::native::{fnv1a, LOG_LIBS};
    use std::collections::BTreeSet;
    use std::path::Path;

    #[test]
    fn each_reviewed_hash_is_the_hash_of_the_file_in_this_tree() {
        let hooks = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../hooks");
        let mut changed = Vec::new();
        for (name, hash) in REVIEWED {
            let now = fnv1a(&std::fs::read(hooks.join(name)).unwrap_or_else(|error| panic!("{name}: {error}")));
            if now != *hash {
                changed.push(format!("    (\"{name}\", 0x{now:016x}),"));
            }
        }
        assert!(
            changed.is_empty(),
            "These hook files changed. For each one, check that the native fronts that load it \
             (rust/agentbrew-hook/src/fronts.rs) still give the verdicts of the script, \
             then put its new line into rust/agentbrew-hook/src/pins.rs:\n{}",
            changed.join("\n")
        );
    }

    #[test]
    fn the_table_holds_the_files_of_the_fronts_and_no_other_file() {
        let used: BTreeSet<&str> = FRONTS
            .iter()
            .flat_map(|front| std::iter::once(&front.script).chain(front.libs))
            .chain(LOG_LIBS.iter())
            .map(|pin| pin.name)
            .collect();
        let table: BTreeSet<&str> = REVIEWED.iter().map(|(name, _)| *name).collect();
        assert_eq!(table, used);
        assert_eq!(table.len(), REVIEWED.len(), "a file is in the table twice");
    }

    /// The library files (`name.ext`) whose names are in `text`.
    fn named_in(text: &str, libs: &[(String, String)]) -> Vec<usize> {
        (0..libs.len()).filter(|&i| text.contains(libs[i].0.as_str())).collect()
    }

    #[test]
    fn each_front_lists_every_library_file_its_script_names() {
        let hooks = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../hooks");
        let mut libs: Vec<(String, String)> = Vec::new();
        for entry in std::fs::read_dir(hooks.join("lib")).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if path.is_file() && name.contains('.') && !name.contains(".test.") {
                libs.push((name, String::from_utf8_lossy(&std::fs::read(&path).unwrap()).into_owned()));
            }
        }
        for front in FRONTS {
            let script = std::fs::read_to_string(hooks.join(front.script.name)).unwrap();
            // A library can load another library.
            let mut needed = BTreeSet::new();
            let mut todo = named_in(&script, &libs);
            while let Some(i) = todo.pop() {
                if needed.insert(i) {
                    todo.extend(named_in(&libs[i].1, &libs));
                }
            }
            let listed: BTreeSet<&str> = LOG_LIBS.iter().chain(front.libs).map(|pin| pin.name).collect();
            for i in needed {
                let name = format!("lib/{}", libs[i].0);
                assert!(
                    listed.contains(name.as_str()),
                    "hooks/checks/{}.sh names {name}: add it to this front's list in fronts.rs and to pins.rs",
                    front.id
                );
            }
        }
    }
}
