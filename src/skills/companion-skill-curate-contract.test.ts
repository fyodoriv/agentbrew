import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const root = "skill-plugins/workflow/companion-skill-curate";
const skill = readFileSync(join(root, "SKILL.md"), "utf8");
const processDoc = readFileSync(join(root, "references/process.md"), "utf8");
const snippets = [...processDoc.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1]);

function audit(snippet: string) {
  const dir = mkdtempSync(join(tmpdir(), "curate-"));
  try {
    mkdirSync(join(dir, "companion-skill-curate"));
    const rows = ["a/review", "b/review", "b/check", "b/scan", "b/unrelated"].map((id) => {
      mkdirSync(join(dir, id), { recursive: true });
      const topic = id.endsWith("unrelated") ? "other" : "semgrep";
      writeFileSync(join(dir, id, "SKILL.md"), `---\ndescription: ${topic}\n---\nsemgrep\n`);
      return `${id.replace("/", "\t")}\t${id}/SKILL.md`;
    });
    const inventory = skill.match(/^> (\S+\/inventory\.tsv)$/m)?.[1];
    expect(inventory).toBeDefined();
    writeFileSync(join(dir, String(inventory).replace(/^\/tmp\//, "")), `${rows.join("\n")}\n`);
    return execFileSync("/bin/bash", ["-eo", "pipefail", "-c", snippet.replaceAll("/tmp/", "./")], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin" },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("counts exact duplicates in the inventory from step one", () => {
  expect(audit(snippets[0]).trim()).toBe("2 review");
});

it("clusters only frontmatter and names without Bash 4 associative arrays", () => {
  expect(snippets[1]).not.toContain("declare -A");
  expect(audit(snippets[1])).toContain("cluster=security-scan count=4 skills=a/review,b/review,b/check,b/scan");
});
