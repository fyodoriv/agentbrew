/**
 * Repairs skill folders that hide a skill agentbrew ships (#2816). A copy is
 * replaced only when each of its files is an exact released version from this
 * clone's git history. Any other file is the person's edit, and the copy stays.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { basename, isAbsolute, join, posix } from "node:path";
import { confirm } from "@inquirer/prompts";
import chalk from "chalk";
import { logSkipped } from "./core/logger.js";
import { findAgentbrewRepoRoot } from "./core/repo-root.js";
import { BACKUPS_DIR } from "./paths.js";
import { collectShadowingSkills, type ShadowingSkill } from "./shadowing-skills.js";
import { loadState } from "./state.js";
import { backUpSkillCopy, syncSkills } from "./sync/skills-sync.js";
import { expandHome } from "./utils.js";

export const REPLACE_COPIES_COMMAND = "agentbrew sync --replace-old-copies";

/** The folders of this repo that hold the skills agentbrew ships. */
const SHIPPED_ROOTS = ["skill-plugins/dev", "skill-plugins/workflow"];
/** Files that a system or an interpreter writes. They are nobody's edit. */
const GENERATED = new Set([".DS_Store", "__pycache__"]);

/** `current` and `outdated` copies hold only released files. */
export type CopyKind = "current" | "outdated" | "edited" | "unverified";

export interface OldCopy extends ShadowingSkill {
  kind: CopyKind;
}

