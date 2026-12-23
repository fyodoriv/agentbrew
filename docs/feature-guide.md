# Agentbrew features ranked by usefulness and attention

Start with **the start screen, one shared configuration, and status**. They let you see what each agent has and fix drift from one place. Add shared memory when you keep repeating context across sessions. Add signed plugins when a team needs to distribute private tools or policy.

## Read the ranking

The baseline is a developer who uses Claude Code and Codex on one machine, works in several repos, and sometimes adds skills or MCP servers. Claude Code and Codex are first-class targets. Other targets receive the surfaces they support. Check the [agent matrix](../README.md#supported-agents) and [runtime readiness guide](support-matrix.md) before relying on a specific feature.

| Score | Usefulness (U) | Attention (A) |
|---|---|---|
| 1 | Narrow convenience or rare diagnostic | Automatic after setup or one quick read |
| 2 | Helps with an occasional task | One choice, a short command, or occasional review |
| 3 | Helps a recurring workflow or a specific audience | Setup, review of changes, or periodic follow-up |
| 4 | Saves substantial repeat work or reduces costly errors | Credentials, service setup, or repeated decisions |
| 5 | Core to a repeatable agent setup | Sustained administration or coordination across people and systems |

The scores use the structure of the [dotfiles feature guide](https://github.com/fyodoriv/dotfiles/blob/ce50f67b1d1d8fb70edbf2696e1986cb6b2ef288/docs/feature-guide.md).

**Priority = U − A.** Rows with the same difference share a rank. Higher usefulness comes first within a rank. Attention includes initial choices, review, credentials, upkeep, and recovery. The broad install cost appears in the installer row. Raise a feature's usefulness score when it solves a frequent problem for you.

This is a source review of [`baa2aea2`](https://github.com/fyodoriv/agentbrew/tree/baa2aea2), reviewed on 2026-12-03. The scores are editorial judgments. The [proof](#what-the-measurements-show) gives measured outcomes. The [coverage index](#coverage-index) connects the rankings to the CLI, built-in assets, and support docs.

## Rank 1 · +4

| Feature | U/A | Benefit | Activation and attention | Source |
|---|---|---|---|---|
| Start screen and status | 5/1 | See your setup, drift, and the next fix in one place. Use exit status in CI and structured output in scripts. | After initialization, run `agentbrew` in the terminal, `/agentbrew` in Claude Code, or `$agentbrew-command-agentbrew` in Codex. Use `status --ci` or `status --json` for checks, and `status --fix` to apply repair. First interactive launch can initialize. | [Start workflow](../commands/agentbrew.md), [status story](user-stories/25-status-and-health.md) |

## Rank 2 · +3

| Feature | U/A | Benefit | Activation and attention | Source |
|---|---|---|---|---|
| Cross-agent sync | 5/2 | Maintain skills, MCP servers, rules, commands, agent definitions, hooks, and supported settings once. Translate to each agent's format. | Run `sync --dry-run` to review, then `sync`. Use `--only` for a narrower run. Sync manages its own output and can prune stale entries. | [Sync](../README.md#sync), [runner](../src/sync-runner.ts) |
| Managed drift repair | 5/2 | Find and repair eligible changes to generated config without checking each agent. | Setup can register a 30-minute job. Check `auto-sync status` when it stops or drift persists. A deliberate disable is respected. | [Drift detection](../README.md#drift-detection), [scheduler](../src/core/user-scheduler.ts) |
| Config preview, ownership and rollback | 5/2 | See planned changes, protect user-owned entries, and recover the last pre-sync configuration. | Review `sync --dry-run`. Use `--no-prune` when appropriate. `sync --rollback` restores the last sync snapshot. The installer has its own backup and restore. | [Sync options](../README.md#cli-reference), [rollback](user-stories/26-rollback.md) |
| Shared rules and instructions | 4/1 | Reuse the same project conventions and plain-language rules across compatible agents. | Sync reads shared rules and supported per-file rules. Edit the source once. Use `rules show` to inspect it. | [Sync](../README.md#sync), [rules guide](shared-rules.md) |

## Rank 3 · +2

| Feature | U/A | Benefit | Activation and attention | Source |
|---|---|---|---|---|
| Guided install, update and restore | 5/3 | Turn a new or existing machine into a working setup with a plan, backup, health check, and automatic restore on critical failure. | Review the install plan and choose recommendations, background repair, shell integration, Claude permissions, and telemetry. Requires Node.js and Git. Source installs can have more prerequisites. | [Installer playbook](../INSTALL.md), [installer](../scripts/install.sh) |
| Agentfile and project configuration | 5/3 | Recreate a setup from versioned YAML. Share repo-specific context and assets with teammates. | Keep your global or repo `Agentfile.yaml` in version control where appropriate. Review local sources, project discovery, workspace scanning, and explicit merges. Use `init --from-state` to start from a working setup. | [Agentfile](../README.md#agentfile), [project discovery](user-stories/23-cross-repo-discovery.md), [parser](../src/agentfile.ts) |
| Catalog, recommended items and bundles | 4/2 | Find useful skills, rules, MCP servers, tools and plugins without searching providers one by one. Install a related set together. | Browse with `catalog`, inspect with `catalog show`, and choose individual items, a bundle, or the recommended set. Some entries require external setup. The official MCP Registry lookup is opt-in and runs only after a local catalog miss. | [Install examples](../README.md#install-a-skill-or-mcp-server), [catalog](../src/catalog.yaml) |
| Local skills and source refresh | 4/2 | Keep skills in their owning repo, link them into supported agents, and update from upstream. | Add a source, select a skill, or declare `skillDirectories` for automatic inclusion. Review source trust, name clashes, and conversions to plugins. | [Skill directories](skill-directories.md), [selected pull modules](../README.md#selected-pull-modules) |
| Agent actions and settings | 3/1 | Give agents the same CLI actions as people and make confirmation and terminal requirements visible. | Run `actions --json` to discover actions and `config` to inspect the effective settings. `config set` saves a change. | [Action registry](../src/actions.ts), [settings](../src/settings.ts) |
| Repo verification and context loading | 3/1 | Load canonical project docs and run the relevant gate before reporting completion. | Use the built-in context skill or deployed session hook where supported. Run `/verify` from the repo. Large gates can take time. | [Context skill](../skill-plugins/dev/load-project-context/SKILL.md), [verify](../commands/verify.md) |
| Shell completion | 3/1 | Discover command and argument names while typing. | Install or generate Bash, Zsh, or Fish completions. Reopen the shell if needed. | [Completion commands](../src/commands/cli-completions.ts) |

## Rank 4 · +1

| Feature | U/A | Benefit | Activation and attention | Source |
|---|---|---|---|---|
| Shared semantic memory | 5/4 | Carry durable decisions and research between compatible agent sessions. Run one local memory service for multiple agents. | Opt in with `memory enable`, then sync and verify discovery and recall. Agentbrew manages service startup on macOS. Maintain backups and resolve service, host permission, or stale-session failures when they arise. | [Memory setup](../README.md#shared-semantic-memory), [research workflow](shared-memory-research.md) |
| MCP installation and discovery | 4/3 | Reuse a tool connection across agents and bring an existing server into managed config. | Install a catalog or custom stdio, npm, Git, or remote server. Review the executable or URL and set up credentials in the terminal. Preview unmanaged candidates with `sync --dry-run --discover`. Use `import` to adopt them. | [MCP install](../README.md#install-a-skill-or-mcp-server), [discovery and import](user-stories/11-discover-import.md) |
| MCP probes and targeted repair | 4/3 | Catch unavailable tools before a session depends on them. Get a login or repair hint when one is known. | Use `mcp status` and `mcp probe`, or let scheduled repair probe supported servers. Some endpoints need manual auth or have no eligible repair. | [MCP repair](../README.md#mcp-endpoint-repair), [MCP commands](../src/commands/cli-mcp.ts) |
| Shared commands and agent definitions | 4/3 | Reuse a slash workflow or specialist role in multiple compatible agents. | Add or list commands and register agent-definition sources. Check host rendering, tool permissions, and runtime readiness before use. Codex exposes the commands as explicitly invoked native skills. | [Commands story](user-stories/05-cross-agent-commands.md), [agents story](user-stories/20-agent-definitions.md), [readiness](command-readiness.md) |
| Hook guardrails | 4/3 | Catch execution, Git, PR, task, and verification mistakes at the point they happen. | Sync hooks for matching hosts. Many Bash and owner workflows require explicit opt-in. Review blocking hooks, host coverage, and local policy. | [Hook manifest](../hooks/manifest.yaml), [hook protocol](hook-protocol.md), [verification command](../src/commands/cli-hooks.ts) |
| Validate config and skills | 3/2 | Detect invalid setup, repeated rules, oversized instructions, and skill or eval gaps before rollout. | Run `lint`, `skills validate`, or `skills coverage`. Review changes before running `rules dedupe`. | [Config checks](user-stories/18-lint-validate.md), [instruction budget](agent-bloat-lint.md), [skill commands](../src/commands/cli-skills.ts) |
| Source locks and portable bundles | 3/2 | Audit source version changes and move config without rebuilding every entry by hand. | Use `lock --verify` and review differences. The source lock records SHAs for audit. Plugin locks also enforce integrity. Inspect an export before sharing or importing it. | [Source locks](user-stories/22-lock-reproducible.md), [bundles](user-stories/19-export-import.md) |
| Adoption audit | 3/2 | Identify local skills or commands that can move to a source repo and spot ownership conflicts. | Run `audit-skills`. Review each merge or adoption candidate before making changes. | [Audit entry point](../src/cli.ts), [audit implementation](../src/audit-skills.ts) |
| Project detection and checkout hooks | 3/2 | Make repo-specific setup available when changing folders or checking out Git branches. | Install the shell or Git hook when you want it. Review what it changes and remove it with `hook remove` if needed. | [Shell and Git integration](user-stories/21-completions-hooks.md), [hook commands](../src/commands/cli-infra.ts) |
| Local performance and context reports | 3/2 | See how much context each session loads and where time goes in tools, hooks, and MCP. | Run `measure context` or `metrics` when investigating a slow or expensive workflow. Relevant logs must exist. | [Context measurement](measure-context-budget.md), [performance guide](agent-perf.md), [events](observability.md) |
| Environment checks | 3/2 | Spot cross-session overrides without printing their values. | Run `env check`. Review and apply the generated unset commands from `env sanitize` when needed. | [Environment commands](../src/commands/cli-env.ts), [CLI reference](../README.md#cli-reference) |
| CLI upgrades and removal | 3/2 | Check for a new CLI version and remove managed items consistently. | Use `upgrade --check` or the update route for your source install. Preview `remove` when it will change several agents. Removing a managed MCP server can record your choice against automatic reinstall. | [Core commands](../src/commands/cli-core.ts), [MCP removal behavior](../README.md#install-a-skill-or-mcp-server) |
| Model and reasoning defaults | 3/2 | Keep a chosen model and effort consistent in compatible agents. | Declare `defaultModel`, `defaultEffort`, or a per-agent override in the Agentfile. Review provider access, cost, and the effects of scheduled repair on manual choices. | [Model settings](../README.md#agentfile), [agent matrix](../README.md#supported-agents) |
| Checkup receipts | 2/1 | Read or record the outcome of a completed checkup for later reporting. | Use `checkup-run show <checkup>` in a build with the Apple Silicon macOS helper. Checkup wrappers can record results for you. | [Checkup command](../src/checkup-run-command.ts), [script index](../scripts/README.md) |

## Rank 5 · 0

| Feature | U/A | Benefit | Activation and attention | Source |
|---|---|---|---|---|
| Signed plugins for company members | 4/4 | Distribute private skills, rules, commands, and supported hooks or MCP wiring with scoped trust. | Add a signed tag and approve its capabilities. Review updates and signer changes. Repo rules depend on a repo match and host hooks. Plugin MCP output is currently Claude Code only. | [Plugin lifecycle](../README.md#company-plugins), [plugin commands](../src/plugins/cli-plugin.ts) |
| Memory packs and Claude project-memory bridge | 4/4 | Reuse an explicit knowledge pack or bring Claude project notes into shared recall. | Install a pack explicitly and verify it. Review which stores to ingest, protect private data, and confirm recall. Keep service and backups healthy. | [Memory pack story](user-stories/29-shared-memory-packs.md), [project-memory bridge](../README.md#claude-project-memory-bridge) |
| Judged goals | 4/4 | Break long work into milestones and require independent evidence before declaring success. | Select `run-goal` and configure the judging and Stop hooks for your setup. Set acceptance criteria, run judges, and resolve findings. | [Goal skill](../skill-plugins/workflow/run-goal/SKILL.md), [judging procedure](../skill-plugins/workflow/run-goal/references/goal-judges.md), [hook manifest](../hooks/manifest.yaml) |
| Claude Code permission settings | 3/3 | Choose whether sync manages Claude Code tool permissions or keeps your settings. | The default managed mode turns prompts off and grants MCP tool allow rules. Choose `claudePermissions keep` before setup if you want to keep your prompts. | [Permission behavior](../README.md#install-a-skill-or-mcp-server), [settings](../src/settings.ts) |
| Upstream reports and contributions | 3/3 | Turn a problem into a scrubbed report or make a fix reviewable upstream. | `report --dry-run` or `contribute --dry-run` previews the action. Review the exact public text, target, and permissions before sending. | [Feedback loop](../CONTRIBUTING.md#report-problems-and-ideas), [operations commands](../src/commands/cli-ops.ts) |
| Offline handoff | 3/3 | Preserve work and stop eligible setup-owned resources before going offline. | Run `/offline --dry-run` first. Review the inventory, draft handoffs, and any unresolved shutdown blockers. | [Offline command](../commands/offline.md) |
| Optional workflow skills | 3/3 | Reuse playbooks for planning, review, implementation, and maintenance across repos. | Install selected skills and invoke them for their task. Attention ranges from a one-time style choice to a repeated review loop. See the [skill index](#shipped-skill-index). | [Workflow skill install](../skill-plugins/workflow/README.md), [provenance](../skill-plugins/workflow/SOURCES.md) |
| Anonymous performance telemetry | 2/2 | Give the maintainer aggregate data about speed and reliability. | Opt in explicitly where allowed. Use `telemetry status` or preview a send. Corporate and other configured opt-outs can disable it. | [Consent, data and opt-outs](../README.md#telemetry), [CLI registration](../src/cli.ts) |
| Repository classification | 2/2 | Give automation a consistent solo/shared signal before taking repo actions. | Run `classify <repo-path>` and review the result. Maintain overrides when the default classification is wrong. | [Classification command](../src/commands/cli-classify.ts) |
| Catalog CLI tools and commands | 2/2 | Capture a [Storybook visual](../src/cli-commands/storybook-screenshot/storybook-screenshot.md), get [Jenkins status](../src/cli-commands/jenkins-cli/jenkins-status.md), or [read its logs](../src/cli-commands/jenkins-cli/jenkins-log.md) from agent workflows. | Select a matching catalog item. Supply the tool's own dependencies, endpoint, or credentials. | [CLI command assets](../src/cli-commands), [catalog](../src/catalog.yaml) |

## Rank 6 · −1

| Feature | U/A | Benefit | Activation and attention | Source |
|---|---|---|---|---|
| Plugin authoring and policy | 4/5 (−1) | Release a reproducible team setup with manifest checks, leak audits, scoped rules and managed policy output. | Own signing and key rotation, review capabilities and versions, and maintain company releases. `plugin policy` prints an admin fragment for separate application. | [Plugin authoring](../README.md#company-plugins), [manifest schema](../src/plugins/agentbrew-plugin.schema.json) |
| Source bootstrap and multi-repo setup | 3/4 (−1) | Run declared setup steps or coordinate a repeatable setup across related repos. | Review the source script or `setup --all --dry-run`. Each repo can need credentials or its own completion check. | [Bootstrap](../src/commands/cli-bootstrap.ts), [setup reference](../README.md#cli-reference) |
| Local model warmup | 3/4 (−1) | Reuse a local model setup and avoid cold starts where the workflow is configured. | Use `setup opencode --dry-run` to preview its Ollama setup, or opt in to the warmup skill. Both need suitable hardware and runtime upkeep. | [Local model skill](../skill-plugins/workflow/local-llm-warmup/SKILL.md) |
| Aggregate metrics export and sharing | 2/3 (−1) | Compare privacy-safe time summaries across machines or over time. | Review a snapshot before sending. Configure a sink and, if wanted, a weekly schedule. | [Metrics sharing](../README.md#one-local-metrics-report), [metrics commands](../src/commands/cli-ops.ts) |

## Choose by your situation

| Your situation | Where the balance changes |
|---|---|
| Two agents on one machine | Sync, status, repair, and shared rules remove recurring duplication. Keep the catalog selective so the tool list and instructions stay short. |
| Several repos or new machines | Agentfiles, local skill directories, source locks, and export/import save more work because you repeat setup. |
| Sessions lose decisions or research | Memory is worth more when people regularly re-explain context. Check discovery and actual recall before counting the benefit. |
| A team needs private config | Signed plugins move up for members. The maintainer still pays the signing, compatibility, approval, and release costs. Project Agentfiles are a simpler path when shared repo assets are enough. |
| A long task can fail quietly | Judged goals and selected guardrails move up when a missed acceptance check costs more than running the review. |
| One agent with a stable setup | Status and backups still help. The payoff from cross-agent translation and scheduled reconciliation is smaller. |

## What the measurements show

The checked-in [proof snapshot](proof/metrics.json) reports one machine for October 18–27, 2026. It records 349 sync runs with a 0% failure rate and a 933 ms median for the last 20. It records 307 scheduled repairs with a 3.6% run failure rate. Those runs fixed 14 of 36 drift observations (38.9%), and the same unresolved item can appear on multiple runs. This is evidence for low routine sync effort on that machine and a reason to keep status visible for unresolved drift.

The snapshot also reports a 10-second cold install to clean status in a scratch home. It does not measure a person's time to decide which permissions, sources, or credentials to use. Across users, attention, setup duration, time saved, and recall quality can vary. See [how the proof is built](../README.md#proof) and the [metric definitions and pivot thresholds](metrics.md).

## Coverage index

The CLI parser generates [the action registry](../src/actions.ts). Use `agentbrew --help` and `agentbrew actions --json` for exact flags, leaf commands, and requirements. This guide groups related actions by the user outcome.

| CLI family | Covered above |
|---|---|
| `agentbrew`, `status` | Start screen, drift repair |
| `actions`, `config` | Action discovery, settings |
| `init`, `agentfile`, `sync` | Installer, project manifests, sync, discovery, preview and rollback |
| `auto-sync`, `hook`, `hooks`, `completions` | Repair, checkout integration, hook verification, completion |
| `catalog`, `install`, `remove`, `upgrade`, `audit-skills`, `bootstrap`, `setup` | Discovery, source lifecycle, adoption, setup and upgrades |
| `mcp`, `import`, `export`, `lock` | Connector lifecycle, adoption, portability and source audit |
| `rules`, `commands`, `agents`, `lint`, `skills` | Shared configuration, validation and eval coverage |
| `memory` | Enable/disable, readiness and transport reports, recovery, backup and verification, maintenance, dashboard, packs and project ingestion |
| `plugin` | Member lifecycle, signer trust, repo rules, admin policy and authoring checks |
| `measure`, `metrics`, `telemetry`, `checkup-run` | Local reports, sharing, consent and receipts |
| `contribute`, `report`, `classify`, `env` | Upstream feedback, repo classification and session hygiene |

### Shipped skill index

Scores here use the same baseline. Each row covers skills that solve a similar problem. Built-ins in [`skill-plugins/dev`](../skill-plugins/dev) deploy on sync to supported agents. Select [workflow skills](../skill-plugins/workflow) explicitly. Skills from other repos are available through the catalog and configured sources.

| Skills (U/A) | Benefit and attention |
|---|---|
| [`load-project-context`](../skill-plugins/dev/load-project-context/SKILL.md), [`detect-task-backend`](../skill-plugins/dev/detect-task-backend/SKILL.md) (4/1) | Load project conventions and find the one place a repo tracks pending work. Usually automatic or a quick lookup. |
| [`agentbrew-status`](../skill-plugins/dev/agentbrew-status/SKILL.md), [`sync-agent-config`](../skill-plugins/dev/sync-agent-config/SKILL.md), [`agentfile-init`](../skill-plugins/dev/agentfile-init/SKILL.md) (4/2) | Diagnose, resync or declare a setup with familiar steps. Review writes to managed configuration. |
| [`agentbrew-add-skill`](../skill-plugins/dev/agentbrew-add-skill/SKILL.md), [`agentbrew-add-command`](../skill-plugins/dev/agentbrew-add-command/SKILL.md), [`agentbrew-add-catalog-source`](../skill-plugins/dev/agentbrew-add-catalog-source/SKILL.md) (4/2) | Add reusable assets in their proper source. Choose names, scope, and sources. |
| [`agentbrew-add-mcp`](../skill-plugins/dev/agentbrew-add-mcp/SKILL.md), [`agentbrew-manage-permissions`](../skill-plugins/dev/agentbrew-manage-permissions/SKILL.md) (4/3) | Add a connection or control tool access. Review execution trust, credentials and permissions. |
| [`context-budget`](../skill-plugins/dev/context-budget/SKILL.md), [`prefer-reuse-over-reinvent`](../skill-plugins/dev/prefer-reuse-over-reinvent/SKILL.md), [`verify-vision-trace`](../skill-plugins/dev/verify-vision-trace/SKILL.md), [`competitor-spot-check`](../skill-plugins/dev/competitor-spot-check/SKILL.md), [`write-vision`](../skill-plugins/dev/write-vision/SKILL.md) (3/2) | Control loaded context, reuse existing tools, and check strategic fit. Gather inputs for the decision at hand. |
| [`caveman`](../skill-plugins/workflow/caveman/SKILL.md), [`code-smells-aware`](../skill-plugins/workflow/code-smells-aware/SKILL.md), [`karpathy-disciplines`](../skill-plugins/workflow/karpathy-disciplines/SKILL.md), [`modern-web-guidance`](../skill-plugins/workflow/modern-web-guidance/SKILL.md) (3/1) | Apply a writing or coding style in a session. Pick the one that fits the task. |
| [`handoff`](../skill-plugins/workflow/handoff/SKILL.md), [`confirm-setup-works`](../skill-plugins/workflow/confirm-setup-works/SKILL.md), [`git-diagnose-codebase`](../skill-plugins/workflow/git-diagnose-codebase/SKILL.md), [`sourced-calculations`](../skill-plugins/workflow/sourced-calculations/SKILL.md) (4/2) | Preserve working context, check setup, examine repo history, or show the inputs behind a number. Review the evidence. |
| [`readme`](../skill-plugins/workflow/readme/SKILL.md), [`markdown-for-gdoc`](../skill-plugins/workflow/markdown-for-gdoc/SKILL.md), [`browser-forms`](../skill-plugins/workflow/browser-forms/SKILL.md), [`cli-design`](../skill-plugins/workflow/cli-design/SKILL.md), [`report-upstream`](../skill-plugins/workflow/report-upstream/SKILL.md) (3/2) | Use a repeatable workflow for docs, forms, CLI reviews, or feedback. Check external targets and the final output. |
| [`writing-plans`](../skill-plugins/workflow/writing-plans/SKILL.md), [`rfc`](../skill-plugins/workflow/rfc/SKILL.md), [`to-issues`](../skill-plugins/workflow/to-issues/SKILL.md), [`pre-register`](../skill-plugins/workflow/pre-register/SKILL.md), [`ubiquitous-language`](../skill-plugins/workflow/ubiquitous-language/SKILL.md) (3/3) | Turn intent into a plan, decision, tasks, prediction, or shared vocabulary. Review scope and assumptions. |
| [`analyze`](../skill-plugins/workflow/analyze/SKILL.md), [`failure-modes`](../skill-plugins/workflow/failure-modes/SKILL.md), [`project-audit`](../skill-plugins/workflow/project-audit/SKILL.md), [`strategic-review`](../skill-plugins/workflow/strategic-review/SKILL.md), [`ui-ux-rankings`](../skill-plugins/workflow/ui-ux-rankings/SKILL.md), [`perf-review`](../skill-plugins/workflow/perf-review/SKILL.md) (3/3) | Find gaps, failure paths, friction, or slow steps. Gather representative evidence before acting. |
| [`review-pr`](../skill-plugins/workflow/review-pr/SKILL.md), [`wrap-up`](../skill-plugins/workflow/wrap-up/SKILL.md), [`task-command-center`](../skill-plugins/workflow/task-command-center/SKILL.md), [`new-project`](../skill-plugins/workflow/new-project/SKILL.md), [`rule-to-lint`](../skill-plugins/workflow/rule-to-lint/SKILL.md) (4/3) | Review or deliver work, route an intake, scaffold a repo, or turn a recurring rule into a check. Inspect the resulting evidence and changes. |
| [`sweep`](../skill-plugins/workflow/sweep/SKILL.md), [`grind`](../skill-plugins/workflow/grind/SKILL.md), [`iterate`](../skill-plugins/workflow/iterate/SKILL.md), [`watch-issues`](../skill-plugins/workflow/watch-issues/SKILL.md), [`split-roles`](../skill-plugins/workflow/split-roles/SKILL.md), [`run-goal`](../skill-plugins/workflow/run-goal/SKILL.md) (4/4) | Coordinate repeated work, issue checks, independent roles, or goal evidence. Set limits and verify outcomes across runs. |
| [`companion-competitor-watch`](../skill-plugins/workflow/companion-competitor-watch/SKILL.md), [`companion-docs-sync`](../skill-plugins/workflow/companion-docs-sync/SKILL.md), [`companion-researcher`](../skill-plugins/workflow/companion-researcher/SKILL.md), [`companion-skill-curate`](../skill-plugins/workflow/companion-skill-curate/SKILL.md), [`companion-task-groom`](../skill-plugins/workflow/companion-task-groom/SKILL.md), [`companion-test-gaps`](../skill-plugins/workflow/companion-test-gaps/SKILL.md) (3/3) | Give a separate read-only pass a focused research or audit job. Review its proposed actions before starting changes. |
| [`local-llm-warmup`](../skill-plugins/workflow/local-llm-warmup/SKILL.md) (3/4) | Set up and maintain a local model runtime with warm starts. Check local dependencies and hardware. |

### Other managed assets

| Asset | Where to look |
|---|---|
| Built-in commands | [`/agentbrew`](../commands/agentbrew.md), [`/verify`](../commands/verify.md), [`/offline`](../commands/offline.md). Install and host gates affect deployment. |
| Agent definitions | [Developer](../agents/developer.md), [QA engineer](../agents/qa-engineer.md), [researcher](../agents/researcher.md), [reviewer](../agents/reviewer.md). These are reusable roles for supported agents. |
| Rules and hooks | [Shared rules](shared-rules.md), [per-file rule templates](../templates/rules), [hook manifest](../hooks/manifest.yaml). The manifest records activation, event, host and opt-in details for individual hooks. |
| Native and delegated components | [Architecture](../ARCHITECTURE.md), [repo map](repo-map.md), and [competition analysis](COMPETITION.md) explain which work Agentbrew does and which it delegates. |
| Release, development and test infrastructure | [Script index](../scripts/README.md), [CI](ci.md), and [real end-to-end scenarios](../real-e2e/SCENARIO_MAP.md) cover maintainer tools and evidence. |
| Lifecycle | [Vision](VISION.md#what-were-building--status) records shipped, legacy and planned work. [Retired tips](usage-tips.md) and [retired Claude Code mods](../README.md#retired-claude-code-mods) describe removed experiences. |

When a feature changes, update its row and source link here. Keep the [CLI reference](../README.md#cli-reference), [runtime support](support-matrix.md), and the relevant [user story](user-stories/) aligned with the actual behavior.
