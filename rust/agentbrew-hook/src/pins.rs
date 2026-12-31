//! The hook files that the native fronts were checked against.
//!
//! A front answers only when the deployed script and its libraries have these
//! hashes. So when a hook script changes, its front stops and the script runs
//! again, until someone checks the front against the new script and puts the
//! new hash here. The first test below fails with the new hash when a file in
//! this tree differs. Contract: docs/hook-protocol.md "Native fronts".

/// A file below `hooks/`, then its FNV-1a hash (`native::fnv1a`).
pub const REVIEWED: &[(&str, u64)] = &[
    ("checks/a-pr-is-not-ready.sh", 0x89fa849ad00da473),
    ("checks/always-on-watch-stop.sh", 0xb6da84737ba23d59),
    ("checks/async-human-comms-blocks.sh", 0x97d617c8bd4b0191),
    ("checks/background-suite-fail-fast.sh", 0x32a57a98b763af72),
    ("checks/banned-items.sh", 0x4f230f64081d55cf),
    ("checks/block-local-tests.sh", 0x0f0a17117b1f0346),
    ("checks/closeout-before-stop.sh", 0xe7682fa6e5be9bdf),
    ("checks/code-no-timestamps.sh", 0x6582ff6d550cadfb),
    ("checks/comment-adjacency.sh", 0xc5d1835e0ef72038),
    ("checks/comment-brevity-in-tests.sh", 0xf0fe15fad4b9c7ab),
    ("checks/comment-proportionality.sh", 0x1cdb181d809ad1a2),
    ("checks/cross-team-code-batch.sh", 0x770530c6838e504d),
    ("checks/detached-start-needs-watch.sh", 0x5c7a7b2a49389faf),
    ("checks/doc-hygiene.sh", 0x39b9b8321ac14f32),
    ("checks/env-correct-urls.sh", 0xc5b5bd0ff62a7bb8),
    ("checks/gdoc-comment-preservation.sh", 0x439f1eae1e385634),
    ("checks/gdoc-surgical-edit-only.sh", 0x289e0d92b12f1797),
    ("checks/generated-targets.sh", 0x040a700e8c4dfa3f),
    ("checks/gh-pr-agent-artifacts-require-tests.sh", 0x031161fab1fd3c9a),
    ("checks/gh-pr-body-attribution.sh", 0x58a5c6701a7c6ef2),
    ("checks/gh-pr-body-file-shared-tmp.sh", 0xed5162aeaf062a13),
    ("checks/gh-pr-body-no-review-response.sh", 0x7d6ab3b302aced15),
    ("checks/gh-pr-body-related-prs-not-first.sh", 0x01dc131fdef35343),
    ("checks/gh-pr-body-requires-docs.sh", 0x4dd346804df26a91),
    ("checks/gh-pr-body-requires-rationale.sh", 0x0a590ebd0b968f0a),
    ("checks/gh-pr-body-requires-validation.sh", 0xaf3d7e61f89cae63),
    ("checks/gh-pr-skill-requires-evals.sh", 0x31698dcd1e83e28c),
    ("checks/git-strip-agent-attribution.sh", 0x6da1c5fc791ec92e),
    ("checks/goal-contract-before-edit.sh", 0xae59e146d29f3697),
    ("checks/goal-judges-before-stop.sh", 0xcb674806d147a6c2),
    ("checks/goal-retro-before-stop.sh", 0x58e4bf9e7f52f0c6),
    ("checks/goal-set-loads-run-goal.sh", 0x4244cafd2636dc4b),
    ("checks/goal-wait-needs-background.sh", 0x803adb4989bcce93),
    ("checks/issue-assignee-claim.sh", 0x15e59a9c3fb5d62a),
    ("checks/issue-work-machine-label.sh", 0xd4d47a48b94d2014),
    ("checks/jira-no-grandchildren.sh", 0x61dbd9a2259a2ab8),
    ("checks/judge-ask-full-context.sh", 0xafa76665709994b9),
    ("checks/judge-draft-as-user.sh", 0xf9cd581e9afc498c),
    ("checks/judge-plain-language-stop.sh", 0x84160af222b5dcb1),
    ("checks/manual-test-steps-start-at-app-url.sh", 0xcaae5de87fc9f5dc),
    ("checks/next-task-open-work-first.sh", 0x765686e83af20e7b),
    ("checks/no-binary-screenshots.sh", 0xde720b50061bbadd),
    ("checks/no-commit-no-verify.sh", 0xa4ecdca48f398fc9),
    ("checks/no-cross-workspace-publish.sh", 0x725b5ec345aaf818),
    ("checks/no-destructive-commands.sh", 0x48fcb1e0257e6d07),
    ("checks/no-force-push-protected.sh", 0x41265897dc075721),
    ("checks/no-git-add-all.sh", 0xc69a44876c32a302),
    ("checks/no-home-crawl.sh", 0x8fd69e0b7791ebdc),
    ("checks/no-shell-xtrace.sh", 0x438baef4d764ca92),
    ("checks/owner-review-pr-needs-ask.sh", 0x5c724266a3d3e628),
    ("checks/owner-text-warnings.sh", 0x26df9b87679aed7e),
    ("checks/pending-internal-work-needs-ticket.sh", 0xf83ff80d975ee130),
    ("checks/perf-task-review.sh", 0xb8e84d8d1aec558a),
    ("checks/poll-loop-hint.sh", 0x187355d529019813),
    ("checks/pr-merge-guard.sh", 0xbc75a8726d4671d1),
    ("checks/pr-merge-preflight.sh", 0x1a25d5e81262c871),
    ("checks/pr-merge-review-record.sh", 0xa1ad05951f36034a),
    ("checks/retry-failed-before-stop.sh", 0xe9518d85ddcbb657),
    ("checks/review-ask-reminder.sh", 0x29fc5d9e4b84286b),
    ("checks/selectors-pure.sh", 0xbae9a0994cd8d1c4),
    ("checks/skill-names-user-facing-verbs.sh", 0x42944e62e477cb9e),
    ("checks/skill-scoped-limits.sh", 0x8cc1db00387b3a24),
    ("checks/start-refused-caught.sh", 0xca3750a4b5aad998),
    ("checks/tasks-md-backend-guard.sh", 0x92c5be026ca5ae0d),
    ("checks/tasks-md-lint-on-edit.sh", 0x8758b3373c76f5e9),
    ("checks/tests-adapt-to-production.sh", 0x8f6ca567dc5fa302),
    ("checks/verify-before-completion.sh", 0x937ae43423c01a1e),
    ("lib/always-on-watch-stop.py", 0xa015cdd662d2213a),
    ("lib/background-launches.jq", 0xc8744ac9f2d5b0bd),
    ("lib/banned-items.py", 0x8625c46079c7b92e),
    ("lib/banned-items.tsv", 0x5c68ccce9e05e6d8),
    ("lib/bootstrap-endpoint-path.sh", 0x70faf171a192b47e),
    ("lib/ci-watch-fail-fast.sh", 0xea35936452a3cc76),
    ("lib/ci-watch-pr-rows.jq", 0xd6e83393aea3ce41),
    ("lib/ci-watch-targets.py", 0xf5082a60d4493401),
    ("lib/closeout-before-stop.py", 0xa1a29e4f612f573e),
    ("lib/destructive-command.py", 0xf874d7b97aecbca5),
    ("lib/detached-start.py", 0xbac2fab8f33d8049),
    ("lib/draft-glossary.json", 0xcd7bc138a54028bd),
    ("lib/draft-post-command.py", 0x9849cb49781823f0),
    ("lib/generated-targets.jq", 0x1298f7338f0c12b1),
    ("lib/gh-pr-body-from-command.sh", 0xa41ca8dabbc9506d),
    ("lib/git", 0x23541069ece47320),
    ("lib/git-staging.py", 0xd1a794362cef3d6d),
    ("lib/goal-bash-scope.pl", 0xed9425b0917e315b),
    ("lib/goal-command.jq", 0xee94e42d93b6bc16),
    ("lib/goal-judge-hosted.py", 0xd18eebcb3ecab47b),
    ("lib/goal-judge-hosted.sh", 0x5e8593740fdce117),
    ("lib/goal-judge-path.awk", 0x902e6514f2aa4e2e),
    ("lib/goal-judge-prompt.sh", 0xa40b7d35dfcb5cc4),
    ("lib/goal-judge-verdicts.jq", 0x4831400751365335),
    ("lib/goal-overseer-prompt.sh", 0x7f73fa36b8978489),
    ("lib/goal-state.sh", 0xe967c8b32d7cbd15),
    ("lib/goal-transcript-state.pl", 0x406e9f06b3022cf2),
    ("lib/issue-assignee-claim.py", 0x642bbc16e5c4518f),
    ("lib/local-judge.pl", 0xf87891b1713e6890),
    ("lib/local-judge.sh", 0xba87459483023e1c),
    ("lib/log-decision.jq", 0xbf2a699a33e2bd5d),
    ("lib/log-decision.sh", 0xf2e1a59fa5cc1d47),
    ("lib/merge-guard.py", 0xfff97dd821242800),
    ("lib/no-home-crawl.py", 0x70a7bb7d8840eab6),
    ("lib/owner-text-warnings.py", 0xf6bd06a825b971cf),
    ("lib/plain-language-prefilter.pl", 0xa014f8d84ab8fef3),
    ("lib/pr-command-target.py", 0x3bc3e50dcf980225),
    ("lib/pr-merge-guard.py", 0x0bd0b97475d6d4e2),
    ("lib/pr-review.mjs", 0x47df0079cf63a8db),
    ("lib/publish-policy.py", 0xfab366f4ce95b59a),
    ("lib/retry-failed-before-stop.jq", 0x01d38dbba6b7e646),
    ("lib/risky-paths.tsv", 0x0ab605607bd058ca),
    ("lib/review_ask_event.py", 0xf69daebbffe1b4ed),
    ("lib/shell-code-only.pl", 0xb9f7888cfca854e1),
    ("lib/skill-scoped-limits.py", 0xe0a91a672cb77693),
    ("lib/stdin-json.sh", 0x50ae7772522c25df),
    ("lib/strip-agent-attribution.sh", 0xf3216d1e75a769e1),
    ("lib/test-suite.sh", 0x3e8669d415803f00),
    ("lib/transcript-rows.jq", 0xa7c096bcfc51b003),
    ("lib/verdict.sh", 0x97c3fbf677b5121a),
    ("lib/verification-results.jq", 0x866ba8a6d8e323d9),
    ("lib/work-machine-label.sh", 0x9fd916b56ab5057d),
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
