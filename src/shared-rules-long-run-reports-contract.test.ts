import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = process.cwd();
const sharedRules = readFileSync(join(repoRoot, "docs", "shared-rules.md"), "utf-8");
const runGoal = readFileSync(join(repoRoot, "skill-plugins", "workflow", "run-goal", "SKILL.md"), "utf-8");
const wrapUp = readFileSync(join(repoRoot, "skill-plugins", "workflow", "wrap-up", "SKILL.md"), "utf-8");
const watchIssues = readFileSync(join(repoRoot, "skill-plugins", "workflow", "watch-issues", "SKILL.md"), "utf-8");

function section(text: string, heading: string): string {
  return text.split(`## ${heading}`)[1]?.split("\n## ")[0] ?? "";
}

describe("live evidence before presentation", () => {
  it("requires live evidence for features, source updates, and controls", () => {
    const rule = section(sharedRules, "Verification");
    expect(rule).toMatch(/Drive each claimed feature in the running browser UI/);
    expect(rule).toMatch(/Trigger a new record at the authorized source/);
    expect(rule).toMatch(/without a manual refresh or import step/);
    expect(rule).toMatch(/Open each link and exercise each button/);
    expect(rule).toMatch(/Do not activate an unapproved write/);
    expect(rule).toMatch(/Fix or remove any unsupported claim before presenting/);
  });
});

describe("long-run reports end as a published Artifact", () => {
  it("shared rules: long runs end with a published Artifact or Dashboard", () => {
    const rule = section(sharedRules, "Long-run reports");
    expect(rule).toMatch(/ends with a published Artifact, not a long chat message and not a loose HTML file/);
    expect(rule).toMatch(/Dashboard Artifact/);
    expect(rule).toMatch(/update the same dashboard each run/);
    expect(rule).toMatch(/Only without an Artifact tool/);
    expect(rule).not.toMatch(/ends with an HTML report/);
    expect(rule).toMatch(/goal run, a nightly or overnight run, a checkup or health pass/);
    expect(rule).toMatch(/what was done, the blockers, and what to do next/);
    expect(rule).toMatch(/Artifact tool's quickstart/);
    expect(rule).toMatch(/next-action questions in chat, each with its full context/);
  });

  it("shared rules: each blocker is explained in full", () => {
    const rule = section(sharedRules, "Long-run reports");
    expect(rule).toMatch(
      /what the thing is in plain words, why it is blocked, the options, and what each option changes/,
    );
  });

  it("shared rules and run-goal: every ask explains each term it names", () => {
    expect(section(sharedRules, "Communication")).toMatch(
      /every question or ask to the user .* explains, in plain words, each term, file, flag, step, or internal name it names/,
    );
    expect(section(sharedRules, "Communication")).toMatch(
      /The \[fresh-reader review\]\(#fresh-reader-review\) fails an ask that does not/,
    );
    expect(runGoal).toMatch(/every later ask: the BLOCKED report and the final "Needed from you" line/);
  });

  it("requires a goal plan at the start and updates to the same artifact", () => {
    const rule = section(sharedRules, "Long-run reports");
    expect(rule).toMatch(/after the goal contract, create a plan Artifact in the task outputs before execution/);
    expect(rule).toMatch(/Update the same Artifact at every milestone and reuse it on resume/);
    expect(rule).toMatch(/private local HTML report, share its path, and state the output limitation/);
  });

  it("shared rules: a shared page is rewritten at its link with a change list (#1357)", () => {
    expect(section(sharedRules, "Long-run reports")).toMatch(
      /One topic keeps one page, also after a few people have it: rewrite it at the same link and add a short change list, never update blocks\./,
    );
  });

  it("shared rules: sections stay open where a person must act (#911)", () => {
    expect(section(sharedRules, "Communication")).toMatch(
      /Keep collapsible sections open, above all where a person must act\. A judge fails one closed without a reason\./,
    );
  });

  it("run-goal: the final report is an Artifact and blockers are explained in full", () => {
    expect(section(runGoal, "Final report")).toMatch(/as an Artifact/);
    expect(section(runGoal, "Final report")).toMatch(/Dashboard Artifact/);
    expect(section(runGoal, "Final report")).toMatch(/not a loose HTML file/);
    expect(section(runGoal, "Final report")).not.toMatch(/self-contained HTML page/);
    expect(section(runGoal, "Final report")).toMatch(/or with private data/);
    expect(section(runGoal, "Final report")).toMatch(/Do not paste the whole report/);
    expect(section(runGoal, "Phase 4")).toMatch(
      /what the thing is in\s+plain words, why it is blocked, the options, and what each option changes/,
    );
  });

  it("wrap-up and watch-issues reports are published Artifacts too", () => {
    expect(section(wrapUp, "4. Report")).toMatch(/published Artifact/);
    expect(section(wrapUp, "4. Report")).toMatch(/or with private data/);
    expect(watchIssues).toMatch(/a published Artifact \(shared-rules \*\*## Long-run reports\*\*\)/);
    expect(watchIssues).not.toMatch(/one HTML page/);
  });
});
