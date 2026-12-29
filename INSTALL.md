# Install agentbrew with your AI agent

This file is a playbook for an AI coding agent (Claude Code, Codex).
A person starts it with one sentence:

> Install agentbrew by following https://github.com/fyodoriv/agentbrew/blob/main/INSTALL.md

Agent: follow the steps below in order. Do not skip the plan or the
questions. Use your structured question tool (`AskUserQuestion` in Claude
Code) when you have one. Give every question its full context: what the
choice is, what each option does, and what changes for the person.

For the benefits and attention cost of each install choice, see the
[ranked feature guide](docs/feature-guide.md).

## 1. Choose where the code goes

Ask: "Where should I put the agentbrew code? It is a git clone that you can
update and send fixes from." Options:

- `~/apps/agentbrew` (recommended; matches the dotfiles defaults)
- `~/code/agentbrew`
- `~/agentbrew`
- Another folder (let the person type a path)

Then clone it. If the folder already holds a clone, run `git -C <DIR> pull --ff-only` instead:

```bash
git clone https://github.com/fyodoriv/agentbrew.git <DIR>
```

If you install dotfiles too, use the dotfiles playbook instead: it installs
agentbrew for you.

## 2. Explain the plan

```bash
bash <DIR>/scripts/install.sh plan
```

Show the person the output in your own short words:

- what they need (Node.js 20.11+, git, about 5 minutes, network. On Apple Silicon, source installs need the matching checked-in native pair or an existing Rust toolchain),
- what will change (agent settings, skills, rules, a background job, a shell
  hook),
- what changes in Claude Code: the hook count, the `/goal` behaviour (edits
  wait for the goal contract; a retro runs before stop), the size of the
  always-loaded `~/.claude/CLAUDE.md` text, and that permission prompts go
  off unless they keep them,
- that a backup is made first and restored by itself on a critical error,
- how to undo later (`bash <DIR>/scripts/install.sh restore`).

The backup holds each file and folder that the agent definitions
(`src/core/agents.yaml`) name, the shell rc files and agentbrew's own files. For a link it holds the link and the
content behind it. A restore moves what it replaces into the backup folder,
including files made after the backup. Look under `set-aside/*/link-targets/`
for newer edits to linked files. Only your user can read the backup
folders. It also holds files that an override such as `CLAUDE_CONFIG_DIR` puts
outside the home folder. It names each path it does not cover.

If the plan lists a missing tool, help install it first, then show the plan
again. For an old Node.js, the plan names the version it found and one
upgrade command for the version manager in use (Volta, fnm, nvm, mise, or
Homebrew).

## 3. Ask for preferences

Ask these together, in one round:

1. "Install the recommended skills, MCP servers, and rules? They are a
   curated set that most developers use. You can remove any of them later
   with `agentbrew remove <name>`." Yes (recommended) / No: only set up
   agentbrew itself.
2. "Install the background repair job? Every 30 minutes it checks that your
   agents' config still matches agentbrew and repairs drift. It is a macOS
   LaunchAgent (systemd or cron on Linux)." Yes (recommended) / No.
3. "Add a line to your shell rc file (for example `~/.zshrc`) so agentbrew
   notices when you enter a project that has its own Agentfile?" Yes
   (recommended) / No.
4. "Keep Claude Code's permission prompts? By default agentbrew turns them
   off (`bypassPermissions`) and allows every MCP server's tools, so Claude
   does not stop to ask before it runs a command, edits a file, or calls a
   tool. Keep them if you want Claude to ask first, for example before it
   sends email or changes business data." No: prompts off (default) / Yes:
   keep prompts.

5. "Share anonymous performance numbers? agentbrew can send the command
   name, its duration, ok, error or finding, counts, its version, your OS and CPU
   type, a random install id, and an estimate of the seconds a sync or
   repair saved to PostHog EU. The maintainer reads the totals and averages.
   Never a path, file name, host name,
   user name, argument, message, or content.
   No IP-based location. No person profile. PostHog sees the request's IP
   address, like any web server; the location lookup is off."
   Show one example event from the README "Telemetry" section. Yes / No.
   Nothing is sent unless the user says yes.

Map the answers to flags: No to 1 → `--no-recommended`, No to 2 →
`--no-auto-repair`, No to 3 → `--no-shell-hook`, Yes to 4 →
`--keep-claude-permissions` (it runs `agentbrew config set
claudePermissions keep` before setup). Yes to 2 → `--auto-repair`: without
either flag, the installer reads the saved answer with `agentbrew config --json`
before setup. It accepts `on`, `true` and `yes` for on, and `off`, `false`
and `no` for off, in any case. An empty or missing answer uses the default
(on). An unknown value keeps repair off. The installer warns once per run
and shows how to save a valid choice without printing the unknown value. If reading or saving fails, setup
continues with repair off for this run.

