import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { logSkipped } from "../core/logger.js";
import { probeSystemctlUser, runSystemctlUser, userSchedulersTargetThisHome } from "../core/user-scheduler.js";
import { ICON_SUCCESS } from "../ui/output.js";
import { expandHome } from "../utils.js";
import { AUTO_SYNC_INTERVAL_MINUTES, buildFixArgs, getLogDir, getNodeBinDir } from "./scheduler-paths.js";

function getSystemdUserDir(): string {
  return expandHome("~/.config/systemd/user");
}

function getSystemdServicePath(): string {
  return join(getSystemdUserDir(), "agentbrew-check.service");
}

function getSystemdTimerPath(): string {
  return join(getSystemdUserDir(), "agentbrew-check.timer");
}

/** One quoted ExecStart word; systemd expands `%` and `$` unless doubled. */
function unitWord(value: string): string {
  const escaped = value.replace(/["\\]/gu, "\\$&").replaceAll("%", "%%").replaceAll("$", "$$$$");
  return `"${escaped}"`;
}

function buildSystemdService(): string {
  const [node, cli, verb] = buildFixArgs();
  const nodeBinDir = getNodeBinDir();
  return `[Unit]
Description=agentbrew auto-repair sync

[Service]
Type=oneshot
ExecStart=${unitWord(node)} ${unitWord(cli)} ${verb}
Environment=PATH=${nodeBinDir}:/usr/local/bin:/usr/bin:/bin:%h/.local/bin
`;
}

function buildSystemdTimer(): string {
  return `[Unit]
Description=agentbrew periodic drift check

[Timer]
OnBootSec=5min
OnUnitActiveSec=${AUTO_SYNC_INTERVAL_MINUTES}min
Persistent=true

[Install]
WantedBy=timers.target
`;
}

/** Returns true when the systemctl binary is available on this system. */
export function hasSystemctl(): boolean {
  try {
    execFileSync("which", ["systemctl"], { stdio: "pipe", timeout: 5_000 });
    return true;
  } catch (e) {
    logSkipped("sync/systemd/execFileSync", e);
    return false;
  }
}

/** The link `systemctl --user enable` writes: proof that the timer was enabled. */
function getSystemdWantsPath(): string {
  return join(getSystemdUserDir(), "timers.target.wants", "agentbrew-check.timer");
}

/**
 * Stop a timer that an earlier install may have left running. False when it can
 * still run: the stop failed, or systemd cannot say and the timer was enabled.
 */
export function stopSystemdTimer(): boolean {
  const state = probeSystemctlUser(["is-active", "agentbrew-check.timer"], 5_000)?.stdout.trim();
  if (state === "inactive" || state === "failed" || state === "unknown") return true;
  // No answer (no user bus): only a timer that was enabled can be running.
  if (!state) return !existsSync(getSystemdWantsPath());
  try {
    runSystemctlUser(["disable", "--now", "agentbrew-check.timer"]);
    return true;
  } catch (e) {
    logSkipped("sync/systemd/stop", e);
    return false;
  }
}

/** Remove the enable link and both units after the timer is safe to remove. */
export function removeSystemdUnits(): void {
  for (const path of [getSystemdWantsPath(), getSystemdTimerPath(), getSystemdServicePath()])
    rmSync(path, { force: true });
}

/** Install the Linux systemd user timer. False when systemd could not enable it. */
export async function installSystemdTimer(): Promise<boolean> {
  const serviceDir = getSystemdUserDir();
  const logDir = getLogDir();
  mkdirSync(serviceDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });

  writeFileAtomicSync(getSystemdServicePath(), buildSystemdService(), "utf-8");
  writeFileAtomicSync(getSystemdTimerPath(), buildSystemdTimer(), "utf-8");

  if (!userSchedulersTargetThisHome()) {
    console.log(chalk.yellow("systemd units written; systemd not changed, because HOME is not your home folder."));
    console.log(`  Timer: ${getSystemdTimerPath()}`);
    return true;
  }

  try {
    runSystemctlUser(["daemon-reload"]);
    runSystemctlUser(["enable", "--now", "agentbrew-check.timer"]);
    console.log(`${ICON_SUCCESS} systemd timer installed and started.`);
    console.log("  Auto-repair runs every 30 minutes.");
    console.log(`  Service: ${getSystemdServicePath()}`);
    console.log(`  Timer: ${getSystemdTimerPath()}`);
    console.log(`  Logs: ${logDir}/`);
    return true;
  } catch (e) {
    logSkipped("sync/systemd/log", e);
    console.error(chalk.yellow("systemd units created but could not be enabled, so the timer is not running."));
    console.log("  Enable manually: systemctl --user enable --now agentbrew-check.timer");
    return false;
  }
}

/** Uninstall the Linux systemd user timer and remove the unit files. */
export async function uninstallSystemdTimer(): Promise<void> {
  const servicePath = getSystemdServicePath();
  const timerPath = getSystemdTimerPath();

  if (!existsSync(timerPath) && !existsSync(servicePath)) {
    console.error(chalk.yellow("systemd timer not installed."));
    return;
  }

  if (userSchedulersTargetThisHome() && !stopSystemdTimer()) {
    console.error(chalk.yellow("The systemd timer may still run. Kept both unit files."));
    console.error("  In a login session: systemctl --user disable --now agentbrew-check.timer");
    console.error("  Then: agentbrew auto-sync uninstall");
    process.exitCode = 1;
    return;
  }

  removeSystemdUnits();

  try {
    runSystemctlUser(["daemon-reload"]);
  } catch (e) {
    logSkipped("sync/systemd/execFileSync", e);
    // Best effort
  }

  if (!userSchedulersTargetThisHome()) {
    console.log(chalk.yellow("systemd units removed; systemd not changed, because HOME is not your home folder."));
    return;
  }
  console.log(`${ICON_SUCCESS} systemd timer uninstalled.`);
}

/** Returns true when the systemd timer unit file is present on disk. */
export function isSystemdTimerInstalled(): boolean {
  return existsSync(getSystemdTimerPath());
}
