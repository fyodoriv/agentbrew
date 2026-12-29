# Deploy a local skill folder

Declare a local folder in its owning repo's Agentfile:

```yaml
skillDirectories:
  - ./skills
```

Run `agentbrew sync --dry-run` to preview, then `agentbrew sync` to deploy.
Every skill found by the existing skill scanner is selected, including future
additions. The scanner uses skill folder basenames, not frontmatter names.
It scans direct children and `skills/`, with its existing bounded recursive
fallback when neither layout contains skills. Agent feature limits still apply. Codex and its Orca homes keep compatible links
for [on-demand lookup](#codex-skill-selection). The shared directory and
host-installed plugins have separate owners.

For Codex workers, set `[skills]` with `include_instructions = false` in
`~/.codex/config.toml` or in a trusted project's `.codex/config.toml`.
Agentbrew's own project uses this setting. It omits the automatic startup
catalog, including shared and plugin skill descriptions. Codex can still
use explicitly selected skills. Read the selected `SKILL.md` on demand and
use `agentbrew status --verbose` to find managed sources. Start a
single CLI session with `-c skills.include_instructions=false` to try it.
Set `include_instructions = true` in a trusted project when it needs
automatic skill discovery. See the [Codex configuration reference](https://developers.openai.com/codex/config-reference/).

`sources:` registers a browsable source whose installed skill names remain
explicit selections. `skillDirectories:` opts a local folder into all-skill
deployment. An all-folder declaration takes effect before path deduplication,
so an older source with no selected names cannot hide it. Removing the last
all-folder declaration restores the older source's selection unchanged.

## Codex skill selection

Sync and doctor copy skill and plugin metadata into a temporary directory.
An interrupted probe cannot write through links to the installed files.
Lookup returns only installed files. On a fresh setup, sync reserves space
for built-ins before Codex installs them.
Sync budgets the combined startup list across native, shared, nested, built-in
and plugin skills. It targets 12,000 characters with room for the finder.
Pin a skill by listing it early in the Agentfile `skills:` list. Requested
names take priority, followed by core workflows and then alphabetical order.
Pins still need to fit.

Sync sets `features.omit_skill_descriptions = false` when unset. It adds marked
`[[skills.config]]` entries for duplicate and surplus skill files. These switches
disable direct invocation. Plugin files stay in place. Ask `$agentbrew-find-skill`
for the exact name or run `agentbrew doctor --find <name>` to locate its instructions.
Sync includes the active `CODEX_HOME` and skips aliases of a directory it already
handles. Agentbrew locks each config while applying skill, model, board or MCP edits.
Catalog updates and snapshot restores use the same lock. Restoring a snapshot
still replaces the file with the saved version.
The lock file stays beside the config. Closing the descriptor releases the lock.
If you edit a generated path, sync keeps that entry as yours.
Hand-written choices win, even when they prevent the list from fitting.
Run `agentbrew doctor` to check a fresh session and `agentbrew sync` to repair it.
Use a Codex version with `app-server` skill discovery and `debug prompt-input`.

## Skill list budget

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
skills. Description totals include every paragraph in a YAML value.
Check read access and rerun `agentbrew status`.

Turn off unused built-ins with `agentbrew remove <skill>`. To keep a skill
installed but inactive, add it under `skillsOff:` in the global Agentfile,
then run `agentbrew sync`.

Status counts the selected, enabled skills in the sync inventory once per
name. It excludes names and paths, so a list can still overflow.

These limits were checked on 2026-12-29.

- [Claude Code](https://code.claude.com/docs/en/skills#skill-descriptions-are-cut-short)
  uses 1% of model context by default. Status honors a positive
  `SLASH_COMMAND_TOOL_CHAR_BUDGET` character override.
- [Codex](https://learn.chatgpt.com/docs/build-skills#context-budget-for-the-initial-skill-list)
  uses 2% of known context or 8,000 characters when unknown. Status uses
  that fallback without an override because it has no live model context.
  Codex can omit descriptions entirely. The separate 12,000-character
  [agentbrew sync policy](../src/sync/codex-skill-budget.ts) reserves room for paths and headings.

## Turn a skill off

Every installed skill adds its description to every chat. List the skills you
do not use under `skillsOff:` in your machine's Agentfile, each with the reason:

```yaml
skillsOff:
  some-unused-skill: no use in 28 days
```

To turn a skill on again, delete its line under `skillsOff:`, then run `agentbrew sync`.

`agentbrew lint` warns when shipped instructions name a disabled skill without
an "if installed" fallback. It shows the file and line. The warning does not fail lint.

A plain list of names works too. Any other shape makes sync and lint reject the
Agentfile, so the previous list stays.

Sync then deploys no link for that name, from any source, to the agents it
deploys to. It also removes the links it made there before. Excluded and
undetected agents keep what they have. Sync warns about a name that matches no
skill, and `sync --dry-run` names the skills it would turn off. Delete a line that sync reports as matching no
skill. The skill stays installed and listed in
`skills:`, so nothing is downloaded again. `agentbrew status --verbose` shows
each off skill with its reason. A sync that turns a skill on again names it.

Aider is the exception. Sync only adds lines to `read:` in `~/.aider.conf.yml`,
so a skill listed there before you turned it off stays listed. Sync warns with
the line to delete by hand.

- Only the authoritative Agentfile (the global one, or `--agentfile`) sets the
  list. It replaces the list, and a project Agentfile cannot change it.
  `agentbrew agentfile merge` joins the lists of its inputs.
- sync removes only links. A real skill folder stays, and so can a link that
  `--no-prune` keeps. Sync names each path. Move it out of the skills folder.
- Keep skills that guard rare but serious work, even with no recent use.

For a machine-wide retirement, use 28 days of
[AgentsView](https://github.com/wesm/agentsview) history. From the agentbrew
checkout, run the G17 measurement and save a private plan:

```bash
python3 revamp/skill-retirement.py baseline
umask 077
python3 revamp/skill-retirement.py plan --keep-file "$HOME/.config/agentbrew/skill-keep.txt" > "$HOME/skill-retirement.json"
```

Before making the plan, put one protected skill name per line in the keep
file. Include skills that enforce rules, handle recovery, or guard rare work.
The plan proposes unused Claude skill links whose target still matches an
agentbrew deployment receipt or the exact catalog staging folder. It follows
the same-name shared skill link to that folder. It includes each reason and
shows the current and projected unused percentages. G17 measures real
installed folders with a `SKILL.md` and uses 40% as the target.

Review the private list. Remove any entries you choose to keep from the saved
plan, then add the remaining entries to `skillsOff:` in your global Agentfile.
Keep any existing entries. Preview with `agentbrew sync --dry-run`, apply with
`agentbrew sync`, and record the rollout time in UTC. Run `baseline` again to
measure what actually changed. To restore a skill, remove its one entry and sync.

Audit 14 days from the actual rollout time using the saved plan:

```bash
python3 revamp/skill-retirement.py audit --plan "$HOME/skill-retirement.json" --since "$ROLLOUT_UTC"
```

The audit reports `monitoring` while the window is incomplete and no request
has been recorded. A request can trigger `requested` or `pivot` before day 14.
It counts recorded tool calls and explicit `/skill-name` requests, once per
skill and session. It outputs counts and skill names only. Check requests
made in ordinary prose separately. Restore requested skills. If there are
two or more recorded requests within a week, restore the affected groups.
Keep the plan and audit output on your machine.

## Ownership and removal

Each declaration belongs to its Agentfile directory. The same folder can have
separate owners. Removing a declaration and syncing from that owning repo
removes only its registration; other owners and manual source entries remain.
`--no-prune` keeps registrations the Agentfile no longer declares.

A missing folder stays declared. Sync removes its unchanged deployed links,
then discovers its skills again when the folder returns. Watch mode monitors
the declared folder and its parent so recreation can trigger sync.

The manifest records exact destination-to-source link receipts only after a
successful deployment. A later sync removes an obsolete link only while its
target still matches that receipt and no remaining source selects it. Real
folders and retargeted owner links are preserved. Pre-existing destinations
are not adopted by an all-folder declaration.

Owner conflicts have separate manifest-scoped protection records. These remain
after declaration removal and manual-selection restoration. Sync clears the
conflict when it finds the destination absent. A normal sync also clears
the conflict and removes a dangling link into a declared folder on an
active host when the link and target folder have the same name. An owner
alias with a different name stays in place. Sync can then deploy the
selected source at the cleared destination. These records contain
local paths only; they hold no skill bodies or personal payloads.
Standalone repair sweeps honor the same protection, including broken owner links.
They also preserve retained deployment receipts for excluded hosts and deferred
`--no-prune` removals. Normal sync retires links only for its active host targets.

Dry runs do not change registrations, links, or manifest receipts. Regression
coverage is in `src/sync/skill-directories.test.ts`.

## Catalog owner conflicts

`agentbrew install skill-creator` selects only the public `anthropics/skills`
creator. An Agentfile can also select it with `skills: [skill-creator]`. The
catalog entry is optional (`recommended: false`); it points upstream and
does not contain a copy of the skill body. Indexed source providers and a
native host creator do not substitute for this explicit catalog selection.

This entry sets `preserveExisting: true`. The policy applies only to its exact
installed staging path when the selected source matches the catalog provider.
Existing owner folders and foreign links stay in place without adoption,
backup replacement, or overwrite. Sync skips those destinations and records
explicit conflicts. Installing the source does not prove that a preserved
owner workflow matches it. Review the conflict before choosing a workflow.

During `sync --pull`, an existing protected owner path withholds the whole
external skills updater before either its `check` or `update` command. In
upstream skills 1.7.4, `check` is an updating alias, so it is not a read-only
probe. Agentbrew reports that the delegate was withheld; it does not claim
those external skills are current. Managed Git/index updates, staging refresh,
and native sync still run.

The read-only guard covers first-pull requests before installation, selected
catalog policies, retained conflicts, and retargeted receipts. Shared paths and
excluded hosts count because the external updater is global. Selected catalog
owners on excluded hosts also enter native conflict protection before broken
link cleanup. A different active source winner does not acquire this catalog
policy by basename alone. When no protected path or retained conflict applies,
the existing delegated update behavior stays in effect.

The pull entrypoint and central update handler strictly read applicable global,
project, explicit, and workspace Agentfiles before updating. A present invalid
or unreadable policy stops the operation with exit status 1. Diagnostics show
only a sanitized reason and file location, never YAML contents or parser
payloads. Missing optional global/project files remain ordinary; a missing
explicit file or failed application of a present policy stops the pull.

A failed first fetch does not discard the request's owner protection. Native
cleanup keeps shared and excluded owner links without adopting a source or
staged receipt, and conflicts survive deselection. Unchanged receipt-managed
creator links also withhold the opaque global updater; managed Git, staging,
and native refresh continue through their own paths.

New links get exact destination-to-source receipts in the existing
manifest-scoped `localSkillLinks`; owner conflicts use `localSkillConflicts`.
Only active-host receipt reconciliation removes an unchanged managed link
when its source is no longer selected. Excluded hosts and deferred
`--no-prune` removals retain their receipts. Owner retargets stay protected,
including broken links, after selection removal and standalone repair.
Protection clears when the owner removes the destination and sync observes it
absent. This is the same lifecycle used by local declared skill folders.

The catalog field defaults to false. Other catalog entries keep the existing
skill-copy migration behavior; this policy does not grant overwrite permission.
Codex's `.system/skill-creator` is left untouched. The Anthropic upstream body,
a host-native creator, and an existing owner's copy are different workflows.
Do not claim semantic equivalence from their shared name.

Static compatibility was checked against public `anthropics/skills` commit
`ca45fc496a3436251f191354091d557da31c15b5`, path
`skills/skill-creator/SKILL.md`: frontmatter declares `name` and `description`,
with no `allowed-tools`, `context`, or `hooks` feature declaration. The normal
feature gate permits this basic skill on Claude Code and Codex. That check
does not prove every body instruction or model task behaves identically.
The installer copies the whole selected skill folder. Its companion `scripts/`,
`agents/`, and `assets/` paths remain relative to the deployed skill link;
scratch fixtures verify representative script, grader, and review-asset bytes.
Synthetic scratch-home tests cover the actual Agentfile, installer, staging,
deployment, conflicts, and receipt lifecycle without running a real workflow.
