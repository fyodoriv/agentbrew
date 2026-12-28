import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bareMentions, bareSkillMentions } from "./optional-skill-mentions.js";

describe("skills that can be off (#2701)", () => {
  it("shipped text names each one only with a fallback", () => {
    expect(bareSkillMentions(join(import.meta.dirname, "..", ".."))).toEqual([]);
  });

  it.each<[string, number[]]>([
    ["Before authoring, read **`writing-plans`**.", [1]],
    ["  tests (use requesting-code-review).", [1]],
    ["Run the audit with the sweep skill.", [1]],
    ["| 4 | `prototype` |", [1]],
    ["- `sweep`\n- read it when installed", [1]],
    ["spikes without a command center (use\n  prototype).", [2]],
    ["Use Hallmark for visual direction.", [1]],
    ["Run /sweep now.", [1]],
    ["Run `sweep`.\nUse gh when installed.", [1]],
    ["Use writing-plans and\nproject-audit.", [1, 2]],
  ])("reports %s", (text, lines) => {
    expect(bareMentions(text).map((hit) => hit.line)).toEqual(lines);
  });

  it.each([
    "Read `writing-plans` if installed.",
    "Use `session-report` when it is\ninstalled.",
    "Sweep the folder, then migrate the data with a prototype.",
    "A hallmark of good code.",
    "This step applies if the project also uses the `sweep` skill. The `sweep` skill keeps a buffer.",
  ])("accepts %s", (text) => {
    expect(bareMentions(text)).toEqual([]);
  });
});
