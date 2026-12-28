---
description: Start agentbrew (agent config state, what needs you, next step) and walk the user through it
allowed-tools: Bash(agentbrew:*)
---

Run `agentbrew` with no arguments. If `agentbrew` is not on PATH, offer to install it with `brew install fyodoriv/tap/agentbrew`, or by following https://github.com/fyodoriv/agentbrew/blob/main/INSTALL.md, and run it only after the user says yes. The npm package is frozen at an old version. `agentbrew` is safe and fast: it reads local files only, makes no network calls, and changes no agent config. In a person's own terminal it may ask the telemetry question (`[y/n]`, only when a project key is present, at most 3 times); an agent run never sees it. It prints the agents, MCP servers, skills, last sync, drift, and the drift-repair job, then a `Next:` line with the exact command and a `Then:` list.

Then, answer first:

1. One line: are this machine's agents in sync? Say "Nothing needs you now" when the screen says so.
2. Each `Next:` and `Then:` item: say in plain words what the command does and what changes for the user. Run it only after the user says yes:
   - `agentbrew init`: first setup. It detects agents, installs the recommended set (downloads), and schedules drift repair.
   - `agentbrew install --recommended`: installs the recommended skills and MCP servers (downloads).
   - `agentbrew sync`: deploys skills, MCP servers, rules, and commands to every agent and repairs drift. Show `agentbrew sync --dry-run` before you ask.
   - `agentbrew auto-sync install`: starts the background drift-repair job. If the user does not want it, run `agentbrew config set autoRepair off`, and nothing proposes it again.
   - `agentbrew status --fix`: repairs drift and reinstalls the drift-repair job when it points at an old path.
   - `agentbrew memory fix`: reinstalls the memory background service.
   - `agentbrew setup`: asks for MCP API keys. The user must run it in their own terminal (interactive prompts).
   - `agentbrew mcp probe --deep`: installs and calls each MCP server to find the failing one.
   - A `launchctl` command: give it to the user to run in their own terminal.
   - Any other fix (for drift that sync cannot repair): it is the fix `agentbrew status --ci` names for that drift. Explain it the same way.

## Setup and recovery

Ask before changing the user's setup or data.

- `agentbrew mcp status` shows which servers need credentials or setup.
- `agentbrew agents list` shows which agent definitions reached each tool.
- `agentbrew agents add-source <label> <path>` registers a directory of external definitions.
- `agentbrew rules remove <name>` removes an installed catalog rule from shared rules.
- `agentbrew completions uninstall [shell]` removes the installed completion script for the selected shell.
- `agentbrew hook remove` removes both Git and shell hooks. Use `--git` or `--shell` to remove just one.
- `agentbrew memory disable` disconnects shared memory and keeps the local database.
- `agentbrew memory pack list` finds available packs and their IDs.
- `agentbrew memory pack verify <id>` previews changes before a pack install or refresh.
- `agentbrew memory pack install <id>` installs or refreshes one pack.
- `agentbrew memory pack uninstall <id>` previews deletions. Show the result and ask before adding `--confirm`.

## Other requests

To change a setting the user asks for, run `agentbrew config` (each setting, its value, its source, and the allowed values). Then run `agentbrew config set <key> <value>`: it checks the value and saves it. Never hand-edit `~/.config/agentbrew/state.yaml` or generated agent config under `~/.claude/`. If the user does not want this command, run `agentbrew config set builtinCommands off`.

When the user asks to add Chrome's Modern Web Guidance, use `agentbrew install modern-web-guidance` for browser features and Chrome extensions.

When the user asks to clear a stale command directory after removing its Agentfile entry, preview `agentbrew remove <registered-command-directory> --dry-run` and use the same command without `--dry-run` to remove the registration. The source files stay on disk.

If your session lacks the project document list, run `agentbrew sync` and start a new Claude Code or Codex session. See the [startup hook guide](https://github.com/fyodoriv/agentbrew/blob/main/docs/hook-protocol.md#manifest-schema) for Codex hook trust and the manual command for other agents.

When the user wants Claude Bash scripts to protect shared Git work, use the [Git script guard](https://github.com/fyodoriv/agentbrew/blob/main/docs/hook-protocol.md#guard-git-calls-from-scripts). Preview the opted-in hook with `agentbrew sync --dry-run`, then apply the approved setup with `agentbrew sync` and start a new session.

When the user asks to send chat messages themselves, enable the optional rule with `agentbrew install chat-drafts-only`. Preview with `agentbrew sync --dry-run`, then run the approved sync.

When the user asks to turn on a footer for running work, watched answers, and
their next action, use `agentbrew install status-footer`, then
`agentbrew sync --only rules`.

Every other action: run `agentbrew actions --json`. It lists every command (generated from the CLI), its arguments, and three notes:

If a source checkout stays busy after a refresh stopped, follow the [source lease recovery guide](https://github.com/fyodoriv/agentbrew/blob/main/docs/source-lease-recovery.md).

- `terminal_only`: only the user can run it. Give them the exact command for their own terminal.
- `confirm`: it is hard to undo. Say what it changes, and run it only after the user says yes.
- `agent_note`: what you must do differently, for example a `--dry-run` to show first.

When the user asks what agentbrew sends, or wants telemetry on or off ("does agentbrew phone home?", "stop the tracking"): run `agentbrew telemetry status` and `agentbrew telemetry send --dry-run` and show both. Run `agentbrew telemetry off` or `agentbrew telemetry on` only after the user gives that answer themselves; `on` prints one example event and the privacy promise, so show them. Nothing is sent unless the user said yes. PostHog sees the request IP address like any web server; the location lookup is off.

When the user asks whether cached Git-backed MCP sources have fallen behind, run `agentbrew status --verbose` and show the known lag against saved upstream refs.

When the user asks whether native Claude publication needs review, run
`agentbrew status --verbose` and relay the publication status line. Leave
the record in place and treat any writer activity as unknown. If status
cannot load Agentbrew state, the record status is unknown.

When the user asks how much agentbrew helps ("how much time does agentbrew save me?", "is agentbrew worth it?"): run `agentbrew metrics --days 30` and show the "Estimated time saved" line. Say that it is an estimate (3 seconds per detected agent for each sync, 5 seconds per drift item a repair fixed), modelled with the Keystroke-Level Model and not timed with people.

When the user wants Claude to catch incomplete task entries during an edit, use the [task edit hook](https://github.com/fyodoriv/agentbrew/blob/main/docs/hook-protocol.md#check-task-files-after-an-edit). Preview the opted-in hook with `agentbrew sync --dry-run`, then apply the approved setup with `agentbrew sync`.

If agentbrew fails, surprises you, or could clearly work better, offer once to report it (CONTRIBUTING.md "Report problems and ideas"). Show the user the exact text, and post only after they say yes.


In Claude Code and ChatGPT Work/Codex, use the shared memory lifecycle in the
loaded global instructions before context-dependent advice and at session end.
When configured memory is unavailable, name the failed tool, report "shared
memory unavailable", and continue with current source documents. Retry a timed-out read once. Deterministic local status remains usable.
