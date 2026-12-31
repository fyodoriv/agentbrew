# Claude project-memory bridge

The [README](../README.md#claude-project-memory-bridge) has the short version.

Claude Code keeps durable project facts in
`~/.claude/projects/<project>/memory/*.md`. Run
`agentbrew memory sync-projects` to save changed notes through the same
session-aware Streamable HTTP client that AgentBrew uses for pack operations.
Each store is tagged `claude-project-memory` and `project:<slug>`, so all
primary agents search the same managed daemon while Claude remains the only
local-file source.

When you edit a memory file, the next sync confirms the new text before it
deletes that file's old rows. When you remove a memory file, sync removes rows
that carry both project-memory tags and record that file's full source path.
This also works when you remove the last file and leave its memory folder in
place. Sync keeps the rows if the whole folder is missing.

Sync sends note text only to a memory service on this machine. It checks
`tools/list` once before saving. If `memory_store` is missing, sync reports
the problem once, exits with an error and leaves the stores pending.
AgentBrew reads the files itself. The HTTP service does not need file access.

Sync splits notes at headings and paragraphs, cutting long passages into
pieces of at most 2,000 characters. Each reference carries its full source
path and position. A conversation ID lets small edits through the similarity
filter. Sync turns off fact extraction. The service ignores case and outer
whitespace when comparing pieces, so a case-only edit keeps the original row.
Sync confirms a duplicate only if it finds a matching row that will stay.
An older, replaced copy can block an exact save even when normal search
hides it. If no readable project copy exists, sync tries to split the
refused piece once near the middle and checks the saved parts again. It
keeps readable parts on later runs. If the piece cannot be split, or a
part is still missing, edit the note and run `agentbrew memory sync-projects`
again. Sync leaves the replaced copy alone.
When edits shift piece boundaries, sync removes obsolete rows only after
the remaining rows cover every current piece. Otherwise the store waits.

A readable blank file with no saved rows is current. If an edit leaves the
file blank, sync keeps its old rows and reports why the file is pending.
An unreadable file also stays pending until sync can read it.

The service keeps one row for identical text. So the sync keeps an old row while
any current memory file or linked file, in any store, still holds its text.
If a current file or link cannot be read, sync keeps the rows. Before each
delete, sync checks the project file tree again. If a store appears or returns
during cleanup, sync defers the pending deletes and checks the new tree on the
next run. When the project file tree changes, sync rechecks shared rows from
edited or removed files. It drops a row once the last copy disappears.
`sync-projects --dry-run` shows the likely deletes without writing the ledger.

A missing memory folder that held notes or links pauses cleanup in all
projects. This also applies when its whole project folder moves or disappears.
Sync still confirms new notes and records their progress. It keeps old copies
and retries cleanup when the missing folder returns or you forget it, even
if no notes changed. A piece that sync cannot confirm stays `not-saved` with
a reason. Restore the folder if it may
still hold text you need. If it is gone for good, run
`agentbrew memory sync-projects --forget-missing=<project-folder>`. Use the
exact folder name under `~/.claude/projects` that used to contain `memory`.
Sync prints it.
This removes the store's ledger entry and leaves its saved rows in recall.
The next sync can clean up old rows in other projects, including rows whose
text was also in the missing folder. If the folder returns, sync discovers it
again.

To forget all missing folders at once, run
`agentbrew memory sync-projects --forget-all-missing`. It covers the current
projects root only, and a link to that root counts as the same root. The ledger
keeps the resolved root of each entry, so moving a link to another root does not
take the first root's entries. The command prints the list before it removes
anything. Add `--dry-run` to remove nothing.

`--include-other-roots` also forgets the entries of other projects roots, and
names the root of each. Use it only for roots you no longer need: a moved project
of such a root loses its protection.

Sync skips project folders that are symbolic links. A known project
replaced by a link pauses cleanup too, whether the link works or not.

`sync-projects`, `--check` and `memory doctor` show how many projects are saved
with cleanup waiting. If cleanup waits and no folder is missing, the doctor
says cleanup waits for the next sync. Only missing folders trigger recovery
advice. The note gives commands for up to three missing folders, plus the
command for all. The JSON reports of `sync-projects` and `--check` give the
saved count in `cleanupWaiting` when cleanup waits. The doctor's JSON gives
it in the text of `project_memory_cleanup`. The `SessionEnd` hook discards
its output.

Removing a `memory` folder or its parent is safe for cleanup only when the
ledger marks it empty. Older versions could record zero files and zero saved
pieces for a folder with a link to shared text. After an upgrade, each missing
folder without the mark pauses cleanup and appears in the bulk recovery list.
If the folder is present, the next sync marks it empty when it finds no
Markdown files or links. Restore an unknown folder if possible. Sync prints
the forget command even if the folder is busy or the service is down.

An edit in another project can trigger another cleanup attempt. It does not
make confirmed notes stale. If a retry cannot confirm the text, the project
leaves the saved count and the next normal sync retries it without `--force`.
The normal doctor output shows cleanup advice even when the cleanup check
passes.

Sync detects a missing project folder only for stores under the current projects
root. The ledger keeps the entries of other roots, so switching roots loses
nothing unless you forget them with `--include-other-roots`. A project is known
from the first sync that sees its files, even when that sync cannot save them or
is stopped partway: the ledger records it before the first service call. A folder
removed before that is not detected.

Normal syncs use ledger fingerprints to skip unchanged stores. The first sync
after an upgrade rechecks each store. It can save large stores and recover
files that older syncs missed. Use `--force` for a full
resend on demand. Each new record also carries a stable
`project-source:sha256:…` tag. The readable
`project:<slug>` tag remains a hint and can collide. Recall remains global by
default; callers can use the source tag when they intentionally need a
project-scoped query. Two machines with the same home path must use separate
memory services.

The command is safe for the daily Dotfiles job and delivery automation.

Daemon failures are reported as skipped stores and still exit zero. It stores
only hashed file-tree fingerprints, project folder names, projects root paths,
counts, timestamps,
and bounded scheduler outcomes in local AgentBrew state. Memory text stays out.
A project folder name is the project's full path with dashes, your user name
included, so the ledger file is readable by you only (mode 0600).

`--check` exits 1 for stale stores and reports daemon health as unchecked.
Run `agentbrew memory doctor --ready` to check the daemon.
The Claude Code `SessionEnd` hook writes a receipt and debounces after success.
The next session and the daily job can retry failed syncs.

The ledger lives at `$XDG_STATE_HOME/agentbrew/memory-project-sync.json`
(`~/.local/state` when `XDG_STATE_HOME` is unset or empty). Runs that overlap,
such as the daily job and a `SessionEnd` hook, take a short lock and merge
their results, so neither run loses the other's stores.

`agentbrew memory doctor` reports project-sync drift as an advisory and keeps
startup readiness separate. `agentbrew memory transport-report --json` records
the loopback, legacy session, Origin, unauthenticated-access, timeout, and
five-primary-agent evidence needed before changing transport authentication or
protocol behavior. It does not change the running daemon or agent
configuration.
