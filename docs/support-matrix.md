# Agent support and runtime readiness

The [generated support tables](../README.md#supported-agents) show the sync
surfaces and skill features for each agent. They come from
`src/core/agents.yaml`; `npm run docs:agent-matrix` refreshes them. The freshness
test fails when the table differs from the definitions.

## Runtime checks

A synced configuration directory does not prove the agent runs.
`agentbrew status` checks executable permissions on PATH for Claude Code,
Codex, Gemini CLI, and OpenCode when those agents are detected. Other clients
have no runtime probe; their detected status still means the config directory
exists. Frozen agents receive no new runtime checks.

`agentbrew status --verbose` also runs each known CLI's `--version` and
Codex's `login status`. Each subprocess has a one-second timeout. The compact
and JSON views run no subprocesses. Login output is reduced to signed in,
needs login, or unavailable; raw authentication output is never printed.

On macOS, Codex checks also look for `ChatGPT.app` in `/Applications` and the
user's Applications folder. The terminal CLI and desktop host are separate
installations; use `brew install --cask chatgpt` for the desktop host.

## Hosts: Orca

A host is an app that runs agents and changes where they read config. A host
is not an agent: sync does not write into it. `src/core/hosts.ts` detects
hosts.

Orca (`com.stablyai.orca`) runs Claude Code and Codex in its own panes.
agentbrew finds it from the `ORCA_APP_VERSION` and `ORCA_USER_DATA_PATH` env
vars, or from an `Orca.app` whose bundle ID is `com.stablyai.orca`. The app
search order is: the app that `ORCA_CLI_COMMAND` or `ORCA_CLI_BIN_DIR` points
into, then the bundle set in `AGENTBREW_ORCA_APP_PATH`, then
`/Applications`, then `~/Applications`. An app
with another bundle ID is skipped. The app search runs only on macOS. On other
platforms, only the env vars count. Detection reads only env vars and files.
It never calls the Orca socket.

When Orca is found, `agentbrew status`, `status --verbose`, and the doctor
(`status --ci`) print:

- the Orca version, when known (from the env var, else the app's
  `Info.plist`); without either, text output says "version unknown" and JSON
  has no `version` field,
- the Orca user-data dir: `ORCA_USER_DATA_PATH` (a leading `~` is expanded),
  otherwise `~/Library/Application Support/orca` on macOS or
  `%APPDATA%/orca` on Windows (falling back to `~/AppData/Roaming/orca`),
- both Codex homes: the system `~/.codex`, and Orca's
  `<user-data dir>/codex-runtime-home/home`, by default
  `~/Library/Application Support/orca/codex-runtime-home/home`. Codex in an
  Orca pane reads Orca's home, not `~/.codex`.

`agentbrew status --json` puts the same data under `hosts.orca`. It is `null`
when Orca is absent. On macOS, when the Orca env is set but no Orca app is
found, status prints a warning. The warning is not drift.

## Skills that are not shared

Status reports real skill folders with a `SKILL.md` under a detected agent's
skill directory. Generated symbolic links are excluded. These folders are not managed links. Agents can also discover skills from
native shared directories such as `~/.agents/skills`, so an agent-directory
count alone does not prove which skills are visible. To share a folder through
agentbrew, adopt its source with `agentbrew install <source-directory>`. Review the files and choose a source
outside a generated agent directory before adoption. Sync never moves or
removes these folders during this check.

A folder that carries the name of a skill agentbrew ships hides that skill. This
includes a folder in `~/.agents/skills`. Status names each one and prints the
command that puts the shipped skill back: `agentbrew sync`, or
`agentbrew install <name>` for a catalog skill. Move the folder aside first:
both commands keep a real folder that you put where their link was. Status
itself changes nothing. `status --json` lists them under `shadowingSkills`.
Skills that you turned off, and folders that are a registered skill source, are
not listed. One place that sync writes is not checked yet: the Codex home of Orca
([#2813](https://github.com/fyodoriv/agentbrew/issues/2813)). A skill source of
yours with the same skill name can win over the shipped one.

`agentbrew sync` prints one line that counts these folders and how many are out
of date. `agentbrew sync --replace-old-copies` repairs them all. It asks first;
`--yes` skips the question, and `--dry-run` previews. It moves each copy to
`~/.config/agentbrew/backups/skill-copies/<time>/` and installs the current
skill. It replaces a copy only when every file matches a released version in
this clone's git history. A copy with your own edit stays, and so does a copy
that cannot be read. With no git history, only a copy that equals the current
files is replaced. A shallow clone knows fewer versions. An installed source
can be older than this clone; `sync --pull` refreshes it. If the skill does not
install, your copy goes back.

## OpenCode boundaries

OpenCode (CLI and Desktop) gets skills, commands, MCP servers (memory
included), and global rules (`~/.config/opencode/AGENTS.md`).

- **Judges and reviewers**: skills such as run-goal ask for a fresh-context
  subagent. Claude Code uses its built-in subagents; OpenCode uses its built-in
  `general` subagent through its task tool. agentbrew syncs no agent
  definitions for either, so nothing extra is needed.
- **MCP updates**: when a managed server changes, sync rewrites its
  `opencode.json` entry to the OpenCode schema and drops legacy keys such as
  `args` and `env`. It keeps `enabled`, `timeout`, your `environment` values
  and keys (a real value beats an agentbrew `${VAR}` placeholder), your
  `headers` keys, and `oauth` on a remote server.
- **Hooks (OpenCode 1.x)**: `agentbrew sync` deploys the `claude-hooks` plugin to
  `~/.config/opencode/plugin/claude-hooks.js` (source:
  `templates/opencode/claude-hooks.js`). It runs the same hooks Claude Code
  runs: it reads `~/.claude/settings.json` and the project's `.claude/`
  settings on every call, sends Claude-shaped JSON on stdin, and keeps
  Claude's result rules (exit 2 or a `block`/`deny` decision blocks; a crash
  fails open). Event map: PreToolUse → `tool.execute.before` (the tool does
  not run), PostToolUse → `tool.execute.after`, UserPromptSubmit →
  `chat.message`, SessionStart → `session.created`, Stop → `session.idle`
  (a block sends the reason back as a prompt, at most 3 times in a row),
  SessionEnd → `session.deleted`. PermissionDenied and PostToolUseFailure
  have no OpenCode event. Hooks see `CLAUDE_HOOKS_HOST=opencode`. Turn it off
  with `OPENCODE_CLAUDE_HOOKS=0`.
- **OpenCode 2.x hooks**: Sync uses the same managed file with a native V2
  adapter, verified on 2.3.0. It supports PreToolUse, PostToolUse and
  UserPromptSubmit. An explicit workspace session also runs SessionStart
  and SessionEnd. That pairing lasts for the loaded plugin instance.
  Stop, PermissionDenied and PostToolUseFailure are outside V2 coverage.
  Use the same `OPENCODE_CLAUDE_HOOKS=0` switch as V1.
- **Model**: agentbrew does not set OpenCode's model. Pick it per run
  (`opencode run -m <provider/model>`) or in the Desktop model picker.

## Codex boundaries

- Commands deploy as native skills named `agentbrew-command-<name>`. Invoke one
  explicitly, for example `$agentbrew-command-ship-it`, or select it from the
  native skill picker. Reserved, unusual, or long names get a stable hash suffix; inspect
  the generated `SKILL.md` for the exact name. Sync also keeps the legacy
  `~/.codex/prompts` output for clients that still accept custom prompts.
  Current clients can reject `/prompts:<name>` even when those files exist.
- Each native adapter contains the original command bytes in
  `references/command.md`. Its source frontmatter is metadata, not permission
  grants. The adapter disables implicit invocation and inherits the session's
  approval rules. It does not change existing `source-command-*` skills.
- Skill arguments are model-bound instructions, not native macro expansion:
  `$ARGUMENTS` is the text after the explicit invocation; `$1` through `$9`
  are positional arguments with quoted text kept together. Named `$NAME`
  placeholders require explicit `NAME=value`. The adapter never renders the
  command through shell or environment expansion.
- Sync owns only hash-recorded adapter leaves. Untracked or edited leaves,
  symlinks, and private wrapper skills stay intact. A source update refreshes
  an unchanged adapter. Pruning removes only unchanged owned leaves, preserves
  extra files, and never recursively deletes its folder. The manifest retains ownership hashes
  while that folder exists, so a returning source can restore its leaves. Those
  records are cleared after the folder itself is removed. Drift checks every
  required leaf, including the explicit-invocation policy.
- Native lifecycle hooks and skill frontmatter hooks are separate capabilities.
  Codex supports native hooks but does not execute Claude-only skill features.
- New or changed non-managed hooks need trust review in CLI `/hooks` before
  they run. Sync writes the configuration; it does not grant trust.
- Codex custom agents use standalone TOML files with `name`, `description`,
  and `developer_instructions` under `~/.codex/agents`.
- Local hook behavior does not establish support in cloud-orchestrated Work
  sessions. Check the workflow's hook limitations before relying on a policy.

Sources: [OpenAI skills reference](https://developers.openai.com/codex/skills),
[OpenAI hooks reference](https://learn.chatgpt.com/docs/hooks) and
[OpenAI custom agents reference](https://learn.chatgpt.com/docs/agent-configuration/subagents).


## Continuous repair and workflow acceptance

Every story inherits the [shared host acceptance](user-stories/README.md#shared-host-acceptance).
File deployment covers native clients. It does not grant account OAuth or
change native memory privacy settings. Configured shared semantic memory is
the common bootstrap, recall and session-learning path for agent workflows.

The periodic repair job checks all supported sync surfaces. Its successful
exit means no repairable drift remains; owner conflicts stay intact and need
attention. A successful run does not prove third-party service authentication.

`agentbrew auto-sync watch` watches configuration and registered skill, command
and agent source folders. State registration refreshes its roots without a
sync. Generated bookkeeping, backups and metrics do not trigger another run.
`.git`, `node_modules` and `*.log` paths are not watched. A watcher error is
logged, and the watcher keeps running.
It reports completion only when the sync subprocess succeeds. The watcher
instance owns its roots and debounce timer until shutdown; periodic repair is
still the fallback when the foreground watcher is not running.

### Command renderer availability

agentbrew writes rules and commands with its own code. No outside program is needed. Every selected command, including Agentfile and user commands, keeps the same owner-edit protection and safe pruning. Codex command skills use the native bridge independently.

See [command readiness](command-readiness.md) for a content-free, source-scoped deployment check and [local skill directories](skill-directories.md) for automatic future skill selection and owner-safe removal. Test runs require a frozen repo inventory; concurrent source additions trip the isolation guard.
