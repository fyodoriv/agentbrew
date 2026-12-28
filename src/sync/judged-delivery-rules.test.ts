import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./native-rules.js", () => ({
  nativeRules: vi.fn((agents: string[], sharedRules: string) => new Map(agents.map((agent) => [agent, sharedRules]))),
}));

import { installRule } from "../catalog/install-other.js";
import { loadCatalog } from "../catalog/types.js";
import { defaultState, saveState } from "../state.js";
import { AGENT_DEFINITIONS } from "../types.js";
import { saveSharedRules, syncRules } from "./rules-sync.js";

const safeguards = {
  "judged-drafts": ["target conversation", "labeled link", "Before saving", "independent judge"],
  "functional-judge": ["every feature", "every value", "PASS", "FAIL", "review ask"],
  "pr-evidence-labels": ["what", "why", "Real vs mocked", "vi.mock", "Date", "captions"],
  "explain-before-showing": ["What it means", "2 to 6", "Proposed action", "no post needed", "commitments"],
  "human-review-blockers": ["running app", "never marks", "confirms in chat", "Human check"],
  "judge-operator-audience": ["Gate 1", "Gate 2", "Gate 3", "proof page", "no draft", "audience"],
  "status-footer": [
    "configured footer",
    "Still running:",
    "Watching:",
    "document",
    "Needed from you:",
    "Check each listed job and watch live",
    "check replies and reactions",
    "invented watch",
    "`AskUserQuestion`",
    "A line, box, or title is not an ask.",
    "a yes awaited without that question",
    "equivalent one",
    "ask a direct question in the chat",
    "list every open one from this session and its notes",
    "no live watcher baseline names",
  ],
  "recommended-option-first": ["recommended option first", "Recommended", "fresh-reader judge fails", "first thoughts"],
  "chat-merge-recent-message": [
    "second message in a row",
    "24 hours",
    "make the approved edit yourself",
    "approved deletion and post one merged message yourself",
    "Prepare a new draft for review",
    "reader already acted",
    "later calendar day",
    "draft judge",
    "send approval rules",
  ],
  "chat-drafts-only": [
    "The user sends the draft",
    "independent draft judge",
    "Read back the saved draft",
    "show the exact text",
    "A request from the user",
    "follow-ups, replies, pings, or goal-loop retries",
    "explicit request for that exact edit",
    "takes precedence over chat-merge-recent-message",
  ],
  // #964 and #939: review asks, then thanks in the thread that asked.
  "review-ask-post": [
    "new top-level post",
    "read-back shows the files",
    "rechecks every blocker live",
    "cannot ship a broken or unflagged",
    "@-mention the reviewer who commented first",
    "original request thread",
    "emoji reaction",
  ],
  // #969
  "ask-for-volunteers": ["ask for volunteers", "assignee", "Never propose an owner"],
  // #940
  "task-fields": [
    "- Why:",
    "- What:",
    "- Theory:",
    "- Done when:",
    "- Signal:",
    "- Start here:",
    "- Pivot:",
    "- Ambition:",
  ],
  // #963
  "session-watch-state": [
    "red = needs the user",
    "yellow = working",
    "green = done or waiting",
    "white = background",
    "24 hours",
    "handoff file",
    "background monitor",
    "session cron",
  ],
};

afterEach(() => vi.restoreAllMocks());

