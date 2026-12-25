import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployHookScripts } from "./deploy.js";
import type { ManifestHookEntry } from "./manifest.js";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, execFileSync: vi.fn(real.execFileSync) };
});

function entry(id: string): ManifestHookEntry {
  return {
    id,
    description: id,
    event: "PreToolUse",
    matcher: "Bash",
    script: `checks/${id}.sh`,
    tier: "deterministic",
    verdict: "block",
  } as ManifestHookEntry;
}

describe("deployHookScripts pruning", () => {
  let root: string;
  let repoRoot: string;
  let deployDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "agentbrew-deploy-"));
    repoRoot = join(root, "repo");
    deployDir = join(root, "deploy");
    mkdirSync(join(repoRoot, "hooks", "checks"), { recursive: true });
    mkdirSync(join(repoRoot, "hooks", "lib"), { recursive: true });
    for (const id of ["keep-me", "drop-me"]) {
      writeFileSync(join(repoRoot, "hooks", "checks", `${id}.sh`), "#!/bin/bash\nexit 0\n");
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("syntax-checks a script only when its deployed copy would change (#2748)", () => {
    const options = { repoRoot, deployDir, entries: [entry("keep-me")], referenceTexts: [] };
    writeFileSync(join(repoRoot, "hooks", "dispatch.sh"), "#!/bin/bash\nexit 0\n");
    const checks = () => vi.mocked(execFileSync).mock.calls.filter(([, args]) => args?.[0] === "-n").length;
    deployHookScripts(options);

    vi.mocked(execFileSync).mockClear();
    deployHookScripts(options);
    expect(checks()).toBe(0);

    writeFileSync(join(repoRoot, "hooks", "checks", "keep-me.sh"), "#!/bin/bash\nif then\n");
    const result = deployHookScripts(options);
    expect(checks()).toBe(1);
    expect(result.errors.map((error) => error.id)).toEqual(["keep-me"]);
    expect(readFileSync(join(deployDir, "keep-me.sh"), "utf-8")).toBe("#!/bin/bash\nexit 0\n");
  });

  it("removes a script it deployed earlier once no manifest entry references it", () => {
    deployHookScripts({ repoRoot, deployDir, entries: [entry("keep-me"), entry("drop-me")], skipSyntaxCheck: true });
    expect(existsSync(join(deployDir, "drop-me.sh"))).toBe(true);

    const result = deployHookScripts({
      repoRoot,
      deployDir,
      entries: [entry("keep-me")],
      skipSyntaxCheck: true,
      referenceTexts: [],
    });

    expect(existsSync(join(deployDir, "keep-me.sh"))).toBe(true);
    expect(existsSync(join(deployDir, "drop-me.sh"))).toBe(false);
    expect(result.pruned).toEqual(["drop-me"]);
  });

  it("removes deployed copies of the retired verifier scripts", () => {
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "pr-body-explains-why.sh"), "#!/bin/bash\n");
    writeFileSync(join(deployDir, "comment-proportionality-verifier.sh"), "#!/bin/bash\n");

    deployHookScripts({
      repoRoot,
      deployDir,
      entries: [entry("keep-me")],
      skipSyntaxCheck: true,
      referenceTexts: [],
    });

    expect(existsSync(join(deployDir, "pr-body-explains-why.sh"))).toBe(false);
    expect(existsSync(join(deployDir, "comment-proportionality-verifier.sh"))).toBe(false);
  });

  it("keeps unchanged scripts and replaces changed scripts with a new inode", () => {
    const scripts = [
      ["checks/keep-me.sh", "keep-me.sh"],
      ["dispatch.sh", "dispatch.sh"],
      ["lib/helper.sh", "lib/helper.sh"],
    ].map(([source, target]) => ({
      source: join(repoRoot, "hooks", source),
      target: join(deployDir, target),
    }));
    const original = "#!/bin/bash\nexit 0\n";
    const updated = "#!/bin/bash\nexit 1\n";
    for (const { source } of scripts) writeFileSync(source, original);
    const options = { repoRoot, deployDir, entries: [entry("keep-me")], skipSyntaxCheck: true };
    deployHookScripts(options);
    const before = scripts.map(({ target }) => {
      utimesSync(target, 946684800, 946684800);
      return statSync(target);
    });

    expect(deployHookScripts(options).deployed).toBe(0);
    for (const [i, { source, target }] of scripts.entries()) {
      expect(statSync(target).mtimeMs).toBe(before[i].mtimeMs);
      expect(statSync(target).ino).toBe(before[i].ino);
      writeFileSync(source, updated);
    }

    expect(deployHookScripts(options).deployed).toBe(1);
    for (const [i, { target }] of scripts.entries()) {
      expect(statSync(target).ino).not.toBe(before[i].ino);
      expect(readFileSync(target, "utf8")).toBe(updated);
      expect(statSync(target).mode & 0o777).toBe(0o755);
    }
  });

  it("keeps scripts that agentbrew did not deploy", () => {
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "claude-code-audit-logger.sh"), "#!/bin/bash\n");

    deployHookScripts({ repoRoot, deployDir, entries: [entry("keep-me")], skipSyntaxCheck: true });

    expect(existsSync(join(deployDir, "claude-code-audit-logger.sh"))).toBe(true);
  });

  it("reports untracked scripts that no manifest entry and no agent config references", () => {
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "old-overlay-hook.sh"), "#!/bin/bash\n");
    writeFileSync(join(deployDir, "claude-code-audit-logger.sh"), "#!/bin/bash\n");
    const settings = JSON.stringify({ hooks: { command: join(deployDir, "claude-code-audit-logger.sh") } });

    const result = deployHookScripts({
      repoRoot,
      deployDir,
      entries: [entry("keep-me")],
      skipSyntaxCheck: true,
      referenceTexts: [settings],
    });

    expect(result.orphans).toEqual(["old-overlay-hook.sh"]);
    expect(existsSync(join(deployDir, "old-overlay-hook.sh"))).toBe(true);
  });

  it("keeps a stale managed script until settings no longer reference it", () => {
    const options = { repoRoot, deployDir, skipSyntaxCheck: true };
    deployHookScripts({ ...options, entries: [entry("keep-me"), entry("drop-me")] });
    const target = join(deployDir, "drop-me.sh");
    const current = { ...options, entries: [entry("keep-me")] };

    deployHookScripts({ ...current, referenceTexts: [JSON.stringify({ command: target })] });
    expect(existsSync(target)).toBe(true);
    deployHookScripts(current);
    expect(existsSync(target)).toBe(true);
    expect(deployHookScripts({ ...current, referenceTexts: [] }).pruned).toEqual(["drop-me"]);
    expect(existsSync(target)).toBe(false);
  });

  it("keeps a stale script that only a run-group command still names", () => {
    const options = { repoRoot, deployDir, skipSyntaxCheck: true };
    deployHookScripts({ ...options, entries: [entry("keep-me"), entry("drop-me")] });
    const command = "/opt/homebrew/bin/agentbrew-hook run-group keep-me drop-me";

    const result = deployHookScripts({
      ...options,
      entries: [entry("keep-me")],
      referenceTexts: [JSON.stringify({ command })],
    });

    expect(result.pruned).toEqual([]);
    expect(existsSync(join(deployDir, "drop-me.sh"))).toBe(true);
  });

  it("reports unknown scripts even when prune is requested", () => {
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "old-overlay-hook.sh"), "#!/bin/bash\n");
    writeFileSync(join(deployDir, "claude-code-audit-logger.sh"), "#!/bin/bash\n");
    const settings = `{"command":"${join(deployDir, "claude-code-audit-logger.sh")}"}`;

    const result = deployHookScripts({
      repoRoot,
      deployDir,
      entries: [entry("keep-me")],
      skipSyntaxCheck: true,
      referenceTexts: [settings],
      prune: true,
    });

    expect(result.orphans).toEqual(["old-overlay-hook.sh"]);
    expect(existsSync(join(deployDir, "old-overlay-hook.sh"))).toBe(true);
    expect(existsSync(join(deployDir, "claude-code-audit-logger.sh"))).toBe(true);
    expect(existsSync(join(deployDir, "keep-me.sh"))).toBe(true);
  });

  it("reports no orphans when it cannot read any agent config", () => {
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "old-overlay-hook.sh"), "#!/bin/bash\n");

    const result = deployHookScripts({ repoRoot, deployDir, entries: [entry("keep-me")], skipSyntaxCheck: true });

    expect(result.orphans).toEqual([]);
    expect(existsSync(join(deployDir, "old-overlay-hook.sh"))).toBe(true);
  });
});
