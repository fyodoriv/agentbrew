# Update Skills & Sources

[Shared host acceptance](README.md#shared-host-acceptance) applies to this story and its regression tests.

> A skill I installed got updated in its source repo. How do I get the new version?

**Metric**: `story_fail_rate` for US13 in [`metrics.md`](../metrics.md): failed `sync --pull` and `skills` runs.

**E2E**: [`us08-us13-update-and-pull.test.ts`](../../real-e2e/scenarios/us08-us13-update-and-pull.test.ts)

```bash
agentbrew sync --pull                    # pull latest, refresh installed skills, re-sync to all agents
agentbrew install debug --refresh        # update a single skill by name
agentbrew sync --pull --dry-run          # show what would be updated without changing files
```

## Check what's outdated

```bash
agentbrew sync --pull --dry-run          # compare locked versions against latest remote commits without applying
```

This compares your locked versions (in `agentbrew.lock`) against the latest commits in each source repo. Shows which sources have newer versions available.

## Update everything

```bash
agentbrew sync --pull                    # full update: pull, refresh, lock, re-sync
agentbrew sync --pull               # equivalent — fetch latest from all sources, then re-sync
```

This pulls the latest from every tracked source (git pull for repos, rescan for local folders), **re-copies updated skill files** to the installed-skills staging directory, updates the lock file with new SHAs, and re-syncs to all agents.

A skill you installed from a local folder (`agentbrew install <name> --from <dir>`) needs no pull: plain `agentbrew sync` re-copies it whenever the folder's files change.

Your personal config is preserved — manual edits to agent configs, user-added MCP servers, and custom rules are never overwritten.

If an interrupted refresh left a source checkout busy, follow the
[lease recovery guide](../source-lease-recovery.md) before retrying.

```bash
agentbrew catalog release-stale "$lease_id" "$checkout" --confirm-git-stopped
```

## Update a single skill

```bash
agentbrew install debug --refresh
```

Use this for an installed Git skill with a unique owner and a recorded revision.
It reads a temporary clone and compares the installed files with committed
versions of that skill. Installing another skill can advance the source revision
without changing this copy. Finder metadata (`.DS_Store`) is ignored.
Save local edits before restoring an edited copy. Resolve duplicate
owners or dirty checkouts before retrying.

The command exchanges the staged directory in one step. Existing links to
that directory follow the new version. It skips sync and prune and leaves the
source checkout and shared lockfile alone. It requires Linux or macOS with
system Python 3 and a filesystem that supports atomic directory exchange.

Only targeted refresh and recovery take the directory lock. Avoid other skill
changes during either operation. Ordinary commands warn about an interrupted
refresh and continue. If a crash leaves `skill-writer.lock` behind, confirm
that no refresh or recovery is running before moving the reported folder aside.

If interrupted, check the skill name in `refresh-pending/record.json` in the
agentbrew configuration directory. Run `agentbrew install debug --recover-refresh`
with that name. Recovery checks both copies and keeps whichever version is
already published. Retry the refresh if the old version remains.
If either copy differs or the record is missing, keep both copies and
resolve the differences manually before moving the pending directory aside.
Completed exchanges keep the prior copy in a private `refresh-backup-*` directory.

## Preview before applying

```bash
agentbrew sync --pull --dry-run          # show what would be refreshed without changing anything
```

Dry-run mode skips git pulls, file copies, and sync engines — it only reports which skills would be updated based on current cache state.

## How version pinning works

When you install a skill, agentbrew records the exact git commit SHA in `~/.config/agentbrew/agentbrew.lock`. This means:

- `agentbrew sync` (without `--pull`) deploys what's already installed — it does NOT fetch updates
- `agentbrew sync --pull` fetches latest and updates the lock file
- The lock file is human-readable YAML — you can inspect it to see what's pinned

When a source replaces its history, `agentbrew sync --pull` can move a clean
managed cache from a known former upstream tip to the verified new tip. It
reports the switch and saves the previous commit on a local `salvage/` branch.
If the cache has local changes or an unrelated local commit, preserve that
work before retrying the pull.

## When a source goes offline

If a source repo is deleted or archived:
- Skills already installed from that source continue to work (they're local copies)
- `agentbrew sync --pull` will warn that the source is unreachable
- Remove the source with `agentbrew remove <source-url>` to stop tracking it. This also takes it out of `sources:` in your global Agentfile
- Skills from the removed source remain installed until you explicitly clean them
