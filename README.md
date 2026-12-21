# agentbrew

[![npm version](https://img.shields.io/npm/v/agentbrew.svg)](https://www.npmjs.com/package/agentbrew)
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
git clone https://github.com/fyodoriv/agentbrew.git ~/agentbrew && bash ~/agentbrew/scripts/install.sh run  # ends with the doctor
```

Or try it without a clone:

```bash
npx agentbrew              # try it — detects agents, installs recommended set, schedules drift repair
npm install -g agentbrew   # or install globally for faster startup + tab completion
```

Requires Node.js 20.11+ and git.

**First run:** In an interactive terminal, `agentbrew` auto-runs `init` — detects agents, installs recommended items, schedules background drift repair. In CI, pipes, and agents, it changes nothing and prints the command to run (`agentbrew init`). Opt out with `AGENTBREW_NO_AUTO_INIT=1`. `agentbrew config set autoRepair off` turns the background repair job off for good (`AGENTBREW_NO_AUTO_SYNC=1` does it for one run), and `AGENTBREW_NO_SHELL_HOOK=1` leaves your shell rc file alone (the one-step installer applies your answers).

**One command after that:** `agentbrew` (no arguments) in the shell, or `/agentbrew` in an agent ([`commands/agentbrew.md`](commands/agentbrew.md)). It ships in the package, and every `agentbrew sync` deploys it, to Claude Code too without `ai-rules`.

Your own `~/.config/agentbrew/commands/agentbrew.md` or an Agentfile dir overrides it. `agentbrew config set builtinCommands off` or `agentbrew remove agentbrew` turns it off. With your own version present, `remove` deletes only yours.

It prints the state, what needs you, and a `Next:` line with the exact command for each fix. It reads local files only and changes nothing.

`agentbrew config` shows each setting with its value and source; `agentbrew config set <key> <value>` checks a value and saves it. Agents find every other command with `agentbrew actions --json`: one list generated from the CLI, with each command's arguments and whether it needs the user's own terminal or a yes first. agentbrew has no UI of its own, so every action runs through the CLI and agents; `src/action-parity.test.ts` fails when a command misses the agent path.

**Worker models.** One setting decides which model plans and which implements; agentbrew's skills read it at every worker start.

```bash
agentbrew config set plannerModel claude-opus-5-6
agentbrew config set implementerModel claude-sonnet-5-6
```

| Key | Default | Value |
|---|---|---|
| `plannerModel` | `claude-opus-5-6` | a model id |
| `plannerEffort` | `xhigh` | `low`, `medium`, `high`, `xhigh`, `max` |
| `implementerModel` | `claude-sonnet-5-6` | a model id |
| `implementerEffort` | `medium` | `low`, `medium`, `high`, `xhigh`, `max` |
| `implementerAgents` | `claude,kimi,codex` | ordered agent ids, no spaces |

The implementer model and effort apply to Claude. Kimi and Codex keep the model from their own config.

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

The [feature guide](docs/feature-guide.md) ranks what ships by usefulness and attention cost. It includes activation steps, host limits, and links to the source and measured results.

Most developers use multiple AI coding tools. Each stores config in its own format (JSON, TOML, YAML, markdown). Add an MCP server: edit several config files. Add a skill: copy into each agent's skill directory.

Something breaks silently: nobody notices until a tool stops working.

- **One source of truth, every agent gets it.** Install once, deploy to every agent in its native format. Custom servers get the same treatment as catalog items.
- **Self-healing.** Background drift checks every 30 minutes. If an agent update or manual edit breaks the deployed config, it auto-repairs.
- **Never destroys your data.** Manual edits, user-added servers, custom rules — all survive every sync, update, and auto-repair.
- **Declarative.** Commit an `Agentfile.yaml` to your dotfiles; a fresh machine bootstraps in one command.
- **Curated 200+-item catalog.** It holds skills from [Vercel][], [Anthropic][], [obra/superpowers][], [Every Compound Engineering][], [gstack][], [Supabase][], [Trail of Bits][], [slavingia/skills][], and [awesome-design-md][]. The team overlay adds more when enabled.
- **Restore the last snapshot.** A real sync, `sync --pull` included, saves the previous configuration. Run `sync --rollback` to restore it. The CLI rejects `--rollback` and `--dry-run` together.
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
| Sync is fast enough to run often | Under 2 s keeps a tool inside a user's flow (Nielsen 1993, response-time limits) | `sync` time, goal 2,000 ms or less | 933 ms (median of the last 20 of 349 syncs over 9 days) | `docs/proof/metrics.json`, real use |
| Sync works reliably | A low failure share is what makes background sync safe | failed `sync` runs, goal 5% or less | 0% (349 syncs, 2026-10-18 to 2026-10-27) | `docs/proof/metrics.json`, real use |
| Self-healing: the scheduled repair runs cleanly | A repair loop only helps when its own runs succeed | failed scheduled repairs, goal 5% or less | 3.6% (307 scheduled repairs, 2026-10-18 to 2026-10-27) | `docs/proof/metrics.json`, real use |
| Self-healing: drift gets fixed | Drift found and fixed by the loop is the outcome the claim promises | drift items the repair fixed | 38.9% (14 of 36 drift items seen by 307 repairs) | `docs/proof/metrics.json`, real use |

Field data comes from 1 machine(s), each named by a salted hash: `m-c525f1fce3` (349 syncs, 307 repairs, as of 2026-10-27).

Engineering health (from the code and the local gate, not field proof):

- agents with a full sync surface: 14 agents (agents with more than a skills folder in agents.yaml); local run, 2026-10-27, m-c525f1fce3 (darwin arm64)
- catalog entries: 253 items (skills, MCP servers, CLI tools, plugins, rules in src/catalog.yaml); local run, 2026-10-27, m-c525f1fce3 (darwin arm64)
- passing `npm run verify` runs: not measured yet; local run, 2026-10-27, m-c525f1fce3 (darwin arm64)
- uncached gate time, goal 300,000 ms or less: not measured yet; local run, 2026-10-27, m-c525f1fce3 (darwin arm64)
- user files changed by a sync on a seeded home, goal 0: not measured yet; local run, 2026-10-27, m-c525f1fce3 (darwin arm64)
- seconds from a cold install to a clean `agentbrew status --ci`, goal 120 or less: 10 s (scripts/install.sh run to a clean agentbrew status --ci); local run, 2026-10-27, m-c525f1fce3 (darwin arm64), scratch HOME

Median `agentbrew sync` time per day (real use, ms):

```mermaid
xychart-beta
  title "Median sync time per day (ms)"
  x-axis ["10-18", "10-19", "10-20", "10-21", "10-22", "10-23", "10-25", "10-26", "10-27"]
  y-axis "ms"
  bar [1201, 951, 923, 780, 1184, 6108, 9229, 1012, 954]
```

Drift items the scheduled repair saw (real use). One item can count in more than one run. Honest gap: most were not fixed by the repair run that saw them.

```mermaid
pie title Drift items found by scheduled repair
  "Repaired" : 14
  "Not fixed by that run" : 22
```
<!-- proof:end -->

## Telemetry

agentbrew can send anonymous performance numbers to PostHog EU. You are asked at install; it is on only after you say yes (Enter counts as yes).
The maintainer reads the totals and averages (the dashboard is private) and uses them to catch a slow release.

**The question.** The installer asks it last, in your terminal: "Share anonymous performance numbers? [Y/n]". It shows what is sent, one example event, and the privacy promise first. It is asked only when a project key is present. A write-only project key ships in the repo. With none (a fork that empties the key file) nothing can be sent, nobody is asked, and the installer prints nothing about telemetry. With no terminal (an agent or a script runs the install) it asks nothing and nothing is sent; the next command you run in a terminal asks, and there only a typed `y` or `n` counts. That question never follows `--help`, `--version`, completion, or `--json` output. Unanswered, it comes back at most once a day and at most 3 times; after that only `agentbrew telemetry ask` shows it. A re-install or an update never asks again and never changes your answer; only `--no-telemetry` (or an opt-out variable) at a re-install turns a yes into a no. A yes covers only what happens after it: nothing recorded before the yes is sent.

**What is sent.** The command name, its duration, ok or error, counts, the agentbrew version, your OS and CPU type, and a random install id. A sync also sends `agents` (how many agents are detected on this machine, the set a sync targets; 0 when the sync stopped before a deploy step; a number, never a name). A sync or repair also sends `seconds_saved`, an estimate (see "How much it helps" below). A finished install sends one `install` event: `duration_ms` (the time to a clean `agentbrew status --ci`, in whole seconds) and `ok`, nothing else. One event per command run, sync, scheduled repair, error, and finished install:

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

**Say no, or change your answer.** Any one of these:

```bash
agentbrew telemetry off                        # records no; `agentbrew telemetry on` records yes
bash scripts/install.sh run --yes --no-telemetry   # records no at install, with no question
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

## Install a skill or MCP server

Use `agentbrew install quota-sprint` to enable `/quota-sprint owner/repo` for a weekly Codex quota reset. For continuous pacing across Codex, Claude and Kimi, follow the [switch-on steps](skill-plugins/workflow/quota-sprint/SKILL.md#switch-on). The coordinator reclaims finished worktrees after merges and on a timer. See the [coordinator workflow](skill-plugins/workflow/quota-sprint/SKILL.md).

```bash
agentbrew install debug                   # skill from the catalog (every agent)
agentbrew install modern-web-guidance     # browser compatibility, modernization, and Chrome extensions
agentbrew install context7                # live library docs MCP (recommended, all agents)
agentbrew install sourcegraph             # enterprise code search MCP (token + instance URL)
agentbrew install storybook-screenshot    # catalog CLI command + package binary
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
agentbrew remove context7                 # auto-detects type, removes from all agents
agentbrew catalog --search security       # browse + search the catalog
agentbrew catalog --cli                   # list CLI tools
agentbrew catalog --cli --search review   # search CLI tools
agentbrew skills coverage --builtins      # require in-repo skill eval coverage
agentbrew skills validate                 # check SKILL.md frontmatter and body (exit 1 on errors)
```

If a catalog install reports that setup is missing, it exits with status 1. Run `agentbrew init` before you retry. If any item of `install --recommended` fails, the run names the failed items instead of printing `✓ Recommended setup complete.`, and it exits with status 1. A catalog CLI tool whose command folder is missing also exits with status 1. If a rule install reports that shared rules are missing, run `agentbrew rules init` first.

The first `agentbrew rules init` can seed shared rules from an existing agent’s rules file. Review `~/.config/agentbrew/shared-rules.md` before you deploy it to other agents.

**A removed MCP server stays removed.** `agentbrew remove <server>` records the name in `declinedMcpServers` in `state.yaml`. The recommended set and project Agentfiles (a repo's `Agentfile.yaml`, applied when you sync from that repo) skip it. Your global Agentfile, an explicit `--agentfile`, or `agentbrew install <server>` adds it back.

`remove` records the name only when the server is in agentbrew's registry; a server that is only in an agent config is not recorded. So remove it from that config, or `agentbrew install` it and then `agentbrew remove` it.

**Optional delivery safeguards:** install `judged-drafts`, `functional-judge`,
`pr-evidence-labels`, `explain-before-showing`, `human-review-blockers`,
`judge-operator-audience`, or `status-footer` with `agentbrew install <name>`,
then sync. These rules cover draft checks, feature proof, clear evidence labels,
manual UI review, approval before sharing results, and live status. They are
off until selected. Read their text with `agentbrew catalog show <name>`.

To send your own chat messages, run `agentbrew install chat-drafts-only`, then
sync. Agents save judged drafts for you and suggest edits to sent messages.

The optional `chat-merge-recent-message` rule keeps already acted-on messages
in place. It uses a new draft for later-day nudges, even within 24 hours.

**Built-in skills stay built-in.** A name that ships in agentbrew's own `skill-plugins/dev/` and has no catalog entry (in `agentbrew install` or an Agentfile `skills:` list) always resolves to agentbrew's copy. agentbrew never searches the registry or your sources for it, and `sync --pull` never installs a team source's `recommended` skill with that name. To replace a built-in on purpose, name the source: `agentbrew install <name> --from <source>`. An Agentfile `skills:` entry always resolves as a skill, never as a catalog rule, MCP server, or CLI tool with the same name. `agentbrew install load-project-context` installs the catalog rule and says that a built-in skill shares the name (agentbrew always deploys that skill).

Catalog entries marked built-in must ship a `SKILL.md` under `skill-plugins/`. The install test checks each entry so agentbrew only lists built-in catalog skills it ships.

**Upstream skill creator.** `agentbrew install skill-creator` selects the optional Anthropic `anthropics/skills` workflow. It preserves existing owner destinations and the native Codex creator. These are different skill bodies; see [creator selection and owner conflicts](docs/skill-directories.md#catalog-owner-conflicts) before replacing one.

**Claude Code plugins from the catalog.** A `claude_plugins:` catalog entry names a repo, a full 40-character commit, and its `plugin@marketplace`. `agentbrew install <name>` clones the repo at that commit into `~/.local/share/agentbrew/claude-plugins/<name>`, registers the checkout as a directory marketplace, and enables the plugin, all through the `claude` CLI. (Claude Code itself can pin a marketplace only to a branch or tag, and both can move.) `agentbrew remove <name>` uninstalls the plugin, removes the marketplace and the checkout. `agentbrew status` reports drift: a checkout that moved, a plugin that is off, a marketplace that points elsewhere, or a catalog pin that changed. agentbrew records what it installed in `~/.config/agentbrew/claude-plugins.json` and touches only those plugins. `agentbrew catalog` (and `--search`, `--format json`) lists them with their repo and pinned commit, and `agentbrew install <name> --dry-run` previews one. A catalog Claude Code plugin is never recommended, so `install --recommended` never installs one.

**Native Claude publication status.** Run `agentbrew status --verbose`
to see whether a publication owner record needs review. With `--json`,
`nativePublication` is `owner-record-present` when its file metadata
matches, or `unavailable` when Agentbrew cannot verify the metadata.
This signal requires readable Agentbrew state. The probe uses file
metadata only and leaves the record in place.
It checks file metadata only: a regular file with one link, mode `0600`,
and the verified home-directory owner. Runtime coordination and recovery
are separate from this signal.

**Pin a git install.** `agentbrew install --git <url> --ref <ref>` (also `mcp add --git`) checks out one exact commit:

- A short name is looked up as a tag first, then as a branch. A tag wins over a branch with the same name. To pin that branch, pass `--ref refs/heads/<name>`.
- A full commit ID works: 40 hex, or 64 hex in a SHA-256 repo. A short commit ID, or another revision such as `HEAD~1`, is refused.
- A branch pin tracks that branch. `agentbrew mcp update <name> --fresh-runtime` builds its latest commit in a separate directory. A tag or commit pin stays fixed; use `install --git <url> --ref <ref>` to choose another pin.
- Every new runtime is built in an independent `~/.config/agentbrew/mcp-builds/<name>/attempt-<id>` clone. Agentbrew never checks out, rebuilds, moves or deletes files in the active runtime or a legacy `mcp-repos/<name>` cache. Repository build scripts remain trusted code; this is not a build sandbox.
- `agentbrew status --verbose` reports when a saved upstream ref proves a legacy MCP checkout is behind. The count uses the last fetched refs and the status check reads local data.
- A different runtime requires `--fresh-runtime` on `install --git`, `mcp add --git`, or `mcp update`. It starts with new cache-local runtime state. The old directory stays intact, and no data is copied automatically. Review any server-specific state migration first. `--yes` only stops prompts; it does not give this consent.
- A valid accepted same-commit runtime can be reused at its original path without rebuilding it. A legacy build-output list is not reuse evidence. Source identity, full commit and the resolved entrypoint must match the private runtime receipt.
- A failed or skipped build cannot supply uncommitted output. A fresh first install can use a committed entrypoint after its side build fails. A failed different-commit update is refused. Node directory entrypoints and Python files remain supported; external symlink targets are refused.
- Candidate builds run independently. Participating Git installers use a short publication lease and reload state before registration. This does not lock out old CLI processes or external editors. Success requires exact state and effective agent-config readback. A partial or unknown publication exits 1 and retains both complete runtime directories; some configs may already name the candidate. Check state and configs before retrying. No automatic whole-state rollback is attempted.
- Failed, interrupted and replaced candidates stay on disk for recovery. This consumes disk space; there is no automatic cleanup or runtime-data migration. Never delete an old runtime until you have confirmed that it is unused and its data is safe.
- A ref that starts with `-`, or is not a valid Git ref name, is refused before acquisition. Another source URL under an existing name, a missing origin, a symlinked runtime root or a linked worktree is refused. Use a different name to keep a different source.
- A trailing `.git` or `/` on a URL does not make it another repo, but the ssh and https forms of one repo do. A local path is recorded as an absolute one.

Git refusal messages identify the rejected step and its next explicit action. A missing runtime is not recreated: review its saved configuration, then install under a new name if needed. Credential-helper guidance for that refusal does not mean a connection or authentication was attempted.

**Env vars for a git install.** `agentbrew install <name> --git <url> --env KEY` (also `mcp add --git`) gives the server env var `KEY` as a `${KEY}` reference, which agents read from their own environment. `--env KEY=VALUE` stores the value as given, so keep secrets out of it. A bare `KEY` must be upper case (letters, digits, and `_`), and `KEY=VALUE` needs a value. A re-install keeps the server's env vars and adds or replaces the ones you pass; to drop one, `agentbrew remove <name>` and install again. agentbrew checks each key in the environment of the shell that runs the install, before it clones:

- With `--yes`, or with no terminal (an agent or a script), a missing key makes the install exit 1 and name the key. It never waits on a prompt.
- In a terminal, agentbrew asks for each missing value with hidden input, then offers to save it to your shell secrets file (as `agentbrew setup` does). Agents read it there only if your shell startup sources that file. Ctrl-C exits 130.
- agentbrew prints key names only, never values.
- An unattended install (`--yes`, or no terminal on stdin or stdout) also stops git's https login prompt (`GIT_TERMINAL_PROMPT=0`, no askpass program). A private https repo then clones only with saved credentials, such as a credential helper; without them, the clone fails at once instead of waiting.
SSH runs with `-o BatchMode=yes` added to your own ssh command (`GIT_SSH_COMMAND`, `core.sshCommand`, or `GIT_SSH`), so it fails instead of asking for a passphrase or a host key.
- A token in a git URL (`https://user:token@host/...`) shows as `***` in all agentbrew output, and the saved `gitUrl` leaves it out. The repo cache keeps it for fetching, so set up a credential helper before you delete the cache and run `mcp update`. A tool that runs with your terminal attached (`npx skills add` for a skill source) prints on its own: give such a source a credential helper, not a token in its URL.

Copilot in VS Code uses the default profile’s `mcp.json`.

**GitHub MCP.** `agentbrew install github` deploys GitHub's own hosted server (`https://api.githubcopilot.com/mcp/`) with `Authorization: Bearer ${GITHUB_TOKEN}`. The old `@modelcontextprotocol/server-github` npm package is archived. On load, agentbrew moves a saved `github` entry that still names it to the hosted server.

A fresh install always writes the hosted server, even on a machine with a local `~/.local/bin/*-github-mcp` launcher: GitHub maintains the hosted server, and the catalog curates rather than hosts. The launcher is used only to repair an old entry.

The launcher repairs an entry that still names the archived npm package, or whose launcher path no longer exists. To use a launcher for a new install, add the server by hand with the launcher as its command.

**Official MCP Registry (opt-in).** With `AGENTBREW_MCP_REGISTRY=1`, `install` looks up a name the local catalog does not have in the [official MCP Registry](https://registry.modelcontextprotocol.io/) — for example `AGENTBREW_MCP_REGISTRY=1 agentbrew install io.github.upstash/context7 --dry-run`. Local catalog entries always win, and a registry outage falls back to the local catalog with a one-line warning. Details: [docs/competition/official-mcp-registry-vs-agentbrew.md](docs/competition/official-mcp-registry-vs-agentbrew.md).

Adding a source indexes its available skills; it does not deploy every skill from that repo. `sync` deploys skills only after you explicitly install/select them, plus legacy manual `skillSourceDirs` outside tracked source paths that are already treated as opt-in source directories. A `skillSourceDirs` entry inside the source cache that no tracked source owns prints a `state.yaml` warning, because it would deploy every skill in that cache.

A tracked repo can have skills in more than one folder, such as `skills/` and `.agents/skills/`. Adding the source records each folder under a separate label. If two folders would get the same label, Agentbrew keeps the existing label and assigns a new one to the additional folder.

`agentbrew skills validate` knows the Claude Code skill fields `effort` (`low`, `medium`, `high`, `xhigh`, `max`, or an integer), `shell` (`bash` or `powershell`), and `when_to_use` (a string). It reports a wrong value as an error, not as an unknown field.

In-repo custom skills under `skill-plugins/dev/` must ship a spec-valid `evals/evals.json`. `npm run skills:coverage` is part of `npm run verify` and fails CI when any built-in skill is missing evals, even if aggregate coverage would otherwise meet the threshold.

The bundled `writing-plans` skill produces source-backed plans with explicit
alternatives, dependency-aware work, and versioned host-boundary contracts.
Use `task-command-center` with it when the plan spans a docs hub, Jira, or
multiple repositories. It keeps Jira tasks concise: Jira fields and links own
UI metadata, explicit non-goals stay excluded, and a requested single PR
remains one delivery boundary.

High-risk prompt-like artifacts also have deterministic Promptfoo checks. Use Vitest for structural or pure-helper invariants, Promptfoo evals for policy/behavior drift in prompt-like files, and explicit exemptions only when neither layer fits. Run `npm run eval:agent-artifacts` directly, or see [Testing agent artifacts](docs/testing-agent-artifacts.md). `npm run eval:plain-language` checks sampled chat, docs, PR, code-comment, and skill-wrapper output from Claude Code and Codex against the plain-language rule; pass `--surface <name> <file>` to score your own captured output.

Source repos can declare one-time setup in `agentbrew-source.yaml`:

```yaml
bootstrap: scripts/bootstrap.sh
```

After adding the source, run `agentbrew bootstrap <source>` to execute the script from that source's local cache. Bootstrap never runs automatically during `install` or `sync`.

**Secrets.** MCP servers that need credentials print per-token instructions after install. The setup wizard fills them in interactively. It hides what you type and prints key names only, never a value or part of one; to keep a current value, press Enter:

```bash
agentbrew install composio                 # deploys Composio Connect MCP (1000+ SaaS apps)
agentbrew setup composio                   # guided wizard → saves to ~/.zshenv.secrets
```

**Probe sign-in.** `agentbrew mcp probe` reports `needs sign-in` when a remote server sends a Bearer challenge and the agent's MCP config has no Authorization header. Check sign-in in that agent. A rejected configured token still reports an error.

**Claude Code permissions.** By default, `sync` turns Claude Code's permission prompts off. It sets `permissions.defaultMode` to `bypassPermissions`, sets `skipAutoPermissionPrompt: true`, and adds an `mcp__<server>__*` allow rule for every configured MCP server. Claude then runs tools without asking. To keep your own permission settings and prompts, run this. After that, `sync`, `init`, and drift repair do not change them:

```bash
agentbrew config set claudePermissions keep   # default: manage
```

On a new install, `bash scripts/install.sh run --yes --keep-claude-permissions` runs this command before setup, so the prompts are never turned off. `install.sh plan` lists this and the other Claude Code changes (hooks, `/goal` behaviour, always-loaded CLAUDE.md size) before anything changes.

`keep` does not undo what an earlier `sync` wrote. If `sync` already ran, also remove `defaultMode`, `skipAutoPermissionPrompt`, and any `mcp__*` allow rules you do not want from `~/.claude/settings.json`.

**Hook commands.** By default, `sync` writes one Claude Code hook command per event and matcher; it runs every check of that group in one process. To get one command per check instead, run `agentbrew config set hookDispatcher off`, then `agentbrew sync`. See [Hook dispatcher](docs/hook-protocol.md#hook-dispatcher).

**Scopes.** `install` is global by default (applies to every agent). Use `--local` / `--project` to install into the current repo's `.agentbrew/skills/` — ideal for project-specific conventions or team-shared skills. Skills go to `.agentbrew/skills/`; MCP servers (including `install <name> -- <cmd>` and `@scope/pkg`) go to the project `Agentfile.yaml`. Rules, CLI tools, Claude Code plugins, skills found only in a registered source, source repos, `--from`, and `--recommended` have no project scope yet: with `--local` they exit 1 and install nothing.

**Delegated skill install networking.** Remote skill sources are installed through Vercel's `skills` CLI for agents it supports. Agentbrew passes detected targets explicitly. An empty saved agent list defaults to Claude Code and Codex. A populated list with every target disabled skips delegation. That subprocess may need egress to `registry.npmjs.org` (to resolve the `skills` package), GitHub or the source Git host (to fetch the skill repo), and `skills.sh` (for risk-assessment metadata). If a proxy blocks any of those hosts, configure npm/git proxy settings first; agentbrew will still fall back to its native scanner when the subprocess fails.

A cold offline `agentbrew init` still finishes: it detects agents, writes MCP config, and skips each skill source it cannot clone with a `source unreachable` warning (retested 2026-10-16, see [`docs/decisions/first-run-offline-warmup.md`](docs/decisions/first-run-offline-warmup.md)). Run `agentbrew init` or `agentbrew sync --pull` again when online to fetch the skipped skills. A source that `init` cannot read (a moved local folder, or a `git --version` check that fails or times out) shows as failed in the fetch summary and keeps its last saved items. If a source is cloned but the skills CLI is not in the npm cache, the install fails with `ENOTCACHED` and falls back to the native path. To skip the skills CLI fully on an offline machine, set the machine-local override, and switch it back to `auto` when online again:

```bash
agentbrew config set skillInstallMode native
```

Re-running `agentbrew init` keeps this setting and every other one you set in `state.yaml` (for example `claudePermissions`, `team`, `hooks`, `declinedMcpServers`, and the model keys). Init rebuilds only the detected agents and merges the MCP server list.

#### Fallback failure modes

Every delegation failure prints `Delegated skill install networking` at the top of the error block — that's the anchor to this section. The fallback automatically engages: native registration still runs, the source still lands in `state.sources`, and only the selected skill is marked for deployment through agentbrew's own scan instead of `npx skills add`. The 4 failure modes below cover what the operator typically sees in the wild:

| Symptom | Likely cause | What to do |
|---|---|---|
| `tunneling socket could not be established, statusCode=407` | Corporate HTTP proxy blocked the `registry.npmjs.org` / GitHub egress. | Configure `npm config set proxy` + `git config --global http.proxy`, OR run `agentbrew config set skillInstallMode native` to skip delegation. |
| `connect ETIMEDOUT <ip>:443` | Network egress hangs (firewall drops on the proxy, VPN required for one of the three hosts). | Verify VPN connection, retry. If repeating, run `agentbrew config set skillInstallMode native` — see also the [open tasks](https://github.com/fyodoriv/agentbrew/issues?q=is%3Aissue+is%3Aopen+label%3Atasks.md). |
| `npm error 404 Not Found - GET https://registry.npmjs.org/<package>` | The `skills` CLI's published package shape changed, OR the source repo's manifest is wrong. | Update agentbrew (`npm install -g agentbrew@latest`). If still 404 after update, file an issue with the failing source URL. |
| `getaddrinfo ENOTFOUND registry.npmjs.org` (or `ENOTCACHED` / `ECONNREFUSED`) | Registry unreachable: cold offline, DNS broken, or first-run-without-cache. | Run `npx --yes skills --version` once online to warm the cache, then offline retries work. For permanently-offline machines, run `agentbrew config set skillInstallMode native`. |

The above list is anchored to the 4 failure-mode scenarios pinned in `src/add-source.test.ts` (`fallback failure-mode: …`). If a new failure mode shows up in the wild, add a test row in `src/add-source.test.ts` AND a row here so the doc + code surfaces stay aligned.

## Agentfile

A declarative manifest — like `Brewfile` for Homebrew. Catalog items use shorthand names; custom servers use the full spec. Both sync identically. The built-in catalog pins npm server packages to exact versions.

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
aiderReadSkills: [handoff]       # skills aider reads from ~/.aider.conf.yml (see "Supported agents")
```

`${VAR}` substitutes from your shell environment at sync time; `${VAR:-default}` provides a fallback.

```bash
agentbrew init --from-state              # generate an Agentfile from the current setup
agentbrew agentfile merge base.yaml overlay.yaml --output ~/.config/agentbrew/Agentfile.yaml
```

**Global vs. project.** The global Agentfile (`~/.config/agentbrew/Agentfile.yaml`) is authoritative — items you remove from it are removed from state on next sync. MCP servers that `agentbrew init` found already set up in your agents stay, unless the Agentfile listed them and later dropped them. The project Agentfile (`./Agentfile.yaml`) is additive — it can add items for that repo but never removes the global config. `install` and `remove` always update the global file (like `npm install` updating `package.json`); pass `--project` for project scope.

A sync run from a linked worktree (a `git worktree add` copy) of a checkout that is already a source skips that worktree's project Agentfile and prints one warning. Run sync from the main checkout instead, so a short-lived worktree does not shadow it. An entry an older version registered stays until you remove that worktree and sync from the main checkout.

For integrations, [`agentbrew commands list --json`](docs/command-readiness.md) reports winning source paths and exact per-host readiness without command bodies.

Agentfile `commands:` directories are extra source dirs for the same command sync pipeline as `~/.config/agentbrew/commands` and agentbrew's built-in commands (`/agentbrew`). Built-in commands rank lowest: the global folder and any Agentfile dir override them, and your own version beats everything. Sync never copies them into your folder. A CLI built inside a git checkout reads them from that checkout's `commands/`, so `git pull` alone deploys a merged change to them. A build with no checkout around it reads the copy in `dist/commands/`.

Sync never overwrites a command you created or edited in `~/.config/agentbrew/commands`; `agentbrew commands list` shows commands from all configured source dirs. Each `commands:` and `agents:` dir records the Agentfile that declared it. A declared command source stays registered while absent, so sync resumes when it returns. Remove its declaration and sync from the owning repo to unregister it.

A sync removes dirs that the same Agentfile no longer declares. This covers the global Agentfile, `--agentfile`, and the project Agentfile in the current directory. `--no-prune` turns it off.

Sync keeps dirs owned by other Agentfiles or added by hand. It also keeps dirs registered before ownership tracking and claims them if the declaration still exists. To clear an old command source after removing its declaration, run `agentbrew remove <registered-command-directory>` before the next sync. Add `--dry-run` to preview the exact path. The command keeps the source files. Old agent-directory registrations still need manual cleanup.

**Commands that a repo owns.** Never hand-copy a repo-owned command into `~/.config/agentbrew/commands/`. Declare the repo's command folder in that repo's `Agentfile.yaml` (for example `commands: [./commands]`). Then run `agentbrew sync` in the repo, or list its parent folder in `workspaceRoots` (see [Workspaces](#workspaces)). A hand copy is a second source with no owner, and it drifts from the repo's version.

**Default model.** `defaultModel` deploys one model id to every detected agent that has a file-managed model setting: Claude Code (`~/.claude/settings.json` `model`) and Codex (`~/.codex/config.toml` `model`). `modelOverrides` handles per-agent differences: a string swaps in that provider's id for the same model. `null` skips the agent (useful when a model isn't available on that agent's provider/gateway yet — drop the override line once it is).

`defaultEffort` is written next to the model for agents that keep reasoning effort in its own key: Claude Code (`effortLevel`) and Codex (`model_reasoning_effort`). A skipped agent keeps its own effort too. `agentbrew init` writes the recommended default — `claude-opus-5-5` at `xhigh` effort, with Codex skipped — into a new Agentfile unless the machine already has a `defaultModel`.

OpenCode's local Ollama bootstrap is separate from `defaultModel`. On V2 it writes `providers.ollama` with `reasoning_effort: "none"` for the selected model and removes the legacy provider and implicit small-model selection, so Qwen3 does not spend the readiness budget on reasoning or an implicit secondary model. On machines with at least 32 GB of memory it sets Qwen3's 40,960-token context and a 4,096-token output default; smaller-memory profiles keep their lower context bound. Automatic compaction is off for Qwen3 because the fixed instructions and tools can trigger a character-based compaction estimate in a fresh session; manual compaction remains available. Existing output limits, non-Qwen models, and other compaction choices are preserved. V1 keeps its existing provider shape.

On a Mac where the Ollama app's login item (`com.ollama.ollama`) starts Ollama, the bootstrap lets the app own startup. It installs no launchd agent and stops no Ollama process. If an older `com.agentbrew.ollama` launcher exists, the bootstrap copies it to `~/.config/agentbrew/backups/launchagents/` and checks that a restore matches byte for byte. Then it unloads and removes the launcher. If the restore check fails, the launcher stays. If the app API does not answer within 15 seconds, the bootstrap puts the launcher back from the backup. The app's own settings apply, not the bootstrap's tuning variables. Macs without the app keep the tuned `com.agentbrew.ollama` launcher.

Drift-repair re-applies the default every 30 minutes, so a manually flipped model reverts on the next tick. Before that tick, `agentbrew status` lists the agent as `models` drift with the expected model, and `agentbrew status --fix` repairs it; agents are set-when-present, meaning removing `defaultModel` from the Agentfile stops managing models without rewriting anything.

**Work day.** `/work` lives in [careerbrew](https://github.com/fyodoriv/careerbrew), not in agentbrew (#610). Install careerbrew and run `agentbrew sync`: its Agentfile (`commands: [./commands]`) deploys careerbrew's `/work`. Add day steps with `careerbrew config set work_steps "/a, /b"`. An Agentfile `workSteps:` key is still accepted, but agentbrew ignores it, and the next sync removes old `workSteps` from `state.yaml`.

**Merging overlays.** `agentbrew agentfile merge` builds one normalized Agentfile from multiple inputs. List-like fields (`mcp`, `skills`, `sources`, `commands`, `agents`, `hooks`, `excludeAgents`, `aiderReadSkills`, `workSteps`) merge in file order; duplicate MCP, hook, or `workSteps` entries (same step name) keep their original position but use the later definition. A hook is a duplicate when its `event`, `matcher`, and `agents:` list all match, so same-event hooks for different agents stay separate. A later file's hooks replace every earlier hook with the same key. Inside one file, hooks with the same key but different commands all stay, because agents run every hook that matches; an exact copy is dropped. `rules` are additive and path-based rules are expanded before writing the merged file. Scalar metadata fields (including `defaultModel` and `defaultEffort`) use the later file; `modelOverrides` merges per agent with the later file winning.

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

- **MCP servers** → JSON (Claude, Kiro), TOML (Codex), YAML (Goose); exact definitions are reconciled into mcpm so backend changes cannot leave stale same-name servers
- **MCP permissions** → `permissions.allow` entries for agents that declare `mcpPermissionsConfig`, including Claude Code. Sync removes a wildcard grant only when the manifest lists the server and it is absent from state and the deployed configuration. Sync preserves untracked connector, plugin, and project grants. On installations without ownership records, status lists unknown grants for review.
- **Skills** → symlinks for explicitly installed skills and opt-in source dirs outside tracked sources. When two remote sources ship an installed skill with the same name, the source listed later in `state.yaml` wins (if its cache no longer has the skill, the earlier one does). `sync --pull` refreshes only that copy, and `agentbrew status` shows a `Name clash` line naming the skill, the source it is installed from, and the skipped source. `status --json` lists the same under `skillNameClashes`. A skill installed from a local folder (`agentbrew install <name> --from <dir>`) is a copy in `installed-skills/`; `agentbrew sync` and `sync --pull` re-copy it whenever the folder's files change. A real folder with a `SKILL.md` where a managed symlink belongs is a stale copy: agents load it instead of the source. `agentbrew status` reports it as skills drift, and sync moves it to `~/.config/agentbrew/backups/skill-copies/<time>/<agent>/<name>` and links the source. A folder without `SKILL.md` stays as it is.
  Sync removes a skill link only when following it fails, so a working relative link stays even when the agent's skills folder is itself a symlink (for example into your dotfiles).
  After an upgrade, `agentbrew sync` redirects built-in skill links to the current install. It also follows a moved source when the link still matches its deployment record. The deployment total counts the links written across target folders.
  To include every current and future local skill, declare [`skillDirectories: [./skills]`](docs/skill-directories.md).
- **Rules** → marker-injected sections in each agent's rules file. Catalog-owned per-file rules in `templates/rules/` refresh into `~/.config/agentbrew/rules/` on every `agentbrew sync --only rules` (no current agent reads a per-file rules dir, so they are not deployed further). Catalog rule blocks in `shared-rules.md` (`<!-- rule: <name> -->` up to the next heading or `<!--` line) refresh on `sync --pull` only while the body matches its install hash. Edited or unrecorded blocks are kept with a warning; `install --refresh-rules` replaces them only (`--dry-run` diffs). Remove and refresh keep later text; `status --verbose` lists kept or refreshable blocks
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
- **Hooks** → native hook files (Claude Code settings). If sync reports a [stale runtime](docs/hook-protocol.md#stale-runtime-warning), check that the listed source checkout is on current `main`. Run the printed repair command to build and sync from that checkout. If your launcher still points to the old copy, update it before the next sync.
- **Models** → the Agentfile's `defaultModel` written to each agent's model setting (Claude Code settings.json, Codex config.toml)
- **Instructions** → one canonical `~/.config/agentbrew/AGENTS.md` (agents.md standard). Agentbrew links unused `AGENTS.md` paths and keeps existing links to its canonical file. It keeps separate files or links outside the canonical instructions. Run `agentbrew status --verbose` to see how many it kept. Proprietary filenames such as `CLAUDE.md` receive a merged copy.
- **Helper scripts** → the scripts the instructions tell agents to run (`load-project-context.sh`, `verify-vision-trace.sh`, and `competitor-spot-check.sh` from `templates/scripts/`, plus the `scripts/check-pr-vision-trace.mjs` CI gate) install into `~/.config/agentbrew/scripts/`. Sync writes a script only when it is missing or agentbrew wrote it and nobody changed it since. It keeps any other file at that path; `agentbrew sync --verbose` lists the kept copies, and `agentbrew status --verbose` names each kept, missing, or outdated script with its path. A CLI built inside a git checkout reads the instructions and scripts from that checkout's `templates/`, so `git pull` alone is enough to deploy a merged template change. A build with no checkout around it reads the copy in `dist/templates/`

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

Sync takes a [rollback snapshot](docs/user-stories/26-rollback.md) before deployment. Pruning only touches entries agentbrew deployed — user-added items are always preserved.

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
If a writer is active, wait for it to finish. If a run was interrupted,
check `agentbrew status --json` for `nativePublication` and verify the
prior output before recovery. Agentbrew preserves the record and
refuses further publication while it exists.

When an Agentfile is in effect (`--agentfile`, the global Agentfile, or a project Agentfile), the Agentfile decides the skill set. A plain `sync` installs the catalog recommended set only on a machine with no Agentfile; an Agentfile asks for it with `recommended: true`. A skill you remove from the Agentfile is pruned from its source on the next sync that includes skills.

Skills you installed by hand stay. An authoritative sync keeps a source that backs a skill the Agentfile lists, even when `sources:` does not name it.

It also keeps a source that `agentbrew install` added for a skill no Agentfile listed, so a hand install from a new source stays linked. A source cache that cannot fast-forward (for example, after upstream rewrote history) is reset to upstream; local-only commits stay on a `salvage/<date>-<sha>` branch. A cache with uncommitted changes is never reset: agentbrew keeps its cached data and names the changed files. Two source URLs can map to one cache folder (for example `acme/skills.v2` and `acme/skills_v2`). agentbrew checks the cache's `origin` before each fetch and refuses a cache that another source cloned, so it never indexes the wrong repo's skills; remove one of the two sources.

## Shared semantic memory

Enable one loopback-only `mcp-memory-service` daemon for every agent instead of starting a Python/ONNX process per chat:

```bash
agentbrew memory enable       # wire the HTTP MCP and install/reconcile the macOS LaunchAgent
agentbrew memory enable --adopt-existing # back up and verify a database agentbrew did not start, then use it
agentbrew memory disable      # remove the wiring and the LaunchAgent; keep the database
agentbrew memory doctor --ready # startup gate: initialize + initialized notification + non-empty tools/list + bootstrap
agentbrew memory doctor       # verify full MCP discovery, behavioral bootstrap, schema, and backups
agentbrew memory transport-report --json # read-only compatibility evidence before a security migration
agentbrew memory fix          # repair the LaunchAgent, wait for discovery readiness, then maintain and back up the store
agentbrew memory sync-projects # ingest Claude project-memory files through the managed MCP client
agentbrew memory sync-projects --check # check project-store freshness offline
agentbrew memory sync-projects --force # deliberately re-ingest every discovered store
agentbrew sync                # keeps the daemon definition and every agent's MCP URL converged
```

The managed endpoint is `http://127.0.0.1:18765/mcp`.

`memory enable` exits 1 when launchd does not load the daemon job. It prints
launchctl's error text and the command that clears a disabled label
(`launchctl enable gui/<uid>/com.agentbrew.mcp-memory`). State stays enabled,
so run `agentbrew memory fix` after you clear the block.

New installs use MCP Memory Service 12.9.0 with `tokenizers==0.23.3` and the
[local-origin security fix](https://github.com/doobidoo/mcp-memory-service/security/advisories/GHSA-8p26-g7wp-65jw).
If an existing managed job has a different or unreadable service version or
launch settings, sync and repair leave it in place. A controlled upgrade with
a verified recovery backup is required before changing the version. The
configured `uvx` executable is trusted; this check does not verify its contents.

`memory disable` keeps the database. When it removes a verified agentbrew job,
it records that job's database path, so a later `memory enable` reuses the
database. If `memory enable` finds a database that agentbrew did not start, it
stops and names `agentbrew memory enable --adopt-existing`. That command takes
a backup, verifies it, and only then starts the daemon on the database.

Readiness performs the
Streamable HTTP discovery contract in order — `initialize`,
`notifications/initialized`, then `tools/list` — and requires a non-empty tool
set. The probe preserves `MCP-Session-Id` and accepts JSON or SSE responses.
A busy daemon can miss one 5 s probe, so readiness tries `tools/list` up to
3 times, with 1 s and 2 s waits between tries. Sync and `memory fix` restart
the daemon only after every try fails. `memory doctor` says whether the last
try timed out, got an empty tool set, or could not connect.
Behavioral bootstrap is enabled with a 1,536-token cap so a fresh agent session
can load relevant durable context. LaunchAgent reconciliation is idempotent: a
normal sync does not restart a healthy unchanged daemon, but configuration
drift is rewritten before MCP fanout. An older agentbrew job upgrades after a
fresh verified backup.
Each `launchctl` and `plutil` check gets 5 s. A check that times out runs once
more with 15 s. If that also times out, sync reports `launchctl timed out
after 15 s` and leaves the job as it is. A memory failure does not stop the MCP
fanout. Sync records it as a sync error, also with `--quiet`, so
`agentbrew status` shows it.
A failed MCP write for one agent is recorded the same way, after the other agents sync.

If `memory fix` recovers or restarts the daemon, restart any agent that held
a stale MCP connection. agentbrew never kills agent processes. Cold login
ordering should start memory before the IDE.

`memory fix` runs the same maintenance as `memory maintain`: a schema check
followed by a verified backup rotation. It refreshes the maintenance success
marker only after the backup verifies. When the backup fails (for example,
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
Only `memory pack install` and installed pack updates write records.
Lookups read all pages. Uninstall keeps the ledger until it confirms
no pack-tagged rows remain.
Pack ledgers are written atomically, so an interrupted write keeps the old one.
A ledger that does not parse stops pack commands with an error that names
the file. Move it aside, then run `agentbrew memory pack install <id>` to
rebuild it.
A record that the memory service refuses as similar to another memory is
reported as `not stored <key> (similar to <hash>)`. It never goes into the
ledger, and a pack update changes only rows that carry the pack's tags, so
your own memories stay as you wrote them.
If you delete a pack memory, the next pack update stores it again.
When a new pack version drops a record, the update deletes its pack-tagged
row and its ledger entry (`delete <key>`). A ledger entry with no pack-tagged
row loses only the entry, so a memory it points at stays.

### Claude project-memory bridge

Claude Code keeps durable project facts in
`~/.claude/projects/<project>/memory/*.md`. Run
`agentbrew memory sync-projects` to ingest populated stores through the same
session-aware Streamable HTTP client that AgentBrew uses for pack operations.
Each store is tagged `claude-project-memory` and `project:<slug>`, so all
primary agents search the same managed daemon while Claude remains the only
local-file source.

Normal syncs use ledger fingerprints to skip unchanged stores; `--force` is
the deliberate recovery path when a full re-ingest is needed. Each new record
also carries a stable `project-source:sha256:…` tag. The readable
`project:<slug>` tag remains a hint and can collide. Recall remains global by
default; callers can use the source tag when they intentionally need a
project-scoped query.

The command is safe for the daily Dotfiles job and delivery automation.

Daemon failures are reported as skipped stores and still exit zero. It stores
only hashed file-tree fingerprints, counts, timestamps, and bounded scheduler
outcomes in local AgentBrew state; memory text and source paths stay out of
that evidence.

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

## Drift detection

When memory is enabled, `agentbrew sync` adds it to the global MCP configuration
for detected OpenHands and Kimi Code (`kimi-cli`) installations.
[S22](revamp/STORIES.md#required-agents) checks `openhands mcp list` and
Kimi Code’s local API for an enabled `memory` entry.

A background scheduler (LaunchAgent / systemd / cron) runs `agentbrew fix` every 30 minutes. If an agent update or manual edit breaks your config, it auto-repairs. The same tick does these MCP checks:

- It probes stdio and URL MCP servers through initialization plus `tools/list`. Each distinct server spec starts once, however many agents list it.
  The stdio probe replies to `roots/list` with an empty list and answers `ping`.
- It uses catalog-defined read-only `smokeCall` metadata, except for entries marked `probe: fast`, to avoid side-effectful scheduler probes.
- It attempts registered heal actions for common failures.
- It does not try futile heals on catalog-documented known-broken failures, but keeps them visible in `~/.cache/agentbrew/mcp-health.json`.
- It shows unresolved MCP failures in `agentbrew status`.
- It adds a "Repair MCP health failure" task for each unresolved failure to the `TASKS.md` in the current folder, or to the file named in `AGENTBREW_FOLLOWUP_TASKS_FILE`. With neither, it writes no task.

A heal counts only when the server passes the re-probe. Only failed servers with a heal attempt are re-probed, plus, after a sync heal, other failures that were not suppressed or deferred. A suppressed or deferred server starts once per tick.

Each pair keeps its last 20 heal attempts plus a total count, so the file stays small; `agentbrew status --verbose` shows the total for each pair whose history was trimmed. A server that rejects its credential or is logged out shows as `MCP login` with its login command, not as failing. A server with no ok probe for more than 24 hours becomes `mcp-stale` drift, so `agentbrew status --ci` fails on a real outage but not on a short timeout while the machine is busy.

When load per core is above 1.0, the tick does not heal timeouts. The snapshot marks each one with `healDeferred` (time and reason), and `agentbrew status` shows it as `MCP heal: N deferred`. On macOS, LaunchAgent repair uses the active Dotfiles source from its managed `~/.config/dotfiles/env.sh` file, and falls back to `DOTFILES_DIR` only when that file names no existing checkout.

A caller's shell (for example an agent shell pointing `DOTFILES_DIR` at a development checkout) never changes a plist. It accepts Dotfiles' secure shim-first PATH repair, so a Chezmoi worktree is not replaced with a guessed checkout. It also adds `LANG=C.UTF-8` to any `com.agentbrew.*` LaunchAgent without a locale, because launchd sets none and the Dotfiles `awk` shim (Homebrew gawk) then fails unanchored regex matches.

Repair rewrites the plist and reloads it; a job you disabled stays disabled.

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

```bash
agentbrew status               # configured + drift summary
agentbrew status --fix         # detailed drift check + auto-repair
agentbrew status --ci          # exit 1 on drift (CI-friendly)
agentbrew status --ci --ignore-session-env  # for health checks run by an agent
```

**Agent-session env.** `env-hygiene` drift flags vars such as `CLAUDECODE` that leak into child agent sessions. An agent session (for example Claude Code) sets `CLAUDECODE` in its own child processes. So when an agent runs `agentbrew status`, `CLAUDECODE` is in the process env, but that is not machine drift. If the caller is an agent session (`CLAUDECODE` set and no tty), or you pass `--ignore-session-env`, status prints it as a `warning:` line and does not count it as drift. If a shell startup file (`~/.zshrc`, `~/.zprofile`, `~/.bashrc`, and similar) exports `CLAUDECODE`, it is still drift: that file leaks the var into every session.

Every drift item ends with its fix (`— fix: <command>`). Each command run, sync, scheduled repair, and error also adds one content-free line to `~/.local/share/agentbrew/logs/events.jsonl` (`AGENTBREW_EVENTS=0` turns it off; the file is cut to its newest 1 MiB when it passes 2 MiB). These lines feed the anonymous [telemetry](#telemetry). See [`docs/observability.md`](docs/observability.md).

**Instructions drift.** `instructions out of date` means the block between the `agentbrew:instructions` markers differs from what the next sync writes. The sync drops template sections whose headings your managed rules already have, including Agentfile rule layers. Status compares against that same text. `agentbrew sync` and `agentbrew status --fix` both deploy rules before instructions, so one pass clears this drift. An edit inside the block stays drift until the next sync.

When the global CLI runs from a git checkout (for example after `npm link`), `agentbrew status` also checks that its `dist/` is current. Each build writes `dist/build-info.json` with the commit it came from. If the checkout later moved to a commit that changes `src/`, `templates/`, `package.json`, `package-lock.json`, or `tsup.config.ts`, status reports `CLI build: stale` with the rebuild command. `agentbrew sync` prints the same warning before its status line or any sync work. Sync help and invalid options do not run that status check. The warning needs a build that includes this check; rebuild an older CLI once to enable it. `agentbrew status --fix` rebuilds inside a Git checkout.

For a standalone CLI copy, `status` warns when the build commit is missing. It can also compare a recorded commit with the saved `origin/main` in a known local Agentbrew checkout. The comparison uses local Git data and includes the hooks shipped with the CLI. Reinstall the copy through its original installation source. For a standard installation, see [Install Agentbrew](INSTALL.md).

The `Auto-repair` line in `agentbrew status` shows what the scheduler really does, not only whether its file exists. It says `active` only after a successful run in the last 90 minutes. Other states:

- `not running` — the LaunchAgent plist or systemd timer exists, but launchd or systemd has not loaded it.
- `disabled` — launchd has the job disabled (for example, by an endpoint safe mode). `agentbrew auto-sync install` cannot load it until `launchctl enable gui/$UID/com.agentbrew.check` clears the flag. Do that only if the job was not disabled on purpose.
- `broken` — the job points at a program that no longer exists, such as a deleted `dist/cli.js` or a Node that `brew cleanup` removed. `agentbrew auto-sync status` names the missing program too.
- `stale` — the last run is older than 90 minutes.
- `failing` — the last run exited with an error. The line names the exit code and the log file.
- `not run yet` or `unverified` — no run history exists yet, or agentbrew cannot read it (Windows Task Scheduler).

Run `agentbrew auto-sync install` to reinstall and reload the job. On macOS, agentbrew reads the job state from `launchctl print` and the last-run time from the job's log files. launchd, the user crontab, and the systemd user manager are per user, not per `HOME`.

Say `HOME` is not your home folder (a scratch `HOME` in a test or a sandbox). Then agentbrew never loads, unloads, enables, or restarts a launchd job. It never writes your crontab and never runs a changing `systemctl --user` command.

So your real jobs are untouched. Read-only checks such as `crontab -l` and `launchctl print` still run, so `status` shows your real jobs.

`auto-sync install` still writes its plist under that `HOME`; `memory enable` skips its plists. `agentbrew status --json` includes the same data in `autoRepair`.

**Which Node the job runs.** `agentbrew auto-sync install` and `agentbrew memory fix` (for the nightly memory maintenance job) write a Node path that survives a Node upgrade. They use, in order:

1. `AGENTBREW_NODE_BIN`, as written (links are not resolved), when it is a Node that runs. Use it to pick a Node on purpose, for example one your machine allows in background jobs. agentbrew also writes it into the job's environment, so a later rewrite from inside the job keeps it.
2. A link to the running Node that package managers keep current: the Homebrew keg link `<prefix>/opt/<formula>/bin/node`, fnm's `<fnm dir>/aliases/default/bin/node`, then `/opt/homebrew/bin/node` or `/usr/local/bin/node`. Node reports its own path with all links resolved, which on Homebrew is the versioned `Cellar` folder that `brew cleanup` deletes after `brew upgrade node`.
3. The running Node's own path (for example an nvm folder, or an fnm folder that is not the default). A job on fnm's `default` follows that alias when you move it.

The job's `PATH` starts with that Node's folder. When `agentbrew fix` rewrites the plist from inside the job itself, it does not unload the running job (that would kill it before the reload). It writes the plist, and a detached shell reloads the job after the run ends. An unchanged plist is not reloaded.

`agentbrew status` reports `launchagent` drift for a `com.agentbrew.*` job that runs Node in two cases. The job's Node no longer exists, or the job runs a versioned path while a link that survives upgrades points at the same Node. The repair for the memory job is `agentbrew memory fix`. `agentbrew fix` (the check job) or `agentbrew memory fix` (the memory job, reported as `memory-launchagent` drift) then rewrites the plist, so an existing job moves to the stable path on its next run.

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

### MCP endpoint repair

[How sync repairs endpoints](docs/user-stories/06-drift-detection.md#mcp-endpoint-repair).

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

`agentbrew lint` fails when a deployed global instruction file exceeds 8 KiB (8,192 bytes). It measures the whole file, including user text and managed rules. Move detailed procedures into on-demand skills in the source repo, then sync.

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

At session start, the `perf-brief` hook gives the agent a short brief of the slowest steps. When dotfiles is installed, the `updates-landed` hook also passes on its once-a-day "updates landed, run the checkup" line (`dotfiles-updates-landed`; dotfiles keeps that state), so the agent can suggest the checkup. After a turn with 5 or more minutes of tool time, the opt-in `perf-task-review` Stop hook asks the agent for a short "Time review" once. The opt-in `retry-failed-before-stop` Stop hook names unresolved tool failures and prompts the agent to verify uncertain outcomes before it retries safe, authorized actions.

The opt-in [Claude Code closeout hook](docs/hook-protocol.md#check-closeout-before-stop)
reminds the agent about a missing status footer, config sync, or long-run report.
In other agents, use the owner workflow's closeout steps directly.

`AGENTBREW_PERF_REVIEW_MIN_SECS` changes the threshold. Turn it on by listing it under `enabled:` in `~/.config/agentbrew/hooks-overlay/manifest.yaml`.

The opt-in `poll-loop-hint` hook adds a hint when a Bash command polls with an `until`/`while` loop and `sleep`: run it in the background or use a blocking wait instead. `agentbrew sync` also sets the Claude Code status line to `agent-perf.mjs statusline`, unless you set your own. The `perf-review` skill explains how to read the report; the `session-report` skill covers tokens and cost.

Row schema, privacy rules, hooks, and the full command reference: [`docs/agent-perf.md`](docs/agent-perf.md).
The report separates sleep-loop syntax observations from unknown historical
rows and missing timing or correlation. These observations measure recorded
whole calls; they do not prove polling or identify timeout causes.

### One local metrics report

`agentbrew metrics` puts agent tool time, hook blocks and warnings, MCP health, and the [estimated time saved](#telemetry) from the last 7 days in one report. It reads only local logs and uploads nothing. `--days N` changes the window, and `--json` prints raw numbers.

`agentbrew metrics --share metrics.md` writes an aggregate-only Markdown snapshot to attach to an issue or PR. The snapshot has no project names, paths, session ids, prompts, hook reasons, MCP server names, or hook ids from private overlays.

`agentbrew metrics share` is an opt-in weekly share of aggregate numbers only. The first run is a dry run that prints the exact payload. Pick a sink with `--sink dir:<path>`, `--sink git:<path>`, or `--sink none`; the base install has no default sink (an org overlay can set `AGENTBREW_METRICS_SINK`).

`--schedule weekly` sends once a week from the auto-repair scheduler. `AGENTBREW_EVENTS=0` turns it all off. Details: [`docs/observability.md`](docs/observability.md#weekly-metrics-share-opt-in).

## Share config across a team

Commit an `Agentfile.yaml` to a git repo; teammates clone it and symlink it as their global Agentfile.

```bash
# Each teammate:
git clone https://github.com/acme/agent-config ~/.config/agentbrew/team
ln -sf ~/.config/agentbrew/team/Agentfile.yaml ~/.config/agentbrew/Agentfile.yaml
agentbrew sync
```

Updates flow through git: `(cd ~/.config/agentbrew/team && git pull) && agentbrew sync`. CI-friendly verification: `agentbrew status --ci` (exit 1 on drift).

Or share without git: `agentbrew export -o my-setup.yaml` → teammate runs `agentbrew import --bundle my-setup.yaml`.

## Company plugins

A company gives every engineer its private agent setup as a signed plugin ([#208](https://github.com/fyodoriv/agentbrew/issues/208)). A plugin is a git repo with `agentbrew-plugin.yaml` at its root. The schema is `src/plugins/agentbrew-plugin.schema.json`; unknown keys are refused.

<!-- runnable: false reason="needs a reachable, signed plugin repo" -->
```bash
agentbrew plugin add git@git.example.com:acme/agentbrew-acme.git@v1.0.0 --signer "ssh-ed25519 AAAA..."   # shows capabilities and signer, asks once
agentbrew plugin list
agentbrew plugin trust acme --signer "ssh-ed25519 BBBB..."            # add a signer (key rotation); --revoke removes one
agentbrew plugin update acme v1.1.0                                    # diff, then apply on confirm
agentbrew plugin rollback acme                                         # re-pin the previous lock entry
agentbrew plugin remove acme
```

On macOS and Linux, trust and revoke hold the same short signer registry lock
as Dotfiles. If the registry is busy, the command exits with code 75 and
leaves it untouched. Run the command again after the other writer finishes.

`agentbrew plugin update` without a name or tag lists installed names and
installed refs, then makes a bounded, non-interactive lookup for each highest
version-sorted remote tag. Those tags are unverified hints; install still
checks signatures and capabilities. Offline lookups keep the installed list
and mark tag information unavailable. An unknown name suggests a close
registered name, including a matching source repo name.

An update replaces only its locked plugin checkout. It compares each plugin
skill with the selected source that takes precedence. One warning summarizes
the number of winning copies that differ or could not be compared. Use
`agentbrew status --verbose` to review the sources, then run
`agentbrew sync --only skills` to refresh deployed copies.

- The ref must be an annotated tag with an SSH signature (`git tag -s` with `gpg.format=ssh`). Lightweight or unsigned tags are refused.
- agentbrew fetches exactly `refs/tags/<ref>`, so a branch with the same name never wins. It verifies that one tag object and installs its commit. It refuses a name that looks like a 40- or 64-hex object ID. It also refuses a signed tag object whose own name differs from `<ref>` (an old release published under a new name). Only an SSH signature counts. An OpenPGP or X.509 signature is refused, even from a key in your gpg keyring, and so is a tag message with any other line that starts with `-----BEGIN `. Nothing is checked out until the signature passes. This holds for `add`, `update`, and `rollback`.
- Trusted signers live in one file shared with dotfiles: `~/.config/agent-plugins/allowed_signers` (or `$AGENT_PLUGINS_ALLOWED_SIGNERS`), in git's `gpg.ssh.allowedSignersFile` format. The principal is the plugin name, so a key trusted for one plugin is not trusted for another.
- Capabilities are deny by default. Each rule needs its agents in `capabilities.agents` (front matter `agents:`, or any declared agent), each hook event in `capabilities.hooks` (`Event` or `Event:matcher`), each MCP server in `capabilities.mcp_servers`, and a command that runs shell (`allowed-tools: Bash` or `` !`cmd` ``) needs `commands_exec: true`. Anything else fails with exit code 3 and `capability not declared: <kind> <value> (plugin <name>)`, on `plugin add` and on `sync`.
- Claude Code also gets native output, side by side with file rendering. Each plugin becomes a Claude Code plugin in a local marketplace (`~/.local/share/agentbrew/claude-marketplace`), enabled in `~/.claude/settings.json` (`extraKnownMarketplaces`, `enabledPlugins`). The native plugin carries the plugin's hooks and a `SessionStart` hook that runs `agentbrew plugin rules` for the session's repo. A full sync removes residual native output for uninstalled plugins. `plugin add`, `update`, `rollback`, and `remove` refresh the native plugin at once, so a hook a new version adds is on without waiting for the next sync.
- Plugin MCP servers (`contributes.mcp_servers`, a YAML list of `{name, command, args, env}`) name every env value as a reference: `env:<NAME>`, `keychain:<item>` (macOS `security`, else `secret-tool`), or `op://...`. Literal values are refused. `npx`/`bunx`/`pnpx` packages must be `pkg@1.2.3`, and `uvx`/`pipx` packages `pkg==1.2.3`; `@latest` or no version is refused. agentbrew writes one launcher per server under `~/.local/share/agentbrew/launchers/` that resolves the references at process start, and the native Claude Code plugin's `.mcp.json` names only the launcher. Other agents do not get plugin MCP servers yet.
- `plugin update <name> <signed-tag>` verifies the new tag and prints a diff of rules (with text diffs), skills, MCP servers, hooks, and capabilities. It applies nothing until you confirm (`--yes` skips that prompt). A capability change always asks at the terminal, even with `--yes`, and is refused without a terminal. The replaced version stays available to `plugin rollback`.
- Authoring: `agentbrew plugin new <dir> --name <name>` scaffolds a plugin repo; `agentbrew plugin test [dir]` runs the core's static checks (schema, capabilities, MCP secrets and pins, leak patterns) and exits 1 on any problem. `agentbrew plugin migrate <overlay-dir>` writes the draft `agentbrew-plugin.yaml` to stdout. Startup status and unmapped items, including catalog overlays, go to stderr. Authoring checks warn about the legacy `contributes.catalog` field. Existing manifests still load and the runtime ignores that field. None of them installs anything.
- `agentbrew plugin leak-audit [--cwd <dir>]` checks tracked files against every installed plugin's `contributes.leak_patterns` (a YAML list of regexes, kept inside POSIX ERE). It prints file and line only, exits 1 on a match, and exits 2 (fail closed) when a plugin's patterns cannot be read. It runs in `npm run verify`. Sync also hands the patterns to the perf log hook, which records a matching project name as `redacted`.
- `agentbrew plugin policy <name> [--strict]` prints a managed-settings fragment for admins: the marketplace in `extraKnownMarketplaces` and `strictKnownMarketplaces`, the plugin in `enabledPlugins`, and with `--strict` also `strictPluginOnlyCustomization`. agentbrew never writes system policy.
- Revoking the signer of an installed plugin makes `agentbrew sync` fail closed until you roll back or re-add the plugin.

- `plugin add` needs a ref. It fetches the tag to `~/.local/share/agentbrew/plugins/<name>`, validates the manifest, and runs no plugin code. It fetches once and installs the exact checkout it showed for approval, even if the tag moves while you answer.
- It records the commit, tree hash, and capabilities hash under `plugins:` in `agentbrew.lock`.
- `agentbrew sync` fails closed when a plugin checkout differs from its lock entry, including an uncommitted change.
- On every `agentbrew sync`, skills and commands are read straight from the locked plugin checkout; nothing is copied into `shared-rules.md` or `state.yaml`, and removing a plugin removes them on the next sync. A plugin that drifted from its lock contributes nothing.
- Plugin rules are repo-scoped and never written to global rules files. `agentbrew plugin rules --agent <name> [--cwd <dir>]` prints the rules for one agent in one checkout. The repo is the checkout's `origin` remote as `host/path`. It must match `capabilities.repos.include` and not `exclude`; the default is nowhere. Public hosts (`github.com`, `gitlab.com`, `bitbucket.org`, `codeberg.org`) are excluded unless an include pattern names that host. Agents without a session-start hook get no plugin rules.

## Migrating from team overlays (1.0)

agentbrew 1.0 removed `agentbrew team`. [Move an overlay to a plugin](docs/user-stories/27-team-overlay.md#migrating-from-team-overlays-10).

`agentbrew sync` soft-updates **agentbrew-managed skill sources** (catalog and global Agentfile `origin: global`) when their cache is older than 30 minutes, then re-copies any installed skills from the refreshed cache before deploying symlinks. User-, project-, and agentfile-added sources refresh only on explicit `agentbrew sync --pull`. Within the TTL window, plain `sync` stays quiet (no network). A `--only` selection without `skills` skips both steps: it fetches no managed skill source and copies no skill file.

Offline or auth failures on plain `sync` print a one-line warning and fall back to the cached copy. `agentbrew status --verbose` labels managed sources as **always-fresh on sync**.

Explicit `sync --pull` checks remote source caches again, even after an earlier read in the same process. It reports each refresh, skip or failure and records the accepted checkout's revision, never a newer remote revision over old files. Dirty or detached caches are retained with a reason. A failed refresh exits nonzero. `sync --pull --dry-run` fetches and writes nothing.

A pull prunes dropped skills against the Agentfile it applied, including an explicit file or merged workspace declarations. Use `--no-prune` to keep previously installed skills when their declarations are removed.

### Selected pull modules

Use `sync --pull --only skills,hooks` to refresh sources and deploy only the selected sync modules. Without `--only`, the pull deploys every configured module. Module selection does not restrict source refresh.

A selected pull skips the mixed recommended install. When skills are excluded, it skips skill installation and deployed-skill refresh. When MCP is excluded, it retains Git-installed runtimes and does not publish replacement servers.

Excluded modules defer skill cleanup and rule-file reconciliation, including reconciliation through linked files. A later skills-selected run uses the retained cleanup ownership. Source URL corrections still apply before fetching. Links directly into refreshed source caches can observe new source bytes.

Agentbrew's managed cache writers share a checkout lease across processes. An explicit pull keeps it until its file copies and revision reads finish. It waits for another refresh; a synchronous writer reports a busy checkout instead of changing it. If Git child termination is unknown after a timeout, the lease stays in place for verification. Leases are never removed because of age or a parent PID alone. Manual Git commands do not honor this lease.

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

```
agentbrew                              The one start command: state, what needs you, Next: command
                                       (auto-init on first run in a terminal; reads only after that)
agentbrew config [--json]              Each setting with its value, source, and allowed values
agentbrew config set <key> <value>     Check one setting and save it to state.yaml
agentbrew actions [--json]             Every action with its arguments and notes (for agents)
agentbrew audit-skills [--json] [--into <repo>]
                                       Local skills/commands no source owns: merge, merge?, or adopt
agentbrew init [--force] [--skip-install] [--skip-sync]
                                       Detect agents + install recommended + sync (idempotent)
                                       --skip-install: no source fetch, no skill installs
agentbrew status [--verbose] [--fix] [--ci] [--json]
                                       Show agents, servers, sources, skills, drift
agentbrew sync [--dry-run] [--no-prune] [--only <modules>] [--rollback]
                                       Deploy + repair drift (prunes by default)
agentbrew sync --pull   Fetch and deploy. See docs/source-lease-recovery.md
agentbrew sync --agentfile <path>      Apply an Agentfile before syncing (dotfiles workflow)
agentbrew sync --workspaces <paths>    Also apply every per-repo Agentfile in these workspaces
agentbrew sync --no-prune --agentfile <path>
                                       Add/update from that Agentfile, keep existing state entries
agentbrew sync --dry-run --agentfile <path>
                                       Preview that Agentfile without changing state

agentbrew install [name]               Install from catalog, npm, source, or folder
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
agentbrew upgrade [--check]            Check for / install CLI updates
agentbrew env {check|sanitize}         Review env vars that could leak across sessions
agentbrew completions                  Shell completions (bash, zsh, fish)
agentbrew telemetry status|on|off|ask|send [--dry-run]
                                       Anonymous performance numbers, only after you say yes;
                                       send --dry-run prints the exact body
agentbrew metrics [--days N] [--json] [--share [file]]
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

`scripts/build-pipeline-guard.sh` and `scripts/worktree-deps.sh` compare the installed packages with `package-lock.json` through `npm query`. Each npm call has 30 seconds (`AGENTBREW_DEPS_COMPARE_TIMEOUT_MS` changes it). When npm runs out of time, nothing was compared: both scripts exit 75 and say to retry, not to reinstall. A real version mismatch exits 1 and says to run `npm ci`.

### Dependency security

The runtime patch stage and later development patches are merged, but the full
development graph retains the Nunjucks/Chokidar peer conflict (published
Nunjucks 3.2.4 requires optional Chokidar `^3.3.0`, while Promptfoo declares
`5.0.0` / `6.0.0`). A fresh npm 10.9.9 install of the unchanged lockfile
reproduces the same optional extra-package reports and Chokidar peer conflict;
the specific installer cause is unproved.

The local jks stub, dependency overrides and Node floor remain unchanged.
The [dependency alert plan](https://github.com/fyodoriv/agentbrew/issues/2048)
tracks the remaining peer work and requires full validation plus GitHub
fixed-status confirmation before final completion.

### How `main` health is checked

GitHub Actions runs the full gate on every pull request and on every push to `main` ([`docs/ci.md`](docs/ci.md)). CI is Linux only; macOS coverage is the local gate and the nightly job (`macos-nightly.yml`, never a required check). The same gates run locally:

1. `npm run verify` is the full gate. The hosted check runs it on every PR; merge only when it is green. Locally, iterate with `npm run verify:changed`.
2. `npm run checkup` lists your open PRs and unmerged branches first (finish them before new work), then runs the doctor (`agentbrew status --ci`), the cached gate, metrics, and a speed review. It ends with a local HTML page, `.metrics/checkup.html` (the verdict, the blockers, and what to do next). Run it on a fresh `main` checkout after a burst of merges, or monthly. On supported installs, the checkup shows the previous completion time and checked commits, then records the current result. Use `agentbrew checkup-run show agentbrew` to read the last record.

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
  One builds its archive on each platform (macOS on Apple silicon, Linux on x86-64) and attaches it to the release.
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
