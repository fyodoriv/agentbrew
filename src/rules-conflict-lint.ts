/**
 * Rule-conflict lint for always-loaded agent instructions.
 *
 * Keeps one owner per rule. It fails on:
 * - a sentence that appears twice (exact or near-exact) across the sources;
 * - a topic (for example the memory protocol) stated in more than one section;
 * - a backticked path or a repo link that points at a missing file or heading;
 * - a retired tool named outside a "removed / archived / frozen" sentence;
 * - an always-loaded file over its byte budget;
 * - a hand-kept personal section that differs between two deployed copies.
 *
 * Docs: docs/rule-ownership.md.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expandHome } from "./utils.js";

export const RULE_CONFLICT = {
  DUPLICATE: "rule-duplicate",
  TOPIC_OWNER: "rule-topic-owner",
  MISSING_PATH: "rule-missing-path",
  MISSING_ANCHOR: "rule-missing-anchor",
  RETIRED_NAME: "rule-retired-name",
  BYTE_BUDGET: "rule-byte-budget",
  PERSONAL_DRIFT: "rule-personal-drift",
} as const;

export type RuleConflictId = (typeof RULE_CONFLICT)[keyof typeof RULE_CONFLICT];

export interface RuleConflictFinding {
  ruleId: RuleConflictId;
  path: string;
  line?: number;
  message: string;
}

export interface RuleSource {
  /** Display path (also the key for findings). */
  path: string;
  content: string;
  /** Fail when the file is larger than this many bytes. */
  budgetBytes?: number;
  /** Bytes that count against the budget. Default: the whole file. */
  measureBytes?: (content: string) => number;
  /** Root for repo-relative paths (`docs/x.md`) and repo links. */
  repoRoot?: string;
  /**
   * Check `~/` paths too. Only for the user's own deployed file: a shared
   * guide names home paths that exist on some machines and not on others.
   */
  homePaths?: boolean;
}

/** A topic that must live in one section only; other places link to it. */
export interface RuleTopic {
  id: string;
  pattern: RegExp;
}

export interface RetiredName {
  pattern: RegExp;
}

/** Topics with one owner each (see docs/rule-ownership.md). */
export const DEFAULT_TOPICS: readonly RuleTopic[] = [
  { id: "memory-protocol", pattern: /get_bootstrap_profile|commit_session_legacy/ },
  { id: "task-budget", pattern: /time budget/i },
  { id: "plan-preamble", pattern: /\bPLAN:/ },
  { id: "attribution-footer", pattern: /Written by an agent, not/ },
  { id: "iteration-cache", pattern: /measure recurring slow steps/i },
  { id: "standing-pr-approval", pattern: /standing approval on this/i },
];

/** Tools that were removed; a mention must say so. */
export const DEFAULT_RETIRED: readonly RetiredName[] = [
  { pattern: /\bWindsurf\b/ },
  { pattern: /\bDevin\b/ },
  { pattern: /\bminsky\b/i },
];

const RETIRED_CONTEXT = /\b(removed|retired|archived|frozen|deprecated|history)\b/i;
const MIN_WORDS = 10;
const NEAR_DUP_JACCARD = 0.85;
const NEAR_DUP_MIN_WORDS = 14;

interface Sentence {
  path: string;
  line: number;
  section: string;
  words: string[];
  key: string;
}

/** Remove fenced code blocks, keeping line count so line numbers stay true. */
function blankCodeFences(lines: string[]): string[] {
  let inFence = false;
  return lines.map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      return "";
    }
    return inFence ? "" : line;
  });
}

