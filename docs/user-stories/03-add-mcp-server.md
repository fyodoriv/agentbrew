# Add an MCP Server

[Shared host acceptance](README.md#shared-host-acceptance) applies to this story and its regression tests.

> I register one MCP server and every agent gets it — right format, env vars, and permissions.

**Metric**: `story_fail_rate` for US03 in [`metrics.md`](../metrics.md): failed `mcp` and `setup` runs and `mcp` sync errors.

**E2E**: [`us02-us03-install-mcp-and-skill.test.ts`](../../real-e2e/scenarios/us02-us03-install-mcp-and-skill.test.ts), [`us03-us06-mcp-drift.test.ts`](../../real-e2e/scenarios/us03-us06-mcp-drift.test.ts)

```bash
# From catalog
agentbrew install context7

# Custom MCP server (new syntax with -- separator)
agentbrew install my-server -- npx -y @my/mcp-server

# npx shorthand (auto-detects package name)
agentbrew install @my/mcp-server

# With env vars
agentbrew install my-server -e 'API_KEY=${API_KEY}' -- npx @my/mcp-server

# From git repo (clones, builds, auto-detects entrypoint)
agentbrew install my-server --git https://github.com/org/my-mcp-server

# URL-based (SSE/HTTP) with auth headers
agentbrew install remote-server --url https://api.example.com/mcp --headers "Authorization: Bearer $TOKEN"
```

## What happens

`install` saves the server to `state.yaml` and auto-syncs to each agent's native config format:

| Agent | Config file | Format |
|-------|------------|--------|
| Claude Code | `~/.claude.json` | JSON |
| Codex | `~/.codex/config.toml` | TOML |
| Goose | `~/.config/goose/config.yaml` | YAML |
| + 7 more | Various | Auto-detected |

MCP servers you added manually to any agent's config file are preserved — agentbrew only writes servers it manages and leaves your custom entries untouched.

Agents whose CLI requires explicit MCP tool grants also get matching `permissions.allow` entries. No core agent needs this today.

## Manage servers

```bash
agentbrew status                   # list all registered servers + readiness
agentbrew setup                  # interactive wizard for env vars
agentbrew remove my-server       # remove from state + all agents
agentbrew catalog --search "database"      # search the catalog

# `mcp run` / `mcp health` (test + probe) were delegated to mcpm in slice 5b
# of `delegate-mcp-to-mcpm` (PR #851). Use mcpm directly:
mcpm run my-server               # test locally over stdio
mcpm doctor                      # probe all installed servers
```

## Discover MCP servers

Search the official MCP Community Registry or get details on a specific server.
The `mcp install` / `mcp search` / `mcp info` / `mcp list` subcommands were
delegated to mcpm in slices 5a + 5c of `delegate-mcp-to-mcpm` — use the upstream
tool directly:

```bash
mcpm search "database"           # search the registry
mcpm info context7               # detailed info — transport, env vars
mcpm install context7            # register globally with mcpm
mcpm ls                          # list installed servers (richer than `agentbrew mcp list` — cli-removed-commands-allowlist: comparison to deleted wrapper, PR #852)
agentbrew status                 # readiness (ready / missing env vars) for agentbrew-managed servers
mcpm doctor                      # probe a running server
```

For a guided agentbrew-curated install (auto-syncs to all detected agents +
brings the org overlay along), use the catalog instead:

```bash
agentbrew install context7       # catalog install — bridges to mcpm for MCP_INTERSECTION_AGENTS
```

The catalog has no Postgres server. It dropped `postgres`, which ran an
archived package without a database URL, so it could not start. After an
update:

- Your saved `postgres` server stays in your agents.
- A sync of an Agentfile that lists `- postgres` says that the name is not in
  the catalog.
- An entry with your own command or URL does not change.

## Rotating credentials and updating config

When an API key expires or a server URL changes:

```bash
agentbrew setup my-server   # re-run the env var wizard for this server
```

The wizard shows which env vars are set and which are missing, then prompts for new values with hidden input; it prints key names only, never a value. Updated values are written to your shell config (`.zshenv.secrets` or equivalent) and applied on the next sync.

To update a server's command or args (e.g., package version bump):

```bash
agentbrew remove my-server
agentbrew install my-server -c npx -a "-y" "@my/mcp-server@2.0"
```

A `-y` inside `-a`/`--args` stays in the MCP args, even in the middle of the
list (`-a --registry <url> -y @my/mcp-server`). On a `-c` install, any `-y`
after `--args` goes to the MCP command, not to agentbrew. The `--` form
(`agentbrew install my-server -- npx -y @my/mcp-server`) also works.

For git-installed servers, pull the latest:

```bash
agentbrew mcp update my-server   # git pull + rebuild
```
