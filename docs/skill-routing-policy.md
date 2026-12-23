# Skill Routing Policy

> Where a new rule or skill goes. Read this before you add a rule longer than
> 5 lines to an instruction file.

[Rule ownership](rule-ownership.md) is the one table of rule homes and of what
loads when. In short:

- `templates/AGENTS.md` is the bootstrap that every agent loads.
- `~/.config/agentbrew/shared-rules.md` holds the user's own global rules.
- `docs/shared-rules.md` is shared detail that loads on demand.
- A workflow is a skill. A new one goes to its source repo or to
  `skill-plugins/workflow/` (rule 8a in [editing rules](editing-rules.md)).

## Route a new rule

The first "yes" is the home.

1. Does a lint or hook enforce it? Keep one line that names the check, and
   delete the prose copy once a new hook has been stable (the ratchet).
2. Does every agent need it in every session? `templates/AGENTS.md` for all
   users, `~/.config/agentbrew/shared-rules.md` for one user. Keep it short and
   put the detail in an on-demand file.
3. Is it a workflow that recurs across repos? A skill, as above.
4. Is it one team's stack or product? That team's skill repo, registered as a
   skill source.
5. Is it one tool's release or dashboard? That tool's `.agents/skills/` folder.
6. Is it one repository's? That repo's `AGENTS.md` or `.agents/skills/`.
7. Is it for a file pattern? A per-file `.mdc` rule with `globs:`.
8. None of these? It is documentation, not a rule.

## Before you create a new skill: GREP

agentbrew's vision is **curator, not host** — it references skills that live
in source repos, never duplicates them. Before authoring a new skill, search
EVERY source for existing coverage:

```bash
# 1. Skills in your agentbrew checkout
ls skill-plugins/*/ | grep -i <topic>

# 2. Registered skill sources
agentbrew catalog --sources list

# 3. Installed skills
grep -Ril <topic> ~/.agents/skills/

# 4. The catalog (sources you can install)
agentbrew catalog | grep -i <topic>
```

If a skill already covers the topic, **extend it** with a new section rather
than creating a sibling. Fragmenting topics across multiple skills makes the
agent's lazy-loading less effective (it may load only one of three relevant
skills and miss the others).

The exception: when the new content is genuinely orthogonal to the existing
skill (e.g. an existing `jira` skill is about CREATING tickets, and the new
content is about AUDITING tickets — those are different enough). When in
doubt, default to extending.

## Anti-patterns

These are the most common ways shared-rules.md gets bloated. Each one has a
fix.

### 1. Copy-pasted template content

**Symptom**: Your `shared-rules.md` repeats rules that already exist in
agentbrew's `templates/AGENTS.md` (Git Safety, Commit Format).
**Cost**: ~250 tokens per duplicate section.
**Fix**: Delete the copy; let the template handle it. Add only project-specific elaborations.

### 2. Inline examples for every rule

**Symptom**: Each rule has 5–10 concrete examples enumerated inline.
**Cost**: 50–80% of the rule's tokens go to examples that an agent could
generate itself from the rule.
**Fix**: Keep one canonical example. Link to a `docs/<rule>-examples.md` for the rest.

### 3. The same rule restated in three sections

**Symptom**: "Never use `git reset --hard`" appears under Git Safety, Multi-Agent
Coordination, AND Before Every Commit.
**Cost**: 3× the tokens; risks divergence over time.
**Fix**: State once, cross-reference from other sections.

### 4. Skill descriptions inlined in shared-rules

**Symptom**: Each installed skill gets a 10-line description in shared-rules.md.
**Cost**: 40 skills × 10 lines = 400 lines (~9k tokens).
**Fix**: Use categories (`development workflow skills installed;
8 for review; 6 for planning`). agentbrew's `compressSkillsListing()` does this
automatically on deploy.

### 5. Language- or file-specific rules inlined

**Symptom**: "When working on TypeScript, use strict typing" lives in
shared-rules.md and loads even when the user is editing Markdown.
**Cost**: Variable, but compounds across every TypeScript / React / test
section.
**Fix**: Move to per-file rules in `~/.config/agentbrew/rules/<name>.md` with
`globs:` frontmatter. Agents with a per-file rules directory load
these only when editing matching files.

