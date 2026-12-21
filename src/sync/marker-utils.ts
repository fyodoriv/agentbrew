/** Marker strings that delimit agentbrew-managed sections in user config files. */
export const START_MARKER = "<!-- agentbrew:start -->";
export const END_MARKER = "<!-- agentbrew:end -->";
/** Marker strings that delimit the agentbrew template block in global instruction files. */
export const INSTRUCTIONS_START_MARKER = "<!-- agentbrew:instructions:start -->";
export const INSTRUCTIONS_END_MARKER = "<!-- agentbrew:instructions:end -->";

/**
 * Find the index of a marker string only when it appears at the start of a line.
 * Prevents false positives when the marker string appears inside prose text
 * (e.g., in backticks or inline documentation about what the markers are).
 */
export function indexOfMarkerAtLineStart(content: string, marker: string): number {
  let searchFrom = 0;
  while (true) {
    const idx = content.indexOf(marker, searchFrom);
    if (idx === -1) return -1;
    if (idx === 0 || content[idx - 1] === "\n") return idx;
    searchFrom = idx + 1;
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
  const startIdx = indexOfMarkerAtLineStart(content, startMarker);
  const endIdx = indexOfMarkerAtLineStart(content, endMarker);
  if (startIdx === -1 && endIdx === -1) return undefined;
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
