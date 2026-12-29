# Export & Import

[Shared host acceptance](README.md#shared-host-acceptance) applies to this story and its regression tests.

> I want to move my servers and rules to a new machine or share them with a colleague who doesn't use git.

**Metric**: `story_fail_rate` for US19 in [`metrics.md`](../metrics.md): failed `export` runs.

**E2E**: [`us19-us20-portable-and-agents.test.ts`](../../real-e2e/scenarios/us19-us20-portable-and-agents.test.ts)

```bash
agentbrew export -o my-setup.yaml           # export portable configuration
agentbrew import --bundle my-setup.yaml      # import on another machine (merges by default)
agentbrew import --bundle my-setup.yaml --replace  # overwrite matching servers, rules and commands
```

## What's included in a bundle

| Content | Exported? | Notes |
|---------|-----------|-------|
| **MCP servers** | Yes | Name, command, arguments, environment values, URL and headers |
| **Sources** | Yes | URLs and types (GitHub, local, URL) |
| **Skill source directories** | Yes | Paths and labels only |
| **Machine settings** | No | Set `claudePermissions` separately on each machine |
| **Rules** | Yes | Shared rules content |
| **Commands** | Yes | Markdown files from the commands directory |
| **Credentials** | Use references | Set each `${VAR}` on the target machine |

Export stops before writing YAML or printing JSON if it detects a literal secret.
Replace the value with a `${VAR}` reference and try again. Review the whole bundle
before sharing it. The detector can miss secrets, especially in rules and commands.
For a match in shared rules or a command, the error gives the file and line.
In shell commands and fenced shell or settings examples, a bare value with
one dot can be a credential. Label code fences with the programming language
so the check can recognize property access.
Local sources and skill directories under your home directory use `~` in the bundle.
Import expands `~` on the target and saves the full path so adding the folder again updates the same source.
The Agentfile keeps the portable `~` spelling for local sources under your home directory.
It skips missing folders and source URLs with detected credentials, including in older bundles.

## Merge vs. replace

By default, import **merges** — existing items on the target machine are preserved, and new items from the bundle are added. Duplicates (same server name, same source URL) are skipped.

If a global Agentfile exists, import lists new managed servers there so sync keeps them.
Servers discovered in agents and servers with detected secrets from old bundles stay in local state.
Import does not create an Agentfile.
If the Agentfile lists sources, import adds new sources to that list.
When a replacement contains a detected secret, import removes the old server
entry from the Agentfile so sync keeps the replacement in local state.

`--replace` overwrites matching servers, shared rules and commands. It keeps unrelated items and skips duplicate sources.

**Before import**, run `agentbrew config set claudePermissions keep` on the target
if you want to keep Claude Code permission prompts. Import runs sync, which
turns off prompts by default. The bundle leaves out this setting even with `--replace`.

```bash
agentbrew import --bundle my-setup.yaml              # merge: keep existing, add new
agentbrew import --bundle my-setup.yaml --replace     # overwrite matching servers, rules and commands
agentbrew import --bundle my-setup.yaml --dry-run     # preview without writing files
```

## Import from agent configs

Separate from bundles, you can also import MCP servers that were added manually to a single agent:

```bash
agentbrew import                    # scan all agents, import user-added servers
agentbrew import --from kiro        # import only from Kiro
```

This discovers servers in agent configs that agentbrew doesn't know about and adds them to state — so the next sync deploys them everywhere.

## When to use

- **New machine setup**: export on the old machine, import on the new one
- **Team onboarding without git**: share a `.yaml` file instead of setting up a team config repo
- **Partial backup**: save machine settings separately
- **Config review**: export to inspect exactly what's registered
