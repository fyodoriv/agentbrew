import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expandHome } from "../utils.js";

const ORCA_DIR = "~/Library/Application Support/orca";

/** Orca owns these homes. Sync can use existing directories without creating an account. */
export function getOrcaCodexHomes(): Array<{ path: string; label: string }> {
  const orca = expandHome(ORCA_DIR);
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
      homes.push({ path, label: `codex (Orca account ${entry.name})` });
    }
  }
  return homes;
}

/** Return names of URL tools without exposing the URLs or credentials. */
export function readOrcaUrlToolNames(): Set<string> | undefined {
  try {
    const path = join(expandHome(ORCA_DIR), "mcp-servers", ".orca", "bot-tools.json");
    const { servers } = JSON.parse(readFileSync(path, "utf-8"));
    if (!Array.isArray(servers) || !servers.every((server) => typeof server?.name === "string")) return undefined;
    return new Set(servers.filter(({ url }) => typeof url === "string").map(({ name }) => name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    return undefined;
  }
}
