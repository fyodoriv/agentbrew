// Behavior tests for the helper scripts under templates/scripts/. Each
// script runs in a throwaway fixture repo, the way an agent runs it from
// ~/.config/agentbrew/scripts/ after `agentbrew sync`.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error — pure-ESM .mjs sibling; vitest resolves it via Node ESM.
import { checkPrVisionTrace } from "../../scripts/check-pr-vision-trace.mjs";
import { resolveTaskBackend } from "../core/task-backend.js";
import { syncHelperScripts } from "./helper-scripts.js";

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPTS_DIR = join(PROJECT_ROOT, "templates", "scripts");

let fixture: string;
let repo: string;

function write(relativePath: string, content = "# doc\n"): void {
  const path = join(repo, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

// Keep inherited Git settings out of fixture commands.
const SCRIPT_ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

function installContextHelper(projectRoot = PROJECT_ROOT) {
  const home = join(fixture, "home");
  const targetDir = join(home, ".config", "agentbrew", "scripts");
  syncHelperScripts({
    projectRoot,
    manifest: { hashes: {} },
    dryRun: false,
    targetDir,
    sources: { "load-project-context.sh": "templates/scripts/load-project-context.sh" },
  });
  return { home, script: join(targetDir, "load-project-context.sh") };
}

function runScript(script: string, args: string[] = [], cwd = repo) {
  const path = script === "load-project-context.sh" ? installContextHelper().script : join(SCRIPTS_DIR, script);
  const result = spawnSync("bash", [path, ...args], {
    cwd,
    encoding: "utf-8",
    // The ceiling stops git from finding a repo that encloses the temp dir.
    env: { ...SCRIPT_ENV, GIT_CEILING_DIRECTORIES: fixture },
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), "helper-script-repo-"));
  repo = join(fixture, "project");
  mkdirSync(repo);
});

afterEach(() => {
  rmSync(fixture, { recursive: true, force: true });
});

