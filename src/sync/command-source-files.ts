import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { contentHash, loadManifest, type Manifest, saveManifest, writeIfChanged } from "../manifest.js";

/** Exact source selection: a Markdown file never widens to its sibling directory. */
export function commandSourceFiles(source: string): string[] {
  if (source.endsWith(".md") && statSync(source).isFile()) return [source];
  return readdirSync(source)
    .filter((file) => file.endsWith(".md"))
    .map((file) => join(source, file));
}

/** Only regular, hash-matching deployment leaves are safe to treat as outputs. */
export function isUnchangedOwnedCommand(filePath: string, manifest: Manifest): boolean {
  if (!manifest.hashes[filePath]) return false;
  try {
    return lstatSync(filePath).isFile() && contentHash(readFileSync(filePath, "utf-8")) === manifest.hashes[filePath];
  } catch {
    return false;
  }
}

/** True for a regular file with a content that `install` or `add-source` recorded. */
function isUnchangedInstall(filePath: string, manifest: Manifest): boolean {
  const recorded = manifest.installedCommands?.[filePath]?.split(" ");
  return !!recorded && lstatSync(filePath).isFile() && recorded.includes(contentHash(readFileSync(filePath, "utf-8")));
}

/**
 * Writes a command into agentbrew's own commands folder, which sync reads as a source.
 * False: the file has other content and no matching record, so it stays.
 */
export function writeOwnedCommand(target: string, content: string): boolean {
  const manifest = loadManifest();
  const current = existsSync(target) ? readFileSync(target, "utf-8") : undefined;
  const mirror = isUnchangedOwnedCommand(target, manifest);
  // The person's own equal file gets no record.
  if (current === content && !mirror) return true;
  if (current !== undefined && !mirror && !isUnchangedInstall(target, manifest)) return false;

  // A record in `hashes` would make sync skip this file as a source, and prune it.
  delete manifest.hashes[target];
  const record = (...contents: string[]) => {
    manifest.installedCommands = {
      ...manifest.installedCommands,
      [target]: contents.map((text) => contentHash(text)).join(" "),
    };
    saveManifest(manifest);
  };
  // Both contents until the file is written: a stop in between leaves either one ours.
  record(...(current === undefined ? [] : [current]), content);
  writeIfChanged(target, content);
  record(content);
  return true;
}
