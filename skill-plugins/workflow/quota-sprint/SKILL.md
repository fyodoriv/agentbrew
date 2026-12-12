---
name: quota-sprint
description: Coordinate a bounded backlog sprint when unused weekly Codex quota is about to reset. Use /quota-sprint with GitHub repositories and an issue query to plan, launch Orca chats, checkpoint and continue at lower effort.
argument-hint: "[owner/repo ...] [issue query] [model, effort, cap or reset override]"
---

# Weekly quota sprint

Run these steps as the coordinator. Use the scripts relative to this skill. Start about 90 minutes before the weekly reset. Keep a single coordinator for the run.

## Plan

1. Require an authorized repository and a backlog of independent, unclaimed issues. Exclude issues with open implementation PRs, dependencies, live data or secrets. Inspect each repo's draft PR workflow before fan-out. Require Linux-only draft jobs or narrow the batch to what the available CI budget can run. Never bypass required checks.
2. Check the worker profile before launching. Keep global instructions small (target 8 KiB), retain repo rules, load task-specific skills and omit browser tools for terminal-only work. Use an existing slim profile. Avoid changing shared configuration during a sprint. See [startup measurements](https://github.com/fyodoriv/agentbrew/issues/1745).
3. Use Bash, jq, Python 3, shasum, GNU timeout, authenticated gh, and a local Orca installation with each repo registered. Choose a model from `orca agent models --agent codex`. Export the settings in the coordinator shell. Use a fresh absolute directory on private local storage for each sprint. Reuse it across ticks and after reset.

```bash
export SPRINT_DIR="$(mktemp -d)" MODEL="<available-model-id>"
export ISSUE_QUERY='label:backlog no:assignee' MAX_WORKERS=35 EFFORT=high
bash scripts/sprint.sh plan owner/repo
```

Plan reads bounded tails of recent Codex session logs, selects the weekly window by duration, and prints start, checkpoint and reset epochs. Set CODEX_SESSIONS to a custom session directory or RESET_EPOCH to a verified Unix reset time if the weekly record is missing. Inspect the private queue before launch. Remove ineligible rows. Preserve its tab-separated repo, Orca repo ID and issue number.

## Run and measure

Run `bash scripts/sprint.sh launch` in the window. Each issue gets a worktree and Codex chat. Start a small batch with a lower MAX_WORKERS for launch. Run launch again to fill remaining slots after a measured improvement. The default ceiling is 35. The field sprint spent about 0.6 weekly percentage points/minute at both 30 and 100 workers. Watch host load, CI queue age and API headroom before raising the cap.

Schedule `bash scripts/sprint.sh tick` every five minutes and a separate wake for `bash scripts/sprint.sh pause` exactly at reset minus five minutes. Register both wakes before launching. If another command holds the sprint lock at checkpoint time, retry pause as soon as it exits. Keep working until the checkpoint. Each tick reports weekly usage and average points/minute for the same reset plus the shared GitHub API budget (often 5,000/hour). Stop admitting work if CI stalls or API headroom falls. Allow one manual reproduction run per branch.

Tick answers waiting chats once per full question hash with a fixed scope policy. For urgent changes use `bash scripts/sprint.sh broadcast 'message'`. It sends to this run's workers concurrently with `--now`. A regular send can queue behind a long turn.

## Checkpoint and hand off

At the checkpoint, pause requests a draft PR with exact remaining steps under `## Pending`. Workers end with STOPPED for unfinished work or WRAPPED for completed work. Inspect acknowledgments and run `bash scripts/sprint.sh collect` for branch, dirty files and PR state. Report missing worktrees, local changes and blocked gates to the coordinator.

Effort is fixed at launch. After reset, leave workers paused or run `RESUME_EFFORT=low bash scripts/sprint.sh resume`. It sends a CONTINUATION brief in a fresh chat in each confirmed unfinished worktree. The brief points to git status, git log and the PR's pending steps. If Orca still shows working after STOPPED, wait briefly for the checkpoint turn receipt. Leave an unconfirmed worker paused. Closing a terminal cannot stop a chat.

An uncertain answer in answers/ needs manual reconciliation before retry. A lost create or resume receipt leaves a reservation under workers/. Inspect the worktree and chat in Orca before repairing it. If a coordinator dies holding lock/, verify its command and child sends have ended before removing that empty directory. Keep the sprint directory until every PR and local change has a recorded disposition. Report results with the quota samples, PR links, CI state and first remaining step.

## Reap finished workers

Register a five-minute cleanup timer before launch. Its command is `bash scripts/sprint.sh reap` with the same SPRINT_DIR. The coordinator also runs it immediately after each merge. The worker ends its turn first so Orca can stop its sessions during removal. Retry a busy sprint lock on the next wake. Keep the timer until each worker is reaped or handed off.

Reap checks the recorded worktree, current branch, GitHub PR and all Orca agents there. It keeps open PRs, busy workers and dirty trees. A kept worker whose agents have all ended loses its ignored `node_modules`, `target` and `.venv` through the wrap-up skill's `trim-build-output.sh`, unless a heavy-run check still runs there. A clean branch with no PR qualifies if HEAD is already in main. A closed or merged PR qualifies at its exact head. Only then may the script restore tracked changes confined to package-lock.json. The removal requests safe local branch deletion. Orca can preserve the branch and reports that outcome in the worker record.
