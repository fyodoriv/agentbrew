import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadManifestFile } from "./manifest.js";

const repoRoot = join(import.meta.dirname, "..", "..");
// Hot-path hooks that run on every tool call skip the bootstrap (about 20 ms)
// to stay inside their latency budget. Each one must find jq on its own.
const SELF_RESOLVING_JQ = new Set(["checks/perf-record.sh"]);

describe("manifest hook endpoint bootstrap", () => {
  it("each manifest hook uses the endpoint bootstrap or its declared isolated runtime", () => {
    const manifest = loadManifestFile(join(repoRoot, "hooks", "manifest.yaml"));
    expect(manifest).not.toBeNull();
    const missing: string[] = [];

    for (const entry of manifest!.hooks) {
      const scriptPath = join(repoRoot, "hooks", entry.script);
      const content = readFileSync(scriptPath, "utf-8");
      if (SELF_RESOLVING_JQ.has(entry.script)) {
        expect(content, entry.id).toContain("/opt/homebrew/bin/jq");
        expect(content, entry.id).toContain("/usr/bin/jq");
        continue;
      }
      if (entry.id === "session-entry-context" || entry.id === "session-memory-profile") {
        expect(content).toContain('exec /usr/bin/env -i HOME="${HOME:-}" PATH=/usr/bin:/bin \\\n');
        expect(content).toContain("/usr/bin/perl");
        expect(content).not.toMatch(/bootstrap-endpoint-path\.sh|stdin-json\.sh/);
        continue;
      }
      const hasBootstrap = content.includes("bootstrap-endpoint-path.sh") || content.includes("stdin-json.sh");
      if (!hasBootstrap) {
        missing.push(entry.id);
      }
    }

    expect(missing, `hooks missing bootstrap/stdin-json: ${missing.join(", ")}`).toEqual([]);
  });

  it("hook lib ships bootstrap-endpoint-path.sh for deploy", () => {
    const bootstrap = join(repoRoot, "hooks", "lib", "bootstrap-endpoint-path.sh");
    const content = readFileSync(bootstrap, "utf-8");
    expect(content).toContain("dotfiles-endpoint-paths.sh");
    expect(content).toContain("DOTFILES_JQ");
  });
});
