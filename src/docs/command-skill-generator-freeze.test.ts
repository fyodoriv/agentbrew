import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");

/**
 * AGENTS.md rule 8c: a new workflow is a plain skill folder, and no new
 * command-to-skill generator joins the tree. These are the only source files
 * that may mention command skills: the Codex bridge and its callers.
 */
const FROZEN_BRIDGE_FILES = [
  "src/drift-checks/commands.ts",
  "src/sync/codex-command-skills.ts",
  "src/sync/command-readiness.ts",
  "src/sync/command-sync.ts",
];

const COMMAND_SKILL = /command[-_ ]?skills?/i;
const SOURCE_FILE = /\.(?:ts|mjs|js|sh)$/;
const TEST_FILE = /\.test\.[a-z]+$/;

function sourceFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .filter((path) => !path.includes("/node_modules/"));
}

describe("command-to-skill generators are frozen (AGENTS.md rule 8c)", () => {
  it("tracks the frozen bridge paths in rule 8c", () => {
    const rules = readFileSync(join(ROOT, "docs/editing-rules.md"), "utf8");
    const command = rules.match(/^8c\..*?`git log --since=4\.weeks --oneline -- ([^`]+)`/m);
    expect(command?.[1].split(" ")).toEqual(FROZEN_BRIDGE_FILES);
  });

  it("lets only the frozen bridge files mention command skills", () => {
    const mentions = ["src", "scripts", "hooks"]
      .flatMap(sourceFiles)
      .filter((path) => COMMAND_SKILL.test(readFileSync(join(ROOT, path), "utf-8")))
      .sort();
    expect(
      mentions,
      "A new file mentions command skills. Write the workflow as a plain SKILL.md folder (docs/editing-rules.md rule 8c).",
    ).toEqual(FROZEN_BRIDGE_FILES);
  });
});
