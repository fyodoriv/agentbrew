# Drift detection details

Details behind [Drift detection](../README.md#drift-detection).

## Agent definitions

`agentbrew status` checks definitions in existing agent folders that sync targets.
It skips agents marked as undetected, including those listed in `excludeAgents`.
Their folders stay unchanged.

## Built-in commands

Status checks for missing built-in commands even when the shared commands folder
is empty or absent. A personal command with the same name takes precedence.
Status checks each filename once and accepts local edits. Turning built-ins off
removes the requirement for the bundled commands.

## Scheduled repair

A heal counts only when the server passes the re-probe. Only failed servers with a heal attempt are re-probed, plus, after a sync heal, other failures that were not suppressed or deferred. A suppressed or deferred server starts once per tick.

Each pair keeps its last 20 heal attempts plus a total count, so the file stays small; `agentbrew status --verbose` shows the total for each pair whose history was trimmed. A server that rejects its credential or is logged out shows as `MCP login` with its login command, not as failing. A server with no ok probe for more than 24 hours becomes `mcp-stale` drift, so `agentbrew status --ci` fails on a real outage but not on a short timeout while the machine is busy.

When load per core is above 1.0, the tick does not heal timeouts. The snapshot marks each one with `healDeferred` (time and reason), and `agentbrew status` shows it as `MCP heal: N deferred`. On macOS, LaunchAgent repair uses the active Dotfiles source from its managed `~/.config/dotfiles/env.sh` file, and falls back to `DOTFILES_DIR` only when that file names no existing checkout.

A caller's shell (for example an agent shell pointing `DOTFILES_DIR` at a development checkout) never changes a plist. It accepts Dotfiles' secure shim-first PATH repair, so a Chezmoi worktree is not replaced with a guessed checkout. It also adds `LANG=C.UTF-8` to any `com.agentbrew.*` LaunchAgent without a locale, because launchd sets none and the Dotfiles `awk` shim (Homebrew gawk) then fails unanchored regex matches.

Repair rewrites the plist and reloads it; a job you disabled stays disabled.
The same check reports a written `com.agentbrew.*` job that launchd did not load.
It asks `launchctl list` once, and asks more only about a job that is not there.
All these probes share a 5 s limit. A job that gets no answer is unknown, not
loaded: `agentbrew fix` says so, does not count it as repaired, and does not
print `All drift resolved`. It exits 1 if it was trying to repair that job.

On macOS, scheduled repair can enter Dotfiles' shared machine queue before it
runs sync or MCP probes:

```bash
agentbrew config set scheduledRepairQueue heavy-run
agentbrew auto-sync install
```

The setting defaults to `direct` for standalone installations. Selecting it
does not rewrite the installed job; `agentbrew status` reports queue-route drift
until installation or repair applies the selected route. The queue runner comes
from the active Dotfiles source described above. If that runner is missing,
cannot execute or refuses work, repair fails before its payload starts, with
no direct fallback. Slot limits and queue priority remain Dotfiles policy.
Invalid queue values and unavailable existing state refuse job generation with
a fixed policy error. A genuinely missing state file or a valid legacy state
without this field retains the direct default.

The queued job keeps the selected Node, working folder, interval, logs and
enabled state. It refuses a nonempty incoming `HEAVY_RUN_HELD` with exit 78;
it never copies or clears a lease to force admission. A queued RunAtLoad job
can finish only after a caller's exclusive reservation is released. Observe
its fresh completion after that release. To return to immediate scheduling,
set `scheduledRepairQueue direct` and reinstall the job.

To repair manually:

## Status output

**One list of checks.** `agentbrew sync`, `agentbrew status`, `status --fix`, and `status --ci` run the same drift checks. So `status --ci` also fails on a server that has had no ok probe for a day (`mcp-stale`), an old catalog pin, a Playwright server without `--isolated`, missing MCP permissions, and a changed Claude Code plugin. A machine without the program or the server does not fail: an old probe record counts only while a detected agent still has that server, and a plugin record counts only when Claude Code is detected. `status` lists items with no section of their own under `Needs attention`. The CLI build check runs in `status` only.

**What a repair says at the end.** `status --fix` and the scheduled repair print `All drift resolved` only when nothing is left that `status --ci` fails on. They list what no repair step handles under `need your attention`; these lines do not change the exit code. A step that fails is saved for `status`, with `~` in place of your home folder.

**Agent-session env.** `env-hygiene` drift flags vars such as `CLAUDECODE` that leak into child agent sessions. An agent session (for example Claude Code) sets `CLAUDECODE` in its own child processes. So when an agent runs `agentbrew status`, `CLAUDECODE` is in the process env, but that is not machine drift. If the caller is an agent session (`CLAUDECODE` set and no tty), or you pass `--ignore-session-env`, status prints it as a `warning:` line and does not count it as drift. If a shell startup file (`~/.zshrc`, `~/.zprofile`, `~/.bashrc`, and similar) exports `CLAUDECODE`, it is still drift: that file leaks the var into every session.

Every drift item ends with its fix (`— fix: <command>`). Each command run, sync, scheduled repair, and error also adds one content-free line to `~/.local/share/agentbrew/logs/events.jsonl` (`AGENTBREW_EVENTS=0` turns it off; the file is cut to its newest 1 MiB when it passes 2 MiB). These lines feed the anonymous [telemetry](../README.md#telemetry). See [`docs/observability.md`](observability.md).

**Instructions drift.** `instructions out of date` means the block between the `agentbrew:instructions` markers differs from what the next sync writes. The sync drops template sections whose headings your managed rules already have, including Agentfile rule layers. Status compares against that same text. `agentbrew sync` and `agentbrew status --fix` both deploy rules before instructions, so one pass clears this drift. An edit inside the block stays drift until the next sync.

When the global CLI runs from a git checkout (for example after `npm link`), `agentbrew status` also checks that its `dist/` is current. Each build writes `dist/build-info.json` with the commit it came from. If the checkout later moved to a commit that changes `src/`, `templates/`, `package.json`, `package-lock.json`, or `tsup.config.ts`, status reports `CLI build: stale` with the rebuild command. `agentbrew sync` prints the same warning before its status line or any sync work. Sync help and invalid options do not run that status check. The warning needs a build that includes this check; rebuild an older CLI once to enable it. `agentbrew status --fix` rebuilds inside a Git checkout.

Status also checks executable PATH entries that resolve to an agentbrew
`dist/cli.js`. It compares recorded builds to the saved upstream history.
For copies without a build commit it compares hook IDs and scripts.
Review the checkout before running the printed command. It builds the
checkout and links the entry to it, using the install prefix for global
npm packages. For a simple shell wrapper with a literal absolute target,
the relink command saves the wrapper as `agentbrew.bak` first. If that
backup file exists, the command stops before replacing the wrapper.
Move the previous backup to a free name before retrying. Status skips
dynamic scripts and the running build. It never executes PATH candidates.

For a standalone CLI copy, `status` warns when the build commit is missing. It can also compare a recorded commit with the saved `origin/main` in a known local Agentbrew checkout. The comparison uses local Git data and includes the hooks shipped with the CLI. Reinstall the copy through its original installation source. For a standard installation, see [Install Agentbrew](../INSTALL.md).

The `Auto-repair` line in `agentbrew status` shows what the scheduler really does, not only whether its file exists. It says `active` only after a successful run in the last 90 minutes. Other states:

- `not running` — the LaunchAgent plist or systemd timer exists, but launchd or systemd has not loaded it.
- `disabled` — launchd has the job disabled (for example, by an endpoint safe mode). `agentbrew auto-sync install` cannot load it until `launchctl enable gui/$UID/com.agentbrew.check` clears the flag. Do that only if the job was not disabled on purpose.
- `broken` — the job points at a program that no longer exists, such as a deleted `dist/cli.js` or a Node that `brew cleanup` removed. `agentbrew auto-sync status` names the missing program too.
- `stale` — the last run is older than 90 minutes.
- `failing` — the last run exited with an error. The line names the exit code and the log file.
- `not run yet` or `unverified` — no run history exists yet, or agentbrew cannot read it (Windows Task Scheduler).

Run `agentbrew auto-sync install` to reinstall and reload the job. It rewrites a stale cron line or Windows task.

On Linux and Windows, every job starts Node with `dist/cli.js`, as the macOS job does. On Linux without a systemd user session, `install` uses cron and removes the unit files. It first stops an older active timer. If that fails, or systemd cannot say whether an enabled timer runs, it adds no cron job and prints what to do. Without `crontab`, `auto-sync status` says the timer is `not running`. If `crontab -l` fails for any reason but `no crontab for <user>`, agentbrew leaves your crontab unchanged and says why.

On Linux, if the systemd timer may still run, `agentbrew auto-sync uninstall` keeps the timer and service files and exits with code 1. In a login session, run `systemctl --user disable --now agentbrew-check.timer`. When it succeeds, run `agentbrew auto-sync uninstall` again.

On macOS, agentbrew reads the job state from `launchctl print` and the last-run time from the job's log files. launchd, the user crontab, and the systemd user manager are per user, not per `HOME`.

Say `HOME` is not your home folder (a scratch `HOME` in a test or a sandbox). Then agentbrew never loads, unloads, enables, or restarts a launchd job. It never writes your crontab and never runs a changing `systemctl --user` command.

So your real jobs are untouched. Read-only checks such as `crontab -l` and `launchctl print` still run, so `status` shows your real jobs.

`auto-sync install` still writes its plist under that `HOME`; `memory enable` skips its plists. `agentbrew status --json` includes the same data in `autoRepair`.

**Which Node the job runs.** `agentbrew auto-sync install` and `agentbrew memory fix` (for the nightly memory maintenance job) write a Node path that survives a Node upgrade. They use, in order:

1. `AGENTBREW_NODE_BIN`, as written (links are not resolved), when it is a Node that runs. Use it to pick a Node on purpose, for example one your machine allows in background jobs. agentbrew also writes it into the job's environment, so a later rewrite from inside the job keeps it.
2. A link to the running Node that package managers keep current: the Homebrew keg link `<prefix>/opt/<formula>/bin/node`, fnm's `<fnm dir>/aliases/default/bin/node`, then `/opt/homebrew/bin/node` or `/usr/local/bin/node`. Node reports its own path with all links resolved, which on Homebrew is the versioned `Cellar` folder that `brew cleanup` deletes after `brew upgrade node`.
3. The running Node's own path (for example an nvm folder, or an fnm folder that is not the default). A job on fnm's `default` follows that alias when you move it.

The job's `PATH` starts with that Node's folder. When `agentbrew fix` rewrites the plist from inside the job itself, it does not unload the running job (that would kill it before the reload). It writes the plist, and a detached shell reloads the job after the run ends. An unchanged plist is not reloaded.

`agentbrew status` reports `launchagent` drift for a `com.agentbrew.*` job that runs Node in two cases. The job's Node no longer exists, or the job runs a versioned path while a link that survives upgrades points at the same Node. The repair for the memory job is `agentbrew memory fix`. `agentbrew fix` (the check job) or `agentbrew memory fix` (the memory job, reported as `memory-launchagent` drift) then rewrites the plist, so an existing job moves to the stable path on its next run.

**Which `cli.js` the job runs.** A Homebrew install writes the `<prefix>/opt/<formula>/…/dist/cli.js` path, which `brew upgrade` keeps valid. A job that runs a versioned `Cellar` path, or a `cli.js` that is gone, is the same drift, with the same repair commands. A job whose `cli.js` is gone cannot repair itself, so run `agentbrew fix` once from a terminal.

When scheduled memory maintenance stops, check
`~/.local/share/agentbrew/logs/mcp-memory-maintain.err.log`. Group the fixed
`stage=` lines by process ID. `upstream`, `backup`, and `success-marker` show
which step began. `complete` means the command finished the maintenance
steps. A final stage without a result helps locate an interruption. It
cannot identify which system condition caused it. Manual runs emit these
lines only with `AGENTBREW_MEMORY_MAINTENANCE_TRACE=1`. A maintenance plist
written before the trace existed has no `stage=` lines. `agentbrew status`
reports it as `memory-launchagent` drift; run `agentbrew memory fix` to
rewrite it.
