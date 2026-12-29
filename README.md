# agentbrew

[![license](https://img.shields.io/npm/l/agentbrew.svg)](LICENSE)

**One CLI that syncs skills, MCP servers, rules, and commands across every AI coding agent on your machine.**

Claude Code, Codex, Copilot, Goose, Kiro, Amp, and more — see the agent matrix below. Declarative `Agentfile`, drift detection, auto-repair. Companies ship private skills, rules, MCP servers, and hooks as signed plugins.

**Install or update with your AI agent (one step):** open Claude Code (or Codex) and say:

```text
Install or update agentbrew on this machine by following https://github.com/fyodoriv/agentbrew/blob/main/INSTALL.md (it updates an existing clone). Then run `agentbrew sync` so every agent gets the current rules. Audit the skills and commands already on this machine against these repos and propose adopt or merge for each one. From now on, extend these repos instead of building local copies. At the end, list anything that could work better and offer an issue or PR for each.
```

The agent explains what will change, asks your preferences, backs up your current agent settings, installs, heals drift, and restores the backup by itself if anything critical fails. Undo later with `bash scripts/install.sh restore`. Details: [`INSTALL.md`](INSTALL.md).

Or set it up in one line (clone, back up, install, heal, verify; it ends with the doctor, `agentbrew status --ci`):

```bash
git clone https://github.com/fyodoriv/agentbrew.git ~/agentbrew || git -C ~/agentbrew pull --ff-only && bash ~/agentbrew/scripts/install.sh run --yes
```

Pasting it again updates the clone. With Homebrew instead: `brew install fyodoriv/tap/agentbrew`. `--yes` accepts the plan that `install.sh plan` prints.

Requires Node.js 20.11+ and git. Shell hooks also require `jq`. Run
`brew install jq` on macOS or `sudo apt install jq` on Debian or Ubuntu.
`agentbrew init` and `agentbrew status` report a missing `jq`.
`agentbrew status --ci` exits with status 1 until it is on PATH.

**First run:** In a terminal, `agentbrew` runs `init` to detect agents, install recommendations and schedule drift repair. CI, pipes and agents only print `agentbrew init`. Skip setup with `AGENTBREW_NO_AUTO_INIT=1`. Run `agentbrew config set autoRepair off` to prevent installation, then `agentbrew auto-sync uninstall` to stop an existing job. `AGENTBREW_NO_AUTO_SYNC=1` skips installation once. `AGENTBREW_NO_SHELL_HOOK=1` leaves shell startup files alone. The installer applies your answers.

**One command after that:** `agentbrew` (no arguments) in the shell, or `/agentbrew` in an agent ([`commands/agentbrew.md`](commands/agentbrew.md)). It ships in the package, and every `agentbrew sync` deploys it, to Claude Code too.

Your own `~/.config/agentbrew/commands/agentbrew.md` or an Agentfile dir overrides it. `agentbrew config set builtinCommands off` or `agentbrew remove agentbrew` turns it off. With your own version present, `remove` deletes only yours.

It prints the state, what needs you, and a `Next:` line with the exact command for each fix. It reads local files only and changes nothing.

`agentbrew config` shows each setting with its value and source; `agentbrew config set <key> <value>` checks a value and saves it. Agents find every other command with `agentbrew actions --json`: one list generated from the CLI, with each command's arguments and whether it needs the user's own terminal or a yes first. agentbrew has no UI of its own, so every action runs through the CLI and agents; `src/action-parity.test.ts` fails when a command misses the agent path.

**Who it is for:** developers who use more than one AI coding agent and want one place to manage skills, MCP servers, rules, and commands.
**Documentation:** use the [ranked feature guide](docs/feature-guide.md) to choose what to enable. Find detailed instructions in the [documentation map](docs/README.md). Contributors and coding agents: start with [`AGENTS.md`](AGENTS.md).

## Use cases

- You use more than one AI coding agent and want the same skills, MCP servers, rules, and commands in all of them.
- You set up a new machine and want your whole agent setup back from one `Agentfile.yaml`.
- An agent update broke your config and you want it found and repaired without you.
- Your company ships private skills, rules, MCP servers, and hooks to every developer as a signed plugin.
- You want to know how big your always-loaded agent context is and where agent time goes.

## Sponsor

If agentbrew saves you time, you can [sponsor its author on GitHub](https://github.com/sponsors/fyodoriv). It keeps the work going.

## Features

With Node 22 and a running agent browser, [ui-ux-rankings](skill-plugins/workflow/ui-ux-rankings/SKILL.md) checks a background tab for browser and console errors, exceptions and failed requests. It waits for load and network idle, clears tab diagnostics and reloads without cache. Each run lists distinct causes from both loads with HTTP status and source locations when available. Addresses omit credentials, queries and fragments. Exit 0 means clean within that window, 1 means errors and 2 means incomplete capture.

For [Google Docs visual checks](skill-plugins/workflow/markdown-for-gdoc/SKILL.md#visual-verification-loop-absolute), add `--shots NEW_DIR` to the browser check. It scrolls paginated documents in a background tab and saves private PNGs. Use paged mode with each page fitting the capture viewport. Missing page elements or duplicate images stop capture.

The [feature guide](docs/feature-guide.md) ranks what ships by usefulness and attention cost. It includes activation steps, host limits, and links to the source and measured results.

Most developers use multiple AI coding tools. Each stores config in its own format (JSON, TOML, YAML, markdown). Add an MCP server: edit several config files. Add a skill: copy into each agent's skill directory.

Something breaks silently: nobody notices until a tool stops working.

- **One source of truth, every agent gets it.** Install once, deploy to every agent in its native format. Custom servers get the same treatment as catalog items.
- **Self-healing.** Background drift checks every 30 minutes. If an agent update or manual edit breaks the deployed config, it auto-repairs.
- **Never destroys your data.** Manual edits, user-added servers, custom rules — all survive every sync, update, and auto-repair.
- **Declarative.** Commit an `Agentfile.yaml` to your dotfiles; a fresh machine bootstraps in one command.
- **Curated 200+-item catalog.** It holds skills from [Vercel][], [Anthropic][], [obra/superpowers][], [Every Compound Engineering][], [gstack][], [Supabase][], [Trail of Bits][], [slavingia/skills][], and [awesome-design-md][]. The team overlay adds more when enabled.
- **Restore the last snapshot.** A real sync, `sync --pull` included, saves the previous configuration after workspace preparation succeeds. Run `sync --rollback` to restore it. Rollback ignores `--only`. The CLI rejects `--rollback` and `--dry-run` together.
- **Repo verification.** [`/verify`](commands/verify.md) detects the repo type,
  runs its gate, and reports the actual result for each changed repo.
- **Offline handoff.** [`/offline`](commands/offline.md) preserves active work
  in draft handoffs and stops only proved setup-owned resources. Use
  `/offline --dry-run` to inventory first. Missing controls or incomplete
  evidence produce `NOT SAFE`, never a shutdown guarantee.
- **Judged goals.** With `run-goal` installed, the Stop hook `goal-judges-before-stop`
  requires a fresh panel across model families and an overseer review.
  Owners can opt in to a [personal ChatGPT judge for a public patch](skill-plugins/workflow/run-goal/references/goal-judges.md#personal-chatgpt-judge-for-a-public-patch).
  This sends only the approved review text and patch to OpenAI. Write `Goal result: not met (<why>)` to stop honestly instead.
  Follow-up edits after the goal ends as met do not reopen the judging.
  How to run a round: [goal-judges.md](skill-plugins/workflow/run-goal/references/goal-judges.md).
- **Orca workers by default.** Inside the Orca multi-agent IDE, every
  `/goal` runs its work in Orca workers: Claude writes and Codex
  reviews, or the reverse. `grind` and `watch-issues` use workers only for a
  task with 2 or more independent parts or a required cross-agent review.
  To opt out, say "no workers", or put the line `orca_workers: off` in your
  rules or the repo's `AGENTS.md`. That line is an instruction to the agent,
  not an `agentbrew config` setting. Details:
  [orca-workers.md](skill-plugins/workflow/run-goal/references/orca-workers.md).


[Vercel]: https://github.com/vercel-labs/skills
[Anthropic]: https://github.com/anthropics/skills
[obra/superpowers]: https://github.com/obra/superpowers
[Every Compound Engineering]: https://github.com/EveryInc/compound-engineering-plugin
[gstack]: https://github.com/garrytan/gstack
[Supabase]: https://github.com/supabase/agent-skills
[Trail of Bits]: https://github.com/trailofbits/skills
[slavingia/skills]: https://github.com/slavingia/skills
[awesome-design-md]: https://github.com/VoltAgent/awesome-design-md

**What belongs in agentbrew.** agentbrew deploys agent config for work in any repo. A feature that reads or writes a user's career data, such as a standup report or a daily status update, belongs to careerbrew. agentbrew only deploys careerbrew's commands from careerbrew's own source (see "Commands that a repo owns" under [Agentfile](#agentfile)).

## Proof

<!-- proof:start -->
Every number below comes from `docs/proof/metrics.json`. `npm run docs:proof` writes that file and this section.
Each headline row is a field outcome: `real use` numbers come from the local, content-free event log that every real `agentbrew sync` and scheduled repair writes ([`docs/observability.md`](docs/observability.md)). The proof reads each machine's own log; the same log feeds the anonymous [telemetry](#telemetry).

| Claim | Theory | Metric | Result | Source |
|---|---|---|---|---|
| Sync is fast enough to run often | Under 2 s keeps a tool inside a user's flow (Nielsen 1993, response-time limits) | `sync` time, goal 2,000 ms or less | 3,952 ms (median of the last 20 of 982 syncs over 63 days) | `docs/proof/metrics.json`, real use |
| Sync works reliably | A low failure share is what makes background sync safe | failed `sync` runs, goal 5% or less | 0.4% (982 syncs, 2026-10-18 to 2026-12-25) | `docs/proof/metrics.json`, real use |
| Self-healing: the scheduled repair runs cleanly | A repair loop only helps when its own runs succeed | failed scheduled repairs, goal 5% or less | 1.7% (780 scheduled repairs, 2026-10-18 to 2026-12-24) | `docs/proof/metrics.json`, real use |
| Self-healing: drift gets fixed | Drift found and fixed by the loop is the outcome the claim promises | drift items the repair fixed | 63.1% (41 of 65 drift items seen by 780 repairs) | `docs/proof/metrics.json`, real use |

Field data comes from 1 machine(s), each named by a salted hash: `m-c525f1fce3` (982 syncs, 780 repairs, as of 2026-12-25).

Engineering health (from the code and the local gate, not field proof):

- agents with a full sync surface: 16 agents (agents with more than a skills folder in agents.yaml); local run, 2026-12-25, m-c525f1fce3 (darwin arm64)
- catalog entries: 282 items (skills, MCP servers, CLI tools, plugins, rules in src/catalog.yaml); local run, 2026-12-25, m-c525f1fce3 (darwin arm64)
- passing `npm run verify` runs: 66.7% (3 full npm run verify runs, 2026-10-18 to 2026-10-19); local run, 2026-10-19, m-c525f1fce3 (darwin arm64)
- uncached gate time, goal 300,000 ms or less: 408,466 ms (median of 2 passing uncached runs); local run, 2026-10-19, m-c525f1fce3 (darwin arm64)
- user files changed by a sync on a seeded home, goal 0: 0 files (most user items changed in one of the last 3 seeded-home runs (3 syncs each); npm run proof:user-files); local run, 2026-12-25, m-c525f1fce3 (darwin arm64)
- seconds from a cold install to a clean `agentbrew status --ci`, goal 120 or less: 10 s (scripts/install.sh run to a clean agentbrew status --ci); local run, 2026-10-27, m-c525f1fce3 (darwin arm64), scratch HOME

Median `agentbrew sync` time per day (real use, ms):

```mermaid
xychart-beta
  title "Median sync time per day (ms)"
  x-axis ["12-09", "12-10", "12-11", "12-12", "12-13", "12-14", "12-15", "12-16", "12-20", "12-21", "12-22", "12-23", "12-24", "12-25"]
  y-axis "ms"
  bar [1497, 1367, 4378, 6035, 20094, 23342, 12653, 80265, 1392, 7290, 16293, 1772, 3952, 1261]
```

Drift items the scheduled repair saw (real use). One item can count in more than one run. Honest gap: some were not fixed by the repair run that saw them.

```mermaid
pie title Drift items found by scheduled repair
  "Repaired" : 41
  "Not fixed by that run" : 24
```
<!-- proof:end -->

## Telemetry

agentbrew can send anonymous performance numbers to PostHog EU. You are asked at install; it is on only after you say yes (Enter counts as yes).
The maintainer reads the totals and averages (the dashboard is private) and uses them to catch a slow release.

**The question.** The installer asks it last, in your terminal: "Share anonymous performance numbers? [Y/n]". It shows what is sent, one example event, and the privacy promise first. It is asked only when a project key is present. A write-only project key ships in the repo. With none (a fork that empties the key file) nothing can be sent, nobody is asked, and the installer prints nothing about telemetry. With no terminal (an agent or a script runs the install) it asks nothing and nothing is sent; the next command you run in a terminal asks, and there only a typed `y` or `n` counts. That question never follows `--help`, `--version`, completion, or `--json` output. Unanswered, it comes back at most once a day and at most 3 times; after that only `agentbrew telemetry ask` shows it. A re-install or an update never asks again and never changes your answer; only `--no-telemetry` (or an opt-out variable) at a re-install turns a yes into a no. A yes covers only what happens after it: nothing recorded before the yes is sent.

**What is sent.** The command name, its duration, ok, error or finding, counts, the agentbrew version, your OS and CPU type, and a random install id. A sync also sends `agents` (how many agents are detected on this machine, the set a sync targets; 0 when the sync stopped before a deploy step; a number, never a name). A sync or repair also sends `seconds_saved`, an estimate (see "How much it helps" below). A finished install sends one `install` event: `duration_ms` (the time to a clean `agentbrew status --ci`, in whole seconds) and `ok`, nothing else. One event per command run, sync, scheduled repair, error, and finished install:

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

**The privacy promise.** Never a path, file name, host name, user name, argument, message, or content. No IP-based location. No person profile. PostHog sees the IP address of each request, like any web server. The location lookup (GeoIP) is off, and no location is stored. Every name that is sent (command, error code, sync module, drift type) comes from a fixed list in the code. The code that enforces this is `src/core/events.ts` and `src/core/telemetry.ts`.

**Say no, or change your answer.** Any one of these (`--no-telemetry` records no at install, with no question):

```bash
agentbrew telemetry off                        # records no; `agentbrew telemetry on` records yes
bash scripts/install.sh run --yes --no-telemetry
export AGENTBREW_TELEMETRY=0                   # at install: records no. Later: blocks every send
export DO_NOT_TRACK=1                          # the same; any value except empty or 0
```

Nothing is sent when `CI` is set, or when no project key is present. A send happens after a command (not after one with `--json`, a completion, or a hook), at most once a day, in a separate process that the command does not wait for; it gives up after 3 seconds. A failed or hung send never fails or slows a command.

**Inspect it.**

```bash
agentbrew telemetry status           # on or off, the reason, your answer and its date, the key source, pending events, last send
agentbrew telemetry send --dry-run   # the exact next request body, key hidden; sends nothing
```

**How much it helps.** The baseline is a person who has several AI coding agents and edits each agent's config by hand. agentbrew estimates the time it saves against that baseline:

| Action | Estimate |
|---|---|
| One sync that works | 3 seconds for each agent detected on this machine |
| One repair | 5 seconds for each drift item it fixed |
| A sync that fails | 0 |

Saved time is an estimate, chosen low, and modelled (Keystroke-Level Model), not timed with people; the method is in [`docs/observability.md`](docs/observability.md#how-the-estimate-is-modelled). Durations are measured. A `--only` sync counts only the agents its modules write to, and a repair counts every item it fixed. A sync that changes nothing counts the same as a full sync, because the sync does not report "nothing changed", so the number is a rough estimate. See the estimate for this machine (it reads the local event log and uploads nothing). The event log keeps about its newest 1 MiB, so the sum for a long window can be a lower bound.

```bash
agentbrew metrics --days 30   # prints "Estimated time saved, last 30 days: N min (...)"
```

**Org sink.** A company overlay can send the events to its own log system instead of PostHog (and, when it turns it on, agentbrew's own error log lines) with one settings file, `~/.config/agentbrew/telemetry-sink.json`. Error log lines go only to that org sink, never to PostHog. See [Org log sink](docs/observability.md#org-log-sink).

Full contract: [`docs/observability.md`](docs/observability.md#field-telemetry).

## Personal and corporate machines

agentbrew works the same way on both. What changes is what a company plugin adds and where your data may go.

| | Personal machine | Corporate machine (your work laptop) |
|---|---|---|
| Setup | this repo and your own Agentfile | the same, plus your company's signed plugin (`agentbrew-<org>`) |
| Company content | none | only from the company plugin: its skills, rules, MCP servers, and hooks. This public repo never names a company |
| Your data | stays on this machine; agentbrew has no server. It sends only the anonymous [telemetry](#telemetry) numbers, and only after you say yes | the same. **Company names and internal links stay private**: they live only in the plugin and in a local pattern file, and leak gates block a push or a GitHub post that holds one |
| Plugin trust | none needed | signed tags only, and each capability is denied until the plugin declares it ([Company plugins](#company-plugins)) |

**Corporate plugins.** A company plugin is a private repo named `agentbrew-<org>`. Its companions are `careerbrew-<org>` (career workflows) and `dotfiles-<org>` (machine setup). To find yours, ask your team for its `agentbrew-<org>` link, or run `agentbrew plugin list` on a machine that already has it. To build one, run `agentbrew plugin new <dir> --name <name>` and read [Company plugins](#company-plugins).

**Filing from the work machine.** Issues that the corporate machine opens in your own repos get the [`from-work-machine`](CONTRIBUTING.md#from-work-machine) label. On your personal machine, `agentbrew config set workMachinePickup on` starts a worker for each one.

## Install a skill or MCP server

With a current `agentbrew-hook` on PATH, sync lets Playwright start on demand.
The first connection saves discovery data. Later sessions start Playwright
when a request needs it. See [the MCP launch policy](docs/repo-map.md#on-demand-mcp-servers).

`agentbrew install quota-sprint` adds [`/quota-sprint owner/repo`](skill-plugins/workflow/quota-sprint/SKILL.md), which paces Orca workers across subscription windows.

```bash
agentbrew install debug                   # skill from the catalog (every agent)
agentbrew install debug --refresh         # update only this managed Git skill, keeping existing links
agentbrew install debug --recover-refresh # verify both copies after an interruption
agentbrew install modern-web-guidance     # browser compatibility, modernization, and Chrome extensions
agentbrew install orca-cli                # guide bundled with your installed Orca CLI
agentbrew install context7                # live library docs MCP (recommended, all agents)
agentbrew install sourcegraph             # enterprise code search MCP (token + instance URL)
agentbrew install --recommended           # recommended skills + MCP + rules, in one shot
agentbrew install agent-usage-guard       # a Claude Code plugin from the catalog, pinned to a commit
agentbrew install verify-everything       # a bundle: a named group of catalog items, installed together
agentbrew catalog --bundles               # list bundles and their members
agentbrew install review-tasks            # tasks.md /review-tasks: audit a task queue for stale or misprioritized work
agentbrew install lint-tasks              # tasks.md /lint-tasks; next-task, task-ops, setup and migrate come from tasks.md too
agentbrew install wrap-up                 # /wrap-up: deliver finished work, draft the rest as a leak-checked PR + task
agentbrew install review-pr               # /review-pr: review a PR with a per-run folder and a verify pass; posts only on your yes
agentbrew install sourced-calculations    # every computed number shows its inputs, sources, steps, and assumptions
agentbrew install --refresh-rules --dry-run   # preview catalog rule text updates (rules only); drop --dry-run to apply
agentbrew install @anthropic/mcp-proxy    # any npm package (auto-detected as MCP)
agentbrew install sqlite -- uvx mcp-server-sqlite   # any command as an MCP server
agentbrew install api --url https://api.example.com/mcp   # SSE/HTTP transport
agentbrew install --git https://github.com/org/mcp-server  # clone, build, auto-detect entrypoint
agentbrew install vercel-labs/skills      # add a GitHub skill repo as a source
agentbrew remove context7                 # auto-detects type, keeps personal MCP entries
agentbrew catalog --search security       # browse + search the catalog
agentbrew catalog --cli                   # list CLI tools
agentbrew catalog --cli --search review   # search CLI tools
agentbrew skills coverage --builtins      # require in-repo skill eval coverage
agentbrew skills validate                 # check SKILL.md frontmatter and body (exit 1 on errors)
```

The opt-in `orca-cli`, `orca-computer-use` and `orchestration` catalog skills
come from the installed Orca CLI. Install Orca first, then install the
skills you want. Use `--local` for the current project's `.agents/skills`.
Orca writes the shared copies and links for the agents it detects.
Outside Orca on Linux, put `orca-ide` on your `PATH`.
`agentbrew sync --only skills` asks Orca to refresh existing bundled copies
for your user and current project. This includes a guide installed only for Claude.
Orca keeps customized copies and reports
skips. If Orca cannot refresh its skills, Agentbrew warns and continues syncing.
To inspect a skip or verify the match, run
`orca skills update --all --dry-run`. Add `--local` for project copies.
See the [browser routing rule](templates/AGENTS.md#browser-work) for which
skill to use in each session.

`agentbrew catalog show <name>` previews a skill. The preview skips a
`SKILL.md` that links outside its skill folder.

To verify handoff in OpenHands, install it with `agentbrew install handoff`
and run `bash revamp/agent-check.sh openhands` from an agentbrew checkout.
The [S22 handoff row](revamp/STORIES.md#required-agents) reports whether
the installed OpenHands CLI's SDK discovers the skill.

If a catalog install reports that setup is missing, it exits with status 1. Run `agentbrew init` before you retry. If any item of `install --recommended` fails, the run names the failed items instead of printing `✓ Recommended setup complete.`, and it exits with status 1. A catalog CLI tool whose command folder is missing also exits with status 1. If a rule install reports that shared rules are missing, run `agentbrew rules init` first.

The first `agentbrew rules init` can seed shared rules from an existing agent’s rules file. Review `~/.config/agentbrew/shared-rules.md` before you deploy it to other agents.

**A removed skill leaves your global Agentfile.** `agentbrew remove <skill>` also takes the name off the `skills:` list. A skill that ships with agentbrew keeps its folder: the command adds it to `skillsOff:` there, and deleting that line turns it on again. For other skills, a skill folder or `recommended: true` can still provide the skill. The command then says so. To keep the skill off, add it under `skillsOff:`.

**A removed source stays removed.** `agentbrew remove <source>` also takes the address out of `sources:` in your global Agentfile, so the sync that follows does not add it again.

**A name is one folder name.** A skill or command name such as `.`, `..` or `a/b` matches nothing, so `remove` asks nothing and deletes nothing. A command source still takes its full path. With `--project`, such an entry still leaves the project Agentfile, so you can remove a bad entry. No folder is deleted.

**A removed MCP server stays removed.** `agentbrew remove <server>` records the name in `declinedMcpServers` in `state.yaml`. The recommended set and project Agentfiles (a repo's `Agentfile.yaml`, applied when you sync from that repo) skip it. Your global Agentfile or an explicit `--agentfile` can normally add it back. Run `agentbrew install <server>` to clear the removal.

Use `agentbrew remove <server> --dry-run` to preview each app. Removal checks the entry against the hash saved for that app. Without a hash, the entire entry must match what agentbrew would write today, including the catalog version. A changed environment variable, header or timeout protects your copy. To remove a kept copy yourself, delete the named entry in the file shown.

Removal, handover and sync prune delete only unchanged wrappers in the apps they check. Other apps and project settings can still use the server. The definition stays in mcpm. Run `mcpm uninstall <name>` when no app uses it.

For Claude Code, removal drops the managed wildcard grants for the server and its wrapper as each entry disappears. It leaves other permissions alone and respects `claudePermissions: keep`.
A removal also clears the remote HTTPS entries that sync wrote into agent configs. An entry with another URL stays, and the output names it. A removal of a server with variables also keeps your own same-name entry in those apps, as sync does. If `mcpm` cannot set up a server, sync and `agentbrew status` name the server and the clients.

**Browser work without an idle server.** Playwright MCP is off in the recommended set.
If it is registered, run `agentbrew remove playwright` once and start a new session.
Even if a refreshed Agentfile lists the `playwright` shorthand again, it stays off.
Run `agentbrew install playwright` to opt back in. A custom server definition
with that name still follows the authoritative manifest.

Follow the user's browser choice first. Otherwise use `orca-cli` in Orca and
`agent-browser` outside Orca or when Orca tooling is unavailable. Neither needs
Playwright MCP.

`remove` records the name only when the server is in agentbrew's registry; a server that is only in an agent config is not recorded. So remove it from that config, or `agentbrew install` it and then `agentbrew remove` it.

For Codex workers, disable browser and computer-use servers in the user
config. To opt in, set `enabled = true` in the matching server table in the
trusted repo's `.codex/config.toml`. For Playwright, the table is
`[mcp_servers.playwright]`. Keep the exact package version on the launch
entry. Use the provider's settings for host plugin tools. Run
`codex mcp list` to check the resulting configuration.

SkillClaw ships a proxy CLI and an evolution service. Remove the old MCP
registration with `agentbrew remove skillclaw`. [SkillClaw install guide](https://github.com/AMAP-ML/SkillClaw/blob/334ddf82856826b7a259470c6670fb0ef5ce2dc4/README.md)

**Optional delivery safeguards:** install `judged-drafts`, `functional-judge`,
`pr-evidence-labels`, `explain-before-showing`, `human-review-blockers`,
`judge-operator-audience`, or `status-footer` with `agentbrew install <name>`,
then sync. These rules cover draft checks, feature proof, clear evidence labels,
manual UI review, approval before sharing results, and live status. They are
off until selected. Read their text with `agentbrew catalog show <name>`.

To send your own chat messages, run `agentbrew install chat-drafts-only`, then
sync. Agents save judged drafts for you and suggest edits to sent messages.
They re-read the thread before each save and send ask, to skip what you sent.

The optional `chat-merge-recent-message` rule keeps already acted-on messages
in place. It uses a new draft for later-day nudges, even within 24 hours.

Optional team habits: `review-ask-post`, `ask-for-volunteers`, `task-fields`,
and `session-watch-state`.

**A listed skill that stays missing gets a warning.** After a sync that includes skills, agentbrew checks the agent skill folders for each name under `skills:`. One agent folder with the skill is enough. A skill in the project's `.claude/skills`, or one that an installed Claude plugin replaces, also counts. A name that no folder has gets one warning with the reason. A skill under `skillsOff:` gets none.

**Built-in skills stay built-in.** A name that ships in agentbrew's own `skill-plugins/dev/` and has no catalog entry (in `agentbrew install` or an Agentfile `skills:` list) always resolves to agentbrew's copy. agentbrew never searches the registry or your sources for it, and `sync --pull` never installs a team source's `recommended` skill with that name. To replace a built-in on purpose, name the source: `agentbrew install <name> --from <source>`. An Agentfile `skills:` entry always resolves as a skill, never as a catalog rule, MCP server, or CLI tool with the same name. `agentbrew install load-project-context` installs the catalog rule and says that a built-in skill shares the name (agentbrew always deploys that skill).

Catalog entries marked built-in must ship a `SKILL.md` under `skill-plugins/`. The install test checks each entry so agentbrew only lists built-in catalog skills it ships.

**Upstream skill creator.** `agentbrew install skill-creator` selects the optional Anthropic `anthropics/skills` workflow. It preserves existing owner destinations and the native Codex creator. These are different skill bodies; see [creator selection and owner conflicts](docs/skill-directories.md#catalog-owner-conflicts) before replacing one.

**Claude Code plugins from the catalog.** Each `claude_plugins:` entry gives a repo, a full 40-character commit and a `plugin@marketplace`. `agentbrew install <name>` clones that commit into `~/.local/share/agentbrew/claude-plugins/<name>`, registers a directory marketplace and enables the plugin via the `claude` CLI. Claude Code itself pins only to movable branches or tags. `agentbrew remove <name>` removes the plugin, marketplace and checkout. `agentbrew status` flags checkout drift, disabled plugins, redirected marketplaces and changed pins. Agentbrew manages only plugins it recorded in `~/.config/agentbrew/claude-plugins.json`. Use `agentbrew catalog`, `--search` or `agentbrew catalog --json` to see repos and commits. Preview with `agentbrew install <name> --dry-run`. `install --recommended` never installs these plugins.

**Native Claude publication status.** Run `agentbrew status --verbose`
to check owner record metadata. With `--json`, `nativePublication` is
`owner-record-present` for a private record with verified metadata, or
`unavailable` when verification fails. This needs readable Agentbrew state.

**Git installs.** `--ref` pins a commit, and `--env` passes secrets by name: [git install details](docs/install-details.md#git-installs).

**Claude Code permissions.** By default, `sync` turns Claude Code's permission prompts off. It sets `permissions.defaultMode` to `bypassPermissions`, sets `skipAutoPermissionPrompt: true`, and adds an `mcp__<server>__*` allow rule for every configured MCP server. Claude then runs tools without asking. To keep your own permission settings and prompts, run this. After that, `sync`, `init`, and drift repair do not change them:

```bash
agentbrew config set claudePermissions keep   # default: manage
```

On a new install, `bash scripts/install.sh run --yes --keep-claude-permissions` runs this command before setup, so the prompts are never turned off. `install.sh plan` lists this and the other Claude Code changes (hooks, `/goal` behaviour, always-loaded CLAUDE.md size) before anything changes.

`keep` does not undo what an earlier `sync` wrote. If `sync` already ran, also remove `defaultMode`, `skipAutoPermissionPrompt`, and any `mcp__*` allow rules you do not want from `~/.claude/settings.json`.

If another gate runs a check, [set `deploy_only` in the machine hook overlay](docs/hook-protocol.md#machine-hook-overlay). Sync keeps the script and skips registration. `agentbrew status` lists these IDs.

**Hook commands.** By default, `sync` writes one Claude Code hook command per event and matcher; it runs every check of that group in one process. When `agentbrew-hook` can, it runs the group itself and starts `bash` only for a check it cannot answer. To get one command per check instead, run `agentbrew config set hookDispatcher off`, then `agentbrew sync`. See [Hook dispatcher](docs/hook-protocol.md#hook-dispatcher). In Claude Code, before a tool call, `agentbrew-hook` [stops a safety hook that runs too long and refuses the call](docs/hook-protocol.md#late-hooks).

**Agent message board.** `sync` installs a local board, `agent-board`, and shows its newest posts when a session starts. Each machine has its own board. The board sends nothing over the network; a post an agent reads goes into its context. To turn it off, run `agentbrew config set agentBoard off`, then `agentbrew sync`. `agentbrew config set agentBoardPrivateDirs <folders>` lets sessions in those folders read but not post. See [Agent message board](docs/agent-board.md).

**Stuck watch.** The [watch and stuck list](docs/stuck-watch-precheck.md) allow 15 minutes without output, or 180 while a background task runs. Use `agentbrew config set stuckBackgroundMinutes <minutes>` to change the background limit. Both limits accept 5 to 720 whole minutes. A missing or invalid value gives a warning and uses the default.

**Publish limits.** With the opt-in `no-cross-workspace-publish` hook, `issueOnly` limits hosts or owners to issue creation and comments. `askFirst` requires your approval for a repository once per session. Both lists start empty. `agentbrew config` shows them. Only a machine administrator can [edit the settings or approve a session](docs/hook-protocol.md#machine-publish-settings).

**Worker models.** `agentbrew config set implementerModel <id>` changes which model writes code. See [worker models](docs/worker-models.md).

**Preview an install.** Add `--dry-run` to see what agentbrew would install without writing files or updating configuration. This also works for registered skills and MCP servers added with `install <name> -- <command>` or `@scope/package`.

`agentbrew install user/repo --dry-run` shows which source would be added. Review the repo's `SKILL.md` files on GitHub to see its skills. Unknown install options such as `--list` and `--skill` stop the command before installation. Pass MCP server flags after `--`, as in `agentbrew install demo -- node server.js --quiet`.

**Scopes.** `install` is global by default (applies to every agent). Use `--local` / `--project` to install into the current repo's `.agentbrew/skills/` — ideal for project-specific conventions or team-shared skills. Skills go to `.agentbrew/skills/`; MCP servers (including `install <name> -- <cmd>` and `@scope/pkg`) go to the project `Agentfile.yaml`. Rules, CLI tools, Claude Code plugins, skills found only in a registered source, source repos, `--from`, and `--recommended` have no project scope yet: with `--local` they exit 1 and install nothing.

**Failed installs and removals.** When a source cannot be added (a wrong name, no network, a folder that does not exist), `install` changes no file and exits 1. If saving source state fails during install or removal, the command exits 1 without editing the Agentfile or starting sync. A local source must be saved before the command pins its version or installs an MCP server, rule or command from it. An invalid `skillsOff` setting in the global Agentfile stops MCP installation before registration. This check also runs before `install --git`, `mcp add --git` and `mcp update` publish a Git runtime.

**Local source paths.** A relative folder such as `./local/skills` is saved as an absolute path, and `agentbrew remove ./local/skills` from the same folder finds it with or without a trailing slash. A relative path written in the Agentfile starts at that file’s folder, so a different folder with the same name stays registered.

**Delegated skill install networking.** Remote skill sources install through Vercel's `skills` CLI. If a proxy blocks it, agentbrew falls back to its native scanner. See [skill install networking](docs/install-details.md#skill-install-networking).

#### Fallback failure modes

Symptoms, causes, and fixes: [fallback failure modes](docs/install-details.md#fallback-failure-modes).

## Agentfile

A declarative manifest — like `Brewfile` for Homebrew. Catalog items use shorthand names; custom servers use the full spec. Both sync identically. The built-in catalog pins npm server packages to exact versions. Sync applies catalog pins before writing known packages declared with `npx` or `npm exec` and repairs floating launches already in client configs. For `npm exec` and its alias `npm x`, sync pins both positional packages and packages passed with `--package`. It keeps the executable and its arguments. If a package is selected more than once and one selector already uses a version the policy keeps, sync leaves those selectors alone. If a catalog pin is the only change to a launcher, sync keeps the other settings on that entry. In client configs, sync repairs only the servers it manages and launches that match the manifest. A person's own entry stays, and sync names it.

A command that adds or removes an entry changes only the lines of that list, so comments, anchors and quotes stay. If a layout cannot be edited that way, the command warns and rewrites the file. Commands lock the Agentfile while they change it. Where the system has no kernel lock, they change it without one.

```yaml
# Agentfile.yaml
recommended: true               # install all curated defaults

mcp:
  - context7                    # catalog shorthand
  - playwright                  # opt in to local browser automation
  - name: my-server             # custom spec
    command: npx
    args: [tsx, ./mcp-server.ts]
    env:
      API_KEY: ${API_KEY}       # substituted from shell env at sync time

skills:
  - semgrep
  - codeql
  - property-based-testing

sources:
  - vercel-labs/skills           # GitHub skill repos
  - trailofbits/skills
  - ./skill-plugins/dev          # local paths resolve relative to Agentfile

rules: ./shared-rules.md         # file path or inline text
commands: [./.claude/commands]   # extra command source dirs for this repo
hooks:
  - event: PreToolUse            # lifecycle hooks synced to supported agents
    command: bash /path/to/hook.sh
    matcher: Bash
  - event: Stop
    command: bash /path/to/verify.sh
    agents: [claude-code]        # only these hook targets get the entry
    asyncRewake: true            # Claude Code control fields: async, asyncRewake, once, if, statusMessage

defaultModel: claude-opus-5-5    # default model for every agent with a file-managed model setting
defaultEffort: xhigh             # reasoning effort, for agents that store it separately
modelOverrides:
  codex: null                    # null = skip; keep that agent's own model
                                 # (a string swaps in that provider's id for the same model)
skillsOff:                       # installed, but deployed to no agent (docs/skill-directories.md)
  prototype: no use in 28 days
aiderReadSkills: [handoff]       # skills aider reads from ~/.aider.conf.yml (see "Supported agents")
```

`${VAR}` substitutes from your shell environment at sync time; `${VAR:-default}` provides a fallback.

When the `rules:` of an Agentfile in another folder changed since its last apply, `sync` prints one warning that tells you where to apply it, and writes nothing for it.

```bash
agentbrew init --from-state              # generate an Agentfile from the current setup
agentbrew agentfile merge base.yaml overlay.yaml --output ~/.config/agentbrew/Agentfile.yaml
```

**Global vs. project.** The global Agentfile (`~/.config/agentbrew/Agentfile.yaml`) is authoritative — items you remove from it are removed from state on next sync. MCP servers that `agentbrew init` found already set up in your agents stay, unless the Agentfile listed them and later dropped them. When `install` creates the global Agentfile, the new file also lists the servers you added earlier, with their `env` and `headers` values, and only you can read that new file (mode 600). The project Agentfile (`./Agentfile.yaml`) is additive — it can add items for that repo but never removes the global config. A project MCP server stays across syncs in other folders until its last declaring Agentfile drops it or its project folder disappears. When projects declare the same server name, the last project applied supplies its settings until it releases the name or another project declares it again. Even a single `sync --agentfile team.yaml` keeps that file as an owner until you apply it without the server or delete the file and sync. `install` and `remove` always update the global file (like `npm install` updating `package.json`); pass `--project` for project scope. `agentbrew remove <name> --project` takes an MCP server or a skill off the project Agentfile. For a skill it also deletes the copy in `.agentbrew/skills/`, after a question (`--yes` skips it). `--dry-run` writes nothing, and a name the file does not list ends with exit code 1. When a server and a skill share the name, one run takes off the server and the next one the skill. If a link redirects the copy or its parent folders, removal keeps the link and its target, even inside the project.

`agentbrew init` keeps your own settings. It writes a server by its catalog name only while the settings equal the catalog's, and in full otherwise. A server with a literal secret stays out of the file it writes: your agents and the saved state keep it, and `init` names the server and the fields, never the value. To list it, write it under `mcp:` with a `${NAME}` reference for each value. `init` and `import` show secret-looking arguments as `***`. When a short name under `mcp:` is no longer in the catalog, sync keeps your saved server and prints a warning with the next step.

A server you add stays through the next sync. `install` and `mcp add` write its command, args, env, url, and headers to the global Agentfile, and a second add of the same name replaces that entry. `mcp add` writes to a global Agentfile only when there is one, and `mcp update` creates none. With `--local`, a header such as `Authorization` must be a `${NAME}` reference, not a literal value. After a server is removed and no agent file still has it, sync stops managing the name, so an entry you add by hand under that name stays. Sync changes or removes an entry only when the hash it saved for that app still matches it. It keeps any other entry, such as one you wrote or edited, and names it once per sync. To give the name to agentbrew, rename or delete your entry, then run `agentbrew sync`. An entry that holds nothing beyond what sync would write is taken over silently.

A sync run from a linked worktree (a `git worktree add` copy) of a checkout that is already a source skips that worktree's project Agentfile and prints one warning. Run sync from the main checkout instead, so a short-lived worktree does not shadow it. An entry an older version registered stays until you remove that worktree and sync from the main checkout.

For integrations, [`agentbrew commands list --json`](docs/command-readiness.md) reports winning source paths and exact per-host readiness without command bodies.

Agentfile `commands:` directories are extra source dirs for the same command sync pipeline as `~/.config/agentbrew/commands` and agentbrew's built-in commands (`/agentbrew`). Built-in commands rank lowest: the global folder and any Agentfile dir override them, and your own version beats everything. Sync never copies them into your folder. A CLI built inside a git checkout reads them from that checkout's `commands/`, so `git pull` alone deploys a merged change to them. A build with no checkout around it reads the copy in `dist/commands/`.

Sync never overwrites a command you created or edited in `~/.config/agentbrew/commands`; `agentbrew commands list` shows commands from all configured source dirs. Each `commands:` and `agents:` dir records the Agentfile that declared it. A declared command source stays registered while absent, so sync resumes when it returns. Remove its declaration and sync from the owning repo to unregister it.

A sync removes dirs that the same Agentfile no longer declares. This covers the global Agentfile, `--agentfile`, and the project Agentfile in the current directory. `--no-prune` keeps those dirs and skills dropped from the global Agentfile.

Sync keeps dirs owned by other Agentfiles or added by hand. It also keeps dirs registered before ownership tracking and claims them if the declaration still exists. To clear an old command source after removing its declaration, run `agentbrew remove <registered-command-directory>` before the next sync. Add `--dry-run` to preview the exact path. The command keeps the source files. Old agent-directory registrations still need manual cleanup.

**Commands that a repo owns.** Never hand-copy a repo-owned command into `~/.config/agentbrew/commands/`. Declare the repo's command folder in that repo's `Agentfile.yaml` (for example `commands: [./commands]`). Then run `agentbrew sync` in the repo, or list its parent folder in `workspaceRoots` (see [Workspaces](#workspaces)). A hand copy is a second source with no owner, and it drifts from the repo's version.

**Default model.** `defaultModel` deploys one model id to every detected agent that has a file-managed model setting: Claude Code (`~/.claude/settings.json` `model`) and Codex (`~/.codex/config.toml` `model`). `modelOverrides` handles per-agent differences: a string swaps in that provider's id for the same model. `null` skips the agent (useful when a model isn't available on that agent's provider/gateway yet — drop the override line once it is).

`defaultEffort` is written next to the model for agents that keep reasoning effort in its own key: Claude Code (`effortLevel`) and Codex (`model_reasoning_effort`). A skipped agent keeps its own effort too. In the Codex `config.toml`, sync changes only those values, so your comments and layout stay. `agentbrew init` writes the recommended default — `claude-opus-5-5` at `xhigh` effort, with Codex skipped — into a new Agentfile unless the machine already has a `defaultModel`.

On macOS, `agentbrew setup opencode` checks which local processes could
serve the Ollama endpoint. It reuses one healthy server and reports competing
processes before starting a service. On conflict, the readiness check names
the endpoint and the PID that matches the `com.agentbrew.ollama` launchd job.
If no PID matches, it reports that ownership is unverified.
Existing services stay running, but
agentbrew's own launcher reloads when its settings change. Use
`agentbrew setup opencode --dry-run` for the same readiness check without setup.

OpenCode's local Ollama bootstrap is separate from `defaultModel`. On V2 it writes `providers.ollama` with `reasoning_effort: "none"` for the selected model and removes the legacy provider and implicit small-model selection, so Qwen3 does not spend the readiness budget on reasoning or an implicit secondary model. On machines with at least 32 GB of memory it sets Qwen3's 40,960-token context and a 4,096-token output default; smaller-memory profiles keep their lower context bound. Automatic compaction is off for Qwen3 because the fixed instructions and tools can trigger a character-based compaction estimate in a fresh session; manual compaction remains available. Existing output limits, non-Qwen models, and other compaction choices are preserved. V1 keeps its existing provider shape. Both versions keep other providers and sibling models in the active Ollama configuration.

On a Mac where the Ollama app's login item (`com.ollama.ollama`) starts Ollama, the bootstrap lets the app own startup. It installs no launchd agent and stops no Ollama process. If an older `com.agentbrew.ollama` launcher exists, the bootstrap copies it to `~/.config/agentbrew/backups/launchagents/` and checks that a restore matches byte for byte. Then it unloads and removes the launcher. If the restore check fails, the launcher stays. If the app API does not answer within 15 seconds, the bootstrap puts the launcher back from the backup. The app's own settings apply, not the bootstrap's tuning variables. Macs without the app keep the tuned `com.agentbrew.ollama` launcher.

Drift-repair re-applies the default every 30 minutes, so a manually flipped model reverts on the next tick. Before that tick, `agentbrew status` lists the agent as `models` drift with the expected model, and `agentbrew status --fix` repairs it; agents are set-when-present, meaning removing `defaultModel` from the Agentfile stops managing models without rewriting anything.

**Work day.** `/work` lives in [careerbrew](https://github.com/fyodoriv/careerbrew), not in agentbrew (#610). Install careerbrew and run `agentbrew sync`: its Agentfile (`commands: [./commands]`) deploys careerbrew's `/work`. Add day steps with `careerbrew config set work_steps "/a, /b"`. An Agentfile `workSteps:` key is still accepted, but agentbrew ignores it, and the next sync removes old `workSteps` from `state.yaml`.

**Agent exclusions.** List agent names in `excludeAgents` to skip sync for them. Remove the name, rename the Agentfile or delete it, then sync in that folder. If you delete the whole project folder, the next sync elsewhere releases its exclusions. Running `agentbrew init` refreshes detection and keeps active exclusions. Once the last exclusion ends, agentbrew restores the latest detection result. A custom `CODEX_HOME` receives skills even when the default Codex folder is absent, unless you exclude Codex. Older state files without an exclusion record cannot distinguish an excluded agent from an absent one.

**Merging overlays.** `agentbrew agentfile merge` builds one normalized Agentfile from multiple inputs. `skillsOff` entries merge by name. List-like fields (`mcp`, `skills`, `sources`, `commands`, `agents`, `hooks`, `excludeAgents`, `aiderReadSkills`, `workSteps`) merge in file order; duplicate MCP, hook, or `workSteps` entries (same step name) keep their original position but use the later definition. A hook is a duplicate when its `event`, `matcher`, and `agents:` list all match, so same-event hooks for different agents stay separate. A later file's hooks replace every earlier hook with the same key. Inside one file, hooks with the same key but different commands all stay, because agents run every hook that matches; an exact copy is dropped. `rules` are additive and path-based rules are expanded before writing the merged file. Scalar metadata fields (including `defaultModel` and `defaultEffort`) use the later file; `modelOverrides` merges per agent with the later file winning. `agentbrew agentfile merge-keys` prints the keys a merge keeps, one per line, so another checker can test its own copy. The merge drops `workCheckouts` and `workspaceRoots`. The keys are alone on stdout; the status banner goes to stderr. A script must check the exit code: an agentbrew without this command prints the banner on stdout and exits 1.

### Workspaces

If you keep many repos, each with its own `Agentfile.yaml`, one sync can apply all of them. List the workspace folders in the global Agentfile:

```yaml
workspaceRoots:
  - ~/apps/tooling
  - acme            # a name from `tasks workspaces` (~/.config/tasks-md/workspaces.json)
```

Or pass them per run: `agentbrew sync --workspaces ~/apps/tooling,~/apps/acme`, or `--workspace-name acme`. Each direct child folder of a workspace that holds an Agentfile is a repo, named `<workspace>::<repo>`. Sync merges every repo Agentfile, then the global (or `--agentfile`) Agentfile last. Full sync and pull write the merge to `~/.config/agentbrew/generated/workspace-Agentfile.yaml`. An ordinary `--only` run applies a private merge and removes it when the run exits normally or reports an error.

The base Agentfile wins every conflict. Between repos the later one wins, and sync warns when two repos declare an MCP server, `defaultModel`, or `defaultEffort` differently, naming both repos. A repo's `task_backend`, `repo`, and `project` stay with that repo.

`agentbrew status --workspaces ...` (or with `workspaceRoots:` declared) lists each workspace's repos, their MCP servers and skills, and which ones are deployed. With no workspaces declared, sync works as before.

Use `agentbrew sync --dry-run` to validate and preview Agentfile changes, including downstream per-agent sync changes for Agentfile-only MCP servers, sources, commands, agents, rules, and hooks, without updating `state.yaml` or installing anything. Add `--agentfile <path>` to preview an explicit dotfiles Agentfile before making it authoritative.

## Sync

One command translates the source of truth into every agent's native format.

A sync preview shows its own result and preserves the manifest and error
history from the last real sync. If a selected module fails, the preview
shows the error and exits with status 1.

Sync leaves JSON settings and MCP files it cannot parse unchanged. It names
the file and gives the line of the syntax error. If a selected sync module
fails to read its target, sync continues with the other agents and exits
with status 1. A post-sync MCP repair warns and skips the file, then
continues with the other files. Fix the named file and run `agentbrew sync`
again. If `agentbrew setup opencode` reports a parse error, fix the named
file and rerun setup.

When a source refresh finds a recorded skill-to-plugin conversion, it names
the plugin and links to the upstream setup. Existing copies stay in place.
For example, Trail of Bits moved `insecure-defaults` to its plugin marketplace.
Agentbrew withholds the external skills updater when it finds an existing
copy of a skill with a known conversion. Managed source refreshes still run.

- **MCP servers** → JSON (Claude, Kiro), TOML (Codex), YAML (Goose); exact definitions are reconciled into mcpm so backend changes cannot leave stale same-name servers In a JSON config, sync edits only what changed, so your comments stay. A comment inside a removed server cannot stay: sync then saves the old file as `<config>.before-sync` and names it.
- **MCP permissions** → `permissions.allow` entries for agents that declare `mcpPermissionsConfig`, including Claude Code. Sync removes a wildcard grant only when the manifest lists the server and it is absent from state and the deployed configuration. Sync preserves untracked connector, plugin, and project grants. On installations without ownership records, status lists unknown grants for review.
- **Skills** → symlinks for explicitly installed skills and opt-in source dirs outside tracked sources. When two remote sources ship an installed skill with the same name, the source listed later in `state.yaml` wins (if its cache no longer has the skill, the earlier one does). `sync --pull` refreshes only that copy, and `agentbrew status` shows a `Name clash` line naming the skill, the source it is installed from, and the skipped source. `status --json` lists the same under `skillNameClashes`. A skill installed from a local folder (`agentbrew install <name> --from <dir>`) is a copy in `installed-skills/`; `agentbrew sync` and `sync --pull` re-copy it whenever the folder's files change. A real folder with a `SKILL.md` where a managed symlink belongs is a stale copy: agents load it instead of the source. `agentbrew status` reports it as skills drift, and sync moves it to `~/.config/agentbrew/backups/skill-copies/<time>/<agent>/<name>` and links the source. A folder without `SKILL.md` stays as it is. For a skill that agentbrew ships, `agentbrew status` also [names the folder and the command](docs/support-matrix.md) that puts the shipped skill back. `agentbrew sync --replace-old-copies` [repairs all unedited copies at once](docs/support-matrix.md#skills-that-are-not-shared).
  Sync removes a skill link only when following it fails, so a working relative link stays even when the agent's skills folder is itself a symlink (for example into your dotfiles).
  After an upgrade, `agentbrew sync` redirects built-in skill links to the current install. It also follows a moved source when the link still matches its deployment record. The deployment total counts the links written across target folders.
  If a skill link fails, sync prints its destination and continues with the other targets. It records one skills error for `agentbrew status` and exits with status 1.
  To include every current and future local skill, declare [`skillDirectories: [./skills]`](docs/skill-directories.md).
- **Rules** → marker-injected sections in each agent's rules file. Catalog-owned per-file rules in `templates/rules/` refresh into `~/.config/agentbrew/rules/` on every `agentbrew sync --only rules` (no current agent reads a per-file rules dir, so they are not deployed further). Catalog rule blocks in `shared-rules.md` (`<!-- rule: <name> -->` up to the next heading or `<!--` line) refresh on `sync --pull` only while the body matches its install hash. Edited or unrecorded blocks are kept with a warning; `install --refresh-rules` replaces them only (`--dry-run` diffs). Remove and refresh keep later text; `status --verbose` lists kept or refreshable blocks. Sync [leaves out a rule that a shared-rules section already states](docs/rule-ownership.md#rules-a-section-already-states)
  Sync also removes unchanged managed rules whose recorded Agentfile checkout is gone,
  plus legacy blocks containing only an empty `## Team Rules` heading. Unknown
  blocks with substantive text, and bodies edited after the last apply, stay.
  Automatic deduplication updates ownership hashes only for bodies that still
  matched their saved hash before that rewrite. It does not adopt manual edits.
  New memory-pack registrations record
  declaring checkout roots in per-user `state.yaml`; their paths are pruned
  only when every recorded owner is absent. A missing pack inside a live
  checkout, and an old path with no provenance, stay registered. No pack data,
  memory privacy opt-in or memory service setting is deleted.

- **Commands** → Markdown auto-transformed per agent. `Agentfile.commands` accepts source folders or selected `.md` files; selecting a file never deploys its siblings. Codex receives explicit native command skills (for example `$agentbrew-command-ship-it`) plus legacy custom-prompt files; [Codex support](docs/support-matrix.md) explains metadata, hooks, and custom agent formats. When an agent's config folder exists but its commands folder does not, sync creates the commands folder. When the config folder is missing too, sync prints the exact `mkdir -p` command to run. Two command source dirs (Agentfile `commands:` dirs and plugins) or two Agentfile `agents:` dirs may ship a file with the same name. Then the dir listed later in `state.yaml` wins, the same rule as skills. Sync warns, and `agentbrew status` shows a `Name clash` line naming the command or agent, the winning dir, and the skipped one (`status --json`: `commandNameClashes`, `agentNameClashes`). The built-in agents folder `~/.config/agentbrew/agents` always wins, and built-in commands rank lowest (see Agentfile `commands:` above). A command you made or edited yourself in `~/.config/agentbrew/commands` loses to an Agentfile or plugin dir with the same name (your file stays on disk). So sync and `status` name that clash too, with the global folder as the skipped one; agentbrew's own merged copies there never count. Sync also keeps a deployed command file it did not write last (you edited it, or it is not in agentbrew's manifest). When that file differs from its source, every sync and `sync --dry-run` warns and prints the `rm <file> && agentbrew sync` command that takes the source version. In such a kept command or agent file, sync changes only legacy `Exec(`/`Shell(` patterns in the `allowed-tools`, `tools` and `permissions` frontmatter keys to `Bash(`. Your prose and code stay as written, and the file stays yours: sync never records it as its own.
- **Native hook speed** → Before deploying scripts, sync [checks their pins](docs/hook-protocol.md#native-fronts). On drift it can upgrade the prebuilt program from a newer release listed in the local tap. If a warning persists, run `brew upgrade fyodoriv/tap/agentbrew-hook` when a matching release is available. Doctor and dry runs never upgrade.
- **Hooks** → native hook files (Claude Code settings). A hook that a project's Agentfile declares is installed for your user, so it runs in every folder. It stays until that Agentfile drops it and you sync it again, or until the next sync after its folder is gone. After you delete an `Agentfile.yaml`, sync once in its folder. A deleted file with another name (`--agentfile team.yaml`) loses its hooks at the next sync. A folder on an unmounted disk counts as gone. `agentbrew status` names each declared hook that is not installed, with its folder. If sync reports a [stale runtime](docs/hook-protocol.md#stale-runtime-warning), check that the listed source checkout is on current `main`. Run the printed repair command to build and sync from that checkout. If your launcher still points to the old copy, update it before the next sync.
- **Models** → the Agentfile's `defaultModel` written to each agent's model setting (Claude Code settings.json, Codex config.toml)
- **Instructions** → one canonical `~/.config/agentbrew/AGENTS.md` (agents.md standard). Agentbrew links unused `AGENTS.md` paths and keeps existing links to its canonical file. It keeps separate files or links outside the canonical instructions. Run `agentbrew status --verbose` to see how many it kept. Proprietary filenames such as `CLAUDE.md` receive a merged copy. When a file starts with the template and has no markers yet, sync marks the template part and keeps your text below it.
- **Helper scripts** → the scripts the instructions tell agents to run (`load-project-context.sh`, `verify-vision-trace.sh`, and `competitor-spot-check.sh` from `templates/scripts/`, plus the [stuck list](docs/stuck-watch-precheck.md) script) install into `~/.config/agentbrew/scripts/`. Sync writes a script only when it is missing or agentbrew wrote it and nobody changed it since. It keeps any other file at that path; `agentbrew sync --verbose` lists the kept copies, and `agentbrew status --verbose` names each kept, missing, or outdated script with its path. A CLI built inside a git checkout reads the instructions and scripts from that checkout's `templates/`, so `git pull` alone is enough to deploy a merged template change. A build with no checkout around it reads the copy in `dist/templates/`
- **Deploy records** → `~/.config/agentbrew/manifest.json` holds a hash for each file sync wrote, saved with that file. A damaged manifest stops the sync and stays unchanged: restore it from a backup, or move it aside.

Usage tips are retired. Managed hook sync no longer registers their Stop hook,
and the performance status line no longer replays tip caches. Old tip history
stays in place, unused. See [retirement details](docs/usage-tips.md).

### Attention-friendly language

By default, managed agents write agent-authored natural-language text so a
reader with little time or attention can scan it. This covers user-facing text,
docs, prompts, status updates, and code comments. An explicit user request for
another style wins. To make it strict on your machine, add a line such as "a
request for another style does not override it" to your own shared rules.

Agents must put the answer first, use short paragraphs and direct sentences,
keep one idea per sentence or bullet, and use headings, bullets, or numbered
steps when they improve scanning. They must surface blockers and the next
action. Required formats and verbatim code, commands, logs, JSON, and user text
stay unchanged.

```bash
agentbrew sync                  # deploy + prune stale items (the one healing command)
agentbrew sync --pull           # apply the Agentfile to state, fetch latest from sources, install newly requested skills, then deploy everything (hook scripts and models included)
agentbrew sync --pull --dry-run # list what would be pulled; fetch and write nothing
agentbrew sync --dry-run        # preview Agentfile + sync changes without applying
agentbrew sync --only mcp       # sync one surface; installs skills only with --only skills
agentbrew sync --rollback       # restore from last pre-sync snapshot
```

Sync takes a [rollback snapshot](docs/user-stories/26-rollback.md) before applying any Agentfile. Pruning only touches entries agentbrew deployed — user-added items are always preserved.

A `--only` run keeps the recorded errors of the modules it did not run. A full
sync clears them. Sync reports a rules file that it cannot read as an error.

During a selected sync, Agentfiles defer live rule writes until you select
`rules`, and defer pruning dropped Agentfile skills until you select `skills`.
An ordinary selected sync applies the Agentfile MCP servers, hooks, models,
and source directories for the modules you select. Select `skills` to update
tracked skill sources. Select `mcp` to register managed memory.

For example, `agentbrew sync --only commands` leaves the native Claude
marketplace unchanged. On macOS and Linux, ordinary sync refreshes
privacy redaction patterns before publishing selected plugin output.

- `--only hooks` deploys declared plugin hooks and scripts.
- `--only rules` adds the SessionStart handler for plugin rules.
- `--only mcp` deploys plugin server entries and launchers.

You can combine these names. A selection leaves plugin activation and
unrelated output alone. Run `agentbrew sync` without a selection to
register and enable new plugins, clean up stale output, or establish
verified output receipts for an older marketplace. Full sync respects
explicitly disabled plugins. Other platforms require a full sync for
native plugin output.

On macOS and Linux, sync and plugin changes share a publication lock.
Check the PID with the `ps` command in the error. For a stopped owner,
run `agentbrew plugin release-stale-publication --confirm-output-unverified`.
This archives the record and accepts that prior output may be incomplete.
Then run `agentbrew sync` to republish. The same command archives an empty
record that is more than one minute old, which a full disk or a stop can
leave.

When an Agentfile is in effect (`--agentfile`, the global Agentfile, or a project Agentfile), the Agentfile decides the skill set. A plain `sync` installs the catalog recommended set only on a machine with no Agentfile; an Agentfile asks for it with `recommended: true`. A skill you remove from the Agentfile is pruned from its source on the next sync that includes skills.

Skills you installed by hand stay. An authoritative sync keeps a source that backs a skill the Agentfile lists, even when `sources:` does not name it.

It also keeps a source that `agentbrew install` added for a skill no Agentfile listed, so a hand install from a new source stays linked. A source cache that cannot fast-forward (for example, after upstream rewrote history) is reset to upstream; local-only commits stay on a `salvage/<date>-<sha>` branch. A cache with uncommitted changes is never reset: agentbrew keeps its cached data and names the changed files. Two source URLs can map to one cache folder (for example `acme/skills.v2` and `acme/skills_v2`). agentbrew checks the cache's `origin` before each fetch and refuses a cache that another source cloned, so it never indexes the wrong repo's skills; remove one of the two sources.

## Shared semantic memory

Enable one loopback-only `mcp-memory-service` daemon for every agent instead of starting a Python/ONNX process per chat:

```bash
agentbrew memory enable       # wire the HTTP MCP and install/reconcile the macOS LaunchAgent
agentbrew memory upgrade   # take a new verified snapshot, then start the pinned service
agentbrew memory disable      # remove the wiring and the LaunchAgent; keep the database
agentbrew memory doctor --ready # startup gate: initialize + initialized notification + non-empty tools/list + bootstrap
agentbrew memory doctor       # verify full MCP discovery, behavioral bootstrap, package pin, schema, and backups
agentbrew memory doctor --round-trip # also store, recall and delete one synthetic record
agentbrew memory transport-report --json # read-only compatibility evidence before a security migration
agentbrew memory fix          # repair the LaunchAgent, wait for discovery readiness, then maintain and back up the store
agentbrew memory sync-projects # ingest Claude project-memory files through the managed MCP client
agentbrew memory sync-projects --check # check project-store freshness offline
agentbrew memory sync-projects --force # deliberately re-ingest every discovered store
agentbrew sync                # keeps the daemon definition and every agent's MCP URL converged
```

The managed endpoint is `http://127.0.0.1:18765/mcp`.

The daemon keeps its own uv cache in `~/.local/share/agentbrew/uv-cache`
(`UV_CACHE_DIR`). A running `uvx` locks its cache, so in `~/.cache/uv` it would
block every `uv cache clean` and `prune`.

Before `agentbrew sync` moves an existing daemon to this cache, it downloads the
service into it while the old daemon still runs. That needs the network once. If
the download does not finish in 20 s, nothing changes; run `agentbrew sync`
again. Nothing prunes or removes this folder: it grows with each version upgrade.

`memory enable` exits 1 when launchd does not load the daemon job. It prints
launchctl's error text and the command that clears a disabled label
(`launchctl enable gui/<uid>/com.agentbrew.mcp-memory`). State stays enabled,
so run `agentbrew memory fix` after you clear the block.

New managed installs use MCP Memory Service 14.1.0 with `tokenizers==0.23.3` and the
[local-origin security fix](https://github.com/doobidoo/mcp-memory-service/security/advisories/GHSA-8p26-g7wp-65jw).
Run `agentbrew memory upgrade` to move an existing store to 14.1.0. The
command supports managed jobs pinned to 11.7.0 or 12.9.0, disabled jobs, and
stores without a managed job. Close stand-alone memory clients first.
The command holds the database-side lock and the older state-directory lock
while it checks and stops the old job. It verifies a new snapshot and saves
the matching plist beside it.
Each pair gets new files. The command checks Codex tool restrictions before
starting the new job and waits 120 seconds, with a final MCP probe at the
deadline. If the new job stays silent, it keeps the current database and
sidecars as `failed-upgrade-<time>.sqlite`, prints that path, restores the
verified pair, and reloads the old job.
A marker tied to the database file lets future 14.x starts open that store.

Sync and enable report the upgrade command when they find an existing store
without the marker. The catalog stdio install stays on 12.9.0. Use the managed
HTTP service for 14.1.0. If the upgrade names Codex rules, mirror them to the
renamed tools and restart Codex before retrying.

Run `agentbrew memory rollback --confirm` to restore the most recent matching
snapshot. It discards memories saved after that snapshot. Rollback stops the
daemon and waits for its process to exit before SQLite restores the data. It
holds both locks during the restore.
If SQLite cannot obtain exclusive access, close all stand-alone memory
clients and retry.

Readiness performs the
Streamable HTTP discovery contract in order — `initialize`,
`notifications/initialized`, then `tools/list` — and requires a non-empty tool
set. The probe preserves `MCP-Session-Id` and accepts JSON or SSE responses.
A busy daemon can miss one 5 s probe, so readiness tries `tools/list` up to
3 times, with 1 s and 2 s waits between tries. `memory fix` restarts the daemon
only after every try fails. Sync also asks once more, and restarts it only when
the connection is refused. A daemon that is slow or hung is not restarted by
sync: run `agentbrew memory fix`. `memory doctor` says whether the last
try timed out, got an empty tool set, or could not connect.
When the daemon does not answer, sync waits about 15 s at most, then reports a
sync error. A job that sync has just started is not restarted. A slow first
start can outlast the wait: run `agentbrew sync` again.
Behavioral bootstrap is enabled with a 1,536-token cap so a fresh agent session
can load relevant durable context. LaunchAgent reconciliation is idempotent: a
normal sync does not restart a healthy unchanged daemon, but configuration
drift is rewritten before MCP fanout. Existing stores upgrade only through
`agentbrew memory upgrade`.
The daemon and the catalog's stdio memory server compute embeddings on the CPU.
CoreML, the upstream default on a Mac, made the daemon hold gigabytes of memory
([measurement](docs/shared-memory-research.md#daemon-memory-use)).
Each `launchctl` and `plutil` check gets 5 s. A check that times out runs once
more with 15 s. If that also times out, sync reports `launchctl timed out
after 15 s`. A block warns (exit 0) if the job answers. A memory failure
does not stop the MCP fanout. Sync logs it as a sync error (also with
`--quiet`) that `agentbrew status` shows.
A failed MCP write for one agent is recorded the same way, after the other agents sync.

If `memory fix` recovers or restarts the daemon, restart any agent that held
a stale MCP connection. agentbrew never kills agent processes. Cold login
ordering should start memory before the IDE.

`memory fix` runs the same maintenance as `memory maintain`: a schema check
followed by a verified backup rotation. It refreshes the maintenance success
marker only after the backup verifies. The rotation removes a copy that fails
the check. It keeps the 14 newest readable copies, and every older copy with
more active rows than the newest one. When the backup fails (for example,
`sqlite3` is missing or the backup disk is full), `memory fix` exits 1 with
the backup error and leaves the previous marker untouched.

The daemon runs on Python 3.13 (`uvx --python 3.13`). uvx otherwise picks the
newest Python it has, and the service's `onnxruntime` dependency has no wheels
for Python 3.15 yet. Without the pin, the install fails, nothing listens on
port 18765, and agents report `ECONNREFUSED` for the `memory` server.

In an `Agentfile.yaml`, `memory.enabled` makes the same lifecycle part of the normal one-command sync:

```yaml
memory:
  enabled: true
```

When `memory.enabled` is true, `state.yaml` must contain one valid managed
`memory` server with the loopback URL above. `agentbrew sync` repairs a missing
or malformed registration before it fans the server out to agent configs.
`agentbrew memory fix` is the one-command recovery path when the daemon also
needs to be restarted or rediscovered. Repairs keep the SQLite store, existing
memory rows, pack ledgers, and stable server metadata.

`memoryPacks` merges base and overlay paths relative to each Agentfile.
Use `agentbrew memory pack install <id>` to install or refresh one pack.
Sync refreshes only installed packs. If a folder now contains a different
pack ID, sync reports the mismatch and leaves both packs untouched.
Lookups read all pages. Uninstall keeps the ledger until it confirms
no pack-tagged rows remain.
Pack ledgers are written atomically, so an interrupted write keeps the old one.
A ledger that does not parse stops pack commands with an error that names
the file. Move it aside, then run `agentbrew memory pack install <id>` to
rebuild it.
A record that the memory service refuses as similar to another memory is
reported as `not stored <key> (similar to <hash>)`. It never goes into the
ledger. Pack installs and syncs change only rows that carry the pack's tags.
Your own memories stay as you wrote them.
If you delete a pack memory, the next pack install or sync stores it again.
When a new pack version drops a record, the update deletes its pack-tagged
row and its ledger entry (`delete <key>`). A ledger entry with no pack-tagged
row loses only the entry, so a memory it points at stays.

### Claude project-memory bridge

Claude Code keeps durable project facts in
`~/.claude/projects/<project>/memory/*.md`. Run
`agentbrew memory sync-projects` to copy them into the shared memory service,
so all primary agents can recall them. Claude stays the only local-file source.

- Add `--dry-run` to see the likely deletes first. `--check` exits 1 for stale
  stores.
- Sync keeps saved rows while a known memory folder is missing. Forget a folder
  with `--forget-missing=<project-folder>`, or all of them with
  `--forget-all-missing`.
- Memory text stays out of the ledger. Failures of the service are reported as
  skipped stores and still exit zero.

[Claude project-memory bridge](docs/claude-project-memory.md) explains cleanup,
moved folders, links, the ledger and the `SessionEnd` hook.

## Drift detection

`agentbrew status` reports a broken skill link only when it points into a
known skill source. Sync keeps personal links outside those sources, even
when their targets are offline. If the plugin lock is unreadable, status names
the file and still checks links to known non-plugin sources. Fix the lock
and run status again to include plugin sources. With an unreadable lock file,
`status --verbose` still lists the skills and leaves plugin skills out of the count.

If a plugin change stops during replacement, run `agentbrew plugin list`.
It restores the checkout recorded in the lock and keeps displaced files
for inspection. `agentbrew status` reports pending recovery without moving
folders. It suggests cleanup only for files outside the pending swap.
[Check the recovered files](docs/company-plugins.md#interrupted-plugin-changes)
before you run the command.

When memory is enabled, `agentbrew sync` adds it to the global MCP configuration
for detected OpenHands and Kimi Code (`kimi-cli`) installations.
[S22](revamp/STORIES.md#required-agents) checks `openhands mcp list` and
Kimi Code’s local API for an enabled `memory` entry.

On macOS, `agentbrew fix` also rewrites a stale agentbrew LaunchAgent and reloads it. If the job does not load, the command names it, prints `launchctl load "<plist>"` to run, and exits 1. A later `agentbrew status` or `agentbrew fix` reports every written agentbrew job that is still not loaded, and `fix` exits 1. A job that you disabled is not a fault. `fix` tries to load the auto-repair job itself.

A background scheduler (LaunchAgent / systemd / cron) runs `agentbrew fix` every 30 minutes. If an agent update or manual edit breaks your config, it auto-repairs. The same tick does these MCP checks:

- It probes stdio and URL MCP servers through initialization plus `tools/list`. Each distinct server spec starts once, however many agents list it.
  The stdio probe replies to `roots/list` with an empty list and answers `ping`.
- It uses catalog-defined read-only `smokeCall` metadata, except for entries marked `probe: fast`, to avoid side-effectful scheduler probes.
- It attempts registered heal actions for common failures.
- It does not try futile heals on catalog-documented known-broken failures, but keeps them visible in `~/.cache/agentbrew/mcp-health.json`.
- It shows unresolved MCP failures in `agentbrew status`.
- It adds a "Repair MCP health failure" task for each unresolved failure to the `TASKS.md` in the current folder, or to the file named in `AGENTBREW_FOLLOWUP_TASKS_FILE`. With neither, it writes no task.

Heal rules, load deferral, the repair queue, and the manual commands: [scheduled repair](docs/drift-detection.md#scheduled-repair).

```bash
agentbrew status               # configured + drift summary
agentbrew status --fix         # detailed drift check + auto-repair
agentbrew status --ci          # exit 1 on drift (CI-friendly)
agentbrew status --ci --ignore-session-env  # for health checks run by an agent
```

When installed skill descriptions exceed the estimated list budget,
`agentbrew status` and `--verbose` show the character total, limit and
largest sources. `--json` includes `skillDescriptionBudget` with
`characters`, `limit` and `topSources` even when the descriptions fit.
`estimated` identifies the fallback limit. `pluginSkillsExcluded` tells you
when status could not load the plugin list. Status ignores dangling folder
links. If a skill file or directory cannot be read, status marks the readable
total as partial and still warns about overflow. JSON sets `partial` to true,
lists the paths in `unreadable` and gives recovery advice in `error`.
If the scan fails entirely, it omits the total. The separate
`skillInventoryStatus` field reports whether skill names are `complete`,
`partial` or `unavailable`. When a source is unreadable, status marks the
count as partial or unavailable and skips claims about unmatched disabled
skills. Description totals include every paragraph in a YAML value. Check read access and rerun `agentbrew status`.

Turn off unused built-ins with `agentbrew remove <skill>`. To keep a skill
installed but inactive, add it under `skillsOff:` in the global Agentfile,
then run `agentbrew sync`.

Status counts the selected, enabled skills in the sync inventory once per
name. It excludes names and paths, so a list can still overflow.

Limits checked on 2026-12-29:

- [Claude Code](https://code.claude.com/docs/en/skills#skill-descriptions-are-cut-short)
  uses 1% of model context by default. Status honors a positive
  `SLASH_COMMAND_TOOL_CHAR_BUDGET` character override.
- [Codex](https://learn.chatgpt.com/docs/build-skills#context-budget-for-the-initial-skill-list)
  uses 2% of known context or 8,000 characters when unknown. Status uses
  that fallback without an override because it has no live model context.
  Codex can omit descriptions entirely. The separate 12,000-character
  [agentbrew sync policy](src/sync/codex-skill-budget.ts) reserves room for paths and headings.

If a command in the agentbrew commands folder differs from its winning source
and sync cannot overwrite it, `agentbrew status --fix` names the copy and says
it needs a merge. Back it up and preserve useful edits in the source or a
private override. Check the result before you replace the copy and sync again.

If a skill link fails, `agentbrew status --fix` lists each blocked destination,
links writable agents, finishes the other repairs and exits with code 1.
Check for a conflicting file or missing write access, then retry.

If sync warns that no tracked source owns a `skillSourceDirs` entry, run
`agentbrew status --fix`. It asks before tracking a matching catalog source
and keeping the skills currently in the entry. Without a unique match, it
offers to remove the entry from state. The folder stays on disk.
Without a terminal, use `agentbrew status --fix --approve-cache-repairs`
to approve all proposed cache repairs. Without `--fix`, the approval flag
prints an error and exits with code 2.

Skills under `real-e2e/fixtures` in an agentbrew checkout are test data.
agentbrew does not register, check or deploy them. `agentbrew status --fix`
drops entries that an older version saved.

`agentbrew status` lists stale PATH links to agentbrew builds and prints a
repair command for each. It reads the linked package without running it.
It also reads simple wrappers that use `exec` with an absolute CLI path. See [build checks](docs/drift-detection.md#status-output).

Agent-session env, drift fix lines, stale builds, the `Auto-repair` states, the job's Node path, and maintenance logs: [drift detection details](docs/drift-detection.md#status-output).

### MCP endpoint repair

[How sync repairs endpoints](docs/user-stories/06-drift-detection.md#mcp-endpoint-repair).

### Servers that need a variable bypass mcpm

mcpm does not expand `${VAR}`, so sync writes such a server directly into each client.
[Which clients get it](docs/user-stories/06-drift-detection.md#servers-that-need-a-variable-bypass-mcpm).

### Remote HTTPS MCPs bypass mcpm

[OAuth and TLS settings](docs/user-stories/06-drift-detection.md#remote-https-mcps-bypass-mcpm).

### Servers the probe cannot authenticate

`agentbrew`'s probe is unauthenticated by design, so a server that requires
per-client OAuth can never return `ok` no matter how healthy it is. Declare that
in the catalog with `probeSuppression` (`statuses`, `reason`, `retryPolicy`) and
the entry is kept out of the unhealthy count, skipped by the heal loop, and
excused from the `smokeCall` lint rule. `agentbrew status` stays honest about
everything else.

### Quarantining an unusable endpoint

Some endpoints cannot be repaired from this machine: a service that
authenticates the user and then denies authorization, a decommissioned host, an
entitlement only its owning team can grant. Left in place, one such endpoint
reports a failed MCP connection in every agent on every launch, which buries
the failures that are actionable.

Add a `quarantine` block in `state.yaml` to keep the definition and its evidence.
Sync with pruning enabled withdraws deployed copies:

```yaml
mcpServers:
  - name: some-remote-mcp
    url: https://example.internal/mcp
    quarantine:
      reason: gateway returns 403 for an authenticated user
      since: '2026-01-01T00:00:00.000Z'
      owner: platform-team
      evidence: 'trace 1-abc; unsubscribed in the internal MCP marketplace'
```

Sync reports the server, reason, and owner. Remove the block once the endpoint works again.

## Context budget measurement

Static snapshots cover rules, skills, MCP, and [Codex instruction bytes](docs/measure-context-budget.md). Runtime snapshots show Claude usage. Both live in `~/.config/agentbrew/metrics/`.

```bash
agentbrew measure context          # refresh latest.json + dated history
npm run measure:context            # same, from agentbrew repo dev tree
bash scripts/measure-context-budget.sh   # cron/launchd wrapper
agentbrew lint                     # actionable static failures (duplicate headings, section budgets)
bunx ccusage claude daily --json   # optional Claude runtime (skipped gracefully if missing)
```

`agentbrew lint` fails when the install lacks its built-in skills folder (`skill-plugins/dev`). Reinstall agentbrew then.

`agentbrew lint` warns about instructions that rely on a skill disabled by [`skillsOff`](docs/skill-directories.md#turn-a-skill-off). It reports the file and line so you can remove the pointer or add an "if installed" fallback.

In a packaged install, this check covers only the shipped hooks and rule templates. A source checkout also includes skill instructions, commands and `docs/shared-rules.md`.

`agentbrew lint` fails when a deployed global instruction file exceeds 21,370 bytes, and warns above 8 KiB (8,192 bytes). It measures the whole file, including user text and managed rules. It also fails when agentbrew's own text in the file exceeds 12 KiB ([byte budgets](docs/rule-ownership.md#byte-budgets)). Move detailed procedures into on-demand files or skills, then sync.

The error names the file that owns each part of the text, so you edit the source and not the generated copy:

- **shared rules**: `~/.config/agentbrew/shared-rules.md` (the block between `<!-- agentbrew:start -->` and `<!-- agentbrew:end -->`).
- **agentbrew template**: `templates/AGENTS.md` (the block between the `agentbrew:instructions` markers).
- **your text outside the agentbrew markers**: the deployed file itself.

If a start marker has no matching end marker (or the reverse, or the end comes first), sync leaves that file unchanged and reports an error with the file path and line. Add the missing marker or remove the stray one, then sync again.

It also lists the three largest `##` sections. Move those into skills first. When two agents get the same text, the second one prints only `same text as <agent>`.

**What gets captured:**

- projected deployed rules tokens and soft-token headroom
- `alerts[]` (low headroom / over-threshold)
- top H2 sections from shared-rules, and the shared-rules byte count
- agent/MCP/skill/command inventory from `agentbrew status`
- optional ccusage daily JSON with `runtime.ccusage.today` rollup
- optional openusage daily JSON with `runtime.openusage.today` rollup

 The `deployed` block splits the real Claude Code rules file (`~/.claude/CLAUDE.md`) by its agentbrew markers: agentbrew instructions, personal text outside the markers, shared rules, catalog rules, and team rules.

It gives each source's share and lists any long line that appears in two sources, so you can see what to move into a skill or keep in one place. The `lintPassed`, `lintErrors`, and `lintWarnings` fields, like the `Config:` line in `agentbrew status`, use the same checks and counts as `agentbrew lint`, in every mode.

**What stays native, and why.** Runtime usage comes from standard tools: ccusage (Claude) and openusage (multi-provider). agentbrew only runs them and keeps their JSON.

The rest is agentbrew-specific, so no standard tool computes it. The projected size of the deployed rules file (`rules-hygiene.ts`), the top shared-rules sections, the agent/MCP/skill inventory from `agentbrew status`, headroom alerts, and the capture throttle.

**Automatic refresh (throttled):**

| Trigger | Min interval | Mode |
|---------|--------------|------|
| SessionStart hook (`context-budget-measure`, opt-in via hooks overlay `enabled:`) | 6h | background, `--quick` (static-only) |
| `agentbrew sync --pull` post-sync | 24h | inline, static-only |
| Cron/launchd (`scripts/measure-context-budget.sh`) | weekly | full (optional ccusage) |

Skip a scheduled capture: `HOOK_BYPASS_CONTEXT_BUDGET_MEASURE=1`. Force refresh anytime: `agentbrew measure context`.

**Agents:** load the `context-budget` skill (or `templates/rules/context-budget-hygiene.mdc` when deployed) and read `~/.config/agentbrew/metrics/latest.json` before trim work. Weekly cadence: `RECURRING.md` → `context-budget-weekly-audit`.

## Agent time measurement

agentbrew times every Claude Code tool call, so you can see which steps are slow and which slow steps repeat. The `perf-record` hooks (on by default, async, never blocking) append one row per call to `~/.local/state/agentbrew/perf/YYYY-MM.jsonl`. They also log each attempt before a call runs, so `report` counts calls that never ran (a permission prompt, a hook block, a denial) as `blocked`. A row holds only a short step key such as `npm run verify` or `Edit:ts`, never a prompt, a full command, a path, or a secret.

```bash
node ~/.config/agentbrew/scripts/agent-perf.mjs report                 # this project, last 7 days
node ~/.config/agentbrew/scripts/agent-perf.mjs report --all --days 30 --json
node ~/.config/agentbrew/scripts/agent-perf.mjs report --session latest
node ~/.config/agentbrew/scripts/agent-perf.mjs brief                  # 5-line summary for agents
node ~/.config/agentbrew/scripts/agent-perf.mjs report --project NAME --blocked-pct --guards-hash HASH  # blocked % for a bet
```

At session start, Claude Code and Codex get the project document list and a shared-memory reminder from [`session-entry-context`](docs/hook-protocol.md#manifest-schema). When shared memory is enabled, [`session-memory-profile`](docs/shared-memory-research.md#profile-at-session-start) also loads the memory profile.

At session start, the `perf-brief` hook gives the agent a short brief of the slowest steps. When dotfiles is installed, the `updates-landed` hook also passes on its once-a-day "updates landed, run the checkup" line (`dotfiles-updates-landed`; dotfiles keeps that state), so the agent can suggest the checkup. After a turn with 5 or more minutes of tool time, the opt-in `perf-task-review` Stop hook asks the agent for a short "Time review" once. The opt-in `retry-failed-before-stop` Stop hook names unresolved tool failures and prompts the agent to verify uncertain outcomes before it retries safe, authorized actions.

At a stop of Claude Code or Codex, at most once in 10 minutes, the `chat-facts` hook saves one private row of numbers for each changed chat file: commands, exits, refusals and tokens, with no chat text. The row stays after the file is deleted ([chat facts](docs/observability.md#chat-facts)).

The opt-in [Claude Code closeout hook](docs/hook-protocol.md#check-closeout-before-stop)
reminds the agent about a missing status footer, config sync, or long-run report.
In other agents, use the owner workflow's closeout steps directly.

`AGENTBREW_PERF_REVIEW_MIN_SECS` changes the threshold. Turn it on by listing it under `enabled:` in `~/.config/agentbrew/hooks-overlay/manifest.yaml`.

The opt-in `poll-loop-hint` hook refuses a foreground Bash command that can `sleep` over 60 seconds, in a loop or not, and names the background wait instead. To wait a short time for a local server, set the tool `timeout` to 60000 ms or less: an `until`/`while` loop then gets a hint. Background watchers are never refused. `agentbrew sync` also sets the Claude Code status line to `agent-perf.mjs statusline`, unless you set your own. The `perf-review` skill explains how to read the report; the `session-report` skill covers tokens and cost.

Row schema, privacy rules, hooks, and the full command reference: [`docs/agent-perf.md`](docs/agent-perf.md).
The report separates sleep-loop syntax observations from unknown historical
rows and missing timing or correlation. These observations measure recorded
whole calls; they do not prove polling or identify timeout causes.

### One local metrics report

`agentbrew metrics` puts agent tool time, hook blocks and warnings, MCP health, and the [estimated time saved](#telemetry) from the last 7 days in one report. It reads only local logs and uploads nothing. `--days N` changes the window, and `--json` prints raw numbers.

When the [AgentsView](https://github.com/kenn-io/agentsview) archive and `sqlite3` are there, the report also counts failed tool calls per 1,000 and names the top five causes, against the window before. It prints fixed cause names, hook ids from agentbrew's own manifest and counts, never session text. `--exclude-project <name...>` leaves projects out. It counts only calls that the viewer marks failed ([viewer limits](docs/observability.md#viewer-outcome-limits-owner-mac)).

`agentbrew metrics --share metrics.md` writes an aggregate-only Markdown snapshot to attach to an issue or PR. The snapshot has no project names, paths, session ids, prompts, hook reasons, MCP server names, or hook ids from private overlays.

`agentbrew metrics share` is an opt-in weekly share of aggregate numbers only. The first run is a dry run that prints the exact payload. Pick a sink with `--sink dir:<path>`, `--sink git:<path>`, or `--sink none`; the base install has no default sink (an org overlay can set `AGENTBREW_METRICS_SINK`).

`--schedule weekly` sends once a week from the auto-repair scheduler. `AGENTBREW_EVENTS=0` turns it all off. Details: [`docs/observability.md`](docs/observability.md#weekly-metrics-share-opt-in).

## Share config across a team

Commit `Agentfile.yaml` to a team repo. If you have a global Agentfile, clone only. Skip the link, merge team entries into your personal file, then sync. Repeat the merge after each pull. Keep private values out of git.

```bash
git clone https://github.com/acme/agent-config ~/.config/agentbrew/team
# Only without a global Agentfile:
ln -s ~/.config/agentbrew/team/Agentfile.yaml ~/.config/agentbrew/Agentfile.yaml &&
agentbrew sync
```

Linked setup: `(cd ~/.config/agentbrew/team && git pull) && agentbrew sync`. Check with `agentbrew status --ci` (exit 1 on drift).

To share without git, run `agentbrew export -o my-setup.yaml`. Export refuses detected literal secrets. Use `${VAR}` references and review the [bundle](docs/user-stories/19-export-import.md) before sharing it. Your teammate runs `agentbrew import --bundle my-setup.yaml`.

## Company plugins

A company gives every engineer its private agent setup as a signed plugin: [install, trust, update and author plugins](docs/company-plugins.md).

## Migrating from team overlays (1.0)

agentbrew 1.0 removed `agentbrew team`. [Move an overlay to a plugin](docs/user-stories/27-team-overlay.md#migrating-from-team-overlays-10).

`agentbrew sync` soft-updates **agentbrew-managed skill sources** (catalog and global Agentfile `origin: global`) when their cache is older than 30 minutes, then re-copies any installed skills from the refreshed cache before deploying symlinks. User-, project-, and agentfile-added sources refresh only on explicit `agentbrew sync --pull`. Within the TTL window, plain `sync` stays quiet (no network). A `--only` selection without `skills` skips both steps: it fetches no managed skill source and copies no skill file.

Offline or auth failures on plain `sync` print a one-line warning and fall back to the cached copy. `agentbrew status --verbose` labels managed sources as **always-fresh on sync**.

Explicit `sync --pull` checks remote source caches again, even after an earlier read in the same process. It reports each refresh, skip or failure and records the accepted checkout's revision, never a newer remote revision over old files. Dirty or detached caches are retained with a reason. A pull copies no skill from a remote checkout with local edits, and says so. It exits nonzero when a source no longer ships an installed skill. A failed refresh exits nonzero. `sync --pull --dry-run` fetches and writes nothing.

When a pull cannot re-lock a source, it names the source and the reason, such as a checkout lease, and still deploys. If that source no longer matches `agentbrew.lock`, plain `sync` stays stopped. Release the lease ([recovery steps](docs/source-lease-recovery.md)), then run `sync --pull` again.

An `Agentfile.yaml` or `agentbrew.lock` that is there but does not parse stops the command that needs it. The same is true when `mcp`, `skills` or `sources` in an Agentfile is not a list. The message names the file, and the line for a YAML error. agentbrew does not save over that file: fix it (a leftover merge marker is a usual cause), then run the command again. A missing file is fine.

If a damaged Agentfile prevents a Git MCP update during `sync --pull`, the report names the file. The previous runtime stays in place.

A pull prunes dropped skills against the Agentfile it applied, including an explicit file or merged workspace declarations. Use `--no-prune` to keep previously installed skills when their declarations are removed.

### Selected pull modules

Use `sync --pull --only skills,hooks` to refresh sources and deploy only the selected sync modules. Without `--only`, the pull deploys every configured module. Module selection does not restrict source refresh.

A selected pull skips the mixed recommended install. When skills are excluded, it skips skill installation and deployed-skill refresh. When MCP is excluded, it retains Git-installed runtimes and does not publish replacement servers.

Excluded modules defer skill cleanup and rule-file reconciliation, including reconciliation through linked files. A later skills-selected run uses the retained cleanup ownership. Source URL corrections still apply before fetching. Links directly into refreshed source caches can observe new source bytes.

Explicit pulls hold acquired checkout leases through skill copies and revision reads. They skip busy checkouts and keep the lease if Git termination is uncertain. Other sources still deploy. Later pulls check the lease again. The summary lists checkout IDs and links to [source lease recovery](docs/source-lease-recovery.md). Manual Git commands ignore these leases.

Local artifact checkouts remain owner-managed. The output names the read path and asks you to fast-forward it explicitly. Git-installed MCP branches use the verified fresh-runtime updater. Pins and refusals remain visible. An artifact registration that still points into the previous MCP runtime stays there until you update that registration. The running checkout is never pulled in place.

## Supported agents

Claude Code and Codex are first-class. The matrix also lists existing best-effort and experimental integrations.

On macOS, `agentbrew sync` sends managed Codex MCP servers, rules, and skills
to existing Orca Codex homes. It uses the shared runtime home and any
managed account homes under `~/Library/Application Support/orca/`.
Terminal Codex panes use the synced MCP entries. In native chat, Orca's
thread settings take precedence. Sync skips an Agentbrew stdio server
when it would hide an Orca URL tool with the same name. Sync preserves
Orca project trust settings and leaves authentication files alone.
Run `agentbrew sync --dry-run` to preview changes.

When Codex is detected, `agentbrew status` also checks Orca's runtime and
account skill folders. If your copy hides a shipped skill, status names
the folder and shows the command to run after you move the copy aside.

Run `agentbrew status` to see where Orca's MCP tools overlap with
registrations Agentbrew syncs to Orca Codex homes. Keep one owner for each
server the client uses. Agentbrew remains the shared memory source. If
sync skips its stdio memory entry in Orca Codex homes, keep Orca's URL
entry for native chat. Before removing any registration, verify that the
affected client can use the one you keep. Document any token-scoped split.

Run `agentbrew status --ci` to verify `orca-mcp-duplicate-servers=0`, then
start a new Claude session in Orca and check for duplicate-tool warnings.
A count of `unknown` means Agentbrew could not inspect Orca's bot tool
list or Codex homes.
The overlap check is advisory.
`agentbrew status --json` exposes the names in `orcaMcpDuplicateServers`
(`null` when unreadable, omitted when Orca is absent).

Aider has no global rules file. When `aider` is on `PATH` or
`~/.aider.conf.yml` exists, `agentbrew sync` adds
`~/.config/agentbrew/AGENTS.md` to the `read:` list in `~/.aider.conf.yml`.
Aider has no skill loader either. To give it skills, name them in the
Agentfile's `aiderReadSkills:` list (for example `[handoff, analyze]`). Sync
then adds each `~/.agents/skills/<name>/SKILL.md` after `AGENTS.md`. Each listed
skill costs prompt tokens in every aider chat, so list only the ones you use.
Sync only adds entries. It keeps your other lines and comments, and it adds to
your own `read:` list when that list has one `- entry` per line. If adding an
entry would make the YAML invalid or change any other value (a `[a, b]` list,
for example), sync prints the lines to add and changes nothing. A chosen skill
that is not in `~/.agents/skills` gets a warning. Sync never removes an entry:
delete a dropped skill's line yourself.

Codex and OpenCode also read `~/.agents/skills` by themselves, and OpenCode
reads `~/.claude/skills`. A skill in one of those folders reaches them
without a copy in `~/.codex/skills` or `~/.config/opencode/skills`.

On macOS, when Orca is installed, `agentbrew sync` also adds
`~/Library/Application Support/orca` to `sandbox.network.allowUnixSockets` in
`~/.claude/settings.json`. Then the `orca` CLI reaches the Orca runtime socket
from a sandboxed Bash call, with no escalation prompt. Sync only adds this
entry and keeps your other entries. If you remove it, sync does not add it back.

> Cursor and Grok support was removed on purpose on 2026-10-19, because the author is certain that the companies behind these tools support war crimes in Ukraine. This is the author’s position. Please do not add support for these tools back. Slava Ukraini!

<!-- agent-matrix:start -->
### Sync surfaces per agent

Each column is a sync module. ✓ means `agentbrew sync` writes to that surface for that agent; — means the module is skipped because the agent has no matching config path.

| Agent | Skills | MCP | Rules | Commands | Agents | Hooks | Model |
|---|---|---|---|---|---|---|---|
| amp | ✓ | ✓ | ✓ | ✓ | — | — | — |
| augment | ✓ | — | ✓ | — | — | — | — |
| claude-code | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| claude-desktop | ✓ | ✓ | ✓ | ✓ | ✓ | — | — |
| cline | ✓ | ✓ | ✓ | — | — | — | — |
| codex | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| copilot | ✓ | ✓ | ✓ | — | — | — | — |
| firebender | ✓ | — | ✓ | ✓ | — | — | — |
| gemini-cli | ✓ | ✓ | ✓ | ✓ | — | — | — |
| goose | ✓ | ✓ | ✓ | — | — | — | — |
| kilo | ✓ | — | ✓ | — | — | — | — |
| kimi-cli | ✓ | ✓ | — | — | — | — | — |
| kiro | ✓ | ✓ | — | — | — | — | — |
| opencode | ✓ | ✓ | ✓ | ✓ | — | — | — |
| openhands | ✓ | ✓ | — | — | — | — | — |
| roo-code | ✓ | ✓ | ✓ | — | — | — | — |

### SKILL.md feature support

Sourced from [vercel-labs/skills README](https://github.com/vercel-labs/skills#compatibility). A skill that declares a feature its target agent does not support is skipped during sync.

| Agent | allowed-tools | context-fork | hooks |
|---|---|---|---|
| amp | ✓ | — | — |
| augment | ✓ | — | — |
| claude-code | ✓ | ✓ | ✓ |
| claude-desktop | ✓ | — | — |
| cline | ✓ | — | ✓ |
| codex | — | — | — |
| copilot | ✓ | — | — |
| firebender | ✓ | — | — |
| gemini-cli | ✓ | — | — |
| goose | ✓ | — | — |
| kilo | ✓ | — | — |
| kimi-cli | ✓ | — | — |
| kiro | — | — | ✓ |
| opencode | ✓ | — | — |
| openhands | ✓ | — | — |
| roo-code | ✓ | — | — |

Skills-only agents are experimental. Sync only writes to their `skillsDir`, and they are not tested on real user machines beyond the author's. They are: `adal`, `aider-desk`, `antigravity`, `bob`, `codearts-agent`, `codebuddy`, `codemaker`, `codestudio`, `command-code`, `continue`, `cortex`, `crush`, `deepagents`, `dexto`, `droid`, `forgecode`, `iflow-cli`, `junie`, `kode`, `mcpjam`, `mistral-vibe`, `mux`, `neovate`, `openclaw`, `pi`, `pochi`, `qoder`, `qodo`, `qwen-code`, `replit`, `rovodev`, `tabnine-cli`, `trae`, `trae-cn`, `universal`, `warp`, `zencoder`.
<!-- agent-matrix:end -->

### Hosts

A host is an app that runs agents and changes where they read config. It is not an agent, so it has no row above. agentbrew detects [Orca](docs/support-matrix.md#hosts-orca) (`com.stablyai.orca`) from its env vars and app path. `agentbrew status` and the doctor (`status --ci`) then print the Orca version when known, its user-data dir, and both Codex homes: the system `~/.codex` and Orca's `<user-data dir>/codex-runtime-home/home` (by default `~/Library/Application Support/orca/codex-runtime-home/home`). `agentbrew status --json` puts this under `hosts.orca`.

For a custom macOS install, set `AGENTBREW_ORCA_APP_PATH` to the full path
of the Orca app bundle in your terminal. This setting does not mark the
terminal as an Orca session. On Windows, Orca data defaults to `%APPDATA%/orca`.

## How agentbrew compares

<!-- competition-readme-table:start -->
<!-- Last refreshed: 2026-11-16. Source: docs/competition-snapshot.json; run `npm run docs:competition` after updating it. -->

| | AgentBrew | [skills CLI](https://github.com/vercel-labs/skills) | [MCPM](https://github.com/pathintegral-institute/mcpm.sh) | [ai-rules-sync](https://github.com/lbb00/ai-rules-sync) | [block/ai-rules](https://github.com/block/ai-rules) | [skillfile](https://github.com/eljulians/skillfile) |
|---|---|---|---|---|---|---|
| Skills sync | Supported targets | 79 listed targets | — | Native assets | Supported targets | 8 agents |
| MCP sync | Yes | — | 10+ clients | — | Partial | — |
| Rules sync | Yes | — | — | Native assets | 11 agents | — |
| Commands sync | Yes | — | — | Native assets | Supported targets | — |
| Hooks sync | Yes | — | — | — | — | — |
| Drift detection | Auto (30 min) | — | Manual | — | Manual | — |
| Auto-repair | Yes | — | — | — | — | — |
| Catalog | Curated | skills.sh | mcpm.sh | — | — | 110K+ skills |
| Declarative config | Agentfile | — | — | JSON (project/user) | Markdown dir | Skillfile |
| Lock file | SHA tracking | Yes (v3) | — | — | — | Yes (SHA + patches) |
| Export/import | Yes | — | — | — | — | — |
<!-- competition-readme-table:end -->

See [docs/COMPETITION.md](docs/COMPETITION.md) for the full analysis. Run `npm run docs:competition` after editing `docs/competition-snapshot.json`.

## CLI reference

A failed prerequisite returns a nonzero exit code and a recovery hint.
Run `agentbrew init` before `hooks verify`, `memory enable`, or importing
from agents with `import` or `import --from <agent>`.
Check the directory passed to `skills validate --builtins --built-in-skill-root`.
An empty directory is valid. An unknown `import --from` agent or a missing
`commands add` file stops the command before sync. Check the exit code of
`setup opencode` after an Ollama install or model download. Run
`hook install --git` inside the target repository.

With `--json`, parse stdout and read build diagnostics on stderr.
`catalog --bundles --json` lists names and members under `bundles`.
`mcp probe --json` succeeds with empty `results` when no servers are configured.
If you name a server and it cannot be found, the command exits 1 and includes
an `error` in the JSON.

Compare tooling changes with [weekly delivery](docs/observability.md#local-delivery-history).
Start with a short note or import your merged pull requests. Either action
enables local history for future syncs.

```bash
agentbrew measure change example/tools "Simplify review steps"
agentbrew measure pr-sync              # optional --host github.example.com or --ticket-prefix PROJ
agentbrew measure week --owner example
```

Run `agentbrew doctor` to check the real Codex startup list outside a project.
It reports description coverage, duplicates, characters and the largest installed sources.
Run `agentbrew sync` to repair the list. See [Codex skill selection](docs/skill-directories.md#codex-skill-selection)
for pins, lookup and settings ownership.

```
agentbrew                              The one start command: state, what needs you, Next: command
                                       (auto-init on first run in a terminal; reads only after that)
agentbrew config [--json]              Each setting with its value, source, and allowed values
agentbrew config set <key> <value>     Check one setting and save it to state.yaml
agentbrew doctor                       Check native hook pins and the Codex skill budget
agentbrew doctor --find <name>         Locate an installed skill by name
agentbrew actions [--json]             Every action with its arguments and notes (for agents)
agentbrew audit-skills [--json] [--into <repo>]
                                       Local skills/commands no source owns: merge, merge?, or adopt
agentbrew init [--force] [--skip-install] [--skip-sync]
                                       Detect agents + install recommended + sync (idempotent)
                                       --skip-install: no source fetch, no skill installs
agentbrew status [--verbose] [--fix [--approve-cache-repairs]] [--ci] [--json]
                                       Show agents, servers, sources, skills, drift
agentbrew sync [--dry-run] [--no-prune] [--only <modules>] [--rollback]
                                       Deploy + repair drift (prunes by default)
agentbrew sync --replace-old-copies [--yes]
                                       Replace unedited old copies that hide a built-in skill
agentbrew sync --pull   Fetch and deploy. See docs/source-lease-recovery.md
agentbrew sync --agentfile <path>      Apply an Agentfile before syncing (dotfiles workflow)
agentbrew sync --workspaces <paths>    Also apply every per-repo Agentfile in these workspaces
agentbrew sync --no-prune --agentfile <path>
                                       Add/update from that Agentfile, keep existing state entries
agentbrew sync --dry-run --agentfile <path>
                                       Preview that Agentfile without changing state

agentbrew install [name]               Install from catalog, npm, source, or folder
agentbrew install <name> --refresh     Refresh a verified Git skill without pulling other sources
agentbrew install <name> --recover-refresh
                                       Check both copies and keep the published version
agentbrew install @scope/pkg           npm package (auto-detected as MCP)
agentbrew install srv -- <cmd> <args>  Any command as an MCP server
agentbrew install srv -c <cmd> -a <args...>
                                       Same, with flags; a -y after -a stays in the MCP args
agentbrew install srv --url <url>      SSE/HTTP server
agentbrew install --git <url>          MCP server from a git repo
agentbrew install user/repo            GitHub skill repo (adds as a source)
agentbrew bootstrap <source>           Run a source-declared bootstrap script
agentbrew remove [name]                Remove any item (auto-detects type)

agentbrew catalog [--search <term>]    Browse available items
agentbrew lint                         Validate all config files (exit 1 on errors)
agentbrew lint --rules-only            Only check rule ownership (duplicates, conflicts, budgets)
agentbrew skills validate [--builtins] [--verbose]
                                       Check SKILL.md frontmatter and body (exit 1 on errors)
agentbrew skills coverage [--builtins] [--ci]
                                       Report skill structural and eval test coverage
agentbrew rules dedupe                 Remove repeated blocks from shared-rules.md
agentbrew import [--from <agent>]      Discover MCP servers from agent configs
                                       (mcpm bridge `mcpm_*` entries are
                                       mcpm-managed — excluded from unmanaged noise)
agentbrew export [-o file]             Export portable config bundle
agentbrew setup [server]               Configure API keys for MCP servers
agentbrew setup --all [--yes] [--dry-run] [--force] [--dir <dir>]
                                       Multi-repo setup chain: sync, dotfiles,
                                       careerbrew, audit-skills; skips done steps,
                                       keeps going after a failure, lists failures.
                                       Reuses a checkout found on PATH or under
                                       --dir (default ~/apps, depth 2) before cloning
                                       Done steps: ~/.local/state/agentbrew/setup-all.json
                                       (delete it or pass --force to rerun all)

agentbrew plugin <subcommand>          Manage signed company plugins
agentbrew hook install --shell         Install shell hook for project detection
agentbrew hook remove --shell          Remove the shell hook lines agentbrew wrote
agentbrew upgrade [--check]            Name the command that gets the newest release
                                       Checks now, even if an automatic check failed.
                                       Automatic checks wait 24 hours between attempts.
agentbrew env {check|sanitize}         Review env vars that could leak across sessions
agentbrew completions install [shell]  Install shell completions (bash, zsh, fish)
agentbrew completions uninstall [shell] Remove the installed completion script
agentbrew telemetry status|on|off|ask|send [--dry-run]
                                       Anonymous performance numbers, only after you say yes;
                                       send --dry-run prints the exact body
agentbrew metrics [--days N] [--json] [--share [file]] [--exclude-project <name...>]
agentbrew metrics share [--dry-run] [--send] [--sink dir:<path>|git:<path>|none] [--schedule weekly|off]
                                       Local agent time, hook, and MCP metrics;
                                       --share writes a privacy-safe snapshot
agentbrew contribute [--dry-run] [--title <t> --body-file <f>] [--draft]
                                       Open a PR from this branch upstream
                                       (checks upstream push access; forks when access is absent)
agentbrew report --title <t> --body-file <f> [--repo <owner/name>] [--yes] [--dry-run]
agentbrew report --off | --on
                                       Draft an issue for a tool's repo: scrub private
                                       details, show the exact text, post only with --yes
                                       (see CONTRIBUTING.md "Report problems and ideas")
agentbrew classify <repo-path>         Classify a repo as solo or shared (downstream
                                       safety-rail input for orchestrators)
                                       Override file: ~/.config/agentbrew/repo-class.yaml
```

`agentbrew --help` shows all commands grouped by category. `agentbrew actions` lists the same commands for agents, generated from the CLI parser, so a new command appears there by itself. When you add one that needs the user's own terminal (an interactive prompt, a foreground loop) or is hard to undo, add it to `TERMINAL_ONLY` or `CONFIRM` in `src/actions.ts`.

`agentbrew env check` reports which override variables are set without printing
their values or value prefixes. It exits with status 1 when an override is set.

Use `eval "$(agentbrew env sanitize)"` to clear environment overrides before
starting another agent. This command writes only `unset` code, or nothing,
to stdout. Its banner, repair summary and upgrade notices use stderr.
Ordinary command banners keep their existing output stream.

A hidden command needs a reason in `NOT_ACTIONS`. Some commands are scheduled for deletion — see [docs/VISION.md § "Shipped — being removed"](docs/VISION.md#shipped--being-removed) and the [open tasks](https://github.com/fyodoriv/agentbrew/issues?q=is%3Aissue+is%3Aopen+label%3Atasks.md).

`agentbrew lint` also guards instruction/rules bloat. See `docs/agent-bloat-lint.md`. It checks:

- duplicate `##` headings
- repeated subsection markers inside one shared-rules section
- sections above the shared-rules token budget
- deployed rules files projected above the 40k-character budget
- built-in skill token/line budgets (with regression vs `docs/skill-baselines.json`)
- command size caps, and `.mdc` rule template scope/size checks
- one owner per rule: repeated or conflicting rules, links to missing files or headings, retired tool names, byte budgets, and drift between deployed copies (`agentbrew lint --rules-only` runs only this; see [`docs/rule-ownership.md`](docs/rule-ownership.md))
- rule skill names: an error when a rule names a built-in skill that sync would not deploy, a warning for another skill
- local rule pins and retired commands: list them in `.agentbrew-lint.json` ([pin local rules](docs/rule-ownership.md#pin-local-rules-and-find-retired-commands))

## Status and roadmap

Three documents live next to each other and should be read together:

- [**docs/VISION.md**](docs/VISION.md) — what agentbrew is, the delegate→contribute→absorb strategy, and the lifecycle state of every capability (shipped-and-staying / shipped-being-removed / planned / not-building).
- [**Open tasks**](https://github.com/fyodoriv/agentbrew/issues?q=is%3Aissue+is%3Aopen+label%3Atasks.md) — the queue, as GitHub issues (label `tasks.md`, priority labels `priority/P0`..`priority/P3`). **P0** = deletion, delegation, or absorption (shrinks toward the ~5–7K-LOC minimum-viable orchestrator). **P1** = bug fixes and clarity. **P2** = life improvements. **P3** = blocked by policy — upstream contributions waiting on maintainers and long-tail research; `/next-task` must ask before claiming.
- [**docs/competition/vercel-skills-cli-vs-agentbrew.md**](docs/competition/vercel-skills-cli-vs-agentbrew.md) — deep comparison with the upstream tool we delegate to most. It covers the gaps we plan to absorb and the PRs we plan to engage with.

Every new-feature PR must answer *"why is this in agentbrew instead of skills CLI / mcpm.sh / block-ai-rules / caliber?"* The accepted answers live in VISION's Strategy section.

## Configuration layout

AgentBrew has two config files:

| | **Agentfile** | **state.yaml** |
|---|---|---|
| Path | `~/.config/agentbrew/Agentfile.yaml` (global) or `./Agentfile.yaml` (project) | `~/.config/agentbrew/state.yaml` |
| Contents | What you want: MCP servers, skills, sources, rules | What agentbrew discovered: detected agents, resolved paths, source metadata |
| Edit by hand | Yes | No — agentbrew manages this |
| Commit to git | **Yes** — this is your portable config | **No** — machine-specific cache, regenerates from `init` |

When commands overlap, a save reads the latest `state.yaml` before writing.
It matches sources by URL and agents and MCP servers by name. A pull keeps
entries added by another command and skips entries removed during the pull.
If both commands edit the same field, the last save wins. On macOS and Linux,
a lock covers the read, backup and write. Windows uses atomic replacement
without that lock, so writes that overlap during the save can still race. A system with no working
lock tool (a BusyBox `flock`, an older macOS `lockf`) saves the same way. A
lock that another command holds still stops the save.

## Development

A pull request merges when the hosted full gate passes on its head: the `Linux verification` and `Linux hook fixtures` jobs. Hosted CI runs it on each pull request, each push to `main`, and nightly. `bash scripts/local-gate.sh <pr>` is an optional second route: it runs the full gate on the owner's Mac and posts a `local-gate` status. The opt-in `block-local-tests` hook blocks other test runs in an agentbrew checkout; `export AGENTBREW_ALLOW_LOCAL_TESTS=1` before the agent starts to run them here ([docs/ci.md](docs/ci.md#the-hosted-full-gate-is-the-merge-check)).

```bash
bash scripts/worktree-deps.sh          # install deps; no-op when package-lock.json is unchanged
npm run dev -- status                  # run the CLI from source
npm test                               # Vitest tests related to the diff (inner loop)
npm run test:all                       # full Vitest suite
npm run typecheck && npm run lint      # tsc + biome + lint guards
npm run lint:changed                   # biome on changed files only (inner loop)
npm run verify:changed                 # inner-loop gate: only the checks the diff can break
npm run verify                         # full gate: build smoke + typecheck + lint + tests
npm run perf:gate                      # fail when a tracked command got over 10% slower than the merge-base (part of both gates)
npm run build                          # deps drift guard + tsup → dist/ + CLI smoke
npm run verify:build-pipeline          # npm ls + build + dist/cli.js --version
```

Rule 9 requires Hypothesis, Success/Acceptance, Pivot, Measurement, and Anchor on every `- **ID**:` task block, with no grandfathered tasks; this repo keeps tasks in GitHub issues, and `npm run verify` fails if a `TASKS.md` with tasks comes back. Two local checks run in `npm run verify`. `scripts/check-rule-8-pattern-conformance.mjs` checks the VISION.md "Pattern conformance index" against each file's `Pattern:` comment, and `scripts/check-rule-16-defaults.mjs` fails when a CLI flag has no row in `docs/cli-flags-audit.md` saying why it is not the default.

`npm run verify` also runs `scripts/check-rule-3-test-first.mjs`, the test-first half of rule 3. It fails when the branch (committed or not) changes a non-test file under `src/` but changes no test file, unless a commit message on the branch has a `Test exemption: <reason>` line. It compares against `origin/main` (`--base <ref>` or `TEST_FIRST_BASE` to change it) and skips when that ref has no merge base.

`npm run verify` checks the [gate runtime](docs/ci.md#run-the-local-gate-without-pauses) before it runs `scripts/check-lockfile-sync.sh`. That script runs `npm ci --dry-run` with npm 10 on a temp copy of `package.json` and `package-lock.json`, and fails when they disagree. Newer npm accepts some lockfiles that npm 10 rejects, so a lockfile can pass for you and still break `npm ci` for npm 10 users.

The step is cached until a package file changes. npm 10 comes from the npx cache; with no network and no cache, the check fails in seconds with a clear message. `lefthook.yml` runs the same check on pre-push when a pushed commit touches a package file.

That works only when lefthook installs the repo's hooks. A global `core.hooksPath` that does not call lefthook skips it, and then `npm run verify` is the catch.

`scripts/build-pipeline-guard.sh` and `scripts/worktree-deps.sh` compare the installed packages with `package-lock.json` through `npm query`. Each npm call has 30 seconds (`AGENTBREW_DEPS_COMPARE_TIMEOUT_MS` changes it). When npm runs out of time, nothing was compared: both scripts exit 75 and say to retry. After a fresh install or copy, `worktree-deps.sh` keeps a pending mark, so the retry only compares. A real version mismatch exits 1 and says to run `npm ci`. One exception: when a pending install does not match, `worktree-deps.sh` installs again. A `node_modules` that is a symbolic link is replaced by a real folder; the linked folder is not touched. `worktree-deps.sh` also fails when `npm ci` changes `package-lock.json`. To set up a new worktree, use this script, not `npm install`: `npm install` can rewrite the lock file, and then the script cannot copy `node_modules` from the main checkout.

### Dependency security

The runtime patch stage and later development patches are merged, but the full
development graph retains the Nunjucks/Chokidar peer conflict (published
Nunjucks 3.2.4 requires optional Chokidar `^3.3.0`, while Promptfoo declares
`5.0.0` / `6.0.0`). A fresh npm 10.9.9 install of the unchanged lockfile
reproduces the same optional extra-package reports and Chokidar peer conflict;
the specific installer cause is unproved.

The OpenCode SDK override applies only to SDK 1.19.0, which pins
cross-spawn 7.0.6. Remove the override when the locked SDK release uses a
patched cross-spawn range.

The locked Promptfoo and MCP filesystem packages still require Glob 13
and Minimatch 10. The fixed releases require new parent ranges.
The [dependency alert plan](https://github.com/fyodoriv/agentbrew/issues/2048)
tracks those updates and the remaining peer work. Verify the full graph
and check the alert states on GitHub after the fixes merge.

### How `main` health is checked

GitHub Actions runs the full gate on every pull request and on every push to `main` ([`docs/ci.md`](docs/ci.md)). CI is Linux only; macOS coverage is the local gate and the nightly job (`macos-nightly.yml`, never a required check). The same gates run locally:

1. `npm run verify` is the full gate. The hosted check runs it on every PR; merge only when it is green. Locally, iterate with `npm run verify:changed`.
2. `npm run checkup` lists your open PRs and unmerged branches first (finish them before new work), then runs the doctor (`agentbrew status --ci`), the cached gate, metrics, and a speed review. It ends with a local HTML page, `.metrics/checkup.html` (the verdict, the blockers, and what to do next). Run it on a fresh `main` checkout after a burst of merges, or monthly. On supported installs, the checkup shows the previous completion time and checked commits, then records the current result. If a signal stops the doctor, gate, or metrics step, the checkup prints the step, exit status, and log path. It keeps the log and the previous record. Use `agentbrew checkup-run show agentbrew` to read the last record.

More checks: [build, e2e and release checks](docs/ci.md#build-e2e-and-release-checks) and the [agent-artifact inventory gate](docs/testing-agent-artifacts.md#static-inventory-gate).

### Learning a project

Learning a project moved to careerbrew, which keeps study state across days:
spaced reviews, retests, and mastery per section. Use its `learn-project` skill
or the `/careerbrew-learn` command. agentbrew still lists the upstream
`tutor-setup` and `tutor` skills in its catalog.

### Retired Claude Code mods

`agentbrew status` and its health checks report user-installed `@agentbrew-mods`
plugins whose source is no longer in the registered local marketplace. Each
warning names the user-scope `claude plugin uninstall` command. The check is
read-only and does not change other marketplaces or project installations.
Unavailable marketplace metadata is not proof that a mod was retired.

### Releases

GitHub Actions releases `main` on its own when a release is needed
(`.github/workflows/release-on-need.yml`). Nobody runs a command.

- **When**: after `CI` or `OSS Readiness` finishes on `main`.
  The job releases `main`'s head only when every check on it passed, including
  `Linux verification`, `Linux hook fixtures` and the leak check. Otherwise it prints why and exits green.
- **Need**: at least one `feat`, `fix` or `perf` commit, or a breaking change, since the last `v*` tag.
  `docs`, `chore` and `test` commits never cause a release.
- **Version**: a breaking change bumps minor while 0.x, else major; `feat` bumps minor; `fix` and `perf` bump patch.
  A `package.json` version above every tag was never released, so it is released as is.
- **Output**: an annotated tag, a GitHub Release with notes from commit subjects, and the
  `npm pack` build attached. The build takes its version from the tag; nothing is committed to `main`.
- **Homebrew**: with the `HOMEBREW_TAP_TOKEN` secret set, the job writes `Formula/agentbrew.rb`
  in `fyodoriv/homebrew-tap`, pinned to the published asset's `sha256`. A failed tap write
  fails the job. Without the secret (a fork, say), it prints a notice and succeeds.
- **agentbrew-hook**: two more jobs ship the [native hook entry point](docs/hook-protocol.md#native-entry-point).
  One builds an archive for each platform (macOS on Apple silicon, Linux on x86-64), both on Linux, and attaches it to the release.
  The other writes `Formula/agentbrew-hook.rb` to the tap from the published archives, so
  `brew install fyodoriv/tap/agentbrew-hook` installs that release.
  With the binary on `PATH`, `agentbrew sync` writes Claude Code hook commands that run it;
  without it, sync keeps the `bash` commands.
- **npm**: not published. npm stays frozen until the Homebrew install works.

Run it by hand: `gh workflow run release-on-need.yml --ref main`. A run never publishes
twice, replaces an attached archive, or lowers a tap formula's version. A run with no new
release finishes the newest one, so a half-done release repairs itself on the next push.
The rules live in `scripts/release-on-need.mjs` (tests: `src/release-on-need.test.ts`).

See [AGENTS.md](AGENTS.md) for repo layout and editing rules.

## License

MIT
