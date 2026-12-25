import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { findExecutable } from "../core/agent-runtime.js";
import { detectOrcaHost } from "../core/hosts.js";
import { logSkipped } from "../core/logger.js";
import { VENDOR_NEUTRAL_SKILLS_DIR } from "../types.js";
import { expandHome } from "../utils.js";

export const ORCA_SKILL_SOURCE = "orca-bundled";

function findOrca(): string | undefined {
  const {
    ORCA_CLI_COMMAND: command,
    ORCA_CLI_BIN_DIR: binDir,
    ORCA_DEV_REPO_ROOT: devRoot,
    PATH: path = "",
  } = process.env;
  if (command) {
    return isAbsolute(command) ? findExecutable(basename(command), dirname(command)) : findExecutable(command, path);
  }
  const suffix = process.platform === "win32" ? ".exe" : "";
  const fromSession = findExecutable(`orca${suffix}`, binDir ?? "");
  if (fromSession) return fromSession;
  if (devRoot) return findExecutable(`orca-dev${suffix}`, path);
  const host = detectOrcaHost();
  const bundled = host?.appPath && findExecutable("orca", join(host.appPath, "Contents", "Resources", "bin"));
  // Outside Orca on Linux, bare `orca` can start the GNOME screen reader.
  const binary = process.platform === "linux" && !host?.inSession ? "orca-ide" : `orca${suffix}`;
  return bundled || findExecutable(binary, path);
}

interface OrcaSkillSummary {
  changedCount: number;
  leftAloneCount: number;
}

interface OrcaSkillRefresh {
  scope: "global" | "project";
  summary?: OrcaSkillSummary;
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
  if (
    !result.summary ||
    !Number.isSafeInteger(result.summary.changedCount) ||
    !Number.isSafeInteger(result.summary.leftAloneCount) ||
    (verb === "install" && result.notInstalled?.length)
  ) {
    throw new Error(`The installed Orca CLI did not complete the bundled skill ${verb}.`);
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

// Guide names that the Orca CLI bundles.
const ORCA_GUIDE_NAME = /^(orca-.+|orchestration|jira-tickets|linear-tickets)$/;

function hasNativeSkillFolders(base: string): boolean {
  // Orca writes real folders. Agentbrew deploys symlinks.
  const folders = (agentDir: string) => {
    const root = join(base, agentDir, "skills");
    return existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()) : [];
  };
  // A guide installed for Claude alone has no shared copy. The Claude directory also
  // holds the user's own skills, so only Orca guide names count there.
  if (folders(".agents").length > 0) return true;
  try {
    return folders(".claude").some(({ name }) => ORCA_GUIDE_NAME.test(name));
  } catch (e) {
    // A file or an unreadable directory holds no guides. An Orca update cannot fix it.
    logSkipped("catalog/orca-skills/readdirSync", e);
    return false;
  }
}

export async function refreshOrcaSkills(projectDir = process.cwd()): Promise<OrcaSkillRefresh[]> {
  const scopes = [
    { scope: "global", base: expandHome("~"), localDir: undefined },
    { scope: "project", base: projectDir, localDir: projectDir },
  ] as const;
  let executable: string | undefined;
  const results: OrcaSkillRefresh[] = [];
  for (const { scope, base, localDir } of scopes) {
    try {
      if (!hasNativeSkillFolders(base)) continue;
      executable ??= findOrca();
      if (!executable) break;
      // Update touches existing copies and preserves edits without --force.
      const summary = await runOrcaSkills(executable, "update", ["--all"], localDir);
      results.push({ scope, summary });
    } catch {
      results.push({ scope });
    }
  }
  return results;
}
