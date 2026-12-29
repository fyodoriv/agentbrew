# Rollback

[Shared host acceptance](README.md#shared-host-acceptance) applies to this story and its regression tests.

> Something went wrong after `agentbrew sync` — an agent stopped working, my rules got truncated, my MCP servers are missing. I undo the last sync in one command.

**Metric**: `story_fail_rate` for US26 in [`metrics.md`](../metrics.md): failed `sync --rollback` runs.

**E2E**: [`us26-rollback.test.ts`](../../real-e2e/scenarios/us26-rollback.test.ts)

```bash
agentbrew sync --rollback        # restore every agent's config from the pre-sync snapshot
```

## How it works

A real sync, `sync --pull` included, saves existing agent config files after workspace
preparation succeeds and before it applies any Agentfile. Rollback restores the previous shared rules even
if the Agentfile changed them. The snapshot includes configs outside your home
directory set through `CLAUDE_CONFIG_DIR` or `XDG_CONFIG_HOME`. `--dry-run`
saves no snapshot. Use `agentbrew sync --rollback` to restore the latest
snapshot after a bad deployment.

Rollback ignores `--only`. If a module name is unknown, the CLI lists the
valid names and still restores the snapshot. The CLI rejects `--rollback`
and `--dry-run` together.

Sync, pull and automatic repair must save existing configs and any command or
agent definition tracked in the manifest before deployment. If that fails,
fix the reported problem and retry. Do not roll back a stopped update.
The latest snapshot could be from an earlier deployment.

The snapshot also includes readable personal commands and agent definitions.
If it cannot copy an untracked file, it names that file and continues.

### Files in a snapshot

| Files | Examples |
|------|----------|
| MCP, hook, model, and MCP permission settings | `~/.kiro/settings/mcp.json`, `~/.claude/settings.json`, `~/.codex/config.toml`, `~/.codex/hooks.json` |
| Rules and instructions | `~/.claude/CLAUDE.md`, `~/.config/agentbrew/AGENTS.md` |
| Commands in each agent's format | `~/.claude/commands/review__deep.md`, `~/.gemini/commands/review.toml` |
| Agent definitions in each agent's format | `~/.claude/agents/reviewer.md`, `~/.codex/agents/reviewer.toml` |

Snapshots that contain only home config files mirror home-relative paths in
`~/.config/agentbrew/backups/config-snapshot-<timestamp>-<id>-tree/`.
Snapshots with external config files use a `-split` directory in the same
location. The `home/` subtree holds home-relative paths. The `external/`
subtree mirrors absolute paths from the filesystem root.
Rollback also reads older flat snapshots. Their filename encoding could
lose literal double underscores when the snapshot was created.

### Scope

Rollback copies files back from the snapshot. It leaves files created after
the snapshot, skill links, downloaded sources, and `state.yaml` in place.
Run rollback with the same config directory overrides you used for sync.
Rollback skips external files whose saved paths no longer match a config
target or whose paths redirect through a link within the configured directory.
It reports an incomplete restore if it skips a file.
If your Agentfile or agentbrew state caused the problem, fix it before you
sync again.

## Snapshot retention

AgentBrew keeps the last **10 sync snapshots** by default. Older ones are pruned automatically. 10 is enough to recover from "I ran sync three times today and the one before the last one was fine" without consuming unbounded disk space.

## When to use rollback

1. **An agent stopped working right after sync.** The fastest diagnostic is `agentbrew sync --rollback` — if the agent works again, the sync introduced the problem and you now know where to look. Re-sync after fixing the root cause.

2. **You ran `agentbrew sync --pull` and a source repo landed broken upstream.** Rollback restores the pre-pull state while you wait for upstream to fix itself or pin the source to a known-good commit.

3. **An Agentfile change produced unexpected results.** Roll back, edit the Agentfile, sync again. No need to reverse-engineer what sync did.

4. **Auto-repair changed a setting.** Check `agentbrew status --verbose` and the time of the last snapshot. Use rollback only if the snapshot is from just before that repair. If a required backup failed, repair stopped before changing settings.

## What rollback looks like

```
$ agentbrew sync --rollback

✓ Restored 3 config files from snapshot 2026-04-19 18:30:22
  Run `agentbrew sync` if you want to re-deploy current state.
```

Rollback exits 0 when it restores every file in the snapshot. It exits 1
when there is no snapshot, the snapshot cannot be read, or a file fails
to restore.

## Recovery workflow

```bash
# 1. Notice something broke after a sync
#    (e.g. an agent's MCP panel shows "no servers" after you ran agentbrew install)

# 2. Roll back the last sync immediately — this takes seconds
agentbrew sync --rollback

# 3. Verify your agents are working again
agentbrew status

# 4. Figure out what caused the problem
agentbrew status --verbose              # is any MCP config suspect?
agentbrew lint                          # is the Agentfile or state.yaml malformed?
ls ~/.config/agentbrew/backups/<latest>  # inspect the saved layout
tail -n 20 ~/.local/share/agentbrew/logs/auto-sync.log  # recent sync history (auto-sync runs)

# 5. Fix the root cause — edit state.yaml, correct the Agentfile, remove a
#    broken MCP entry — then re-sync. If that's still broken, roll back again
#    and try a smaller change.
agentbrew sync
```

Rollback is cheap. Use it as a diagnostic tool, not just an emergency lever.

## What if rollback itself fails?

If `~/.config/agentbrew/backups/` is corrupted, empty, or deleted, rollback prints an error and exits 1.

In that case, your recovery path is the declarative state:

1. If your Agentfile is committed to git and you know it's good: `agentbrew sync --agentfile ~/dotfiles/Agentfile.yaml` re-deploys from that source.
2. If `state.yaml` is intact: `agentbrew sync` re-deploys from state.
3. If both are corrupted: `agentbrew init --force` re-discovers agents and rebuilds state, then `agentbrew install --recommended && agentbrew sync` rebuilds from the catalog. `init` moves a damaged or empty `state.yaml` to `state.yaml.damaged-<time>`, keeps a copy of `state.yaml.bak` as `state.yaml.bak.<time>`, and prints both paths. To get your earlier settings back, copy that backup over `state.yaml`. If no AI coding agent or no `git` is found, `init` leaves the damaged file in place, says what to install, and exits with a failure.

The declarative source of truth (Agentfile or state.yaml) is the deep backup. Snapshot rollback is the fast path; re-sync from declared state is the always-works fallback. Neither requires you to remember what was installed.
