import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ExitPromptError } from "@inquirer/core";
import { checkbox, confirm, password } from "@inquirer/prompts";
import chalk from "chalk";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { loadCatalog } from "../catalog/types.js";
import { errorMessage } from "../core/errors.js";
import { addMcpServer } from "../sync/mcp-sync.js";
import { ICON_SUCCESS } from "../ui/output.js";
import type { McpServerStatus } from "./mcp-status.js";
import { getSetupInstructions } from "./mcp-status.js";
import type { EnvVarSetupInfo } from "./mcp-validation.js";

// ── Shell config helpers ─────────────────────────────────────────────────────

/**
 * Returns the path to the secrets file where MCP env vars are stored.
 * Always uses ~/.zshenv.secrets (or shell-equivalent) — never the main shell rc file
 * which may be tracked in a dotfiles git repo and accidentally committed.
 */
export function getShellConfigPath(): string {
  const shell = process.env.SHELL ?? "/bin/zsh";
  if (shell.includes("fish")) return join(homedir(), ".config", "fish", "secrets.fish");
  if (shell.includes("bash")) return join(homedir(), ".bashenv.secrets");
  return join(homedir(), ".zshenv.secrets");
}

/** Escape a value for safe embedding inside double-quoted shell strings. */
function escapeShellValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/`/g, "\\`").replace(/\$/g, "\\$");
}

/** Escape special regex characters so a literal string can be used in `new RegExp()`. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Build the export statement for a shell variable using fish syntax when needed. */
function getExportStatement(varName: string, value: string): string {
  const shell = process.env.SHELL ?? "/bin/zsh";
  const safe = escapeShellValue(value);
  if (shell.includes("fish")) return `set -gx ${varName} "${safe}"`;
  return `export ${varName}="${safe}"`;
}

/** One piece of a shell word: a quoted string, a substitution, an escape or plain text. */
const SHELL_PIECE = String.raw`(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\$\([^()]*\)|\x60[^\x60]*\x60|\\[\s\S]|[^\s"'\x60\\;&|<>()])`;
/** An sh assignment takes one word. */
const SH_VALUE = `${SHELL_PIECE}*`;
/** A fish \`set\` takes every word up to a separator or a comment, also \`(command)\`. */
const FISH_PIECE = `(?:${SHELL_PIECE}|\\([^()]*\\))`;
const FISH_VALUE = `[ \t]*${FISH_PIECE}*(?:[ \t]+(?!#)${FISH_PIECE}+)*`;

/**
 * True when the end of a "$(", "${" or backquote part is not certain: it goes on
 * past the match, or it holds a quote or a backslash, which can hide the closer.
 */
