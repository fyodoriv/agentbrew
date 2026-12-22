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
| **MCP servers** | Servers in the `managedMcpServers` manifest that are no longer in state | Servers you added manually to agent configs |
| **Skills** | Symlinks pointing to known agentbrew source directories | User-created directories, user-created symlinks |
| **Commands** | Files tracked in the manifest (matching content hash) that are no longer in source. A command source folder (Agentfile `commands:`) that no longer exists is dropped from state with one warning, so its commands count as no longer in source. `agentbrew remove <label>` drops that source too. | Files you created or edited after deployment |
| **Agent definitions** | Files (or `name/AGENT.md` subdirs) tracked in the manifest whose content still matches the deployed hash and that are no longer in source | Files you edited after deployment: sync keeps them and prints a `keeping` warning |

## Safety mechanisms

- **Manifest tracking**: agentbrew records which MCP servers it deployed in `manifest.json → managedMcpServers[]`. Only these names are candidates for pruning.
- **Content hashes**: command files are tracked by content hash. If you edited a deployed file, the hash won't match and the file is treated as user-owned.
- **Source-aware symlinks**: `cleanSymlinks()` only removes symlinks whose targets point to known agentbrew source directories. Everything else is left alone.
- **Pre-sync snapshots**: every sync (including prune) creates a backup first. `agentbrew sync --rollback` restores if needed.

With `--no-prune`, sync only adds and updates — it never removes.

This also covers the MCP fan-out's two removal paths outside the per-client diff. Without prune, sync keeps managed remote entries in stdio-only clients. It also keeps a stale bare entry in a bridge client, and that entry still reaches its server. With prune, both are removed and the bridge re-wires the server.

Command cleanup treats unchanged, hash-owned copies as outputs. Removing a declared source removes those copies from both primary hosts and the canonical mirror. Edited, untracked, unreadable, or symlinked leaves remain owner content. An empty command set still runs ownership-safe cleanup without invoking the external renderer.
