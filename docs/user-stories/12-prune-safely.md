# Prune Safely

[Shared host acceptance](README.md#shared-host-acceptance) applies to this story and its regression tests.

> Pruning is **on by default** — every sync automatically removes stale managed entries. Use `--no-prune` to opt out.

**Metric**: `story_fail_rate` for US12 in [`metrics.md`](../metrics.md): failed `remove` runs; pruning inside sync shows in `sync_fail_rate`.

**E2E**: [`us11-us12-discover-import-and-prune.test.ts`](../../real-e2e/scenarios/us11-us12-discover-import-and-prune.test.ts)

```bash
agentbrew sync              # syncs AND prunes stale entries (default)
agentbrew sync --no-prune   # sync without removing anything
```

## How it works

Prune only removes entries that agentbrew previously created. User-created content is never touched.

| Content | What gets pruned | What's preserved |
|---------|-----------------|-----------------|
| **MCP servers** | Entries that agentbrew wrote in that app, whose server is no longer in state | Entries you wrote or edited, also under a name agentbrew manages |
| **Skills** | Symlinks pointing to known agentbrew source directories, working or broken, and recorded links | User-created directories, user-created symlinks, also broken ones |
| **Hooks** | Hooks agentbrew recorded for that agent, or that run from its deploy folder | Your own hooks, also on the first sync of an agent |
| **`memory` MCP server** | The entry `memory enable` wrote | Your own `memory` server: `memory disable` puts it back |
| **Commands** | Files tracked in the manifest (matching content hash) that are no longer in source. A command source folder (Agentfile `commands:`) that no longer exists is dropped from state with one warning, so its commands count as no longer in source. `agentbrew remove <label>` drops that source too. | Files you created or edited after deployment |
| **Agent definitions** | Files (or `name/AGENT.md` subdirs) tracked in the manifest whose content still matches the deployed hash and that are no longer in source | Files you edited after deployment: sync keeps them and prints a `keeping` warning |

## Safety mechanisms

- **Manifest tracking**: agentbrew records which MCP servers it deployed in `manifest.json → managedMcpServers[]`. Only these names are candidates for pruning.
- **MCP entries per app**: `manifest.json → mcpEntryOwners` saves a hash of each entry agentbrew wrote in each app. Sync changes or removes an entry only when its hash still matches. It keeps any other entry and names it once per sync. To give the name to agentbrew, rename or delete your entry, then run `agentbrew sync`. An entry that holds nothing beyond what sync would write is taken over silently. A manifest from before the record proves nothing: only such entries are taken over.
- **Content hashes**: command files are tracked by content hash. If you edited a deployed file, the hash won't match and the file is treated as user-owned.
- **Source-aware symlinks**: sync removes a link only when its target is in a known agentbrew source folder, or when agentbrew recorded it. A broken link outside those folders stays, for example one to a drive that is not connected. Each sync names such links in one warning line.
- **Records per agent**: hook ownership is recorded for each agent. Only a manifest from before these records uses the general list, and only for Claude Code.
- **Your `memory` server**: the shared memory entry has the name `memory`. If you have a server with that name, `memory enable` and sync keep a copy of it. `agentbrew memory disable` puts the copy back, unless you added a server with that name again.
- **Pre-sync snapshots**: every sync (including prune) creates a backup first. `agentbrew sync --rollback` restores if needed.

With `--no-prune`, sync only adds and updates — it never removes.

This also covers the MCP fan-out's two removal paths outside the per-client diff. Without prune, sync keeps managed remote entries in stdio-only clients. It also keeps a stale bare entry in a bridge client, and that entry still reaches its server. With prune, both are removed and the bridge re-wires the server.

When you drop a command source, `agentbrew sync --pull` also removes unchanged
copies from the agents, the canonical mirror and Codex command skills.
Use `--no-prune` to keep them. If a command file is unreadable, pull keeps its
copies and updates other readable commands. Pull reports the source path and
exits with a failure. Restore read access and retry the pull.

Edited, untracked, unreadable, or symlinked leaves remain owner content. An empty command set still runs ownership-safe cleanup without invoking the external renderer.