function normalizeWords(text: string): string[] {
  return text
    .replace(/`[^`]*`/g, " code ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

function headingText(line: string): string | undefined {
  return /^#{1,6}\s+(.+?)\s*$/.exec(line)?.[1];
}

/** Split a source into sentences with their section and first line. */
export function extractSentences(source: RuleSource): Sentence[] {
  const lines = blankCodeFences(source.content.split("\n"));
  const out: Sentence[] = [];
  let section = "(top)";
  let buffer: string[] = [];
  let start = 0;
  const flush = (): void => {
    const text = buffer.join(" ").trim();
    buffer = [];
    if (!text) return;
    for (const piece of text.split(/(?<=[.!?])\s+(?=[A-Z*`"(_])/)) {
      const words = normalizeWords(piece);
      if (words.length < MIN_WORDS) continue;
      out.push({ path: source.path, line: start + 1, section, words, key: words.join(" ") });
    }
  };
  lines.forEach((line, index) => {
    const heading = headingText(line);
    const listItem = /^\s*([-*+]|\d+\.)\s+/.test(line);
    if (heading || !line.trim() || listItem || /^\s*<!--/.test(line) || /^\s*\|/.test(line)) flush();
    if (heading) {
      section = heading;
      return;
    }
    if (!line.trim() || /^\s*<!--/.test(line) || /^\s*\|/.test(line)) return;
    if (buffer.length === 0) start = index;
    buffer.push(line.replace(/^\s*([-*+]|\d+\.)\s+/, ""));
  });
  flush();
  return out;
}

function jaccard(a: string[], b: string[]): number {
  const setA = new Set(a);
  const setB = new Set(b);
  let shared = 0;
  for (const word of setA) if (setB.has(word)) shared += 1;
  return shared / (setA.size + setB.size - shared);
}

function findDuplicates(sentences: Sentence[]): RuleConflictFinding[] {
  const findings: RuleConflictFinding[] = [];
  const reported = new Set<number>();
  for (let i = 0; i < sentences.length; i += 1) {
    const a = sentences[i];
    if (!a) continue;
    for (let j = i + 1; j < sentences.length; j += 1) {
      const b = sentences[j];
      if (!b || reported.has(j)) continue;
      const near =
        a.words.length >= NEAR_DUP_MIN_WORDS &&
        b.words.length >= NEAR_DUP_MIN_WORDS &&
        jaccard(a.words, b.words) >= NEAR_DUP_JACCARD;
      if (a.key !== b.key && !near) continue;
      reported.add(j);
      findings.push({
        ruleId: RULE_CONFLICT.DUPLICATE,
        path: b.path,
        line: b.line,
        message: `repeats ${a.path}:${a.line} ("${b.words.slice(0, 8).join(" ")} …"); keep one owner and link to it`,
      });
    }
  }
  return findings;
}

function findTopicOwners(sources: RuleSource[], topics: readonly RuleTopic[]): RuleConflictFinding[] {
  const findings: RuleConflictFinding[] = [];
  for (const topic of topics) {
    const places: { path: string; line: number; section: string }[] = [];
    for (const source of sources) {
      let section = "(top)";
      blankCodeFences(source.content.split("\n")).forEach((line, index) => {
        const heading = headingText(line);
        if (heading) section = heading;
        if (!topic.pattern.test(line)) return;
        if (places.some((p) => p.path === source.path && p.section === section)) return;
        places.push({ path: source.path, line: index + 1, section });
      });
    }
    if (places.length < 2) continue;
    const [owner, ...rest] = places;
    for (const extra of rest) {
      findings.push({
        ruleId: RULE_CONFLICT.TOPIC_OWNER,
        path: extra.path,
        line: extra.line,
        message: `topic "${topic.id}" is also stated in ${owner?.path}:${owner?.line} (${owner?.section}); keep one owner`,
      });
    }
  }
  return findings;
}

const HOME_PATH = /^(~\/|\$HOME\/|\/Users\/[^/]+\/)/;
const REPO_PATH = /^(docs|scripts|src|hooks|templates|skills|skill-plugins|config|bin|lib|tests|agent-hooks)\/\S+$/;
const PLACEHOLDER = /[<>*{}]|\$(?!HOME\/)|\.\.\.|…/;

