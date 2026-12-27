import { parse } from "@iarna/toml";
import { describe, expect, it } from "vitest";
import { measureCodexSkills } from "../measure/codex-skills.js";
import { planCodexBudget } from "./codex-skill-budget.js";

describe("Codex startup", () => {
  it("budgets shared, native and plugin skills together and keeps pins and manual settings", () => {
    const skills = Array.from({ length: 90 }, (_, i) => ({
      name: i === 1 ? "demo0" : `demo${i}`,
      path: `/fixture/${["shared", "native", "plugin"][i % 3]}/demo${i}/SKILL.md`,
      description: "description ".repeat(60),
      enabled: true,
      scope: "user",
      pluginId: i % 3 === 2 ? "example@demo" : null,
    }));
    const original = `[features]
plugins = true # keep
[[skills.config]]
path = "${skills[87].path}"
enabled = true
`;
    const plan = planCodexBudget(original, skills, ["demo89"]);
    expect(plan.text).toContain("plugins = true # keep");
    expect(parse(plan.text).features).toMatchObject({ omit_skill_descriptions: false });
    const visible = skills.filter((s) => !plan.hidden.includes(s.path));
    expect(visible.map((s) => s.name)).toEqual(expect.arrayContaining(["demo87", "demo89", "demo0"]));
    expect(new Set(visible.map((s) => s.name)).size).toBe(visible.length);
    expect(JSON.stringify(visible).length).toBeLessThanOrEqual(12000);
    expect(plan.hidden).toContain(skills[86].path);
    const next = skills.map((s) => ({ ...s, enabled: !plan.hidden.includes(s.path) }));
    expect(planCodexBudget(plan.text, next, ["demo89"]).text).toBe(plan.text);
  });

  it("preserves owner exclusions and reconsiders generated ones when a pin changes", () => {
    const skills = ["one", "two", "three"].map((name) => ({
      name,
      path: `/fixture/${name}/SKILL.md`,
      description: "a".repeat(6000),
      enabled: name !== "three",
      scope: "user",
    }));
    const manual = '[[skills.config]]\npath = "/fixture/three/SKILL.md"\nenabled = false\n';
    const first = planCodexBudget(manual, skills, ["one"]);
    expect(first.hidden).toEqual([skills[1].path]);
    const next = planCodexBudget(
      first.text,
      skills.map((s) => ({ ...s, enabled: s.name === "one" })),
      ["two", "three"],
    );
    expect(next.hidden).toEqual([skills[0].path]);
    expect(next.text).toContain(manual);
    expect(next.text).not.toContain(skills[1].path);
  });

  it("keeps an explicit feature choice and reports the conflict", () => {
    const text = "[features]\nomit_skill_descriptions = true # intentional\n";
    expect(planCodexBudget(text, [], [])).toMatchObject({ text, conflict: true });
  });

  it("checks actual prompt rows independently of installed totals", () => {
    const report = (rows: string) =>
      measureCodexSkills(`### Available skills\n${rows}\n</skills_instructions>`, [], "/fixture");
    const good = "- petal:rose: Plant a rose (file: r0/rose/SKILL.md)";
    expect(report(good).ok).toBe(true);
    expect(report(`${good}\n${good}`).message).toContain("1 duplicates");
    expect(report("- rose: (file: r0/rose/SKILL.md)").message).toContain("Run agentbrew sync");
    expect(report(good.repeat(300)).ok).toBe(false);
  });
});
