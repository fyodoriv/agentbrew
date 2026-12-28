import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname } from "node:path";
import chalk from "chalk";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { errorMessage } from "../core/errors.js";
import { launchdTargetsThisHome, runLaunchctl } from "../core/launchctl.js";
import { logSkipped } from "../core/logger.js";
import {
  ensurePlistLocale,
  extractPlistPath,
  extractPlistProgramArguments,
  listAgentbrewLaunchAgentPlists,
  plistManagesOwnPath,
  plistNodeBinDir,
  plistPathHasNode,
  setPlistPath,
} from "../drift-checks/launchagent-path.js";
import { isLabelDisabledInLaunchctlOutput } from "../memory/launchagent.js";
import { ICON_SUCCESS } from "../ui/output.js";
import { expandHome } from "../utils.js";
import { queuedRepairCommand } from "./scheduled-repair-command.js";
import {
  AUTO_SYNC_INTERVAL_SECONDS,
  buildLaunchAgentFixArgs,
  buildLaunchAgentPath,
  getLogDir,
  LAUNCHAGENT_LANG,
} from "./scheduler-paths.js";

// ── Timeout constant ─────────────────────────────────────────────

/** Timeout in milliseconds for `launchctl` subcommands (10 seconds). */
const LAUNCHCTL_TIMEOUT_MS = 10_000;

/** launchd label of the auto-repair LaunchAgent. */
export const LAUNCHAGENT_LABEL = "com.agentbrew.check";

function getLaunchAgentPath(): string {
  return expandHome(`~/Library/LaunchAgents/${LAUNCHAGENT_LABEL}.plist`);
}

const LEGACY_PLIST_NAMES = ["com.agentbrew.watch", "com.agentbrew.drift"];

function getLegacyPlistPaths(): string[] {
  return LEGACY_PLIST_NAMES.map((name) => expandHome(`~/Library/LaunchAgents/${name}.plist`));
}