For question 5: No → `--no-telemetry`. Yes → after the install, run
`agentbrew telemetry on` (it records the yes and prints the example and the
promise; show them). No answer → pass nothing: the answer stays unset,
nothing is sent, and the user is asked in their own terminal (at most once a
day, at most 3 times). With no project key in the build (a fork that empties the
shipped key file) nobody is asked and the installer prints nothing about telemetry; skip
question 5 then (`agentbrew telemetry status` shows `key: none`). A person
who runs the installer in a terminal is asked there, as its last step
(`[Y/n]`, Enter counts as yes). A re-install never asks again and never
changes a stored answer; only `--no-telemetry` at a re-install turns a yes
into a no. Full contract:
[`docs/observability.md`](docs/observability.md#field-telemetry).

With `--no-recommended`, setup downloads nothing: it fetches no catalog
sources and installs no skills, not even the ones an Agentfile lists. Add
them later with `agentbrew install --recommended` or `agentbrew sync`.

## 4. Install

Get a clear yes to the plan, then run:

```bash
bash <DIR>/scripts/install.sh run --yes [flags from step 3]
```

Measure first. The first thing `run` does, before any change, is save the
agent setup already on the machine (Claude Code skills, hooks, CLAUDE.md size,
permission mode, LaunchAgents) to an install receipt
(`~/.local/state/agentbrew/install-receipt.json`), with the time to
configured at the end. Do not change the agent setup by hand before `run`.
When dotfiles installs agentbrew, dotfiles' receipt holds the earlier "before".

The script backs up, builds, links the `agentbrew` command, runs
`agentbrew init`, heals with `agentbrew status --fix`, verifies with
`agentbrew lint`, and ends with the doctor, `agentbrew status --ci`, which
names the fix for any drift left. A lint finding in the person's own files (a
literal token, a long instructions file) only warns. On a critical error it restores the backup by itself and
exits 1. Then tell the person what failed, that their settings are back, and
offer to open an issue with the output.

On Apple silicon Macs, source builds validate a staged CLI and native helper
before replacing the checkout’s `dist/` directory in one operation. If the
build fails before that replacement, the prior build remains available.
With Cargo, each source build compiles a verified private snapshot in a fresh
temporary target. It does not trust existing compiled outputs as source proof.
When Cargo is unavailable, the build verifies the checked-in Darwin arm64
pair against its source, lock, builder recipe and artifact digests. It uses
the same native publisher and recorder without downloading or installing a
toolchain. Missing, modified or stale helpers refuse before publication.
A normal Cargo compile or link exit uses the verified prebuilt route and
warns about the `SDKROOT` workaround. Signals, spawn failures, timeouts, and
receipt errors still fail closed. Cargo installed through Rustup or Homebrew can be found even
when its directory is absent from PATH. `scripts/build-source.sh` and
`scripts/build-native-prebuilt.mjs` enforce this boundary.
To regenerate the prebuilt pair, the builder asks Rustup for the toolchain's
Cargo executable before isolating the offline build. This also works with the
separate Cargo and Rustup wrappers installed by Homebrew.

## 5. Finish

To also set up dotfiles and careerbrew in one go, run
`agentbrew setup --all` (add `--yes` to skip its one question round). It
skips steps a past run finished, keeps going after a failed step, lists the
failed steps, and runs `agentbrew audit-skills` at the end. It reuses an
existing checkout (the `dotfiles` or `careerbrew` command on PATH, or a clone
with the matching origin up to two folders deep under `--dir`, default
`~/apps`) and clones into `--dir` only when it finds none.

Audit the skills and commands already on this machine: run
`agentbrew audit-skills`. It lists each one no tracked source owns, marked
`merge` (a source ships that name), `merge?` (a near-duplicate of a source
item), or `adopt` (no source has it; `--into <repo>` names the repo to move
it into). Propose each action to the person, and change nothing until they
say yes.

Tell the person:

- where the backup is and how to undo (`install.sh restore`),
- `agentbrew status` shows what is set up; `agentbrew metrics` shows how it
  behaves on their machine,
- what the install changed: `bash <DIR>/scripts/install.sh gains` (before vs
  now, time to configured); run it again in about a week,
- if anything in the install was wrong or confusing, they can fix it and
  send it upstream from their own fork. Offer to do it with them: create a
  branch, make the fix, add or update a test and the docs, run
  `npm run verify`, then `agentbrew contribute` (it forks the repo and opens
  the PR). `agentbrew metrics --share metrics.md` is a privacy-safe snapshot
  to attach.
