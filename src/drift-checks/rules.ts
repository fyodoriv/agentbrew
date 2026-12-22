import { existsSync, readFileSync } from "node:fs";
import { logSkipped } from "../core/logger.js";
import { SHARED_RULES_PATH } from "../paths.js";
import { dedupeSharedRulesContent } from "../rules-hygiene.js";
import { loadState } from "../state.js";
import { compressSkillsListing } from "../sync/instructions-content.js";
import { chooseRulesFileWriters, extractManagedSection, loadSharedRules } from "../sync/rules-sync.js";
import { nativeRules } from "../sync/rulesync-render.js";
import { AGENT_DEFINITIONS } from "../types.js";
import { expandHome } from "../utils.js";
import type { DriftItem } from "./types.js";

/** Check a single rules file for managed-section drift. */
function checkRulesDriftForTarget(
  target: { agentName: string; expandedPath: string },
  freshRules: string | undefined,
  startMarker: string,
): DriftItem | undefined {
  const expanded = target.expandedPath;
  if (!existsSync(expanded)) return undefined;

  try {
    const content = readFileSync(expanded, "utf-8");
    if (!content.includes(startMarker)) {
      return { agent: target.agentName, type: "rules", detail: "no managed section — rules not deployed" };
    }

    if (freshRules) {
      const deployed = extractManagedSection(content);
      if (deployed !== undefined && deployed !== freshRules) {
        const deployedLines = deployed.trimEnd().split("\n").length;
        const sourceLines = freshRules.trimEnd().split("\n").length;
        const delta = sourceLines - deployedLines;
        const deltaStr = delta > 0 ? `+${delta}` : String(delta);
        return {
          agent: target.agentName,
          type: "rules",
          detail: `managed section out of date (${deltaStr} lines) — Run: agentbrew sync`,
          diff: { deployedLines, sourceLines },
        };
      }
    }
  } catch (e) {
    logSkipped("drift/date", e);
    return { agent: target.agentName, type: "rules", detail: "rules file unreadable" };
  }
  return undefined;
}

function checkSharedRulesSourceDrift(content: string): DriftItem[] {
  const dedupeResult = dedupeSharedRulesContent(content);
  if (dedupeResult.removedCount === 0) return [];
  return [
    {
      agent: "shared-rules.md",
      type: "rules-source",
      detail: `${dedupeResult.removedCount} duplicate block(s) in shared-rules.md — Run: agentbrew rules dedupe`,
      diff: { removed: dedupeResult.removed },
    },
  ];
}

/**
 * Detect rules drift: checks both marker presence and content staleness.
 * A managed section that exists but contains outdated content is flagged so
 * users know to re-sync without waiting for a full sync to discover changes.
 *
 * Some agents' managed section differs from the shared rules, so drift compares
 * against `nativeRules`, the same text `syncRules` writes.
 */
export function checkRulesDrift(): DriftItem[] {
  const START_MARKER = "<!-- agentbrew:start -->";

  // `sync-and-drift-honor-detected-agents` (TASKS.md): only check detected
  // agents. Mirrors `checkInstructionsDrift` (`drift-checks/instructions.ts`)
  // and matches `syncInstructions` (`sync/instructions-sync.ts`) which now
  // also filters by detection. Without this filter, drift reports false-
  // positive "no managed section — rules not deployed" items for every
  // undetected agent whose file happens to exist (e.g. an orphan from a
  // previous sync that wrote indiscriminately). Detection is the canonical
  // signal that the agent is in active use on this machine.
  const state = loadState();
  const detectedNames: ReadonlySet<string> = state
    ? new Set(state.agents.filter((a) => a.detected).map((a) => a.name))
    : new Set();

  const allTargets = AGENT_DEFINITIONS.filter((a) => a.rulesFile !== undefined && detectedNames.has(a.name)).map(
    (a) => ({
      agentName: a.name,
      expandedPath: expandHome(a.rulesFile ?? ""),
    }),
  );

  const sharedPath = expandHome(SHARED_RULES_PATH);
  if (!existsSync(sharedPath)) return [];

  // Build fresh shared rules for content comparison. Apply the same
  // transform syncRules applies before writing (compressSkillsListing);
  // otherwise drift compares deployed transformed
  // content against raw content and always reports false-positive drift.
  const userRules = loadSharedRules();
  const sourceDrift = userRules ? checkSharedRulesSourceDrift(userRules) : [];
  const freshRules = userRules ? compressSkillsListing(userRules) : undefined;

  const agentNames = allTargets.map((t) => t.agentName);
  const rendered = freshRules ? nativeRules(agentNames, freshRules) : new Map<string, string>();
  const targets = chooseRulesFileWriters(allTargets, rendered);

  const targetDrift = targets
    .map((t) => checkRulesDriftForTarget(t, rendered.get(t.agentName) ?? freshRules, START_MARKER))
    .filter((d): d is DriftItem => d !== undefined);
  return [...sourceDrift, ...targetDrift];
}
