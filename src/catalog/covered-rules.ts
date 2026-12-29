/**
 * A one-line catalog rule often only points at a shared-rules section. When the
 * deployed rules already hold that section, the pointer repeats it in every
 * reply. This module drops such blocks from the deployed text only:
 * `shared-rules.md` keeps them, so they return if the section goes away.
 */

import { logSkipped } from "../core/logger.js";
import { compressSkillsListing } from "../sync/instructions-content.js";
import { type CatalogRule, loadCatalog } from "./types.js";

const squash = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();

/** A line that ends a `## ` section: a heading of level 1 or 2, or a managed marker. */
const SECTION_END_RE = /^(#{1,2}\s|\s*<!--)/;

/** Body of each `## <heading>` section. Catalog rule blocks are never part of one. */
function sectionBodies(lines: string[], heading: string): string[] {
  const bodies: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (squash(lines[i]) !== squash(`## ${heading}`)) continue;
    let end = i + 1;
    while (end < lines.length && !SECTION_END_RE.test(lines[end])) end++;
    bodies.push(lines.slice(i + 1, end).join("\n"));
  }
  return bodies;
}

/**
 * Lines `[start, end)` of the block for `rule`, only when it still holds the
 * catalog text and nothing else. An edited block, or one with the user's own
 * lines after it, stays.
 */
function untouchedBlock(lines: string[], rule: CatalogRule): [number, number] | undefined {
  const start = lines.findIndex((line) => line.trim() === `<!-- rule: ${rule.name} -->`);
  if (start === -1) return undefined;
  const body = rule.content.trim().split("\n");
  let end = start + 1 + body.length;
  if (
    lines
      .slice(start + 1, end)
      .join("\n")
      .trimEnd() !== body.join("\n")
  )
    return undefined;
  while (end < lines.length && lines[end].trim() === "") end++;
  const boundary = end === lines.length || /^(#{1,6}\s|\s*<!--)/.test(lines[end]);
  return boundary ? [start, end] : undefined;
}

/** Drop each untouched rule block whose `coveredBy` section states the rule already. */
export function dropCoveredRules(content: string, rules: readonly CatalogRule[]): string {
  let lines = content.split("\n");
  for (const rule of rules) {
    const cover = rule.coveredBy;
    const block = cover && untouchedBlock(lines, rule);
    if (!cover || !block) continue;
    const stated = sectionBodies(lines, cover.section).some((body) => {
      const text = squash(body);
      return cover.phrases.every((phrase) => text.includes(squash(phrase)));
    });
    if (stated) lines = [...lines.slice(0, block[0]), ...lines.slice(block[1])];
  }
  return lines.join("\n");
}

/** The text that sync writes to agent rules files, built from `shared-rules.md`. */
export function renderDeployRules(sharedRules: string): string {
  let content = sharedRules;
  try {
    content = dropCoveredRules(sharedRules, loadCatalog().rules);
  } catch (e) {
    logSkipped("catalog/covered-rules", e);
  }
  return compressSkillsListing(content).replace(/^─{2,} (.+) ─{2,}$/gm, "$1");
}
