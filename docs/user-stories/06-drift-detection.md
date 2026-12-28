# Drift Detection & Repair

[Shared host acceptance](README.md#shared-host-acceptance) applies to this story and its regression tests.

> Something changed my agent's config. AgentBrew detects it and fixes it — without losing my manual edits.

**Metric**: `repair_fail_rate` in [`metrics.md`](../metrics.md): scheduled repairs that leave drift or fail.

**E2E**: [`us03-us06-mcp-drift.test.ts`](../../real-e2e/scenarios/us03-us06-mcp-drift.test.ts), [`us04-us06-rules-drift.test.ts`](../../real-e2e/scenarios/us04-us06-rules-drift.test.ts), [`us04-us06-rules-source-hygiene.test.ts`](../../real-e2e/scenarios/us04-us06-rules-source-hygiene.test.ts), [`us05-us06-commands-and-drift.test.ts`](../../real-e2e/scenarios/us05-us06-commands-and-drift.test.ts), [`us06-instructions-drift.test.ts`](../../real-e2e/scenarios/us06-instructions-drift.test.ts), [`us06-us20-agents-drift.test.ts`](../../real-e2e/scenarios/us06-us20-agents-drift.test.ts), [`us06-us21-hooks-drift.test.ts`](../../real-e2e/scenarios/us06-us21-hooks-drift.test.ts)

```bash
agentbrew status --fix       # detect drift, auto-repair
agentbrew status             # view drift summary without fixing
agentbrew status --ci        # machine-readable output, exit 1 on drift
```

## What gets synced

`agentbrew sync` (and the background auto-repair) runs 6 sync engines in order:

| Engine | Source | Target | Format |
|--------|--------|--------|--------|
| MCP servers | `state.yaml` | Each agent's config file | JSON, TOML, YAML (per agent) |
| Instructions | `templates/AGENTS.md` | `~/.claude/CLAUDE.md`, Augment guidelines, etc. | Markdown with marker sections, auto-deduplicated against managed rules |
| Rules | `shared-rules.md` | Each agent's rules file | Marker-injected sections |
| Commands | `~/.config/agentbrew/commands/` | Each agent's commands dir | Markdown, auto-transformed per agent |
| Skills | `skillSourceDirs` in state | Each agent's skills dir | Symlinks (source repo owns the files) |
| Agent defs | `~/.config/agentbrew/agents/` | Each agent's agents dir | Markdown |

**Instructions sync** deserves special attention: the `templates/AGENTS.md` file is the single source of truth for shared agent instructions. On every sync, its content is deployed between `<!-- agentbrew:instructions:start -->` and `<!-- agentbrew:instructions:end -->` markers in each agent's instruction file. Sections whose headings also appear in the managed rules section are automatically deduplicated to avoid wasting context budget.

## Drift checks, every 30 minutes

| Check | Auto-repaired? |
|-------|---------------|
| MCP server missing from an agent's config | Yes |
| MCP runtime probe failing after sync | Yes for registered heal actions; otherwise P0 follow-up + status warning |
| MCP env vars not configured | No — run `agentbrew setup` |
| MCP tool permissions out of sync (agents with `mcpPermissionsConfig`) | Yes |
| Rules managed section missing | Yes |
| Skill symlinks missing | Yes |
| Broken skill symlinks | Yes |
| Commands not deployed | Yes |
| Instructions out of date | Yes |
| Skill frontmatter invalid | No — run `agentbrew status --fix` |
| User-added MCP servers not in agentbrew state | No — informational, run `agentbrew import` |
| User-created skills (non-symlink directories) | No — informational |
| User-created commands (untracked files) | No — informational |

The background scheduler (LaunchAgent on macOS, systemd/cron on Linux) runs `agentbrew fix` every 30 minutes. If drift is found, it auto-syncs. Each tick also deep-probes MCP servers using catalog-owned read-only `smokeCall` metadata, attempts registered heal actions, writes `~/.cache/agentbrew/mcp-health.json`, and files a deduped P0 follow-up for failures that remain after healing. No competitor has this.

## What gets auto-repaired vs. what's informational

Auto-repair only touches agentbrew-managed content — your manual edits to rules (outside markers), user-added MCP servers, custom skill directories, and modified command files are never overwritten.

The last drift checks for user-added items are **informational only** — they surface content you added manually so you know it exists in one agent but not others. Run `agentbrew import` to bring user-added MCP servers into agentbrew state and deploy them everywhere.

```bash
agentbrew auto-sync status      # is the scheduler running?
agentbrew auto-sync install     # re-install if needed
agentbrew auto-sync uninstall   # disable background repair
```

### MCP endpoint repair

**Catalog version pins.** The catalog can pin an npm MCP package to an exact version (for example `tasks-mcp@0.10.2`). Then every sync rewrites to that version a floating copy in an agent's config (`tasks-mcp`, `tasks-mcp@latest`) and any exact pin older than the catalog's. An exact pin newer than the catalog's, a range, or a tag stays as you set it. To keep an older version, remove the server from agentbrew and manage it in that agent's own config.

Sync changes only agents agentbrew manages (detected). For an agent it does not manage, such as VS Code Copilot without `~/.copilot`, `agentbrew status` prints an `Outdated pin` line with the exact one-line edit, and `status --json` lists it under `unmanagedOutdatedPins`; neither counts as drift.

Post-sync endpoint repair checks each agent's JSON MCP config. It checks the
global block and every per-project block, including Claude Code's
`projects.<path>.mcpServers` overrides.

| Repair | What it fixes |
|--------|---------------|
| Check command and script paths | Reports and keeps user entries with missing absolute or home-relative paths. With pruning enabled, removes a broken entry for a previously managed server that has left state. Regular sync updates entries defined in state. |
| Inject corporate CA | A server launched through `uv`, `uvx`, `pipx`, or `pip`, or proxied by `mcpm`, behind a TLS-inspecting proxy. Adds `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, and `UV_NATIVE_TLS=1`. Node runners are unaffected. |
| Withdraw quarantined | With pruning enabled, withdraws an endpoint marked unusable in state. |

Set `AGENTBREW_CA_BUNDLE` to override CA discovery. The probe additionally
installs the same bundle into its own process at runtime, so a remote HTTPS MCP
is not reported as an outage just because Node ignores the system keychain.

### Servers that need a variable bypass mcpm

mcpm gives the text `${VAR}` to the server as it is. The server then starts with a wrong value and shows no tools. AgentBrew writes no secret value into the mcpm file. So a server with a `${VAR}` anywhere in its entry is written directly into each client, in the form that client expands itself.

| Client | What happens |
|---|---|
| Claude Code, Gemini CLI | Direct entry with `${VAR:-}` |
| Codex | Direct entry. A `K: ${K}` env value becomes `env_vars`. A variable in `command` or `args`, or under another name, is not set up. |
| Roo Code | Direct entry only when the variable is in `args` (`${env:VAR}`) |
| Claude Desktop, Cline, Goose | Not set up: no documented expansion |
| Clients outside mcpm (Copilot, OpenCode, and others) | Unchanged native sync; OpenCode gets `{env:VAR}` |

Sync hands over an old `mcpm_<name>` entry that AgentBrew wrote. It writes the direct entry, reads it back, then removes the old one. The mcpm definition goes when no client points at it. An entry you changed stays, and sync prints the next step. With `--no-prune`, the old entry stays.

A same-name entry with your own command, arguments or URL also stays. Without mcpm, native sync does not write or prune the clients marked "Not set up" above for these servers.

`agentbrew status` shows an `MCPM file:` line for each server that still holds `${…}` text there.

### Remote HTTPS MCPs bypass mcpm

A server whose `url` is HTTPS on a non-loopback host is written natively into
every client's config, including the mcpm-managed intersection clients. With
pruning enabled, sync also removes leftover managed `mcpm_<name>` wrappers.
Two reasons, either sufficient:

- **OAuth belongs to the client.** Remote MCPs such as Figma authenticate per
  client and keep the token in that client's own credential store. mcpm cannot
  run the consent flow on the client's behalf, so a proxied entry never becomes
  authorized.
- **mcpm's TLS stack is Python.** Behind a TLS-inspecting proxy, Python 3.13
  verifies strictly and rejects the corporate root with `CERTIFICATE_VERIFY_FAILED:
  Basic Constraints of CA cert not marked critical`, which no CA-bundle env var
  works around.

Loopback URLs are unaffected — local bridges keep flowing through mcpm.

Codex gets the remote entry under `[mcp_servers.<name>]` in
`~/.codex/config.toml`, with only the fields Codex accepts next to `url`:
literal headers go to `http_headers`, a `${VAR}` header to `env_http_headers`,
and `Authorization: Bearer ${VAR}` to `bearer_token_env_var`. Run
`codex mcp login <name>` once for an OAuth server. Goose (YAML) is still
read-only, so `agentbrew sync` reports a write error for goose on this path.

A same-endpoint Codex update keeps hand-set headers and bearer settings.
When agentbrew specifies a header, its value takes precedence for that name.
Sync saves fingerprints for managed headers and bearer settings in a comment
in `config.toml`. Config rollback restores the fingerprints with the settings.
Sync reads older records from the local manifest when the comment is absent.
If a header or bearer setting disappears from the Agentfile, sync removes it
when its fingerprint matches. If ownership is unclear, sync keeps the field
and warns with the server and field names.

If a Codex entry already has a native `http_headers_helper`, the native MCP
update refuses changes to that entry's URL or Authorization settings and
leaves the entry untouched. Preview applies the same check. Manage the helper
and its endpoint in the Codex configuration that owns them.

## Advanced sync control

```bash
agentbrew sync --dry-run        # preview what would change without applying
agentbrew sync --only mcp       # sync only MCP servers (skip rules, skills, etc.)
agentbrew sync --sequential     # run sync categories one at a time (default is parallel)
agentbrew sync --pull           # fetch latest from all sources before syncing
```

## What if something goes wrong?

If a sync or auto-repair breaks your agent config:

```bash
agentbrew sync --rollback   # restore from the last pre-sync snapshot
```

Every sync creates a timestamped backup of all agent config files before making changes. Up to 10 snapshots are kept. The rollback restores the previous state — your agent configs go back to how they were before the last sync.

If auto-repair keeps failing (e.g., a source repo is offline):

```bash
agentbrew status            # see what's wrong without trying to fix it
agentbrew status --verbose  # detailed view of all sync errors
```

The errors are logged and shown in `agentbrew status`. Fix the root cause (re-add the source, fix permissions, etc.), then run `agentbrew sync` to retry.
