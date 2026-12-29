import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";
import { sync as writeFileSync } from "write-file-atomic";
import { type PluginLockEntry, readLock } from "../lock.js";
import { pluginRecoveryWarnings, pluginsRoot } from "./store.js";

// Keep unverified hints outside the signed checkout and lock. Never store a remote URL.
function hintPath(entry: PluginLockEntry): string {
  const key = createHash("sha256")
    .update(JSON.stringify([entry.name, entry.source]))
    .digest("hex");
  return join(pluginsRoot(), `.known-tag-${key}`);
}

export function rememberTag(entry: PluginLockEntry, tag: string | undefined): void {
  try {
    writeFileSync(hintPath(entry), tag ?? "", { mode: 0o600 });
  } catch {
    // Read-only installs can still show the result of the lookup.
  }
}

export function pluginUpdateWarnings(plugins = readLock().plugins ?? []): string[] {
  const warnings = pluginRecoveryWarnings(plugins);
  for (const entry of plugins) {
    try {
      const tag = readFileSync(hintPath(entry), "utf8");
      if (semver.valid(tag) && semver.valid(entry.ref) && semver.gt(tag, entry.ref)) {
        warnings.push(`Plugin ${entry.name}: installed ${entry.ref}, highest known tag ${tag} (unverified)`);
      }
    } catch {
      // A missing or unreadable hint is no evidence of drift.
    }
  }
  return warnings;
}
