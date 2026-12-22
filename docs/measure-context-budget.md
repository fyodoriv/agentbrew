# Measuring context budget

Run:

```bash
agentbrew measure context
agentbrew lint
```

Artifacts:

- `~/.config/agentbrew/metrics/latest.json` — `static.projectedDeployedTokens`, `static.softTokenHeadroom`
- Dated snapshots under `~/.config/agentbrew/metrics/context-budget-*.json`

With `--json`, stdout holds only the snapshot, even before `agentbrew init`.
In a home with no state, the "not initialized" hint goes to stderr and the
inventory counts are 0.

Shared-rules committed baseline for growth lint: `docs/shared-rules.md` in this repo.
Built-in skill baselines: `docs/skill-baselines.json`. Rule ids and thresholds: `docs/agent-bloat-lint.md`.

**Optional runtime tools** (graceful skip when not installed): `bunx ccusage claude daily --json`, `openusage daily --json --since $(date +%F)`. See [`docs/competition/token-usage-tools.md`](competition/token-usage-tools.md).

## Troubleshooting: `claude -p` says the prompt is too long

A headless `claude -p` call can fail with "Prompt is too long" when `~/.claude`
is heavy. Every installed skill description, rule, command, and MCP server
instruction counts toward the first prompt, even for a one-line request.

1. Run `agentbrew measure context` and read `static.projectedDeployedTokens`.
2. Run `agentbrew lint` and trim the skills or rules it flags.
3. For one unattended call, use a scratch `HOME` or a minimal settings file so
   the call loads only what it needs.

## Diagnose the Codex combined-instructions warning

Run this from the same working directory and with the same `CODEX_HOME` as
the Codex session. The default Codex home is `~/.codex`.

```bash
agentbrew measure context --quick --dry-run --json
```

1. Check `codex.project`. It shows the UTF-8 bytes in each selected project
   file and how many bytes fit under `project_doc_max_bytes`. Check
   `AGENTS.override.md`, `AGENTS.md`, and the configured fallback names from
   the project root through the working directory. If `overLimit` is true,
   trim those files or review the limit in `codex.configFile` (32 KiB by default).
2. Check `codex.global` and `codex.combined`. The combined lower bound includes
   the local Codex home instruction file, project bytes that fit, and separators.
   If only the combined count is above the limit, review the global
   `AGENTS.override.md` or `AGENTS.md` and the host's thread instructions.
   If the visible bytes fit, `combined.status` is `unknown` because host thread
   instructions can still raise the total.
3. Use Codex's warning for the live session total. The report estimates one
   local workspace using Codex home settings. Host profiles, trust, config
   overrides, and additional workspaces can change the live count. The Codex
   block contains paths and byte counts only. If Agentbrew cannot read or
   parse the inputs, it omits the block.

See the [Codex file loader](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/src/agents_md.rs)
and the [combined warning check](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/src/agents_md_manager.rs).

## Compare a Codex rules change before deployment

Record the installed byte counts first. Then render the candidate template
into a scratch copy with the same merge used by instruction sync. Keep the
same owner additions, managed rules, and repo guide in both copies. Only
change the template when measuring how much space the source edit saves.

To check skill visibility, run `codex debug prompt-input` offline in a
scratch home with the same installed model context window and local skill
inventory. Compare the number of entries under `### Available skills` with
a scratch control at a larger window. If raising the window adds entries,
report the difference as skills omitted from the smaller render. Keep the
raw prompt private because it includes local rules. Report counts and
settings, and state whether the probe includes remote plugins or host
thread instructions.
