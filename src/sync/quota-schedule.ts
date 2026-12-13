import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { launchdTargetsThisHome, probeLaunchctl, runLaunchctl } from "../core/launchctl.js";
import { INSTALLED_SKILLS_DIR } from "../paths.js";
import { expandHome } from "../utils.js";
import { buildLaunchAgentPath } from "./scheduler-paths.js";

const label = "com.agentbrew.quota-sprint";
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function validate(mode: string, state: string): void {
  if (!["on", "off"].includes(mode) || !isAbsolute(state))
    throw new Error("Expected on/off and absolute sprint directory");
  if (process.platform !== "darwin" || !launchdTargetsThisHome()) throw new Error("Use the signed-in Mac user's home");
}

export function quotaSchedule(mode: string, state: string): void {
  validate(mode, state);
  const script = join(expandHome(INSTALLED_SKILLS_DIR), "quota-sprint/scripts/sprint.sh");
  const file = join(homedir(), "Library/LaunchAgents", `${label}.plist`);
  const domain = `gui/${process.getuid?.()}`;
  const loaded = probeLaunchctl(["print", `${domain}/${label}`], 10_000);
  if (!loaded) throw new Error("Could not inspect the quota schedule");
  const old = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (old && !old.includes(`<key>SPRINT_DIR</key><string>${xml(state)}</string>`))
    throw new Error("A different sprint directory owns the schedule");
  if (mode === "off") {
    if (loaded.status === 0) runLaunchctl(["bootout", `${domain}/${label}`], { timeout: 10000 });
    if (old) unlinkSync(file);
    return;
  }
  if (!existsSync(script)) throw new Error("Install the quota-sprint skill first");
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>${xml(script)}</string><string>pace</string><string>--scheduled</string></array>
<key>StartInterval</key><integer>60</integer>
<key>EnvironmentVariables</key><dict>
<key>SPRINT_DIR</key><string>${xml(state)}</string>
<key>HOME</key><string>${xml(homedir())}</string>
<key>PATH</key><string>${xml(buildLaunchAgentPath(homedir()))}</string>
</dict>
<key>StandardOutPath</key><string>${xml(join(state, "schedule.log"))}</string>
<key>StandardErrorPath</key><string>${xml(join(state, "schedule.err"))}</string>
</dict></plist>
`;
  if (loaded.status === 0 && old !== content) throw new Error("Switch off the existing schedule before replacing it");
  mkdirSync(dirname(file), { recursive: true });
  if (old !== content) writeFileAtomicSync(file, content, { mode: 0o600 });
  if (loaded.status !== 0) runLaunchctl(["bootstrap", domain, file], { timeout: 10000 });
}