/** Slug a heading the way GitHub does. */
export function headingSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

function anchorsOf(file: string): Set<string> {
  const slugs = new Set<string>();
  for (const line of readFileSync(file, "utf-8").split("\n")) {
    const heading = headingText(line);
    if (heading) slugs.add(headingSlug(heading));
  }
  return slugs;
}

interface LineRef {
  source: RuleSource;
  line: string;
  lineNo: number;
}

function finding(ref: LineRef, ruleId: RuleConflictId, message: string): RuleConflictFinding {
  return { ruleId, path: ref.source.path, line: ref.lineNo, message };
}

/** Resolve a backticked token to a local file, or undefined when it is not a path. */
function backtickTarget(raw: string, source: RuleSource): string | undefined {
  if (PLACEHOLDER.test(raw)) return undefined;
  if (HOME_PATH.test(raw)) return source.homePaths ? expandHome(raw.replace(/^\$HOME\//, "~/")) : undefined;
  if (source.repoRoot && REPO_PATH.test(raw)) return join(source.repoRoot, raw);
  return undefined;
}

function missingBacktickPaths(ref: LineRef): RuleConflictFinding[] {
  const out: RuleConflictFinding[] = [];
  for (const match of ref.line.matchAll(/`([^`\s]+)`/g)) {
    const raw = (match[1] ?? "").replace(/[.,:;]+$/, "");
    const target = backtickTarget(raw, ref.source);
    if (target && !existsSync(target))
      out.push(finding(ref, RULE_CONFLICT.MISSING_PATH, `names \`${raw}\`, which does not exist`));
  }
  return out;
}

function missingSharedRulesSections(ref: LineRef, repoRoot: string): RuleConflictFinding[] {
  const sharedRules = join(repoRoot, "docs", "shared-rules.md");
  if (!existsSync(sharedRules)) return [];
  const slugs = anchorsOf(sharedRules);
  return [...ref.line.matchAll(/shared-rules \*\*## ([^*]+)\*\*/g)]
    .filter((match) => !slugs.has(headingSlug(match[1] ?? "")))
    .map((match) =>
      finding(
        ref,
        RULE_CONFLICT.MISSING_ANCHOR,
        `points at shared-rules "## ${match[1]}", but docs/shared-rules.md has no such section`,
      ),
    );
}

function missingRepoLinks(ref: LineRef, repoRoot: string, prefix: string): RuleConflictFinding[] {
  const out: RuleConflictFinding[] = [];
  for (const match of ref.line.matchAll(/\]\((https:\/\/github\.com\/[^)\s]+)\)/g)) {
    const url = match[1] ?? "";
    if (!url.startsWith(prefix)) continue;
    const [rel = "", anchor] = url.slice(prefix.length).split("#");
    const file = join(repoRoot, rel);
    if (!existsSync(file)) out.push(finding(ref, RULE_CONFLICT.MISSING_PATH, `links ${rel}, which does not exist`));
    else if (anchor && rel.endsWith(".md") && !anchorsOf(file).has(anchor))
      out.push(finding(ref, RULE_CONFLICT.MISSING_ANCHOR, `links ${rel}#${anchor}, but that heading does not exist`));
  }
  return out;
}

function findMissingTargets(source: RuleSource, repoLinkPrefix: string): RuleConflictFinding[] {
  const { repoRoot } = source;
  const lines = blankCodeFences(source.content.split("\n"));
  const start = lines.indexOf("<!-- agentbrew:instructions:start -->");
  const end = lines.indexOf("<!-- agentbrew:instructions:end -->", start + 1);
  const bootstrap = { ...source, homePaths: false };
  return lines.flatMap((line, index) => {
    const shared = start >= 0 && index > start && index < end;
    const ref: LineRef = { source: shared ? bootstrap : source, line, lineNo: index + 1 };
    if (!repoRoot) return missingBacktickPaths(ref);
    return [
      ...missingBacktickPaths(ref),
      ...missingSharedRulesSections(ref, repoRoot),
      ...missingRepoLinks(ref, repoRoot, repoLinkPrefix),
    ];
  });
}

