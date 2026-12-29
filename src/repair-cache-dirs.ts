import { basename } from "node:path";
import { confirm } from "@inquirer/prompts";
import { getSourceCacheDir } from "./catalog/index-source.js";
import { loadCatalog } from "./catalog/types.js";
import { redactUrlCredentials } from "./core/redact-url.js";
import { isOwnTestFixture } from "./core/repo-root.js";
import { isWithin, unownedCacheDirs } from "./core/state-manager.js";
import { detectSourceType, isAbsoluteGitRemote, isGithubShorthand } from "./git-source-url.js";
import { saveState } from "./state.js";
import { scanSkillDirs, scanTasksMdSkills } from "./sync/skills-sync.js";
import type { AgentBrewState, SkillSourceDir, Source } from "./types.js";
import { expandHome } from "./utils.js";

function catalogSources(): Source[] {
  const catalog = loadCatalog();
  const urls = new Set([...catalog.skills, ...(catalog.repo_sources ?? [])].map((item) => item.source));
  return [...urls]
    .filter((url) => isGithubShorthand(url) || isAbsoluteGitRemote(url))
    .map(
      (url): Source => ({
        url,
        type: detectSourceType(url),
        skillsInstalled: [],
        availableItems: [],
        addedAt: new Date().toISOString(),
        origin: "user",
      }),
    );
}

function selectedNames(dir: SkillSourceDir, onError: (error: Error) => void): string[] {
  const scan = dir.format === "tasks-md" ? scanTasksMdSkills : scanSkillDirs;
  return scan(expandHome(dir.path), onError).map((path) => basename(path));
}

async function approved(
  message: string,
  options: { approveCacheRepairs?: boolean; interactive: boolean },
): Promise<boolean> {
  if (options.approveCacheRepairs) return true;
  if (!options.interactive || !process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(
      `  ${message} Skipped. To approve all cache repairs, run agentbrew status --fix --approve-cache-repairs`,
    );
    return false;
  }
  return confirm({ message, default: false });
}

/** Saved entries for agentbrew's own test fixtures need no approval to drop (#3042). */
function dropOwnTestFixtures(state: AgentBrewState): void {
  const saved = state.skillSourceDirs ?? [];
  const kept = saved.filter((dir) => !isOwnTestFixture(expandHome(dir.path)));
  if (kept.length === saved.length) return;
  state.skillSourceDirs = kept;
  if (saveState(state) === false) throw new Error("Could not save skill cache repairs");
  console.error(`  Dropped saved test fixture skill folders: ${saved.length - kept.length}`);
}

export async function repairCacheDirs(
  state: AgentBrewState,
  options: { approveCacheRepairs?: boolean; interactive: boolean },
): Promise<void> {
  dropOwnTestFixtures(state);
  const dirs = unownedCacheDirs(state);
  if (!dirs.length) return;

  const candidates = catalogSources();
  const groups = new Map<Source, SkillSourceDir[]>();
  const drop = new Set<SkillSourceDir>();
  for (const dir of dirs) {
    const matches = candidates.filter((source) => isWithin(dir.path, getSourceCacheDir(source)));
    // Cache names replace punctuation with underscores. Never guess between colliding URLs.
    if (matches.length === 1) {
      const source = matches[0];
      groups.set(source, [...(groups.get(source) ?? []), dir]);
    } else if (await approved(`Drop '${dir.label}' from skillSourceDirs and keep the folder?`, options)) {
      drop.add(dir);
    }
  }

  const track: Source[] = [];
  for (const [source, entries] of groups) {
    const labels = entries.map((dir) => dir.label).join(", ");
    if (await approved(`Track ${redactUrlCredentials(source.url)} for '${labels}' and keep current skills?`, options)) {
      const failures: Error[] = [];
      const names = entries.flatMap((dir) => selectedNames(dir, (error) => failures.push(error)));
      failures.forEach((error) => {
        console.error(error.message);
      });
      if (failures.length) continue;
      source.skillsInstalled = [...new Set(names)];
      track.push(source);
    }
  }
  saveRepairs(state, drop, track);
}

function saveRepairs(state: AgentBrewState, drop: Set<SkillSourceDir>, track: Source[]): void {
  if (!drop.size && !track.length) return;
  const next = { ...state };
  if (drop.size) next.skillSourceDirs = state.skillSourceDirs?.filter((dir) => !drop.has(dir));
  if (track.length) next.sources = [...(state.sources ?? []), ...track];
  if (saveState(next) === false) throw new Error("Could not save skill cache repairs");
}
