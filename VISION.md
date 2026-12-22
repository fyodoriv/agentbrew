---
schema: vision-v1
version: 1
last_reviewed: 2026-12-03
primary_agents:
  # The "main use case" agent set. Every sync surface that exists for ANY
  # agent must work for ALL of these. Auto-repair every 30 minutes verifies
  # parity. If you are adding a sync feature and it only works for Claude
  # Code, it's not done — extend it to Codex before merge. See G4
  # and G6 below.
  - claude-code
  - codex
frozen_agents:
  # Deprecated 2026-10-02 (owner decision). Existing support and tests stay,
  # but no new fixes or features land for these agents. See NG4.
  # Windsurf and Devin support was removed on 2026-10-08.
  - augment
goals:
  - id: G1
    name: Curate, not host
    description: agentbrew references upstream skills in their source repos; it never duplicates upstream content. It hosts only its own built-ins and the owner's opt-in workflow skills. Tier 1 = "every developer benefits".
  - id: G2
    name: Generic by default, extensible via signed company plugins
    description: Public catalog stays org-agnostic. org-specific tools live in company plugin repos installed via `agentbrew plugin add`.
  - id: G3
    name: One sync command does everything
    description: `agentbrew sync` is the single entry point. Never asks the user to run two commands.
  - id: G4
    name: Every agent from a single source of truth
    description: One Agentfile.yaml drives Claude Code, Codex, OpenCode, Kiro, Amp, Goose, Cline, Roo Code, and every other agent in `agents.yaml`.
  - id: G5
    name: Drift detection + auto-repair
    description: `agentbrew fix` runs every 30 minutes via launchagent. State and MCP runtime health are verifiable; config corruption and common MCP regressions are detectable and automatically corrected.
  - id: G6
    name: Full automatic parity across primary agents
    description: |
      Every sync surface (skills, MCP servers, rules, commands, agent definitions,
      hooks, instructions) deploys to every primary agent in
      `src/sync/per-agent-features.matrix.test.ts` (Claude Code, Codex)
      without manual intervention, every 30 minutes via the
      auto-repair launchagent. "Works for Claude Code only" is a regression; gaps
      against any primary agent get filed as P0 tasks. The full matrix is enforced
      by `src/sync/per-agent-features.matrix.test.ts`; new sync surfaces must extend
      that test before merge.
  - id: G7
    name: Wrap the best tool that fits
    description: |
      agentbrew is always a wrapper on top of the best tool that fits each job, never a
      rebuild. Each capability names the upstream tool it wraps, delegates to it, and adds
      only what that tool lacks. Re-check each choice every quarter, or sooner when a
      stronger tool appears. When a better tool fits, switch to it and delete our copy.
      Code that duplicates the wrapped tool is a defect. See "Strategy: delegate,
      contribute, absorb".
non_goals:
  - id: NG1
    name: Not a per-agent config UI
    description: Don't write to ~/.claude/, ~/.codex/, etc. directly. agentbrew owns those paths.
  - id: NG2
    name: Not a skill author
    description: Skills live in their source repos. agentbrew indexes them, never forks them.
  - id: NG3
    name: No bespoke support for low-priority agents
    description: |
      Agents named in the user's `excludeAgents:` Agentfile field get marked `detected: false`
      and skip every sync path. Per-agent branches, per-agent tests, per-agent skill variants,
      and per-agent rule files for excluded agents are out of scope. Current local exclusions
      (in `~/.config/agentbrew/Agentfile.yaml`): Amp, Augment, Kiro, OpenCode. The `agents.yaml`
      catalog still LISTS them so a future user can opt them back in by removing the entry from
      their excludeAgents list — agentbrew itself stays generic.
  - id: NG4
    name: No new work for frozen agents
    description: |
      Windsurf and Devin support was removed on 2026-10-08. Augment stays deprecated and
      frozen. Its existing sync targets, agents.yaml entry, and matrix-test rows stay. Do not
      add fixes, features, tasks, or per-agent branches for it, and do not count its gaps as
      G6 regressions. If work for a supported agent breaks Augment's existing test, skip that
      test with a note naming NG4 instead of fixing the agent.
---

# Vision

**One CLI that curates, syncs, and self-heals AI coding agent config across every tool on a machine.** Generic by default; extensible via signed company plugins for any org.

```bash
npm install -g agentbrew
agentbrew                    # auto-init, auto-sync — done

agentbrew plugin add <url>@<tag>   # optional — install your company's signed plugin
```

## Problem

A developer who uses more than one AI coding agent keeps the same skills, MCP
servers, rules, commands, hooks, and agent definitions in a separate file
format for each agent. The copies drift: a server added to Claude Code is
missing in Codex, a rule edit reaches one agent and not the others, and an
agent update breaks a config without any warning. Each agent ships its own
installer, and none of them owns the whole machine. agentbrew solves this with
one declarative source (`Agentfile.yaml`), one sync, and a scheduled repair
that finds and fixes drift.

## Who it's for

**Primary user: any developer using AI coding agents.** Install once, configure once, and every agent on the machine gets the same skills, MCP servers, rules, commands, hooks, and agent definitions. The catalog ships with public, generic recommendations that benefit any developer.

