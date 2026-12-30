# Company plugins

The [README](../README.md#company-plugins) links here.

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

On macOS and Linux, `agentbrew plugin remove` checks Claude Code settings
before deleting a plugin that contributes hooks. If the check fails, the
checkout, registration, published hook and settings stay in place. Restore
`settings.json` as a regular file you own with no other hard links, then
retry removal. A plugin without contributed hooks can still be removed
with linked settings. The link and its target stay unchanged.

`agentbrew plugin update` without a name or tag lists installed names and
installed refs, then makes a bounded, non-interactive lookup for each highest
stable semantic version. This skips prereleases and unrelated tags.
A named update saves the same hint before validation, even if the update
fails a capability check. The hints are unverified. Installation still
checks signatures and capabilities. Offline lookups keep the installed list
and mark tag information unavailable. An unknown name suggests a close
registered name, including a matching source repo name.

`agentbrew status` compares installed plugin refs with the last tag seen by
`agentbrew plugin update` for the same name and source. It makes no remote
lookup for this check. It warns only when both tags are semantic versions
and the saved tag is newer. A failed lookup keeps the last known hint.

### Restoring launchers

After a successful deployment, `agentbrew sync --pull` publishes output from
the installed plugins and restores missing MCP launchers. It leaves Claude
settings untouched when Claude is excluded. With `--only`, it publishes only
the selected parts. Include `mcp` to restore launchers.

A preview, a failed pull or a pull that stops before deployment skips
publication. Fix any reported errors and rerun `agentbrew sync --pull`.

### Interrupted plugin changes

Run `agentbrew plugin list` or retry the command. A live sync can also recover
the checkout. Status, doctor and dry runs leave folders in place.
Before comparing or changing
checkouts, agentbrew checks the commit and tree in `agentbrew.lock`. If the
lock still names the old checkout, agentbrew puts it back. If the lock names
the new checkout, agentbrew keeps it active. Retry an interrupted first
install to approve it again.

Agentbrew saves displaced files in a `.recovered-<name>-…` folder beside the
checkout. Inspect them before using the cleanup command from `agentbrew status`.
If several backups exist and the active checkout matches the lock, agentbrew
leaves those backups in place and continues.
If the lock cannot identify a checkout, keep both folders. Compare their
`git rev-parse HEAD HEAD^{tree}` output with the lock. Restore the matching
checkout under the plugin name and move the other folders outside the plugin
directory before retrying.

### Checking a release

In a newly scaffolded plugin, run `sh check-release.sh` from the plugin root
before signing a tag. It runs `agentbrew plugin test .` and fails if a hook
event or matcher lacks a matching capability.

An update replaces only its locked plugin checkout. It compares each plugin
skill with the selected source that takes precedence. One warning summarizes
the number of winning copies that differ or could not be compared. Use
`agentbrew status --verbose` to review the sources, then run
`agentbrew sync --only skills` to refresh deployed copies.

- The ref must be an annotated tag with an SSH signature (`git tag -s` with `gpg.format=ssh`). Lightweight or unsigned tags are refused.
- agentbrew fetches exactly `refs/tags/<ref>`, so a branch with the same name never wins. It verifies that one tag object and installs its commit. It refuses a name that looks like a 40- or 64-hex object ID. It also refuses a signed tag object whose own name differs from `<ref>` (an old release published under a new name). Only an SSH signature counts. An OpenPGP or X.509 signature is refused, even from a key in your gpg keyring, and so is a tag message with any other line that starts with `-----BEGIN `. Nothing is checked out until the signature passes. This holds for `add`, `update`, and `rollback`.
- Trusted signers live in one file shared with dotfiles: `~/.config/agent-plugins/allowed_signers` (or `$AGENT_PLUGINS_ALLOWED_SIGNERS`), in git's `gpg.ssh.allowedSignersFile` format. The principal is the plugin name, so a key trusted for one plugin is not trusted for another.
- Capabilities are deny by default. Each rule needs its agents in `capabilities.agents` (front matter `agents:`, or any declared agent), each hook event in `capabilities.hooks` (`Event` or `Event:matcher`), each MCP server in `capabilities.mcp_servers`, and a command that runs shell (`allowed-tools: Bash` or `` !`cmd` ``) needs `commands_exec: true`. Anything else fails with exit code 3 and `capability not declared: <kind> <value> (plugin <name>)`, on `plugin add` and on `sync`.
- Claude Code also gets native output, side by side with file rendering. Each plugin becomes a Claude Code plugin in a local marketplace (`~/.local/share/agentbrew/claude-marketplace`), enabled in `~/.claude/settings.json` (`extraKnownMarketplaces`, `enabledPlugins`). The native plugin carries the plugin's hooks and a `SessionStart` hook that runs `agentbrew plugin rules` for the session's repo. Claude Code runs that hook once per plugin, and each run prints only its own plugin's rules (it reads `CLAUDE_PLUGIN_ROOT`), so a session gets each rule once. A run by hand prints every plugin's rules. A full sync removes residual native output for uninstalled plugins. `plugin add`, `update`, `rollback`, and `remove` refresh the native plugin at once, so a hook a new version adds is on without waiting for the next sync.
- Plugin MCP servers (`contributes.mcp_servers`, a YAML list of `{name, command, args, env}`) name every env value as a reference: `env:<NAME>`, `keychain:<item>` (macOS `security`, else `secret-tool`), or `op://...`. Literal values are refused. `npx`/`bunx`/`pnpx` packages must be `pkg@1.2.3`, and `uvx`/`pipx` packages `pkg==1.2.3`; `@latest` or no version is refused. agentbrew writes one launcher per server under `~/.local/share/agentbrew/launchers/` that resolves the references at process start, and the native Claude Code plugin's `.mcp.json` names only the launcher. Other agents do not get plugin MCP servers yet.
- `plugin update <name> <signed-tag>` verifies the new tag and prints a diff of rules (with text diffs), skills, MCP servers, hooks, and capabilities. It applies nothing until you confirm (`--yes` skips that prompt). A capability change always asks at the terminal, even with `--yes`, and is refused without a terminal. The replaced version stays available to `plugin rollback`.
- Claude Code keeps its own installed copy of a plugin. After `plugin update` and `plugin rollback`, agentbrew runs `claude plugin update <plugin>@agentbrew-plugins --scope user`, then reads the installed version again (under `CLAUDE_CONFIG_DIR` when set; publication still writes to `~/.claude`). If the user-scope copy is still old or gone, or cannot be compared, agentbrew prints `stale in claude-code` with the command to run, and exits 1. A stale project or local copy only gets one line with the command to run in that project's folder, because agentbrew publishes for the user scope. agentbrew's own update stays in place. It never prints the output of the `claude` command. Restart Claude Code to load the new copy.
- Authoring: `agentbrew plugin new <dir> --name <name>` scaffolds a plugin repo; `agentbrew plugin test [dir]` runs the core's static checks (schema, capabilities, MCP secrets and pins, leak patterns) and exits 1 on any problem. `agentbrew plugin migrate <overlay-dir>` writes the draft `agentbrew-plugin.yaml` to stdout. Startup status and unmapped items, including catalog overlays, go to stderr. Authoring checks warn about the legacy `contributes.catalog` field. Existing manifests still load and the runtime ignores that field. None of them installs anything.
- `agentbrew plugin leak-audit [--cwd <dir>]` checks tracked files against every installed plugin's `contributes.leak_patterns` (a YAML list of regexes, kept inside POSIX ERE). It prints file and line only, exits 1 on a match, and exits 2 (fail closed) when a plugin's patterns cannot be read. It runs in `npm run verify`. Sync also hands the patterns to the perf log hook, which records a matching project name as `redacted`.
- Before publishing, run `agentbrew plugin leak-audit --history --cwd <dir>` on a full local clone with all refs you plan to publish. Use `--fresh` for a first release with only `main` and one commit. These modes check committed history with your OSS readiness patterns and Gitleaks. Run the tracked-file check separately for local edits. See [publishing checks](../SECURITY.md#plugin-history-audit).
- `agentbrew plugin policy <name> [--strict]` prints a managed-settings fragment for admins: the marketplace in `extraKnownMarketplaces` and `strictKnownMarketplaces`, the plugin in `enabledPlugins`, and with `--strict` also `strictPluginOnlyCustomization`. agentbrew never writes system policy.
- Revoking the signer of an installed plugin makes `agentbrew sync` fail closed until you roll back or re-add the plugin.

- `plugin add` needs a ref. It fetches the tag to `~/.local/share/agentbrew/plugins/<name>`, validates the manifest, and runs no plugin code. It fetches once and installs the exact checkout it showed for approval, even if the tag moves while you answer.
- It records the commit, tree hash, and capabilities hash under `plugins:` in `agentbrew.lock`. If that write fails, `plugin add` removes the new checkout so you can retry.
- `agentbrew sync` fails closed when a plugin checkout differs from its lock entry, including an uncommitted change.
- On every `agentbrew sync`, skills and commands are read straight from the locked plugin checkout; nothing is copied into `shared-rules.md` or `state.yaml`, and removing a plugin removes them on the next sync. A plugin that drifted from its lock contributes nothing.
- `contributes.enableRules` turns on opt-in rules of the core by catalog name, so a plugin keeps no copy of their text. Example: `enableRules: [functional-judge, judged-drafts]`. `plugin add` shows `turns on these rules: …`, `plugin update` diffs the list, and `status --verbose` names the plugin behind each rule. The rules follow the plugin's `capabilities.repos` and `capabilities.agents` (required), reach agents the same way as its other rules, and go away with `plugin remove`. A rule already in `shared-rules.md`, or turned on by another plugin, is not added twice. An unknown name is a warning at `plugin add`, `update`, `test`, and in `status --verbose`. An agentbrew without this key refuses the manifest (`/contributes must NOT have additional properties`), so update agentbrew before you install such a plugin.
- Plugin rules are repo-scoped and never written to global rules files. `agentbrew plugin rules --agent <name> [--cwd <dir>]` prints the rules for one agent in one checkout. The repo is the checkout's `origin` remote as `host/path`. It must match `capabilities.repos.include` and not `exclude`; the default is nowhere. Public hosts (`github.com`, `gitlab.com`, `bitbucket.org`, `codeberg.org`) are excluded unless an include pattern names that host. Agents without a session-start hook get no plugin rules.
- `agentbrew plugin port-sync <plugin-folder>` compares plugin files with the public base and changes neither checkout. See [compare a plugin](install-details.md#compare-a-plugin-with-the-public-base).
