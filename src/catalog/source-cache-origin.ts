import { assertCacheOrigin, CacheRefusal, cacheGitEnv } from "../mcp/git-ref.js";

/**
 * True when the cached source checkout at `cachePath` was cloned from
 * `gitUrl`. Two source URLs can share one cache folder name
 * (`acme/skills.v2` and `acme/skills_v2`), so every fetch checks this first.
 */
export function cacheOriginMatches(cachePath: string, gitUrl: string): boolean {
  try {
    assertCacheOrigin(cachePath, gitUrl, cacheGitEnv());
    return true;
  } catch (error) {
    if (!(error instanceof CacheRefusal)) throw error;
    return false;
  }
}