function hasUnclearSubstitution(value: string): boolean {
  const open: string[] = [];
  for (const [token] of value.matchAll(/\\[\s\S]|\$[({]|[)}\x60"']/g)) {
    if (open.length > 0 && /^["'\\]/.test(token)) return true;
    if (token === "$(") open.push(")");
    else if (token === "${") open.push("}");
    else if (token === open.at(-1)) open.pop();
    else if (token === "\x60") open.push(token);
  }
  return open.length > 0;
}

/**
 * Replace the assignment of one variable and keep the rest of its line.
 * Returns undefined when no line sets it, and null when the end of the old
 * value is not clear: a guess there would delete the owner's text.
 */
function replaceAssignment(
  content: string,
  varName: string,
  exportLine: string,
): { updated: string; keptRest: boolean } | null | undefined {
  const escapedName = escapeRegExp(varName);
  const match = new RegExp(`^(?:export ${escapedName}=|set -gx ${escapedName} )`, "m").exec(content);
  if (!match) return undefined;
  const value = new RegExp(match[0].startsWith("set") ? FISH_VALUE : SH_VALUE, "y");
  const start = match.index + match[0].length;
  value.lastIndex = start;
  value.exec(content);
  const rest = content.slice(value.lastIndex);
  if (rest !== "" && !/^[\s;&|]/.test(rest)) return null;
  if (hasUnclearSubstitution(content.slice(start, value.lastIndex))) return null;
  return {
    updated: content.slice(0, match.index) + exportLine + rest,
    keptRest: /^[ \t]*[^ \t\r\n]/.test(rest),
  };
}

/**
 * Append or update a variable export in the user's shell config file. Returns
 * false when the write fails; the manual hint then names the key, never the value.
 */
export function appendToShellConfig(varName: string, value: string): boolean {
  const configPath = getShellConfigPath();
  const exportLine = getExportStatement(varName, value);

  try {
    if (existsSync(configPath)) {
      const content = readFileSync(configPath, "utf-8");
      // Check if already exported — update in place
      const replaced = replaceAssignment(content, varName, exportLine);
      if (replaced === null) {
        console.warn(chalk.yellow(`\n  ⚠ ${varName} was not saved. ${configPath} is unchanged.`));
        console.warn(chalk.dim(`    Cannot tell where its old value ends. Edit that line yourself.`));
        return false;
      }
      if (replaced) {
        writeFileAtomicSync(configPath, replaced.updated);
        if (replaced.keptRest) console.log(chalk.dim(`  Updated ${varName}. Kept the rest of its line.`));
        return true;
      }
    }

    // Append
    mkdirSync(dirname(configPath), { recursive: true });
    const separator = existsSync(configPath) ? "\n" : "";
    const existing = existsSync(configPath) ? readFileSync(configPath, "utf-8") : "";
    const agentbrewHeader = "# agentbrew MCP server secrets — DO NOT commit this file";
    const needsHeader = !existing.includes(agentbrewHeader);
    const block = needsHeader ? `\n${agentbrewHeader}\n${exportLine}\n` : `${separator}${exportLine}\n`;

    writeFileAtomicSync(configPath, existing + block);
    chmodSync(configPath, 0o600);
    return true;
  } catch (error) {
    const reason = errorMessage(error);
    console.warn(chalk.yellow(`\n  ⚠ Could not write to ${configPath}: ${reason}`));
    console.warn(chalk.dim("    Add this line yourself, with your value:"));
    console.warn(chalk.dim(`    export ${varName}="…"`));
    return false;
  }
}

// ── Wizard helpers ───────────────────────────────────────────────────────────

function printVarInstructions(varName: string, info: EnvVarSetupInfo): void {
  console.log(`    ${chalk.bold(varName)}: ${info.description}`);
  if (info.link) console.log(`    ${chalk.blue("→")} ${chalk.underline(info.link)}`);
  if (info.steps && info.steps.length > 0) {
    console.log();
    for (const [index, step] of info.steps.entries()) {
      console.log(`      ${chalk.dim(`${index + 1}.`)} ${step}`);
    }
  }
  console.log();
}

async function collectEnvVarValues(
  serverName: string,
  varsToSetup: string[],
  missingSet: Set<string>,
  instructions: Record<string, EnvVarSetupInfo>,
): Promise<Map<string, string> | null> {
  const collected = new Map<string, string>();
  try {
    for (const varName of varsToSetup) {
      const info = instructions[varName];
      const existingValue = process.env[varName];
      const isMissing = missingSet.has(varName);

      if (info) {
        printVarInstructions(varName, info);
      }

      // Hidden input, and no default: a default would print the current value in the prompt.
      const keepable = !isMissing && Boolean(existingValue);
      const value = await password({
        message: keepable
          ? `  ${chalk.cyan(varName)} ${chalk.dim("(Enter to keep current)")}:`
          : `  Paste your ${chalk.cyan(varName)}:`,
        mask: true,
        validate: (val) => val.trim().length > 0 || keepable || "Value cannot be empty",
      });

      collected.set(varName, keepable && value.trim() === "" ? (existingValue ?? "") : value.trim());
    }
  } catch (error) {
    if (error instanceof ExitPromptError) {
      console.log(chalk.yellow(`\n  ✗ Setup cancelled for ${serverName}. No changes were made.\n`));
      return null;
    }
    throw error;
  }
  return collected;
}

function saveVars(collected: Map<string, string>): void {
  let saved = 0;
  for (const [varName, value] of collected) if (appendToShellConfig(varName, value)) saved++;
  if (saved > 0) console.log(chalk.dim(`    ✓ ${saved} var(s) saved to ${getShellConfigPath()}`));
  if (saved < collected.size) process.exitCode = 1;
}

async function confirmAndApplyVars(serverName: string, collected: Map<string, string>): Promise<boolean> {
  // Phase 2: Confirm and apply all at once
  // Key names only: not even a masked preview of a value.
  console.log(chalk.bold(`\n  Review — ${serverName}:`));
  for (const varName of collected.keys()) console.log(`    ${chalk.cyan(varName)}`);

  let shouldSave: boolean;
  try {
    shouldSave = await confirm({
      message: `  Save ${collected.size} var(s) to ${getShellConfigPath()}?`,
      default: true,
    });
  } catch (error) {
    if (error instanceof ExitPromptError) {
      console.log(chalk.yellow(`\n  ✗ Setup cancelled for ${serverName}. No changes were made.\n`));
      return false;
    }
    throw error;
  }

  // Phase 3: Commit — set process.env and optionally write to shell config
  for (const [varName, value] of collected) {
    process.env[varName] = value;
  }

  if (shouldSave) {
    saveVars(collected);
  } else {
    console.log(
      chalk.dim(`    ℹ Set for this session only. To keep them, add these lines to ${getShellConfigPath()}:`),
    );
    for (const varName of collected.keys()) console.log(chalk.dim(`      export ${varName}="…"`));
  }

  console.log(`  ${ICON_SUCCESS} ${serverName} configured.\n`);
  return true;
}

/** Render the server-level setup link as a blue underlined clickable URL, if set. */
function printSetupLink(server: McpServerStatus): void {
  if (!server.setupLink) return;
  console.log(`  ${chalk.blue("→")} Setup guide: ${chalk.underline(server.setupLink)}`);
}

/** Prompt the user for all required env vars and optionally write them to the shell config. Returns false if cancelled. */
export async function setupServerEnvVars(server: McpServerStatus): Promise<boolean> {
  console.log(chalk.bold(`\n  Configuring ${server.name}:`));
  if (server.note) console.log(chalk.dim(`  ${server.note}`));
  printSetupLink(server);
  console.log(chalk.dim("  Press Ctrl+C at any prompt to cancel — nothing will be saved.\n"));

  const varsToSetup = server.requiredVars;
  const missingSet = new Set(server.missingVars);

  if (missingSet.size < varsToSetup.length) {
    const alreadySet = varsToSetup.filter((v) => !missingSet.has(v));
    console.log(chalk.dim(`    Already set: ${alreadySet.join(", ")}`));
    console.log(chalk.yellow(`    Missing: ${server.missingVars.join(", ")}`));
    console.log(chalk.dim(`    All ${varsToSetup.length} var(s) will be configured together.\n`));
  }

  const instructions = getSetupInstructions(server.name);

  // Phase 1: Collect all values (no side effects)
  const collected = await collectEnvVarValues(server.name, varsToSetup, missingSet, instructions);
  if (!collected) return false; // cancelled

  return confirmAndApplyVars(server.name, collected);
}

/** Run the setup flow for a single named server (install if missing, configure env vars). */
export async function setupSingleServer(server: McpServerStatus): Promise<void> {
  console.log(chalk.bold(`\nSetup: ${server.name}\n`));
  console.log(`  ${server.description}`);
  if (server.note) console.log(chalk.dim(`  ${server.note}`));
  printSetupLink(server);
  console.log();

  try {
    if (!server.installed) {
      const shouldInstall = await confirm({
        message: `'${server.name}' is not installed. Install it first?`,
        default: true,
      });
      if (shouldInstall) await installAndSetupServer(server);
      return;
    }

    if (server.missingVars.length === 0) {
      console.log(`  ${ICON_SUCCESS} ${server.name} is fully configured.\n`);
      return;
    }

    await setupServerEnvVars(server);
  } catch (error) {
    if (error instanceof ExitPromptError) {
      console.log(chalk.yellow("\n  Setup cancelled. No changes were made.\n"));
      return;
    }
    throw error;
  }
}

/** Install a catalog server after configuring its env vars. */
async function installAndSetupServer(server: McpServerStatus): Promise<void> {
  const catalog = loadCatalog();
  const catalogServer = catalog.mcp_servers.find((s) => s.name === server.name);
  if (!catalogServer) return;

  // Setup env vars first so they're available during install
  if (server.missingVars.length > 0) {
    const completed = await setupServerEnvVars(server);
    if (!completed) return; // cancelled — don't install
  }

  console.log(chalk.dim(`  Installing ${server.name}...`));
  // Catalog entries can be stdio (command/args) OR http (url); the wizard
  // only writes the stdio side here. http transport carries through via
  // installMcpServer in cli-install.ts which uses the full catalog entry.
  await addMcpServer(
    catalogServer.name,
    catalogServer.command ?? "",
    catalogServer.args ?? [],
    catalogServer.env ?? {},
  );
}

/** Interactive multi-server selection and install from the catalog. */
export async function installSelectedServers(
  notInstalled: McpServerStatus[],
  statuses: McpServerStatus[],
): Promise<void> {
  const installNew = await confirm({
    message: `${notInstalled.length} additional servers available. Browse and install?`,
    default: false,
  });

  if (!installNew) return;

  const choices = notInstalled.map((server) => ({
    name: `${server.name} — ${server.description}`,
    value: server.name,
    checked: false,
  }));

  const selected = await checkbox({ message: "Select servers to install:", choices });

  for (const serverName of selected) {
    const serverStatus = statuses.find((s) => s.name === serverName);
    if (!serverStatus) continue;
    await installAndSetupServer(serverStatus);
  }
}
