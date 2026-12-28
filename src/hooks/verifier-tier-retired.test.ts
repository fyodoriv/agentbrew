import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadManagedHooksFromManifest } from "./manifest.js";

// The LLM verifier tier shelled out to `claude --print` (~9-10s measured)
// against a 2s budget, so every verifier fail-opened with ALLOW. It was
// retired; this test keeps it from creeping back.
describe("LLM verifier tier is retired", () => {
  const repoRoot = resolve(import.meta.dirname, "../..");

  it("ships no verifier-tier hook in the manifest", () => {
    const { resolved } = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", {
      overlayPath: join(repoRoot, ".missing-hook-overlay.test.yaml"),
    });
    expect(resolved.hooks.filter((hook) => (hook.tier as string) === "verifier")).toEqual([]);
    expect(resolved.hooks.filter((hook) => hook.script.startsWith("verifiers/"))).toEqual([]);
  });

  it("ships no verifier scripts or model-runner library", () => {
    expect(existsSync(join(repoRoot, "hooks/verifiers"))).toBe(false);
    expect(existsSync(join(repoRoot, "hooks/lib/claude-verifier.sh"))).toBe(false);
  });

  it("leaves no hook script calling the removed runner", () => {
    for (const dir of ["hooks/checks", "hooks/lib"]) {
      for (const name of readdirSync(join(repoRoot, dir))) {
        if (!name.endsWith(".sh")) continue;
        expect(readFileSync(join(repoRoot, dir, name), "utf8")).not.toMatch(/verify_with_claude|claude-verifier\.sh/);
      }
    }
  });

  it("keeps no model fields in the decision log", () => {
    expect(readFileSync(join(repoRoot, "hooks/lib/log-decision.sh"), "utf8")).not.toMatch(
      /HOOK_MODEL|HOOK_PROMPT_VERSION|promptVersion/,
    );
  });

  it("keeps model results warn-only and limits blocking to local chat checks", () => {
    const { resolved } = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", {
      overlayPath: join(repoRoot, ".missing-hook-overlay.test.yaml"),
    });
    const judges = resolved.hooks.filter((hook) => hook.tier === "local-judge");
    expect(judges.map((hook) => hook.id).sort()).toEqual([
      "judge-ask-full-context",
      "judge-draft-as-user",
      "judge-draft-as-user-mcp",
      "judge-plain-language-stop",
    ]);
    for (const hook of judges) {
      const checksChat = hook.script === "checks/judge-draft-as-user.sh";
      expect(hook.verdict, hook.id).toBe(checksChat ? "block" : "warn");
      expect(hook.defaultEnabled, hook.id).toBe(false);
      expect(hook.event, hook.id).not.toBe("PostToolUse");
      if (hook.event === "PreToolUse") {
        expect(hook.matcher, hook.id).not.toMatch(/Write|Edit/);
      }
      const source = readFileSync(join(repoRoot, "hooks", hook.script), "utf8");
      expect(source, hook.id).toContain("local-judge.sh");
      const modelPath = checksChat ? source.slice(source.indexOf("local_judge_run ")) : source;
      expect(modelPath, hook.id).toContain("local_judge_run ");
      expect(modelPath, hook.id).not.toMatch(/verdict_block|draft_result/);
    }
  });
});