### 6. Treating shared-rules as a knowledge base

**Symptom**: Multi-paragraph explanations of architecture, system design,
historical context.
**Cost**: Knowledge belongs in docs, not rules. Rules should be imperative
("Do this" / "Never do that"). Bloats context with non-actionable prose.
**Fix**: Move to `ARCHITECTURE.md` (project) or `docs/<topic>.md`. Replace with
a one-line pointer.

### 7. One-off context inlined as a rule

**Symptom**: "When deploying to the [specific service] dashboard, click X then
Y" lives in shared-rules.md as a "rule".
**Cost**: This is a runbook, not a rule. It only applies in one workflow,
maybe once a month.
**Fix**: Move to a skill in the tool's `.agents/skills/` folder. Lazy-load
when the user actually deploys that service.

### 8. Conditional or temporary rules without expiration

**Symptom**: "Until version 2.x ships, do X" rules that stay long after 2.x
shipped.
**Cost**: Adds cognitive load and stale guidance.
**Fix**: Set a calendar date or PR number for expiry, and file a GitHub issue
to remove the rule after the trigger.

## Concrete example: trimming a bloated shared-rules.md

Suppose `shared-rules.md` is currently 47k tokens (~2,000 lines). A typical
trim ratio:

```
Before (47k tokens, ~2,000 lines)
├── Universal IRON LAWs                        ~3,500 tokens  → keep inline
├── Workflow skills (Jira, GDoc, PR review)   ~12,000 tokens  → move to agentbrew skills
├── Product/team-specific (product X, framework X)~8,000 tokens   → move to <team>-skills repo
├── Tool-specific (dashboard X, deploy Y)     ~6,000 tokens   → move to tool's skill folder
├── Language/file-pattern triggered            ~4,000 tokens  → move to ~/.config/agentbrew/rules/
├── Copy-pasted template duplicates            ~3,000 tokens  → delete (template covers it)
├── Inline examples + restatements             ~6,000 tokens  → compress / dedupe
└── Skills listing enumeration                 ~4,500 tokens  → category-counts via compressSkillsListing()

After (~3,500 tokens, ~150 lines)
```

That's an 92% reduction. The rules are still ALL available — they're now loaded
on-demand when the agent recognizes the relevant topic, rather than burning
context every session.

## Web development sources

Install `modern-web-guidance` for decisions about browser APIs, HTML, CSS,
client-side JavaScript, and Manifest V3. The Agentbrew skill routes to
Chrome's pinned release and the project's browser support policy.

| Work | Source |
| --- | --- |
| Choose a visual direction | Hallmark |
| Use a shadcn component | shadcn |
| Implement a browser feature or fallback | Modern Web Guidance |
| Update existing design tokens | The project's design system. Use effective-ui-design for requested defaults when the project lacks them. |
| Run one live page audit | web-quality-audit |
| Run a broader quality review, or a whole-site usefulness audit | ui-ux-rankings |
| Decide framework architecture | The appropriate framework skill |

The frontend-kit includes one implementation guide and one broad quality
review. It pairs Playwright tests with the existing Chrome DevTools MCP
for live browser diagnostics. Modern Web Guidance replaces the older
web-design-guidelines checklist in the catalog. A named install leaves an existing same-name
copy in catalog staging or project storage untouched, including links.
Agent deployment also preserves copies from other sources. The catalog
points optional creative and live audit tools back to the selected routes.

## When you DO need to extend shared-rules.md

These additions are legitimately always-on:

- New universal safety rule (e.g. a new git footgun discovered).
- New universal verification gate (e.g. a new lint that must run every commit).
- New public-impersonation surface to ban.
- New always-required PR-body field.

Even then, prefer **one new line that points at a skill** to a multi-paragraph
section. The shared-rules.md should be skimmable in 60 seconds.

## Why "update rules first"

This document IS the rule. Before moving content out of an existing
shared-rules.md, the routing policy must be codified so:

1. Future agents (and yourself in a different session) can replay the
   decision.
2. The decision is reviewable — there's a written-down "why" for every move.
3. New rules that arrive in the future get routed correctly the first time
   instead of accumulating in shared-rules.md.
