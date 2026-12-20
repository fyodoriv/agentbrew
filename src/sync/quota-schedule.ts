import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { launchdTargetsThisHome, probeLaunchctl, runLaunchctl } from "../core/launchctl.js";

const label = "com.agentbrew.quota-sprint";
export const LEGACY_QUOTA_PLIST = `${label}.plist`;
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Retain the old command so an owner can remove a previously installed timer. */
export function quotaSchedule(mode: string, state: string): void {
  if (mode === "on") throw new Error("Quota sprint now runs in the foreground. Use the skill's watch command.");
  if (!["inspect", "off"].includes(mode) || !isAbsolute(state))
    throw new Error("Expected inspect or off and an absolute sprint directory");
  if (process.platform !== "darwin" || !launchdTargetsThisHome()) throw new Error("Use the signed-in Mac user's home");

  const file = join(homedir(), "Library/LaunchAgents", LEGACY_QUOTA_PLIST);
  const service = `gui/${process.getuid?.()}/${label}`;
  const loaded = probeLaunchctl(["print", service], 10_000);
  if (!loaded) throw new Error("Could not inspect the quota schedule");
  const old = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  if (old !== undefined && !old.includes(`<key>SPRINT_DIR</key><string>${xml(state)}</string>`))
    throw new Error("A different sprint directory owns the schedule");
  if (loaded.status === 0 && old === undefined)
    throw new Error("The loaded quota schedule has no ownership plist. Review it before stopping.");
  if (mode === "inspect") return;
  if (loaded.status === 0) runLaunchctl(["bootout", service], { timeout: 10_000 });
  if (old !== undefined) unlinkSync(file);
}
