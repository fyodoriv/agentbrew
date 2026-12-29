# Observability

How to see what agentbrew did on this machine, what failed, and how to fix it.
Logs and error messages stay on the machine. agentbrew has no external error
reporter ([`VISION.md`](VISION.md) § Non-goals). Two things can leave it, each
only after you say yes: [field telemetry](#field-telemetry) (anonymous
performance numbers) and the [weekly metrics share](#weekly-metrics-share-opt-in).

## Local delivery history

History starts off. Run `agentbrew measure change <owner/repo> "<summary>"`
or `agentbrew measure pr-sync` to start it. The note includes the repository
and optional `--ticket`. Keep the whole entry on one line within 240 characters.
Leave out secrets.

Sync, sync with pull, and update compare deployed rule files, hook settings and scripts, and skill
`SKILL.md` files before and after each selected module. A changed module
adds a UTC timestamp, names and a SHA-256 digest to `changes.jsonl`.
Partial writes count even when deployment fails. Previews and unchanged
content add nothing. Edits already visible through
a symlink before sync need a manual note. Direct repairs and the install
command's rule refresh also need manual notes.

`pr-sync` uses authenticated `gh` reads on `--host`, `GH_HOST` or github.com,
in that order. The first import pages through your merged PRs. Later imports
stop at the saved update time, including ties. The local record keeps a PR
ID, owner, merge time, additions plus deletions, hours from open to merge and
whether a ticket appeared in commits, title or branch, checked in that order.
Use `--ticket-prefix PROJ` to restrict the search to a project or list
several prefixes separated by spaces. By default the current repo's
`jira_project` applies to the import if declared. Otherwise common names
such as `UTF-8` and `AES-256` are excluded. Changing the prefix selection
rebuilds the account's ticket flags from GitHub.

Each account and host has its own cursor and import time. A failed refresh
leaves the previous view unchanged. If the first import fails after a page,
the next attempt resumes from its private checkpoint. The new PR count
includes only IDs absent from the last completed import. The weekly view
ignores the checkpoint until the import completes.

`agentbrew measure week [--owner <login>]` reads the history offline.
It combines accounts and shows global sync changes for every owner.
See [weekly delivery](metrics.md#weekly-delivery) for how to read the columns.

The records stay in `$XDG_STATE_HOME/agentbrew/telemetry/` (default
`~/.local/state/agentbrew/telemetry/`) with file mode `0600`. Delivery commands
skip the shared event log and daily send. Neither field telemetry nor metrics
sharing reads this history. Delete the folder to erase it and stop recording.

## Field telemetry

agentbrew can send the content-free event log to PostHog EU as anonymous
performance numbers (decided 2026-11-09, [`VISION.md`](VISION.md)). It is
asked at install; on only after you say yes (Enter counts as yes). The numbers
from all installs feed a dashboard that is private to the maintainer (p50 and
p95 per command, version, and runtime; totals and averages of the estimated
time saved) and a regression gate.

### The consent question

The stored answer is `unset`, `yes`, or `no`. Nothing is sent unless it is `yes`.

| When | What happens |
|---|---|
| No project key (a fork that empties the shipped default file) | Nothing can be sent, so nobody is asked, at install or later. The installer prints nothing about telemetry. An opt-out flag is still recorded. |
| Install in a terminal (`scripts/install.sh run`) | The last step asks, after a banner: what is sent, one example event as JSON, the privacy promise, where the numbers go, how to change the answer, then `Share anonymous performance numbers? [Y/n]`. Enter or `y` records `yes`; `n` records `no`. One line confirms the result. |
| Install with no terminal, or with `CI` set | No question. The answer stays `unset`. Nothing is sent. |
| Install with `--no-telemetry`, `AGENTBREW_TELEMETRY=0`, or `DO_NOT_TRACK=1` | Records `no` without a question, and says so in one line. This also holds at a re-install with a stored `yes`: an explicit opt-out always wins. |
| Re-install or update | Never asks again. Never changes a stored answer, except for the opt-out above. Nothing ever turns a stored `no` into a `yes` but you. |
| A command in a terminal while the answer is `unset` | Asks the same question on stderr, as `[y/n]`: only a typed `y` or `n` counts, and Enter alone leaves the answer `unset`. Unanswered, it shows at most once a day and at most 3 times; then it stays silent until `agentbrew telemetry ask`. It never follows `--help`, `--version`, `completions`, `hook`, or a command with `--json`. It needs a terminal on stdin, stdout, and stderr, so a pipe, hook, scheduler, or agent run stays silent. `AGENTBREW_TELEMETRY_ASK=0` skips it (the installer sets it for its own commands). Two commands that end together in two terminals show it once: a lock file beside the state (`telemetry.json.ask.lock`) covers the question, and the second command stays silent. A lock that a crash left is replaced after 10 minutes. |
| Keys typed before the question shows | Thrown away. A stray Enter is never an answer. |
| The answer becomes `yes` | The cursor moves to the end of the event log. Only events recorded after the yes are sent. |
| `agentbrew telemetry on` / `off` | Records `yes` / `no` at any time. `on` prints the example and the promise. |
| A state file that cannot be read | Counts as `unset`, never `yes`. A readable `no` is kept. |
| A state file from before the question | Has no answer: `unset`. An earlier `telemetry off` counts as `no`. |

An agent that installs for you has no terminal. `INSTALL.md` tells it to show
you the question and run `agentbrew telemetry on` or pass `--no-telemetry`.

### What is sent

The command name, its duration, ok, error or finding, counts, the agentbrew version,
your OS and CPU type, and a random install id. A sync or repair also sends
an estimate of the seconds it saved ([How much it helps](#how-much-it-helps)).
The first finished install of a machine also sends how long it took, and whether
its last status check was clean. A re-run of the installer sends no install event.
The maintainer's dashboard reads it in one tile: first installs, the share with a
clean check, and the median and p95 time of the clean ones.
One item per line of the [event log](#events):

```json
{
  "event": "agentbrew.command",
  "distinct_id": "<random install id>",
  "timestamp": "2026-11-09T11:00:00.000Z",
  "properties": {
    "ok": true,
    "command": "sync",
    "duration_ms": 1840,
    "app_version": "1.0.0",
    "os": "darwin",
    "arch": "arm64",
    "runtime": "ts",
    "$geoip_disable": true,
    "$process_person_profile": false
  }
}
```

| Field | Values |
|---|---|
| `event` | `agentbrew.` plus `command`, `sync`, `repair`, `error`, or `install` |
| `distinct_id` | A random id made on this machine. Delete `telemetry.json` to get a new one (the answer is then `unset`). |
| `timestamp` | When the event happened (UTC) |
| `command` | The top-level command, only when it is in `COMMAND_NAMES` (`src/core/events.ts`) |
| `ok`, `duration_ms` | Did it work, and the wall time in ms (the event log names it `ms`). On an `install`: did the final status check come out clean, and the time to it |
| `story`, `code`, `module`, `types` | A story ID (`US06`), an error code, a sync module, drift types. Each name comes from a fixed list in `src/core/events.ts`; any other word is dropped |
| `driftBefore`, `repaired`, `remaining` | Counts |
| `finding` | On a `command`: `true` when a check found something. No detail of what it found |
| `agents` | On a `sync`: how many agents are detected on this machine (the set a sync targets). 0 when the sync stopped before a deploy step. A number, never a name. A value above 100 is dropped |
| `seconds_saved` | On a `sync` or `repair`: the estimated seconds saved (the event log names it `secondsSaved`). A value above 86400 is dropped, not clamped |
| `app_version`, `os`, `arch`, `runtime` | The agentbrew version; `darwin`, `linux`, or `other`; `arm64`, `x64`, or `other`; and `ts` |

### How much it helps

The baseline is a person who has several AI coding agents and edits each
agent's config by hand. `src/core/gains.ts` holds one estimate table:

| Action | Estimate |
|---|---|
| One sync that works | 3 seconds for each agent detected on this machine |
| One repair | 5 seconds for each drift item it fixed |
| A sync that fails | 0 |

Saved time is an estimate, chosen low: each value is at or below the modelled
time of the hand work (next section). Durations (`ms`, `duration_ms`) are measured. A sync counts the detected
agents that it targets: every detected agent for a full sync, and for a
`--only` sync only the agents the named modules write to (for example, an
agent with no MCP config is not counted by `--only mcp`). `agents` is 0 when
the sync stopped before a deploy step: it threw, a lock check refused it, a
`--only` name was unknown, or it was a `--rollback`. A `--dry-run` writes no
event. A repair counts every item it fixed, also when other drift is left;
the event then has `ok: false` and the saved time of the fixed items.

Known limit: a sync that changes no file counts the same as a full sync, and a
sync that a scheduler or a script runs counts too. The sync modules do not
report "nothing changed", and finding out would need a scan of every deployed
file before and after each sync. That cost is not worth a rough estimate, so
the number can overstate the gain.

#### How the estimate is modelled

The numbers are modelled, not timed with people. No person timed a hand edit.
They come from the Keystroke-Level Model (KLM; Card, Moran, Newell 1980): the
time of a task is the sum of small operator times. `src/core/klm.ts` holds the
operators and each hand procedure as an explicit sequence, and
`src/core/gains.test.ts` pins every total.

| Operator | Seconds | Meaning |
|---|---|---|
| K | 0.2 | One key (skilled typist, about 55 words per minute); a chord such as Cmd+V is 2 K |
| P | 1.1 | Point with the mouse |
| H | 0.4 | Move a hand between keyboard and mouse |
| M | 1.35 | Think before a step |
| B | 0.1 | Press or release the mouse button (a click is 2 B) |
| R(t) | t | Wait for the system (no procedure below needs one) |

The procedures are the smallest honest ones: an expert user, no mistakes, and
no time to find the problem or to write the config. For a repair, the person
notices the problem (one M) but does not search for it. The shared procedure
"edit one entry" is: M, K K (switch to the open file), M, P B B (click the
place), K K (paste), K K (save).

| Action | Operator sequence | Modelled | Table value |
|---|---|---|---|
| Sync, per agent | edit one entry | 5.2 s | 3 s |
| Repair: `mcp`, `mcp-bare-placeholder`, `mcp-catalog-pin`, `mcp-playwright-isolated`, `mcp-permissions`, `rules`, `commands`, `hooks`, `instructions`, `agents`, `models` | edit one entry | 5.2 s | 5 s |
| Repair: `rules-source` (delete one duplicate paragraph) | M, K K, M, P, 6 B (triple click), K (delete), K K | 5.4 s | 5 s |
| Repair: `skills` (make one missing link in a shell) | M, H, 21 K | 5.95 s | 5 s |
| Repair: `launchagent` (type one path in a plist) | M, K K, M, P B B, 12 K, K K | 7.2 s | 5 s |

The table value is the lower of the old estimate and the model, rounded down
to whole seconds, and never above any modelled value. The repair value uses the
cheapest drift type for every type, so no event needs a new field. The sync
model gave 5.2 s, above the old 3 s, so the old 3 s stays. The old repair
estimate of 60 s was far above the model, so it dropped to 5 s. The model
leaves out the time to discover a problem and to write the config, so real
hand work takes longer and the estimate stays low.

`agentbrew metrics --days 30` prints the sum for this machine from the local
event log: "Estimated time saved, last 30 days: N min" (seconds when the sum
is under one minute). The event log keeps about its newest 1 MiB, so the sum
for a long window can be a lower bound. The maintainer sums
`seconds_saved` per install and over all installs.

### The privacy promise

Never a path, file name, host name, user name, argument, message, or content. No IP-based location. No person profile.
PostHog sees the IP address of each request, like any web server. The location lookup (GeoIP) is off, and no location is stored.
The code that enforces this is `src/core/events.ts` (`sanitizeEvent`) and
`src/core/telemetry.ts` (`buildBatch`). Each line is checked against the
allowlist again at send time, so an edited or older log line cannot send a
path, name, email, URL, or token. A canary test in
`src/core/telemetry.test.ts` pins this.

### Off switches

Nothing is sent when any of these is true, whatever the stored answer is:

| Switch | Effect |
|---|---|
| The answer is `no` or `unset` | `agentbrew telemetry off` records `no`; `agentbrew telemetry on` records `yes` |
| `DO_NOT_TRACK` | Any value except empty or `0` |
| `AGENTBREW_TELEMETRY=0` | Blocks every send; at install it also records `no` |
| `CI` | Any value |
| No project key | See the key order below |

### Inspect it

`agentbrew telemetry status` shows on or off, the reason, the consent answer
and when it was given, the key source (never the key), the pending count, and
the last send. `agentbrew telemetry send --dry-run` prints the exact next
request body with the key shown as `<posthog_key>`, and sends nothing.

### Org log sink

An org overlay can send the events (and, when it turns it on, agentbrew's own
error log lines) to a company log location instead of PostHog. It drops one
file: `~/.config/agentbrew/telemetry-sink.json`. The base repo holds only this
generic setting. No file means nothing changes: the request is the same as
before. Not tested against a real Splunk server: the tests follow Splunk's
public HEC format, plus one run against a local HTTP server.

```json
{
  "version": 1,
  "kind": "splunk-hec",
  "consent": "managed",
  "error_logs": true,
  "url": "https://splunk.example.com:8088/services/collector/event",
  "token": { "keychain": { "service": "org-telemetry", "account": "hec_token" } },
  "index": "devtools",
  "sourcetype": "agentbrew:telemetry",
  "source": "agentbrew"
}
```

| Field | Rule |
|---|---|
| `version` | Must be `1`. |
| `kind` | `posthog` (the public default), `splunk-hec`, `file`, or `off` (send nothing, ask nothing). |
| `consent` | `ask` (default: the stored answer decides) or `managed` (sends without a stored yes and never asks). `managed` needs `splunk-hec` or `file`. |
| `error_logs` | `true` or `false` (default). `true` needs `splunk-hec` or `file`. |
| `url` | `splunk-hec` only, required. `https`, no user info. |
| `token` | `splunk-hec` only, required. Exactly one of `{"keychain":{"service","account"}}`, `{"file":"~/path"}`, `{"env":"NAME"}`. 1 to 512 characters, no whitespace or control characters. A token file must be a regular file that group and others cannot read. |
| `path` | `file` only, required. Absolute or `~/`. The file cannot be a symlink. The nearest existing parent must resolve inside your home. |
| `index`, `sourcetype`, `source` | Optional, `[A-Za-z0-9_:.-]{1,64}`. Defaults: `agentbrew:telemetry` and `agentbrew`. |

Any other key, a bad value, bad JSON, or a file that group or others can write
makes the policy **invalid**. Then nothing is sent anywhere (not to PostHog
either), no question is asked, and `telemetry status` says
`sink policy invalid: <reason code>`. It never prints the file. Tests set the
path with `AGENTBREW_TELEMETRY_SINK_FILE`.

**`splunk-hec`.** One POST per batch to `url` with `Authorization: Splunk <token>`.
The body is one JSON object per event, joined by newlines (Splunk's HEC batch
format): `{"time": <epoch seconds>, "source", "sourcetype", "index" (only when
set), "event": {...}}`. `event` holds the same event name and properties as the
PostHog body, plus `install_id` and `version`. A 2xx is success. No request goes
to the public default, and the PostHog key is never read.

**`file`.** One JSON line per event appended to `path`: the same `event` object
plus `time` (ISO) and `sourcetype`. The folder is created with mode 700 and the
file with mode 600. A file over 10 MB is renamed to `<path>.1` (replacing an old
one) and a new file starts. No network request.

**Consent.** With `ask`, the question names the destination ("your
organization's log system at splunk.example.com:8088") and the stored answer
decides. With `managed`, status says `managed by org policy`. A stored `no`
(`agentbrew telemetry off`) still stops it; `telemetry on` clears it. The env off
switches (`DO_NOT_TRACK`, `CI`, `AGENTBREW_TELEMETRY=0`) stop every sink.
The daily detached send follows the same rules: it runs under `managed`, and
not under `off` or an invalid policy.

**Destination change.** The state file stores a fingerprint of the sink (kind
plus host or path, never the token). When it differs from the stored one (a new,
changed, or removed policy), the next send moves the cursor to the end of the
event log and sends nothing. Events recorded for one destination never go to
another. A policy that says `off`, or an invalid one (fingerprint `off` or
`invalid`), is noted by the check that runs after each command and by a manual
send. So events recorded while the policy said off are not sent after the file
is removed. One limit: a policy that was added and removed with no agentbrew
run in between leaves no trace.

**Token safety.** The token is not in status, dry-run output, logs, error text,
state, or a process argument list. A Keychain token is read with
`security find-generic-password`, whose arguments hold only the service and
account names. Dry run shows `<token>`. Status shows the source (keychain, file,
or env).

**Error logs.** With `error_logs: true` on an org sink, new lines of these files
in `~/.local/share/agentbrew/logs/` are forwarded, and no other file is read:

- `launchagent.err` (stderr of the scheduled sync and repair)
- `mcp-memory.err.log` (stderr of the memory server agent)
- `mcp-memory-maintain.err.log` (stderr of the memory maintenance agent)

One event per line: name `agentbrew.error_log`, sourcetype `agentbrew:error_log`,
fields `file` (the base name) and `line`. Before it leaves, a line has URL
credentials hidden, the home folder shown as `~`, and is cut at 2000 characters.
A send forwards at most 200 lines. A cursor per file is kept in the state file
(a byte offset; reset when the file shrank). The first send with error logs on
records where each file ends, so old lines are never sent. A line without its
newline waits for the next send. With `posthog` or no policy this path is not
reachable, so error log lines are never sent to PostHog.

**Check it.** `agentbrew telemetry status` shows the sink kind and host (or the
file path with `~`), the consent source, error logs on or off, and the token
source. `agentbrew telemetry send --dry-run` prints the next request with the
token shown as `<token>`. It does not show error log lines.

### The key

A PostHog project key can only write events; it is public by design.
agentbrew reads it in this order: `AGENTBREW_POSTHOG_KEY`, then the owner's
Keychain item `agentbrew` / `posthog_key`, then the committed file
`src/core/telemetry-default-key.txt` (shipped as `dist/telemetry-default-key.txt`).
An empty file means no key, and nothing is sent. A set but empty
`AGENTBREW_POSTHOG_KEY` also means no key. A value from any source that is
not one `phc_` key (letters and digits) is no key. The question path reads the
env var and the file first, and asks the Keychain at most once a day when
both are empty.

### Reliable

A send never fails a command.

- A send happens at most once a day, and one try counts even when it fails. Every command checks whether a send is due when it ends, so a machine that runs `status`, `update`, or the scheduled `fix` and never a plain sync still sends. A quiet command does not check: one with `--json`, `completions`, `hook`, and `telemetry` itself. The check reads the state file only: no network, and no Keychain lookup when a key file or the env var is set. A test pins it under 5 ms.
- The command does not send in its own process. When a send is due, it starts `agentbrew telemetry send --auto` as a separate, detached process and does not wait for it (`src/core/telemetry-auto.ts`). So a send that hangs adds no time to the command and cannot change its exit code. That process records no event of its own. The command writes the start time (`autoStartAt`), and for the next minute no other command starts a second process.
- The attempt time is written when the send ends: a send that the system killed part-way (a scheduler job that ended) is tried again on the next run, not a day later.
- `app_version` is the released package version (`1.2.3`, or `1.2.3-rc.1`). Any other text, such as a local suffix or a commit, is sent as `0.0.0`.
- The key is never put in a process argument or a log line. A network error logs only its error name.
- The automatic send stops after 3 seconds in total, and its process ends itself 1 second later whatever is still open. A DNS lookup that never returns cannot be cancelled; this hard limit ends the process anyway. `agentbrew telemetry send` allows 10 seconds per request.
- The Keychain lookup stops after 1 second. A lookup that hangs means "no key", never an error.
- One request holds at most 500 events. The cursor moves only after a 2xx answer.
- A send skips everything but the newest 2,000 events of the last 30 days, so a first send never uploads an old history.
- The state file (`~/.local/share/agentbrew/logs/telemetry.json`, or `AGENTBREW_TELEMETRY_STATE`; mode 600) is written with a temp file and a rename. The installer's backup and restore do not touch it.
- A state file that cannot be read starts again at the end of the log. A shorter log moves the cursor to its end.
- The event log has a size cap: over 2 MiB it is cut to the whole lines in its newest 1 MiB (see [Logs](#logs)). The cursor survives the cut: the state file keeps the text of the last handled line (`mark`) and finds it again. When the cut removed that line too, the send starts at the first line with a later time. A mark that cannot be read moves the cursor to the end of the log. Nothing is sent twice.
- A hung server or a hung DNS lookup cannot hold a sync: `src/core/telemetry-cli.test.ts` runs the real `agentbrew sync` against both and pins the added time (under 3.5 seconds) and the exit code.
- Each save re-reads the state file and changes only the cursor and the send times, so a `telemetry off` given during a send is kept. The send stops before its next request.
- One send runs at a time on a machine: a lock file beside the state holds the sender's process id and a random token. A send removes only its own lock. A lock more than 60 seconds old, or dated more than 60 seconds in the future (the clock was set back), is stale; the next send replaces it. Only one process at a time may replace a stale lock: the one that makes a guard file beside it. Under the guard it checks again that the lock is the same dead one. The swap checks that too: the lock is moved away in one step, compared with the dead one, and the new lock is made with a hard link, which fails when another lock is there. A guard that a dead takeover left stays where it is while the lock is dead: the next takeover makes the next numbered guard (`.steal.1`, and so on), and checks both the current lock token and the original guard token before each removal. The checks and removal are separate filesystem calls. A cleanup failure leaves the new owner able to release the lock. Removing or moving an old guard could move a live one instead, and that let two takeovers run at once. `src/core/telemetry-guard.test.ts` pins this. `src/core/telemetry-race.test.ts` starts real processes at the same instant against a stale lock and a stale guard, and the test server gets each event exactly once. A send reads the state and the log after it has the lock, and checks before every request that the lock is still its own, so a send that lost its lock starts no new request. Two posts of the same events are still possible: a sender that sleeps more than 60 seconds loses its lock while its request can still arrive, and a sender that dies after a post and before it saves the cursor leaves those events to be sent again.
- Errors are swallowed; `AGENTBREW_DEBUG=1` prints them.

`npm run docs:proof` reads the per-install totals back for the README Proof
section when a personal PostHog query key and project id are set
(`AGENTBREW_POSTHOG_QUERY_KEY` and `AGENTBREW_POSTHOG_PROJECT`, or the
Keychain items `agentbrew` / `posthog_query_key` and `posthog_project_id`;
never commit them). It queries the PostHog EU query API
(`AGENTBREW_POSTHOG_QUERY_URL` overrides the host) and keys each install by a
salted hash, never the install id. With no key or no network it prints one
`note:` line and keeps the local aggregate (`src/docs/proof-posthog.ts`).

## Logs

| Log | Path | Written by | Content |
|---|---|---|---|
| Event log | `~/.local/share/agentbrew/logs/events.jsonl` (or `AGENTBREW_EVENTS_FILE`) | `src/core/events.ts` | Content-free JSON lines: one per command run, sync, scheduled repair, and error. Over 2 MiB it is cut to its newest 1 MiB, in whole lines. See [Events](#events). |
| Repair log | `~/.config/agentbrew/repair-log.json` | `src/repair-log.ts` | What the scheduled repair fixed since you last ran a command. `agentbrew status` prints a summary and clears it. |
| Sync errors | `~/.config/agentbrew/sync-errors.json` | `src/core/errors.ts` | The errors of the last sync, with messages. Stays local. |
| Scheduler output | `~/.local/share/agentbrew/logs/launchagent.log`, `launchagent.err`, `cron.log`, `auto-sync.log` | the LaunchAgent, cron, systemd timer, or watcher | Raw output of `agentbrew fix`, trimmed to the newest lines past 1 MB. |
| Agent step timings | see [`agent-perf.md`](agent-perf.md) | perf hooks | Per-step tool time for agent sessions. |

The event log is content-free by construction. `sanitizeEvent` keeps only
allow-listed fields. A string field is kept only when its value is in a fixed list
(command names, sync modules, drift types, error codes) or is a story ID, so
a path, server name, token, plain word, or error message can never reach the file.

Turn it off with `AGENTBREW_EVENTS=0`. Every test runs with it off
(`vitest.config.ts`), and `src/core/events.test.ts` asserts that.

## Events

| Event | When | Fields | Story |
|---|---|---|---|
| `sync` | each `agentbrew sync` that is not `--dry-run` | `ms`, `ok` (no error and exit code 0), `agents` (agents detected on this machine; 0 when the sync stopped before a deploy step), `secondsSaved` ([estimate](#how-much-it-helps)) | US08; `--rollback` US26, `--pull` US13, `--agentfile` US23, `--discover` US11 |
| `command` | each command run, `sync` and `fix` too. A run that throws, or whose action ends the process, still leaves one event, and its `ok` follows the exit code (a process `exit` listener writes it; the long-running `auto-sync watch` is left out); no run leaves two | `command` (the top-level name from `COMMAND_NAMES`, never an argument), `ms`, `ok` (exit code 0, or a finding), `finding` (only when true: `status --ci`, `--json` or `--fix`, `lint`, `memory doctor` or `memory sync-projects --check` ran to its end, found something and exited 1. For `memory doctor` this includes a dead daemon or a failed `--ready` or `--round-trip` check) | `storyForCommand` in `src/core/events.ts`; none for a command that serves no story |
| `repair` | each scheduled or manual `agentbrew fix` | `ms`, `ok` (no drift left), `driftBefore`, `repaired`, `remaining`, `types` (drift types left), `secondsSaved` ([estimate](#how-much-it-helps)) | US06 |
| `error` | each sync module error, and a repair that throws | `ok: false`, `code`, `module` | from the map below |
| `install` | once per machine: the first `scripts/install.sh run` that reaches its end (a re-run records none; an install that fails and rolls back records none) | `ms` (from the installer's start to the end of its `agentbrew status --ci` check; counted in whole seconds, so a multiple of 1000), `ok` (that check was clean; false when it found drift). The installer writes it after the question, so a yes given later (for example `agentbrew telemetry on` by an agent) does not send it | US01 |

Every event also has `ts` (ISO time), and `story` unless it is a `command` with none.
A command that throws or exits early still records one `command` event (see the table above). `scripts/metrics.sh` turns
the events into the rates in [`metrics.md`](metrics.md).

## Errors

Errors are captured locally: the message goes to `sync-errors.json`, and a
content-free `error` event goes to the event log. Each error event names the
user story it breaks, so `story_fail_rate` shows which story to fix first.

| Source | Story |
|---|---|
| `mcp` sync module | US03 Add an MCP server |
| `skills` sync module | US02 Install a skill |
| `rules` and `instructions` sync modules | US04 Share rules |
| `commands` sync module | US05 Cross-agent commands |
| `agents` sync module | US20 Agent definitions |
| `hooks` sync module | US21 Completions and hooks |
| `models` sync module | US16 Agentfile and project config |
| any other sync error | US08 Update everything |
| a scheduled repair that throws | US06 Drift detection |

The map lives in `storyForModule` in `src/core/events.ts`.

## Health check

`agentbrew status --ci` is the doctor (accepted push back: no
`scripts/doctor.sh` alias for a CLI command). It prints no color and exits 1
on drift. `agentbrew status` is the same check for people, and
`agentbrew status --fix` repairs what it can.
It runs one sync pass and prints the time of each step. The MCP heal runs
the MCP sync at most once. Drift that the pass did not change is listed as
"cannot fix automatically", each item with its fix.

Every drift item ends with its fix, for example:

```text
drift=1 status=failed
  kiro [mcp] missing server: srv1 — fix: agentbrew sync --only mcp
```

The fixes live in `DRIFT_FIXES` in `src/drift-fixes.ts`. Its type is a record
over every `DriftItem` type, so a new drift type without a fix fails `tsc`.

## Performance gate

`npm run perf:gate` (also a step of `npm run verify` and
`npm run verify:changed`) stops a PR that makes a tracked command slower.
`scripts/perf-gate.mjs` times each command in `scripts/perf-budget.tsv` in two
trees in the same run: your working tree and a checkout of the merge-base with
the default branch. It needs no stored baseline, so it works the same on every
machine.

- **Tracked commands**: `agentbrew --version`, `--help`, and `actions --json`
  from `dist/cli.js`, and the hook checks that run on agent Bash calls. Each
  hook gets a `git status` PreToolUse payload on stdin.
- **Fails when** the fastest run in your tree is more than 10% and more than
  3 ms slower than the fastest run at the base, and the paired runs agree; or
  when the fastest run is above the command's ceiling in the budget file.
  A ceiling that the base breaks too in the same run does not count: the
  machine is slow then, not your tree. The gate prints a note, shows the
  verdict `over-ceiling-at-base` for that command, and counts such commands
  in its summary line.
- **Paired runs**: each pass times base and head back to back; that is one
  pair. The median of (head - base) over the pairs must also be above the
  limit (10% of the base minimum, and 3 ms). Load hits both runs of a pair
  alike, so a clean tree stays near zero on a busy machine. When only the
  minimums differ, the gate passes and prints
  `load noise, not a slowdown` for that command.
- **How it times**: 2 warmups, then 15 runs per tree, base and head in turn,
  with a small fixed environment (`AGENTBREW_EVENTS=0`, `AGENTBREW_TELEMETRY=0`, `DO_NOT_TRACK=1`) and
  a scratch HOME, which also holds `AGENTBREW_EVENTS_FILE`. A command that looks slower is
  timed again, up to two more rounds.
- **Skips** when the diff touches no runtime path (the `PERF_GATE_PATH` lines
  of the base and head budget files; test files never count):
  `perf gate: skipped (no runtime change)`. `npm run perf:gate -- --force`
  times anyway.
- **Builds**: the CLI rows need `dist/`. The gate builds the base checkout
  once per commit (`PERF_GATE_BUILD`), and rebuilds your tree when
  `dist/build-info.json` is older than a build input. A warm run takes under
  30 s.
- **Queue**: timing runs through `heavy-run --exclusive` when it is on PATH.
  Inside a heavy-run slot (`heavy-run npm run verify`) it runs directly.
- **On a failure**: make the command faster. If the cost is intended, raise
  the ceiling and give the reason in the PR. A step above 10% in one PR also
  needs a `PERF_GATE_ALLOW=<name>:<reason>` line in the budget file; the next
  PR removes it. An allow line counts when the base budget file does not have
  the same line (same name and same reason). A line that the base has
  unchanged is stale: the gate stops before any timing and prints
  `remove this line from scripts/perf-budget.tsv: <line>`. The skip comes
  first: a diff with no runtime path still skips and only prints a note about
  the stale line, so a docs-only PR does not edit the budget file.
- **New hot-path command**: add its row to the budget file in the same PR.
  A command whose file does not exist at the base commit gets the ceiling
  check only. A row cannot leave the file without an allow line.
- **Exit 1 (a result)**: a command got slower, is over its ceiling, or fails
  in your tree; a row left the budget file; or an allow line is stale.
- **No silent pass (exit 2)**: no base commit (run `git fetch origin`, or set
  `PERF_GATE_BASE=<ref>`; `PERF_GATE_NO_BASE=1` checks the ceilings only), a
  base checkout at another commit, a failed build, a command that fails at the
  base, a budget file with no command or no runtime path, an allow line that
  names no command, a cache lock that another gate holds for too long, or any
  unexpected error.
- **The gate script itself**: a PR that changes `scripts/perf-gate.mjs` needs
  `PERF_GATE_ALLOW=perf-gate:<reason>` in the budget file, or the gate exits 2.
  The changed script judges its own PR, so the review must see the line.
- **Settings (env)**: `PERF_GATE_BASE` (ref to compare with),
  `PERF_GATE_NO_BASE=1` (ceilings only when no base resolves),
  `PERF_GATE_RUNS` (default 15), `PERF_GATE_WARMUPS` (default 2),
  `PERF_GATE_LOCK_WAIT` (seconds to wait for the cache lock, default 900),
  `PERF_GATE_HEAVY_RUN=0` (never call heavy-run; for tests),
  `PERF_GATE_SAMPLES=<file>` (one JSON line per command with every timed
  `[base, head]` pair in ms, to study the noise), and
  `XDG_CACHE_HOME` (where the base checkouts live).
- **Machine output**: `npm run --silent perf:gate -- --json` prints `base`,
  `base_ref`, `base_ref_date`, and per command `base_min`, `head_min`, `ratio`,
  `paired_delta_ms`, `over_ceiling_at_base`, and `verdict`. `estimator` names
  the rule (`min-and-paired-median`), `over_ceiling_at_base` at the top is the
  count, and `problems` lists each failure as text. A stale allow line prints
  `{"skipped":false,"ok":false,"problems":[...]}`.
- **Measured (2026-11-10)**: the perf step in one normal heavy-run slot while
  other gates ran, 20 clean runs and 20 runs with a seeded slowdown (13 ms
  more in one hook, about +25% to +35%). The 1-minute load was 6.5 to 36.5 for
  the clean runs (10 or more for 12 of them) and 5.9 to 10.3 for the seeded
  runs (10 or more for 1 of them). The three rules were judged on the same samples.

  | Rule | False alarms, 20 clean runs | Caught, 20 seeded runs |
  |---|---|---|
  | Two minimums alone | 2 | 20 |
  | Paired median alone | 1 | 20 |
  | Both must agree (the gate) | 0 | 20 |

- **Measured, small step under load (2026-11-10)**: the same method in a
  normal heavy-run slot, with every run started at a 1-minute load of 10 or
  more. 40 clean runs (load 10.1 to 49.2) and 20 runs with a smaller seeded
  slowdown: 13 ms more in one hook, +20% on the fastest run and +16% on the
  median run. A +12% step was the target; the seed came out larger. The load
  at the start of a seeded run was 10.0 to 28.4 for 14 of them and 42.8 to
  173.8 for 6 of them. A load spike over 100 covered 7 runs.

  | Rule | False alarms, 40 clean runs | Caught, 20 seeded runs |
  |---|---|---|
  | Two minimums alone | 8 | 15 |
  | Paired median alone | 6 | 17 |
  | Both must agree (the gate) | 0 | 13 |
  | 90th percentile of the paired differences | 40 | 20 |

  The gate missed 7 of the 20 seeded runs: 4 at load 10.0 to 21.1 and 3 during
  the spike. In one spike run it also named a hook that had no change. So in a
  shared slot the gate has no false alarms at load 10 to 50, but it is not
  reliable for a step under about 20%. A step that small can pass. A rule on
  the 90th percentile fails every clean run, so it is not an option.
- **Known limit**: a slowdown that hits only some runs (for example every
  third run takes 30% more) moves neither the minimum nor the median. The gate
  does not catch it. A test pins this.
- **Base checkouts**: detached worktrees under
  `~/.cache/agentbrew/perf-gate.noindex/<commit>`, built under a lock. If the
  process with the recorded PID started more than 10 seconds after the PID
  file was written, the gate reclaims the lock. If it cannot confirm the
  age of a live process, it waits. The current checkout, the newest other one,
  and any used in the last hour are kept.
  The gate removes only its own worktrees. It unlinks a symlink in the cache
  and never follows it. It removes a folder only when its own marker
  (`<commit>.ready`, or `<commit>.building` of a build that did not end) is
  there; a folder without one is left with a note, or stops the gate (exit 2)
  when it is in the way of the base checkout.
- **Field numbers**: the gate measures one machine before a merge. Numbers
  from real installs will be on the performance dashboard (link: to be added
  with the telemetry timing events).

## Review secret findings locally

The revamp daily report check warns on the Mac when G12 finds possible
secrets in chat history. It gives the owner the count and next steps on
standard error. That reminder stays outside the saved report block.

Run this from the agentbrew checkout for the rule kind, age, agent, and
whether each finding has been seen:

```sh
python3 revamp/read-report.py --secret-review
```

Replace a possibly exposed credential, then acknowledge the matching group
with `python3 revamp/read-report.py --secret-mark seen RULE AGENT DATE GROUP_ID`.
An acknowledgment keeps the finding open in G12. For a group you verified
contains only false matches, use `false` in place of `seen`. Use the group ID
printed during review. If any finding in the group changes, review the group
again before marking it. Groups labeled `other` stay open and cannot be
marked by this command.

The check reads the viewer's redacted finding list. It uses metadata for
the reminder and stores local review marks. It never displays matches or
chat text. AgentsView v0.52.0 provides listing and rescanning. To request a
rescan in the viewer, run `agentsview secrets scan`. Review candidates
locally without revealing values.
[AgentsView secret commands](https://github.com/kenn-io/agentsview/blob/v0.52.0/docs/commands.md)

## Daily failure count (owner Mac)

The revamp daily report shows how many tool failure groups came back. The
[publish steps](../revamp/STORIES.md#publish-the-s20-report) run it:

```sh
python3 revamp/record-report.py --friction
# New repeated failure groups: 3
```

- **What it runs:** `agentsview friction run --json`, which builds the digest of
  each complete day that has none, then `agentsview friction patterns --kind error`.
- **Stale archive:** when `agentsview session list` shows no session of the last
  2 days, the line says `not available` and nothing is saved for that day.
- **A group** is one error pattern seen in two or more sessions. It is new the
  first time it is counted, so the first count is the whole backlog.
- **Once a day:** a second run on the same day prints the same count.
- **Stays local:** the output is one number. `~/.local/state/revamp/friction-groups.json`
  keeps the date, the count and pattern hashes, never failure text.
- **Turn it on once:** the Friction Log is off by default in the viewer. Run
  `agentsview friction run` in a terminal and answer yes. Until then the line
  says `not available`. A viewer that does not answer gives the same line.
- **Read a group:** `agentsview friction patterns --kind error`, on this Mac only.
- **Stop:** if most groups are noise after 14 days, drop the publish step and
  set `[friction] enabled = false` in `~/.agentsview/config.toml`.

## Viewer outcome limits (owner Mac)

The Mac runs AgentsView v0.52.0. The latest official release checked on
27 December 2026 was v0.53.0. Both fixes below merged after that tag.
[Official releases](https://github.com/kenn-io/agentsview/releases)

### G11 measures finished chats marked abandoned

The viewer can treat a final `/compact` as a prompt with no reply. G11
uses recorded message roles, compaction flags, and local-command tags to
find a reply before that tail. A `/compact` row counts as a local command,
also when the archive stores it as a plain user row. It needs a reply without
a tool call before it. A recorded unanswered prompt or error stays
out of this count. An ambiguous abandoned chat goes in `not_known`. The
limit is two missed outcomes.
[Upstream PR 4427](https://github.com/kenn-io/agentsview/pull/4427)

### G19 measures nonzero Codex exits the viewer missed

G19 counts per session (owner answer of 27 December 2026). Codex keeps the exit
code of each finished command in its own session file. The reader reads that
file (plain or `.zst`; the latter needs the `zstd` command). For each session it
takes the commands with a nonzero exit, subtracts the calls the viewer marked as
failed in that session, and stops at zero. The gap is the sum over the sessions
of the last 14 days. The limit is ten. No command needs an owning call.

The sum is a floor. A mark on a call that ran no command (a failed patch, for
example) also cancels one command failure in its session.

**Exit 1 counts.** A search with no match exits with 1, and so does a failed
test or build. The file does not say which one it was. Leaving out exit 1 would
hide real failures, so the gap counts it. `--details` shows it in its own
column, `commands_exit_one`, beside `commands_other_nonzero_exit`.

**Minimum volume: 5,000 finished commands with an exit code**, from the session
files. Fewer is `too little data`, so a window with no files cannot close the
gap. When more than 10% of the finished commands have no exit code, the gap is
`not readable`. `sessions_without_file` sits beside `sessions_with_file`: those
sessions add no command, and their failures are not in the sum.

**Why files are gone.** Orca has a setting, **Delete Claude Code and Codex
chats with workspaces** (in its agent settings, off by default). When it is on,
removing a workspace permanently deletes the chats that ran in it: the Codex
session file and Codex's own thread record. Orca also deletes the chats of
workspaces that were removed before you turned it on. AgentsView keeps what it
already read, but not the exit codes. `calls_without_file_in_removed_folder`
counts the calls without a file whose session folder no longer exists. On
27 December 2026 it was all 45,375 such calls of the last 14 days. Deleted chats
do not come back.

**The exact per-call count is a detail.** `--details` still prints it
(`viewer_misses`, `not_known`, `upper_bound`). It uses recorded failure status
and the structured exit codes of each call, and counts each call once. A
completed command with no structured exit code goes in `not_known`. A command in
a session file belongs to a call only when its recorded id is that call's id:
order proves nothing, because a background command can end after its call
returned. A command with no such owner counts in `commands_without_owner`. On
27 December 2026 this count knew only 17,697 of 64,731 calls, so it cannot gate
the gap.

With `--events`, a command counts only when its recorded end time is in the window.

PR 4539 covers direct Codex shell calls. AgentsView already has a report for
nested `exec` results.
[Upstream PR 4539](https://github.com/kenn-io/agentsview/pull/4539) ·
[Upstream issue 5217](https://github.com/kenn-io/agentsview/issues/5217)

### Measure the gaps

From the agentbrew checkout, run:

```sh
python3 revamp/viewer-outcomes.py G11 --details
python3 revamp/viewer-outcomes.py G19 --details
# Sessions started after the Mac's 26 December hook rollout, at 22:30 EST.
python3 revamp/viewer-outcomes.py G11 --events --since 2026-12-27T03:30:00Z --details
python3 revamp/viewer-outcomes.py G19 --events --since 2026-12-27T03:30:00Z --details
```

The reader opens the local archive in read-only mode and prints counts only.
The gap table uses sessions started in the last 14 days. It needs the
minimum volume and at least 90% coverage. For G11, this coverage rule also
applies to abandoned chats on their own. G11 closes only when confirmed misses
plus unknown outcomes are at or below the limit. The gap table shows that
worst-case total. G19 uses the per-session sum above. The reader shows
`viewer_misses` and `not_known` separately, along with their sum in
`upper_bound`.

G21 limits the agent history (Claude Code chats and the AgentsView archive) to
25 GB. All of it stays searchable. Check the size each month with
`bash revamp/usage-gaps.sh`.

The event-time check uses Claude end times and Codex call or result times.
It includes events from chats that started before the cutoff.

### Baselines

These readings use different definitions. Compare new readings with the
baseline for the same definition.

| Series | Definition | Baseline on 26 December 2026 (EST) |
| --- | --- | --- |
| G11, earlier | Abandoned chats whose last user text began with the SessionStart hook marker | 77 at 22:22 |
| G11, recorded evidence | Abandoned chats with a recorded terminal compaction or local command after a reply | 0 confirmed at 22:56. Of 2,308 Claude chats, 78 lacked evidence, including 77 of 79 abandoned chats. |
| G19, earlier | Unmarked result rows with nonzero exit text | 383 at 22:22 |
| G19, recorded evidence | Distinct calls with a known nonzero exit and no recorded failure | 960 confirmed at 22:56. Of 57,796 Codex calls, 40,240 lacked evidence. |

Both recorded-evidence baselines are below the required coverage.

Readings on 27 December 2026, with the `/compact` rule and the per-call owner rule:

| Gap | Reading | Coverage |
| --- | --- | --- |
| G11 | 81 worst case: 73 confirmed misses and 8 unknown | 2,212 of 2,220 chats. No abandoned chat is unknown. |
| G19 | 1,002 confirmed misses | 17,697 of 64,731 calls. Not readable. |

## Chat facts

Orca can delete a chat file some hours after its workspace is removed (see "Why
the files are gone" above). The exit codes and hook refusals go with it. The
`chat-facts` Stop hook keeps them as numbers.

**When.** At a stop of Claude Code or Codex, a short process reads every chat
file that changed since the last run, then ends. A stop starts none when the last
one started less than 10 minutes ago. Any stop covers all chats, so a chat that
died without a stop gets its row at a later stop of another one. The
stop never waits for it. Nothing runs on a schedule and nothing stays running.
The first run reads every file that is still on disk (26 seconds for about 1,700
chats on one Mac); a run with no changed file takes under 1 second.

**Where.** `${XDG_STATE_HOME:-~/.local/state}/agentbrew/chat-facts.sqlite3`,
table `facts`, readable by you only. It is never sent anywhere. Turn it off with
`HOOK_BYPASS_CHAT_FACTS=1`, or add `chat-facts` to `disabled:` in the hooks
overlay.

| Column | Meaning |
|---|---|
| `session_id`, `agent`, `model` | The id that AgentsView uses, `claude` or `codex`, and the last model |
| `day` | The day of the first record (UTC) |
| `repo` | The repository name, never its path |
| `commands` | Claude: `Bash` calls. Codex: finished commands |
| `exit_1`, `exit_higher` | Commands that exited 1, or with a higher code |
| `failures` | All failed tool calls, commands included; refusals are not failures |
| `refusals` | Calls a hook, a permission rule or the user refused (Codex: hook only) |
| `compactions` | Times the chat was compacted |
| `tokens` | Claude: input, cache and output tokens of this file. Codex: its last recorded total |

A subagent has its own file, so it has its own row. The table also keeps the size
and time of each file, to skip a file that did not change.

**Limits.** Only chats that still have a file get a row. A Codex file that Codex
already compressed is not read. A new record format gives zeros, not an error.

**Measure.** This prints the share of the AgentsView sessions of the last 7 days
that have a row, and the size of the largest of those rows. From the agentbrew
checkout, run:

```sh
python3 hooks/lib/chat-facts.py coverage
```

The goal is at least 95% of new sessions, at 1,024 bytes or less for each.

## Session cost by repository and day

Run this from the checkout. Replace `12` with the number of PRs merged in
the same repositories over the last 14 days.

```sh
python3 hooks/lib/session-cost.py --merged-prs 12
```

The reader opens AgentsView and [chat facts](#chat-facts) in SQLite
read-only mode. It does not contact GitHub. Keep the output local because
it includes repository names. It reads no message text.

The report includes Claude and Codex sessions that started in the last
14 days. Each session counts once. Subagents use their oldest available
in-window parent's viewer project and UTC start day. Session hours add up
even when sessions overlap. Missing end times contribute zero hours.

- `fresh` includes input and cache writes. `cached` counts cache reads.
  `output` counts generated tokens. Repeated Claude message and request
  ID pairs count once. `usage` counts sessions with token records.
- `failed` and `refusals` sum the recorded chat facts. `facts` counts
  sessions with a facts row. A group with no rows shows `NA` for both.
  Compare `facts` and `usage` with `sessions` to spot partial totals.
- `tokens_per_merged_pr` divides all three token columns in the total row
  by the supplied merge count. Zero merges give `NA`.

Issue links fell below the 40% threshold in [#2947](https://github.com/fyodoriv/agentbrew/issues/2947).
Branch numbers, viewer PR links, workspace numbers and merged branches
gave cumulative coverage of 18.73%, 19.97%, 20.05% and 20.13%.
The report therefore groups by repository and day only.

## Weekly metrics share (opt-in)

The only data that can leave the machine. It is off by default, and it
carries numbers only: never content, paths, or names.

**Provider contract.** Each tool writes one file per ISO week to
`~/.local/share/<tool>/metrics/weekly-<YYYY-Www>.json`. The file matches
[`src/metrics/weekly-metrics.schema.json`](../src/metrics/weekly-metrics.schema.json):

```json
{ "tool": "agentbrew", "version": "0.4.0", "week": "2026-W43",
  "machine_id": "<32 hex chars>", "metrics": { "sync_runs": 12, "sync_ok_rate": 1 } }
```

Only `tool`, `version`, `week`, and `machine_id` are strings, and each must
match a strict pattern. Every metric is a number. `machine_id` is random and
made on this machine (`~/.local/share/agentbrew/metrics/machine-id`, mode
600). A sibling tool copies the schema file as is. A file that fails the
schema is never sent; `share` names it and skips it.

**agentbrew metrics.** From the last 7 days of the event log: `sync_runs`,
`sync_ok_rate`, `sync_p95_ms`, `repair_runs`, `drift_repaired`,
`commands_run`, `errors_total`, and `errors_usNN` per user story.

**Command.** `agentbrew metrics share` writes agentbrew's provider file,
collects every valid provider file, and prints the exact payload.

| Step | What happens |
|---|---|
| First run | Dry run: prints the payload, sends nothing. |
| Later runs | Sends to the sink. `--dry-run` always previews; `--send` skips the preview. |
| `--sink <spec>` | `dir:<path>` copies files to `<path>/<tool>/<machine_id>/`. `git:<path>` commits only those files and leaves other staged changes intact. You push the commit. `none` sends nothing. Saved. |
| `--schedule weekly` | The scheduled `agentbrew fix` sends once per ISO week. `--schedule off` stops it. Saved. |

The base repo sets no sink. An org overlay or plugin sets
`AGENTBREW_METRICS_SINK` (same spec). A saved `--sink` wins over it. The
config lives in `~/.config/agentbrew/metrics-share.json`.

`AGENTBREW_EVENTS=0` turns off the event log, the provider file, the share,
and the schedule. Tests: `src/metrics/weekly.test.ts` (including the "no
strings except the four" check).
