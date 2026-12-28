/** Marker strings that delimit agentbrew-managed sections in user config files. */
export const START_MARKER = "<!-- agentbrew:start -->";
export const END_MARKER = "<!-- agentbrew:end -->";
/** Marker strings that delimit the agentbrew template block in global instruction files. */
export const INSTRUCTIONS_START_MARKER = "<!-- agentbrew:instructions:start -->";
export const INSTRUCTIONS_END_MARKER = "<!-- agentbrew:instructions:end -->";

interface Fence {
  marks: string;
  offset: number;
}

/** A closer must use the opening character, be at least as long and have no trailing text. */
function nextFence(line: string, offset: number, open?: Fence): Fence | undefined {
  const text = line.trimStart();
  const match = open
    ? /^(`{3,}|~{3,})(.*)/.exec(text)
    : /^(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)/.exec(text);
  if (!match) return open;
  const [, marks, info] = match;
  if (open) return marks.startsWith(open.marks) && /^[ \t]*$/.test(info) ? undefined : open;
  if (marks[0] === "`" && info.includes("`")) return undefined;
  return { marks, offset };
}

function markerCandidates(content: string, startMarker: string, endMarker?: string) {
  const starts: number[] = [];
  const ends: number[] = [];
  let fence: Fence | undefined;
  let savedStarts = 0;
  let savedEnds = 0;
  let offset = 0;
  // Split on LF alone so offsets still include the CR in CRLF files.
  for (const line of content.split("\n")) {
    const next = nextFence(line, offset, fence);
    // Only a closed example can hide markers. Keep candidates until it closes.
    if (!fence && next) {
      savedStarts = starts.length;
      savedEnds = ends.length;
    } else if (fence && !next) {
      starts.length = savedStarts;
      ends.length = savedEnds;
    }
    fence = next;
    if (line.startsWith(startMarker)) starts.push(offset);
    if (endMarker && line.startsWith(endMarker)) ends.push(offset);
    offset += line.length + 1;
  }
  return { starts, ends, fence };
}

function scanMarkers(content: string, startMarker: string, endMarker?: string) {
  const { starts, ends, fence } = markerCandidates(content, startMarker, endMarker);
  const singlePair = starts.length === 1 && ends.length === 1 && starts[0] < ends[0];
  return {
    startIdx: starts[0] ?? -1,
    endIdx: ends[0] ?? -1,
    duplicate: starts[1] ?? ends[1] ?? -1,
    fence: singlePair ? undefined : fence,
  };
}

/** Only match a line-start marker outside closed examples. */
export function indexOfMarkerAtLineStart(content: string, marker: string): number {
  return scanMarkers(content, marker).startIdx;
}

/** Only closed examples can safely contain nested delimiters. */
export function assertSafeRulesContent(content: string): void {
  const { startIdx, endIdx } = scanMarkers(content, START_MARKER, END_MARKER);
  const marker = startIdx === -1 ? endIdx : startIdx;
  if (marker !== -1) {
    throw new Error(
      `shared-rules.md:${lineNumberAt(content, marker)}: Put example markers inside a code fence before syncing.`,
    );
  }
}

/** 1-based line number of the character at `index`. */
function lineNumberAt(content: string, index: number): number {
  let line = 1;
  for (let i = content.indexOf("\n"); i !== -1 && i < index; i = content.indexOf("\n", i + 1)) line++;
  return line;
}

/**
 * Describe why a start/end marker pair in `content` cannot be rewritten safely,
 * or return `undefined` when the pair is absent or well formed. A lone marker
 * (or an end marker before its start) makes a rewrite pair it with the wrong
 * marker and drop the user text between them, so callers refuse to write and
 * report this message. The message names `path` and the line of the marker.
 */
export function describeMarkerPairing(
  content: string,
  startMarker: string,
  endMarker: string,
  path: string,
): string | undefined {
  const { startIdx, endIdx, duplicate, fence } = scanMarkers(content, startMarker, endMarker);
  if (startIdx === -1 && endIdx === -1) return undefined;
  if (fence) {
    return `${path}:${lineNumberAt(content, fence.offset)}: Unclosed code fence. Review any copied text and close the fence before syncing. File unchanged.`;
  }
  if (duplicate !== -1) {
    return `${path}:${lineNumberAt(content, duplicate)}: Repeated marker. Review any copied text and keep one marker pair before syncing. File unchanged.`;
  }
  if (startIdx === -1) {
    return `${path}:${lineNumberAt(content, endIdx)}: "${endMarker}" has no matching "${startMarker}". Add the missing marker or remove this one, then sync again.`;
  }
  if (endIdx === -1) {
    return `${path}:${lineNumberAt(content, startIdx)}: "${startMarker}" has no matching "${endMarker}". Add the missing marker or remove this one, then sync again.`;
  }
  if (endIdx < startIdx) {
    return `${path}:${lineNumberAt(content, endIdx)}: "${endMarker}" comes before "${startMarker}" (line ${lineNumberAt(content, startIdx)}). Put the markers in order, then sync again.`;
  }
  return undefined;
}
