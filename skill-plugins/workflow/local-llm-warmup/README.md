# local-llm-warmup

Production-ready local-LLM stack pattern for opencode + Apple Silicon.

The skill content is in `SKILL.md`. It is opt-in: run
`agentbrew install local-llm-warmup` to deploy it. The companion **dotfiles**
repo ships the actual scripts and LaunchAgent templates that implement
this pattern; this skill is the agent-readable description of how the
two repos compose to deliver a reboot-ready local-AI machine.

## What this skill teaches an agent

- How to detect Apple Silicon hardware and pick a memory-matched model
  (Qwen3:14B for 32 GB; Qwen3-Coder:30B MoE for 64 GB; etc.)
- One engine, Ollama, and when in-process MLX is not a second engine
- The opencode.json template that survives cold-start, multi-turn
  agentic loops, and reboot — with the **specific anti-patterns to avoid**
  (no aliases, no `agent.tools` override, no `compaction`/`experimental`
  blocks)
- Two warmup patterns: launchd (default) and interactive-shell-starter
  (Endpoint-Security workaround)
- How to wire the persistent `opencode serve` daemon + `oc` alias for
  fast TUI sessions

## Companion implementations

- **dotfiles repo** — ships `bin/ollama-warmup`, `bin/local-ai-readiness-check`,
  `modules/local-ai/doctor.sh`, three `launchagents/com.dotfiles.*.plist.tmpl`
  files, and the `home/zshrc.ai-tools` shell hooks. See `docs/local-llm-stack.md`
  in dotfiles for the operating manual.

## Anti-pattern list (the load-bearing part)

The anti-pattern list at the bottom of `SKILL.md` is the most
load-bearing part for an agent picking up the work. Each item is a
verified failure mode that wasted hours when first encountered.
