/**
 * `contributes.enableRules` (#826): a plugin turns on opt-in rules of the
 * core. The rule text stays in the catalog, so an overlay keeps no copy. The
 * rules are served with the plugin's own rules, in its repos only, and nothing
 * is written to `shared-rules.md`, so removing the plugin removes them.
 */
import { existsSync, readFileSync } from "node:fs";
import {
  applyRuleTemplate,
  hasTemplateVars,
  resolveTemplateVars,
  type TemplateVars,
} from "../catalog/rule-template.js";
import { type CatalogRule, loadCatalog } from "../catalog/types.js";
import { SHARED_RULES_PATH } from "../paths.js";
import { expandHome } from "../utils.js";
import type { PluginManifest } from "./manifest.js";

/** The core rule names a plugin turns on. */
export function enabledRuleNames(manifest: PluginManifest): string[] {
  const names = manifest.contributes?.enableRules;
  return Array.isArray(names) ? names.map(String) : [];
}

function coreRules(): Map<string, CatalogRule> {
  return new Map(loadCatalog().rules.map((rule) => [rule.name, rule]));
}

function unknownMessage(plugin: string, rule: string): string {
  return `plugin ${plugin} names unknown core rule "${rule}"; this agentbrew ignores it`;
}

/** One warning per name that this core's catalog does not have. */
export function unknownRuleWarnings(manifest: PluginManifest): string[] {
  const names = enabledRuleNames(manifest);
  if (names.length === 0) return [];
  const known = coreRules();
  return names.filter((name) => !known.has(name)).map((name) => unknownMessage(manifest.name, name));
}

/** True for a rule that `shared-rules.md` already deploys to every repo. */
function installedCheck(): (name: string) => boolean {
  const path = expandHome(SHARED_RULES_PATH);
  const lines = existsSync(path) ? readFileSync(path, "utf-8").split("\n") : [];
  return (name) => lines.some((line) => line.trimStart().startsWith(`<!-- rule: ${name} -->`));
}

/** A rule body that is built only when a caller prints it. */
export type RuleBody = () => string;

/**
 * A reader of the rule bodies each plugin adds. It skips a rule that is on
 * already and a rule that an earlier call served, so no text appears twice.
 * A caller that drops a block never renders it, so it starts no git process.
 */
export function enabledRuleBodies(): (manifest: PluginManifest) => RuleBody[] {
  const served = new Set<string>();
  // One load for all plugins of this call, and none that no rule needs.
  let known: Map<string, CatalogRule> | undefined;
  let installed: ((name: string) => boolean) | undefined;
  let vars: TemplateVars | undefined;
  const render = (content: string): string => {
    if (!hasTemplateVars(content)) return content.trim();
    vars ??= resolveTemplateVars();
    return applyRuleTemplate(content, vars).trim();
  };
  return (manifest) => {
    const bodies: RuleBody[] = [];
    for (const name of enabledRuleNames(manifest)) {
      known ??= coreRules();
      installed ??= installedCheck();
      const rule = known.get(name);
      if (!rule || served.has(name) || installed(name)) continue;
      served.add(name);
      bodies.push(() => render(rule.content));
    }
    return bodies;
  };
}

export function enabledRuleLines(plugin: string, manifest: PluginManifest): string[] {
  const names = enabledRuleNames(manifest);
  if (names.length === 0) return [];
  const known = coreRules();
  const installed = installedCheck();
  return names.map((name) => {
    if (!known.has(name)) return unknownMessage(plugin, name);
    if (installed(name)) return `${name} — on already in shared-rules.md; plugin ${plugin} adds no copy`;
    return `${name} — turned on by plugin ${plugin} in its repos`;
  });
}
