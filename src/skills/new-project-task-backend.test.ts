import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncHelperScripts } from "../sync/helper-scripts.js";

const checkSetup = join(process.cwd(), "skill-plugins", "workflow", "new-project", "scripts", "check-setup.sh");
const helper = join("templates", "scripts", "load-project-context.sh");
const scratch = mkdtempSync(join(tmpdir(), "setup-backend-"));
const home = join(scratch, "home");

function put(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

// Install the helper as `agentbrew sync` does, with a resolver that runs the source.
beforeAll(() => {
  const root = join(scratch, "install");
  mkdirSync(dirname(join(root, helper)), { recursive: true });
  copyFileSync(join(process.cwd(), helper), join(root, helper));
  const url = (...path: string[]) => JSON.stringify(pathToFileURL(join(process.cwd(), ...path)).href);
  put(join(root, "package.json"), '{ "type": "module" }\n');
  put(
    join(root, "dist", "project-context-task-backend.js"),
    `const { register } = await import(${url("node_modules", "tsx", "dist", "esm", "api", "index.mjs")});
register();
await import(${url("src", "project-context-task-backend.ts")});
`,
  );
  syncHelperScripts({
    projectRoot: root,
    manifest: { hashes: {} },
    dryRun: false,
    targetDir: join(home, ".config", "agentbrew", "scripts"),
    sources: { "load-project-context.sh": helper },
  });
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The "[tasks]" line of the strict check on a repo that holds only these files. */
function tasksLine(name: string, files: Record<string, string>): string {
  const repo = join(scratch, name);
  mkdirSync(repo);
  for (const [path, content] of Object.entries(files)) put(join(repo, path), content);
  const run = spawnSync("/bin/bash", [checkSetup, repo, "--profile", "assistant", "--strict"], {
    env: { ...process.env, HOME: home },
    encoding: "utf-8",
  });
  const line = run.stdout.split("\n").find((l) => l.includes("[tasks]"));
  expect(line, run.stdout + run.stderr).toBeDefined();
  return line ?? "";
}

describe("new-project check-setup.sh task backend", () => {
  const agentfile = "task_backend: github-issues\nrepo: owner/example\n";

  it("passes a repo that declares its backend only in Agentfile.yaml", () => {
    expect(tasksLine("agentfile-only", { "Agentfile.yaml": agentfile })).toMatch(/^PASS /);
  });

  it("fails a repo that declares none", () => {
    expect(tasksLine("undeclared", { "Agentfile.yaml": "skills: []\n" })).toMatch(/^FAIL /);
  });

  it("fails two different declarations with a sentence that names both", () => {
    const line = tasksLine("conflict", {
      "Agentfile.yaml": agentfile,
      ".agents/tasks.config.yaml": "task_backend: jira\n",
      "TASKS.md": "# Tasks\n",
    });
    expect(line).toMatch(/^FAIL /);
    expect(line).toContain('Agentfile declares task_backend "github-issues"');
    expect(line).toContain('.agents/tasks.config.yaml declares "jira"');
  });
});
