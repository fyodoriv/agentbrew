import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { SHARED_RULES_PATH } from "../paths.js";
import { dedupeAgentfileRulesBlocks } from "../rules-hygiene.js";
import { loadState, saveState } from "../state.js";
import type { AgentBrewState } from "../types.js";
import { expandHome } from "../utils.js";

export function hashAgentfileRuleBody(body: string): string {
  return createHash("sha256").update(body.trim()).digest("hex");
}

export type RuleState = Pick<AgentBrewState, "agentfileRuleRefs" | "agentfileRuleHashes" | "agentfileRuleOwners">;

const RULE_BLOCK = /^<!--[ \t]*agentfile-rules:[ \t]*(\S+)[ \t]*-->\r?\n([\s\S]*?)^<!--[ \t]*\/agentfile-rules:[ \t]*\1[ \t]*-->[ \t]*\r?\n?/gm;

/** Rebuild each owner's list in memory before replacing or pruning a source. */
export function restoreSharedLines(state: RuleState, original: string, target = original): string {
  const refs = state.agentfileRuleRefs;
  if (!refs) return target;
  const lines = new Map<string, string>();
  for (const match of original.matchAll(RULE_BLOCK)) {
    for (const line of match[2].split("\n")) lines.set(hashAgentfileRuleBody(line), line);
  }
  return target.replace(RULE_BLOCK, (whole: string, id: string, body: string) => {
    if (!Object.hasOwn(refs, id)) return whole;
    const list = body ? body.trimEnd().split("\n") : [];
    for (const [position, hash] of refs[id]) {
      const line = lines.get(hash);
      if (line !== undefined) list.splice(position, 0, line);
    }
    const start = whole.indexOf("\n") + 1;
    return `${whole.slice(0, start)}${list.join("\n")}\n${whole.slice(start + body.length)}`;
  });
}

/** Persist positions and hashes only. Shared text stays in its first block. */
export function compactSharedLines(state: RuleState, original: string, expanded: string): string {
  const refs: NonNullable<AgentBrewState["agentfileRuleRefs"]> = Object.create(null);
  const result = dedupeAgentfileRulesBlocks(expanded, (id, position, line) => {
    (refs[id] ??= []).push([position, hashAgentfileRuleBody(line)]);
  });
  if (Object.keys(refs).length) state.agentfileRuleRefs = refs;
  else delete state.agentfileRuleRefs;
  const content = result.removed.length ? `${result.content.trimEnd()}\n` : result.content;
  refreshAgentfileRuleHashesAfterRewrite(state, original, content);
  return content;
}

/** Refresh only still-owned bodies across the caller's trusted automatic rewrite. */
export function refreshAgentfileRuleHashesAfterRewrite(state: RuleState, before: string, after: string): boolean {
  const hashes = state.agentfileRuleHashes;
  if (!hashes) return false;
  const bodies = (content: string) =>
    new Map(
      [
        ...content.matchAll(
          RULE_BLOCK,
        ),
      ].map((match) => [match[1], hashAgentfileRuleBody(match[2])]),
    );
  const previous = bodies(before);
  const rewritten = bodies(after);
  let changed = false;
  for (const [id, hash] of Object.entries(hashes)) {
    const next = rewritten.get(id);
    if (state.agentfileRuleOwners?.[id] && previous.get(id) === hash && next && next !== hash) {
      hashes[id] = next;
      changed = true;
    }
  }
  return changed;
}

/** Absence is ENOENT, never an inaccessible directory or an unreadable volume. */
function checkoutAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Track only new or already-owned registrations in the supplied state.yaml snapshot. */
export function recordMemoryPackOwners(
  state: AgentBrewState,
  paths: string[],
  baseDir: string,
  previous: Set<string>,
): boolean {
  const before = JSON.stringify(state.memory?.packOwners);
  const owners = { ...state.memory?.packOwners };
  for (const path of paths) {
    if (previous.has(path) && !owners[path]) continue;
    owners[path] = [...new Set([...(owners[path] ?? []), resolve(baseDir)])];
  }
  if (Object.keys(owners).length) state.memory = { ...state.memory, packOwners: owners };
  return before !== JSON.stringify(state.memory?.packOwners);
}

/** Mutates only this supplied state.yaml snapshot, not any pack's stored data. */
export function pruneStaleAgentfileArtifacts(
  state: AgentBrewState,
  rules: string,
): { content: string; changed: boolean } {
  const before = JSON.stringify(state);
  const owners = state.agentfileRuleOwners ?? {};
  const missing = new Set(
    Object.entries(owners)
      .filter(([, root]) => checkoutAbsent(root))
      .map(([id]) => id),
  );
  let content = rules.replace(
    RULE_BLOCK,
    (whole, id: string, body: string) => {
      const emptyLegacy = body.split(/\r?\n/).every((line) => !line.trim() || line.trim() === "## Team Rules");
      const unchangedOwned = missing.has(id) && state.agentfileRuleHashes?.[id] === hashAgentfileRuleBody(body);
      return unchangedOwned || (emptyLegacy && !state.agentfileRuleRefs?.[id]) ? "" : whole;
    },
  );
  if (content !== rules && state.agentfileRuleRefs) {
    content = compactSharedLines(state, rules, restoreSharedLines(state, rules, content));
  }
  for (const id of missing) {
    delete owners[id];
    delete state.agentfileRuleHashes?.[id];
  }
  const packOwners = state.memory?.packOwners;
  if (packOwners) {
    const stale = new Set(
      Object.entries(packOwners)
        .filter(([, roots]) => roots.length > 0 && roots.every(checkoutAbsent))
        .map(([path]) => path),
    );
    state.memory = {
      ...state.memory,
      packPaths: state.memory?.packPaths?.filter((path) => !stale.has(path)),
      packOwners: { ...packOwners },
    };
    for (const path of stale) delete state.memory.packOwners?.[path];
  }
  return { content, changed: content !== rules || before !== JSON.stringify(state) };
}

/** Read/write lifecycle: one sync invocation, persisted in the user's state.yaml. */
export function cleanupStaleAgentfileArtifacts(options: {
  dryRun: boolean;
  state?: AgentBrewState;
  save?: (state: AgentBrewState) => void;
}): { changed: boolean; content?: string } {
  const loaded = options.state ?? loadState();
  if (!loaded) return { changed: false };
  const state = options.dryRun ? (JSON.parse(JSON.stringify(loaded)) as AgentBrewState) : loaded;
  const path = expandHome(SHARED_RULES_PATH);
  const rules = existsSync(path) ? readFileSync(path, "utf-8") : "";
  const result = pruneStaleAgentfileArtifacts(state, rules);
  if (result.changed && !options.dryRun) {
    if (result.content !== rules) writeFileAtomicSync(path, result.content, "utf-8");
    (options.save ?? saveState)(state);
  }
  return { changed: result.changed, content: result.content };
}
