import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { launchdTargetsThisHome, probeLaunchctl, runLaunchctl } from "../core/launchctl.js";

const label = "com.agentbrew.quota-sprint";
export const LEGACY_QUOTA_PLIST = `${label}.plist`;
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Retain the old command so an owner can remove a previously installed timer. */
export function quotaSchedule(mode: string, state: string): void {
  if (mode === "on") throw new Error("Quota sprint now runs in the foreground. Use the skill's watch command.");
  if (mode !== "off" || !isAbsolute(state)) throw new Error("Expected off and an absolute sprint directory");
  if (process.platform !== "darwin" || !launchdTargetsThisHome()) throw new Error("Use the signed-in Mac user's home");

  const file = join(homedir(), "Library/LaunchAgents", LEGACY_QUOTA_PLIST);
  const service = `gui/${process.getuid?.()}/${label}`;
  const status = probeLaunchctl(["print", service], 10_000)?.status;
  if (status !== 0 && status !== 113) {
    throw new Error("Could not inspect the quota schedule");
  }
  const old = existsSync(file) ? readFileSync(file) : undefined;
  if (!old) {
    if (status === 0) {
      throw new Error("The loaded quota schedule has no ownership plist. Confirm its owner before manual bootout.");
    }
    return;
  }
  if (!old.toString("utf8").includes(`<key>SPRINT_DIR</key><string>${xml(state)}</string>`)) {
    throw new Error("A different sprint directory owns the schedule");
  }

  const backupRoot = join(homedir(), ".local", "state", "agentbrew", "backups");
  mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replaceAll(":", "-");
  const backup = join(mkdtempSync(join(backupRoot, `${stamp}-quota-sprint-`)), LEGACY_QUOTA_PLIST);
  writeFileSync(backup, old, { flag: "wx", mode: 0o600 });

  if (status === 0) {
    runLaunchctl(["bootout", service], { timeout: 10_000 });
    if (probeLaunchctl(["print", service], 10_000)?.status !== 113) {
      throw new Error(`Could not confirm the quota job unloaded. Backup: ${backup}`);
    }
    console.log(`Unloaded legacy quota job ${service}.`);
  }
  unlinkSync(file);
  console.log(`Removed legacy quota plist. Backup: ${backup}`);
}