**Main use cases — first-class, sync-everything, no-manual-steps:** Claude Code, Codex — the primary agent set pinned by `src/sync/per-agent-features.matrix.test.ts`. Windsurf and Devin support was removed on 2026-10-08. See the [retirement note](README.md#supported-agents) for other removed agents. Augment is frozen: it keeps its existing support but gets no new fixes or features ([NG4](#non-goals)). They represent the dominant interactive and non-interactive AI coding surfaces today. Every sync category (skills, MCP, rules, commands, agents, hooks, instructions) deploys to that set every 30 minutes via the auto-repair launchagent. A gap against any primary agent is a P0 regression — see [G6](#goals) and the matrix test for enforcement.

**Long-tail agents — best-effort, parity-where-possible:** OpenCode, Kiro, Amp, Goose, Cline, Roo Code, Gemini CLI, GitHub Copilot, plus other experimental surfaces listed in `src/core/agents.yaml`. agentbrew detects and syncs to these too, but only for the sync categories each agent supports natively. New first-party features land for the primary agent set first; long-tail support follows when each agent's underlying API permits.

**Team-extensible: any org with internal tooling.** Internal skills, rules, MCP servers, and hooks ship as a signed company plugin (`agentbrew-plugin.yaml`). `agentbrew plugin add <url>@<tag>` installs it after the user approves its declared capabilities; `plugin remove` reverses it cleanly. agentbrew core has zero knowledge of any specific company. See [US 27: Company plugins](user-stories/27-team-overlay.md).

**Today's user base: one.** Exactly one laptop runs agentbrew today — the author's. Pre-v1, no internal distribution, no public npm publish. **Breaking changes ship in one commit** — no deprecation windows, no migration paths, no backwards-compat scaffolding. When the user base grows past one, we reintroduce that discipline; until then, the CHANGELOG notes breakage but doesn't defer it. This is what makes the delegate-aggressively strategy below possible.

## Strategy: delegate, contribute, absorb

**The mental stance: GET, don't IMPLEMENT.** When you discover a new pattern, tool, library, idiom, or workflow, the first question is **"How do I GET this outcome?"** — not **"How do I implement this in our tool?"** The first leads to a 1-day integration with a pre-existing tool; the second leads to weeks of reimplementation that ages out of sync with upstream. The wrong question makes you the implementer. The right question makes you the integrator. (See [`skill-plugins/dev/prefer-reuse-over-reinvent/SKILL.md`](../skill-plugins/dev/prefer-reuse-over-reinvent/SKILL.md) for the operational decision-order; this section is the why.)

**Agentbrew is the residue of what the ecosystem won't absorb.** Every subsystem runs through three steps before it earns a line of maintenance:

1. **Delegate immediately.** Upstream tool does 80%+ of the job? Shell out or call its library. With one user today, "measure friction" collapses to ~1 hour of dev-machine testing: delete the native code, verify the subprocess works. If it does, ship; if it doesn't, revert. No "just in case" fallbacks, no deprecated flags.
2. **Contribute the missing 20%.** File RFCs and PRs upstream for the gaps. Engage existing community PRs instead of racing them. Every contribution has a **90-day engagement window** — silence counts as rejection.
3. **Absorb only the rejected residue.** If upstream rejects a contribution explicitly OR ignores it for 90 days, that capability becomes agentbrew's permanent scope. Everything else is temporary.

**Pair every new feature with a "Replace? Relocate?" research task.** A follow-up TASKS.md entry that revisits the build/buy decision quarterly. Candidate hosts default to: the relevant upstream project, agentbrew, dotfiles, tasks.md. This is the ratchet that prevents drift back into IMPLEMENT-mode.

**Always wrap the best tool that fits ([G7](#goals)).** For each job, pick the best existing tool that fits us, not the first one that works. Name it next to the capability, delegate to it, and add only what it lacks. The quarterly "Replace? Relocate?" check also asks: is there a better tool now? When one fits, switch to it and delete our copy in the same change. Code that duplicates the wrapped tool is a defect, not a feature.

**Anti-pattern**: framing a task as "implement X" without first checking "does Y already do X?" is a constitutional violation. The reviewer must reject and ask for the GET/WRAP/CONTRIBUTE evidence before ABSORB is approved.

**Practical consequence: agentbrew's codebase shrinks, not grows.** Every new-feature PR must answer *"Why is this in agentbrew instead of skills CLI / mcpm.sh / block-ai-rules / caliber?"* Valid answers: (a) delegation is blocked by a named constraint; (b) we contributed and upstream rejected/ignored 90+ days; (c) company plugin content; (d) multi-surface glue no upstream tool has.

**Applied to today's competitors:**

- **skills CLI (skill install)** — **delegation shipped, parent task closed 2026-04-28; residual sandbox / proxy / offline gate closed 2026-05-02** (slices 2–7 between 2026-04-26 and 2026-04-27, PRs #790, #804, #805, #806, #807, #808, #809, plus PR #810 for slice 7; slices 8–12 closed the `absorb-*-from-skills-cli` siblings 2026-04-27). `npx skills add` is now the primary install path for the skills-CLI intersection (see `src/core/agent-name-map.ts`); carve-outs (`claude-desktop`, `overlay-desktop`) stay native because they're not fully covered by skills CLI's target model and the cache-clone + index step that feeds the native deploy for those two is permanent ([`cloneAndIndexRemoteSource` in `src/add-source.ts`](../src/add-source.ts)). The 2026-05-02 hardware-bound measurement passed on the current enterprise macOS / Devin CLI session and on a warm offline cache; a cold offline cache fails fast as expected, matching agentbrew's native first-time remote clone requirement. The same refresh removed `devin` from the native carve-out set because skills CLI now supports it.
- **mcpm.sh (MCP sync)** — **delegation shipped 2026-04-27** (all 7 slices: 1, 2, 3a, 3b, 4a, 4b, 4c, 5a, 5b, 5c, 6a, 6b, 6c, 6d, 7), verdict **Contribute (selective delegation, split-intersection model)** ([deep-dive](competition/mcpm-sh-vs-agentbrew.md)). Strict client-intersection agents delegate to `mcpm install` / `mcpm client edit` (see `MCP_INTERSECTION_AGENTS` in `src/core/mcp-agent-map.ts`); adapters filed upstream (opencode #327, kiro #328, amp #329, plus `mcpm doctor --json` UX PR #326); hard carve-outs (devin, overlay-desktop) stay native. Net shrink ~3,489 LOC. Pure-blocker fallback: if a corporate proxy or Devin sandbox blocks Python subprocess on a real machine, verdict downgrades to Complementary in context X.
- **block/ai-rules (rules sync)** — **delegation shipped, parent task closed 2026-04-28**, verdict **Contribute (selective delegation, wrapper-around-output model)** ([deep-dive](competition/block-ai-rules-vs-agentbrew.md)). Strict intersection and free-capability rules agents delegate via `CANARY_DELEGATED_AGENTS` / `src/core/rules-agent-map.ts`; windsurf, augment, and devin carve-outs stay native. Wrapper-around-output approach preserves user data per VISION.md "Never destroy user data". Slices 1–5 + 7 shipped 2026-04-27; slice 6b filed at block/ai-rules#91 (`status --json`); slice 6a (`--source-dir`/`--target-dir`, block/ai-rules#96) was closed unmerged on 2026-05-13; agentbrew keeps the `cwd:` approach (owner decision 2026-10-13). Net shrink ~300–350 LOC. The parent retired mirroring `delegate-mcp-to-mcpm`'s PR #906 and `delegate-skill-install-to-skills-cli`'s PR #914 retirement — substantively done, residual publish-pending work decoupled. Pure-blocker fallback: if a corporate proxy or Devin sandbox blocks the curl-installer, verdict downgrades to Complementary in context X.
- **Composio / official MCP Registry / content sources (2026-07-06 landscape review)** — the connector long tail delegates to [Composio](https://composio.dev/) (one MCP endpoint + meta-tools replaces N per-connector catalog entries); MCP pointer curation delegates to the [official MCP Registry](https://registry.modelcontextprotocol.io) as it GAs; best-in-class capability arrives as *content*, not code — Sourcegraph MCP + Context7 (code/docs context) and Superpowers / Compound Engineering / gstack (methodology skills) are referenced as catalog entries / sources, never forked. Tracked by the landscape review P0 tasks in TASKS.md (tag `landscape-2026-07-06`). Full comparison: `canvases/agentic-tooling-vs-agentbrew.canvas.tsx`.
- **Caliber / Bridle / others** — do NOT absorb features from them. If their ideas are good, contribute upstream or point users at them directly. Porting grows our surface.

**Deep competitive analysis**: [`docs/competition/vercel-skills-cli-vs-agentbrew.md`](competition/vercel-skills-cli-vs-agentbrew.md) (dissolution analysis); per-competitor verdicts: [`docs/COMPETITION.md`](COMPETITION.md#build-or-contribute--per-competitor-summary).

## Core beliefs

- **Curator, not host.** Catalog entries point to source repos. Content never gets copied into agentbrew. The narrow exception: the Bucket-1 skills in `skill-plugins/dev/` that document agentbrew itself (`agentbrew-*`, `agentfile-init`, `sync-agent-config`, `load-project-context`, `context-budget`, plus the agentbrew-process skills `prefer-reuse-over-reinvent`, `verify-vision-trace`, `competitor-spot-check`, `detect-task-backend`, `write-vision`). The generic Bucket-2 skills (debug, plan, refactor, review, commit, pr, rfc, iterate, …) were **deleted and replaced by upstream skill-repo pointers** (obra/Superpowers, Compound Engineering, gstack, Anthropic skills) in the 2026-07-06 shrink pass. New skills go to a source repo, not here. Second exception (owner decision 2026-10-07): the owner's opt-in workflow skills moved from the separate dev-skills repository into `skill-plugins/workflow/`. They deploy only when selected by name, and `skill-plugins/workflow/SOURCES.md` keeps each upstream reference. Company skills live in the company plugin's own repo and deploy from its locked, signed checkout, so a new company skill needs zero agentbrew PRs.
- **Simple beats clever.** Strong defaults over extensive configuration. One right way over many possible ways. If a decision can be made for the user, make it.
- **Wrap, don't rewrite.** Delegate over reimplement. Delete aggressively when upstream catches up. Celebrate deletions.
- **Maintenance is the product.** Non-test source has **crossed the 30K-line "dissolution trigger"** named in the [competition doc](competition/vercel-skills-cli-vs-agentbrew.md#triggers-that-would-flip-the-decision-to-dissolve-now), so shrinking is now the priority, not optional. Near-term target ~20K after the 2026-07-06 shrink-pass P0 deletions land (delete generic skills, drop the custom SKILL.md validator, collapse instructions onto AGENTS.md, delegate MCP-sync/health/context-budget to standards — see TASKS.md landscape review tasks (tag landscape-2026-07-06); long-term target ~5–7K as the minimum-viable orchestrator ([competition doc § "Minimum viable agentbrew"](competition/vercel-skills-cli-vs-agentbrew.md#minimum-viable-agentbrew--the-orchestrator-fallback)). Shrinking the codebase is always a valid PR.
- **Auto-fix by default.** One command does everything. `agentbrew sync` repairs rules + instructions + skills + commands + MCP + hooks + agent definitions in one pass. No "next steps" footer on the happy path. Repeat runs converge silently.
- **Never destroy data you didn't create.** Manual edits to agent config survive every sync. `--prune` only touches entries agentbrew created. `sync --rollback` is always available. One violation kills adoption permanently.
- **Output quality is UX.** Quiet by default; `--verbose` opts into detail. Every error names the affected file and the command that recovers. Honest numbers — every count agrees across every printing site.
- **Easy to contribute.** Add an entry to `catalog.yaml` (or ship it in a company plugin), open a PR. Never copy skill content into agentbrew — contribute to the source repo instead.
- **Per-repo classification glue** — `agentbrew classify <repo-path>` returns `solo` (single-committer over the last year) or `shared` so downstream tools (minsky, safe-admin-merge) can scale safety guards by risk surface. Override file at `~/.config/agentbrew/repo-class.yaml` wins over auto-detection.

## The essential core

The eight non-negotiable capabilities. A simplification that breaks any of these is wrong.

1. **Agent detection** — walk the machine, find every installed AI coding agent and where each stores config. [US 01](user-stories/01-get-started.md), [US 15](user-stories/15-add-new-agent.md).
2. **Cross-agent sync** — one source of truth translated into every agent's native format (JSON / TOML / YAML / symlinks / markdown-with-transforms). [US 02–06](user-stories/README.md), [US 20](user-stories/20-agent-definitions.md).
3. **Declarative Agentfile** — human-editable YAML lists MCP servers, skills, sources, rules, commands, hooks. Commit to git, `agentbrew sync` applies. [US 16](user-stories/16-agentfile-project-config.md), [US 23](user-stories/23-cross-repo-discovery.md).
4. **Install from anywhere** — catalog, npm package, git URL, local folder. Everything deploys through the same path. [US 02](user-stories/02-install-skill.md), [US 03](user-stories/03-add-mcp-server.md), [US 07](user-stories/07-add-source.md).
5. **Curated catalog** — strong defaults so first-run produces a working setup without the user choosing anything. [US 24](user-stories/24-browse-catalog.md), [US 14](user-stories/14-recommended-changes.md).
6. **Drift detection + auto-repair** — background scheduler notices agent-update breakage, manual edits that broke config, and MCP runtime failures; restores or escalates the deployed shape. The moat. [US 06](user-stories/06-drift-detection.md).
7. **Never destroy user data** — manual edits survive sync; `--prune` only touches agentbrew-created entries; every sync is rollback-able. [US 10](user-stories/10-data-safety.md), [US 12](user-stories/12-prune-safely.md), [US 26](user-stories/26-rollback.md).
8. **Honest status** — `agentbrew status` tells the truth; exit 1 on drift for CI; numbers agree across every site that prints them. [US 25](user-stories/25-status-and-health.md), [US 18](user-stories/18-lint-validate.md).

All user stories live under [`docs/user-stories/`](user-stories/README.md) — every feature must trace to one.

## What We're Building — Status

Every capability is in one of four lifecycle states. Changes of state track in [GitHub issues](https://github.com/fyodoriv/agentbrew/issues?q=is%3Aissue+is%3Aopen+label%3Atasks.md).

### Shipped and staying

In the product today and in the essential core. Not deletion candidates.

| Capability | What it does |
|---|---|
| [Zero-friction setup](user-stories/01-get-started.md) | `agentbrew` auto-initializes on first run — detects agents, installs recommended, syncs, schedules drift repair |
| [Unified multi-surface sync](user-stories/06-drift-detection.md) | One CLI manages skills + MCP + rules + commands + agent definitions + hooks + instructions |
| [Broad agent support](user-stories/15-add-new-agent.md) | Skills to every supported agent; MCP to every MCP-capable agent incl. Copilot (see README agent matrix) |
| [Self-healing config](user-stories/06-drift-detection.md) | Drift checks + MCP deep probes, auto-repair every 30 min — the moat |
| [Curated catalog](user-stories/24-browse-catalog.md) | Generic `catalog.yaml` — pointer entries only |
| [Smart install](user-stories/03-add-mcp-server.md) | `agentbrew install npx @my/pkg` auto-detects MCP server type |
| [Bidirectional sync](user-stories/11-discover-import.md) | `sync --discover` detects user-added servers; `import` propagates them |
| [Agentfile manifest](user-stories/16-agentfile-project-config.md) | Declarative YAML; `init --from-state` bootstraps from current setup |
| [Project detection](user-stories/16-agentfile-project-config.md) | Bare `agentbrew` in a project dir surfaces detected agent assets |
| [Per-file rules](user-stories/04-share-rules.md) | `~/.config/agentbrew/rules/` → per-file rule dirs (agents with a `rulesDir`) |
| [CI integration](user-stories/25-status-and-health.md) | `agentbrew status --ci` exits 1 on drift |
| [Portable bundles](user-stories/19-export-import.md) | `agentbrew export / import` moves setup to a new machine |
| [Rollback](user-stories/26-rollback.md) | `agentbrew sync --rollback` restores from the pre-sync snapshot |
| [Shell completions + git hooks](user-stories/21-completions-hooks.md) | `agentbrew completions install`; `agentbrew hook install` for post-checkout |
| [Company plugins](user-stories/27-team-overlay.md) | `agentbrew plugin add <url>@<tag>` installs a signed company plugin |
| [Lock file (SHA tracking)](user-stories/22-lock-reproducible.md) | `agentbrew.lock` records HEAD SHAs; audit trail, not enforced pin |

### Shipped — being removed

Work today but scheduled for deletion. One P0 `delete-*` task per row. No deprecation window (one-user reality).

| Capability | Why it's going | Tracked by |
|---|---|---|
| ~~`agentbrew team` subcommand family~~ (removed 2026-04-24) | Agentfile + git-tracked symlink replaces the whole flow. Three competing team-sharing surfaces collapse to one. | Shipped |
| ~~`agentbrew mcp share`~~ (removed 2026-04-24) | Delegated to `ngrok` / `cloudflared` / `ssh -R`. CORS check blocked browser clients; zero README mentions; zero real-e2e tests. | Shipped |
| ~~`status --usage` + `clean --unused`~~ (removed 2026-04-24) | `atime`-based telemetry was wrong on every noatime/relatime filesystem; `mtime`-based MCP tracking showed "last sync write," not "last agent use." | Shipped |
| ~~`agentbrew browse`~~ (removed 2026-04-24) | Hidden TUI duplicated `agentbrew catalog`. Unchecking an installed item printed "run agentbrew remove <name> manually" — the toggle was a lie. | Shipped |
| ~~Legacy `.agentbrew.yaml` + `mcp project`~~ (removed 2026-04-24) | Per-project Agentfile covers this with strictly more. Two formats = two merge paths. | Shipped |
| ~~`agentbrew mcp profile`~~ (removed 2026-04-24) | Per-context server sets belong in per-project Agentfile; global filters are mcpm.sh's job. | Shipped |
| ~~`agentbrew log` + six `<namespace> sync` aliases~~ (removed 2026-04-24) | `tail ~/.local/share/agentbrew/logs/auto-sync.log` and `sync --only <name>` already do this. | Shipped |
| ~~Hidden aliases: `add`, `update`, `clean`, `doctor`, `check`, `rollback`~~ (removed 2026-04-24) | Every description said "use X instead." Commander's did-you-mean suggestion replaces them. | Shipped |

### Planned

**Delegations** — replace native code with subprocess calls.

| Delegation | Upstream | Net shrink | Tracked by |
|---|---|---|---|
| Skill installation | [`npx skills`](https://github.com/vercel-labs/skills) | ~1,000–1,500 LOC shipped | All execution slices shipped 2026-04-26 to 2026-04-28 (parent task closed PR #914; slices 2–7 + 8–12 absorption-siblings landed across PRs #790, #804–#810); residual hardware-bound sandbox / proxy / offline measurement closed 2026-05-02 |
| MCP sync (selective delegation, split-intersection) | [`mcpm.sh`](https://mcpm.sh) | ~3,489 LOC shipped | All slices shipped 2026-04-27 (mcpm PRs #326–329 + agentbrew slices 1, 2, 3a, 3b, 4a, 4b, 4c, 5a, 5b, 5c, 7 — see [deep-dive](competition/mcpm-sh-vs-agentbrew.md)) |
| Rules sync (selective delegation, wrapper-around-output) | [`block/ai-rules`](https://github.com/block/ai-rules) | ~300–350 LOC shipped | All execution slices shipped 2026-04-27 (parent task closed PR #916); slice 6b upstream PR filed at block/ai-rules#91; slice 6a (`--source-dir`/`--target-dir`, block/ai-rules#96) was closed unmerged on 2026-05-13; agentbrew keeps the `cwd:` approach (owner decision 2026-10-13) — see [deep-dive](competition/block-ai-rules-vs-agentbrew.md) |
| Commands sync (selective delegation, wrapper-around-output) | [`block/ai-rules`](https://github.com/block/ai-rules) | shipped 2026-04-27 | All slices shipped (PRs #885, #889, #890, #891, #892); `CANARY_DELEGATED_AGENTS` delegate, native carve-outs per `src/core/commands-agent-map.ts` — see [deep-dive](competition/block-ai-rules-vs-agentbrew.md) |

**Absorptions — all closed.** All 5 absorb-from-skills-CLI tasks have been re-evaluated as part of slices 8-12 of the now-retired `delegate-skill-install-to-skills-cli` parent task (2026-04-27): the delegated path inherits each feature from skills CLI for free; the carve-out path has narrow gaps that all resolve to "use `npx skills add` directly" or "the gap is rare enough to defer." Already shipped: agent compatibility matrix (PR #689, 2026-04-24; refreshed 2026-05-02 for Kiro hooks + new skills-only catalog entries per `src/core/agents.yaml` + Devin delegation); `--copy` fallback (slice 8 — verdict: SUBSUMED, [Gap 1](competition/vercel-skills-cli-vs-agentbrew.md#gap-1-copy-fallback)); plugin manifest discovery (slice 9 — DEFER, [Gap 2](competition/vercel-skills-cli-vs-agentbrew.md#gap-2-plugin-manifest-discovery)); `--skill` / `--agent` granularity (slice 10 — DEFER, [Gap 3](competition/vercel-skills-cli-vs-agentbrew.md#gap-3-per-skill-and-per-agent-granularity)); rich source formats (slice 11 — SUBSUMED for delegation / DEFER for carve-out, [Gap 4](competition/vercel-skills-cli-vs-agentbrew.md#gap-4-rich-source-formats)); `INSTALL_INTERNAL_SKILLS` env var (slice 12 — SUBSUMED for delegation / DEFER for carve-out, [Gap 7](competition/vercel-skills-cli-vs-agentbrew.md#gap-7-install_internal_skills-environment-variable)). With every absorption gate cleared and slices 2–12 shipped, the parent task retired 2026-04-28 (mirroring `delegate-mcp-to-mcpm`'s PR #906 retirement); the residual hardware-bound sandbox / proxy / offline measurement closed 2026-05-02.

### Not building

Hard boundaries. Out of scope unless a specific [trigger in the dissolution analysis](competition/vercel-skills-cli-vs-agentbrew.md#triggers-that-would-flip-the-decision-to-dissolve-now) fires.

- **Content hosting** — catalog entries point at source repos; legacy `skill-plugins/dev/` is migration backlog
- **Another skills.sh** — use the existing directory
- **Another MCP registry** — use MCP Community Registry, Smithery, or mcpm.sh
- **IDE extension or desktop app** — stay CLI-first
- **Framework** — no plugin API, no SDK, no extensibility tax
- **Org logic in shared paths** — overlay content lives in overlay repos; mixing breaks the boundary
- **Features nobody uses** — see the `delete-*` rows above
- **Absorbed features from competitors** — contribute to them or point users at them directly
- **Backwards compatibility (pre-v1)** — one user today; removals are one commit
- **A mirror of the team skills registry** — skills live in one dedicated repo; agentbrew registers it, not mirrors it
- **Telemetry with content, or without a yes** — since 2026-11-09 agentbrew sends anonymous performance numbers (`agentbrew telemetry`), because numbers from all installs feed a speed dashboard (private to the maintainer) and a regression gate. It is asked at install; on only after you say yes (Enter counts as yes). The question is loud: it shows one example event and the privacy promise. It is asked only when a project key is present. It sends only allow-listed fields, and never with `agentbrew telemetry off`, `--no-telemetry`, `AGENTBREW_TELEMETRY=0`, `DO_NOT_TRACK`, or `CI` set. This replaces the 2026-10-26 owner-key opt-in decision. The weekly aggregate share (`agentbrew metrics share`) stays opt-in; leaderboards belong to skills.sh
- **Bi-directional sync** — agentbrew is one-way (Agentfile → agent configs)
- **A daemon separate from the OS scheduler** — auto-repair uses launchd / systemd / Windows Task Scheduler

## Non-goals

The frontmatter lists them as NG1 to NG4; the "Not building" list below gives
the full boundaries.

- Not a per-agent config UI (NG1), and not a skill author or host (NG2).
- No bespoke support for excluded agents (NG3) and no new work for frozen ones (NG4).
- No telemetry with content, and none without a yes. Anonymous performance numbers are asked at install; on only after you say yes (Enter counts as yes). Decided 2026-11-09: numbers from all installs feed a speed dashboard (private to the maintainer) and a regression gate. They never hold content, paths, or names, and `agentbrew telemetry off` or `DO_NOT_TRACK=1` stops them.
- No content hosting, registry, IDE extension, framework, or daemon of its own.

## Coexistence with other tools

Users can safely run agentbrew alongside other agent-config managers. The coexistence contract is that each tool owns its own managed-section markers and never touches content inside another tool's markers.

- **[Caliber](https://github.com/caliber-ai-org/ai-setup)** — writes `<!-- caliber:managed:X -->` sections into `CLAUDE.md` and similar files. Agentbrew writes `<!-- agentbrew:start -->` / `<!-- agentbrew:end -->` sections. The two marker conventions are disjoint and section-scoped. Running both tools in the same repo is safe as long as neither overwrites the other's managed sections. Agentbrew MUST never modify content inside a `<!-- caliber:managed:* -->` block — `src/sync/marker-utils.ts` searches for agentbrew's literal start/end strings, so Caliber markers are invisible to it. Regression test: `src/sync/marker-utils.test.ts` covers the isolation.
- **[Bridle](https://github.com/neiii/bridle)** — does whole-harness profile switching for 7 harnesses (Claude Code, Amp, Copilot CLI, Crush, Droid, Goose, OpenCode). Agentbrew syncs skills / MCP / rules across every supported agent. If a user uses both, they should set Bridle's "active" profile to a shape agentbrew maintains; Bridle's profile switches then re-copy agentbrew's content into place. No conflict because the two tools target different surfaces — Bridle switches whole-harness profiles, agentbrew updates individual skill / MCP / rule entries.
- **Settings.json hooks** — both tools register hooks with namespaced command names (`agentbrew-*` vs `caliber-*` / `bridle-*`), so hooks from different tools don't collide in the same `settings.json`.

The inverse contract is true too: other tools MUST never modify content inside agentbrew's `<!-- agentbrew:start -->` / `<!-- agentbrew:end -->` markers. We document that expectation in every README instead of enforcing it (the ecosystem is too small to warrant lockfile-style enforcement). The proposed shared marker format and ownership rules are in [`docs/specs/managed-section-markers.md`](docs/specs/managed-section-markers.md).

## Pattern conformance index

Each load-bearing artifact names the published pattern it follows. A new artifact that follows a pattern adds a row in the same PR. A deviation from the pattern is declared in the row, never left silent. Each listed `.ts` file names its pattern in a top-of-file `Pattern:` comment. `node scripts/check-rule-8-pattern-conformance.mjs` checks that every row points at a real file, uses a known conformance value, and matches the file's `Pattern:` comment. It runs in `npm run verify`.

| Artifact | Pattern | Source | Conformance | Notes |
|---|---|---|---|---|
| `src/catalog/source-checkout-lease.ts` | Scoped Locking | Schmidt et al. 2000, *Pattern-Oriented Software Architecture*, vol. 2 | partial | Async invocation scope acquires ordered leases; uncertain Git termination retains them. |
| `src/sync/pull-source-caches.ts` | Adapter | Gamma et al. 1994, *Design Patterns* | full | Adapts registered readers and verified MCP update results to source-pull outcomes. |
| `src/mcp/adapters.ts` | Adapter | Gamma et al. 1994, *Design Patterns* | full | `getAdapter()` picks one adapter per `mcpFormat`; each turns a server into one agent's config shape. |
| `src/sync/commands-delegate.ts` | Gateway | Fowler 2002, *Patterns of Enterprise Application Architecture* | full | One object wraps the `ai-rules` subprocess; callers never spawn it. |
| `src/core/transforms.ts` | Strategy | Gamma et al. 1994, *Design Patterns* | full | One command transform per agent, chosen by `commandTransform`. |
| `src/core/agents.ts` | Table-Driven Methods | McConnell 2004, *Code Complete* 2nd ed., ch. 18 | full | Agent support is data in `agents.yaml`; adding an agent is a YAML edit. |
| `src/core/state-manager.ts` | Repository | Fowler 2002, *Patterns of Enterprise Application Architecture*; Evans 2003, *Domain-Driven Design* | full | `StateIO` hides how `state.yaml` is read and written. |
| `src/core/context.ts` | Context Object | Alur, Crupi, Malks 2001, *Core J2EE Patterns* | full | Logger, state, and the shared manifest travel in one object through a sync. |
| `src/core/errors.ts` | Notification | Fowler 2004, "Replacing Throwing Exceptions with Notification in Validations" | full | `SyncErrorCollector` gathers module errors so one failing module does not stop the others. |
| `src/core/git-retry.ts` | Retry | Microsoft 2014, *Cloud Design Patterns*, "Retry" | full | Git network calls retry with backoff on transient failures. |
| `src/mcp/heal-cycle.ts` | MAPE-K control loop | Kephart and Chess 2003, "The Vision of Autonomic Computing" | partial | Monitor (probe), analyze (categorize), plan and execute (heal actions); the knowledge base is the health snapshot, not a shared model. |
| `src/mcp/probe.ts` | Health Endpoint Monitoring | Microsoft 2014, *Cloud Design Patterns* | partial | Active probe of stdio MCP servers (`initialize`, `tools/list`) instead of an HTTP health endpoint. |
| `src/mcp/quarantine.ts` | Circuit Breaker | Nygard 2007, *Release It!* | declared deviation | An endpoint that cannot be repaired is cut out of the fanout, but there is no timed half-open state; the owner lifts it. |
| `src/drift.ts` | Reconciliation loop | Burns et al. 2016, "Borg, Omega, and Kubernetes" | partial | Drift checks diff desired against actual; `sync` and `status --fix` act. The 30-minute LaunchAgent is the loop timer. |
| `src/agentfile.ts` | Declarative desired-state configuration | Burgess 1995, "A site configuration engine" (CFEngine) | full | The Agentfile states what each agent should have, not the steps. |
| `src/state-migrations.ts` | Evolutionary database design | Ambler and Sadalage 2006, *Refactoring Databases* | partial | One-time migrations for removed `state.yaml` fields; no version table, a schema version constant instead. |
| `src/ops.ts` | Memento | Gamma et al. 1994, *Design Patterns* | declared deviation | `snapshotAgentConfigs` saves whole files before a repair so `sync --rollback` can restore them; it stores files, not object state. |

## Decision framework

Every new feature or change answers these in order:

1. **Org-specific?** → Must live in an overlay repo.
2. **Breaks the generic path?** → Refactor until it doesn't.
3. **Existing tool does 80%+?** → Delegate; contribute the missing 20%; document in `docs/COMPETITION.md` if we must build.
4. **Simplest implementation?** → If not, simplify.
5. **Breaks an essential-core capability?** → If yes, keep; if no, it's a deletion candidate.
6. **Knob or default?** → Prefer default.
7. **New contributor understands in 5 minutes?** → If not, simplify.
8. **New command/flag?** → Every visible command solves a distinct user problem. Merge overlapping ones, hide advanced ones.

## Success metrics

Each measurable goal has a goal, a pivot, and an exact command in
[`metrics.md`](docs/metrics.md); `bash scripts/metrics.sh` prints them.

- A new engineer on a team with a company plugin goes from zero to fully configured in under 2 minutes
- `agentbrew plugin remove` leaves a fully functional generic tool
- A company plugin never touches `src/catalog.yaml` or generic shared code
- No-op `agentbrew sync` prints ≤5 lines and runs in under 2 seconds; repeat runs converge
- `agentbrew sync` alone reaches a clean state — no "next steps" footer, no manual `sync --only <module>` chaining
- `status --fix` is honest — "Fixed N" matches what actually disappears on re-run
- Every error message tells the user what to do next
- Codebase shrinks over time as upstream tools improve
- New contributor adds a catalog entry in under 10 minutes

## What comes next

People can only trust AI output that is measured. Work runs in this order.

### The floor, always first

| Must hold | Kind | Check | State (2026-12-22) |
|---|---|---|---|
| Checks on `main` are green, nightly macOS included | blocks | `gh run list --branch main --workflow "macOS nightly" --limit 3` | Red. The latest run failed in revamp shell tests; #2539 and #2544 fixed them after it, not yet shown by a nightly. Earlier runs missed macOS tools: #2534. |
| The privacy gate fails closed | blocks | `npx vitest run src/oss/no-internal-refs.test.ts` | Holds since #2562 closed #2560. |
| A sync changes no file you wrote | blocks | `npm run proof:user-files` | Not measured: #2573. |
| Each user story fails in 20% of runs or less | watched | `bash scripts/metrics.sh`, row `story_fail_rate` | Over for some stories on one machine. An exit 1 for findings, such as drift, counts as a failure: #2569. |
| Code with no user story is deleted | watched | `bash scripts/metrics.sh`, row `source_lines` | Over the [kill line](docs/metrics.md). First deletions: #2570. |

A row that blocks must hold before the AI quality track starts; the tasks of a
watched row come first in the queue but do not hold the track back.

First deletions: the `storybook-screenshot` command and the plugin lifecycle
observation code (after its open tasks close). #2570 gives their size. They
close only a small part of the gap. The quarterly review sets the next size
goal and decides on larger areas, starting with shared memory management,
which is outside [the essential core](#the-essential-core).

### The AI quality track, next in line

Do the built-in skills help, and does a change make them worse? When the rows that
block hold, this track comes before every other improvement.

- **Number:** pass rate on written eval cases with a skill, minus without it, in points.
- **Baseline:** not measured. Eval cases are checked for form, not run for a score.
- **Target, by 2027-06-30:** 60 cases scored; the grader agrees with a person at
  85% or more; no skill change lands with a lower score unnoticed.
- **Stop:** agreement under 75% after one rubric rewrite, or three runs that
  differ by more than 10 points. Then publish no score.
- **Size:** wrap an existing eval tool. No new visible command and no new subsystem.

### What stops

Until the rows that block hold and the track has a first score: new agents, new catalog
entries made only to widen coverage, more eval cases that nothing runs, and
harness or hook work that fixes no failure a user met.

## Kill criteria

If any trigger fires, open a keep-or-kill review in the next quarterly
dissolution review (`RECURRING.md`, `quarterly-dissolution-reeval`) and record
the decision here with its date. These triggers moved here from the
[skills CLI comparison](competition/vercel-skills-cli-vs-agentbrew.md#triggers-that-would-flip-the-decision-to-dissolve-now).

| Trigger | Status (checked 2026-10-18) |
|---|---|
| The skills CLI adds MCP or rules sync. | Not fired. |
| A multi-surface tool (Bridle, Caliber, or a new one) reaches 5K stars with drift detection and 20+ agent targets. | Not fired. |
| The skills CLI ships a config system for the whole CLI that grows into a multi-surface manifest. | Not fired: PR #937 closed; its successor #2348 syncs npm package skills only (2026-10-16). |
| Nobody can staff agentbrew maintenance, even half a person. | Not fired. |
| Non-test source grows past 30K lines without matching user-story gains. | **Fired.** Decision (in "Maintenance is the product" above since before the 2026-09-30 public release): keep, and shrink. On 2026-10-18 the source is still well past the line and growing, so the next quarterly review must confirm or reverse the decision. `bash scripts/metrics.sh` prints the line count. |
| A Node.js port of mcpm or ai-rules appears, so full delegation becomes possible. | Not fired. |

## Company plugins

agentbrew 1.0 replaced team overlays with signed company plugins ([#208](https://github.com/fyodoriv/agentbrew/issues/208)). A plugin is pinned by commit and tree hash, verified against an allowed-signers file shared with dotfiles, limited to the capabilities it declares, and rendered by the core with no plugin code running at install or sync. Company rules apply only in the repos the plugin includes. `agentbrew plugin remove` leaves the generic tool unchanged.

**Moat.** The defensible position is declarative YAML state + multi-surface sync + drift detection + auto-repair + the team overlay. No single competitor combines that full stack today.

