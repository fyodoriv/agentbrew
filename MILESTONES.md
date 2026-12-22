# Milestones

> Roadmap-shaped view of where agentbrew is and what comes next. See [`VISION.md`](VISION.md) for the strategic frame and [`docs/user-stories/`](docs/user-stories/) for per-feature acceptance criteria.

This file is the root-level milestone summary that the `load-project-context` rule expects. The detailed state is tracked in [GitHub issues](https://github.com/fyodoriv/agentbrew/issues?q=is%3Aissue+is%3Aopen+label%3Atasks.md) (work queue) and [`RECURRING.md`](RECURRING.md) (calendar-driven sweeps).

## Strategic milestone tracker

Following VISION.md's "delegate, contribute, absorb" framework, agentbrew's roadmap is structured around shrinking surface area, not growing it.

| Milestone | Status | Captured by |
|---|---|---|
| **M0 — Single-user dogfood** | ✅ Done (2026-Q1) | The author's machine runs agentbrew daily across every supported agent. Pre-v1, no internal distribution. |
| **M1 — Delegate to skills CLI** | ✅ Done (2026-04-28) | Parent task closed; residual sandbox/proxy/offline gate closed 2026-05-02. `npx skills add` is the primary path for delegated targets. |
| **M2 — Delegate to mcpm.sh** | ✅ Done (2026-04-27) | The client intersection delegates to `mcpm install` + `mcpm client edit`; compatibility exceptions stay native. Upstream adapter PRs are filed. |
| **M3 — Delegate to block/ai-rules** | ✅ Done (2026-04-28) | Supported intersections delegate to `ai-rules generate`; native exceptions stay documented by the routing matrices. |
| **M4 — team overlay extraction** | ✅ Done (1.0) | Team overlays replaced by signed company plugins (#208); `agentbrew team` and the overlay catalog merge removed in 1.0. |
| **M5 — Auto-load project context** | 🟢 Active | Catalog rule `load-project-context` + Claude Code SessionStart hook + `project-context-loader` skill ship together. Every agent session, every repo: VISION/ARCHITECTURE/MILESTONES/user-stories/competitors load into context. |
| **M6 — Public OSS release** | ⏸️ Deferred | Triggers when delete-rate stays flat for 3 months (codebase has stopped shrinking). Until then, single-user discipline applies: breaking changes ship in one commit, no migration paths. |

## Active focus

The current operating mode is **"delete before add"**. Non-test source line target is **<20K lines**. Shrinking the codebase is always a valid PR. Every new-feature PR must answer: *"Why is this in agentbrew instead of skills CLI / mcpm.sh / block-ai-rules?"*

Valid answers (from VISION.md § "Strategy: delegate, contribute, absorb"):
- (a) Delegation blocked by a named constraint
- (b) We contributed and upstream rejected or ignored for 90+ days
- (c) company plugin content
- (d) Multi-surface glue no upstream tool has

## Road to June 2027

The floor rows that block, in [`VISION.md`](VISION.md#what-comes-next), come first. These milestones
follow the AI quality track.

| Date | Milestone | Number | What a visitor can see or run |
|---|---|---|---|
| 2027-02-28 | First scores, checked by a person | Three built-in skills scored with and without; 30 answers labelled by a person; agreement 85% or more | A results file, a short method page, one command |
| 2027-04-30 | A skill change shows its effect | Every change to a scored skill carries a before and after score | The score in the pull request; a check that fails on a stale score |
| 2027-06-30 | The score improves a skill | 60 cases; one weak skill raised by 5 points or more, or removed | The before and after entry, with its limits |

## Where work happens

| Surface | Authoritative file | Cadence |
|---|---|---|
| Open tasks | [GitHub issues](https://github.com/fyodoriv/agentbrew/issues?q=is%3Aissue+is%3Aopen+label%3Atasks.md) (`priority/P0`–`priority/P3`) | Continuous; agents claim with `gh issue edit N --add-assignee @me` |
| Recurring sweeps | [`RECURRING.md`](RECURRING.md) | Quarterly competitor review, weekly health audits |
| User stories (acceptance criteria) | [`docs/user-stories/`](docs/user-stories/) | New US per feature; numbered |
| Competitive landscape | [`docs/COMPETITION.md`](docs/COMPETITION.md) + [`docs/competition/`](docs/competition/) | Refreshed when a competitor ships a relevant change |
| Architecture | [`ARCHITECTURE.md`](ARCHITECTURE.md) + [`AGENTS.md`](AGENTS.md) | Updated in same commit as behavior changes |

## Decision log

Cross-cutting strategic decisions that affect more than one milestone:

- **2026-04-26 — Delegate-first for skills CLI**: shrink rather than reimplement. Triggered by skills CLI ergonomics matching agentbrew's UX target.
- **2026-04-27 — Selective delegation for mcpm + ai-rules**: split-intersection model preserves 2–3 carve-outs that upstream tools don't cover.
- **2026-05 — team overlay extraction**: moved org-specific content into separate overlay repos to make agentbrew org-neutral.
- **2026-05-23 — Auto-load project context**: codified "agent must load canonical project docs on session entry" as catalog rule + Claude Code hook (this milestone).
