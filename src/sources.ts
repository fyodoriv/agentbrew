import { readFileSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import yaml from "js-yaml";
import { logSkipped } from "./core/logger.js";
import { loadState } from "./state.js";
import type { Source } from "./types.js";

type SourceProvides = "skills" | "mcp" | "rules";

interface CatalogSource {
  name: string;
  description: string;
  provides: SourceProvides[];
  category: string;
  recommended: boolean;
}

export function loadSources(): CatalogSource[] {
  const candidates = [
    join(import.meta.dirname, "sources.yaml"),
    join(import.meta.dirname, "..", "src", "sources.yaml"),
  ];

  for (const path of candidates) {
    try {
      const content = readFileSync(path, "utf-8");
      const all = yaml.load(content) as CatalogSource[];
      return all;
    } catch (e) {
      logSkipped("sources/load", e);
      // Path not found or YAML parse error — try next candidate
    }
  }

  return [];
}

function matchesSearch(text: string, search: string): boolean {
  const lower = search.toLowerCase();
  return text.toLowerCase().includes(lower);
}

function matchesRegistrySearch(source: CatalogSource, search: string): boolean {
  return matchesSearch(`${source.name} ${source.description} ${source.category}`, search);
}

function matchesPersonalSearch(source: Source, search: string): boolean {
  return matchesSearch(`${source.url} ${source.type}`, search);
}

interface SourcesData {
  registry: CatalogSource[];
  personal: Array<{ url: string; type: string; skills: string[]; commitSha?: string; addedAt: string }>;
}

function collectSourcesData(options?: { search?: string }): SourcesData {
  const sources = loadSources();
  const state = loadState();
  const search = options?.search;
  const personalSources = state?.sources ?? [];
  const registryNames = new Set(sources.map((s) => s.name));

  const registry = search ? sources.filter((s) => matchesRegistrySearch(s, search)) : sources;

  const uniquePersonal = personalSources.filter((s) => !registryNames.has(s.url));
  const personal = (search ? uniquePersonal.filter((s) => matchesPersonalSearch(s, search)) : uniquePersonal).map(
    (s) => ({
      url: s.url,
      type: s.type,
      skills: s.skillsInstalled,
      commitSha: s.commitSha,
      addedAt: s.addedAt,
    }),
  );

  return { registry, personal };
}

function printRegistrySource(source: CatalogSource, addedSourceUrls: Set<string>): void {
  const rec = source.recommended ? chalk.green(" ★") : "";
  const added = addedSourceUrls.has(source.name) ? chalk.green(" ✓") : "";
  const provides = chalk.dim(` [${source.provides.join(", ")}]`);
  console.log(`    ${chalk.cyan(source.name)}${rec}${added}${provides}`);
  console.log(chalk.dim(`      ${source.description}`));
}

function printRegistryCategory(sources: CatalogSource[], category: string, addedSourceUrls: Set<string>): void {
  const filtered = sources.filter((s) => s.category === category);
  if (filtered.length === 0) return;
  console.log(chalk.dim(`  ${category}`));
  for (const source of filtered) {
    printRegistrySource(source, addedSourceUrls);
  }
}

function printRegistrySources(sources: CatalogSource[], addedSourceUrls: Set<string>): void {
  if (sources.length === 0) return;
  console.log(chalk.bold("\nRegistry Sources\n"));
  const categories = [...new Set(sources.map((s) => s.category))];
  for (const category of categories) {
    printRegistryCategory(sources, category, addedSourceUrls);
  }
}

function printPersonalSource(source: Source): void {
  const skills = source.skillsInstalled.length > 0 ? chalk.dim(` (${source.skillsInstalled.join(", ")})`) : "";
  const version = source.commitSha ? chalk.dim(` @${source.commitSha.slice(0, 8)}`) : "";
  const originTag = formatOriginTag(source.origin);
  console.log(`  ${chalk.cyan(source.url)} [${source.type}]${originTag}${skills}${version}`);
  console.log(chalk.dim(`    Added: ${source.addedAt}`));
}

/** Render a colored tag distinguishing user-added from overlay/Agentfile sources.
 *  `[overlay]` flags catalog auto-registrations (`agentbrew team set <overlay-url>`) so users
 *  know which sources will disappear on `team unset` and which survive. */
function formatOriginTag(origin: Source["origin"]): string {
  if (origin === "catalog") return chalk.magenta(" [overlay]");
  if (origin === "agentfile") return chalk.blue(" [agentfile]");
  return "";
}

function printPersonalSources(personalSources: Source[]): void {
  if (personalSources.length === 0) return;
  console.log(chalk.bold("\nPersonal Sources\n"));
  for (const source of personalSources) {
    printPersonalSource(source);
  }
}

/** Renders registry and personal sources and returns the number of source rows matched. */
export function showSources(options?: { search?: string; showFooter?: boolean; json?: boolean }): number {
  if (options?.json) {
    const data = collectSourcesData({ search: options.search });
    console.log(JSON.stringify(data, null, 2));
    return data.registry.length + data.personal.length;
  }

  const sources = loadSources();
  const state = loadState();
  const search = options?.search;
  const personalSources = state?.sources ?? [];

  const registryNames = new Set(sources.map((s) => s.name));
  const addedSourceUrls = new Set(personalSources.map((s) => s.url));
  const uniquePersonal = personalSources.filter((s) => !registryNames.has(s.url));
  const matchedRegistry = search ? sources.filter((s) => matchesRegistrySearch(s, search)) : sources;
  const matchedPersonal = search ? uniquePersonal.filter((s) => matchesPersonalSearch(s, search)) : uniquePersonal;

  printRegistrySources(matchedRegistry, addedSourceUrls);
  printPersonalSources(matchedPersonal);

  if (sources.length === 0 && uniquePersonal.length === 0) {
    console.log(chalk.yellow("\nNo sources found.\n"));
    console.log(chalk.dim("  Add one: agentbrew install <repo>"));
    return 0;
  }

  if (options?.showFooter !== false) {
    console.log(chalk.dim("\n  ★ = recommended  ✓ = added"));
    console.log(chalk.dim(`  ${matchedRegistry.length} registry, ${matchedPersonal.length} personal`));
    console.log(chalk.dim("  Add source: agentbrew install <repo>"));
    console.log();
  }
  return matchedRegistry.length + matchedPersonal.length;
}
