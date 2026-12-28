import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import chalk from "chalk";
import { errorMessage } from "../core/errors.js";
import { logSkipped } from "../core/logger.js";
import { readCrontabTable, writeCrontabTable } from "../core/user-scheduler.js";
import { ICON_SUCCESS } from "../ui/output.js";
import { expandHome } from "../utils.js";
import { AUTO_SYNC_INTERVAL_MINUTES, buildFixArgs, getLogDir } from "./scheduler-paths.js";

const CRON_MARKER = "# agentbrew auto-sync";

function shellWord(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** cron starts jobs with PATH=/usr/bin:/bin, so the line names Node and sets the PATH itself. */
function getCronEntry(): string {
  const [node, cli, verb] = buildFixArgs();
  const path = [dirname(node), "/usr/local/bin", "/usr/bin", "/bin", expandHome("~/.local/bin")].join(":");
  const log = shellWord(`${getLogDir()}/cron.log`);
  const command = `PATH=${shellWord(path)} ${shellWord(node)} ${shellWord(cli)} ${verb} >> ${log} 2>&1`;
  // cron reads an unescaped % as a newline.
  return `*/${AUTO_SYNC_INTERVAL_MINUTES} * * * * ${command.replaceAll("%", "\\%")} ${CRON_MARKER}`;
}

/**
 * The present table, or why it cannot be read. Only `no crontab for <user>`
 * means empty: a write after any other failure would drop the user's jobs.
 */
function readCrontab(): { table: string; error?: undefined } | { table?: undefined; error: string } {
  try {
    return { table: readCrontabTable({ env: { ...process.env, LC_ALL: "C" } }) };
  } catch (e) {
    const stderr = String((e as { stderr?: unknown }).stderr ?? "").trim();
    if (/no crontab for /u.test(`${stderr}\n${errorMessage(e)}`)) return { table: "" };
    logSkipped("sync/cron/execFileSync", e);
    return { error: stderr || errorMessage(e) };
  }
}

function reportUnreadable(reason: string): void {
  console.error(chalk.red(`Cannot read your crontab, so it was not changed: ${reason}`));
  console.log(chalk.dim("  Check `crontab -l`, then run the command again."));
}

function withoutAgentbrewLines(table: string): string {
  return table
    .split("\n")
    .filter((line) => !line.includes(CRON_MARKER))
    .join("\n");
}

/** True when `crontab` is on PATH; a bare Linux box can have neither it nor systemctl. */
export function hasCrontab(): boolean {
  try {
    execFileSync("which", ["crontab"], { stdio: "pipe", timeout: 5_000 });
    return true;
  } catch (e) {
    logSkipped("sync/cron/hasCrontab", e);
    return false;
  }
}

/** Install or rewrite the cron job that runs drift repair. True when the job is in the table. */
export async function installCron(): Promise<boolean> {
  const logDir = getLogDir();
  mkdirSync(logDir, { recursive: true });

  const { table: existing, error } = readCrontab();
  if (existing === undefined) {
    reportUnreadable(error);
    return false;
  }
  const entry = getCronEntry();
  const present = existing.split("\n").filter((line) => line.includes(CRON_MARKER));
  if (present.length === 1 && present[0] === entry) {
    console.log(chalk.yellow("cron job already installed."));
    return true;
  }

  const newCrontab = `${withoutAgentbrewLines(existing).trimEnd()}\n${entry}\n`;
  try {
    const result = writeCrontabTable(newCrontab);
    if (!result) {
      console.log(chalk.yellow("cron job not installed: HOME is not your home folder, and crontab is per user."));
      console.log(chalk.dim(`  Add manually: ${getCronEntry()}`));
      return false;
    }
    if (result.status !== 0 || result.error) {
      const msg = result.stderr?.toString().trim() || result.error?.message || "unknown error";
      console.error(chalk.red(`Failed to install cron job: ${msg}`));
      console.log(chalk.dim(`  Add manually: ${getCronEntry()}`));
      return false;
    }
    console.log(`${ICON_SUCCESS} cron job installed.`);
    console.log("  Auto-repair runs every 30 minutes.");
    console.log(`  Logs: ${logDir}/`);
    return true;
  } catch (e) {
    logSkipped("sync/cron/log", e);
    console.error(chalk.red("Failed to install cron job."));
    console.log(chalk.dim(`  Add manually: ${getCronEntry()}`));
    return false;
  }
}

/** Uninstall the cron job that runs drift repair. */
export async function uninstallCron(): Promise<void> {
  const { table: existing, error } = readCrontab();
  if (existing === undefined) {
    reportUnreadable(error);
    return;
  }
  if (!existing.includes(CRON_MARKER)) {
    console.error(chalk.yellow("cron job not installed."));
    return;
  }

  const filtered = withoutAgentbrewLines(existing);

  try {
    const result = writeCrontabTable(filtered);
    if (!result) {
      console.log(chalk.yellow("crontab not changed: HOME is not your home folder, and crontab is per user."));
      return;
    }
    if (result.status !== 0 || result.error) {
      const msg = result.stderr?.toString().trim() || result.error?.message || "unknown error";
      console.error(chalk.red(`Failed to update crontab: ${msg}`));
      console.log(chalk.dim("  Try manually: crontab -e"));
      return;
    }
    console.log(`${ICON_SUCCESS} cron job uninstalled.`);
  } catch (e) {
    logSkipped("sync/cron/log", e);
    console.error(chalk.red("Failed to update crontab."));
    console.log(chalk.dim("  Try manually: crontab -e"));
  }
}

/** Returns true when the agentbrew cron marker is present in the user's crontab. */
export function isCronInstalled(): boolean {
  return readCrontab().table?.includes(CRON_MARKER) ?? false;
}
