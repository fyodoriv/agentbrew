import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { swapDirectory } from "../core/swap-directory.js";

export function projectSkillRelativePath(skillName: string): string {
  return join(".agentbrew", "skills", skillName);
}

/** Copy and register skill files. Protected installs own only a new leaf for this invocation. */
export function copySkillDirectory(
  source: string,
  destination: string,
  preserveExisting = false,
  register?: () => void,
): boolean {
  if (!preserveExisting) {
    if (existsSync(destination)) rmSync(destination, { recursive: true, force: true });
    mkdirSync(destination, { recursive: true });
    cpSync(source, destination, { recursive: true });
    register?.();
    return true;
  }

  mkdirSync(dirname(destination), { recursive: true });
  try {
    mkdirSync(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }

  const created = lstatSync(destination);
  try {
    cpSync(source, destination, { recursive: true, force: false, errorOnExist: true });
    register?.();
  } catch (error) {
    const current = lstatSync(destination, { throwIfNoEntry: false });
    if (current?.dev === created.dev && current.ino === created.ino) {
      rmSync(destination, { recursive: true, force: true });
    }
    throw error;
  }
  return true;
}

/** Keep both trees below a hidden wrapper so an interrupted copy is never a skill. */
export function replaceCachedSkill(source: string, destination: string): void {
  const previous = lstatSync(destination, { throwIfNoEntry: false });
  const name = basename(destination);
  if (previous?.isSymbolicLink()) throw new Error(`Cannot refresh linked skill ${name}.`);
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  let staging: string | undefined;
  let published = false;
  try {
    staging = mkdtempSync(join(parent, `.refresh-${name}-`));
    const next = join(staging, "next");
    cpSync(source, next, { recursive: true });
    swapDirectory(next, destination, previous ? join(staging, "previous") : undefined);
    published = true;
  } catch (cause) {
    const current = lstatSync(destination, { throwIfNoEntry: false });
    if (previous && previous.dev === current?.dev && previous.ino === current.ino) {
      const reason =
        (cause as NodeJS.ErrnoException)?.code === "ENOSPC" ? " The disk is full. Free space and retry." : "";
      throw new Error(`Refresh failed. Previous ${name} version kept.${reason}`, { cause });
    }
    throw cause;
  } finally {
    // If rollback itself failed, the backup can be the only working copy.
    if (staging && (published || !existsSync(join(staging, "previous")))) {
      rmSync(staging, { recursive: true, force: true });
    }
  }
}