/** Git's blob id, so a file compares with history without a git call per file. */
function blobId(content: Buffer): string {
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/**
 * A link's id. An install can turn a relative link inside a skill into an
 * absolute one, so a target inside a folder of this skill's name reads as relative.
 */
function linkId(path: string, relative: string, name: string): string {
  let target = readlinkSync(path);
  const marker = `/${name}/`;
  const inside = isAbsolute(target) ? target.lastIndexOf(marker) : -1;
  if (inside >= 0) target = posix.relative(posix.dirname(relative), target.slice(inside + marker.length));
  return `link ${blobId(Buffer.from(target))}`;
}

/** Relative path to id. Null when the folder holds a special entry. */
function fileIds(dir: string, name: string): Map<string, string> | null {
  const files = new Map<string, string>();
  const pending = readdirSync(dir);
  for (let relative = pending.pop(); relative !== undefined; relative = pending.pop()) {
    const path = join(dir, relative);
    if (GENERATED.has(basename(relative))) continue;
    const stat = lstatSync(path);
    if (stat.isDirectory()) pending.push(...readdirSync(path).map((child) => `${relative}/${child}`));
    else if (stat.isFile()) files.set(relative, blobId(readFileSync(path)));
    else if (stat.isSymbolicLink()) files.set(relative, linkId(path, relative, name));
    else return null;
  }
  return files;
}

/** Every blob each file of a shipped skill ever had. Null without git history. */
function releasedIds(root: string, name: string): Map<string, Set<string>> | null {
  const paths = SHIPPED_ROOTS.map((shipped) => `${shipped}/${name}`);
  let log: string;
  try {
    log = execFileSync(
      "git",
      // `--relative` keeps paths right when the root is inside a larger repo.
      [
        "log",
        "-m",
        "--full-history",
        "--no-renames",
        "--no-abbrev",
        "--raw",
        "--format=",
        "--relative",
        "--",
        ...paths,
      ],
      { cwd: root, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch (error) {
    logSkipped("old-skill-copies/releasedIds", error);
    return null;
  }
  const released = new Map<string, Set<string>>();
  for (const line of log.split("\n")) {
    const match = line.match(/^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) \w+\t(.+)$/);
    const shipped = match && paths.find((path) => match[3].startsWith(`${path}/`));
    if (!match || !shipped) continue;
    const relative = match[3].slice(shipped.length + 1);
    const ids = released.get(relative) ?? new Set<string>();
    released.set(relative, ids.add(match[1] === "120000" ? `link ${match[2]}` : match[2]));
  }
  return released.size > 0 ? released : null;
}

function compareCopy(copy: string, name: string, root: string): CopyKind {
  const files = fileIds(copy, name);
  if (!files) return "edited";
  const shipped = SHIPPED_ROOTS.map((folder) => join(root, folder, name)).find((path) => existsSync(path));
  const current = shipped ? fileIds(shipped, name) : null;
  if (current?.size === files.size && [...files].every(([path, id]) => current.get(path) === id)) return "current";
  const released = releasedIds(root, name);
  if (!released) return "unverified";
  return [...files].every(([path, id]) => released.get(path)?.has(id)) ? "outdated" : "edited";
}

/** A copy that cannot be read or checked is `unverified`, so it stays. */
export function classifyCopy(copy: string, name: string, root: string | null): CopyKind {
  if (!root) return "unverified";
  try {
    return compareCopy(copy, name, root);
  } catch (error) {
    logSkipped("old-skill-copies/classifyCopy", error);
    return "unverified";
  }
}

/** Every folder that hides a built-in skill, with what its files are. Reads only. */
export function findOldCopies(): OldCopy[] {
  const state = loadState();
  if (!state) return [];
  const shadowing = collectShadowingSkills(state);
  if (shadowing.length === 0) return [];
  const root = process.env.AGENTBREW_DIR ?? findAgentbrewRepoRoot("skill-plugins/dev");
  return shadowing.map((skill) => ({
    ...skill,
    kind: classifyCopy(join(expandHome(skill.directory), skill.name), skill.name, root),
  }));
}

function namesOf(copies: OldCopy[], ...kinds: CopyKind[]): string[] {
  return [...new Set(copies.filter((copy) => kinds.includes(copy.kind)).map((copy) => copy.name))].sort();
}

/** Skills whose every copy holds released files only. One edit keeps all copies of a name. */
function replaceableNames(copies: OldCopy[]): string[] {
  const kept = new Set(namesOf(copies, "edited", "unverified"));
  return namesOf(copies, "current", "outdated").filter((name) => !kept.has(name));
}

/** The one line `sync` prints. */
export function formatOldCopies(copies: OldCopy[], replacing = false): string {
  const names = namesOf(copies, "current", "outdated", "edited", "unverified");
  const edited = namesOf(copies, "edited");
  const unverified = namesOf(copies, "unverified");
  const outdated = namesOf(copies, "outdated").filter((name) => !edited.includes(name));
  const counts = [
    `${outdated.length} out of date`,
    ...(edited.length > 0 ? [`${edited.length} edited by you`] : []),
    ...(unverified.length > 0 ? [`${unverified.length} not checked (unreadable, or no git history)`] : []),
  ];
  const repair = !replacing && replaceableNames(copies).length > 0 ? ` — repair: ${REPLACE_COPIES_COMMAND}` : "";
  return `${names.length} built-in skill(s) hidden by your own copies (${names.join(", ")}): ${counts.join(", ")}${repair}`;
}

interface MovedCopy {
  name: string;
  path: string;
  backupPath: string;
}

/** Put a copy back when nothing took its place, so no skill is ever lost. */
function restoreIfMissing({ name, path, backupPath }: MovedCopy): boolean {
  if (existsSync(join(path, "SKILL.md"))) return false;
  rmSync(path, { recursive: true, force: true });
  backUpSkillCopy(backupPath, path);
  console.log(chalk.yellow(`  ! ${name}: the current version did not install. Your copy is back at ${path}.`));
  return true;
}

/** One entry per real folder: two skills folders can be one folder behind a link. */
function distinctFolders(copies: OldCopy[]): OldCopy[] {
  const folders = new Map(
    copies.map((copy) => [realpathSync(join(expandHome(copy.directory), copy.name)), copy] as const),
  );
  return [...folders.values()];
}

/** Move released copies into the backups folder, then install and link the current skills. */
async function replaceCopies(copies: OldCopy[]): Promise<void> {
  const names = replaceableNames(copies);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const moved: MovedCopy[] = [];
  let restored = 0;
  try {
    for (const { name, directory } of distinctFolders(copies.filter((copy) => names.includes(copy.name)))) {
      const path = join(expandHome(directory), name);
      const folder = directory.replace(/^[~/.]+/, "").replaceAll("/", "-");
      const backupPath = join(expandHome(BACKUPS_DIR), "skill-copies", stamp, folder, name);
      backUpSkillCopy(path, backupPath);
      moved.push({ name, path, backupPath });
      // Printed at once: a stopped run never reaches the lines below.
      console.log(`  ${name}: moved your copy to ${backupPath}`);
    }
    const { installSkills } = await import("./catalog/install.js");
    await installSkills(names);
    await syncSkills({ quiet: true });
  } finally {
    for (const copy of moved) {
      if (restoreIfMissing(copy)) restored++;
      else console.log(chalk.green(`  ↻ ${copy.name}: replaced. Your old copy is in ${copy.backupPath}`));
    }
    if (restored > 0) process.exitCode = 1;
  }
}

async function confirmed(count: number, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(`  Nothing changed. To replace without a question, run: ${REPLACE_COPIES_COMMAND} --yes`);
    process.exitCode = 1;
    return false;
  }
  try {
    return await confirm({ message: `Replace ${count} old skill(s)? Your copies move to a backup folder.` });
  } catch (error) {
    logSkipped("old-skill-copies/confirm", error);
    return false;
  }
}

/** The step after a skills sync: name the hidden built-in skills, and repair them when asked. */
export async function handleOldCopies(options: { replace?: boolean; yes?: boolean; dryRun?: boolean }): Promise<void> {
  const copies = findOldCopies();
  if (copies.length === 0) return;
  console.log(chalk.yellow(`\n  ⚠ ${formatOldCopies(copies, options.replace)}`));
  if (!options.replace) return;
  for (const name of namesOf(copies, "edited")) {
    console.log(`  ${name}: left as it is. A file in your copy matches no released version.`);
  }
  for (const name of namesOf(copies, "unverified")) {
    console.log(`  ${name}: left as it is. Its files could not be checked.`);
  }
  const names = replaceableNames(copies);
  if (names.length === 0) return;
  if (options.dryRun) {
    console.log(`  ~ would replace ${names.join(", ")} and keep each copy in the backups folder`);
    return;
  }
  if (await confirmed(names.length, options.yes === true)) await replaceCopies(copies);
}