function findRetiredNames(source: RuleSource, retired: readonly RetiredName[]): RuleConflictFinding[] {
  const findings: RuleConflictFinding[] = [];
  for (const sentence of source.content.split(/(?<=[.!?])\s+|\n\s*\n/)) {
    if (RETIRED_CONTEXT.test(sentence)) continue;
    for (const name of retired) {
      const hit = name.pattern.exec(sentence);
      if (!hit) continue;
      const offset = source.content.indexOf(sentence);
      const line = offset < 0 ? undefined : source.content.slice(0, offset).split("\n").length;
      findings.push({
        ruleId: RULE_CONFLICT.RETIRED_NAME,
        path: source.path,
        line,
        message: `names retired tool "${hit[0]}" without saying it was removed`,
      });
    }
  }
  return findings;
}

/** Text outside the agentbrew-managed marker blocks (the hand-kept part). */
export function unmanagedText(content: string): string {
  return content
    .replace(/<!-- agentbrew:instructions:start -->[\s\S]*?<!-- agentbrew:instructions:end -->/g, "")
    .replace(/<!-- agentbrew:start -->[\s\S]*?<!-- agentbrew:end -->/g, "")
    .trim();
}

export interface RuleConflictOptions {
  topics?: readonly RuleTopic[];
  retired?: readonly RetiredName[];
  /** Pairs of deployed copies whose hand-kept text must match. */
  copies?: readonly { canonical: RuleSource; copy: RuleSource }[];
  /** Link prefix that maps to `repoRoot` (default: this repo on GitHub). */
  repoLinkPrefix?: string;
}

/** Lint a set of always-loaded sources; list each source once (not its copies). */
export function lintRuleConflicts(sources: RuleSource[], options: RuleConflictOptions = {}): RuleConflictFinding[] {
  const topics = options.topics ?? DEFAULT_TOPICS;
  const retired = options.retired ?? DEFAULT_RETIRED;
  const prefix = options.repoLinkPrefix ?? "https://github.com/fyodoriv/agentbrew/blob/main/";
  const findings: RuleConflictFinding[] = [];
  findings.push(...findDuplicates(sources.flatMap(extractSentences)));
  findings.push(...findTopicOwners(sources, topics));
  for (const source of sources) {
    findings.push(...findMissingTargets(source, prefix));
    findings.push(...findRetiredNames(source, retired));
    const bytes = source.measureBytes?.(source.content) ?? Buffer.byteLength(source.content);
    if (source.budgetBytes !== undefined && bytes > source.budgetBytes) {
      findings.push({
        ruleId: RULE_CONFLICT.BYTE_BUDGET,
        path: source.path,
        message: `${bytes.toLocaleString("en-US")} counted bytes > budget ${source.budgetBytes.toLocaleString("en-US")}; move detail into a skill or an on-demand file`,
      });
    }
  }
  for (const { canonical, copy } of options.copies ?? []) {
    if (unmanagedText(canonical.content) !== unmanagedText(copy.content)) {
      findings.push({
        ruleId: RULE_CONFLICT.PERSONAL_DRIFT,
        path: copy.path,
        message: `hand-kept text outside the agentbrew markers differs from ${canonical.path}; copy the canonical text`,
      });
    }
  }
  return findings;
}

/** Byte budget for a repo's always-loaded AGENTS.md. */
export const REPO_GUIDE_BYTE_BUDGET = 16_000;

export function readRuleSource(path: string, extra: Omit<RuleSource, "path" | "content"> = {}): RuleSource | undefined {
  const full = expandHome(path);
  if (!existsSync(full)) return undefined;
  return { path, content: readFileSync(full, "utf-8"), ...extra };
}
