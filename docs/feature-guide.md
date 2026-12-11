# Agentbrew feature guide

Cross-agent sync gives the strongest everyday return for a developer who
switches agents. Set up a skill, tool, or rule once and deploy it everywhere
that supports it. Use status to check what landed and what needs attention.

## How to read the ranking

The baseline is a developer who uses multiple coding agents each week and
manages their own machine. These scores are editorial judgments based on
shipped behavior, setup steps, and documented failure cases. The measured
sync and repair results are in the [README proof section](../README.md#proof).

- **Usefulness (U)**. 1 is a convenience or specialist need, 3 solves a
  recurring problem for some users, and 5 repeatedly saves work or protects
  an important outcome for the baseline reader.
- **Setup attention (S)**. 1 is a quick command or a default already in
  place, 3 needs a configuration choice or another tool, and 5 needs
  several choices about trust, rollout, or ownership.
- **Recurring attention (R)**. 1 runs as part of an existing step or needs
  attention only on exceptions, 3 needs periodic review, and 5 asks for
  frequent decisions during use.

Order is by **2 × U − S − R**. Break ties by lower recurring attention,
then lower setup attention, then alphabetically. Usefulness gets twice the
weight so regular benefits can justify some setup. Recurring attention includes
how often you need to intervene. The scores cover human choices, interruptions,
and upkeep. See [agent time](../README.md#agent-time-measurement)
and [context budget](measure-context-budget.md) for separate cost measures.

## Ranked capabilities

| Capability | U / S / R | Score | Benefit and when you need to act |
|---|---:|---:|---|
| Cross-agent sync | 5 / 2 / 1 | 7 | Deploy skills, MCP servers, rules, commands, agent definitions, hooks, model defaults, instructions, and helper scripts where supported. Choose sources once. Review host or source exceptions. [Sync](../README.md#sync) |
| Drift detection and repair | 5 / 2 / 1 | 7 | Catch managed config drift and some MCP failures before your next task. Choose whether to schedule repair and handle unresolved failures. [Drift detection](../README.md#drift-detection) |
| Health and next steps | 4 / 1 / 1 | 6 | See detected agents, source ownership, settings, drift, and suggested fixes. Use JSON or CI exit status in automation. Read the relevant fix when health changes. [Start command](../commands/agentbrew.md) |
| Preview, preserve, and roll back | 4 / 1 / 1 | 6 | Preview deployment, preserve unmanaged changes within the ownership rules, and restore the latest pre-sync snapshot. Review the preview and use install restore for installer changes. [Safe pruning](user-stories/12-prune-safely.md) · [Rollback](user-stories/26-rollback.md) |
| First-run setup and agent detection | 4 / 2 / 1 | 5 | Detect agents and get a recommended setup. Review the install plan and choices for permissions, shell integration, repair, and telemetry. Use `setup --all` for the optional multi-tool setup and skills audit. [Install](../INSTALL.md) |
| CLI discovery and shell completions | 3 / 1 / 1 | 4 | Find settings and actions from the terminal or an agent. Install completions if useful. [CLI reference](../README.md#cli-reference) |
| Source refresh and revision receipts | 3 / 1 / 1 | 4 | Refresh selected sources, check for CLI upgrades, and see recorded source revisions. Review updates when you pull. SHA tracking gives you an audit trail. [Selected pull modules](../README.md#selected-pull-modules) · [Lock file](user-stories/22-lock-reproducible.md) |
| Portable config and project scope | 4 / 3 / 1 | 4 | Rebuild from an Agentfile, share a Git-tracked setup, or apply config from several project checkouts. Review how declarations merge and which sources each machine can access. [Agentfile](../README.md#agentfile) |
| Catalog and custom installs | 4 / 2 / 2 | 4 | Discover, add, update, and remove catalog items, bundles, and pinned Claude Code marketplace plugins. Add custom sources and audit local copies. Vet sources and resolve conflicting names. [Install a skill or MCP server](../README.md#install-a-skill-or-mcp-server) |
| Config and repo checks | 3 / 2 / 1 | 3 | Catch malformed config, bloated rules, missing skill eval coverage, hook drift, and gate failures. Choose the appropriate repo gate and act on failures. [CLI reference](../README.md#cli-reference) · [/verify](../commands/verify.md) |
| Source and support reports | 2 / 1 / 1 | 2 | Draft scrubbed feedback or prepare an upstream contribution. Review the draft and approve sending when you choose to publish. [Contributing](../CONTRIBUTING.md#report-problems-and-ideas) |
| Managed hooks and agent policies | 3 / 3 / 1 | 2 | Repeat checks at supported host events and share model and permission choices. Scope blocking hooks and handle failures they surface. [Hooks](hook-protocol.md) · [Host support](support-matrix.md) |
| Local metrics and context budgets | 3 / 2 / 2 | 2 | Find slow hooks and MCP calls, inspect checkup records, and measure always-loaded context. Choose a measurement and act on what it shows. [Metrics](metrics.md) · [Context](measure-context-budget.md) |
| Shared semantic memory | 4 / 4 / 2 | 2 | Reuse durable research and project context between supported agents. Enable the local service, verify recall and backups, and curate what agents save. [Memory operations](../README.md#shared-semantic-memory) |
| MCP credentials and runtime recovery | 3 / 3 / 2 | 1 | Configure credentials, diagnose server failures, and update Git-installed MCP runtimes. Enter keys in your terminal and handle relogin or replacement when needed. [MCP setup](../README.md#install-a-skill-or-mcp-server) · [Repair](../README.md#mcp-endpoint-repair) |
| Optional telemetry and metrics sharing | 1 / 1 / 1 | 0 | Help maintainers notice slow or failing releases, or send an aggregate snapshot to a chosen sink. Choose whether to share and inspect the payload if needed. [Telemetry](../README.md#telemetry) · [Metrics sharing](observability.md) |
| Environment and repo integration | 2 / 2 / 2 | 0 | Detect environment overrides, manage Git and shell hooks, classify repos for downstream tools, or run a source bootstrap. Review what each integration changes. [CLI reference](../README.md#cli-reference) |
| Offline handoff | 2 / 2 / 2 | 0 | Preserve active work in draft handoffs and identify setup-owned resources eligible to stop. Review the handoff and resolve missing ownership or safety evidence. [/offline](../commands/offline.md) |
| Storybook capture | 2 / 2 / 2 | 0 | List stories and capture a page, a story, or a batch for visual review. Run Storybook, make Playwright available, and inspect the images. [Capture command](../src/cli-commands/storybook-screenshot/storybook-screenshot.md) |
| Guided project and delivery workflows | 3 / 3 / 3 | 0 | Reuse workflows for scaffolding, research, review, delivery, and maintenance. Pick a skill and review the changes or external actions it proposes. [Workflow skills](../skill-plugins/workflow/README.md) |
| Judged goals | 3 / 3 / 4 | −1 | Give a long task explicit acceptance criteria and get independent evidence before accepting it. Set scope and budget. Resolve blockers or disputed trade-offs. [Goal workflow](../skill-plugins/workflow/run-goal/SKILL.md) |
| Signed company plugins | 2 / 5 / 3 | −4 | Give a team versioned, signed private extensions with scoped access and rollback. Maintain signer trust and review capability changes. [Company plugins](../README.md#company-plugins) |

## When the order changes

- **One agent, one machine.** Status and safe previews can matter more than
  cross-agent sync. Portability pays off at the next rebuild.
- **Several machines or frequent agent switches.** Put Agentfile portability
  alongside sync. Shared memory rises when repeating durable context takes
  more work than maintaining a local service.
- **Team administrator.** Move signed plugins and managed hooks near the top
  when private rollout and policy must stay consistent.
- **Rare, consequential work.** Rollback, offline handoff, and judged goals
  can rise to the top for the duration of a recovery or large task.

## What to check before adopting a feature

| Feature | Check |
|---|---|
| Skills, commands, or agent definitions | Check host support and name clashes before switching. Status can show the winning source. A command can use a native skill on one host and a slash command on another. [Host support](support-matrix.md) · [Command readiness](command-readiness.md) |
| Rules and hooks | Put recurring workflows in skills and reserve always-loaded rules for standing instructions. Use the hook overlay to select optional checks. An event that blocks work can cost attention every time it fires. [Rule placement](skill-routing-policy.md) · [Hooks](hook-protocol.md) |
| Scheduled repair | Check the scheduler and unresolved MCP failures. Turning `autoRepair` off prevents new scheduling through init. Use `agentbrew auto-sync uninstall` to remove an existing job. [Drift detection](../README.md#drift-detection) |
| Git-installed MCP servers | Review the runtime update outcome. An install, an update, and a successful probe give different evidence about a server. Authenticated servers may need credentials or a login before a probe can tell you more. [MCP endpoint repair](../README.md#mcp-endpoint-repair) |
| Memory | Confirm the service and MCP tools are ready. Use packs for explicit imports of curated memory, and the project bridge to bring in Claude project-memory files when needed. The dashboard opens the memory service's view. [Memory setup and bridge](../README.md#shared-semantic-memory) |
| Company plugins | Check which contributions each host receives. For example, plugin MCP servers deploy through the native Claude Code plugin. Repo-scoped plugin rules require a supported session-start path. [Company plugins](../README.md#company-plugins) |

## Command coverage

Use `agentbrew actions --json` for registered actions, arguments, and
terminal or confirmation requirements. Use `agentbrew <command> --help`
for command details. Bare `agentbrew` and `/agentbrew` are start paths.

| Command families | Ranked capability |
|---|---|
| `sync` | Cross-agent sync, preview and rollback, source refresh |
| `auto-sync` | Drift detection and repair |
| `status`, `config` | Health and next steps, settings |
| `init`, `setup` | First-run setup, MCP credentials |
| `agentfile`, `import`, `export` | Portable config and project scope |
| `catalog`, `install`, `remove`, `audit-skills` | Catalog and custom installs |
| `actions`, `completions` | CLI discovery and shell completions |
| `lock`, `upgrade` | Source refresh and revision receipts |
| `lint`, `skills`, `hooks` | Config and repo checks |
| `rules`, `commands`, `agents` | Cross-agent sync, managed policies |
| `contribute`, `report` | Source and support reports |
| `memory` | Shared semantic memory |
| `measure`, `metrics`, `checkup-run` | Local metrics and context budgets |
| `mcp` | MCP credentials and runtime recovery |
| `telemetry` | Optional telemetry |
| `env`, `hook`, `classify`, `bootstrap` | Environment and repo integration |
| `plugin` | Signed company plugins |

## Shipped assets and source evidence

- **Separate package binary.** [Storybook capture](../src/storybook-screenshot.ts)
  also ships as `storybook-screenshot`. Its catalog entry deploys a command
  that shares the same capture tool. The catalog also includes opt-in Jenkins
  status and log commands for sites that use Jenkins.
- **Commands.** The [command sources](../commands/) cover startup,
  verification, and offline handoff. Check [command readiness](command-readiness.md)
  for exact artifacts and supported invocation paths.
- **Skills.** The [dev skills](../skill-plugins/dev/README.md) cover Agentbrew
  setup and extension. The [workflow skills](../skill-plugins/workflow/README.md)
  cover broader work. The [catalog](../src/catalog.yaml) also points to
  upstream content with its own setup and maintenance requirements.
- **Agent definitions.** The repo provides starter definitions for
  [development](../agents/developer.md), [quality assurance](../agents/qa-engineer.md),
  [research](../agents/researcher.md), and [review](../agents/reviewer.md).
- **Hooks and instructions.** The [hook manifest](../hooks/manifest.yaml)
  and [instruction template](../templates/AGENTS.md) describe deployable
  checks and guidance. Check [host support](support-matrix.md) for which
  features reach each agent.
- **Implementation.** The [CLI registry](../src/cli.ts) and its
  [command handlers](../src/commands/) define the command surface.
  The [agent definitions](../src/core/agents.yaml) define target support.
  The [repo map](repo-map.md) follows sources through deployment.
- **Acceptance and lifecycle.** The [user stories](user-stories/README.md)
  link to acceptance evidence. [Vision](../VISION.md#what-were-building--status)
  records shipped, removed, and planned capabilities.

The [documentation map](README.md) links to deeper guides.
