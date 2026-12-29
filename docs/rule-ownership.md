# Rule ownership

Each agent rule has one owner file. Other places link to the owner; they never
copy the rule. Copies drift, and drifted copies become conflicts.

Sync strips the framing bars from labels such as `── Goals ──` in deployed
rules. The source keeps its formatting.

Keep built-in skill descriptions within 250 characters. State the action
and when to use it in the first 100 characters. Put triggers and
exclusions in the description and the procedure in the skill body.

## Where each kind of rule lives

| Kind of rule | Owner | Loaded |
|---|---|---|
| Bootstrap every agent needs | agentbrew `templates/AGENTS.md` | always |
| Shared detail the bootstrap points at | agentbrew `docs/shared-rules.md` | on demand (link) |
| A user's global rules | `~/.config/agentbrew/shared-rules.md` (head) and the Agentfile `rules:` text | always |
| A user's long personal workflow | `~/.config/agentbrew/owner-rules/*.md`, one short pointer line in the always-loaded file | on demand |
| A catalog rule | `src/catalog.yaml` `rules:` | always, once installed |
| Rules for one repo | that repo's `AGENTS.md` (`CLAUDE.md` links to it) | in that repo |
| Rules for file patterns | per-file `.mdc` rules | when a matching file is open |
| Recurring workflows | skills | when the skill loads |
| Facts (who, what, when) | memory | when recalled |

Memory holds facts, not rules. A rule found in memory moves to its owner.

The template keeps short forms to stay within its 8 KiB budget. Their
exceptions live in `docs/shared-rules.md`: the owner's style lock in
**## Communication** and the default-browser choice in
**## Browser and web UI work**.

## Rules a section already states

Some catalog rules only point at a shared-rules section. Each one names that
section and words for each part of the rule (`coveredBy` in `src/catalog.yaml`). Sync and drift
checks leave the rule out of agent files when all of these are true:

- `shared-rules.md` has the `## <section>` heading, and the section holds all the words.
- The rule block still holds the catalog text, with no lines of your own after it.

`shared-rules.md` itself does not change. The rule returns when the section goes.

## Byte budgets

- Shipped defaults (template plus recommended rules): 8 KiB, checked in CI.
- On your machine, `agentbrew lint` checks each whole deployed file. It fails
  above 21,370 bytes. It warns above 8,192 bytes, which stays the long-term goal.
- It also counts only what agentbrew writes: the template block and catalog rule
  blocks. That limit is 12 KiB. A default install fits with room for some opt-in
  rules. All opt-in rules together do not fit: lint then fails, so you choose
  which to keep. Your own rules, personal text and `agentfile-rules` blocks do
  not count toward this limit.
- A file gets one `rule-byte-budget` result, however many agents read it. The
  result names the file that owns each part and the largest sections. To shrink
  the file, move a rule into an on-demand file or a skill, leave a one-line
  pointer, and run `agentbrew sync`.
  `agentbrew lint` prints the bytes per writer for each deployed file, pass or
  fail: template, catalog rules, owner rules, each overlay block, personal text.
- The separate 40,000 character budget covers the template and shared rules,
  not personal text outside the agentbrew markers.

## Hook enforcement

When a hook enforces a rule by default on every agent that loads it, keep
one line in the always-loaded source that names the hook. Keep the written
instruction if the hook is optional, is unavailable on an agent, or checks
only part of the rule. Check the owner's dotfiles rule layer for duplicates
when the hook also covers that workflow.

After changing rule sources, compare the generated Claude instructions
before and after sync. Run `agentbrew status` to check for drift. Use
[hook decisions](hook-protocol.md#decision-log) to compare
violations over equal windows. An inactive hook has no measurement.

## The check

`agentbrew lint` runs the rule-ownership check on the deployed global
instructions (`~/.config/agentbrew/AGENTS.md`), on every separate agent copy of
it (such as `~/.claude/CLAUDE.md`), and on `AGENTS.md` in the current folder.
`agentbrew lint --rules-only` runs only this check. It fails on:

| Finding | Meaning | Fix |
|---|---|---|
| `rule-duplicate` | A sentence of 10+ words appears twice, exactly or nearly (word overlap at least 85%). | Keep the owner's copy; replace the other with a link. |
| `rule-topic-owner` | A one-owner topic (memory protocol, task budget, plan preamble, attribution footer, iteration cache, standing PR approval) appears in two sections. | Keep one section; link from the other. |
| `rule-missing-path` | A repo path (`docs/…`, `scripts/…`) or an agentbrew GitHub link names a file that does not exist. The deployed file checks `~/` paths outside the shared bootstrap block. That block can name optional agents and settings absent on a fresh install. | Fix the path or delete the stale rule. |
| `rule-missing-anchor` | A link anchor, or a pointer such as shared-rules **## Task queues**, names a heading that does not exist. | Point at a real heading. |
| `rule-retired-name` | A retired tool (Windsurf, Devin, minsky) is named in a sentence that does not say it was removed or archived. | Delete the rule or use `removed`, `retired`, `archived`, `frozen`, `deprecated` or `history` in the same sentence. |
| `rule-byte-budget` | A global instructions file is over 21,370 bytes, or agentbrew's own text in it is over 12 KiB (12,288 bytes), or a repo `AGENTS.md` is over 16,000 bytes. A global file over 8,192 bytes is a warning. | Move detail into a skill or an on-demand file. |
| `rule-personal-drift` | The hand-kept text outside the agentbrew markers differs between the canonical file and a separate agent copy. | Copy the canonical text into the copy. |

CI runs the same check on the public sources (`templates/AGENTS.md`, this
repo's `AGENTS.md`, and the recommended catalog rules) in
`src/rules-conflict-lint.repo.test.ts`.

The check cannot see two rules that contradict each other in different words.
When you find one, keep the newer or more specific rule, delete the other, and
add a topic to `DEFAULT_TOPICS` in `src/rules-conflict-lint.ts` so the topic
keeps one owner.

## Pin local rules and find retired commands

Run `agentbrew lint` or `agentbrew lint --rules-only` from the repository
root. Both look for `.agentbrew-lint.json` only in the current directory.
They skip parent directories. Without the file, neither command prints
additional output.

```json
{
  "pins": [
    { "file": "shared-rules", "sentence": "Add a CLI verb only when it helps." },
    { "file": "skills/example/SKILL.md", "sentence": "Check the result." }
  ],
  "retiredCommands": ["example old"]
}
```

Use `shared-rules` for the local shared rules or a relative path inside
the repository for a rule or skill. Copy the exact text, including case
and punctuation. A missing file or sentence fails lint. Keep private pins
out of version control and public logs. Either list can be omitted.

For retired commands, install ripgrep (`rg`). Use command words separated
by spaces, without options. Lint reports matching file names and line
numbers with the exact search to rerun. Save that output with the
retirement review. The search includes hidden files, respects ignore
rules and skips Git metadata, `CHANGELOG.md` and the list itself. Check matches in prose
and examples too. A match or a failed search fails lint.
