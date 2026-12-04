import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expandHome } from "../utils.js";

/** Orca owns these homes. Sync can use existing directories without creating an account. */
export function getOrcaCodexHomes(): Array<{ path: string; label: string }> {
  const orca = expandHome("~/Library/Application Support/orca");
  const runtime = join(orca, "codex-runtime-home", "home");
  const accounts = join(orca, "codex-accounts");
  const homes = [];
  if (lstatSync(runtime, { throwIfNoEntry: false })?.isDirectory()) {
    homes.push({ path: runtime, label: "codex (Orca runtime)" });
  }
  if (!lstatSync(accounts, { throwIfNoEntry: false })?.isDirectory()) return homes;
  const entries = readdirSync(accounts, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(accounts, entry.name, "home");
    if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
      homes.push({ path, label: "codex (Orca account)" });
    }
  }
  return homes;
}
