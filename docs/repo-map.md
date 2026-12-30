# Repo map — data flow, skill sources, ownership

This is reference detail for [`AGENTS.md`](../AGENTS.md). `AGENTS.md` keeps the
rules; this file keeps the diagrams and tables they point to.

## Repo layout

```
agentbrew/
├── src/                            # Node.js CLI (TypeScript)
│   ├── cli.ts                      # Command definitions (commander)
│   ├── commands/                   # CLI command registration (cli-mcp.ts, cli-infra.ts, etc.)
│   ├── catalog/                    # Catalog browse, install, search
│   ├── catalog.yaml                # Catalog data (skills, MCP servers, rule sets)
│   ├── sync/                       # Sync engines (mcp-sync, rules-sync, skills-sync, etc.)
│   ├── mcp/                        # MCP management (adapters, mcp-git, mcp-setup, mcp-status, mcp-validation, mcp-wizard, etc.)
│   ├── skills/                     # Skill tools (init-skill, validate, skill-versions, etc.)
│   ├── core/                       # Core infra (agents.yaml, context, env-sanitize, errors, hosts, logger, state-manager, transforms)
│   │   └── hosts.ts                # Host apps that run agents (Orca): env and file detection for status
│   ├── ui/                         # Terminal output icons (agentbrew has no UI)
│   ├── health.ts                   # Drift detection + auto-repair
│   ├── portable.ts                 # Config export/import as portable bundles
│   ├── settings.ts                 # The one settings table (`agentbrew config`)
│   ├── next-steps.ts               # Next: lines for bare `agentbrew`
│   ├── actions.ts                  # Action list from the CLI parser (`agentbrew actions --json`)
│   ├── types.ts                    # Core interfaces
│   └── *.test.ts                   # Unit tests (colocated)
├── templates/                      # Source templates
│   └── AGENTS.md                   # Shared instruction template (deployed to all agents)
├── skill-plugins/dev/              # Dev skills (deployed via symlinks) — see skill-plugins/dev/README.md
├── docs/                           # Vision, competition research, user stories, RFCs
├── commands/agentbrew.md           # /agentbrew, built in: sync deploys it (src/sync/builtin-commands.ts)
├── Agentfile.yaml                  # Repo-local MCP/skill/source manifest for agentbrew work
├── TASKS.md                        # Task queue
└── README.md
```

## Data Flow

`src/cli.ts` validates the selected modules and prepares the workspace merge.
`src/core/workspaces.ts` validates each repo declaration before writing the merge.
Sync merges the values read during discovery. Update uses the same workspace
validation before it decides which skills to protect. Status can still list readable repos.
The CLI calls `src/sync-snapshot.ts` before applying the Agentfile so a failed merge
keeps the previous rollback point. It passes `snapshotHandled` to the runner or pull so the
same sync cannot replace its rollback point. Direct calls to the runner
or update take their own snapshot.

Agent, command and skill sync deploy readable entries after a source error.
Each affected module skips pruning, keeps deployed copies from failed sources
and reports the failed paths after saving its work. An incomplete skill scan or
an unreadable command or agent folder limits that module to adding missing targets.
A recorded skill link can be recreated if the link itself is missing. A missing
source or a dangling link counts as absent. A dangling agent definition lets a
lower source supply the name and still protects the name from pruning. A link
loop counts as a read error.

Instruction sync reports failed agent, context and helper writes after trying
all targets. Quiet repair records these errors even when drift looks clear.
Separate owner instructions stay in place.

Command and rules sync finish the remaining targets before reporting failed
writes. The runner prints the failed paths and exits with status 1, including
in compact mode. Failed command writes do not count as updates.

The global Agentfile still controls `skillsOff` and declared MCP servers
under `--no-prune`. The runner disables removal of dropped entries separately.

Sync, pull and repair stop before deployment if they cannot back up a config
or a command or agent definition tracked in the manifest. For each unreadable
untracked definition, the snapshot skips the file, warns and continues.
Fix a required backup failure and retry. Rollback would use an older snapshot.
A preview or a first install with no existing configs needs no snapshot.

Agent and Codex command skill pruning requires a readable file that matches
the deployed hash. If a read fails during pruning, the engine keeps the item,
continues with the others and reports the path after saving successful work. Normal
updates can still refresh an unreadable file that agentbrew owns.

