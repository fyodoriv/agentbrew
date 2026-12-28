# CLI flag audit (rule 16: default by default)

Every long CLI flag is listed here with the reason it is not the default.
`node scripts/check-rule-16-defaults.mjs` fails `npm run verify` when a flag in `src/` has no row.
Decision record: [`decisions/adopt-rule-16-default-by-default.md`](decisions/adopt-rule-16-default-by-default.md).

## Categories

| Category | Meaning |
|---|---|
| `opt-out` | The behavior is already the default; the flag turns it off. This is what rule 16 asks for. |
| `debug` | A debug-only exit hatch: preview, extra output, or a slower diagnostic mode. |
| `knob` | A user-config knob or an input value (a path, a name, a scope, an output format). There is no single right default. |
| `disruptive` | Too disruptive to be the default: it deletes, overwrites, skips a prompt, or does slow network work. |

## Flags

| Flag | Category | Why it is not the default |
|---|---|---|
| `--adopt-existing` | disruptive | Starts the memory daemon on a database agentbrew did not start; the user must confirm that database is theirs. It backs it up first. |
| `--agent` | knob | Picks one agent; the default already covers every agent. |
| `--agentfile` | knob | Points at an Agentfile path; the default path is used without it. |
| `--all` | knob | Widens `mcp` output to every server; the default is the managed set. On `setup`, runs the multi-repo chain, which clones and installs other repos; too wide for plain `setup`. |
| `--apply` | disruptive | Rewrites record metadata in the memory database (`memory repair-confidence`). The default is a dry run that lists ids. It writes a verified backup first. |
| `--approve-cache-repairs` | disruptive | Skips prompts for repairs that change which skills sync deploys from cache folders. A person must approve these changes each time. |
| `--args` | knob | Supplies server arguments; input, not behavior. |
| `--base` | knob | Names the upstream base branch for a contribution PR; input, not behavior. |
| `--body-file` | knob | Names the PR body file; input, not behavior. |
| `--built-in-skill-root` | knob | Overrides the skill folder for `--builtins`. |
| `--builtins` | knob | Narrows coverage to in-repo skills; the default counts every skill. |
| `--bundle` | knob | Names an export bundle to import; input, not behavior. |
| `--bundles` | knob | Filters browse output to bundles. |
| `--check` | debug | Read-only preview of an update or sync. The native hook command `pins --check <dir>` compares scripts and libraries without running them. |
| `--ci` | knob | CI exit-code mode; a human run should not exit 1 on drift. |
| `--cli` | knob | Filters browse output to CLI tools. The default shows every catalog section. |
| `--command` | knob | Supplies the server command; input, not behavior. |
| `--commit` | knob | Supplies the repository and commit checked by the assessment. The recorder cannot infer them. |
| `--confirm` | disruptive | Deletes memory; deletion must never be the default. |
| `--confirm-git-stopped` | disruptive | Releases a stale source lease. The caller must first check that Git processes for the checkout have stopped. |
| `--days` | knob | Time window for a report; the value is the knob. |
| `--deep` | disruptive | Installs and calls each MCP server; too slow and side-effecting for every probe. |
| `--discover` | debug | Prints user-added MCP servers found in agent configs; extra output for debugging. |
| `--draft` | knob | Opens the contribution PR as a draft; a per-PR choice. |
| `--dry-run` | debug | Preview without writes; the default applies the change. |
| `--env` | knob | Supplies server env vars; input, not behavior. |
| `--exclude-project` | knob | Names AgentsView projects for `metrics` to leave out of the failure causes; by default all count. |
| `--find` | knob | Looks up one skill by exact name. By default, `doctor` checks the whole Codex startup list. |
| `--finished-at` | knob | Supplies the assessment completion time. The recorder cannot infer it from its own start time. |
| `--fix` | disruptive | Lets `status` rewrite agent configs; `status` stays read-only by default. |
| `--force` | disruptive | Re-runs work that is already done or overwrites; unsafe as a default. |
| `--fresh` | knob | Checks a new public repo: one commit on `main` and no other refs. A normal repo has more history, so the default would fail it. |
| `--fresh-runtime` | disruptive | Starts with new cache-local runtime state and copies no application data; explicit consent is required, even with `--yes`. |
| `--from` | knob | Names the source agent or repo; input, not behavior. |
| `--from-state` | knob | Generates an Agentfile instead of running init; a different job. |
| `--git` | knob | Names a git URL or picks the git hook; input, not behavior. |
| `--global` | knob | Scope choice for install. |
| `--headers` | knob | Supplies HTTP headers; input, not behavior. |
| `--history` | disruptive | Reads every commit of every local ref and needs Gitleaks. The default `leak-audit` checks only the current files. |
| `--host` | knob | Names the GitHub host for one `pr-sync` import; the default is `GH_HOST` or github.com. |
| `--if-stale` | knob | Skips a fresh snapshot after a given age; the value is the knob. |
| `--ignore-session-env` | opt-out | Agent callers are already detected by default (CLAUDECODE set, no tty); the flag forces the same warning-not-drift handling for a caller with a tty. |
| `--include-other-roots` | disruptive | Also forgets ledger entries of other projects roots; their moved projects then lose protection, so the next sync there can delete rows. |
| `--include-deprecated` | debug | Shows deprecated catalog entries that are hidden by default. |
| `--dir` | knob | Names the folder for `setup --all` repo clones; the default `~/apps` is used without it. |
| `--into` | knob | Names the repo `audit-skills` proposes to adopt local items into; input, not behavior. |
| `--json` | knob | Machine-readable output for scripts; humans get the table by default. |
| `--label` | knob | Names one label for the posted report issue; input, not behavior. |
| `--local` | knob | Scope choice for install (project folder). |
| `--markdown` | knob | Output format for docs generation. |
| `--mcp` | knob | Filters browse output to MCP servers. |
| `--model` | knob | Overrides the model the bootstrap picks. |
| `--name` | knob | Names the server; input, not behavior. |
| `--no-install` | opt-out | Opt-out of a default (install runs by default). |
| `--no-prune` | opt-out | Opt-out of a default (sync prunes by default). |
| `--no-recommended` | opt-out | Opt-out of a default (sync installs the recommended set by default). |
| `--own-content-warns` | knob | Only the installer uses it: errors in the person's own files become warnings; `lint` stays strict by default. |
| `--owner` | knob | Filters the weekly delivery report to one repo owner; the default counts every owner. |
| `--off` | opt-out | Offering upstream reports is the default; `agentbrew report --off` turns the offers off on this machine. |
| `--on` | knob | Undoes `agentbrew report --off`; offers are already on by default. |
| `--only` | knob | Limits sync to named modules; the default syncs all. |
| `--output` | knob | Output file path. |
| `--project` | knob | Scope choice (project Agentfile). |
| `--pull` | disruptive | Fetches every source over the network; plain sync already refreshes managed sources on a TTL. |
| `--quick` | knob | Static-only measurement for hooks; the default is the full measurement. |
| `--quiet` | knob | Silences the summary for hooks and background runs. |
| `--ready` | knob | Checks only the readiness contract; a narrower job. |
| `--recommended` | knob | Installs the whole recommended set instead of one named item. |
| `--ref` | knob | Git ref for a source; input, not behavior. |
| `--recover-refresh` | disruptive | Finishes an interrupted skill refresh and keeps the published copy; a person must first look at the warning. |
| `--refresh` | knob | Refreshes one named managed skill without a sync; a different job from an install. |
| `--refresh-rules` | disruptive | Replaces edited catalog rule blocks; must stay explicit. |
| `--replace` | disruptive | Overwrites existing items on import; unsafe as a default. |
| `--repo` | knob | Names the repo to report to; the default is the upstream of the current checkout. |
| `--result` | knob | Supplies the assessment outcome. The recorder cannot infer it. |
| `--rollback` | disruptive | Restores the last snapshot over current configs; must stay explicit. |
| `--rules` | knob | Filters browse output to rules. |
| `--rules-only` | knob | Narrows `lint` to the rule-ownership check; the default runs every lint check. |
| `--schedule` | knob | Opts in to (or out of) the weekly metrics send; sending data must never be a default. |
| `--search` | knob | Search text for browse; input, not behavior. |
| `--send` | disruptive | Sends metrics without the first-run dry-run review; data leaving the machine is never a default. |
| `--sequential` | debug | Runs sync modules one by one to isolate a failure; parallel is the default. |
| `--set` | knob | Writes an explicit override value. |
| `--share` | knob | Writes an aggregate snapshot to a file; a different output, not a default. |
| `--shell` | knob | Picks the shell hook only; the default installs both hooks. |
| `--sink` | knob | Names where shared metrics go; the base repo has no default sink. |
| `--skills` | knob | Filters browse output to skills. |
| `--skip-ccusage` | opt-out | Opt-out of a default (ccusage runs by default). |
| `--skip-install` | opt-out | Opt-out of a default (init installs by default). |
| `--skip-sync` | opt-out | Opt-out of a default (init syncs by default). |
| `--revoke` | knob | Removes a plugin signer instead of adding one; a different action. |
| `--signer` | knob | Supplies an SSH public key; input, not behavior. |
| `--cwd` | knob | Supplies the repo checkout to scope plugin rules to; input, not behavior. |
| `--strict` | knob | Adds `strictPluginOnlyCustomization` to a printed admin policy; a policy choice for admins, not a default. |
| `--sources` | knob | Filters browse output to sources. |
| `--threshold` | knob | Coverage threshold value for `--ci`. |
| `--timeout` | knob | Probe timeout value. |
| `--ticket` | knob | Supplies the ticket of a change that a person records by hand; input, not behavior. |
| `--ticket-prefix` | knob | Accepts only the named project keys as tickets; by default every key counts. |
| `--title` | knob | Supplies the PR title; input, not behavior. |
| `--unset` | knob | Removes an explicit override. |
| `--url` | knob | Supplies a server URL; input, not behavior. |
| `--verbose` | debug | Per-item detail for debugging; the default is a summary. |
| `--verify` | knob | Checks locked SHAs instead of writing the lock; a different job. |
| `--yes` | disruptive | Skips confirmation prompts; prompts stay on by default. |
| `--workspace-name` | knob | Picks one named workspace from the tasks CLI config; `workspaceRoots:` in the Agentfile is the default. |
| `--workspaces` | knob | Points at workspace folders for one run; `workspaceRoots:` in the Agentfile is the default. |

## Audit result (2026-10-16)

No flag qualified for a flip. Every opt-in flag is a knob, a debug hatch, or too disruptive. The opt-out flags already follow rule 16.
