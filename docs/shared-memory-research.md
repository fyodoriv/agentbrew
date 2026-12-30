# Shared memory before research

Install the optional `memory-first-research` rule when research needs shared
context across Claude Code, ChatGPT Work/Codex, and OpenCode. It adds a research protocol
to the existing rules pipeline. It does not install a memory service or
activate account memory, privacy options, or schedules.

## Install and deploy

Create the shared rules source if it does not exist, select the rule, then sync:

```bash
agentbrew rules init
agentbrew install memory-first-research
agentbrew sync --only rules
```

The rule is opt-in (`recommended: false`). Selecting it appends a catalog-owned
block to the local shared rules source. Sync uses the same source for Claude
Code and Codex and preserves content outside each managed section.
[US04](user-stories/04-share-rules.md) explains ownership and rollback.

## Research flow

1. Before context-dependent work for a task, message, document, email, or
   meeting, query configured shared memory with ranked semantic recall. Use a
   non-empty query. Check dates and source links before relying on a result.
2. If configured recall fails, report **shared memory unavailable** and the
   failed tool. Block context-dependent work until the configured service is
   repaired. A deterministic local CLI action can still run without a model.
   If memory is deliberately unconfigured, state that scope.
3. After research, store dated reusable findings with sources. Correct stale
   records through version-aware updates instead of copying their old claims.
   Recall new saved findings before claiming persistence. An acknowledgment or
   attempted-write counter is not proof. If recall does not find the new fact,
   report persistence as unverified. Keep deduplication enabled; do not force
   duplicate records or rewrite a valid same-task record just to obtain proof.
4. Keep a local prep note. Link it from the memory entry and link the relevant
   memory references back from that note. The note's body stays local.

Do not copy raw private records, credentials, account sessions, privacy opt-ins,
or schedules between hosts. A rule can require careful research; it cannot
authorize a new data transfer or enable an account feature.

## Headless session save

Headless `codex exec` can complete memory reads while `memory_commit_session`
is blocked: a write needs approval, but the invocation's approval policy is
`never`. Successful bootstrap and recall do not prove write permission. This
approval failure is distinct from a failed memory transport.

Use this recipe only with explicit user authorization for the session record
and its content. It is an invocation-only exception, not a persistent setting:

1. Find the configured server ID with `codex mcp list`. The example below uses
   `memory`; substitute the actual ID. Check existing owner policy before the
   run. If an explicit server or tool approval policy, disabled tool, allowlist,
   or other denial conflicts, stop. Do not override it or enable another server.
2. Prepare only reusable, authorized facts. Keep credentials and raw personal
   or business records out of the prompt and the memory record. Obtain
   authorization before launching the headless run; it cannot ask at runtime
   under `never`.
3. Add only the per-tool CLI override to the authorized invocation. For a server
   named `memory`, the command shape is:

   ```bash
   codex exec --sandbox read-only \
     -c 'mcp_servers.memory.tools.memory_commit_session.approval_mode="approve"' \
     'Save only the explicitly authorized session record with memory_commit_session; report the actual result.'
   ```

   This is a shape example, not authorization to run a model or write memory.
   Keep the invocation's existing `never` approval policy, read-only filesystem,
   tool allowlists, other MCP settings and owner denials unchanged. Do not add
   this override to `config.toml`, an Agentfile, a profile or agentbrew state.
   If the server advertises `commit_session_legacy`, use that name in both
   places. A different configured server ID needs its matching key. This CLI recipe
   supports bare IDs that match `[A-Za-z0-9_-]+`. For an unsupported server ID,
   stop and require version-specific validation. Do not guess quoted CLI keys,
   rename the server or substitute a plugin-scoped path.
4. Stop on failure. Name the failed tool and report the save as unrecorded;
   never claim learning was saved from assistant prose or a process exit alone.
   Check the actual tool result. Independent recall is needed before claiming
   durable retrieval. If configured bootstrap or recall also fails, report
   **shared memory unavailable** and continue with the current source documents.
   Codex connects directly to the managed loopback daemon. New entries have
   three-second connection and tool-call limits and are optional at startup.
   Sync fills missing defaults and preserves settings already in the Codex
   config. A disabled legacy mcpm wrapper keeps Codex opted out. A pruned
   sync removes a legacy wrapper when it has only the generated command
   and args. Retry bootstrap or recall once on timeout, then continue.
   Diagnose persistent failures with `agentbrew memory doctor`.

`approve` explicitly approves this tool for the invocation. `auto` uses the
runtime's normal approval behavior; it does not mean pre-approved. This grant
is tool-scoped, not argument-scoped: it does not enforce one call or restrict
the record's content. Keep the run narrow and verify its actual calls. A tool
approval does not grant filesystem writes or permission for other tools.

