/** A command changes only the lines of its own Agentfile list (#3108). Runs on real files. */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { editAgentfile } from "./agentfile-edit.js";
import { addSkillToAgentfile, addSourceToAgentfile, addToAgentfile, removeFromAgentfile } from "./agentfile-mutate.js";

// Debug lines are part of the output that must not quote the file.
vi.hoisted(() => {
  process.env.AGENTBREW_DEBUG = "1";
});

const server = { name: "mine", command: "node", args: ["a.js"], env: {}, source: "user" as const };
const ENTRY = "  - name: mine\n    command: node\n    args:\n      - a.js\n";

let dir: string;
const write = (text: string): void => writeFileSync(join(dir, "Agentfile.yaml"), text);
const read = (): string => readFileSync(join(dir, "Agentfile.yaml"), "utf-8");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agentfile-"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

const BEFORE = `# my setup

defaults: &d
  owner: "me"   # quoted
mcp: [] # none yet
# skills I use
skills:
  - 'first' # keep

  # trailing note
sources:
- https://example.com/a.git   # spaced
other: *d
`;

describe("a change of one Agentfile list", () => {
  it("keeps every byte outside the list", () => {
    write(BEFORE);

    addToAgentfile(dir, server);
    addSkillToAgentfile(dir, "second");
    addSourceToAgentfile(dir, "https://example.com/b.git");

    expect(read()).toBe(
      BEFORE.replace("mcp: [] # none yet\n", `mcp: # none yet\n${ENTRY}`)
        .replace("'first' # keep\n", "'first' # keep\n  - second\n")
        .replace("# spaced\n", "# spaced\n- https://example.com/b.git\n"),
    );
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("removes and replaces one entry and keeps the comments of the others", () => {
    const text = `mcp:\n  # first\n  - "one" # a\n  - name: mine\n    command: old\n  # last\n  - two\n`;
    write(text);

    addToAgentfile(dir, server, { replace: true });
    expect(read()).toBe(text.replace("  - name: mine\n    command: old\n", ENTRY));

    removeFromAgentfile(dir, "mine");
    expect(read()).toBe(`mcp:\n  # first\n  - "one" # a\n  # last\n  - two\n`);
  });

  it("removes the section with its last entry and keeps the rest", () => {
    write(`# top\nmcp:\n  - one\n# below\nskills: []\n`);

    removeFromAgentfile(dir, "one");

    expect(read()).toBe(`# top\n# below\nskills: []\n`);
  });

  it("appends to a list written in brackets", () => {
    write(`skills: [a, "b]"] # mine\nmcp:\n  - one\n`);

    addSkillToAgentfile(dir, "c");

    expect(read()).toBe(`skills: [a, "b]", c] # mine\nmcp:\n  - one\n`);
  });

  it("adds a section that is not there at the end", () => {
    write("# only a comment");

    addSkillToAgentfile(dir, "a");

    expect(read()).toBe("# only a comment\nskills:\n  - a\n");
  });

  it("adds a key to a section that is a mapping", () => {
    write(`skillsOff:\n  a: old # why\n# below\n`);

    editAgentfile(
      () => join(dir, "Agentfile.yaml"),
      (raw) => ({ key: "skillsOff", next: { ...(raw.skillsOff as object), b: "new" } }),
    );

    expect(read()).toBe(`skillsOff:\n  a: old # why\n  b: new\n# below\n`);
  });

  it("prints no line of the file when a layout needs a rewrite", () => {
    const printed: unknown[] = [];
    for (const stream of ["log", "warn", "error"] as const) {
      vi.spyOn(console, stream).mockImplementation((...parts) => {
        printed.push(...parts);
      });
    }
    // The anchor goes with the first entry, so the edited text does not parse.
    write("mcp:\n  - &d context7\n  - name: x\n    command: c\n    env:\n      TOKEN: made-up-value\nskills: [*d]\n");

    expect(removeFromAgentfile(dir, "context7")).toBe(true);

    expect(printed.join("\n")).toContain("needs a rewrite of");
    expect(printed.join("\n")).toContain("agentfile-edit/lines");
    expect(printed.join("\n")).not.toContain("made-up-value");
  });
});
