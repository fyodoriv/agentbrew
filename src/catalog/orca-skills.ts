import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { findExecutable } from "../core/agent-runtime.js";
import { detectOrcaHost } from "../core/hosts.js";
import { VENDOR_NEUTRAL_SKILLS_DIR } from "../types.js";
import { expandHome } from "../utils.js";

export const ORCA_SKILL_SOURCE = "orca-bundled";

function findOrca(): string | undefined {
  const command = process.env.ORCA_CLI_COMMAND;
  const configured = command && isAbsolute(command) ? findExecutable(basename(command), dirname(command)) : undefined;
  const fromSession = configured ?? findExecutable("orca", process.env.ORCA_CLI_BIN_DIR ?? "");
  if (fromSession) return fromSession;
  const app = detectOrcaHost()?.appPath;
  const bundled = app && findExecutable("orca", join(app, "Contents", "Resources", "bin"));
  return bundled || findExecutable(process.platform === "win32" ? "orca.exe" : "orca", process.env.PATH ?? "");
}

interface OrcaSkillSummary {
  changedCount: number;
  leftAloneCount: number;
}

async function runOrcaSkills(
  executable: string,
  verb: "install" | "update",
  selector: string[],
  localDir?: string,
): Promise<OrcaSkillSummary> {
  const env = { ...process.env };
  delete env.ORCA_PAIRING_CODE;
  delete env.ORCA_ENVIRONMENT;
  const args = ["skills", verb, ...selector, "--json", ...(localDir ? ["--local"] : [])];
  const { stdout } = await promisify(execFile)(executable, args, {
    env,
    cwd: localDir,
    timeout: 20_000,
    maxBuffer: 1024 * 1024,
  });
  const result = JSON.parse(stdout) as { summary?: OrcaSkillSummary; notInstalled?: string[] };
  if (!result.summary || (verb === "install" && result.notInstalled?.length)) {
    throw new Error("The installed Orca CLI did not install the requested bundled skill.");
  }
  return { changedCount: result.summary.changedCount, leftAloneCount: result.summary.leftAloneCount };
}

export function orcaSkillPath(name: string): string {
  return join(expandHome(VENDOR_NEUTRAL_SKILLS_DIR), name, "SKILL.md");
}

export async function installOrcaSkill(name: string, localDir?: string): Promise<OrcaSkillSummary> {
  const executable = findOrca();
  if (!executable) throw new Error("Orca CLI is unavailable.");
  return runOrcaSkills(executable, "install", ["--skill", name], localDir);
}

function hasNativeSkillFolders(root: string): boolean {
  // Orca writes real folders in the shared directory. Agentbrew deploys symlinks.
  return existsSync(root) && readdirSync(root, { withFileTypes: true }).some((entry) => entry.isDirectory());
}

export async function refreshOrcaSkills(projectDir = process.cwd()): Promise<OrcaSkillSummary[]> {
  const hasGlobal = hasNativeSkillFolders(expandHome(VENDOR_NEUTRAL_SKILLS_DIR));
  const hasLocal = hasNativeSkillFolders(join(projectDir, ".agents", "skills"));
  if (!hasGlobal && !hasLocal) return [];
  const executable = findOrca();
  if (!executable) return [];

  // Orca updates only existing copies and preserves customized folders without --force.
  const results: OrcaSkillSummary[] = [];
  if (hasGlobal) results.push(await runOrcaSkills(executable, "update", ["--all"]));
  if (hasLocal) results.push(await runOrcaSkills(executable, "update", ["--all"], projectDir));
  return results;
}
