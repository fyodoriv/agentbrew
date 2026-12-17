# Agent bloat lint

`agentbrew lint` runs static bloat checks via `src/agent-bloat-lint.ts` (integrated with existing `rules-hygiene.ts` shared-rules checks).

## Prior art

| Source | What we adopted |
|--------|-----------------|
| [agentskills.io/specification](https://agentskills.io/specification) | `description` ≤ 1024 chars |
| audit-skill SK-020..SK-025 (enterprise plugin; progressive-disclosure budgets) | 3500/5000 token soft/hard targets, 500 line warning, progressive disclosure |
| [skill-tools](https://github.com/skill-tools/skill-tools) | ESLint-style spec + quality lint for SKILL.md |
| [sklint](https://github.com/sven1103-agent/sklint) | CI-ready agentskills.io validator |
| [rulix](https://github.com/danielcinome/rulix) | Per-artifact token budgets in `validate` |
| PR #1297 / `rules-hygiene.ts` | Shared-rules section budgets, baseline growth vs `docs/shared-rules.md` |

## Rule table

| Rule id | Surface | Threshold | Severity |
|---------|---------|-----------|----------|
| `skill-description-max` | SKILL.md | description > 1024 chars | error |
| `skill-body-soft` | SKILL.md | body > 3500 tokens | warning |
| `skill-body-hard` | SKILL.md | body > 5000 tokens | warning |
| `skill-lines` | SKILL.md | > 500 lines | warning |
| `skill-rule-cap` | built-in SKILL.md | top-level Rules entries > `SKILL_MAX_RULES` | error |
| `doc-opening-purpose` | root AGENTS.md, README.md | first readable paragraph omits purpose | error |
| `readme-byte-budget` | root README.md | > 128 KiB of UTF-8 | error |
| `skill-no-progressive-disclosure` | SKILL.md | > 5000 tokens, no `references/` | warning |
| `skill-baseline-growth` | built-in skills | > ~200 tokens vs `docs/skill-baselines.json` | error (warn if trim task open) |
| `command-soft` | commands | > 4000 chars | warning |
| `command-hard` | commands | > 8000 chars | error |
| `mdc-file-soft` | `.mdc` | > 8000 bytes | warning |
| `mdc-file-hard` | `.mdc` (always-applied) | > 12000 bytes | error |
| `mdc-broad-glob` | `.mdc` | `**/*`, `**`, `**/*.md`, `**/**` | warning |
| `mdc-always-apply-broad` | `.mdc` | alwaysApply + broad glob | error |

Shared-rules duplicate headings, section token budgets, and **core** growth vs `docs/shared-rules.md` remain in `rules-hygiene.ts` (same `agentbrew lint` run). Baseline growth ignores sync-managed `<!-- rule: -->` and `<!-- agentfile-rules: -->` blocks so recommended catalog installs do not false-positive against the committed core backup.

Start the root guide or README with a purpose statement. Begin with a
phrase such as “Use this guide to”, “This guide shows”, “One CLI that”,
or “Agentbrew syncs”. Follow it with a concrete action or outcome.
The lint checks this wording convention. It skips badges, headings, comments,
and fenced examples.

The README budget counts the whole file, including generated sections. It
allows modest growth from the current README. Move reference material to a
linked doc before raising the ceiling.

In a skill's `## Rules` section, a top-level list item or a `###` subsection
counts as an entry. The cap is 16. Lists under a rule subsection describe that rule. The
check skips nested details, comments, and fenced examples.

## CI

The hosted gate (`.github/workflows/ci.yml`) runs `npm run verify`. It has no separate `agentbrew lint` step, so run `npm run dev -- lint` yourself after you change an agent artifact. The command exits non-zero on any lint **error** (warnings alone do not fail). In CI, repo-owned artifacts are checked (`skill-plugins/dev/*`, `skill-plugins/workflow/*`, `templates/rules/*.mdc`); deployed paths under `~/.config/agentbrew/` are skipped when absent.

## Baselines

- **Shared rules:** `docs/shared-rules.md`
- **Built-in skills:** `docs/skill-baselines.json` (token + line counts, keyed by skill folder name; the lint looks up skills in both `skill-plugins/dev/*` and `skill-plugins/workflow/*`, and a skill with no entry skips the growth check)

Update `docs/skill-baselines.json` in the same PR when intentionally growing a built-in skill. Set `tokens` to the skill's current body size, so the next edit has the full ~200-token margin again. The error message names the skill key and the value to set. The lint reads open trim/context-budget tasks only from a root `TASKS.md`. This repo tracks tasks in GitHub issues, so here the baseline update is the only path, and the message mentions a trim task only in a repo that has a `TASKS.md`.

When you grow the deployed `~/.config/agentbrew/shared-rules.md` on purpose, copy it to `docs/shared-rules.md` and commit it in the same PR. Otherwise trim it. The shared-rules growth error names this fix, and mentions a trim task only in a repo that has a `TASKS.md`.

**Optional delegated validators (not CI gates):** `skill-validator` skill or upstream CLI for frontmatter/spec checks before publishing skills; `agentbrew lint` remains authoritative in CI.

**Optional audit tools:** `scripts/audit-context-tree.sh` wraps Repomix `--token-count-tree`; runtime usage via `bunx ccusage` or `openusage daily --json` (see `context-budget` skill and [`competition/token-usage-tools.md`](competition/token-usage-tools.md)).
