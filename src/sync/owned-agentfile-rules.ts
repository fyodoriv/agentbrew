/** Sync re-reads the rules of owned Agentfiles in other folders (#992). Rules only. */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import chalk from "chalk";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { parseAgentfile } from "../agentfile.js";
import { agentfileRulesFile, agentfileRulesSourceId, mergeRulesIntoSharedContent } from "../agentfile-apply.js";
import { AGENTFILE_NAMES } from "../core/agentfile-names.js";
import { logSkipped } from "../core/logger.js";
import { SHARED_RULES_PATH } from "../paths.js";
import { dedupeSharedRulesContent } from "../rules-hygiene.js";
import { loadState, saveState } from "../state.js";
import type { AgentBrewState } from "../types.js";
import { expandHome } from "../utils.js";
import { linkedWorktreeToSkip } from "./linked-worktree.js";
import { indexOfMarkerAtLineStart } from "./marker-utils.js";
import { hashAgentfileRuleBody } from "./stale-agentfile-artifacts.js";

function tilde(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

/** The body between this source's markers, or undefined when it has no block. */
function blockBody(content: string, id: string): string | undefined {
  const open = `<!-- agentfile-rules: ${id} -->`;
  const start = indexOfMarkerAtLineStart(content, open);
  const end = indexOfMarkerAtLineStart(content, `<!-- /agentfile-rules: ${id} -->`);
  return start === -1 || end < start ? undefined : content.slice(start + open.length, end);
}

type OwnedRules = { file: string; rules: string } | { file: string; problem: string };

/** Read the rule text with the checks of a first apply: a readable Agentfile, valid YAML, a present rules file. */
function readOwnedRules(root: string): OwnedRules {
  const name = AGENTFILE_NAMES.find((candidate) => existsSync(join(root, candidate)));
  if (!name) return { file: root, problem: "no readable Agentfile" };
  const file = join(root, name);
  try {
    let rules = (parseAgentfile(readFileSync(file, "utf-8")).rules ?? "").trim();
    const rulesFile = agentfileRulesFile(rules, root);
    if (rulesFile) rules = readFileSync(rulesFile, "utf-8").trim();
    return rules ? { file, rules } : { file, problem: "it has no rules" };
  } catch (error) {
    logSkipped("sync/owned-agentfile-rules/read", error);
    return { file, problem: "the Agentfile or its rules file cannot be read" };
  }
}

function keep(file: string, problem: string): void {
  console.warn(
    chalk.yellow(
      `  ⚠ Kept the old rules block of ${tilde(file)}: ${problem}. Run \`agentbrew sync\` in its folder to apply it.`,
    ),
  );
}

interface RefreshOptions {
  dryRun: boolean;
  state?: AgentBrewState;
  /** Folders whose Agentfile this sync applies, or replaces, by itself. */
  skipDirs: Array<string | undefined>;
}

/** The owner's block in `content` with the Agentfile's rules of today, or `content` when nothing changes. */
function refreshOwner(content: string, state: AgentBrewState, id: string, root: string, dryRun: boolean): string {
  const body = blockBody(content, id);
  if (body === undefined) return content;
  const read = readOwnedRules(root);
  if ("problem" in read) {
    keep(read.file, read.problem);
    return content;
  }
  const merged = mergeRulesIntoSharedContent(content, read.rules, id);
  // Sync dedupes after this step: a rule that dedupe removes again is no change.
  const deduped = (text: string) => dedupeSharedRulesContent(text).content.trim();
  if (!merged.changed || deduped(merged.content) === deduped(content)) return content;
  if (state.agentfileRuleHashes?.[id] !== hashAgentfileRuleBody(body)) {
    keep(read.file, "the block was edited by hand");
    return content;
  }
  const next = blockBody(merged.content, id);
  if (next !== undefined) state.agentfileRuleHashes[id] = hashAgentfileRuleBody(next);
  const verb = dryRun ? "Would refresh" : "Refreshed";
  console.log(chalk.dim(`  ${verb} Agentfile rules from ${tilde(read.file)}`));
  return merged.content;
}

/** Re-apply the `rules:` of every owner in `agentfileRuleOwners` that this sync does not apply itself. */
export function refreshOwnedAgentfileRules(options: RefreshOptions): void {
  try {
    const loaded = options.state ?? loadState();
    const path = expandHome(SHARED_RULES_PATH);
    if (!loaded?.agentfileRuleOwners || !existsSync(path)) return;
    const state = options.dryRun ? structuredClone(loaded) : loaded;
    // `generated/` holds the merged workspace file, which only `--workspaces` rebuilds.
    const skip = new Set(
      [...options.skipDirs, expandHome("~/.config/agentbrew/generated")].flatMap((dir) => (dir ? [resolve(dir)] : [])),
    );
    const before = readFileSync(path, "utf-8");
    let content = before;
    for (const [id, root] of Object.entries(state.agentfileRuleOwners ?? {})) {
      // A removed checkout is the stale-block cleanup's case.
      if (skip.has(root) || agentfileRulesSourceId(root) !== id || !existsSync(root)) continue;
      if (linkedWorktreeToSkip(root, () => state)) continue;
      content = refreshOwner(content, state, id, root, options.dryRun);
    }
    if (content === before || options.dryRun) return;
    writeFileAtomicSync(path, content, "utf-8");
    saveState(state);
  } catch (error) {
    logSkipped("sync/owned-agentfile-rules", error);
  }
}
