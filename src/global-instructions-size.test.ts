import { describe, expect, it } from "vitest";
import { explainGlobalInstructionsSize, measureWriterBytes } from "./global-instructions-size.js";

const PATHS = {
  "shared-rules": "~/.config/agentbrew/shared-rules.md",
  template: "/repo/templates/AGENTS.md",
  "user-text": "~/.claude/CLAUDE.md",
} as const;

function deployed(): string {
  return [
    "<!-- agentbrew:instructions:start -->",
    "# Global Agent Context",
    "## Template rule",
    "t".repeat(100),
    "<!-- agentbrew:instructions:end -->",
    "",
    "## My own rule",
    "é".repeat(150),
    "",
    "<!-- agentbrew:start -->",
    "## Git and delivery",
    "g".repeat(500),
    "## Verification",
    "v".repeat(200),
    "<!-- agentbrew:end -->",
    "",
  ].join("\n");
}

describe("explainGlobalInstructionsSize", () => {
  it("names the owner file of each part, largest first", () => {
    const { parts } = explainGlobalInstructionsSize(deployed(), PATHS);
    expect(parts.map((part) => [part.owner, part.path])).toEqual([
      ["shared-rules", PATHS["shared-rules"]],
      ["user-text", PATHS["user-text"]],
      ["template", PATHS.template],
    ]);
    // UTF-8 bytes, not characters: 150 × "é" is 300 bytes.
    expect(parts.find((part) => part.owner === "user-text")?.bytes).toBe(
      Buffer.byteLength(`## My own rule\n${"é".repeat(150)}`),
    );
  });

  it("lists the largest sections across owners", () => {
    const { sections } = explainGlobalInstructionsSize(deployed(), PATHS, 3);
    expect(sections.map((section) => [section.heading, section.owner])).toEqual([
      ["Git and delivery", "shared-rules"],
      ["My own rule", "user-text"],
      ["Verification", "shared-rules"],
    ]);
  });

  it("treats a file without markers as the user's own text", () => {
    const { parts, sections } = explainGlobalInstructionsSize("## Notes\nhello\n", PATHS);
    expect(parts).toEqual([{ owner: "user-text", path: PATHS["user-text"], bytes: 14 }]);
    expect(sections).toEqual([{ heading: "Notes", owner: "user-text", bytes: 15 }]);
  });
});

describe("measureWriterBytes", () => {
  it("counts the template and catalog blocks apart from owner and overlay text", () => {
    const content = [
      "<!-- agentbrew:instructions:start -->",
      "template",
      "<!-- agentbrew:instructions:end -->",
      "mine",
      "<!-- agentbrew:start -->",
      "## Own",
      "<!-- agentfile-rules: team -->",
      "overlay",
      "<!-- /agentfile-rules: team -->",
      "<!-- rule: known -->",
      "catalog",
      "<!-- rule: my-rule -->",
      "owned",
      "<!-- agentbrew:end -->",
    ].join("\n");
    expect(measureWriterBytes(content, new Set(["known"]))).toEqual({
      instructions: "template".length,
      catalogRules: "<!-- rule: known -->\ncatalog".length,
      overlayBlocks: [
        { id: "team", bytes: "<!-- agentfile-rules: team -->\noverlay\n<!-- /agentfile-rules: team -->".length },
      ],
      ownerShared: "## Own\n<!-- rule: my-rule -->\nowned".length,
      ownerPersonal: "mine".length,
    });
  });
});
