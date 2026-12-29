import { parse } from "@iarna/toml";
import { parseTOML } from "toml-eslint-parser";

export const CODEX_CORE_SKILLS = ["load-project-context", "task-command-center", "context-budget", "wrap-up"];
export const FINDER = "agentbrew-find-skill";
// Agentbrew sync policy, 2026-12-29 (planCodexBudget), not a Codex limit.
// https://learn.chatgpt.com/docs/build-skills#context-budget-for-the-initial-skill-list
// Codex uses 2% of known context, otherwise 8,000 characters. See status.ts.
export const CHARACTER_LIMIT = 12000;

export interface CodexSkill {
  name: string;
  path: string;
  description: string;
  enabled: boolean;
  scope: string;
  pluginId?: string | null;
}

interface Settings {
  features?: { omit_skill_descriptions?: boolean };
  skills?: { config?: { path?: string; enabled?: boolean }[] };
}

// Only reclaim complete generated tables. An edited table becomes owner configuration.
export function previousSettings(text: string) {
  const owned = new Set<string>();
  const comments = new Set(parseTOML(text).comments.map((c) => c.range[0]));
  const clean = text.replace(
    /^# agentbrew skill: ".*"\r?\n# original path: (".*")\r?\n\[\[skills\.config\]\]\r?\npath = (".*")\r?\nenabled = false\r?\n/gm,
    (block, originalPath, path, offset) => {
      if (originalPath !== path || !comments.has(offset)) return block;
      owned.add(JSON.parse(path));
      return "";
    },
  );
  return { clean, owned };
}

function showDescriptions(text: string, settings: Settings, eol: string) {
  if (settings.features?.omit_skill_descriptions !== undefined) return text;
  const line = "omit_skill_descriptions = false # agentbrew skill descriptions";
  const entries = parseTOML(text).body[0].body;
  const table = entries.find(
    (t) => t.type === "TOMLTable" && t.resolvedKey.length === 1 && t.resolvedKey[0] === "features",
  );
  if (!table) {
    if (settings.features) {
      // Dotted keys belong before the first table, after any opening lines.
      const firstTable = entries.find((entry) => entry.type === "TOMLTable");
      const at = firstTable ? text.lastIndexOf("\n", firstTable.range[0]) + 1 : text.length;
      const prefix = text.slice(0, at);
      const gap = prefix.endsWith("\n") ? "" : eol;
      return `${prefix}${gap}features.${line}${eol}${text.slice(at)}`;
    }
    const gap = text && !text.endsWith("\n") ? eol : "";
    return `${text}${gap}[features]${eol}${line}${eol}`;
  }
  const end = text.indexOf("\n", table.range[1]);
  if (end < 0) return text + eol + line + eol;
  return text.slice(0, end + 1) + line + eol + text.slice(end + 1);
}

export function planCodexBudget(original: string, inventory: CodexSkill[], pins: readonly string[]) {
  const { clean, owned } = previousSettings(original);
  const settings = parse(clean) as Settings;
  const manual = new Set(settings.skills?.config?.map((s) => s.path));
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  let text = showDescriptions(clean, settings, eol);
  const order = [...new Set([...pins, ...CODEX_CORE_SKILLS])];
  const fixed = (s: CodexSkill) => manual.has(s.path) || s.scope === "system" || s.name === FINDER;
  function rank(s: CodexSkill) {
    if (fixed(s)) return -1;
    const index = order.indexOf(s.name);
    return index < 0 ? order.length : index;
  }
  const skills = inventory
    .filter((s) => s.enabled || (owned.has(s.path) && !manual.has(s.path)))
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  // Reserve space for the finder, headings and path aliases before first discovery.
  let remaining = CHARACTER_LIMIT - 1024;
  const names = new Set<string>();
  const hidden: string[] = [];
  let plugins = 0;
  for (const skill of skills) {
    if (skill.name === FINDER) continue;
    const size = skill.name.length + skill.description.length + skill.path.length + 32;
    if (fixed(skill) || (!names.has(skill.name) && names.size < 23 && size <= remaining)) {
      names.add(skill.name);
      remaining -= size;
      continue;
    }
    if (text && !text.endsWith("\n")) text += eol;
    text += [
      `# agentbrew skill: ${JSON.stringify(skill.name)}`,
      `# original path: ${JSON.stringify(skill.path)}`,
      "[[skills.config]]",
      `path = ${JSON.stringify(skill.path)}`,
      "enabled = false",
      "",
    ].join(eol);
    hidden.push(skill.path);
    if (skill.pluginId) plugins++;
  }
  // Reject incompatible inline tables and invalid edits before writing.
  parse(text);
  return { text, hidden, plugins, conflict: remaining < 0 || settings.features?.omit_skill_descriptions === true };
}
