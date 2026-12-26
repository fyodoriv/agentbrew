import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRepoRoot } from "./volatile-count-scan.js";

// #2830: `gh run watch` reads GitHub every 3 seconds and used up the limit that all agents share.
// `gh run watch` and `gh pr checks --watch`, with `-R owner/repo` or `--repo` anywhere before the verb.
const FLAGS = String.raw`(?:\s+(?:-R|--repo)(?:\s+|=)?[^\s\x60]+)*`;
const COMMAND = String.raw`gh${FLAGS}\s+(?:run${FLAGS}\s+watch\b|pr${FLAGS}\s+checks\b[^\x60\n]*--watch)`;
// Words that turn a mention of the command into an instruction to run it.
const LEAD = [
  String.raw`\b(?:wait|poll|use|start)\b[^\x60.;]{0,80}\x60?`,
  String.raw`\b(?:with|using|via)\s+\x60?`,
  String.raw`\b(?:run|execute|call|watch|monitor|follow)\b:?\s+\x60?`,
  // A code line that opens with the command (a wrapped inline mention opens with a backtick).
  String.raw`^\s*(?:\$\s+)?`,
  String.raw`^\s*(?:[-*+]|\d+\.)\s+\x60?`,
].join("|");
const WAIT = new RegExp(`(?:${LEAD})${COMMAND}`, "im");
// A negation counts only when it stands before the command in the same clause.
const NEGATED = new RegExp(String.raw`(?:\b(?:not|never|instead of)\b|n't\b)[^;,]*?${COMMAND}`, "i");

/** Sentences and list items that tell the reader to wait with a full-run watch. */
function fullRunWaits(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n\s*\n|\n(?=\s*(?:[-*+]|\d+\.)\s)/)
    .filter((sentence) => WAIT.test(sentence) && !NEGATED.test(sentence));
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
    "Run `gh run watch 1` and read the result.",
    "Watch CI with `gh run watch`.",
    "- `gh run watch 1 --exit-status` until green",
    "Wait with `gh -R o/r run watch 1`.",
    "Then monitor `gh pr --repo o/r checks 5 --watch`.",
    "Do not sleep; wait with `gh run watch`.",
    "Do not sleep, wait with `gh run watch`.",
  ])("finds the instruction in %j", (text) => {
    expect(fullRunWaits(text)).toHaveLength(1);
  });

  it.each([
    "Do not wait with `gh run watch`: it returns late.",
    "Don't run `gh -R o/r run watch`.",
    "Use the watcher instead of `gh run watch`.",
    "In run mode its success line matches\n`gh run watch --exit-status`, so the check accepts it.",
    "In run mode its success line matches `gh run watch --exit-status`.",
  ])("allows %j", (text) => {
    expect(fullRunWaits(text)).toEqual([]);
  });
});
