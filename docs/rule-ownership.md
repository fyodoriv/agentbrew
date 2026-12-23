# Rule ownership

Each agent rule has one owner file. Other places link to the owner; they never
copy the rule. Copies drift, and drifted copies become conflicts.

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

## Hook enforcement

When a hook takes over a rule, keep one line in the always-loaded source
that names the hook. Use the hook message for the instructions it enforces.
Keep requirements the hook cannot check, including rules that apply on an
agent where the hook is unavailable or off. Check the owner's dotfiles
rule layer for duplicates when the hook also covers that workflow.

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
| `rule-retired-name` | A retired tool (Windsurf, Devin, minsky) is named in a sentence that does not say it was removed or archived. | Delete the rule or say it is history. |
| `rule-byte-budget` | The global instructions file is over 8 KiB (8,192 bytes), or a repo `AGENTS.md` over 16,000 bytes. | Move detail into a skill or an on-demand file. |
| `rule-personal-drift` | The hand-kept text outside the agentbrew markers differs between the canonical file and a separate agent copy. | Copy the canonical text into the copy. |

CI runs the same check on the public sources (`templates/AGENTS.md`, this
repo's `AGENTS.md`, and the recommended catalog rules) in
`src/rules-conflict-lint.repo.test.ts`.

The check cannot see two rules that contradict each other in different words.
When you find one, keep the newer or more specific rule, delete the other, and
add a topic to `DEFAULT_TOPICS` in `src/rules-conflict-lint.ts` so the topic
keeps one owner.
