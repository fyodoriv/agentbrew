import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

const repo = resolve(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(repo, path), "utf-8");
type Hook = { id: string; script: string; sourceRule?: string };
const { hooks } = load(read("hooks/manifest.yaml")) as { hooks: Hook[] };
/** Scripts that never had a source rule header. A new hook needs one. */
const NO_HEADER = new Set(
  [
    "always-on-watch-stop",
    "banned-items",
    "closeout-before-stop",
    "gh-pr-agent-artifacts-require-tests",
    "gh-pr-skill-requires-evals",
    "git-script-guard",
    "memory-sync-projects-session-end",
    "no-destructive-commands",
    "owner-review-pr-needs-ask",
    "owner-text-warnings",
    "perf-brief",
    "perf-record",
    "perf-task-review",
    "poll-loop-hint",
    "pr-merge-preflight",
    "retry-failed-before-stop",
    "review-ask-reminder",
    "session-entry-context",
    "skill-scoped-limits",
    "tasks-md-lint-on-edit",
  ].map((name) => `checks/${name}.sh`),
);
const slug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s/g, "-");

/** Why a `file "Heading"` or `file#anchor` pointer is dead, for each one in `rule`. */
function deadPointers(rule: string): string[] {
  const pointers = rule.matchAll(/([\w./-]+\.mdc?)(?:#([\w-]+)|(?: Phase \d+)? "([^"]+)")?/g);
  return [...pointers].flatMap(([, file = "", anchor, title]) => {
    if (file.startsWith("dotfiles/")) return [];
    const path = file === "shared-rules.md" ? "docs/shared-rules.md" : file.replace(/^agentbrew\//, "");
    if (!existsSync(join(repo, path))) return [`no file ${file}`];
    // Headings, and the bold lead of a paragraph or bullet.
    const heads = [...read(path).matchAll(/^(?:#{1,6} (.+)|(?:- )?\*\*(.+?)\*\*)/gm)].map(
      (match) => match[1] ?? match[2] ?? "",
    );
    const found = anchor
      ? heads.some((head) => slug(head) === anchor)
      : !title || heads.some((head) => head.toLowerCase().includes(title.toLowerCase()));
    return found ? [] : [`${file} has no "${anchor ?? title}"`];
  });
}

describe("docs name current rule places", () => {
  it("cites no rule by line number (#2411)", () => {
    expect(hooks.filter((hook) => /\.mdc?:\d+/.test(hook.sourceRule ?? "")).map((hook) => hook.id)).toEqual([]);
    expect(read("hooks/manifest.yaml")).not.toContain("TASKS.md per the");
  });

  it("names only headings that exist (#2411)", () => {
    expect(hooks.flatMap((hook) => deadPointers(hook.sourceRule ?? "").map((why) => `${hook.id}: ${why}`))).toEqual([]);
  });

  it("gives each hook script the manifest's source rule (#2411)", () => {
    const differ = hooks.filter((hook) => {
      const path = join("hooks", hook.script);
      if (!existsSync(join(repo, path))) return false;
      const header = read(path)
        .split("\n")
        .find((line) => line.startsWith("# **Source rule**"));
      if (header === undefined) return !NO_HEADER.has(hook.script);
      return header !== `# **Source rule**: ${hook.sourceRule}`;
    });
    expect(differ.map((hook) => hook.id)).toEqual([]);
  });

  it("keeps compact hook rules on one line and names installed hook IDs", () => {
    const rules = read("docs/shared-rules.md");
    const hookIds = new Set(hooks.map(({ id }) => id));
    const cited = new Set<string>();

    for (const paragraph of rules.split(/\n(?=- |\n|#)/)) {
      const references = paragraph.matchAll(/\bhooks? `[a-z0-9-]+`(?:, `[a-z0-9-]+`)*/gi);
      for (const [reference] of references) {
        expect(paragraph.trim().split("\n"), reference).toHaveLength(1);
        for (const [, id] of reference.matchAll(/`([a-z0-9-]+)`/g)) {
          expect(hookIds.has(id), reference).toBe(true);
          cited.add(id);
        }
      }
    }

    for (const id of [
      "session-entry-context",
      "generated-targets",
      "closeout-before-stop",
      "tasks-md-lint-on-edit",
      "tasks-md-backend-guard",
      "no-git-add-all",
      "no-force-push-protected",
      "gh-pr-body-file-shared-tmp",
      "gh-pr-body-requires-rationale",
      "gh-pr-body-requires-docs",
      "verify-before-completion",
      "pr-merge-preflight",
      "no-binary-screenshots",
    ]) {
      expect(cited.has(id), id).toBe(true);
    }
  });

  const rule = (lead: string) =>
    read("docs/shared-rules.md")
      .split("\n")
      .find((line) => line.startsWith(`- **${lead}:**`)) ?? "";

  it("gives agents without a scratchpad a body-file fallback (#2614)", () => {
    const body = rule("GitHub post files");
    expect(body).toContain("(hook `gh-pr-body-file-shared-tmp`)");
    expect(body).toMatch(/no scratchpad.*`mktemp -d`.*same shell call as `gh`/);
  });

  it("links the task source rule to the legacy backend section (#2614)", () => {
    const [, file = "", anchor = ""] = rule("One task source per repo").match(/blob\/main\/([\w./-]+)#([\w-]+)/) ?? [];
    expect(file).toBe("docs/task-backend-contract.md");
    const section = read(file)
      .split(/^(?=#{1,6} )/m)
      .find((part) => slug(part.split("\n")[0].replace(/^#+/, "")) === anchor);
    expect(section).toContain(".tasksmd.json");
  });

  it("routes new rules as rule ownership does (#2410)", () => {
    const policy = read("docs/skill-routing-policy.md");
    expect(policy).not.toMatch(/always loaded|skill-plugins\/dev\/|~\/apps\/agentbrew/);
    expect(policy).toContain("(rule-ownership.md)");
  });
});