The [official configuration reference](https://developers.openai.com/codex/config-reference)
defines `mcp_servers.<id>.tools.<tool>.approval_mode`. Check support in the
installed Codex version. If the key is unsupported or policy still blocks the
save, stop and report that boundary. Use an authorized interactive approval
path when available; do not weaken policy or silently switch to another writer.

## Upgrade to memory service 14.1.0

The managed daemon sets `MCP_MEMORY_TOOL_PROFILE=full`.
The v14 default groups session tools and omits quarantine and onboarding from
discovery. Reconnect clients after the upgrade to refresh their tool lists.
The 14.1.0 pin also includes the dashboard security fix released in 13.6.0.
See [GHSA-89fp-vjff-8j6v](https://github.com/doobidoo/mcp-memory-service/security/advisories/GHSA-89fp-vjff-8j6v).

| Tool in 14.1.0 | Tool in 12.9.0 |
| --- | --- |
| `memory_bootstrap_profile` | `get_bootstrap_profile` |
| `memory_commit_session` | `commit_session_legacy` |
| `memory_onboarding_guide` | `get_onboarding_guide` |
| `memory_quarantine_list` | `get_quarantined_memories` |
| `memory_quarantine_release` | `unquarantine_memory` |

Arguments stay the same. Use the name your server advertises. The CLI and
startup hook try the old name after an explicit unknown-tool answer. Agentbrew
generates the ChatGPT and Claude Desktop context files from the shared rules
template, so both get the same instructions.

The catalog stdio entry stays on 12.9.0. To upgrade, use the managed daemon
and its backup checks. Codex applies deny rules after allow rules. Sync carries
per-tool approval overrides to the new names and keeps the stricter mode.
An approval-only wrapper keeps its opt-out from native HTTP migration.
An upgrade waits while a Codex memory entry has unmatched rules. For a custom entry,
add the corresponding rules using the table. Restart Codex and run `agentbrew memory upgrade` again.
[Codex configuration reference](https://developers.openai.com/codex/config-reference)

### The job after an update or a reboot

- A reboot can change the disk's device number. Completed and pending upgrade
  receipts still match the same database by inode and birth time. The package
  pin must match. Older receipts work without another upgrade.
- `sync`, `memory fix` and `memory upgrade` rewrite agentbrew's own job when
  Node or agentbrew moved. The job must have the shape
  `<path>/node <path>/dist/cli.js memory serve-managed --`, then the `uvx`
  that agentbrew uses now. Any other program is refused.
- `memory serve-managed` also starts the argument lists and pins of earlier
  releases. An older pin does not start on a store whose upgrade marker names
  another pin.
- A database lock does not keep a reused process number: a process that
  started more than 10 seconds after the lock was made is not its holder.
  A process that recovers a stale lock uses the same PID check for its own
  recovery lock. An empty recovery directory from an older version expires
  after 30 seconds.
- Project sync checks the process against the time it wrote its PID file.
  A long sync keeps its store lock. Each release checks the marker for that
  acquisition so a repeated release leaves the next writer alone.
- The `memory` CLI is the pinned service. A `memory` program on `PATH` is not
  used. Set `AGENTBREW_MEMORY_BIN` to use another one.

Run `agentbrew memory upgrade` with the stand-alone memory clients closed.
Upgrade and rollback hold the lock beside the database and the legacy lock
in the current state folder.
The command verifies counts and reads one record back from a new snapshot
before saving the matching plist as a new pair and starting the new job.
The service gets 120 seconds and one final MCP probe. On failure the command
keeps the current database and sidecars under `failed-upgrade-<time>.sqlite`
and prints that recovery path before reporting the result of restoring the
verified pair. If you need to
roll back, keep a copy of new records and run `agentbrew memory rollback --confirm`.
The command waits for the new process to exit and SQLite to have exclusive
access before restoring the snapshot. It stops with recovery steps if access
is blocked.

See the [upstream release notes](https://github.com/doobidoo/mcp-memory-service/blob/v14.1.0/CHANGELOG.md)
and [tool profile guide](https://github.com/doobidoo/mcp-memory-service/blob/v14.1.0/docs/migration/v14-tool-profiles.md).

## Profile at session start

The hook `session-memory-profile` loads the profile into each new Claude Code
and Codex chat, so the agent makes no tool call for it. It also runs after a
clear or a compaction, which drop the earlier text.

- It runs only when `state.yaml` has `memory.enabled: true`.
- It asks the loopback server for `memory_bootstrap_profile` and waits up to
  2 s. The server answers one call at a time, so chats that start together
  queue. A hung server delays the start by that long.
- A failure within 1 s gets one retry inside the same 2 s. A later one gets
  none: the server is busy, and a second call would lengthen its queue.
- It passes at most 3,000 characters, marked as saved notes, not instructions.
- A late or failed answer gives the last good profile, with a line that says
  from when it is.
- With no profile and no copy, the chat gets one line: shared memory
  unavailable.
- A profile delivered at new-chat startup leaves one local receipt in
  `~/.local/state/agentbrew/memory-profile-receipts/`. It holds `fresh` or
  `copy`. G16 counts that receipt
  or a direct call that returns a valid profile before the second user prompt.
  AgentsView rows that only carry tool results do not count as prompts.
  Each eligible Claude Code chat counts once over the last 14 days. Run
  `python3 -I revamp/memory-at-start.py` from the checkout to see the percentage
  and sample size. It prints the fresh and copy receipts to stderr.

### The last good copy

Each valid answer replaces `~/.local/state/agentbrew/memory-profile/last` in one
step. The file has mode 600 and its folder mode 700. The memory database in the
same home folder already holds the same text. The copy is not used after 7 days.
`agentbrew memory disable` removes it, and so does the next chat start when
`state.yaml` does not have `memory.enabled: true`.

One server call cannot be made cheaper from the hook. On a busy Mac the
handshake took under 0.2 s and the profile call took 0.8 to 16 s. The server
runs its list queries in sequence, and the call arguments only name the agents
and cut the result.

OpenCode does not read `SessionStart` output, and Codex runs the hook only
after you trust it in `/hooks`. A chat with no profile and no line calls
the advertised bootstrap tool itself, as the shared rule says.

To turn the hook off, add `session-memory-profile` under `disabled:` in the
machine overlay.

## Doctor bootstrap check

`agentbrew memory doctor` passes `bootstrap_profile` only when
the bootstrap tool returns a real profile header (the upstream Claude or
Kiro formatter). These answers fail the check, and doctor exits 1:

- a tool result with `isError: true`;
- an unknown-tool answer for both supported names;
- error text or any other text without a profile header;
- the "Bootstrap disabled" and "No data available yet." fallbacks.

The doctor detail says which failure it is:

- "Bootstrap disabled": the job has no `MCP_BOOTSTRAP_ENABLED=true`. Run `agentbrew sync`.
- "No data available yet.": the server raised while it built the profile.
  Upstream catches the error, logs `Error in memory_bootstrap_profile: ...` and
  hides it from the client. Doctor reads the newest such line from
  `mcp-memory.err.log` in the agentbrew logs folder and prints it.
- Anything else: `disabled or unavailable`.

A known cause is data, not settings. Upstream formats each record's
`confidence` metadata with `:.2f` (`server_impl.py`, pins 12.9.0 and 13.6.0).
One stored record with a text value, such as `"0.8"`, fails the whole profile
with `Unknown format code 'f' for object of type 'str'`. Store the value as a
number to fix it.

After an upgrade restart, sync asks for a profile once. Each request waits at
most 15 s, so the probe can take up to twice that. If none comes, sync
prints one warning with the server error and the next step. The upgraded job
stays and sync does not fail, because the cause is a stored record and the old
job would fail the same way.

### Repair text confidence values

`agentbrew memory repair-confidence` finds active records whose `confidence`
metadata is text. It prints ids (content hashes) and counts, never record
content. It is a dry run unless you pass `--apply`.

With `--apply`, the command does these steps, and stops with no change when one
fails:

1. It compares the triggers, the views and the search index with what the memory
   service creates. An unknown, changed or missing one stops the command. A
   database without the triggers is also refused, because agentbrew writes only
   to a database it can recognize.
2. It writes a new backup, verifies it, and compares its row count with the
   database. Verification also runs the search index's own `integrity-check`,
   so it does not depend on the `sqlite3` version.
3. It sets `PRAGMA trusted_schema = ON`, which some macOS `sqlite3` builds need
   for the index triggers, and reads it back.
4. In the write transaction, before the first update, it repeats the check of
   step 1.

The write updates a record only if it still holds the value that was read. A
value that the memory service changes after the backup is kept.

It then stores a number for each of these text values, in one transaction
through the `sqlite3` CLI, with a 10 s busy wait so a running job is not
stopped:

| Text value | Stored |
|---|---|
| a number from 0 to 1, such as `"0.8"` | that number |
| `high` | 0.9 |
| `medium` | 0.6 |
| `low` | 0.3 |

Labels match in any case. Every other value, such as `"certain"` or `"80"`, is
left as it is. It is named only when it is a single word (letters,
digits, `-`, `_`, at most 20 characters). All other text, any phrase included,
shows as `text value (hidden)`, and the profile can still fail on it. Deleted records
are counted and left as they are: the total covers active records only, so a
query of the whole table can show more. The table's
full-text index triggers fire on that update, as they do for upstream's own
metadata updates. Before the
commit, the transaction checks that no record still holds the text that was
read. If one does, the command exits 1 and nothing changes. If another writer holds the database
for more than 10 s, the command exits 1 with `memory database is busy; nothing
changed; backup kept at <path>; retry`. Upstream has no tool to edit metadata for many records, so this is a
direct database update inside the protected-backup path. Daily backup rotation
keeps the newest few (and older copies with more active rows), so copy the repair
backup if you want to keep it. Backup discovery and rotation check only nonempty
regular files named `agentbrew-memory_YYYYMMDD_HHMMSS.db`. Rotation skips the live database and any
hard links to it, even when the backup directory contains the live store.
If the name is taken, the writer adds `_1`, `_2`, and so on before `.db`.
Rotation recognizes these copies too. On disks without hard links, the writer
reserves a free name and moves the completed snapshot over its empty reservation.
If the move fails, it removes only its own empty reservation.

The scan covers every memory type. Upstream's profile reads only some types,
so a record of another type is listed even when it cannot fail the profile.
Run the command again after you fix the writer that stored the text.

## Verification

`src/sync/shared-memory-catalog-rule.test.ts` uses the real catalog install and
rules sync path in a scratch HOME. A synthetic external renderer supplies
the primary hosts' delegated output. The test checks
selected rule content on both hosts, preserves host-local notes, and never
reads an account or a real message, document, email, or meeting body.

## Daemon memory use

The daemon and the catalog's stdio memory server both set
`MCP_MEMORY_ONNX_PROVIDERS=CPUExecutionProvider`. Upstream picks CoreML first
on a Mac. One daemon on CoreML held 3.1 GB after a day, almost all
of it heap (#2671).

A test on 2026-12-24 used the pinned service, its real model, synthetic text and
no database:

| Provider | Memory after 600 calls of mixed lengths | Time for the 600 calls |
|---|---|---|
| CoreML | 1.2 to 1.7 GB | 144 s |
| CPU | 225 MB | 19 s |

Search results did not change. For 500 synthetic documents and 100 queries, the
top 5 matched in every query, with the stored vectors from either provider. So
old vectors need no rebuild, and there is no memory cap or restart rule.

To read the live daemon, take its footprint every 5 minutes for 24 hours. This
reads process counters only. `ps` RSS leaves out compressed memory, so use
`footprint`:

```bash
for _ in $(seq 288); do
  footprint "$(pgrep -f 'bin/memory server --streamable-http')" |
    awk '/ phys_footprint:/ {print $2, $3}'
  sleep 300
done | tee memory-footprint.txt
```

## Search before a long debug

The deployed instructions ask agents to run `memory_search` once, before a third
try at the same failing step. It blocks nothing. The line lives in
[`templates/AGENTS.md`](../templates/AGENTS.md), because the debugging skill in
the catalog comes from another project. A hook is added only if the line is not
enough.

Count how often it happens, from this machine's Claude Code and Codex chats:

```bash
node scripts/count-memory-first-debug.mjs --until <rollout date>   # baseline
node scripts/count-memory-first-debug.mjs --since <rollout date>   # after sync
```

It prints counts only: no path, command, or chat text.

| Count | Meaning |
|---|---|
| `debugSessions` | Chats where one shell command failed twice with no success in between |
| `searchedFirst` | A search came before the third failure of that command, or before its fix |
| `searchedAfterSecond` | A search came after the second failure: the part the line can change |
| `reachedThird` | The command failed a third time |

Limits: the count can miss or over-count debugs. A changed command is a new
attempt. A failing run piped into `tail` or `head` exits 0, so it is not counted
as a failure or as a fix. Repeated CI polling (`gh pr checks` exits non-zero
while pending) and one command run in two folders can count as a debug. A debug
with no fix and no third failure stays open, so a much later search still counts. Codex scripts that run several commands, or print only a command's
output, give no exit code and are not counted. OpenCode chats and Claude Code
subagent chats are not read. A host
with chats but `chatsWithCommands=0` means the script did not parse its format.

Baseline, taken 2026-12-24 before the line was deployed:

| Window | Chats | Debug sessions | Searched first |
|---|---|---|---|
| 2026-12-10 to 2026-12-24 | 869 | 4 | 2 (50%) |
| All history | 1591 | 29 | 6 (21%) |

Two weeks holds few debug sessions, so one session moves the share a lot. Read
the counts with the percentage.

Target: `searchedFirst` in 80% or more of debug sessions two weeks after
rollout. Remove the line if the share did not rise.
