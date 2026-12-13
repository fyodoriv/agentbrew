import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { findAgentbrewRepoRoot } from "./repo-root.js";

const scratchDirs: string[] = [];

/** Build `<scratch>/<folder>/agentbrew` with a package.json and hooks/manifest.yaml. */
function fakeRepo(folder: string): string {
  const scratch = mkdtempSync(join(tmpdir(), "repo-root-"));
  scratchDirs.push(scratch);
  const root = join(scratch, folder, "agentbrew");
  mkdirSync(join(root, "hooks"), { recursive: true });
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "agentbrew" }));
  writeFileSync(join(root, "hooks", "manifest.yaml"), "version: 1\nhooks: []\n");
  return root;
}

function moduleUrlIn(root: string): string {
  return pathToFileURL(join(root, "dist", "cli.js")).href;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("findAgentbrewRepoRoot", () => {
  it("finds the repo root from a bundled module path", () => {
    const root = fakeRepo("plain");
    expect(findAgentbrewRepoRoot("hooks/manifest.yaml", moduleUrlIn(root))).toBe(root);
  });

  it("finds the repo root when the install path holds a space", () => {
    const root = fakeRepo("with space");
    const moduleUrl = moduleUrlIn(root);
    expect(moduleUrl).toContain("with%20space");
    expect(findAgentbrewRepoRoot("hooks/manifest.yaml", moduleUrl)).toBe(root);
  });

  it("returns null when no ancestor holds the marker", () => {
    const root = fakeRepo("plain");
    expect(findAgentbrewRepoRoot("no/such/marker", moduleUrlIn(root))).toBeNull();
  });
});
