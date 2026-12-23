import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findSkillDirInCache } from "../catalog/index-source.js";
import { loadBaseCatalog } from "../catalog/types.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const name = "local-llm-warmup";
const skill = join(root, "skill-plugins", "workflow", name);

describe("local-llm-warmup skill", () => {
  it("is installable by name from the agentbrew catalog (#2397)", () => {
    expect(loadBaseCatalog().skills.filter((entry) => entry.name === name)).toEqual([
      expect.objectContaining({ source: "fyodoriv/agentbrew" }),
    ]);
    expect(findSkillDirInCache(root, name)).toBe(skill);
    expect(existsSync(join(skill, "evals", "evals.json"))).toBe(true);
  });

  it("names one local text engine, Ollama (#2380)", () => {
    for (const file of readdirSync(skill, { recursive: true, encoding: "utf-8" })) {
      if (!file.endsWith(".md")) continue;
      expect(readFileSync(join(skill, file), "utf-8"), file).not.toMatch(/lm.?studio|\blms |mlx_lm/i);
    }
  });
});
