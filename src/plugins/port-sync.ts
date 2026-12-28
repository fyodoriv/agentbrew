import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MANIFEST_FILE, type PluginManifest, parseManifest } from "./manifest.js";

// The manifest schema rejects absolute paths and parent traversal. Refuse
// symlinks at every level so a pair cannot redirect a read outside its root.
function readCopy(root: string, path: string): Buffer {
  let file = root;
  for (const part of path.split("/")) {
    file = join(file, part);
    if (lstatSync(file).isSymbolicLink()) throw new Error("Symbolic link");
  }
  if (!lstatSync(file).isFile()) throw new Error("Expected a regular file");
  return readFileSync(file);
}

export function comparePorts(plugin: string, base: string): { differences: string[]; errors: string[] } {
  const differences: string[] = [];
  const errors: string[] = [];
  let pairs: NonNullable<PluginManifest["port_sync"]>;
  try {
    pairs = parseManifest(readCopy(plugin, MANIFEST_FILE).toString("utf8")).port_sync ?? [];
  } catch {
    return { differences, errors: [`Cannot read or validate ${MANIFEST_FILE}. Check port_sync and the manifest.`] };
  }
  for (const pair of pairs) {
    const label = `${pair.plugin} <> ${pair.base}`;
    try {
      if (!readCopy(plugin, pair.plugin).equals(readCopy(base, pair.base))) differences.push(label);
    } catch {
      errors.push(`Cannot compare ${label}. Both paths must be readable regular files without symlinks.`);
    }
  }
  return { differences, errors };
}
