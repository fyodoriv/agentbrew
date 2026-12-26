import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { MemoryBootstrapProbe } from "./mcp-client.js";
import { memoryLaunchAgentLogDir } from "./paths.js";

const LOG_TAIL_BYTES = 64 * 1024;
const MAX_ERROR_CHARS = 160;
const SERVER_ERROR_LINE = /Error in (?:memory_bootstrap_profile|get_bootstrap_profile):\s*(.+)$/;
/**
 * The Python messages when a metadata value that should be a number is text:
 * the `:.2f` format, and the `confidence > 0.7` test that runs before it.
 */
const TEXT_WHERE_NUMBER =
  /Unknown format code '[a-z]' for object of type 'str'|not supported between instances of 'str'/;

/** Log text with each control character (including terminal escapes) turned into a space. */
function printable(text: string): string {
  return Array.from(text, (char) => (char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f ? " " : char)).join("");
}

/**
 * Upstream hides a failed profile build behind a "No data available yet."
 * profile and logs the real error. Return the newest such error from the
 * memory job's error log, or undefined when the log has none.
 */
export function lastBootstrapServerError(
  logPath = join(memoryLaunchAgentLogDir(), "mcp-memory.err.log"),
): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(logPath, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf-8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const match = SERVER_ERROR_LINE.exec(lines[i] ?? "");
      if (match?.[1]) {
        return printable(match[1]).trim().slice(0, MAX_ERROR_CHARS);
      }
    }
  } catch {
    // no log, or unreadable: the caller falls back to a generic message
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return undefined;
}

/** The doctor sentence for a bootstrap probe that did not serve a profile. */
export function bootstrapFailureDetail(
  probe: Exclude<MemoryBootstrapProbe, { ok: true }>,
  serverError: string | undefined,
): string {
  if (probe.reason === "disabled") {
    return "bootstrap is off in the memory job. Next: run agentbrew sync";
  }
  if (probe.reason === "unavailable") return "disabled or unavailable";
  const cause = serverError ? `: ${serverError}` : " (see mcp-memory.err.log in the agentbrew logs folder)";
  const hint =
    serverError && TEXT_WHERE_NUMBER.test(serverError)
      ? ". A stored memory has a text confidence value where upstream expects a number. Next: run agentbrew memory repair-confidence"
      : "";
  return `the memory server failed to build the profile${cause}${hint}`;
}

/** Names the failure for a probe result that may only be a plain boolean. */
export function describeBootstrapFailure(
  probe: boolean | MemoryBootstrapProbe,
  readServerError: () => string | undefined = lastBootstrapServerError,
): string {
  if (typeof probe === "boolean" || probe.ok) return "disabled or unavailable";
  return bootstrapFailureDetail(probe, probe.reason === "profile-failed" ? readServerError() : undefined);
}
