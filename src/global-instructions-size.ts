/**
 * Explain why a deployed global instructions file (for example
 * `~/.claude/CLAUDE.md`) is over its byte budget: which source file owns each
 * part of the text, and which `##` sections are the largest (#2282).
 *
 * Pure: no I/O. `agentbrew lint` reads the file and prints the result.
 */
import {
  END_MARKER,
  INSTRUCTIONS_END_MARKER,
  INSTRUCTIONS_START_MARKER,
  indexOfMarkerAtLineStart,
  START_MARKER,
} from "./sync/marker-utils.js";

/** Who owns a part of the deployed file. */
export type InstructionsOwnerKind = "shared-rules" | "template" | "user-text";

/** The file to edit for each owner kind. */
export type InstructionsOwnerPaths = Readonly<Record<InstructionsOwnerKind, string>>;

export interface InstructionsSizePart {
  owner: InstructionsOwnerKind;
  path: string;
  bytes: number;
}

export interface InstructionsSizeSection {
  heading: string;
  owner: InstructionsOwnerKind;
  bytes: number;
}

export interface InstructionsSizeReport {
  /** Bytes per owner, largest first; owners with no text are left out. */
  parts: InstructionsSizePart[];
  /** The largest `##` sections across all owners, largest first. */
  sections: InstructionsSizeSection[];
}

const byteLength = (text: string): number => Buffer.byteLength(text, "utf-8");

/** Cut the block between two line-start markers out of `content`. */
function takeBlock(content: string, start: string, end: string): { inner: string; rest: string } {
  const startIdx = indexOfMarkerAtLineStart(content, start);
  const endIdx = indexOfMarkerAtLineStart(content, end);
  if (startIdx === -1 || endIdx < startIdx) return { inner: "", rest: content };
  return {
    inner: content.slice(startIdx + start.length, endIdx),
    rest: content.slice(0, startIdx) + content.slice(endIdx + end.length),
  };
}

/** Split markdown into `##` sections and measure each one in UTF-8 bytes. */
function measureSectionBytes(text: string, owner: InstructionsOwnerKind): InstructionsSizeSection[] {
  const sections: InstructionsSizeSection[] = [];
  let heading: string | undefined;
  let body: string[] = [];
  const flush = () => {
    if (heading !== undefined) sections.push({ heading, owner, bytes: byteLength(body.join("\n")) });
  };
  for (const line of text.split("\n")) {
    const match = /^##\s+(.+)/.exec(line);
    if (match) {
      flush();
      heading = match[1].trim();
      body = [line];
    } else if (heading !== undefined) {
      body.push(line);
    }
  }
  flush();
  return sections;
}

/**
 * Split a deployed global instructions file by owner and find its largest
 * sections. `topSections` caps how many sections the report keeps.
 */
export function explainGlobalInstructionsSize(
  content: string,
  paths: InstructionsOwnerPaths,
  topSections = 3,
): InstructionsSizeReport {
  const template = takeBlock(content, INSTRUCTIONS_START_MARKER, INSTRUCTIONS_END_MARKER);
  const shared = takeBlock(template.rest, START_MARKER, END_MARKER);
  const texts: Record<InstructionsOwnerKind, string> = {
    "shared-rules": shared.inner,
    template: template.inner,
    "user-text": shared.rest,
  };
  const owners = Object.keys(texts) as InstructionsOwnerKind[];
  const parts = owners
    .map((owner) => ({ owner, path: paths[owner], bytes: byteLength(texts[owner].trim()) }))
    .filter((part) => part.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes);
  const sections = owners
    .flatMap((owner) => measureSectionBytes(texts[owner], owner))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, topSections);
  return { parts, sections };
}
