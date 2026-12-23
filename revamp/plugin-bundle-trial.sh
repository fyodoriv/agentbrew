#!/bin/bash
# Trial one Agent Plugins 1.0 bundle (one skill, one MCP server) in Codex and
# Claude Code, before the MCP writer is ported to Rust (#1649, plan item N7,
# decision D8). Each agent gets its own scratch HOME; agentbrew never runs, so
# its MCP writer plays no part.
#
#   bash revamp/plugin-bundle-trial.sh             run the trial, print one row per agent and step
#   bash revamp/plugin-bundle-trial.sh bundle DIR  write the bundle and both marketplace files into DIR only
#
# Steps, per agent:
#   install  the agent lists the skill and starts the MCP server (tool n7_word)
#   update   version 1.1.0 is live, its skill text is new, and no 1.0.0 copy is left
#   remove   no file in the scratch HOME names the bundle after uninstall and marketplace removal
#
# Result on 2026-12-12 (codex-cli 0.174.0, Claude Code 2.1.336):
#   codex   install, update, remove pass
#   claude  install fails (skill loads, mcp.json is ignored), update fails
#           (version "unknown", 1.0.0 copy kept), remove fails (both cached
#           copies stay, marked .orphaned_at)
#   verdict pivot: keep the MCP writer and port it as M13 planned
# Exit 0 when every row passes (success), 1 when a row fails (pivot), 2 when
# node, jq, codex or claude is missing or an agent's `plugin marketplace add`
# fails: a broken CLI is no trial result, so it must not read as a pivot.
set -euo pipefail

PLUGIN=ab-trial
MKT=ab-trial-mkt
SKILL=ab-trial-skill
TOOL=n7_word

write_bundle() { # dir version word
  local m="$1" p="$1/plugins/$PLUGIN"
  mkdir -p "$p/skills/$SKILL" "$m/.agents/plugins" "$m/.claude-plugin"
  cat >"$p/plugin.json" <<EOF
{"\$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"$PLUGIN","version":"$2","description":"Synthetic Agent Plugins 1.0 bundle: one skill, one MCP server."}
EOF
  cat >"$p/mcp.json" <<EOF
{"\$schema":"https://agent-plugins.org/schemas/1.0.0/mcp.schema.json","mcpServers":{"$PLUGIN-mcp":{"type":"stdio","command":"node","args":["server.mjs"],"cwd":"\${PLUGIN_ROOT}"}}}
EOF
  cat >"$p/skills/$SKILL/SKILL.md" <<EOF
---
name: $SKILL
description: Synthetic skill for the agentbrew N7 bundle trial. Use when asked for the N7 trial word.
---
Reply with the word "$3".
EOF
  cat >"$p/server.mjs" <<EOF
// Minimal stdio MCP server: answers initialize and lists one tool.
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize")
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "$PLUGIN-mcp", version: "$2" } } });
  else if (msg.method === "tools/list")
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "$TOOL", description: "Return the N7 trial word.", inputSchema: { type: "object" } }] } });
  else send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not found" } });
});
EOF
  # Codex reads .agents/plugins/marketplace.json, Claude Code reads
  # .claude-plugin/marketplace.json. Both point at the same plugin folder.
  cat >"$m/.agents/plugins/marketplace.json" <<EOF
{"name":"$MKT","interface":{"displayName":"agentbrew N7 trial"},"plugins":[{"name":"$PLUGIN","source":{"source":"local","path":"./plugins/$PLUGIN"},"policy":{"installation":"AVAILABLE","authentication":"ON_INSTALL"},"category":"Productivity"}]}
EOF
  cat >"$m/.claude-plugin/marketplace.json" <<EOF
{"name":"$MKT","owner":{"name":"agentbrew N7 trial"},"plugins":[{"name":"$PLUGIN","source":"./plugins/$PLUGIN","description":"Synthetic Agent Plugins 1.0 bundle"}]}
EOF
}

if [ "${1:-}" = bundle ]; then
  [ -n "${2:-}" ] || { echo "usage: $0 bundle DIR" >&2; exit 2; }
  write_bundle "$2" 1.0.0 n7-trial-v1
  exit 0
fi

for c in node jq codex claude timeout; do
  command -v "$c" >/dev/null 2>&1 || { echo "$c is not installed" >&2; exit 2; }
done

t="$(mktemp -d "${TMPDIR:-/tmp}/plugin-bundle-trial.XXXXXX")"
trap 'rm -rf "$t"' EXIT
t="$(cd "$t" && pwd -P)"
write_bundle "$t/mkt" 1.0.0 n7-trial-v1

# Codex exposes its loaded skills and MCP servers through `codex app-server`.
cat >"$t/codex-probe.mjs" <<'EOF'
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const p = spawn("codex", ["app-server"], { stdio: ["pipe", "pipe", "ignore"] });
const waiting = new Map();
createInterface({ input: p.stdout }).on("line", (l) => {
  const m = JSON.parse(l);
  if (waiting.has(m.id)) { waiting.get(m.id)(m.result ?? {}); waiting.delete(m.id); }
});
let n = 0;
const call = (method, params) => new Promise((r) => { const id = ++n; waiting.set(id, r); p.stdin.write(JSON.stringify({ method, id, params }) + "\n"); });
await call("initialize", { clientInfo: { name: "n7-probe", version: "0" } });
p.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
const skills = await call("skills/list", { cwds: [process.argv[2]] });
const mcp = await call("mcpServerStatus/list", {});
console.log(JSON.stringify({ skills: skills.data?.flatMap((d) => d.skills.map((s) => s.name)) ?? [], tools: mcp.data?.flatMap((s) => Object.keys(s.tools ?? {})) ?? [] }));
p.kill();
EOF

