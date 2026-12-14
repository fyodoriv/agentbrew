import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import yaml from "js-yaml";
import { findExecutable } from "../core/agent-runtime.js";
import { errorMessage } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import { CANONICAL_INSTRUCTIONS_PATH } from "../paths.js";
import { expandHome } from "../utils.js";

/** Aider has no global rules file. It loads read-only context from the
 *  `read:` list in `~/.aider.conf.yml`, so sync points that list at the
 *  deployed AGENTS.md. It only adds an entry: it never rewrites or removes
 *  the owner's lines. https://aider.chat/docs/config/aider_conf.html */
export const AIDER_CONFIG_PATH = "~/.aider.conf.yml";

export type AiderReadStatus = "absent" | "no-rules" | "listed" | "created" | "added" | "manual";

export interface AiderReadOptions {
  configPath: string;
  rulesPath: string;
  aiderOnPath: boolean;
  dryRun: boolean;
}

export interface AiderReadResult {
  status: AiderReadStatus;
  hint?: string;
}

function readEntries(text: string): string[] | "no-key" | "unknown" {
  const doc = yaml.load(text);
  if (doc === undefined || doc === null) return "no-key";
  if (typeof doc !== "object" || Array.isArray(doc)) return "unknown";
  const read = (doc as Record<string, unknown>).read;
  if (read === undefined) return "no-key";
  if (typeof read === "string") return [read];
  if (Array.isArray(read) && read.every((entry) => typeof entry === "string")) return read;
  return "unknown";
}

function readBlock(rulesPath: string): string {
  return yaml.dump({ read: [rulesPath] }, { lineWidth: -1 });
}

/** Add the rules file to an existing config, or say why that is not safe. */
function updateExistingConfig(configPath: string, rulesPath: string, dryRun: boolean): AiderReadResult {
  const hint = `add "  - ${rulesPath}" under read: in ${configPath}`;
  let text: string;
  let entries: ReturnType<typeof readEntries>;
  try {
    text = readFileSync(configPath, "utf-8");
    entries = readEntries(text);
  } catch (error) {
    return { status: "manual", hint: `${hint} (${errorMessage(error).split("\n")[0]})` };
  }
  if (entries === "unknown") return { status: "manual", hint };
  if (entries === "no-key") {
    // Append, not rewrite: keeps comments and follows a symlinked config.
    const separator = text === "" || text.endsWith("\n") ? "" : "\n";
    const addition = separator + readBlock(rulesPath);
    try {
      const proposed = readEntries(text + addition);
      if (!Array.isArray(proposed) || proposed[0] !== rulesPath) return { status: "manual", hint };
    } catch {
      return { status: "manual", hint };
    }
    if (!dryRun) appendFileSync(configPath, addition);
    return { status: "added" };
  }
  if (entries.some((entry) => expandHome(entry.trim()) === rulesPath)) return { status: "listed" };
  return { status: "manual", hint };
}

/** Make aider read the rules file. Returns what it did, or a hint for the owner. */
export function ensureAiderReadsRules(options: AiderReadOptions): AiderReadResult {
  const { configPath, rulesPath, dryRun } = options;
  if (!existsSync(rulesPath)) return { status: "no-rules" };
  if (existsSync(configPath)) return updateExistingConfig(configPath, rulesPath, dryRun);
  if (!options.aiderOnPath) return { status: "absent" };
  if (!dryRun) writeFileSync(configPath, readBlock(rulesPath), { flag: "wx" });
  return { status: "created" };
}

/** Sync step: point aider at the deployed AGENTS.md when aider is installed or configured. */
export function syncAiderRead(options: { dryRun: boolean; quiet: boolean; log: Logger }): AiderReadStatus {
  const { dryRun, quiet, log } = options;
  const configPath = expandHome(AIDER_CONFIG_PATH);
  let result: AiderReadResult;
  try {
    result = ensureAiderReadsRules({
      configPath,
      rulesPath: expandHome(CANONICAL_INSTRUCTIONS_PATH),
      aiderOnPath: findExecutable("aider", process.env.PATH ?? "") !== undefined,
      dryRun,
    });
  } catch (error) {
    result = { status: "manual", hint: `${configPath}: ${errorMessage(error)}` };
  }
  if (quiet) return result.status;
  if (result.status === "created" || result.status === "added") {
    log.log(`  ${log.green("✓")} aider: ${dryRun ? "would add" : "added"} AGENTS.md to read: in ${configPath}`);
  } else if (result.status === "manual") {
    log.warn(`  ! aider: cannot add AGENTS.md safely; ${result.hint}`);
  }
  return result.status;
}
