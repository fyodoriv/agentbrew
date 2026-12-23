import { describe, expect, it } from "vitest";
import { computeCommandsDiff, getCommandTargets } from "./command-sync.js";
import { HEADED_RULE_AGENTS, nativeRules } from "./native-rules.js";
import { computeRulesDiff } from "./rules-sync.js";

/**
 * Recorded output: the exact text agentbrew writes for rules and commands.
 * A change to any byte here changes real agent files on every machine, so
 * update a recorded value only on purpose. Do not derive one from the code.
 */

const RULES = "# Style\n\nUse strict mode.\n\n- one  \n- `two`\n\n";
const BEFORE = "# Mine\n\n<!-- agentbrew:start -->\nold\n<!-- agentbrew:end -->\n\nMine too.\n";
const RECORDED_RULES =
  "# Mine\n\n<!-- agentbrew:start -->\n# agentbrew\n\n# Style\n\nUse strict mode.\n\n- one  \n- `two`\n\n\n<!-- agentbrew:end -->\n\nMine too.\n";

const RULE_AGENTS = [
  "amp",
  "claude-code",
  "cline",
  "codex",
  "copilot",
  "firebender",
  "gemini-cli",
  "goose",
  "kilo",
  "roo-code",
];

const COMMANDS = [
  { filename: "frontmatter.md", content: '---\ndescription: Commit\nargument-hint: "[msg]"\n---\n\nRun it.\n' },
  { filename: "arguments.md", content: "Fix $ARGUMENTS, then read $1.\n" },
  { filename: "crlf.md", content: "one\r\ntwo\r\n" },
  { filename: "no-newline.md", content: "no final newline" },
  { filename: "indented.md", content: "  indented\n\n\ntrail  \n\n" },
];

/** `[filename, text]` for each command, per agent. */
const RECORDED_MD = [
  ["frontmatter.md", '---\ndescription: Commit\nargument-hint: "[msg]"\n---\n\nRun it.\n'],
  ["arguments.md", "Fix $ARGUMENTS, then read $1.\n"],
  ["crlf.md", "one\r\ntwo\r\n"],
  ["no-newline.md", "no final newline"],
  ["indented.md", "  indented\n\n\ntrail  \n\n"],
];
const RECORDED_COMMANDS: Record<string, string[][]> = {
  "claude-code": RECORDED_MD,
  amp: RECORDED_MD,
  firebender: RECORDED_MD.map(([name, text]) => [name.replace(".md", ".mdc"), text]),
};

describe("recorded native text", () => {
  it("covers the ten headed agents", () => {
    expect([...HEADED_RULE_AGENTS].sort()).toEqual(RULE_AGENTS);
  });

  it.each(RULE_AGENTS)("writes the recorded rules for %s", (agentName) => {
    const [diff] = computeRulesDiff(RULES, [{ agentName, existingContent: BEFORE }], nativeRules([agentName], RULES));
    expect(diff.newContent).toBe(RECORDED_RULES);
  });

  it.each(Object.keys(RECORDED_COMMANDS))("writes the five recorded commands for %s", (agentName) => {
    const target = getCommandTargets().find((t) => t.agentName === agentName);
    expect(target).toBeDefined();
    if (!target) return;
    const [diff] = computeCommandsDiff(COMMANDS, [{ ...target, exists: true, existingFiles: new Map() }]);
    expect(diff.actions.map((a) => [a.filename, a.content])).toEqual(RECORDED_COMMANDS[agentName]);
  });
});