describe("optional judged delivery safeguards", () => {
  for (const [name, directives] of Object.entries(safeguards)) {
    it(`offers ${name} without enabling it for existing users`, () => {
      const rule = loadCatalog().rules.find((entry) => entry.name === name);
      expect(rule).toBeDefined();
      expect(rule?.recommended).toBe(false);
      for (const directive of directives) expect(rule?.content).toContain(directive);
    });
  }

  it("installs selected safeguards and deploys them to both primary hosts", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const ownerFooter = "Use my existing footer labels: Follow-ups, Waiting on, and Needed from you.";
    const hosts = [
      { name: "claude-code", path: join(homedir(), ".claude/CLAUDE.md") },
      { name: "codex", path: join(homedir(), ".codex/AGENTS.md") },
    ];
    for (const host of hosts) {
      mkdirSync(dirname(host.path), { recursive: true });
      writeFileSync(host.path, `${host.name} owner text\n${ownerFooter}\n`);
    }
    saveState({
      ...defaultState(),
      agents: AGENT_DEFINITIONS.map((agent) => ({
        ...agent,
        detected: hosts.some((host) => host.name === agent.name),
      })),
    });
    saveSharedRules("# Synthetic rules\n");
    const catalog = loadCatalog();
    const rules = catalog.rules.filter((entry) => entry.name in safeguards);
    expect(rules).toHaveLength(Object.keys(safeguards).length);
    for (const rule of rules) installRule(rule);
    const chatDraftRule = rules.find((rule) => rule.name === "chat-drafts-only");
    if (!chatDraftRule) throw new Error("Missing chat draft rule");
    expect(installRule(chatDraftRule)).toBe("already-present");
    const reviewPolicy = catalog.rules.find((entry) => entry.name === "public-impersonation-ban");
    if (!reviewPolicy) throw new Error("Missing public delivery policy");
    expect(reviewPolicy.recommended).toBe(true);
    installRule(reviewPolicy);
    await syncRules({ quiet: true });
    for (const host of hosts) {
      const deployed = readFileSync(host.path, "utf-8");
      expect(deployed).toContain(`${host.name} owner text`);
      expect(deployed).toContain(ownerFooter);
      expect(deployed.split("<!-- rule: chat-drafts-only -->")).toHaveLength(2);
      expect(deployed.split("<!-- rule: status-footer -->")).toHaveLength(2);
      for (const rule of rules) expect(deployed).toContain(rule.content.trim());
      expect(deployed).toContain("Request only named reviewers.");
      expect(deployed).toContain("Keep the PR in draft if a team could receive a request or the rules are unclear.");
      expect(deployed).toContain("Preserve existing review requests and requirements.");
    }
  });

  it("offers the catalog install through both Agentbrew start paths", () => {
    const command = readFileSync(join(process.cwd(), "commands/agentbrew.md"), "utf-8");
    const skillRoot = join(process.cwd(), "skill-plugins/dev/agentbrew-status");
    const skill = readFileSync(join(skillRoot, "SKILL.md"), "utf-8");
    const setupPath = "references/setup-overview.md";
    expect(skill).toContain(`](${setupPath})`);
    const setup = readFileSync(join(skillRoot, setupPath), "utf-8");

    expect(command).toContain("`agentbrew install chat-drafts-only`");
    expect(skill).toContain("`agentbrew install chat-drafts-only`");
    for (const instructions of [command, setup]) {
      expect(instructions).toContain("`agentbrew install status-footer`");
      expect(instructions).toContain("`agentbrew sync --only rules`");
    }
  });

  it("checks both new-message cases when judging drafts under chat merge", () => {
    const judge = readFileSync(
      join(process.cwd(), "skill-plugins/workflow/review-pr/references/draft-judge.md"),
      "utf-8",
    ).replace(/\s+/g, " ");
    expect(judge).toContain("When the optional chat-merge-recent-message rule applies");
    expect(judge).toContain("reject an edit if a reader already acted");
    expect(judge).toContain("nudge or follow-up on a later calendar day");
  });

  it("holds review asks with functional failures and keeps human checks unclaimed", () => {
    const judge = readFileSync(
      join(process.cwd(), "skill-plugins/workflow/review-pr/references/draft-judge.md"),
      "utf-8",
    );
    expect(judge).toContain("functional judge PASS");
    expect(judge).toContain("any FAIL");
    expect(judge).toContain("the draft describes or proposes");
    const readiness = readFileSync(
      join(process.cwd(), "skill-plugins/workflow/review-pr/references/feature-readiness.md"),
      "utf-8",
    );
    expect(readiness).toContain("every value");
    expect(readiness).toContain("Human check");
    expect(readiness).toContain("confirms in chat");
  });

  it("keeps each team rule short and its judge checks with the judges (#964, #969, #939, #940, #963)", () => {
    const rules = loadCatalog().rules;
    const read = (path: string) => readFileSync(join(process.cwd(), path), "utf-8").replace(/\s+/g, " ");
    const drafts = read("skill-plugins/workflow/review-pr/references/draft-judge.md");
    const goals = read("skill-plugins/workflow/run-goal/references/goal-judges.md");

    for (const name of ["review-ask-post", "ask-for-volunteers", "task-fields", "session-watch-state"]) {
      const content = rules.find((entry) => entry.name === name)?.content ?? "";
      expect(content.length).toBeGreaterThan(0);
      expect(content.length).toBeLessThanOrEqual(900);
      expect(content).not.toMatch(/judge (fails|rejects)/i);
    }
    for (const name of ["review-ask-post", "ask-for-volunteers", "task-fields"]) {
      expect(drafts).toContain(`\`${name}\``);
    }
    for (const name of ["review-ask-post", "session-watch-state"]) {
      expect(goals).toContain(`\`${name}\``);
    }
  });

  it("keeps the team rules usable beside other rules and on hosts with no monitor", () => {
    const flat = (text: string) => text.replace(/\s+/g, " ");
    const rule = (name: string) => flat(loadCatalog().rules.find((entry) => entry.name === name)?.content ?? "");
    const goals = flat(
      readFileSync(join(process.cwd(), "skill-plugins/workflow/run-goal/references/goal-judges.md"), "utf-8"),
    );

    const ask = rule("review-ask-post");
    expect(ask).toContain("Request the other approvals from named people");
    expect(ask).toContain("never add a team as a reviewer");
    expect(ask).toContain("even when chat-merge-recent-message applies");
    expect(ask).toContain("approval rules still apply");

    const watch = rule("session-watch-state");
    expect(watch.indexOf("status line")).toBeGreaterThanOrEqual(0);
    expect(watch.indexOf("status line")).toBeLessThan(watch.indexOf("session title"));
    expect(watch.indexOf("at each turn")).toBeGreaterThanOrEqual(0);
    expect(watch.indexOf("at each turn")).toBeLessThan(watch.indexOf("background monitor"));
    expect(watch).toContain("When the host has one");
    expect(goals).toContain("a check in this turn, a live monitor or a schedule covers every item that it waits on");
  });

  it("requires judges to reject additions when an existing one can do the job", () => {
    const catalog = loadCatalog();
    const catalogRules = ["judged-drafts", "functional-judge", "judge-operator-audience"];
    const documents = [
      "docs/shared-rules.md",
      "skill-plugins/workflow/review-pr/references/draft-judge.md",
      "skill-plugins/workflow/review-pr/references/feature-readiness.md",
    ];
    for (const rule of catalogRules) {
      expect(catalog.rules.find((entry) => entry.name === rule)?.content).toContain("an existing one can do the job");
    }
    for (const document of documents) {
      expect(readFileSync(join(process.cwd(), document), "utf-8")).toContain("an existing one can do the job");
    }
  });

  it("checks attachments, mentions and already-sent messages before a draft goes on (#1025, #1101, #1353)", () => {
    const read = (path: string) => readFileSync(join(process.cwd(), path), "utf-8").replace(/\s+/g, " ");
    const judge = read("skill-plugins/workflow/review-pr/references/draft-judge.md");
    const rule = (name: string) =>
      (loadCatalog().rules.find((entry) => entry.name === name)?.content ?? "").replace(/\s+/g, " ");

    expect(judge).toContain("link to the message being answered, never a description");
    expect(judge).toContain("open every attachment on that message yourself");
    expect(judge).toContain("Reject if any attachment stayed unopened");
    expect(rule("judged-drafts")).toContain("open every attachment");

    expect(judge).toContain("real mention in the chat tool's format");
    expect(rule("judged-drafts")).toContain("real mention");

    expect(rule("chat-drafts-only")).toContain('Right before every save and every "send it?" ask, re-read the thread');
    expect(rule("chat-drafts-only")).toContain("do neither");
  });
});
