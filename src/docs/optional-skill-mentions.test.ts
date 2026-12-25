import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bareMentions, bareSkillMentions } from "./optional-skill-mentions.js";

describe("skills that can be off (#2701)", () => {
  it("shipped text names each one only with a fallback", () => {
    expect(bareSkillMentions(join(import.meta.dirname, "..", ".."))).toEqual([]);
  });

  it.each([
    "Before authoring, read **`writing-plans`**.",
    "  tests (use requesting-code-review).",
    "Run the audit with the sweep skill.",
    "| 4 | `prototype` |",
    "- `sweep`\n- read it when installed",
  ])("reports %s", (text) => {
    expect(bareMentions(text)).toHaveLength(1);
  });

  it.each([
    "Read `writing-plans` if installed.",
    "Use `session-report` when it is\ninstalled.",
    "Sweep the folder, then migrate the data with a prototype.",
  ])("accepts %s", (text) => {
    expect(bareMentions(text)).toEqual([]);
  });
});
