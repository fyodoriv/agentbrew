import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lintRuleConflicts, RULE_CONFLICT, type RuleSource, unmanagedText } from "./rules-conflict-lint.js";

const MEMORY_RULE =
  "Call memory_bootstrap_profile at session entry and memory_commit_session once before you finish the work.";
const ITERATION_RULE =
  "During each iteration, measure recurring slow steps and use affected checks or a validated cache when they give the needed signal.";

/** A clean tree: each rule stated once, every link resolves, inside its budget. */
function cleanTree(): RuleSource[] {
  return [
    {
      path: "templates/AGENTS.md",
      content: `# Bootstrap\n\n## Shared memory\n\n${MEMORY_RULE}\n\n## Fast, safe iterations\n\n${ITERATION_RULE}\n`,
      budgetBytes: 4000,
    },
    {
      path: "shared-rules.md",
      content:
        "# Owner rules\n\n## Approvals\n\nOpen pull requests in owned repos without asking again in later sessions.\n",
    },
  ];
}

const ids = (sources: RuleSource[]) => lintRuleConflicts(sources).map((f) => f.ruleId);

describe("lintRuleConflicts", () => {
  it("passes the clean tree", () => {
    expect(lintRuleConflicts(cleanTree())).toEqual([]);
  });

  it("fails on a planted exact duplicate in another file", () => {
    const tree = cleanTree();
    tree[1] = { ...tree[1], content: `${tree[1]?.content}\n${ITERATION_RULE}\n` } as RuleSource;
    expect(ids(tree)).toContain(RULE_CONFLICT.DUPLICATE);
  });

  it("fails on a near-duplicate that drifted by a few words", () => {
    const tree = cleanTree();
    const drifted =
      "During each iteration, measure the recurring slow steps and choose affected checks or a validated cache when they give the signal.";
    tree[1] = { ...tree[1], content: `${tree[1]?.content}\n${drifted}\n` } as RuleSource;
    expect(ids(tree)).toContain(RULE_CONFLICT.DUPLICATE);
  });

  it("fails when a one-owner topic is restated in a second section", () => {
    const tree = cleanTree();
    tree[1] = {
      ...tree[1],
      content: `${tree[1]?.content}\n## Memory\n\nWhen memory is up, call get_bootstrap_profile first.\n`,
    } as RuleSource;
    const finding = lintRuleConflicts(tree).find((f) => f.ruleId === RULE_CONFLICT.TOPIC_OWNER);
    expect(finding?.message).toContain("memory-protocol");
    expect(finding?.path).toBe("shared-rules.md");
  });

  it("fails on a path that does not exist and passes once it does", () => {
    const root = mkdtempSync(join(tmpdir(), "rules-lint-"));
    const source: RuleSource = { path: "AGENTS.md", content: "Read `docs/rule-map.md` first.\n", repoRoot: root };
    expect(ids([source])).toEqual([RULE_CONFLICT.MISSING_PATH]);
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "rule-map.md"), "# Map\n");
    expect(ids([source])).toEqual([]);
  });

  it("ignores optional bootstrap home paths and locates a missing owner path", () => {
    const content = [
      "<!-- agentbrew:instructions:start -->",
      "Agents include `~/.codex/`.",
      "Put rules in `~/.config/agentbrew/shared-rules.md`.",
      "<!-- agentbrew:instructions:end -->",
      "Read `~/.rules-lint-missing/notes.md`.",
    ].join("\n");
    const findings = lintRuleConflicts([{ path: "AGENTS.md", content, homePaths: true }]);
    expect(findings.map((f) => [f.ruleId, f.line])).toEqual([[RULE_CONFLICT.MISSING_PATH, 5]]);
  });

  it("checks home paths only in the user's own deployed file", () => {
    const shared: RuleSource = { path: "AGENTS.md", content: "Read `~/.rules-lint-missing/notes.md` first.\n" };
    expect(ids([shared])).toEqual([]);
    expect(ids([{ ...shared, homePaths: true }])).toEqual([RULE_CONFLICT.MISSING_PATH]);
  });

  it("checks shared-rules section pointers and repo link anchors", () => {
    const root = mkdtempSync(join(tmpdir(), "rules-lint-"));
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "shared-rules.md"), "# Rules\n\n## Task queues\n");
    const ok: RuleSource = {
      path: "AGENTS.md",
      repoRoot: root,
      content:
        "Details: shared-rules **## Task queues** and [map](https://github.com/fyodoriv/agentbrew/blob/main/docs/shared-rules.md#task-queues).\n",
    };
    expect(ids([ok])).toEqual([]);
    const bad: RuleSource = {
      ...ok,
      content:
        "Details: shared-rules **## Ambition**, [map](https://github.com/fyodoriv/agentbrew/blob/main/docs/shared-rules.md#ambition).\n",
    };
    expect(ids([bad])).toEqual([RULE_CONFLICT.MISSING_ANCHOR, RULE_CONFLICT.MISSING_ANCHOR]);
  });

  it("accepts a dated removal and lists the accepted words for a live reference", () => {
    const source = { path: "rules.md", content: "Devin support was removed on 2026-10-08." };
    expect(ids([source])).toEqual([]);
    const [finding] = lintRuleConflicts([{ ...source, content: "Use Devin." }]);
    expect(finding.message).toContain("removed, retired, archived, frozen, deprecated, history");
  });

  it("fails on a retired tool named as if it were current", () => {
    const live: RuleSource = { path: "rules.md", content: "Never add a Devin footer to commits.\n" };
    const history: RuleSource = { path: "rules.md", content: "Windsurf and Devin were removed on 2026-10-08.\n" };
    expect(ids([live])).toEqual([RULE_CONFLICT.RETIRED_NAME]);
    expect(ids([history])).toEqual([]);
  });

  it("fails when an always-loaded file is over its byte budget", () => {
    const tree = cleanTree();
    tree[0] = { ...tree[0], budgetBytes: 100 } as RuleSource;
    expect(ids(tree)).toEqual([RULE_CONFLICT.BYTE_BUDGET]);
  });

  it("fails when two deployed copies keep different hand-kept text", () => {
    const managed = "<!-- agentbrew:instructions:start -->\nX\n<!-- agentbrew:instructions:end -->\n";
    const canonical: RuleSource = { path: "canonical", content: `${managed}\n# Mine\nShort rule.\n` };
    const copy: RuleSource = { path: "copy", content: `${managed}\n# Mine\nLong old rule.\n` };
    const drift = lintRuleConflicts([], { copies: [{ canonical, copy }] });
    expect(drift.map((f) => f.ruleId)).toEqual([RULE_CONFLICT.PERSONAL_DRIFT]);
    const same = lintRuleConflicts([], { copies: [{ canonical, copy: { ...copy, content: canonical.content } }] });
    expect(same).toEqual([]);
    expect(unmanagedText(canonical.content)).toBe("# Mine\nShort rule.");
  });

  it("ignores text inside code fences", () => {
    const fenced: RuleSource = {
      path: "a.md",
      content: `## A\n\n${ITERATION_RULE}\n\n## B\n\n\`\`\`text\n${ITERATION_RULE}\n\`\`\`\n`,
    };
    expect(ids([fenced])).toEqual([]);
  });
});
