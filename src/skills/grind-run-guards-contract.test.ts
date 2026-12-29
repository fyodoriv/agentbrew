/** grind: the loop must not give an order that its run guards forbid (#3226). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const grind = join(process.cwd(), "skill-plugins", "workflow", "grind");
const read = (...path: string[]) => readFileSync(join(grind, ...path), "utf-8");
const loop = read("references", "the-loop.md");

describe("grind loop follows its run guards", () => {
  it("applies the publish mode before Phase 1 merges or pushes", () => {
    const tidy = loop.split("### Phase 1: TIDY")[1].split("### Phase 2")[0];
    const guard = tidy.indexOf("**Publish mode**");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(tidy.indexOf("gh pr merge"));
    expect(guard).toBeLessThan(tidy.indexOf("git push"));
  });

  it("orders no stash and no discard of uncommitted work", () => {
    expect(loop).not.toMatch(/stash if|only discard/i);
    expect(read("references", "run-guards.md")).toMatch(/WIP commit on a\s+`wip\/<date>` branch/);
  });
});
