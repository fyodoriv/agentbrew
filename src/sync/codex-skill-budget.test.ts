import { parse } from "@iarna/toml";
import { describe, expect, it } from "vitest";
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
});