describe("load-project-context.sh", () => {
  it("lists canonical root files, doc dirs, docs/ matches, Agentfile, and task backend", () => {
    write("README.md");
    write("AGENTS.md");
    write("vision.md");
    write("TASKS.md");
    write("src/index.ts", "export {};\n");
    write("user-stories/README.md");
    write("user-stories/us-01.md");
    write("docs/architecture-overview.md");
    write("docs/random-notes.md");
    write("docs/competition/skills-cli.md");
    write("Agentfile.yaml", githubDescriptor);

    const { status, out } = runScript("load-project-context.sh");

    expect(status).toBe(0);
    for (const entry of [
      "README.md",
      "AGENTS.md",
      "vision.md",
      "TASKS.md",
      "user-stories/ (2 files; index: user-stories/README.md)",
      "docs/architecture-overview.md",
      "docs/competition/ (1 file)",
    ]) {
      expect(out).toContain(entry);
    }
    expect(out).not.toContain("random-notes.md");
    expect(out).not.toContain("src/index.ts");
    expect(out).toContain("Agentfile: Agentfile.yaml");
    expect(out).toContain("task backend: github-issues");
    expect(out.indexOf("README.md")).toBeLessThan(out.indexOf("AGENTS.md"));
  });

  const githubDescriptor = "task_backend: github-issues\nrepo: fixture/example\nproject: 1\n";

  it.each([
    {
      label: "Agentfile and fallback config agree",
      files: { "Agentfile.yaml": githubDescriptor, ".agents/tasks.config.yaml": "task_backend: github-issues\n" },
    },
    {
      label: "fallback config supplies the backend",
      files: { ".agents/tasks.config.yaml": githubDescriptor },
    },
    { label: "no descriptor defaults to the task file", files: {} },
    {
      label: "legacy metadata cannot override the Agentfile default",
      files: { "Agentfile.yaml": "version: 1\n", ".tasksmd.json": '{"backend":"github-issues"}\n' },
    },
  ])("routes tasks like the shared resolver when $label", ({ files }) => {
    write("README.md");
    for (const [path, content] of Object.entries(files)) write(path, content);
    const { backend } = resolveTaskBackend(repo);
    const expected = backend === "github-issues" ? "github-issues" : "TASKS.md";

    const { status, out } = runScript("load-project-context.sh");

    expect(status).toBe(0);
    expect(out).toContain(`task backend: ${expected}`);
    expect(existsSync(join(repo, "TASKS.md"))).toBe(false);
  });

  it("reports the packaged resolver's answer through the restricted startup hook", () => {
    const { home } = installContextHelper(join(PROJECT_ROOT, "dist"));
    expect(spawnSync("/usr/bin/git", ["init", "-q"], { cwd: repo, env: SCRIPT_ENV }).status).toBe(0);
    write("README.md");
    write("Agentfile.yml", githubDescriptor);
    write("preload.cjs", 'throw new Error("project preload must not run");');

    const result = spawnSync("/bin/bash", [join(PROJECT_ROOT, "hooks/checks/session-entry-context.sh")], {
      cwd: repo,
      encoding: "utf-8",
      // A busy host can pass the 0.75 s default before a healthy hook prints.
      env: {
        ...SCRIPT_ENV,
        HOME: home,
        NODE_OPTIONS: `--require=${join(repo, "preload.cjs")}`,
        SESSION_ENTRY_CONTEXT_DEADLINE_SECONDS: "20",
      },
      input: JSON.stringify({ hook_event_name: "SessionStart", cwd: repo }),
    });

    expect(result.status).toBe(0);
    const listing = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    expect(listing).toContain("task backend: github-issues");
    expect(listing).toContain("Agentfile: Agentfile.yml");
    expect(existsSync(join(repo, "TASKS.md"))).toBe(false);
  });

  it("never looks up backend or scanning tools on the project PATH", () => {
    const { script } = installContextHelper();
    write("README.md");
    write("Agentfile.yaml", githubDescriptor);
    for (const tool of ["git", "node", "tr"]) {
      write(`bin/${tool}`, "#!/bin/sh\ntouch project-tool-ran\nexit 1\n");
      chmodSync(join(repo, "bin", tool), 0o755);
    }
    write("preload.cjs", 'throw new Error("project preload must not run");');
    const result = spawnSync("/bin/bash", [script], {
      cwd: repo,
      encoding: "utf-8",
      env: {
        ...SCRIPT_ENV,
        PATH: `${join(repo, "bin")}:/usr/bin:/bin`,
        NODE_OPTIONS: `--require=${join(repo, "preload.cjs")}`,
      },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("task backend: github-issues");
    expect(existsSync(join(repo, "project-tool-ran"))).toBe(false);
  });

  it("keeps the listing when an Agentfile is a named pipe", () => {
    const { script } = installContextHelper();
    write("README.md");
    expect(spawnSync("/usr/bin/mkfifo", ["Agentfile.yaml"], { cwd: repo }).status).toBe(0);
    const result = spawnSync("/bin/bash", [script], {
      cwd: repo,
      encoding: "utf-8",
      env: SCRIPT_ENV,
      timeout: 2_000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("README.md");
    expect(result.stdout).toContain("task backend: TASKS.md");
  });

  it("keeps the listing and omits the backend when the resolver is unavailable", () => {
    write("README.md");
    write(".tasksmd.json", '{"backend":"github-issues"}\n');
    const result = spawnSync("/bin/bash", [join(SCRIPTS_DIR, "load-project-context.sh")], {
      cwd: repo,
      encoding: "utf-8",
      env: { ...SCRIPT_ENV, resolved_backend: "github-issues" },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("README.md");
    expect(result.stdout).not.toContain("task backend:");
  });

  it("prints a graceful message when the directory has no canonical docs", () => {
    write("main.go", "package main\n");

    const { status, out } = runScript("load-project-context.sh");

    expect(status).toBe(0);
    expect(out).toContain("no canonical docs found");
  });

  it("caps the list and counts the entries it left out", () => {
    for (let i = 0; i < 45; i++) write(`docs/spec-${String(i).padStart(2, "0")}.md`);

    const { status, out } = runScript("load-project-context.sh");

    expect(status).toBe(0);
    expect(out).toContain("docs/spec-39.md");
    expect(out).not.toContain("docs/spec-40.md");
    expect(out).toContain("+5 more");
  });
});

describe("verify-vision-trace.sh", () => {
  const VISION_WITH_GOALS = [
    "---",
    "schema: vision-v1",
    "version: 1",
    "primary_agents:",
    "  # not a goal list",
    "  - claude-code",
    "goals:",
    "  - id: G1",
    "    name: Curate, not host",
    "    description: Reference skills; never duplicate: content.",
    "  - id: G2",
    '    name: "Generic first"',
    "non_goals:",
    "  - id: NG1",
    "    name: Per-agent config UI",
    "---",
    "",
    "# Vision",
    "",
  ].join("\n");

  function body(goalLine: string, extra = ""): string {
    return [
      "## Summary",
      "Text.",
      "",
      "## Vision trace",
      "",
      goalLine,
      "- **User story**: N/A — internal tooling",
      "- **Competitor prior art**: N/A — no corpus",
      extra,
    ].join("\n");
  }

  it("passes when every cited goal id exists", () => {
    write("docs/VISION.md", VISION_WITH_GOALS);
    write("pr.md", body("- **Vision goal**: G1 — Curate, not host (VISION.md § Strategy, uses S3 storage)"));

    const { status, out } = runScript("verify-vision-trace.sh", ["pr.md"]);

    expect(status).toBe(0);
    expect(out).toContain("VISION.md: docs/VISION.md");
    expect(out).toContain("schema: vision-v1");
    expect(out).toContain("goals declared: 2 (G1, G2)");
    expect(out).toContain("cited ids: G1");
    expect(out).toContain("✓ G1 — Curate, not host");
    // "S3" in the PR text must not be read as a goal id. Word boundaries keep the
    // check from tripping on the random temp-dir suffix (e.g. helper-script-repo-jS3pv7).
    expect(out).not.toMatch(/\bS3\b/);
  });

  it("fails when a cited goal id is missing", () => {
    write("VISION.md", VISION_WITH_GOALS);
    write("pr.md", body("- Vision goal: G1, G7 — sync parity"));

    const { status, out } = runScript("verify-vision-trace.sh", ["pr.md"]);

    expect(status).toBe(1);
    expect(out).toContain("cited ids: G1, G7");
    expect(out).toContain("✓ G1 — Curate, not host");
    expect(out).toContain("✗ G7 — NOT FOUND in VISION.md goals list");
    expect(out).toContain("exit 1 — 1 invalid goal id");
  });

  it("warns and passes when VISION.md has no frontmatter", () => {
    write("VISION.md", "# Vision\n\nProse only.\n");
    write("pr.md", body("- Vision goal: G9 — anything"));

    const { status, out } = runScript("verify-vision-trace.sh", ["pr.md"]);

    expect(status).toBe(0);
    expect(out).toContain("VISION.md lacks frontmatter — validation skipped");
    expect(out).toContain("P3");
  });

  it("warns and passes when the frontmatter declares no goals yet", () => {
    write("vision.md", "---\nschema: vision-v1\ngoals: []\n---\n# Vision\n");
    write("pr.md", body("- Vision goal: permanent-scope-tick-loop"));

    const { status, out } = runScript("verify-vision-trace.sh", ["pr.md"]);

    expect(status).toBe(0);
    expect(out).toContain("validation skipped");
  });

  it("skips an N/A vision goal", () => {
    write("VISION.md", VISION_WITH_GOALS);
    write("pr.md", body("- **Vision goal**: N/A — lockfile-only update"));

    const { status, out } = runScript("verify-vision-trace.sh", ["pr.md"]);

    expect(status).toBe(0);
    expect(out).toContain("Vision goal: N/A — lockfile-only update (skipped)");
  });

  it("skips the whole check for the opt-out marker", () => {
    write("VISION.md", VISION_WITH_GOALS);
    write("pr.md", "Lockfile bump.\n<!-- vision-trace: not-applicable — dependabot lockfile bump -->\n");

    const { status, out } = runScript("verify-vision-trace.sh", ["pr.md"]);

    expect(status).toBe(0);
    expect(out).toContain("opt-out");
  });

  it.each([
    "<!-- vision-trace: not-applicable — dependabot lockfile bump -->",
    "<!-- Vision Trace: Not Applicable: release bot -->",
    "<!-- vision-trace: not-applicable — ab -->",
    "<!-- vision-trace: not-applicable lockfile bump -->",
    "<!-- vision-trace: not-applicable — no closing marker",
  ])("agrees with check-pr-vision-trace.mjs on the opt-out marker %s", (marker) => {
    write("VISION.md", VISION_WITH_GOALS);
    const prBody = `Lockfile bump.\n${marker}\n`;
    write("pr.md", prBody);

    const { out } = runScript("verify-vision-trace.sh", ["pr.md"]);

    const gate = checkPrVisionTrace(prBody) as { ok: boolean; reason?: string };
    const gateOptOut = gate.ok && (gate.reason ?? "").startsWith("opt-out");
    expect(out.includes("skipped (opt-out")).toBe(gateOptOut);
  });

  it("fails when the PR body has no Vision goal line", () => {
    write("VISION.md", VISION_WITH_GOALS);
    write("pr.md", "## Summary\nNo trace block.\n");

    const { status, out } = runScript("verify-vision-trace.sh", ["pr.md"]);

    expect(status).toBe(1);
    expect(out).toContain("no `Vision goal:` line");
  });

  it("exits 2 with usage when the PR body file is missing", () => {
    const { status, out } = runScript("verify-vision-trace.sh", ["missing.md"]);

    expect(status).toBe(2);
    expect(out).toContain("usage");
  });
});

describe("competitor-spot-check.sh", () => {
  it("prints citation-ready matches with competitor name, path, and line", () => {
    write(
      "docs/competition/skills-cli-vs-agentbrew.md",
      [
        "# skills-cli",
        "",
        "Unrelated line.",
        "skills-cli installs a skill from a GitHub URL with `skills add`.",
        "",
      ].join("\n"),
    );
    write("docs/competition/mcpm-sh-vs-agentbrew.md", "# mcpm\n\nmcpm installs MCP servers.\n");

    const { status, out } = runScript("competitor-spot-check.sh", ["skill installation from GitHub URL"]);

    expect(status).toBe(0);
    expect(out).toContain(
      "[skills-cli] skills-cli installs a skill from a GitHub URL with `skills add`. (docs/competition/skills-cli-vs-agentbrew.md:4)",
    );
    expect(out).not.toContain("Unrelated line");
  });

  it("names the competitor by heading in a single-file corpus", () => {
    write("COMPETITORS.md", "# Competitors\n\n## Acme Sync\n\nAcme ships team presets for skills.\n");

    const { status, out } = runScript("competitor-spot-check.sh", ["team skill presets"]);

    expect(status).toBe(0);
    expect(out).toContain("[Acme Sync] Acme ships team presets for skills. (COMPETITORS.md:5)");
  });

  it("reports an honest no-match result with the scanned file count", () => {
    write("competitors/a.md", "# a\nnothing here\n");
    write("competitors/b.md", "# b\nstill nothing\n");

    const { status, out } = runScript("competitor-spot-check.sh", ["inline dashboard widget"]);

    expect(status).toBe(0);
    expect(out).toContain("no prior art found in 2 competitor files scanned");
  });

  it("reports when the repo has no competitive corpus", () => {
    write("README.md");

    const { status, out } = runScript("competitor-spot-check.sh", ["skill presets"]);

    expect(status).toBe(0);
    expect(out).toContain("no competitive corpus in this repo");
  });

  it("asks for specific terms when the description is only stopwords", () => {
    write("docs/competition.md", "# x\nanything\n");

    const { status, out } = runScript("competitor-spot-check.sh", ["make this work"]);

    expect(status).toBe(0);
    expect(out).toContain("only stopwords");
  });

  it("scans the repo named by --root, not the shell cwd", () => {
    write("docs/competition/acme-vs-agentbrew.md", "# acme\n\nAcme ships team presets for skills.\n");
    const elsewhere = mkdtempSync(join(tmpdir(), "helper-script-cwd-"));
    try {
      const { status, out } = runScript("competitor-spot-check.sh", ["--root", repo, "team skill presets"], elsewhere);

      expect(status).toBe(0);
      expect(out).toContain("[acme] Acme ships team presets for skills. (docs/competition/acme-vs-agentbrew.md:3)");
      expect(out).not.toContain("--root");
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("reports a missing --root directory instead of scanning the cwd", () => {
    write("docs/competition/acme-vs-agentbrew.md", "# acme\n\nAcme ships team presets for skills.\n");

    const { status, out } = runScript("competitor-spot-check.sh", ["--root", join(repo, "missing"), "team presets"]);

    expect(status).toBe(0);
    expect(out).toContain("repo root not found");
    expect(out).not.toContain("[acme]");
  });

  it("caps output at 20 matches", () => {
    const lines = Array.from({ length: 25 }, (_, i) => `agent skills line ${i}`);
    write("docs/competitors/big.md", `${lines.join("\n")}\n`);

    const { status, out } = runScript("competitor-spot-check.sh", ["agent skills"]);

    expect(status).toBe(0);
    expect(out.match(/^\[big\]/gm)).toHaveLength(20);
    expect(out).toContain("+5 more matches — refine search keywords");
  });
});
