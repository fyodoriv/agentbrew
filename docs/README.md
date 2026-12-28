# Documentation map

Find the doc that answers your question. Rows are grouped by type
([Diátaxis](https://diataxis.fr/)): tutorials teach, how-to guides solve one
task, reference states facts, and explanation gives the why.

Audience: **human** = people who use or review agentbrew; **agent** = coding
agents that change this repo; **both** = either.

New top-level `docs/*.md` file? Add a row here in the same PR.
`src/docs/agent-guide-contract.test.ts` fails when a doc is missing from this map.

## Start

| Doc | Answers | Audience |
|---|---|---|
| [`../README.md`](../README.md) | What is agentbrew, how do I install it, which commands exist? | human |
| [`feature-guide.md`](feature-guide.md) | Which features save the most work for the attention they need? | human |
| [`worker-models.md`](worker-models.md) | Which model plans, which one writes code, and how do I change it? | human, agent |
| [macOS background jobs](macos-background-jobs.md) | Which jobs can Agentbrew install, when should they run, and why does macOS show a different name? | human |
| [`../AGENTS.md`](../AGENTS.md) | How do I change this repo fast and safely? Commands, routing table, gotchas. | agent |
| [`user-stories/`](user-stories/) | What should a user be able to do, step by step? | both |

## How-to guides

| Doc | Answers | Audience |
|---|---|---|
| [`stuck-watch-precheck.md`](stuck-watch-precheck.md) | Which agents are stuck, when does the watch start a model, and how can it reuse a bot chat? | human, agent |
| [`agent-board.md`](agent-board.md) | How does the local agent message board work, how do I turn it off, and what does its report count? | human, agent |
| [`company-plugins.md`](company-plugins.md) | How do I install, trust, update and author a company plugin? | both |
| [`install-details.md`](install-details.md) | How do git installs, install env vars, and the skills CLI fallback work? | both |
| [`drift-detection.md`](drift-detection.md) | How does scheduled repair work, and what does each drift line mean? | both |
| [`skill-directories.md`](skill-directories.md) | How do I deploy every current and future local skill while preserving other owners? | both |
| [`source-lease-recovery.md`](source-lease-recovery.md) | How do I recover a stale source checkout lease? | both |
| [`shared-memory-research.md`](shared-memory-research.md) | How do I enable recall and dated updates for research? | both |
| [`claude-project-memory.md`](claude-project-memory.md) | How do Claude project notes reach shared memory, and what does cleanup keep? | both |
| [`measure-context-budget.md`](measure-context-budget.md) | How do I measure how much context agentbrew adds to each session? | both |
| [`observability.md`](observability.md) | Where are the logs, which events and errors are recorded, and how does the health check show each fix? | both |
| [`metrics.md`](metrics.md) | How do we know agentbrew works? Each metric with its goal, pivot, and command. | both |
| [`usage-tips.md`](usage-tips.md) | Why were usage tips retired, and what happens to old tip history? | human |
| [`ci.md`](ci.md) | What does hosted CI run, what does it cost, and what still runs only on my machine? | both |
| [`agent-perf.md`](agent-perf.md) | Which agent steps take the longest? The perf log, its privacy rules, and `agent-perf.mjs`. | both |
| [`testing-agent-artifacts.md`](testing-agent-artifacts.md) | How do I test skills, commands, hooks, and rules? | agent |
| [`agent-guide-baseline.md`](agent-guide-baseline.md) | How do I write an `AGENTS.md` for any repo? The cross-repo contract. | both |

## Reference

| Doc | Answers | Audience |
|---|---|---|
| [`editing-rules.md`](editing-rules.md) | What is the full text of each numbered editing rule? | agent |
| [`repo-map.md`](repo-map.md) | Where does each file live, and which sync engine writes which target? | agent |
| [`command-readiness.md`](command-readiness.md) | How does an integration verify its exact command deployments on each host? | both |
| [`support-matrix.md`](support-matrix.md) | What does Codex receive, and how do runtime and unmanaged-skill checks work? | both |
| [`hook-protocol.md`](hook-protocol.md) | How do deterministic hooks receive input and return a verdict? | agent |
| [`task-backend-contract.md`](task-backend-contract.md) | Where does a repo keep its tasks (TASKS.md or GitHub Issues)? | both |
| [`agent-bloat-lint.md`](agent-bloat-lint.md) | Which size and bloat checks does `agentbrew lint` run? | agent |
| [`rule-ownership.md`](rule-ownership.md) | Where does each kind of rule live, and how does `agentbrew lint` keep one owner per rule? | agent |
| [`cli-flags-audit.md`](cli-flags-audit.md) | Why is each CLI flag opt-in instead of the default (rule 16)? | agent |
| [`shared-rules.md`](shared-rules.md) | What is the baseline shared rules file that sync deploys? | agent |
| [`code-style-comment-examples.md`](code-style-comment-examples.md) | What do good and bad code comments look like? | agent |
| [`skill-routing-policy.md`](skill-routing-policy.md) | Where does a new rule belong: shared rules, a skill, or a repo guide? | agent |

## Explanation

| Doc | Answers | Audience |
|---|---|---|
| [`VISION.md`](VISION.md) | Why does agentbrew exist, and what will it never do? (Symlink to `../VISION.md`.) | both |
| [`COMPETITION.md`](COMPETITION.md) | How does agentbrew compare with other tools, and what do we delegate? | both |
| [`competition/`](competition/) | Detailed comparisons with single tools (mcpm, ai-rules, skills CLI). | both |
| [`instructions-analysis.md`](instructions-analysis.md) | What do the deployed instruction files cost and buy? | both |
| [`learnings.md`](learnings.md) | What did we predict for each change, and what did we observe? | agent |
| [`research/`](research/) | Spikes and research notes behind past decisions. | agent |
| [`decisions/`](decisions/) | Which design choices were made, why, and when do we review them? | agent |

## Work in progress and records

| Doc | Answers | Audience |
|---|---|---|
| [`audits/`](audits/) | Drafts and audits for upstream contributions. | agent |
| [`specs/`](specs/) | Proposed cross-tool conventions, such as managed-section markers. | both |
| [`human-blocked-actions/`](human-blocked-actions/) | Steps that need a human (logins, approvals). | human |
