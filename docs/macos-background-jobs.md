# macOS background jobs

Use the launchd service label to identify a job. Keep automatic jobs only
when they deliver a service or recovery you need while your terminal is closed.

| Service label | What it does | When to run it |
| --- | --- | --- |
| `com.agentbrew.mcp-memory` | Starts the shared local memory MCP service at login and restarts it if it exits. Its executable is `uvx`. | Keep if you enabled managed shared memory and expect it ready when a client starts. A terminal-owned server needs its terminal to stay open and clients may need to reconnect. |
| `com.agentbrew.mcp-memory-maintain` | Runs `memory maintain` at 03:15 through Node. The maintenance path includes recovery backup checks. | Keep if you rely on automatic maintenance and backups. Manual use needs an explicit cadence and a successful backup check. The service and its maintenance schedule have separate labels. |
| `com.agentbrew.check` | Runs repair at load and every 30 minutes. It starts Node directly or uses the configured repair queue. | Optional. Keep for unattended drift repair. For occasional use, preview changes and use `agentbrew status --fix` when you want repairs. |
| `com.agentbrew.quota-sprint` | Legacy Bash timer. Checks existing worker deadlines every minute and considers new admissions every 15 minutes. | Use the [foreground quota sprint](../skill-plugins/workflow/quota-sprint/SKILL.md) for new sessions. Retire an existing timer from its original sprint directory when you are ready to checkpoint its workers. Routine Agentbrew repair skips this retired timer. |
| `com.agentbrew.ollama` | Starts and keeps the local Ollama server alive after explicit OpenCode local setup when the Ollama app does not already own startup. The executable is Ollama. | Keep one provider if you need models ready at login. For occasional use, start `ollama serve` in an active terminal and close it after your clients are done. |
| `com.agentbrew.watch`, `com.agentbrew.drift` | Old repair job labels. | Retired. Check ownership before using the existing legacy cleanup command. |
| `com.dotfiles.memory-sync-projects` | Dotfiles daily fallback for importing Claude project memory. A Bash job, separate from the memory service and database maintenance. | Keep if you rely on recovery after missed session hooks. Consider manual `agentbrew memory sync-projects` if those imports can wait. Review changes in Dotfiles. |

## Inspect without changing settings

- Read the plist under `~/Library/LaunchAgents` and check its `Label`,
  `Program` or first `ProgramArguments` entry, and trigger keys.
- Use `launchctl print "gui/$(id -u)/<label>"` to check that exact job.
  A scheduled job can be registered and idle between runs.
- Use System Settings to see the name presented to the user. Apple also
  documents `sfltool dumpbtm` for inspection. It may require authorization.
- `launchctl list | grep com.agentbrew.quota-sprint` prints nothing once the
  retired quota timer is removed. `agentbrew auto-sync install`,
  `agentbrew sync`, `agentbrew fix`, and `agentbrew auto-sync cleanup` never
  reinstall or reload it. Retire an old timer with `schedule off` from its
  original `SPRINT_DIR`. Keep the backup paths printed during retirement
  until you have verified the timer and its workers stopped. See the
  [quota-sprint skill](../skill-plugins/workflow/quota-sprint/SKILL.md).

## Why System Settings can say Bash

The plist `Label` is launchd's service identifier. System Settings uses
its own attribution. With a legacy job it can show the executable name
when it cannot attribute the item to an app or signing organization. The
first executable was `/bin/bash` for the quota timer. Adding a friendly
plist label or naming the script does not guarantee a different UI name.

A signed app bundle with `SMAppService` can give macOS an app identity.
Apple's legacy `AssociatedBundleIdentifiers` approach requires a known app
and matching signing Team Identifiers. App attribution can group jobs under
one name. It does not promise one independently named UI row per job.
A bundle adds signing, packaging, registration, and update work. Review
that separately if recognizable System Settings attribution is required
for the services you keep.

[Apple attribution guidance](https://developer.apple.com/documentation/servicemanagement/updating-helper-executables-from-earlier-versions-of-macos) ·
[Apple deployment guide](https://support.apple.com/en-mn/guide/deployment/depdca572563/1/web/1.0)