Pull passes the prune policy to command sync. Both the mirror and the deployed
copy must match their own recorded hash before removal. A pull preview
says that it does not list command removals.

The sync runner reports refused instruction merges with the file and line.
A failed module sets a nonzero exit status and suppresses the success summary.

When [local delivery history](observability.md#local-delivery-history) is enabled,
`src/sync-runner.ts` and `src/update.ts` share the rule, hook and skill
engines in `src/sync/delivery-engines.ts`. The recorder in
`src/measure/delivery-sync.ts` compares content hashes and appends changes
to the private history. `src/measure/delivery-pr.ts` imports merged PR facts.
`src/measure/delivery.ts` joins both by UTC week without using the event log.

`agentbrew sync --dry-run` previews each module without creating files or
folders. Command discovery skips a missing canonical folder and reads the
other sources. If a command file cannot be read, sync deploys readable commands
and keeps every copy of the failed name, even when another source supplies it.
It skips pruning copies, mirrors and native skills, saves successful writes
and reports the failed paths. Drift checks reserve the same failed names.
Only a real sync refreshes canonical mirrors.

Diagnostic scans report unreadable sources and continue with other folders.
The source reader warns once per missing path in each CLI invocation.
Status lists only known paths in `unreadable`. If the whole scan fails,
the list is empty and the error names the skill sources.
Cache repair skips a source when it cannot determine its full skill selection.

A module's fetched-source memo is not a new explicit pull result. Test both
  deployed cache bytes and recorded checkout SHA after an earlier same-process
  read. Never use remote HEAD as proof of the bytes deployed. MCP update callers
  must inspect its publication outcome, not a pre-existing process exit code.

Explicit pull uses invocation-owned source outcomes from `src/catalog/index-source.ts`.
`src/catalog/source-checkout-lease.ts` owns the cross-process checkout leases.
An invocation attempts to reserve its sorted key set before starting work.
Explicit pull skips a key that stays busy after a bounded wait. Async local
permission names exact canonical paths and a matching active token. It is cleared
before release, so a queued callback cannot inherit permission from a finished
invocation. A conservative folded collision key can serialize case-distinct paths
on a case-sensitive volume; it never grants path or origin identity.

Managed source clone, pull, pin, prefetch and realignment paths all use this
boundary. The legacy MCP cache helper participates when called. Private MCP
candidate directories and their publication namespace keep their existing policy.
Ordinary APIs still return mutable paths. Explicit update retains the lease through
its skill copy and lock receipt, then releases before later engine deployment.
Mocked Git/filesystem unit suites mock the lease boundary; real ownership and
process controls remain separate. Restore stubbed Git environment values in
afterEach so an early assertion cannot hide the repository tree check.

Unknown Git termination retains the affected checkout lease. Explicit pull
discards receipts for that checkout and its aliases and keeps the last saved
index and revision. Healthy worker groups still supply receipts. All groups
settle before any other invocation-owned lease is released.

Only accepted clean checkout HEADs supply revision receipts. Ordinary source reads
retain their process memo; that memo cannot suppress an explicit pull.
`src/sync/pull-source-caches.ts` traces registered local artifact paths to their
Git roots and reports ownership skips. Git-installed MCP branches retain their
existing candidate build and verified publication route. Exact local artifact
paths into previous runtimes are reported and never silently redirected.

```
agentbrew state                     sync engine                     target
───────────────                     ───────────                     ──────
state.yaml (mcpServers)          →  mcp-sync.ts                  →  Native MCP writes for `AGENTBREW_ONLY_MCP_AGENTS`
                                                                      (paths pinned in src/sync/mcp-sync-carveout-matrix.test.ts,
                                                                      e.g. ~/.openhands/mcp.json, ~/.kimi-code/mcp.json,
                                                                      ~/.kiro/settings/mcp.json,
                                                                      ~/.config/opencode/opencode.json); intersection clients
                                                                      in `MCP_INTERSECTION_AGENTS` delegate to `mcpm install` +
                                                                      `mcpm client edit` via mcp-delegate.ts. The bridge is
                                                                      skipped while its inputs match the manifest's
                                                                      `mcpmBridgeFingerprint` (mcpm-bridge-fingerprint.ts).
                                                                      agents.yaml
                                                                      `mcpPermissionsConfig` also writes permissions.allow
                                                                      for Claude Code. Pruning uses managedMcpServers
                                                                      from the previous manifest to preserve untracked grants.
                                                                      Quarantine alone permits a wrapper check but does
                                                                      not put a server on the managed list.
                                                                      An entry hash alone cannot authorize grant removal.
                                                                      Removal checks the server and wrapper grants separately.
                                                                      Sync checks permissions after wrapper cleanup. It treats
                                                                      the wrapper grant as managed with its bare server name.
                                                                      Sync and removal lock the permissions file before reading
                                                                      the allow list and hold the lock through the write.
                                                                      Remove, sync prune and handover use mayRemoveMcpEntry
                                                                      in mcp-ownership.ts under the JSON, TOML or Goose YAML
                                                                      writer lock. The current entry must match its saved hash
                                                                      or, without a hash, the complete expected entry.
                                                                      Removal uses lazyCatalogLaunches just like sync.
                                                                      Old launch receipts can authorize updates only.
                                                                      JSON and Codex TOML writes compare each target under
                                                                      the lock with its value when sync planned the write.
                                                                      A concurrent edit stops the write and keeps the edit.
                                                                      Each app records the hash of the entry it wrote.
                                                                      Placeholder, CA, GitHub launcher and memory repairs
                                                                      update that hash after a successful write. Removal
                                                                      checks a recorded native entry if its file still
                                                                      exists, even if detection or mcpm availability
                                                                      changed. Explicit app exclusions still apply.
                                                                      Cleanup removes obsolete wrappers before CA repair.
                                                                      A project using a wrapper keeps its existing grant.
                                                                      Project paths have separate scopes. A project warning
                                                                      leaves a top-level record alone. A refused write keeps
                                                                      the previous hash. Wrapper checks include the settings
                                                                      of blocked and quarantined servers.
                                                                      Sync, removal and handover leave other clients alone.
                                                                      The definition stays in mcpm. Run `mcpm uninstall <name>` when no app uses it.
                                                                      Post-sync endpoint and mcpm cleanup also use
                                                                      managedMcpServers and honor `--no-prune`.
Agentfile rules                  →  agentfile-apply.ts           →  Merge and cleanup use the same whole-rule check in
                                                                      rules-hygiene.ts. Only the first copy ships.
                                                                      Replay unchanged Agentfiles in block order only when
                                                                      a merge or cleanup changes the shared rules. A sync
                                                                      with no such change skips replay. Skip missing sources
                                                                      and hand-edited blocks.
                                                                      If a handwritten copy hides a managed rule, deleting
                                                                      that copy restores the rule on the next replay while
                                                                      its unchanged source still declares it. Older versions
                                                                      kept the old hash when they hid a rule. Replay treats
                                                                      that like a block you deleted yourself. To restore it,
                                                                      remove the handwritten copy and run `agentbrew sync`
                                                                      in the repo that declares the rule. To drop a rule
                                                                      for good, remove it from each source Agentfile or
                                                                      referenced rules file and sync those sources.
shared-rules.md                  →  rules-sync.ts                →  Managed section written by agentbrew. Agents in
                                                                      `HEADED_RULE_AGENTS` (native-rules.ts) get a heading.
                                                                      Status checks the same writer.
~/.config/agentbrew/commands/    →  command-sync.ts              →  Source text written by agentbrew, through each
                                                                      detected agent's transform
installed skills + opt-in dirs  →  skills-sync.ts               →  ~/.*/skills/* (symlinks — skip excluded and readsFrom agents)
plain skill sync                →  update.ts                   → keep later remote owners without fetching skipped sources
tracked URL skills              →  skills-sync.ts               →  preview from cache, then prepare installed copies before replacing links
                                                                      A failed copy keeps its links. Sync continues and reports the failed path.
                                                                      A matching managed link counts as deployed on repeat sync.
re-added URL source             →  add-source.ts                →  recover linked selections when registered files match the installed copy
source name clashes             →  status.ts                    →  compare installed files with disputed sources before reporting the owner
source cache refresh            →  skills/copy-skill-directory.ts → hidden staging and rename with rollback
install <name> --refresh        →  skills/targeted-refresh.ts  →  verified staged directory exchange (no sync)
                                 →  repair.ts                    →  Failed skill destinations in the repair summary
~/.config/agentbrew/agents/      →  agents-sync.ts               →  ~/.claude/agents/*.md, ~/.codex/agents/*.md, etc.
templates/AGENTS.md              →  instructions-sync.ts         →  ~/.claude/CLAUDE.md, ~/.augment/guidelines.md, etc.
  (aider: aider-read.ts)                                             ~/.aider.conf.yml read: (adds AGENTS.md + aiderReadSkills)
templates/scripts/* +            →  helper-scripts.ts            →  ~/.config/agentbrew/scripts/* (only missing or
  scripts/stuck-watch-precheck.mjs                                    agentbrew-written files)
Agentfile hooks                  →  hooks-sync.ts                →  ~/.claude/settings.json (hooks key)
  (hooks/native-pins.ts)                                              sync checks resolved sources before deploy, doctor checks deployed scripts
  (hooks/native-entry.ts)                                             deployed scripts and direct dotfiles hooks use agentbrew-hook when supported
                                                                      when the binary is on PATH (Claude Code only)
agent-perf.mjs statusline        →  statusline-sync.ts           →  ~/.claude/settings.json (statusLine; only absent or
  (called from hooks-sync.ts)                                         agentbrew-written values)
Agentfile defaultModel/Effort    →  model-sync.ts                →  ~/.claude/settings.json (model, effortLevel),
                                                                      ~/.codex/config.toml (model, model_reasoning_effort).
Orca app-support folder          →  sandbox-sync.ts              →  ~/.claude/settings.json (sandbox.network.allowUnixSockets;
  (called from hooks-sync.ts)                                         add-only, macOS, when Orca is installed)
```

`src/sync/marker-utils.ts` skips marker examples inside backtick or tilde
code fences that close, including indented fences and fences that start
on a list item. With no markers, sync appends a section even if a fence
is open. An open fence does not hide a single ordered marker pair.
Shared rules can contain an open fence, but line-start marker examples
must sit inside a closed fence.
Use the same character and at least the opening length to close it.

If an older sync copied the end of a section, sync can report an unclosed
fence or a repeated marker with the file and line. It leaves the file unchanged.
Back up the file, compare the copies, and keep any personal edits. Close open
fences and leave one real marker pair outside examples before syncing again.

These modules write `~/.claude/settings.json` through `src/core/json-text-edit.ts`.
It edits only the values that changed, so the person's own text keeps its exact bytes
(escapes such as `\u000a`, one-line arrays, CRLF line ends).

Hook sync passes the state's undetected agent names to the board installer
and sandbox discovery. This keeps Agentfile exclusions in effect for both.

After a script deployment error, hook sync keeps an installed script or
omits its registration and reports the missing file.

If a hook settings write fails, `agentbrew sync` records an error that names the
file and exits with code 1. Other hook targets can still sync. The failed target
keeps its previous managed hook keys and IDs so a retry can remove stale hooks.

Agentfile exclusions and the prior detection result stay in the agent’s state entry until the last owner removes its exclusion or sync detects its deleted Agentfile. Hooks and exclusions share the Agentfile lifetime check. Concurrent saves merge owner additions and removals under the state lock. The command deployment summary skips the same agents as its writer. Skills sync checks explicit exclusions separately from folder discovery for a custom `CODEX_HOME`.

The Goose placeholder sweep and simple extension removals edit the original YAML and check the parsed result before writing. The sweep leaves the file intact if it cannot preserve the other settings. For structural changes that need a rewrite, the Goose writer warns when comments are lost.

### Deploy records

`src/manifest.ts` owns `~/.config/agentbrew/manifest.json`. Two syncs can overlap.
A save therefore applies only what its run changed, on top of the file on disk,
under the lock file `manifest.json.agentbrew.lock`. A removal stays removed.
When both runs wrote one file, the hash that matches the file wins. The kernel
frees the lock when a process dies. A save that finds the lock busy waits twice,
then reports an error and writes nothing. With no lock tool the save still runs.
A damaged manifest stops the save with a `ConfigError` and stays unchanged.

### MCP format limits

The Goose YAML adapter reads and removes entries. Sync recommends mcpm for servers
that mcpm can install. Servers with variable references need direct setup,
so sync reports the Goose limitation even when mcpm is installed.
Native Claude Desktop writes accept stdio only. Codex in
Orca rejects the same unsupported variable references as terminal Codex.
Sync groups skipped server names by client and reason. When both Codex
targets skip the same servers, they share a warning.

Codex imports keep forwarded environment names as variable references.
OpenCode uses `{env:NAME}` for the executable, arguments and environment.

### On-demand MCP servers

For a pinned `npx -y` entry, set `lazyBin` to the package executable
(for Playwright, `playwright-mcp`). Only opt in servers whose discovery
data is safe to reuse across workspaces. Sync applies catalog pins, then
matches the name, command and arguments before writing any agent config.
Claude Code, Codex and the other targets share the same launch decision.
State keeps the portable command. A different command, a URL, or a missing
or older native binary keeps the original launch.

See [the native starter](hook-protocol.md#native-entry-point) for cache and
startup behavior. To disable this for an entry, remove `lazyBin` and sync.

### Deterministic hooks

`hooks/manifest.ts` keeps [deploy-only hooks](hook-protocol.md#machine-hook-overlay)
in the script list for deployment and pruning. It excludes them from the
managed hooks that `hooks-sync.ts` writes to agents.

Before deployment, `hooks-sync.ts` calls `hooks/stale-runtime.ts` to compare
a standalone runtime's hook IDs and script contents with a local checkout.
The [stale runtime warning](hook-protocol.md#stale-runtime-warning) gives
a shell-quoted repair command and a countable `[stale-runtime]` marker.

Hook definitions live in `hooks/manifest.yaml`; executable checks live in `hooks/checks/`. The runtime contract is documented in [`docs/hook-protocol.md`](hook-protocol.md). When adding a hook, add a shell fixture next to it when the behavior is deterministic and register the script in the manifest.

`gh-pr-skill-requires-evals` checks new skill PRs for `evals/evals.json` plus `## Skill eval results` and `## How to run these tests yourself`. If the hook refuses the body, correct the body file and run the PR step separately after setup succeeds. Existing skill edits without eval changes warn only. Emergency bypass is `HOOK_BYPASS_GH_PR_SKILL_REQUIRES_EVALS=1`. File a follow-up task when using it.

`RECURRING.md` is a sibling of `TASKS.md` at the repo root holding calendar-driven work (quarterly reviews, weekly competitor sweeps). Tasks with a `**Cadence**:` field live there, not in `TASKS.md`; the next-task workflow consults both files but skips a recurring task until its cadence window opens. The validator in `src/docs/tasks-md-output-cadence.test.ts` enforces the split.

### Agentfile

`Agentfile.yaml` is the repo-local manifest for working on agentbrew itself. It declares the MCP servers, catalog skills, and local `skill-plugins/dev` source this codebase expects agents to have. Project Agentfiles are additive: applying this file may add repo-specific tools to state, but the global Agentfile (`~/.config/agentbrew/Agentfile.yaml`) remains the portable machine-wide source of truth and generated per-agent config under `~/.*/` stays output-only.

`agentfile-apply.ts` checks the machine's `declinedMcpServers` before merging
MCP entries. A removed `playwright` catalog shorthand stays off even when
an authoritative manifest restores it. Filtering before resolution keeps any
custom definition alongside that shorthand. Explicit installation clears the removal.

`agentfile-edit.ts` is the one writer for commands. It locks the Agentfile,
changes only the lines of one key, and keeps the other bytes. `init` and
`init --from-state` write a whole new file under the same lock. The catalog pin
sweep and the playwright `--isolated` sweep use the MCP ownership record, so
they leave a person's own entries. Lint and drift use the same check before
reporting either repair. They report an entry when its saved record matches
or its launch matches the one in state. Project entries belong to the person.
Both sweeps skip them.

Run `npm run dev -- lint` after editing it to validate syntax and catalog shorthands. Use `agentbrew sync --dry-run --agentfile ./Agentfile.yaml` to preview state/skill changes without mutating `state.yaml`, then run `agentbrew sync --agentfile ./Agentfile.yaml` when you intentionally want those repo-local tools deployed. Use [`docs/agent-guide-baseline.md`](agent-guide-baseline.md) when refreshing agent-tool repo guides so Agentfile lifecycle, source ownership, task policy, and verification stay structurally aligned without copy/paste drift.

### Skill Sources

After link deployment, `skills-sync.ts` queries Codex `skills/list` in a temporary
directory. `codex-discovery.ts` copies discovery metadata and maps file switches
to the copies. Lookup checks the installed paths after discovery.
`codex-skill-budget.ts` ranks the combined inventory for each Codex
configuration. `codex-skill-inventory.ts` writes the finder and config entries.
The doctor measures the rendered prompt separately in `measure/codex-skills.ts`.

Removing a Git source stops tracking it and leaves its cache and installed links in place. When you add the source again, agentbrew selects skills that agent folders already link by name into that cache. This keeps the links through the next sync. Links to other folders do not count.

Skills are collected from installed source selections plus opt-in `skillSourceDirs` in `state.yaml`. A tracked source in `state.sources` is an index of available skills; only names listed in that source's `skillsInstalled` are symlinked during `agentbrew sync`. Legacy/manual `skillSourceDirs` outside tracked source paths remain explicit opt-in directories and deploy every skill they contain. A `skillSourceDirs` path inside the source cache (`~/.cache/agentbrew/sources/`) that no tracked source owns gets a `state.yaml` warning on load, because it would silently deploy every skill in that cache. The field keeps its name: renaming it would force a state migration for no behavior gain.

Sync compares skill names without regard to case. The first-ranked source
keeps its spelling, and sync reports a warning for each case-only clash.

An incomplete skill scan protects recorded links and skips directory cleanup
and the final sweep of broken links. It still checks the Codex skill budget
without writing settings or installing the finder.
Skill sync counts failed links and target directory setup failures. The sync
runner records one error for the skills module after it attempts all targets.

To add a new skill source, edit `~/.config/agentbrew/state.yaml`:

```yaml
skillSourceDirs:
  - label: my-project
    path: /path/to/my-project/skill-plugins/dev
```

For read-only link checks, `managedSkillLinks` reports a damaged plugin lock
and uses the remaining sources for that scan. Sync still requires a readable lock.

Sync records the destination and source of each skill link it creates. If the source moves, sync replaces a link that still points to its recorded source. For older installs without a record, sync recognizes built-in links ending in `skill-plugins/dev/<skill-name>`.

Then run `agentbrew sync`. The source repo owns the skill files — agentbrew just creates symlinks. **Always edit skills in the source repo, not in `~/.*/skills/`.** The source repo may have change propagation rules (e.g., the tasks.md repo requires updating all agent variants in the same commit). `.devin/skills/` paths may appear in legacy setups but are not a recommended location — shared skills belong in a tracked repo directory.

## Ownership Boundary

| Target path | Owner | Notes |
|-------------|-------|-------|
| `~/.claude/` | **agentbrew** | CLAUDE.md, commands/, agents/ (shared by claude-code + claude-desktop Cowork) |
| `~/.augment/` | **agentbrew** | guidelines.md |
| `~/.codex/` | **agentbrew** | AGENTS.md, config.toml, agents/ |
| `~/.config/opencode/` | **agentbrew** | skills/, commands/, opencode.json |
| `~/.config/goose/` | **agentbrew** | skills/, config.yaml, AGENTS.md |
| `~/.config/amp/` | **agentbrew** | skills/, settings.json, AGENTS.md |
| `~/.kiro/` | **agentbrew** | skills/, settings/mcp.json |
| `~/.cline/` | **agentbrew** | skills/, AGENTS.md (MCP via VS Code extension config) |
| `~/.roo/` | **agentbrew** | skills/, AGENTS.md (MCP via VS Code extension config) |
| `~/.firebender/` | **agentbrew** | skills/, AGENTS.md |
| `~/.kilocode/` | **agentbrew** | skills/, AGENTS.md |
| `~/.gemini/` | **agentbrew** | commands/ |
| `~/.copilot/` | **agentbrew** | skills/, AGENTS.md |
| `~/Library/.../Claude/` | **agentbrew** | claude_desktop_config.json (mcpServers key only; Cowork reads rules/commands/agents from `~/.claude/`) |
| `~/Library/Application Support/Code/User/mcp.json` (macOS), `~/.config/Code/User/mcp.json` (Linux) | **agentbrew** | MCP servers for the default VS Code profile under `servers` |
| `~/Library/.../TeamDesktopApp/` | **agentbrew** | skills/, mcp-config.json |
| `~/.config/agentbrew/` | **agentbrew** | state.yaml, shared rules, commands, backups, manifest |

Agentbrew sync leaves VS Code's `settings.json` untouched. In VS Code, open
**Chat: Open Customizations** and select **MCP Servers** to see the synced
servers. [VS Code MCP configuration](https://code.visualstudio.com/docs/agents/reference/mcp-configuration#editor-forwarding-to-copilot)

**Rule**: Never have both repos write to the same target path.

## Claude marketplace ownership

`src/plugins/claude-native.ts` builds the full marketplace.
`src/plugins/claude-native-selected.ts` checks signed inputs and output
receipts before a scoped repair. Hooks own declared hook groups and
scripts. Rules own the generated SessionStart handler in the same JSON
file. MCP owns server entries and launchers. The index and plugin
metadata identify the shared source. A selected repair must leave
activation settings and unrelated files alone.

`src/plugins/agent-copies.ts` refreshes the copy that Claude Code installed
after `plugin update` and `plugin rollback`, or reports it as stale.

## Codex native output

MCP, rules, and skills sync also use existing Orca directories on macOS.
`src/sync/orca-codex-homes.ts` finds `codex-runtime-home/home` and
`codex-accounts/<id>/home` under `~/Library/Application Support/orca/`.
Terminal panes read the synced MCP entries. Orca's native chat uses its
thread overrides. Sync skips a stdio entry only if Orca's bot tool list
defines a URL tool with the same name.
`agentbrew status` and its health views read `mcp-servers/.orca/bot-tools.json`
under the detected Orca data directory. They compare server names with
entries eligible for sync to the existing Orca Codex homes. The check
excludes quarantined servers and stdio entries that would hide Orca URL
tools. The human-readable views name overlaps, and `agentbrew status --ci`
gives the verification count.
The MCP writer edits changed server definitions in both Orca and terminal
Codex `config.toml` files. Comments and settings outside those definitions
keep their original bytes. The catalog pin sweep edits the package string
in place, including for `npm --loglevel=warn exec --`. It keeps comments,
array layout, and other launch arguments. A remote entry update keeps hand-set
headers and bearer settings on the same endpoint. Managed headers take
precedence for names they specify. The other post-sync sweeps use formats
other than Codex TOML. Rules update the managed section in
`AGENTS.md`. The deployment manifest records the skill links agentbrew adds.
Both Codex targets connect to managed memory over loopback HTTP with the
same optional startup policy and timeouts. Terminal Codex bypasses mcpm for
this server so the native limits apply. If `mcpm_memory` is disabled or has
tool restrictions, sync keeps the wrapper. Sync removes a duplicate native
`memory` entry when its settings match agentbrew's. Sync keeps customized
native entries and warns.

Command sync and drift checks share the list of sources allowed to write
command copies. A changed or untracked copy that differs from its winning
source appears as `commands-merge`. Repair leaves it for the owner.

The `orca-bundled` catalog source delegates to the local Orca CLI through
`src/catalog/orca-skills.ts`. Orca owns those skill folders and links.
Skills sync asks Orca to update existing copies. Git source pulls and
Agentbrew's link manifest do not manage them.

Commands deploy as explicit native `agentbrew-command-<name>` skills under
`~/.codex/skills/`; legacy clients also get `~/.codex/prompts/*.md`. The prompt transform keeps `description`, `argument-hint`, `$ARGUMENTS`,
and positional placeholders. It removes Claude-only frontmatter. A command whose
frontmatter is not valid YAML is skipped for Codex only: the other commands and
agents sync, and `sync` ends with an error that names the file. Gemini reads
YAML descriptions with LF or CRLF line endings and keeps its text fallback
for invalid YAML. Codex custom
agents deploy to `~/.codex/agents/*.toml`, with `name`, `description`, and
`developer_instructions`. Model and tool frontmatter are not portable; the
agent inherits Codex's model and permissions.

Hook ownership stays per target in the deployment manifest. Sync merges Codex
hooks with user entries, including endpoint hooks, and preserves top-level
metadata. It does not grant hook trust. [Codex support](support-matrix.md)
lists the verified limits and user review step.


Continuous sync watches registered source folders as well as configuration;
watch-instance roots refresh when state registration changes. Generated sync
bookkeeping cannot schedule another sync. See the [host contracts](support-matrix.md#continuous-repair-and-workflow-acceptance).

## Review merged worktrees

Run `bash scripts/prune-merged-worktrees.sh` from an Agentbrew checkout to
preview the checkout inventory. It compares the local `origin/main` with
the remote and keeps a worktree when it cannot prove a merge or classify its
files. A verified GitHub squash merge also qualifies. Run the same command
with `--yes` to remove eligible worktrees. Git's normal removal checks still
apply. Archive Codex worktrees in Codex.
