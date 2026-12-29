---
name: agentbrew-status
description: >
  "is everything in sync", "what skills do I have", "check agentbrew", "what's deployed", "show status", "show my setup", "what commands can I type". Check agentbrew health, deployed skills and MCP drift. For repairs use sync-agent-config.
---

Check agentbrew health: agents, MCP servers, drift. Use when the user says
"what's deployed", "check agentbrew", "is everything in sync", "what skills
do I have", or "show status".

If `skillDescriptionBudget.error` appears, report the path and repair step.
Label any readable total as partial and keep the overflow warning.
Treat an excluded plugin list as partial. Never infer that missing data fits.
When status warns about skill descriptions, show the total, estimated limit
and largest sources from `skillDescriptionBudget`. Suggest trimming those
sources or disabling unused skills. A missing warning does not prove that
names, paths and descriptions all fit the current model.

## What You Do

Run health checks and report what's deployed. Interpret output — don't just
dump raw command output at the user.

## Quick Status

```bash
agentbrew status    # agents, MCP servers, skill sources — high-level overview
agentbrew status --fix     # detect drift and AUTO-REPAIR it
```

`status` shows what's configured. `status --fix` detects drift and fixes it in place.
Use plain `status` to check without repairing, or `status --ci` for CI gates (exit 1 on drift, no color).

## Drill Into Subsystems

```bash
mcpm ls                    # all registered MCP servers per intersection client
                           #   (the `agentbrew mcp list` wrapper was deleted in slice 5c — cli-removed-commands-allowlist: historical deletion note
                           #    of `delegate-mcp-to-mcpm`, PR #852 — use mcpm directly)
agentbrew rules show       # shared rules content
agentbrew status --verbose # skills per agent + per-source counts (was `skills status`)
agentbrew commands list    # deployed slash commands
agentbrew status           # also shows drift inline (no separate `diff` subcommand)
```

For native Claude publication, run `agentbrew status --verbose` and leave
the record in place. Writer activity is unknown. If state cannot load,
record status is unknown.

## Setup Overview and Commands

For "show my setup", "what commands can I type", or "what does /x do", see
[the setup map and command examples](references/setup-overview.md).

To send your own chats, use `agentbrew install chat-drafts-only`.
Preview with `agentbrew sync --dry-run`.

## Diagnose Drift

If `agentbrew status --fix` reports drift that can't be auto-repaired:

1. **Missing source** — a skill/command source path no longer exists.
   Run `agentbrew status` to see registered sources; remove stale entries with
   `agentbrew remove <source>`.
2. **Removed agent config** — agent was uninstalled or its config dir moved.
   Check `agentbrew status` for agents marked as "not installed".
3. **Permissions** — agentbrew can't write to an agent's directory.
   Check file permissions on the target path shown in the drift report.
4. **Broken symlink** — a skill symlink points to a deleted source.
   Run `agentbrew sync` to rebuild all symlinks (the global `sync` covers skills;
   there is no separate `skills sync --force`).

## Auto-Repair

Agentbrew includes automatic drift prevention:
- `agentbrew init` installs a macOS LaunchAgent that runs repair every 30 min
- `agentbrew status --fix` auto-repairs any drift it finds
- `agentbrew auto-sync watch` repairs on every file change (foreground)
- Check LaunchAgent: `agentbrew auto-sync status`
- The `Auto-repair` line in `agentbrew status` is `active` only after a recent successful run. `not running`, `broken`, `stale`, or `failing` means background repair is not working — tell the user and run `agentbrew auto-sync install`. `disabled` means launchd has the job disabled, often on purpose (endpoint safe mode) — tell the user; do not run `launchctl enable` without their approval

## Rules

- Drift repair is automatic — don't tell users to manually fix drift; run `status --fix`
- When reporting status, give context: summarize skills, agents, and drift from the command output — not raw JSON
- Use `agentbrew status` to show what's out of sync before deciding whether to repair

## Constraints (Do NOT)

- **Do NOT manually edit agent config files to fix drift** — run `agentbrew status --fix` instead; manual edits get overwritten on the next sync
- **Do NOT report raw command output** to the user — interpret it: summarize counts, highlight failures, explain what drift means
- **Do NOT ignore unresolved drift** — if `status --fix` can't auto-repair, diagnose the root cause (missing source, broken symlink, permissions) before moving on
