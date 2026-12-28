# Install details

Details behind [Install a skill or MCP server](../README.md#install-a-skill-or-mcp-server).

## Git installs

**Pin a git install.** `agentbrew install --git <url> --ref <ref>` (also `mcp add --git`) checks out one exact commit:

- A short name is looked up as a tag first, then as a branch. A tag wins over a branch with the same name. To pin that branch, pass `--ref refs/heads/<name>`.
- A full commit ID works: 40 hex, or 64 hex in a SHA-256 repo. A short commit ID, or another revision such as `HEAD~1`, is refused.
- A branch pin tracks that branch. `agentbrew mcp update <name> --fresh-runtime` builds its latest commit in a separate directory. A tag or commit pin stays fixed; use `install --git <url> --ref <ref>` to choose another pin.
- Every new runtime is built in an independent `~/.config/agentbrew/mcp-builds/<name>/attempt-<id>` clone. Agentbrew never checks out, rebuilds, moves or deletes files in the active runtime or a legacy `mcp-repos/<name>` cache. Repository build scripts remain trusted code; this is not a build sandbox.
- `agentbrew status --verbose` reports when a saved upstream ref proves a legacy MCP checkout is behind. The count uses the last fetched refs and the status check reads local data.
- A different runtime requires `--fresh-runtime` on `install --git`, `mcp add --git`, or `mcp update`. It starts with new cache-local runtime state. The old directory stays intact, and no data is copied automatically. Review any server-specific state migration first. `--yes` only stops prompts; it does not give this consent.
- A valid accepted same-commit runtime can be reused at its original path without rebuilding it. A legacy build-output list is not reuse evidence. Source identity, full commit and the resolved entrypoint must match the private runtime receipt.
- A failed or skipped build cannot supply uncommitted output. A fresh first install can use a committed entrypoint after its side build fails. A failed different-commit update is refused. Node directory entrypoints and Python files remain supported; external symlink targets are refused.
- Candidate builds run independently. A publication lease that a stopped run left is moved aside by the next install or update. A lease with no recorded PID, from an older release, stays; the refusal prints its path and the `mv` command. Participating Git installers use a short publication lease and reload state before registration. This does not lock out old CLI processes or external editors. Success requires exact state and effective agent-config readback. A partial or unknown publication exits 1 and retains both complete runtime directories; some configs may already name the candidate. Check state and configs before retrying. No automatic whole-state rollback is attempted.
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

**Official MCP Registry (opt-in).** With `AGENTBREW_MCP_REGISTRY=1`, `install` looks up a name the local catalog does not have in the [official MCP Registry](https://registry.modelcontextprotocol.io/) — for example `AGENTBREW_MCP_REGISTRY=1 agentbrew install io.github.upstash/context7 --dry-run`. Local catalog entries always win, and a registry outage falls back to the local catalog with a one-line warning. Details: [docs/competition/official-mcp-registry-vs-agentbrew.md](competition/official-mcp-registry-vs-agentbrew.md).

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

High-risk prompt-like artifacts also have deterministic Promptfoo checks. Use Vitest for structural or pure-helper invariants, Promptfoo evals for policy/behavior drift in prompt-like files, and explicit exemptions only when neither layer fits. Run `npm run eval:agent-artifacts` directly, or see [Testing agent artifacts](testing-agent-artifacts.md). `npm run eval:plain-language` checks sampled chat, docs, PR, code-comment, and skill-wrapper output from Claude Code and Codex against the plain-language rule; pass `--surface <name> <file>` to score your own captured output.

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

## Skill install networking

**Delegated skill install networking.** Remote skill sources are installed through Vercel's `skills` CLI for agents it supports. Agentbrew passes detected targets explicitly. An empty saved agent list defaults to Claude Code and Codex. A populated list with every target disabled skips delegation. That subprocess may need egress to `registry.npmjs.org` (to resolve the `skills` package), GitHub or the source Git host (to fetch the skill repo), and `skills.sh` (for risk-assessment metadata). If a proxy blocks any of those hosts, configure npm/git proxy settings first; agentbrew will still fall back to its native scanner when the subprocess fails.

A cold offline `agentbrew init` still finishes: it detects agents, writes MCP config, and skips each skill source it cannot clone with a `source unreachable` warning (retested 2026-10-16, see [`docs/decisions/first-run-offline-warmup.md`](decisions/first-run-offline-warmup.md)). Run `agentbrew init` or `agentbrew sync --pull` again when online to fetch the skipped skills. A source that `init` cannot read (a moved local folder, or a `git --version` check that fails or times out) shows as failed in the fetch summary and keeps its last saved items. If a source is cloned but the skills CLI is not in the npm cache, the install fails with `ENOTCACHED` and falls back to the native path. To skip the skills CLI fully on an offline machine, set the machine-local override, and switch it back to `auto` when online again:

```bash
agentbrew config set skillInstallMode native
```

Re-running `agentbrew init` keeps this setting and every other one you set in `state.yaml` (for example `claudePermissions`, `team`, `hooks`, `declinedMcpServers`, and the model keys). Init rebuilds only the detected agents and merges the MCP server list.

## Fallback failure modes

Every delegation failure prints `Delegated skill install networking` at the top of the error block — that's the anchor to this section. The fallback automatically engages: native registration still runs, the source still lands in `state.sources`, and only the selected skill is marked for deployment through agentbrew's own scan instead of `npx skills add`. The 4 failure modes below cover what the operator typically sees in the wild:

| Symptom | Likely cause | What to do |
|---|---|---|
| `tunneling socket could not be established, statusCode=407` | Corporate HTTP proxy blocked the `registry.npmjs.org` / GitHub egress. | Configure `npm config set proxy` + `git config --global http.proxy`, OR run `agentbrew config set skillInstallMode native` to skip delegation. |
| `connect ETIMEDOUT <ip>:443` | Network egress hangs (firewall drops on the proxy, VPN required for one of the three hosts). | Verify VPN connection, retry. If repeating, run `agentbrew config set skillInstallMode native` — see also the [open tasks](https://github.com/fyodoriv/agentbrew/issues?q=is%3Aissue+is%3Aopen+label%3Atasks.md). |
| `npm error 404 Not Found - GET https://registry.npmjs.org/<package>` | The `skills` CLI's published package shape changed, OR the source repo's manifest is wrong. | Update agentbrew (`agentbrew upgrade` names the command). If still 404 after update, file an issue with the failing source URL. |
| `getaddrinfo ENOTFOUND registry.npmjs.org` (or `ENOTCACHED` / `ECONNREFUSED`) | Registry unreachable: cold offline, DNS broken, or first-run-without-cache. | Run `npx --yes skills --version` once online to warm the cache, then offline retries work. For permanently-offline machines, run `agentbrew config set skillInstallMode native`. |

The above list is anchored to the 4 failure-mode scenarios pinned in `src/add-source.test.ts` (`fallback failure-mode: …`). If a new failure mode shows up in the wild, add a test row in `src/add-source.test.ts` AND a row here so the doc + code surfaces stay aligned.

## Compare a plugin with the public base

Run `agentbrew plugin port-sync <plugin-folder>` from the root of the public
base checkout. List pairs in an optional `port-sync.yaml` beside the plugin's
`agentbrew-plugin.yaml`. Keep the manifest unchanged so older installs still
accept it. Each path is relative to its own checkout.

```yaml
port_sync:
  - plugin: rules/local.md
    base: rules/shared.md
```

The command compares bytes and prints only differing pairs as
`rules/local.md <> rules/shared.md`. It changes neither checkout.
Use regular files and forward slashes. Symlinks and parent paths are rejected.

- Exit 0 means every pair matches, the list is empty or `port-sync.yaml` is absent.
- Exit 1 means files differ.
- Exit 2 means the manifest or pair list is invalid, or a pair could not be read.
  Other readable pairs are still compared.