function buildPlistContent(): string {
  const home = expandHome("~");
  const pathValue = buildLaunchAgentPath(home);
  const fixArgs = buildLaunchAgentFixArgs();
  const programArgsXml = fixArgs.map((arg) => `        <string>${arg}</string>`).join("\n");
  // Keep AGENTBREW_NODE_BIN in the job's env, so a rewrite from inside the job
  // picks the same Node (#356).
  const nodeOverride = process.env.AGENTBREW_NODE_BIN?.trim();
  const nodeOverrideXml =
    nodeOverride && (queuedRepairCommand(fixArgs)?.node ?? fixArgs[0]) === nodeOverride
      ? `\n        <key>AGENTBREW_NODE_BIN</key>\n        <string>${nodeOverride}</string>`
      : "";
  // WorkingDirectory must not be `/` (launchd default). MCP smoke probes inherit
  // this cwd — tasks-mcp used to recurse from `/` and peg the CPU with `fd`.
  const workingDirectory = getLogDir();
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.agentbrew.check</string>
    <key>ProgramArguments</key>
    <array>
${programArgsXml}
    </array>
    <key>WorkingDirectory</key>
    <string>${workingDirectory}</string>
    <key>StartInterval</key>
    <integer>${AUTO_SYNC_INTERVAL_SECONDS}</integer>
    <key>StandardOutPath</key>
    <string>LOGDIR/launchagent.log</string>
    <key>StandardErrorPath</key>
    <string>LOGDIR/launchagent.err</string>
    <key>RunAtLoad</key>
    <true/>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${pathValue}</string>
        <key>LANG</key>
        <string>${LAUNCHAGENT_LANG}</string>
        <key>HOME</key>
        <string>${home}</string>${nodeOverrideXml}
    </dict>
</dict>
</plist>`;
}

/** Remove stale legacy LaunchAgents before installing the current one. */
export function cleanupLegacyAgents(): number {
  let removed = 0;
  for (const plistPath of getLegacyPlistPaths()) {
    if (!existsSync(plistPath)) continue;
    try {
      runLaunchctl(["unload", plistPath], { stdio: "pipe", timeout: LAUNCHCTL_TIMEOUT_MS });
    } catch (e) {
      logSkipped("sync/launchagent/execFileSync", e);
      // May not be loaded
    }
    try {
      unlinkSync(plistPath);
      removed++;
    } catch (e) {
      logSkipped("sync/launchagent/unlinkSync", e);
      // Best effort
    }
  }
  return removed;
}

/** True when this process runs inside the launchd job `label`. launchd sets
 *  XPC_SERVICE_NAME to the job label in every process it starts for a job. */
function runsInsideJob(label: string): boolean {
  return process.env.XPC_SERVICE_NAME === label;
}

/**
 * Reload `plistPath` after this process exits (#356). `launchctl unload` on
 * the job this process runs in kills the process before `launchctl load`
 * runs, so the job would stay unloaded until the next login. A detached
 * shell (its own process group, so it outlives the job) waits for this
 * process to exit, then unloads and loads the plist.
 */
function reloadAfterExit(plistPath: string): void {
  if (!launchdTargetsThisHome()) return;
  const script = 'while kill -0 "$1" 2>/dev/null; do sleep 1; done; launchctl unload "$0"; launchctl load "$0"';
  try {
    spawn("/bin/sh", ["-c", script, plistPath, String(process.pid)], { detached: true, stdio: "ignore" }).unref();
  } catch (e) {
    logSkipped("sync/launchagent/reload-after-exit", e);
  }
}

/** The first absolute ProgramArguments entry of the auto-repair plist that no
 *  longer exists, such as a Node that `brew cleanup` deleted. */
export function missingLaunchAgentProgram(): string | undefined {
  let content: string;
  try {
    content = readFileSync(getLaunchAgentPath(), "utf-8");
  } catch {
    return undefined;
  }
  return extractPlistProgramArguments(content).find((arg) => arg.startsWith("/") && !existsSync(arg));
}

/** Reload a LaunchAgent after plist mutation. False means the job is not loaded. */
function reloadLaunchAgentPlist(plistPath: string): boolean {
  try {
    runLaunchctl(["unload", plistPath], { stdio: "pipe", timeout: LAUNCHCTL_TIMEOUT_MS });
  } catch (e) {
    logSkipped("sync/launchagent/reload-unload", e);
  }
  const label = basename(plistPath, ".plist");
  const domain = `gui/${userInfo().uid}`;
  // A job the user disabled stays unloaded, and that is not a failure.
  if (!launchctlSucceeds(["load", plistPath])) return isJobDisabled(domain, label);
  // `launchctl load` exits 0 even when launchd refuses the job, so confirm it is loaded.
  // Under a scratch HOME nothing was loaded, so there is nothing to confirm.
  if (!launchdTargetsThisHome() || launchctlSucceeds(["print", `${domain}/${label}`])) return true;
  return isJobDisabled(domain, label);
}

/** Write a plist and reload its job. Returns why it failed, so one bad plist never stops the others. */
function rewritePlist(plistPath: string, content: string): string | undefined {
  try {
    writeFileAtomicSync(plistPath, content, "utf-8");
  } catch (e) {
    return `not rewritten: ${errorMessage(e)}`;
  }
  if (reloadLaunchAgentPlist(plistPath)) return undefined;
  return `rewritten, but the job did not load. Run: launchctl load "${plistPath}"`;
}

/**
 * Update every com.agentbrew.* LaunchAgent whose PATH lacks the required
 * node + dotfiles/bin prefixes or that sets no locale. Skips
 * com.agentbrew.check — installLaunchAgent rewrites that plist wholesale.
 */
export async function repairAgentbrewLaunchAgentPaths(): Promise<{
  repaired: number;
  failed: { plist: string; reason: string }[];
}> {
  const failed: { plist: string; reason: string }[] = [];
  if (process.platform !== "darwin") return { repaired: 0, failed };

  const home = expandHome("~");
  const checkPlist = getLaunchAgentPath();
  let repaired = 0;

  for (const plistPath of listAgentbrewLaunchAgentPlists()) {
    if (plistPath === checkPlist) continue;

    let content: string;
    try {
      content = readFileSync(plistPath, "utf-8");
    } catch {
      continue;
    }

    const pathValue = extractPlistPath(content);
    if (!pathValue) continue;

    const withPath =
      plistManagesOwnPath(plistPath) || plistPathHasNode(pathValue, home, content)
        ? content
        : setPlistPath(content, buildLaunchAgentPath(home, plistNodeBinDir(content)));
    const updated = ensurePlistLocale(withPath);
    if (updated === content) continue;

    const reason = rewritePlist(plistPath, updated);
    if (reason) {
      failed.push({ plist: plistPath, reason });
      continue;
    }
    repaired++;
    console.log(`${ICON_SUCCESS} Repaired environment in ${plistPath}`);
  }

  return { repaired, failed };
}

/** Install the macOS LaunchAgent that runs drift repair every 30 minutes. */
export async function installLaunchAgent(): Promise<void> {
  const cleaned = cleanupLegacyAgents();
  if (cleaned > 0) {
    console.log(chalk.dim(`  Removed ${cleaned} legacy LaunchAgent(s).`));
  }

  const plistPath = getLaunchAgentPath();
  const logDir = getLogDir();
  mkdirSync(dirname(plistPath), { recursive: true });
  mkdirSync(logDir, { recursive: true });

  const content = buildPlistContent().replace(/LOGDIR/g, logDir);

  if (!launchdTargetsThisHome()) {
    writeFileAtomicSync(plistPath, content, "utf-8");
    console.log(`${ICON_SUCCESS} LaunchAgent written; launchd not changed, because HOME is not your home folder.`);
    console.log(`  Plist: ${plistPath}`);
    return;
  }

  if (runsInsideJob(LAUNCHAGENT_LABEL)) {
    // `agentbrew fix` inside the job itself: never unload the running job.
    // An unchanged plist needs no reload, which also stops a reload loop.
    if (readFileOrEmpty(plistPath) === content) return;
    writeFileAtomicSync(plistPath, content, "utf-8");
    reloadAfterExit(plistPath);
    console.log(`${ICON_SUCCESS} LaunchAgent rewritten; it reloads after this run ends.`);
    return;
  }

  writeFileAtomicSync(plistPath, content, "utf-8");

  try {
    runLaunchctl(["unload", plistPath], { stdio: "pipe", timeout: LAUNCHCTL_TIMEOUT_MS });
  } catch (e) {
    logSkipped("sync/launchagent/execFileSync", e);
    // May not be loaded yet
  }

  try {
    runLaunchctl(["load", plistPath], { stdio: "pipe", timeout: LAUNCHCTL_TIMEOUT_MS });
  } catch (e) {
    logSkipped("sync/launchagent/load", e);
  }

  // `launchctl load` exits 0 even when launchd refuses the job, so confirm it is loaded.
  const domain = `gui/${userInfo().uid}`;
  if (launchctlSucceeds(["print", `${domain}/${LAUNCHAGENT_LABEL}`])) {
    console.log(`${ICON_SUCCESS} LaunchAgent installed and loaded.`);
    console.log("  Auto-repair runs every 30 minutes.");
    console.log(`  Plist: ${plistPath}`);
    console.log(`  Logs: ${logDir}/`);
  } else if (isJobDisabled(domain, LAUNCHAGENT_LABEL)) {
    console.error(
      chalk.yellow(`LaunchAgent written, but launchd has ${LAUNCHAGENT_LABEL} disabled, so it will not run.`),
    );
    console.log(
      `  If that is not on purpose: launchctl enable ${domain}/${LAUNCHAGENT_LABEL}, then rerun this command.`,
    );
  } else {
    console.error(chalk.yellow("LaunchAgent created but could not be loaded."));
    console.log(`  Load manually: launchctl load "${plistPath}"`);
  }
}

function readFileOrEmpty(path: string): string {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return "";
  }
}

function launchctlSucceeds(args: string[]): boolean {
  try {
    runLaunchctl(args, { stdio: "pipe", timeout: LAUNCHCTL_TIMEOUT_MS });
    return true;
  } catch (e) {
    logSkipped(`sync/launchagent/${args[0]}`, e);
    return false;
  }
}

function isJobDisabled(domain: string, label: string): boolean {
  try {
    const output = runLaunchctl(["print-disabled", domain], {
      encoding: "utf-8",
      stdio: "pipe",
      timeout: LAUNCHCTL_TIMEOUT_MS,
    });
    return isLabelDisabledInLaunchctlOutput(String(output), label);
  } catch (e) {
    logSkipped("sync/launchagent/print-disabled", e);
    return false;
  }
}

/** Uninstall the macOS LaunchAgent and remove the plist file. */
export async function uninstallLaunchAgent(): Promise<void> {
  const plistPath = getLaunchAgentPath();

  if (!existsSync(plistPath)) {
    console.error(chalk.yellow("LaunchAgent not installed."));
    return;
  }

  try {
    runLaunchctl(["unload", plistPath], { stdio: "pipe", timeout: LAUNCHCTL_TIMEOUT_MS });
  } catch (e) {
    logSkipped("sync/launchagent/execFileSync", e);
    // May not be loaded
  }

  unlinkSync(plistPath);
  console.log(`${ICON_SUCCESS} LaunchAgent uninstalled.`);
}

/** Returns true when the macOS LaunchAgent plist is present on disk. */
export function isLaunchAgentInstalled(): boolean {
  return existsSync(getLaunchAgentPath());
}

/** Returns the paths of any legacy LaunchAgent plists currently on disk. */
export function getLegacyPlistsOnDisk(): string[] {
  return getLegacyPlistPaths().filter((p) => existsSync(p));
}

/** Returns the path to the LaunchAgent plist for display in status output. */
export function getLaunchAgentPlistPath(): string {
  return getLaunchAgentPath();
}
