import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRepoRoot } from "./volatile-count-scan.js";

// #2830: `gh run watch` reads GitHub every 3 seconds and used up the limit that all agents share.
const WAIT = /(\b(wait|poll|use|start)\b[^`.]{0,80}`?|^\s*)(gh\s+run\s+watch|gh\s+pr\s+checks\b[^`\n]*--watch)/im;

/** Sentences that tell the reader to wait with a full-run watch. */
function fullRunWaits(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n\s*\n/)
    .filter((sentence) => WAIT.test(sentence) && !/\b(not|never|instead)\b/i.test(sentence));
}

describe("shipped instructions never wait with a full-run CI watch", () => {
  const root = resolveRepoRoot();
  const files = execFileSync("git", ["ls-files", "commands", "skill-plugins", "templates"], {
    cwd: root,
    encoding: "utf-8",
  })
    .split("\n")
    .filter((file) => /\.mdc?$/.test(file) && lstatSync(join(root, file)).isFile());

  it("in any command, skill or template", () => {
    expect(files).toContain("commands/verify.md");
    const found = files.flatMap((file) =>
      fullRunWaits(readFileSync(join(root, file), "utf-8")).map((sentence) => `${file}: ${sentence}`),
    );
    expect(found).toEqual([]);
  });

  it.each([
    "Find the run and wait for it with `gh run watch <run-id> --exit-status`.",
    "Then use `gh pr checks 5 --watch` until green.",
    "```bash\ngh run watch 1\n```",
  ])("finds the instruction in %j", (text) => {
    expect(fullRunWaits(text)).toHaveLength(1);
  });

  it.each([
    "Do not wait with `gh run watch`: it returns late.",
    "In run mode its success line matches `gh run watch --exit-status`.",
  ])("allows %j", (text) => {
    expect(fullRunWaits(text)).toEqual([]);
  });
});