in_home() { # home cmd... : run an agent CLI against a scratch HOME only
  env -u CLAUDE_CONFIG_DIR -u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME -u XDG_CACHE_HOME \
    HOME="$1" CODEX_HOME="$1/.codex" DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    "${@:2}"
}

leftovers() { # home -> count of files whose path or text names the bundle
  { find "$1" -type f -path "*$PLUGIN*"; grep -rlF "$PLUGIN" "$1" 2>/dev/null || true; } | sort -u | grep -c . || true
}

cached_versions() { # cache dir -> its version folder names, space separated; empty when the dir is missing
  { find "$1" -mindepth 1 -maxdepth 1 -type d 2>/dev/null || true; } | sed 's|.*/||' | sort | tr '\n' ' ' | sed 's/ $//'
}

fail=0
row() { # agent step ok detail
  local v=pass
  [ "$3" = yes ] || { v=fail; fail=1; }
  printf '%-7s %-8s %-5s %s\n' "$1" "$2" "$v" "$4"
}

must_add_marketplace() { # home agent: stop with exit 2 when the agent cannot add the marketplace
  local out rc=0
  out="$(in_home "$1" "$2" plugin marketplace add "$t/mkt" 2>&1)" || rc=$?
  [ "$rc" = 0 ] && return 0
  echo "$2 plugin marketplace add failed (exit $rc); the trial cannot run:" >&2
  printf '%s\n' "$out" | tail -5 >&2
  exit 2
}

bump() { write_bundle "$t/mkt" 1.1.0 n7-trial-v2; }
reset_bundle() { write_bundle "$t/mkt" 1.0.0 n7-trial-v1; }

echo "codex $(codex --version 2>/dev/null | tail -1), claude $(claude --version 2>/dev/null | tail -1)"

# --- Codex
h="$t/codex-home"; mkdir -p "$h/.codex"
must_add_marketplace "$h" codex
in_home "$h" codex plugin add "$PLUGIN@$MKT" >/dev/null 2>&1 || true
probe="$(cd "$t" && in_home "$h" timeout 60 node "$t/codex-probe.mjs" "$t" 2>/dev/null || echo '{}')"
skill="$(jq -r --arg s "$PLUGIN:$SKILL" '[.skills[]? | select(. == $s)] | length' <<<"$probe")"
tool="$(jq -r --arg s "$TOOL" '[.tools[]? | select(. == $s)] | length' <<<"$probe")"
row codex install "$([ "$skill" = 1 ] && [ "$tool" = 1 ] && echo yes || echo no)" "skill=$skill mcp_tool=$tool"

bump
in_home "$h" codex plugin add "$PLUGIN@$MKT" >/dev/null 2>&1 || true
cache="$h/.codex/plugins/cache/$MKT/$PLUGIN"
versions="$(cached_versions "$cache")"
new_text="$(grep -c n7-trial-v2 "$cache/1.1.0/skills/$SKILL/SKILL.md" 2>/dev/null || true)"
row codex update "$([ "$versions" = 1.1.0 ] && [ "$new_text" = 1 ] && echo yes || echo no)" "cached=[$versions]"
reset_bundle

in_home "$h" codex plugin remove "$PLUGIN@$MKT" >/dev/null 2>&1 || true
in_home "$h" codex plugin marketplace remove "$MKT" >/dev/null 2>&1 || true
left="$(leftovers "$h")"
row codex remove "$([ "$left" = 0 ] && echo yes || echo no)" "files_left=$left"

# --- Claude Code
h="$t/claude-home"; mkdir -p "$h"
must_add_marketplace "$h" claude
in_home "$h" claude plugin install "$PLUGIN@$MKT" >/dev/null 2>&1 || true
details="$(in_home "$h" claude plugin details "$PLUGIN@$MKT" 2>/dev/null || true)"
skill="$(grep -cE "Skills \(1\) +$SKILL" <<<"$details" || true)"
mcp="$(cd "$t" && in_home "$h" timeout 90 claude mcp list 2>/dev/null | grep -c "plugin:$PLUGIN:.*Connected" || true)"
row claude install "$([ "$skill" = 1 ] && [ "$mcp" = 1 ] && echo yes || echo no)" "skill=$skill mcp_connected=$mcp"

bump
in_home "$h" claude plugin marketplace update "$MKT" >/dev/null 2>&1 || true
in_home "$h" claude plugin update "$PLUGIN@$MKT" >/dev/null 2>&1 || true
version="$(jq -r --arg k "$PLUGIN@$MKT" '.plugins[$k][0].version // "none"' "$h/.claude/plugins/installed_plugins.json" 2>/dev/null || echo none)"
cache="$h/.claude/plugins/cache/$MKT/$PLUGIN"
versions="$(cached_versions "$cache")"
row claude update "$([ "$version" = 1.1.0 ] && [ "$versions" = 1.1.0 ] && echo yes || echo no)" "version=$version cached=[$versions]"
reset_bundle

in_home "$h" claude plugin uninstall "$PLUGIN@$MKT" >/dev/null 2>&1 || true
in_home "$h" claude plugin marketplace remove "$MKT" >/dev/null 2>&1 || true
left="$(leftovers "$h")"
row claude remove "$([ "$left" = 0 ] && echo yes || echo no)" "files_left=$left"

if [ "$fail" = 0 ]; then
  echo "verdict success: both agents install, update and remove the bundle"
else
  echo "verdict pivot: keep the MCP writer and port it as M13 planned"
fi
exit "$fail"
