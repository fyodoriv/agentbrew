# Shared Memory Packs

[Shared host acceptance](README.md#shared-host-acceptance) applies to this story and its regression tests.

> I want org-neutral semantic memory with optional curated packs — one loopback daemon, explicit install, and team overlays that never delete my local memories.

**Metric**: `story_fail_rate` for US29 in [`metrics.md`](../metrics.md): failed `memory` runs.

**E2E**: [`us27-us28-us29-team-overlay-and-packs.test.ts`](../../real-e2e/scenarios/us27-us28-us29-team-overlay-and-packs.test.ts)

```bash
agentbrew memory enable              # wire shared HTTP MCP + optional LaunchAgent (macOS)
agentbrew memory disable             # remove managed wiring; SQLite data preserved
agentbrew memory status --json       # daemon, schema, backup freshness
agentbrew memory doctor --ready      # startup gate: full MCP discovery + bootstrap
agentbrew memory doctor              # exit non-zero when discovery/runtime unhealthy
agentbrew memory transport-report --json # read-only evidence before a transport/auth migration
agentbrew memory fix                 # kickstart daemon + schema check + verified backup rotation
agentbrew memory backup              # safe SQLite backup; exit 1 when verify fails
agentbrew memory verify-backup       # integrity_check + active row count
agentbrew memory maintain            # schema check + backup rotation; exit 1 on failure
agentbrew memory pack list           # discovered packs (global + team overlay paths)
agentbrew memory pack install <id>   # explicit install into local semantic store
agentbrew memory pack verify <id>    # dry-run diff vs ledger
agentbrew memory pack uninstall <id> # dry-run unless --confirm; pack-tagged rows only
```

## Ownership

| Layer | Owner | Notes |
| --- | --- | --- |
| Memory runtime (daemon, SQLite, backups) | **agentbrew** | Org-neutral; delegates to `mcp-memory-service[sqlite]==14.1.0` with `tokenizers==0.23.3` via `uvx` |
| Generic / example packs | **agentbrew** | Fixture under `src/memory/fixtures/` — never org-specific content |
| Private / company packs | **company repo** | Declared in an Agentfile `memoryPacks:` path; agentbrew discovers and persists resolved paths only |
| Local DB, backups, memory IDs | **never committed** | Live under `~/Library/Application Support/mcp-memory/` and `~/.config/agentbrew/memory-packs/` |

## Invariants

1. **Explicit pack install** — packs are never auto-loaded from overlay discovery alone. `memory pack install` (or `sync` refreshing **installed** ledgers only) writes records.
2. **Sync refreshes installed only** — `agentbrew sync` reconciles packs listed in `~/.config/agentbrew/memory-packs/<id>.json` ledgers, not every discovered pack path. A write the memory tool rejects (`isError: true`) stops the update with the tool's error text and leaves the ledger unchanged; an exact duplicate store counts as success when the client confirms the existing record. A pack record whose memory the user deleted is stored again, and the ledger takes the new ID; this includes an update that answers `Memory not found`.
3. **Removing a pack path never deletes pack memories** — SQLite rows and ledgers remain on disk until `memory pack uninstall --confirm`.
4. **Shared HTTP transport** — one loopback Streamable HTTP endpoint (`127.0.0.1:18765/mcp`) fans out to all agents via MCP sync; avoids duplicate Python/ONNX processes per agent.
5. **Discovery is a health invariant** — readiness completes Streamable HTTP `initialize` → `notifications/initialized` → `tools/list`, preserves `MCP-Session-Id`, accepts JSON/SSE, and fails when `tools/list` is empty or unavailable after 3 tries. A slow `tools/list` never restarts a healthy daemon, and the doctor names a timeout apart from an empty tool set.
6. **Bootstrap is a health invariant** — the managed daemon always sets `MCP_BOOTSTRAP_ENABLED=true` and caps bootstrap at 1,536 tokens; `memory doctor` fails when the bootstrap profile is disabled or unavailable.
7. **Sync reconciles without churn** — when memory is enabled, sync repairs a missing or drifted LaunchAgent and waits for full HTTP discovery readiness before pack work or MCP fanout. An unchanged loaded plist is not restarted. A job from an older agentbrew, including an older shipped pin, upgrades only after a fresh verified backup; it must then store, recall and delete one synthetic record, else the old job is restored. While the installed pin differs from the expected one, no `memory` CLI child opens the database (`memory backup` still copies it with `sqlite3`).
8. **Upstream schemas are exact** — client calls use `tag_match`, `metadata.tags`, `content_hash`, and versioned `updates` from the pinned service.
9. **Uninstall safety** — `memory pack uninstall` requires `--confirm` after a dry-run summary; deletes only rows tagged with the verified pack id/hash; sentinel and non-pack memories are preserved. Pack lookups read every page before planning changes. Uninstall uses the service deletion preview to count current and superseded rows. If the preview omits IDs, uninstall searches by exact pack tag and includes superseded versions. This can find older versions that another installation created. Uninstall verifies ownership by exact ID for rows the normal list hides, including rows with multiline tags. It stops before deletion if it cannot verify every pack row. Confirmed uninstall checks the pack tag again after deletion. Uninstall also searches without a ledger, so it removes the rows of an install that stopped halfway. A ledger that does not parse stops it before any delete. Install and uninstall hold the database lock, so they cannot run at the same time. If a lookup or deletion fails, or any pack-tagged row remains, uninstall stops and keeps the ledger for retry.
10. **Managed registration self-heals** — when `memory.enabled` is true, state contains one valid managed `memory` HTTP server. `agentbrew sync` repairs a missing or malformed entry before fan-out, and `agentbrew memory fix` also restores daemon readiness without replacing the SQLite database or deleting memory rows. `memory fix` shares `memory maintain`'s backup rotation and writes the maintenance success marker only after a backup verifies; a failed backup exits non-zero with the backup error and leaves the previous marker untouched.
11. **Agentfile declarations converge** — base and overlay `memory.enabled` declarations merge monotonically, and `memoryPacks` paths are normalized relative to their declaring Agentfiles before they enter state. Generating an Agentfile preserves these fields without serializing the managed HTTP transport as a generic MCP entry.
12. **Claude project memory stays current** — `agentbrew memory sync-projects` reads changed files and sends their text only to a local service. It checks once for `memory_store` before saving. If the tool is missing, it reports one error and keeps stores pending. Use `--force` to resend all notes. Sync lists old rows, saves the pieces without extracting extra facts, reads the rows back, and deletes a changed file's old versions only when every part of the new text, short or long, is covered by remaining rows. A duplicate needs a surviving match that ignores case and outer whitespace. A readable blank file is current only if it has no old rows. After a timeout, a partial save, a failed delete, or a concurrent file change it leaves the store stale and says so. After a partial save, sync can still clean files whose new text is confirmed. A file removed before the sync is eligible for cleanup without a replacement while its memory folder is still available. Sync keeps rows when the folder is missing, a linked file cannot be read, or the source reappears before a delete. A known missing folder pauses cleanup across projects because the service may have deduplicated its text into another store's row. For a permanently missing folder, `--forget-missing=<project-folder>` drops only that store's ledger entry. Later syncs can clean up other projects, and a returning store is discovered again. A row is deleted only when it carries both project-memory tags, records the file's full path, and no other current memory file of any known store holds its text. Sync checks the project inventory before each delete and defers pending deletes if the tree has changed. One sync runs per store at a time. `--dry-run` reads rows and shows the likely deletes. The first run after an upgrade reconciles old ledger entries, including for stores that exceeded the old ingest limit. Sync checks rows from removed files again when the project file tree changes if another file still uses the text. Records carry `claude-project-memory`, readable `project:<slug>`, and collision-resistant `project-source:sha256:…` tags. The readable label may collide and is never the sole provenance key. Recall remains global by default; callers use the source tag only for intentional filtering. The command exits zero when the daemon is unavailable, exits non-zero with the tool's error text when a memory tool returns a JSON-RPC error or `isError: true` (the ledger does not advance), and records only hashed file-tree metadata, counts, timestamps, and bounded scheduler outcomes. The offline `--check` reports drift and shows that daemon health was unchecked. Claude Code's non-blocking `SessionEnd` hook records a receipt and debounces after success, or when the only skipped stores are unconfirmed ones; the daily job remains recovery.
13. **Primary-agent recall is shared** — Claude Code and Codex receive the same managed loopback memory MCP through the normal fan-out. Claude's project directory is one source, not a separate memory backend.
14. **Transport hardening is evidence-gated** — the pinned 11.7 runtime continues to use its compatible session-based discovery path until `memory transport-report` records loopback, Origin, unauthenticated-access, timeout, and five-primary-agent compatibility evidence. The report is read-only and does not make an authentication or protocol migration decision.
15. **Maintenance success is observable** — `memory maintain` and `memory fix` create `$XDG_STATE_HOME/agentbrew/` when missing and write `memory-maintain.ok` on success. Once memory has been enabled for more than a day (from the managed server's `addedAt`), `memory doctor` fails a missing marker as `maintenance never succeeded`; fresh installs and disabled memory stay quiet.

Search reads the pinned service's numbered and size-limited responses. Recall
keeps the multiline body as the service displays it, including any quoted
origin-like lines and diagnostic text. Actual diagnostics after the last
bounded record stay outside its body. Record IDs and multiline tags come from
the response metadata. When the text has more than one valid interpretation,
the client reads exact full hashes up to the existing recall result limit.
The exact response must confirm the displayed body and tags for one
interpretation. Recall returns no rows if the count conflicts, the evidence
is incomplete, or two independently verified records explain the same text.
Ordinary unambiguous recall uses a single request. For older bounded replies
with short hashes, a shared hash width across records with distinct `Origin`
headers can rule out a footer-shaped example. If more than one candidate
remains, recall returns no rows without looking up short hashes.

The pinned service allows at most 100 candidates per history search. For
example, 101 versions of one pack record can exceed this limit when the
deletion previews repeat IDs already in the search results. If the available
IDs do not account for every row in the preview, uninstall makes no changes
and keeps the ledger for retry.

After an exact duplicate report, pack install checks the structured
`memory_list` for the original body, including whitespace. It requests at
most three pages of 100 rows and allows up to five seconds per page. The
exact row supplies its ID and ownership tags. If the lookup cannot confirm
an exact row within this limit, the existing record stays untouched.
Pack install and sync require a single matching pack ID and record tag before
updating an owned row. If a listed row has conflicting ownership tags, sync
and uninstall stop before making changes. The install ledger records source
tags in the spelling used by the service. Sync keeps the user's other topic
tags and removes source tags that the pack dropped. An older ledger can make
this distinction when the record's content and pack tags still match its last
installed fingerprint.

Source tags can repeat the pack ID, record key, or version tag if they match
after normalization. Conflicting reserved tags stop the pack before it
writes. The service accepts at most 100 distinct tags per row, including pack
tags and retained user topics. AgentBrew checks this limit before writing the
pack. If a store reports an exact duplicate, AgentBrew checks the combined
tags before it adopts the row. A rejected row keeps its existing tags.
AgentBrew uses tag spelling that stays the same when the service trims,
truncates, and lowercases it again.

Tag-only changes keep the current record ID. A body change creates a new
version. Sync reads the current row back and checks its ID, body and tags
before updating the ledger. Version tags use lowercase, including
prerelease labels. An unchanged sync needs no memory write. Adding
pack tags to a user-owned record keeps its earlier version through uninstall.

## Pack layout (v1)

```
my-pack/
  pack.yaml       # manifest — id, version, title, privacy, records, fingerprint
  records.jsonl   # deterministic JSONL (see ARCHITECTURE.md § Shared semantic memory)
  validation/     # optional scripts
  eval/           # optional eval fixtures
```

## Agentfile (optional)

```yaml
memory:
  enabled: true
memoryPacks:
  - ./packs/acme-internal   # Agentfile-relative; resolved on apply, not auto-installed
```

## When to use

- **Enable memory** when you want cross-agent semantic recall without per-agent stdio MCP processes.
- **Install a pack** when you have curated, versioned knowledge (runbooks, conventions) to seed the store.
- **Company packs** when org-specific content must stay out of the public agentbrew repo — ship packs in a private repo, declare paths in `memoryPacks:`.
- **Claude project files** when a durable Claude Code fact should be searchable
  from every primary agent — `agentbrew memory sync-projects` (or its
  non-blocking session and daily triggers) indexes the source files without
  turning them into a pack.

## Related

- [US 03: Add MCP server](03-add-mcp-server.md) — catalog `memory` entry and HTTP URL pattern
- [US 27: Company plugins](27-team-overlay.md) — signed company content
- [US 06: Drift detection](06-drift-detection.md) — `sync` / `fix` ensure memory daemon before MCP fanout
