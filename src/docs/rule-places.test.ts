import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

const repo = resolve(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(repo, path), "utf-8");
type Hook = { id: string; script: string; sourceRule?: string };
const { hooks } = load(read("hooks/manifest.yaml")) as { hooks: Hook[] };

describe("docs name current rule places", () => {
  it("cites no rule by line number (#2411)", () => {
    expect(hooks.filter((hook) => /\.mdc?:\d+/.test(hook.sourceRule ?? "")).map((hook) => hook.id)).toEqual([]);
    expect(read("hooks/manifest.yaml")).not.toContain("TASKS.md per the");
  });

  it("gives each hook script the manifest's source rule (#2411)", () => {
    const differ = hooks.filter((hook) => {
      const path = join("hooks", hook.script);
      if (!existsSync(join(repo, path))) return false;
      const header = read(path)
        .split("\n")
        .find((line) => line.startsWith("# **Source rule**"));
      return header !== undefined && header !== `# **Source rule**: ${hook.sourceRule}`;
    });
    expect(differ.map((hook) => hook.id)).toEqual([]);
  });

  it("routes new rules as rule ownership does (#2410)", () => {
    const policy = read("docs/skill-routing-policy.md");
    expect(policy).not.toMatch(/always loaded|skill-plugins\/dev\/|~\/apps\/agentbrew|TASKS\.md/);
    expect(policy).toContain("(rule-ownership.md)");
  });
});
