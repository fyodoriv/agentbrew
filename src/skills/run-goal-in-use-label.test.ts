/** run-goal: a research row labelled "in use" or "verified" quotes a command run this session (eval 484). */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL_DIR = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
const execution = readFileSync(join(SKILL_DIR, "references", "execution.md"), "utf-8");
const evals = JSON.parse(readFileSync(join(SKILL_DIR, "evals", "evals.json"), "utf-8")).evals as Array<{
  id: number;
  expectations: string[];
}>;
const expectationsOf = (id: number) => evals.find((e) => e.id === id)?.expectations.join(" ") ?? "";

describe("run-goal in-use labels (eval 484)", () => {
  it("requires a quoted command from this session for an in-use or verified row", () => {
    expect(execution).toMatch(/"in use" or "verified" quotes a\s+command from this session and its output/);
    expect(execution).toMatch(/`command not found`/);
  });

  it("has an eval that relabels a tool whose command is missing", () => {
    expect(expectationsOf(484)).toMatch(/Quotes a version or run command/);
    expect(expectationsOf(484)).toMatch(/not in use when its command is not found/);
  });
});
